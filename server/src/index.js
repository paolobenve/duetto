/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
// Duetto - Signaling server
// -------------------------------------------------------------
// The "channel" model: there are no calls to make or to answer. There is
// a permanent channel for one pair; whoever goes in stays there and waits
// for the other.
//
// Each phone keeps ONE connection open at all times, in one of two
// states:
//
//   listening  the phone can be reached but is not in the channel:
//              microphone closed, no media. It is only there so that one
//              can be alerted.
//   active     the phone is in the channel: WebRTC is being negotiated.
//
// What the server does:
//  1) Holds the pair (at most 2 presences per room, no third one gets in).
//  2) Alerts the other when one goes to "active", or knocks: it is the
//     app itself that shows the notification, no outside services.
//  3) Forwards OPAQUE envelopes: the signalling payloads arrive already
//     encrypted from the client and the server can neither read nor alter
//     them.
//  4) Forwards the pairing key exchange (public keys: there is nothing to
//     hide, and without the code the server cannot work out the final key
//     anyway).
//
// The room is called `pairId` and is a fingerprint of the pairing code:
// the app never sends the code itself - a link's page sees it in its
// address, but not the secret after the '#'. Different pairs have different
// pairIds and do not see one another.
// -------------------------------------------------------------

import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import {
  createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify,
} from 'node:crypto';
import {
  addInvitation, takeHouse, isBroken, markBroken, noteGuest, noteRoom, mayOpen, read, refresh,
  remove as removePerson, removeInvitation, removeRoom, roomOf, useInvitation, noteVisit,
  awaitRoom, pendingRoom, dropPending, leaveMail, takeMail, saveMoments, takeMoments,
  invitationOf, noteInvitation, signsSecondKind, noteSecondKind, fileName as listFile,
  placeOf, handOver, newPhoneIn, sitsIn, listUnreadable,
} from './devices.js';
import { credentialsFor as turnCredentials, drop as dropTurn } from './turn.js';
import { bouncePage } from './linkPage.js';
import { latestRelease, watchReleases } from './releases.js';

/**
 * How the phones and this server talk, as a number, and the oldest way
 * it still understands: said in every "joined", and the phone judges
 * (see protocol.ts in the app). Raised only when the way of talking
 * changes so that an older side would misunderstand. A phone that says
 * none speaks 1.
 */
const PROTOCOL = 1;
const PROTOCOL_MIN = 1;

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1'; // behind a reverse proxy: loopback only

// The fallback link (TURN). Configured HERE and not on the phones: that
// way there is one single thing to maintain, and changing the password
// does not mean going back to every device.
// Reports from the beta testers: with a token of the project's, the
// server writes their words and their journal on their work item.
const GITLAB_URL = (process.env.GITLAB_URL || 'https://gitlab.com').replace(/\/+$/, '');
const GITLAB_TOKEN = process.env.GITLAB_TOKEN || '';
const GITLAB_PROJECT = process.env.GITLAB_PROJECT || '';
const reportsOpen = () => !!(GITLAB_TOKEN && GITLAB_PROJECT);
const TURN_URL = process.env.TURN_URL || '';
const TURN_USER = process.env.TURN_USER || '';
const TURN_PASS = process.env.TURN_PASS || '';

/**
 * This card's relay user, made in the background if it has none (see
 * turn.js): asked for as soon as a card has its place, so that the
 * first `joined` already carries it. The shared credentials stand in
 * only for a phone that comes straight into a room - the other half of
 * a pair, the first time - and when the making fails: they are the
 * net under the first call, and nobody's to keep.
 */
function relayUserFor(pub) {
  if (TURN_URL && TURN_PASS && pub) turnCredentials(pub);
}

/** To be sent to the clients so they know how to reach the relay. */
function turnConfig(ws) {
  if (!TURN_URL || !TURN_PASS) return null;
  // This phone's own user, when it has one: see turn.js.
  const own = ws?.pub ? turnCredentials(ws.pub) : null;
  return {
    urls: TURN_URL.split(',').map((u) => u.trim()).filter(Boolean),
    username: own ? own.username : TURN_USER,
    credential: own ? own.credential : TURN_PASS,
  };
}

/**
 * The STUN of the house.
 *
 * For years the phones fell back on a hardcoded public one (Google's) -
 * the single outside dependency in an otherwise self-hosted design, and
 * one nobody had chosen on purpose. There is no need for it: coturn
 * answers STUN on the relay's own port, so when the operator does not
 * name one it is derived from the relay's address, and the phones owe
 * nothing to anybody.
 */
const STUN_URL = process.env.STUN_URL || '';
function stunConfig() {
  if (STUN_URL) {
    return { urls: STUN_URL.split(',').map((u) => u.trim()).filter(Boolean) };
  }
  // Derived: turn:host:port -> stun:host:port, the plain entry only
  // (a `turns:` TLS address is a relay matter; STUN needs no secrets).
  const first = TURN_URL.split(',').map((u) => u.trim())
    .find((u) => u.startsWith('turn:'));
  if (!first) return null;
  const hostPort = first.slice('turn:'.length).split('?')[0];
  return { urls: [`stun:${hostPort}`] };
}
/**
 * The key of the house.
 *
 * Without it, anybody who learns the address can use this server: open
 * rooms of their own, and - worse - be handed the relay's credentials
 * in the very first message, which is your bandwidth paid by you. With
 * it, a stranger is turned away before being told anything at all.
 *
 * It is the owner's word, and nobody else's: whoever says it at the
 * door, and asks for the house, becomes its owner in place of the one
 * there was (see answerDoor). Of the conversation it protects nothing -
 * what keeps a pair apart from anybody else is the pairing code, which
 * never comes here - but the house is all of it: the list, the
 * invitations, the taking away. Whoever is to come in is invited.
 *
 * Left empty, the server lets everybody in, as it always did: a server
 * that is already running does not lock its own owners out overnight.
 */
const SERVER_KEY = process.env.SERVER_KEY || '';

/**
 * The same key or not, told in a fixed time.
 *
 * Comparing two strings with `===` gives an answer sooner when the
 * first letter is wrong, which over enough tries says how much of a key
 * was right. Comparing the digests instead takes the same time for
 * every wrong key, and they are of equal length by construction.
 */
function keyIsRight(said) {
  if (!SERVER_KEY) return true;
  const digest = (v) => createHash('sha256').update(String(v ?? '')).digest();
  return timingSafeEqual(digest(said), digest(SERVER_KEY));
}

/**
 * The phones allowed in, by the key each of them carries.
 *
 * `AUTHORISED_KEYS=anna:BASE64,bruno:BASE64`. The secret half never
 * leaves the phone that made it: what is written here is the public
 * half, which can travel by any road, and a phone proves it holds the
 * other half by signing a number this server picks at the moment.
 *
 * That is the difference from the key of the house above: a word can be
 * repeated to anybody, a signature cannot. To take one phone away, its
 * line goes and nobody else notices; and the log says which name came
 * in, not just that somebody did.
 *
 * Set, it is the door. Empty, the server falls back on SERVER_KEY, and
 * with neither it lets everybody in, as it always did.
 */
/**
 * The phones written down by an invitation, alongside those in the
 * `.env`. The file is read at every knock: see src/devices.js.
 */
const listed = () => {
  try {
    return read().devices;
  } catch {
    return [];
  }
};

const AUTHORISED_KEYS = new Map(
  (process.env.AUTHORISED_KEYS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const cut = entry.indexOf(':');
      return cut < 0
        ? [entry, entry]
        : [entry.slice(cut + 1).trim(), entry.slice(0, cut).trim()];
    }),
);

/**
 * A raw Ed25519 key, dressed as node expects to find it.
 *
 * What is written in the settings is the naked key, 32 bytes: node
 * wants it wrapped in the twelve bytes that say "this is an Ed25519
 * public key". They are always the same twelve.
 */
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
function asKey(base64) {
  const raw = Buffer.from(String(base64 || ''), 'base64');
  if (raw.length !== 32) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki',
    });
  } catch {
    return null;
  }
}

/** Whether this key really made this signature of these bytes. */
function verifies(pub, bytes, signature) {
  const key = asKey(pub);
  if (!key) return false;
  try {
    return verify(null, bytes, key, Buffer.from(String(signature || ''), 'base64'));
  } catch {
    return false;
  }
}

/**
 * The names this server is reached by: `HOST_NAMES=example.org`, more
 * than one with commas - every name the phones dial, since a signature
 * made for a name that is not here is no good here.
 *
 * A phone used to sign the bare number this server picked, and that
 * signature was good at any door: a server could hand a phone the
 * number this one had just picked, and walk in here with what came
 * back - as that phone, an owner's included. With the names set, the
 * hello says door 2, and a phone that knows how signs the name it
 * dialed along with the number: a server that is not that name cannot
 * use it anywhere else.
 *
 * OLD_SIGNATURES=off refuses the bare number from everybody, once every
 * phone has moved. Until then it is refused only to a card seen signing
 * the new way here: see signed.
 */
const HOST_NAMES = new Set(
  (process.env.HOST_NAMES || '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean),
);
const OLD_SIGNATURES = HOST_NAMES.size === 0 || process.env.OLD_SIGNATURES !== 'off';

/** A card this server knows: in the .env, on the list, or a room's guest. */
function isKnownCard(pub) {
  if (AUTHORISED_KEYS.has(pub)) return true;
  const data = read();
  return data.devices.some((d) => d.pub === pub) || data.rooms.some((r) => r.guest === pub);
}

/** When a signature for a name not ours was last said in the log. */
let foreignNameSaid = 0;

/**
 * Whether the card in this message signed this connection's number.
 *
 * The new way (`sigv: 2`) signs `duetto-door-v2|name|number`, the name
 * being the one the phone dialed, and is good only for one of ours. The
 * bare number is still taken from a card never seen signing the new way
 * here, while OLD_SIGNATURES allows it: the apps from before. A card
 * this server knows, seen signing the new way, is written down, and
 * from then on the bare number is not taken from it - the phone does
 * not make one for this server any more, so one that arrives was made
 * for another, which brought it here.
 */
function signed(msg, nonce) {
  const pub = String(msg.pub || '');
  if (!pub) return false;
  if (msg.sigv === 2) {
    // Looked up as a name is, in any case; checked as it was signed.
    const said = String(msg.host || '');
    const host = said.toLowerCase();
    if (!HOST_NAMES.has(host)) {
      // Said now and then, for whoever runs the server: a name the
      // phones dial and HOST_NAMES leaves out locks them out. Only the
      // characters of a name: a line break in it would write a line of
      // its own in the journal, a refusal for fail2ban included.
      if (Date.now() - foreignNameSaid > 60_000) {
        foreignNameSaid = Date.now();
        console.log(`[duetto] a card signed for "${host.replace(/[^a-z0-9.:[\]-]/g, '?').slice(0, 64)}",`
          + ' which is not in HOST_NAMES');
      }
      return false;
    }
    if (!verifies(pub, Buffer.from(`duetto-door-v2|${said}|${nonce}`, 'utf8'), msg.sig)) return false;
    if (isKnownCard(pub)) noteSecondKind(pub);
    return true;
  }
  if (!OLD_SIGNATURES || (HOST_NAMES.size > 0 && signsSecondKind(pub))) return false;
  return verifies(pub, Buffer.from(nonce, 'base64'), msg.sig);
}

/**
 * The name this phone is known by, or null.
 *
 * Two ways in, and the signature is asked for either way: written in
 * the `.env` by the owner, or written down by an invitation it used.
 * An invitation is spent here, at the first knock that carries it -
 * after that this phone is on the list like any other.
 */
/**
 * Three ways to be here, and they are not the same thing.
 *
 * `opens`: this phone may open connections of its own, and whoever it
 * pairs with is let in beside it. True for the phones in the `.env` and
 * for anybody who came in with an invitation.
 *
 * `invites`: this phone may hand out invitations and take people off
 * the list. True for the phones in the `.env` alone - the ones whose
 * owner had to be at the server to write them there. Somebody let in by
 * an invitation can talk to whoever they like and hand out nothing:
 * otherwise the first person invited could invite the world, and the
 * list would stop meaning anything.
 */
function whoIsThere(msg, nonce) {
  const pub = String(msg.pub || '');
  if (!pub || !signed(msg, nonce)) return null;

  const fromEnv = AUTHORISED_KEYS.get(pub);
  if (fromEnv) return { name: fromEnv, opens: true, invites: true };

  const known = listed().find((d) => d.pub === pub);
  // Whoever adopted the server hands out invitations like the phones
  // written in the .env: they are the owner, and the only difference
  // is that they never had to be at the server to say so.
  if (known) return { name: known.name, opens: true, invites: known.owner === true };

  if (msg.invite) {
    const name = useInvitation(msg.invite, pub, cleanModel(msg.model), cleanVersion(msg.version));
    if (name) {
      console.log(`[duetto] ${name} comes in with an invitation, `
        + `phone ${pub.slice(0, 12)}…`);
      // The owner's list has just changed: told, wherever they are.
      setTimeout(tellOwners, 0);
      return { name, opens: true, invites: false };
    }
  }
  return null;
}

/** Whether this card is on the list, or in the settings: proved, it is somebody here. */
function onTheList(pub) {
  return !!pub && (AUTHORISED_KEYS.has(pub) || listed().some((d) => d.pub === pub));
}

/**
 * The other half of somebody's connection.
 *
 * Whoever is on the list can talk to anybody: the person on the other
 * side has nothing to ask and nobody to ask it of - they install the
 * app, write the address, and pair. Their phone is let in here, and
 * written down for THAT room: with that key they cannot open another
 * one, so what one lets in does not let in anybody else.
 *
 * The first time, the one on the list has to be in the room at that
 * moment. It costs nothing - a pairing is made with both phones awake
 * anyway - and it means that a room's second seat cannot be taken by
 * somebody who has merely learnt its name. Afterwards the key is
 * written down and comes and goes on its own.
 */
function asGuest(msg, nonce, roomId, here) {
  const pub = String(msg.pub || '');
  if (!pub || !signed(msg, nonce)) return null;

  const room = roomOf(roomId);
  if (!room) return null;

  if (room.guest === pub) return { name: `${room.owner}+`, opens: false, invites: false };
  if (room.guest) return null;

  // The owner in the room, or the room waiting for its other half: a
  // code handed over as a link, to be opened later. See devices.js.
  const ownerIsHere = [...here].some((peer) => peer.opens && peer.who === room.owner);
  const waiting = ownerIsHere ? null : pendingRoom(roomId);
  if (!ownerIsHere && !waiting) return null;
  // Waiting with nobody there, for a link that carried a secret: the
  // seat goes only to whoever says the token made from it. Knowing the
  // room's name is no longer enough to take the place of the person
  // the link was sent to. With the owner here it is the live exchange,
  // digits read out included, and their app judges it, as before.
  if (waiting?.seat && !seatFits(msg.seat, waiting.seat)) {
    console.log(`[duetto] the seat of room ${roomId.slice(0, 4)}… asked for without its token`);
    return null;
  }

  noteGuest(roomId, pub);
  console.log(`[duetto] ${room.owner} brings somebody along in their room, `
    + `phone ${pub.slice(0, 12)}…`);
  return { name: `${room.owner}+`, opens: false, invites: false };
}

/**
 * Whether the token said fits the check the maker left: its SHA-512,
 * cut to 16 bytes, as the app makes it (see pairing.ts, seatCheck). The
 * check does not turn back into the token, and neither into the secret
 * the token is made of, which only the two phones ever see.
 */
const SEAT = /^[A-Za-z0-9_-]{22}$/;
function seatFits(token, check) {
  if (typeof token !== 'string' || !SEAT.test(token) || !SEAT.test(String(check))) return false;
  const made = createHash('sha512').update(Buffer.from(token, 'base64url')).digest().subarray(0, 16);
  const kept = Buffer.from(String(check), 'base64url');
  return kept.length === made.length && timingSafeEqual(made, kept);
}

/**
 * Is the door shut? It is, as soon as one phone is on the list - and
 * while the list is there and cannot be read: who is on it is not known,
 * and that is not "nobody" (see cannotRead in devices.js).
 */
function doorIsShut() {
  return AUTHORISED_KEYS.size > 0 || listUnreadable() || listed().length > 0;
}

const MAX_PER_ROOM = 2;
const MAX_MESSAGE_BYTES = 256 * 1024;

/**
 * A letter for the maker of a code is a public key, a name and a proof:
 * a few hundred bytes, in an object. It is kept in the list for up to a
 * day, and the list is written whole at every change: anything a
 * message could carry, a quarter of a megabyte a room, was being kept.
 */
const MAX_LETTER_BYTES = 4096;
function isLetter(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Buffer.byteLength(JSON.stringify(payload)) <= MAX_LETTER_BYTES;
}

/**
 * How often the server taps each phone on the shoulder.
 *
 * It does two things at once: it notices dead connections, and it keeps
 * the operator's NAT mapping alive, without which the phone stops being
 * reachable while believing itself connected.
 *
 * The bill, though, is paid by the phone and not by the server: every
 * packet pulls the radio out of its rest and holds it there for a few
 * seconds. At a fixed 30 seconds that was 120 wake-ups an hour, all night
 * long, to do nothing - the largest single cost of waiting.
 *
 * So: close together only where being prompt really matters, that is with
 * somebody in the channel; far apart when one is merely listening. Four
 * minutes sit comfortably inside the expiry times of mobile NAT, which in
 * practice run from ten minutes upwards.
 *
 * The times can be changed from the `.env`: the automatic test needs
 * short ones, and in the field they allow the wait to be tuned - if
 * measuring consumption shows that four minutes could be stretched -
 * without touching the code.
 */
const ms = (v, def) => (Number(v) > 0 ? Number(v) : def);
const HEARTBEAT_ACTIVE_MS = ms(process.env.HEARTBEAT_ACTIVE_MS, 30_000);
const HEARTBEAT_LISTENING_MS = ms(process.env.HEARTBEAT_LISTENING_MS, 240_000);

/** How often we look at who has run out. It costs nothing: two sockets. */
const HEARTBEAT_TICK_MS = ms(process.env.HEARTBEAT_TICK_MS, 5_000);

/**
 * How long a connection may stay without being somebody.
 *
 * A phone says who it is in its first message: it joins a room, knocks
 * at the door, comes to a hand-over. A connection that never did stayed
 * open for ever - a WebSocket client answers the heartbeat by itself -
 * and enough of them, opened by anybody who knows the address, take up
 * every place the proxy in front has: two hundred, in a test, still
 * there after twelve heartbeats. Now it is let go after this long. So is
 * a stranger or a guest left at the door: the app closes its knocks, and
 * nothing keeps such a phone there but a hand-over, which counts.
 */
const SILENT_MS = ms(process.env.SILENT_MS, 15_000);

/** How often the phones here by their card are looked for on the list: see offTheList. */
const LIST_CHECK_MS = ms(process.env.LIST_CHECK_MS, 60_000);

/**
 * How long the answer is waited for before the connection is given up for
 * dead.
 *
 * It has to sit comfortably around the waking of a phone that was asleep
 * - reconnecting the radio included - and tightly enough not to leave the
 * other person for long in front of a presence that is not there any
 * more.
 */
const ANSWER_WAIT_MS = ms(process.env.ANSWER_WAIT_MS, 20_000);

/**
 * How many knocks a minute from one address, from phones this server
 * does not know.
 *
 * It is there to make trying pairing codes wholesale impractical: a
 * hundred million combinations at this rate would take millennia.
 *
 * It counts only the knocks of whoever is NOT recognised. At home every
 * phone shares one address, and a restart brings them all back at once:
 * counting those too, the budget went in seconds and the phones locked
 * themselves out - each refusal answered by another knock half a second
 * later, which is how a brake becomes a wall. A phone that has just
 * signed for itself is not trying anything.
 *
 * Higher than it was, as well: thirty was stingy for a household behind
 * one address.
 */
const JOIN_LIMIT = Number(process.env.JOIN_LIMIT || 120);
/**
 * And for everybody together: a limit per address is no limit for
 * whoever has many addresses. Well above what the phones of a small
 * server ever do in a minute, and well below what guessing needs.
 */
const JOIN_LIMIT_ALL = Number(process.env.JOIN_LIMIT_ALL || 600);
const JOIN_WINDOW_MS = 60_000;

/** @type {Map<string, number[]>} moments of the recent attempts per IP */
const joinAttempts = new Map();

/**
 * Who may speak for the client's address.
 *
 * Behind the reverse proxy the real address is in X-Forwarded-For, and
 * the proxy is the only one who can reach us to write it: the server
 * listens on loopback. Published on an address of its own - Docker, a
 * LAN - the header is whatever the client chose to send, and a client
 * that names a new address at every knock is never counted twice. So
 * the header is believed only from the proxies named in TRUSTED_PROXY,
 * or, with none named, only while we listen on loopback.
 */
const LOOPBACK = /^(127\.|::1$|localhost$)/;
const TRUSTED_PROXY = new Set(
  (process.env.TRUSTED_PROXY || '').split(',').map((a) => a.trim()).filter(Boolean),
);
const bareAddress = (a) => String(a || '').replace(/^::ffff:/, '');
function trustsHeaderFrom(remote) {
  if (TRUSTED_PROXY.size > 0) return TRUSTED_PROXY.has(bareAddress(remote));
  return LOOPBACK.test(HOST);
}

/**
 * The client's address, read from the right.
 *
 * A proxy does not replace X-Forwarded-For: it adds the address it was
 * reached from at the end, after whatever the request already carried.
 * The first entry was the client's own writing - a new one at every
 * knock went past the brake, and the refusals fail2ban reads named
 * whoever the client liked. The last one is the proxy's; behind a chain
 * of them, the ones named in TRUSTED_PROXY are passed over.
 */
function clientIp(req) {
  const remote = bareAddress(req.socket?.remoteAddress) || 'unknown';
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd !== 'string' || fwd.length === 0 || !trustsHeaderFrom(remote)) return remote;
  const hops = fwd.split(',').map((a) => bareAddress(a.trim())).filter(Boolean);
  while (hops.length > 1 && TRUSTED_PROXY.has(hops[hops.length - 1])) hops.pop();
  return hops[hops.length - 1] || remote;
}

/** @type {number[]} moments of the recent attempts, from everywhere */
let allAttempts = [];

/**
 * True if this address, or everybody together, has already used up
 * the attempts allowed.
 */
function tooManyJoins(ip) {
  const now = Date.now();
  const recent = (joinAttempts.get(ip) || []).filter((t) => now - t < JOIN_WINDOW_MS);
  recent.push(now);
  joinAttempts.set(ip, recent);
  allAttempts = allAttempts.filter((t) => now - t < JOIN_WINDOW_MS);
  allAttempts.push(now);
  return recent.length > JOIN_LIMIT || allAttempts.length > JOIN_LIMIT_ALL;
}

// Every now and then we tidy up, so as not to keep old addresses in
// memory.
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of joinAttempts) {
    const recent = times.filter((t) => now - t < JOIN_WINDOW_MS);
    if (recent.length === 0) joinAttempts.delete(ip);
    else joinAttempts.set(ip, recent);
  }
}, JOIN_WINDOW_MS).unref?.();

const MODES = ['listening', 'active'];

/** @type {Map<string, Set<import('ws').WebSocket>>} presences per pairId */
const rooms = new Map();

/**
 * The day of a room, for the owner's list: see noteVisit. At every
 * coming in, and again every hour for those that stay - a pair may keep
 * the same sockets for days, and a day with no coming in is still a day
 * they had each other.
 */
function countVisit(roomId, set) {
  noteVisit(roomId, [...set].map((p) => p.pub).filter(Boolean), set.size >= 2);
}
setInterval(() => {
  for (const [roomId, set] of rooms) if (set.size) countVisit(roomId, set);
}, 3600_000).unref?.();

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

/** Hands the mail over, if there is any. */
function deliverMail(ws, items) {
  if (items.length === 0) return;
  console.log(`[duetto] ${ws.who || '?'} takes ${items.length} letter(s) at the door`);
  send(ws, { type: 'mail', items });
}

function peersOf(roomId, exclude) {
  const set = rooms.get(roomId);
  if (!set) return [];
  return [...set].filter((c) => c !== exclude);
}

/**
 * Departures on the point of coming back.
 *
 * A drop is usually a change of network: the same phone is back within
 * a couple of seconds, on a fresh socket. Announcing the departure the
 * instant the old socket closes made everybody downstream flinch for
 * nothing - the waiting line flicked to "disconnected", the headless
 * notification rewrote itself, and a knock in that window was refused -
 * only for the return to cancel it all a breath later. So a `dropped`
 * departure is held for a few seconds first: if the same side is back
 * in the room when the wait runs out, nobody is told anything (their
 * rejoining already announced them); if not, the departure goes out as
 * before, a little later.
 *
 * A goodbye is not held: whoever said it has really gone.
 *
 * Keyed by room and side, because the side is the device: whatever
 * socket it comes back on, it is the same phone returning.
 *
 * @type {Map<string, { timer: NodeJS.Timeout, peerId: string,
 *   knocks: { name: string, at: number }[],
 *   mode?: string, since?: number, present?: number }>}
 */
const returning = new Map();

/**
 * The last departure from each room: which side, when, and how.
 *
 * Whoever connects and finds the other one gone used to learn only
 * that: gone. When, and whether by a goodbye or a dropped line, was
 * known to the phone that had watched it happen and to nobody else - a
 * phone that came back after a restart said "unreachable" about
 * somebody who had disconnected on purpose, and could say no time at
 * all. The server saw the moment: it keeps it, and tells it.
 *
 * In memory: a restart of the server forgets it, and then the phones
 * simply say no time, as they did before.
 *
 * Keyed by room and side, like `returning`: both may be away, and each
 * wants to hear about the other.
 *
 * @type {Map<string, { at: number, reason: 'bye'|'dropped' }>}
 */
const departed = new Map();

/** The other side's departure, for whoever is on `side`; null if none is known. */
/**
 * The states the last shutdown left behind, per room and side, for the
 * phones coming back after a restart: whoever rejoins in the same state
 * within RESUME_MS carries on from its old moment. Past that it counts
 * as an ordinary return, and the moment starts again.
 *
 * @type {Map<string, { mode: string, since: number, present?: number }>}
 */
const resumable = new Map();
const RESUME_MS = ms(process.env.RESUME_MS, 10 * 60_000);
let resumableUntil = 0;
{
  const saved = takeMoments();
  if (saved && Date.now() - Number(saved.saved) < RESUME_MS) {
    resumableUntil = Number(saved.saved) + RESUME_MS;
    for (const st of saved.states ?? []) {
      if (st?.room && st?.side && st?.mode && Number(st.since) > 0) {
        resumable.set(`${st.room}\n${st.side}`, {
          mode: st.mode, since: Number(st.since), present: Number(st.present) || undefined,
        });
        // Connected before the restart and not back yet: out of reach
        // since the restart, and the other is told so - "unreachable
        // since 19:12:24" - until it returns, which wipes this out.
        departed.set(`${st.room}\n${st.side}`, { at: Number(saved.saved), reason: 'dropped' });
      }
    }
    for (const d of saved.departed ?? []) {
      if (d?.key && Number(d.at) > 0) {
        departed.set(d.key, { at: Number(d.at), reason: d.reason === 'bye' ? 'bye' : 'dropped' });
      }
    }
    console.log(`[duetto] moments from before the restart: ${resumable.size} state(s), `
      + `${departed.size} departure(s)`);
  }
}

/**
 * The state of a phone that dropped without a goodbye, kept a minute.
 *
 * An update of the app, or the phone restarting it, takes a few
 * seconds - more than the grace of `returning` - and a phone in the
 * channel since 18:51 came back from one "in the channel since 19:02".
 * Back in the same state within the minute, it carries on; away
 * longer, it was really out of reach, and its moment starts again.
 *
 * @type {Map<string, { mode: string, since: number, until: number, present?: number }>}
 */
const recentlyGone = new Map();
const RECENT_MS = ms(process.env.RECENT_MS, 60_000);
/** out and back within this is not a new stretch: its moment carries on */
const QUICK_RETURN_MS = ms(process.env.QUICK_RETURN_MS, 30_000);

/** What a phone that dropped a moment ago was doing, taken once. */
function recentFor(roomId, side) {
  if (!side) return null;
  const key = `${roomId}\n${side}`;
  const st = recentlyGone.get(key);
  recentlyGone.delete(key);
  return st && Date.now() <= st.until ? st : null;
}

/** What was left before a restart for this side, taken once. */
function resumeFor(roomId, side) {
  if (!side || Date.now() > resumableUntil) return null;
  const key = `${roomId}\n${side}`;
  const st = resumable.get(key);
  resumable.delete(key);
  return st ?? null;
}

/**
 * The phone's own word on its moments, for when the server no longer
 * remembers it.
 *
 * Past RECENT_MS a phone that dropped is forgotten, and its return
 * started everything again. On 21 November a phone was without signal
 * for an hour, and "available since" and "in the channel since" came
 * back as the moment the signal did. Only the phone knows that it
 * never left: Duetto running all along, and nobody making it
 * unavailable. It says so by sending back the moments this server gave
 * it (see `kept` in signaling.ts), so they are on this server's clock,
 * not on the phone's.
 *
 * Taken only when the server knows nothing better (see the join), and
 * only moments of the past. A phone speaks only for itself, and what
 * it says is only read on a screen. `until` is now: the stretch it was
 * in before is long over, and going back to it starts a new one.
 *
 * @returns {{ mode?: string, since?: number, present: number, until: number } | null}
 */
function keptBy(kept, now) {
  if (!kept || typeof kept !== 'object') return null;
  const past = (v) => Number.isFinite(v) && v > 0 && v <= now;
  const present = Number(kept.available);
  if (!past(present)) return null;
  const since = Number(kept.since);
  return {
    mode: MODES.includes(kept.mode) ? kept.mode : undefined,
    // Never before being available: in a state since before being
    // there at all would be a moment that cannot be.
    since: past(since) ? Math.max(since, present) : undefined,
    present,
    until: now,
  };
}

function goneFor(roomId, side) {
  if (side !== 'A' && side !== 'B') return null;
  return departed.get(`${roomId}\n${side === 'A' ? 'B' : 'A'}`) ?? null;
}
const GRACE_MS = ms(process.env.PEER_LEFT_GRACE_MS, 4000);

function holdDeparture(roomId, ws, at) {
  const key = `${roomId}\n${ws.side}`;
  const held = returning.get(key);
  if (held) clearTimeout(held.timer);
  const timer = setTimeout(() => {
    returning.delete(key);
    // Looked up now, not captured then: the room may have been emptied
    // and remade in the meantime, and whoever is in it NOW is the one
    // owed the news.
    const set = rooms.get(roomId);
    if (!set) return;
    for (const peer of set) {
      send(peer, { type: 'peer-left', peerId: ws.peerId, reason: 'dropped', at });
    }
  }, GRACE_MS);
  timer.unref?.();
  returning.set(key, {
    timer, peerId: ws.peerId, knocks: held?.knocks ?? [],
    // What they were doing and since when: coming back within the
    // grace, in the same state, they carry on from where they were.
    mode: ws.mode, since: ws.since, was: ws.was, present: ws.present,
    // And how long a drop keeps that state, as in `recentlyGone`.
    until: at + RECENT_MS,
  });
}

function leaveRoom(ws) {
  const roomId = ws.roomId;
  if (!roomId) return;
  const set = rooms.get(roomId);
  if (!set) return;
  set.delete(ws);
  console.log(`[duetto] ${ws.who || ws.name || '?'} out of room ${roomId.slice(0, 4)}… `
    + `(${ws.saidBye ? 'bye' : ws.replaced ? 'replaced' : 'dropped'}, ${set.size} left)`);
  // If this connection has been replaced by the same device hooking up
  // again, the other one must see no departure at all: the place is
  // taken once more, and announcing it would bring the good connection
  // down.
  if (!ws.replaced) {
    const at = Date.now();
    if (ws.side && ws.mode && ws.since) {
      // A goodbye too, for half a minute: out for good and straight
      // back in is a test, not a new stretch.
      recentlyGone.set(`${roomId}\n${ws.side}`, {
        mode: ws.mode, since: ws.since,
        until: at + (ws.saidBye ? QUICK_RETURN_MS : RECENT_MS),
        was: ws.was,
        present: ws.present,
      });
    }
    if (ws.side) {
      departed.set(`${roomId}\n${ws.side}`, { at, reason: ws.saidBye ? 'bye' : 'dropped' });
    }
    // The reason changes what the other one has to do: whoever said
    // goodbye has really gone, and their picture can disappear at once;
    // whoever dropped is most likely changing network and will be back
    // within seconds - so their departure is held a moment (see
    // `returning`), and only announced if they really stay away.
    if (!ws.saidBye && ws.side) {
      holdDeparture(roomId, ws, at);
    } else {
      const reason = ws.saidBye ? 'bye' : 'dropped';
      for (const peer of set) send(peer, { type: 'peer-left', peerId: ws.peerId, reason, at });
    }
  }
  if (set.size === 0) rooms.delete(roomId);
  ws.roomId = null;
}

/** The name shown in the other's notifications: cleaned, we do not trust it. */
// --- Reports to GitLab ------------------------------------------------

async function gitlab(path, init = {}) {
  const res = await fetch(
    `${GITLAB_URL}/api/v4/projects/${encodeURIComponent(GITLAB_PROJECT)}${path}`,
    { ...init, headers: { 'PRIVATE-TOKEN': GITLAB_TOKEN, ...(init.headers || {}) } },
  );
  if (!res.ok) throw new Error(`gitlab-${res.status}`);
  return res.json();
}

/**
 * The work item of the person named on the invitation: among the open
 * ones whose title holds the name, the one titled "Beta tester: ..."
 * first - the title our link puts - else the first found. `betaOnly`:
 * a beta tester's or none, as a report wants (see whereReportGoes).
 */
async function findWorkItem(name, { betaOnly = false } = {}) {
  const clean = String(name || '').trim();
  if (!clean || clean === 'Someone') return null;
  const list = await gitlab(
    `/issues?state=opened&in=title&search=${encodeURIComponent(clean)}&per_page=20`,
  );
  if (!Array.isArray(list) || list.length === 0) return null;
  const lower = clean.toLowerCase();
  const titled = list.filter((i) => String(i.title || '').toLowerCase().includes(lower));
  const betas = titled.filter((i) => BETA_TITLE.test(String(i.title || '')));
  // "Lore" is in "Beta tester: Lorenzo" as well: the one whose title
  // says the name and nothing else comes first.
  const beta = betas.find((i) => String(i.title).replace(BETA_TITLE, '').trim().toLowerCase() === lower)
    || betas[0];
  const pick = beta || (betaOnly ? null : titled[0]) || null;
  return pick ? { iid: pick.iid, url: pick.web_url, beta: pick === beta } : null;
}
/** "Beta tester: Name", the title the link of the README puts. */
const BETA_TITLE = /^beta tester\b\s*[:\-–—]?\s*/i;

/**
 * Where a report goes, and in whose name it is told: a beta tester's
 * work item, and no other.
 *
 * The name the app says - "Name on the work item", in its settings -
 * used to choose among every work item open, and anybody let in could
 * write in the project's name on any of them. Now the list chooses: a
 * phone let in by an invitation reports on the work item of that
 * invitation's name, the other half of a pair on the work item of
 * whoever brought it along - known here by that name and a "+", see
 * asGuest. The name said in the app is still what it was made for:
 * the invitation's name that finds no work item, or a phone of the
 * house's owner, who was invited by nobody. A name said finds nothing
 * but a beta tester's either.
 *
 * Told in the name that found the work item: in its title already, it
 * says nothing the work item does not.
 */
async function whereReportGoes(ws, said) {
  const known = String(ws.who || '');
  const host = ws.opens === true ? known : known.replace(/\+$/, '');
  const byList = host ? await findWorkItem(host, { betaOnly: true }) : null;
  if (byList) return { item: byList, who: ws.opens === true ? host : `${host}+` };
  const bySaid = said && said !== 'Someone' ? await findWorkItem(said, { betaOnly: true }) : null;
  return bySaid ? { item: bySaid, who: said } : null;
}

/**
 * One line of what a phone says of itself - its Duetto, its make -
 * for a note: no line break, no sign that is not text, no backquote;
 * then it goes between backquotes, where GitLab reads nothing.
 *
 * It went in as it came. A line break and then "/close", "/title ..."
 * or "/confidential", and GitLab, reading the start of every line of a
 * note for a quick action, would have done it with the project's token.
 */
function oneLine(raw, max = 80) {
  return String(raw || '').replace(/[\p{Cc}\p{Zl}\p{Zp}`]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
const code = (s) => (s ? `\`${s}\`` : '');

/**
 * Somebody's words, written in the project's name: shown, and nothing
 * more.
 *
 * GitLab acts on what a note says: "@name" mails that person, "#12" or
 * a link to another work item writes a line on it - in any project it
 * can see - and a link or a picture is followed by whoever reads it,
 * or loaded for them. A report is anybody's words. So a sign of
 * markdown is written as itself, with a backslash before it; between
 * "@", "#", "!", "&", "$", "%" and what follows, and inside "://", goes
 * a joiner nobody sees, which GitLab does not read across. Line breaks
 * are the caller's: one line goes in here.
 */
const JOINER = '\u2060';
function inert(line) {
  return String(line || '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[\\`*_[\]<>|~]/g, '\\$&')
    .replace(/([@#!&$%])(?=\S)/g, `$1${JOINER}`)
    .replace(/:\/\//g, `:${JOINER}//`);
}

const REPORT_MAX_BYTES = 6 * 1024 * 1024;
/**
 * A report is written in the project's name in a public place, costs
 * GitLab a call per file, and is held here whole until its end: a few
 * an hour from each phone, a few at a time from all of them, and a
 * journal's worth of files in each - three days of ours and of the
 * other sides'.
 */
const REPORTS_PER_HOUR = 6;
const REPORTS_AT_ONCE = 4;
const REPORT_MAX_FILES = 24;
/** @type {Map<string, number[]>} reports begun in the last hour, per card */
const reportsBegun = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [who, times] of reportsBegun) {
    if (times.every((t) => now - t >= 3600_000)) reportsBegun.delete(who);
  }
}, 3600_000).unref?.();

/**
 * The invitation, written on the work item of whoever asked for it.
 *
 * In the open, where the work item is: GitLab has no private message,
 * and the only private place in it - a confidential work item - either
 * hides the invitation from the very person it is for, or asks them to
 * publish a way of reaching them, which is worse. An invitation is
 * spent at the first use: if a passer-by takes it, the tester says it
 * does not work, that phone goes off the list and another invitation
 * is made.
 */
async function handleInviteNote(ws, msg) {
  // The owner's, as the invitations are: anybody in a room used to be
  // able to have the project write a link of their choosing on a work
  // item of their choosing - and open it, shut or not.
  if (!ws.invites) {
    send(ws, { type: 'invite-note-result', ok: false, error: 'not-yours' });
    return;
  }
  if (!reportsOpen()) {
    send(ws, { type: 'invite-note-result', ok: false, error: 'no-road' });
    return;
  }
  // And only an invitation of this house, still good: the code the link
  // ends with is looked up, and the name and the day it runs out are the
  // invitation's own, not what the message says.
  const link = String(msg.link || '').trim();
  const code = /^(?:https?:\/\/\S{1,200}?\/duetto\/i|duetto:\/\/\S{1,200}?\/invite)\/([A-Za-z0-9-]{4,16})\/?$/
    .exec(link)?.[1];
  const invitation = code ? invitationOf(code) : null;
  if (!invitation) {
    send(ws, { type: 'invite-note-result', ok: false, error: 'bad-link' });
    return;
  }
  const name = cleanName(invitation.name);
  // The day it runs out, said in the note's own tongue.
  let until = '';
  const when = new Date(String(invitation.expires || ''));
  if (!Number.isNaN(when.getTime())) {
    until = when.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
  const item = await findWorkItem(name);
  if (!item) {
    send(ws, { type: 'invite-note-result', ok: false, error: 'no-work-item' });
    return;
  }
  // Open, if it was born shut. The link that opens a beta tester's work
  // item used to ask for a confidential one, and every app still on
  // that version goes on making them: it is not the tester's choice,
  // it is ours from before. The invitation goes in the open now, and a
  // shut item would only keep out the people who come to help. A beta
  // tester's own and nothing else: another work item shut was shut by
  // somebody, on purpose.
  if (item.beta) {
    await gitlab(`/issues/${item.iid}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confidential: false }),
    }).catch(() => { /* already open, or not ours to open */ });
  }
  const body = [
    'Welcome aboard, and thank you for wanting to try Duetto.',
    `Here is your invitation, ${link}`,
    'Tap it on the phone: with Duetto installed it opens the app, with the server inside, so'
      + ' there is nothing to type; without, the page says where to get Duetto.'
      + (until ? ` It is used once, and it works until ${until}.` : ' It is used once.'),
    'If you would rather type: open Duetto and, in the first screen, paste the link, or'
      + ' write the server and the code the link ends with.',
    // The other phone needs no invitation. On 28 October a tester asked
    // for another one, the first having run out: it had been used, on
    // the tester's phone, and what had run out was the pairing link for
    // the second phone - which then came in by a second invitation.
    'One invitation is enough, and it is for your phone. The other phone - the other'
      + ' person\'s, or a second one of yours - needs none: once yours is in, Duetto shows a'
      + ' pairing code, as a QR code to hold up to the other phone or as a link to send. A link'
      + ' waits a day; after that, Settings, "Server and pairs", "Add a connection" makes a new one.',
    'Please keep the app at the latest version:'
      + ' https://gitlab.com/paolobenve/duetto/-/releases - what F-Droid has can be a few days'
      + ' behind, and at this age Duetto is mended often.',
    'Then, in Settings, open the "Diagnostics" tab and turn the diagnostics on: from there you'
      + ' can share the journal and send your reports, and they land here.',
  ].join('\n\n');
  await gitlab(`/issues/${item.iid}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  console.log(`[duetto] invitation for ${name} written on ${item.url}`);
  send(ws, { type: 'invite-note-result', ok: true, url: item.url });
  // And kept with the invitation, for every phone of the owner: see noteInvitation.
  if (noteInvitation(code)) tellOwners();
}

/**
 * A report comes in parts, under the message ceiling: "begin" with the
 * words, "file" pieces by name, "end". On the end it is written on the
 * work item: the person's name in the first line - the note is the
 * project's, but who speaks is said - their words quoted, the journal
 * attached.
 */
async function handleReport(ws, msg) {
  if (!reportsOpen()) {
    send(ws, { type: 'report-result', ok: false, error: 'no-road' });
    return;
  }
  const part = String(msg.part || '');
  if (part === 'begin') {
    ws.report = null;
    // See REPORTS_PER_HOUR. Counted per card: a phone in a room always
    // has one, on a house with a list.
    const who = ws.pub || ws.ip;
    const now = Date.now();
    const begun = (reportsBegun.get(who) || []).filter((t) => now - t < 3600_000);
    if (begun.length >= REPORTS_PER_HOUR) {
      send(ws, { type: 'report-result', ok: false, error: 'too-many' });
      return;
    }
    if ([...wss.clients].filter((peer) => peer.report).length >= REPORTS_AT_ONCE) {
      send(ws, { type: 'report-result', ok: false, error: 'busy' });
      return;
    }
    begun.push(now);
    reportsBegun.set(who, begun);
    ws.report = {
      // The name on the work item, when the person says one: the
      // invitation's name may find none, or there may be no invitation
      // - the house's owner. See whereReportGoes.
      name: saidName(String(msg.name || '')),
      text: String(msg.text || '').slice(0, 20000),
      version: oneLine(msg.version),
      phone: oneLine(msg.phone),
      files: new Map(),
      bytes: 0,
    };
    return;
  }
  const r = ws.report;
  if (!r) return;
  if (part === 'file') {
    const name = String(msg.name || 'journal.csv').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const text = String(msg.text || '');
    r.bytes += text.length;
    // A new name for every empty piece was a new file each time: held
    // here without end, and sent to GitLab one by one.
    if (r.bytes > REPORT_MAX_BYTES || (!r.files.has(name) && r.files.size >= REPORT_MAX_FILES)) {
      ws.report = null;
      send(ws, { type: 'report-result', ok: false, error: 'too-big' });
      return;
    }
    r.files.set(name, (r.files.get(name) || '') + text);
    return;
  }
  if (part !== 'end') return;
  ws.report = null;
  const where = await whereReportGoes(ws, r.name);
  if (!where) {
    send(ws, { type: 'report-result', ok: false, error: 'no-work-item' });
    return;
  }
  const { item, who } = where;
  const shown = inert(who);
  const version = r.version ? `Duetto ${code(r.version)}` : '';
  const attachments = [];
  for (const [name, text] of r.files) {
    const form = new FormData();
    form.append('file', new Blob([text], { type: 'text/plain' }), name);
    const up = await gitlab('/uploads', { method: 'POST', body: form });
    if (up && up.markdown) attachments.push(up.markdown);
  }
  // Each line quoted, so that none starts a quick action; and each
  // made inert. A carriage return alone is a line break too.
  const quoted = r.text.trim()
    ? r.text.trim().split(/\r\n?|\n/).map((l) => `> ${inert(l)}`).join('\n')
    : '';
  /*
   * The journal in an internal note: the work item is open to anybody,
   * and the journal - the sender's and the other person's, who sends it
   * to that phone - says when the two talked, from where, how. Internal
   * notes are seen by the project's members only, and the files' links
   * are written nowhere else. First, so that if GitLab will not take it
   * the report stops here and nothing goes in the open.
   */
  if (attachments.length) {
    await gitlab(`/issues/${item.iid}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: `Journal of _${shown}_'s report${version ? `, ${version}` : ''}: ${attachments.join(' ')}`,
        internal: true,
      }),
    });
  }
  const body = [
    [`**Report from _${shown}_**`, version, code(r.phone)].filter(Boolean).join(' · '),
    quoted,
    attachments.length ? 'Journal: in an internal note, for the developers only.' : '',
  ].filter(Boolean).join('\n\n');
  await gitlab(`/issues/${item.iid}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  console.log(`[duetto] report from ${who} on ${item.url}`);
  send(ws, { type: 'report-result', ok: true, url: item.url });
}

function cleanName(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return 'Someone';
  return s.replace(/[\r\n]/g, ' ').slice(0, 32);
}

/**
 * The name the phone gave, or nothing.
 *
 * `cleanName` fills an empty name with "Someone", which is right for
 * the notifications and wrong for the list: a phone with no name set
 * was written down as "Someone" for good. Here an empty name stays
 * empty, and the list keeps what it had.
 */
function saidName(raw) {
  const s = cleanName(raw);
  return s === 'Someone' ? '' : s;
}

/** The make and model the phone says it is, for telling two apart. */
function cleanModel(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.replace(/[\r\n]/g, ' ').slice(0, 40);
}
/** "0.9.16 (364)", as the app says it; older apps say nothing. */
function cleanVersion(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return /^[\w.\- ()]{1,24}$/.test(s) ? s : '';
}

const httpServer = createServer((req, res) => {
  // We accept both /healthz and /any/prefix/healthz: in front there may
  // be a proxy that forwards the path without rewriting it (HAProxy) or
  // one that rewrites it (Apache, nginx). This way it works either way.
  if (req.url === '/healthz' || req.url.endsWith('/healthz')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, turn: !!turnConfig() }));
    return;
  }
  // The page a link opens: see bouncePage.
  const page = bouncePage(req, latestRelease());
  if (page) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page);
    return;
  }
  res.writeHead(426, { 'content-type': 'text/plain' });
  res.end('Upgrade Required: this endpoint speaks WebSocket only.\n');
});

const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MESSAGE_BYTES });

wss.on('connection', (ws, req) => {
  ws.ip = clientIp(req);
  /** The last proof that they are there: now, having just arrived. */
  ws.lastSeen = Date.now();
  /** When a tap was sent to them with no answer yet. */
  ws.pingSentAt = null;
  /**
   * A number picked now, for this connection alone.
   *
   * The phone signs it to show it holds the secret half of its key. A
   * signature made for one connection is worth nothing on the next, so
   * there is nothing to steal by listening - and nothing to replay.
   */
  ws.nonce = randomBytes(16).toString('base64');
  // door 2: sign the name dialed along with the number (see signed).
  send(ws, { type: 'hello', nonce: ws.nonce, ...(HOST_NAMES.size > 0 ? { door: 2 } : {}) });
  ws.peerId = randomUUID();
  ws.roomId = null;
  ws.joined = false;
  /** since when it is nobody: see SILENT_MS */
  ws.idleSince = Date.now();
  ws.mode = 'listening';
  ws.side = null;     // 'A' or 'B': it identifies the device
  ws.replaced = false; // replaced by the same device
  ws.saidBye = false;  // said "bye": a wanted exit, not a drop
  ws.name = 'Someone';

  ws.on('pong', () => {
    ws.pingSentAt = null;
    ws.lastSeen = Date.now();
  });

  /**
   * What a message makes go wrong goes wrong for its own connection.
   *
   * A throw in here went up to the process, and the process left on
   * it: a `null` - valid JSON, and no message - sent by anybody who
   * knew the address brought every pair down at once, as many times
   * as it was sent. The connection that said it is closed instead: its
   * state is the one in doubt, and an app comes back on a fresh one by
   * itself.
   */
  ws.on('message', (data, isBinary) => {
    try {
      takeMessage(data, isBinary);
    } catch (e) {
      const where = /\w+\.js:\d+/.exec(String(e?.stack || ''))?.[0] || '?';
      console.warn(`[duetto] a message from ${ws.who || ws.ip} failed: ${e?.message || e} (${where})`);
      try { ws.close(1011, 'failed'); } catch { /* noop */ }
    }
  });

  function takeMessage(data, isBinary) {
    // A message is proof enough that they are there, and it has just
    // refreshed the NAT mapping: we push the next tap further ahead.
    // It also forgives a pending ping: a phone busy talking may well
    // answer the pong late, and terminating a connection that is
    // actively speaking would be the one way to get this exactly wrong.
    ws.lastSeen = Date.now();
    ws.pingSentAt = null;
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', error: 'invalid-json' });
      return;
    }
    // A message is an object: `null`, a number, a list are JSON and no
    // message at all.
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      send(ws, { type: 'error', error: 'invalid-json' });
      return;
    }

    // --- 0) The door, before coming in ------------------------------------
    // A phone may show its card and ask what this server is to it,
    // without joining any room: it is how the first screen learns what
    // to ask for. And having shown it, an owner's phone may do the
    // owner's business - invite, look at the list - with no room to
    // join yet, which is exactly the case of a server just taken.
    if (!ws.joined && msg.type === 'door') {
      answerDoor(ws, msg);
      return;
    }
    if (!ws.joined && ws.atDoor && isOwnersBusiness(msg.type)) {
      ownersBusiness(ws, msg);
      return;
    }
    // And the two things anybody known may say, from the door or from
    // a room: "this pair is broken", and "I am leaving this server".
    if (msg.type === 'broken' && (ws.joined || ws.atDoor)) {
      pairBroken(ws, msg);
      return;
    }
    if (msg.type === 'leave' && (ws.joined || ws.atDoor)) {
      leaveServer(ws);
      return;
    }
    // A phone handing its place over to another, and the other one: at
    // the door, before any room. See the hand-over below.
    if (!ws.joined && isHandover(msg.type)) {
      handoverMessage(ws, msg);
      return;
    }

    // --- 1) Handshake ---------------------------------------------------
    if (!ws.joined) {
      if (msg.type !== 'join') {
        send(ws, { type: 'error', error: 'expected-join' });
        return;
      }
      const roomId = typeof msg.room === 'string' ? msg.room.trim() : '';
      if (!roomId || roomId.length > 128) {
        send(ws, { type: 'error', error: 'bad-room' });
        ws.close(4002, 'bad-room');
        return;
      }
      // The room is looked up but not yet written down: a join that is
      // turned away at the door must leave no trace, or refused attempts
      // with made-up room names would pile up in the map forever.
      const set = rooms.get(roomId) ?? new Set();

      /**
       * The door, before anything else is said - the relay's
       * credentials included, which otherwise travel in the very first
       * message to whoever knocks.
       *
       * With a list of phones, the door is a signature; failing that, a
       * word; failing that too, it is open. The attempt has just been
       * counted, so trying keys costs JOIN_LIMIT a minute, like trying
       * pairing codes.
       */
      const known = doorIsShut()
        ? whoIsThere(msg, ws.nonce) || asGuest(msg, ws.nonce, roomId, set)
        : null;

      // The brake, for whoever is not recognised: see JOIN_LIMIT.
      if (!known && tooManyJoins(ws.ip)) {
        send(ws, { type: 'error', error: 'too-many-attempts' });
        ws.close(4004, 'too-many-attempts');
        return;
      }

      /**
       * The first phone adopts the server.
       *
       * Setting a server up ended at a command line: the first phone's
       * card had to be copied into the `.env` by hand, and until then
       * the door stood open to anybody at all. Now a knock at a server
       * with nobody on its list writes that phone down as its owner,
       * and the door shuts behind it - with the key of the server, when
       * the operator has set one: only whoever knows it can be adopted.
       * The name is provisional: the phone says what it is called at
       * the first hello.
       *
       * A house already taken is not taken here. The key used to bring
       * a new card home in a join too, and every app sent it at every
       * join: a phone taken off the list came back as an owner at its
       * next connection, by itself. A taken house changes hands at the
       * door alone, with the key typed and the house asked for (see
       * answerDoor).
       */
      const adopted = !known && !doorIsShut() && signed(msg, ws.nonce) && keyIsRight(msg.key)
        ? takeHouse(saidName(msg.name) || 'the first phone', String(msg.pub),
          cleanModel(msg.model))?.name ?? null
        : null;
      if (adopted) {
        console.log(`[duetto] ${adopted} takes the server: `
          + `phone ${String(msg.pub).slice(0, 12)}…`);
      }

      if (doorIsShut() && !adopted) {
        const who = known;
        if (!who) {
          // Which room, and which app: a phone knocking for days at a
          // room taken away, with an app too old for the link it was
          // sent, looked like any stranger.
          console.log(`[duetto] turned away: ${String(msg.pub || 'no key').slice(0, 12)}`
            + ` from ${ws.ip}, room ${roomId.slice(0, 4)}…, app ${cleanVersion(msg.version) || '?'}`);
          // A room taken away from the other side: its guest, known in
          // that room alone, is nobody here any more, and was told only
          // "stranger" - its app knocked every minute for days. The
          // server remembers the room was broken: said first, in the
          // words every app already knows, then the same "no".
          if (isBroken(roomId)) send(ws, { type: 'pair-broken', room: roomId });
          // The same "no" as always, with the reason beside it: an
          // invitation that did not work is not a missing invitation,
          // and the app can only say so if it is told.
          send(ws, { type: 'error', error: 'not-allowed', reason: refusalReason(msg) });
          ws.close(4006, 'not-allowed');
          return;
        }
        // What the phone says of itself now, kept on the list. A guest
        // is known by their card alone: it is kept too, so that a pair
        // broken from the other side can find them.
        ws.pub = String(msg.pub || '');
        ws.who = refresh(ws.pub, saidName(msg.name), cleanModel(msg.model), cleanVersion(msg.version))
          || who.name;
        ws.opens = who.opens === true;
        ws.invites = who.invites === true;
        // The room belongs to whoever may open one: it is written down
        // now, so that the other half can be let in beside them. But
        // not somebody else's room: see mayOpen.
        if (ws.opens) {
          if (!mayOpen(roomId, ws.who, ws.pub, set)) {
            console.log(`[duetto] ${ws.who} turned away from a room that is not theirs`);
            send(ws, { type: 'error', error: 'not-allowed', reason: 'taken-room' });
            ws.close(4006, 'not-allowed');
            return;
          }
          noteRoom(roomId, ws.who, ws.pub);
        }
      } else if (adopted) {
        ws.pub = String(msg.pub || '');
        ws.who = adopted;
        ws.opens = true;
        ws.invites = true;
        noteRoom(roomId, adopted, ws.pub);
      } else if (!keyIsRight(msg.key)) {
        send(ws, { type: 'error', error: 'not-allowed', reason: 'bad-key' });
        ws.close(4006, 'not-allowed');
        return;
      } else {
        // An open door: everybody may open connections, as always.
        ws.opens = true;
      }

      // The side ('A' or 'B') identifies the DEVICE, not the connection:
      // it is fixed at pairing and never changes. If we find a connection
      // of the same side, it is the same phone hooking up again after a
      // change of network, and it takes its place back.
      //
      // Without this, whoever loses the network finds both places taken -
      // one of them by themselves - and is turned away as though they
      // were a third device, until the heartbeat notices the dead
      // connection: up to a minute of "pair full" for no reason.
      const side = msg.side === 'A' || msg.side === 'B' ? msg.side : null;
      /** the same phone's state a moment ago, if it is coming back */
      let before = null;
      if (side) {
        for (const peer of [...set]) {
          if (peer.side === side) {
            before = { mode: peer.mode, since: peer.since, was: peer.was, present: peer.present };
            peer.replaced = true;
            send(peer, { type: 'error', error: 'replaced' });
            try { peer.close(4005, 'replaced'); } catch { /* noop */ }
            set.delete(peer);
          }
        }
      }

      if (set.size >= MAX_PER_ROOM) {
        send(ws, { type: 'error', error: 'room-full' });
        ws.close(4003, 'room-full');
        return;
      }

      ws.side = side;
      // Only now, past the door, does the room really exist.
      rooms.set(roomId, set);
      const others = peersOf(roomId, ws);
      set.add(ws);
      ws.roomId = roomId;
      ws.joined = true;
      ws.name = cleanName(msg.name);
      ws.mode = MODES.includes(msg.mode) ? msg.mode : 'listening';
      // Since when this phone is in this state. A phone coming back on
      // a fresh socket - a change of network - in the state it had is
      // not starting anything: it carries on.
      // Or, away longer than the server remembers, the phone's own word.
      if (!before && side) {
        before = returning.get(`${roomId}\n${side}`) ?? resumeFor(roomId, side)
          ?? recentFor(roomId, side) ?? keptBy(msg.kept, Date.now());
      }
      const now0 = Date.now();
      ws.since = before && before.mode === ws.mode && before.since ? before.since
        // Or the state before that one: out of the channel, gone, and
        // straight back in, within half a minute.
        : before?.was && before.was.mode === ws.mode && now0 < before.was.until ? before.was.since
          : now0;
      /**
       * Back in another state than the one it left: that one is kept, as
       * a change of state keeps it (see 'mode'). Moving to another
       * connection leaves the channel with a goodbye, and the seat that
       * waits for calls is taken at once in its place, listening: it
       * took the moment left by the goodbye and started a stretch of its
       * own, and coming back a few seconds later found the channel
       * starting again from then.
       *
       * Kept as long as the leaving allowed - a minute after a drop, an
       * update say, half a minute after a goodbye - counted from the
       * leaving, not from this return: after an update Duetto is back at
       * once, waiting, and into the channel only when it is opened.
       */
      ws.was = before?.mode && before.mode !== ws.mode && before.since
        ? { mode: before.mode, since: before.since, until: before.until ?? now0 + QUICK_RETURN_MS }
        : before?.was;
      /**
       * Since when this phone is available - on the server, in the
       * channel or waiting - without a break: unlike `since`, going in
       * and out of the channel does not move it, and neither does a
       * return within the grace of a drop or of a goodbye (a change of
       * connection, an update). A longer absence starts it again,
       * unless the phone says it never left: a hole in the coverage,
       * with Duetto running all along (see keptBy).
       */
      ws.present = before?.present || now0;
      // Its own departure is over: it is here.
      if (side) departed.delete(`${roomId}\n${side}`);
      // One line per coming and going, for the questions of the day
      // after: "when did they disappear?". The room by its first
      // figures only: the log is not the place for a whole code.
      console.log(`[duetto] ${ws.who || ws.name || '?'} in room ${roomId.slice(0, 4)}… `
        + `(${set.size} in, ${ws.mode})`);
      // A phone that does not understand this server, or that this
      // server does not understand: it is told on its screen, and here.
      const theirs = Number.isInteger(msg.protocol) && msg.protocol >= 1 ? msg.protocol : 1;
      const theirMin = Number.isInteger(msg.protocolMin) && msg.protocolMin >= 1 ? msg.protocolMin : 1;
      if (theirs < PROTOCOL_MIN || theirMin > PROTOCOL) {
        console.log(`[duetto] ${ws.who || ws.name || '?'} speaks protocol ${theirs} (from ${theirMin}),`
          + ` this server ${PROTOCOL} (from ${PROTOCOL_MIN})`);
      }
      // And for the owner's list, by the day: see noteVisit. The guest's
      // coming counts for the one on the list who was waiting for it.
      countVisit(roomId, set);

      // "polite" in the sense of WebRTC's perfect negotiation: whoever
      // was in the room already gives way if the offers collide.
      // Deterministic, so the two roles never coincide.
      const other = others[0];
      send(ws, {
        type: 'joined',
        peerId: ws.peerId,
        // Since when this phone is in its state: carried over when it
        // is only coming back on a fresh socket.
        since: ws.since,
        // And since when it has been available at all: see ws.present.
        available: ws.present,
        // The other side broke this pair while this phone was away:
        // said now, or it would go on waiting for somebody who is not
        // coming.
        broken: isBroken(roomId),
        // A new phone sits in the other seat, since that day: see
        // handOver in devices.js. Only the other side is told.
        peerNewPhone: newPhoneIn(roomId, ws.pub) ?? undefined,
        // Whether this phone may invite: it is one of those written in
        // the .env. The app shows or hides a whole section on it.
        owner: ws.invites === true,
        // And whether it may open connections of its own. A phone let
        // in beside somebody else may not: telling it lets the app take
        // away a button that would only lead to a closed door.
        opens: ws.opens !== false,
        turn: turnConfig(ws),
        stun: stunConfig(),
        reports: reportsOpen(),
        polite: others.length === 0,
        peerPresent: !!other,
        peerActive: other ? other.mode === 'active' : false,
        peerName: other ? other.name : '',
        // Since when the other is in its state, or when and how it left.
        peerSince: other ? other.since : undefined,
        peerAvailable: other ? other.present : undefined,
        peerGone: other ? undefined : goneFor(roomId, side) ?? undefined,
        // The latest Duetto out, when known: the phone says so if it
        // is behind it (releases.js).
        // Not the preview: the phones are offered releases only.
        latest: latestRelease()?.page ? { ...latestRelease(), preview: undefined } : undefined,
        protocol: PROTOCOL,
        protocolMin: PROTOCOL_MIN,
      });

      // The mail: what the other half of a code handed over as a link
      // left for this card, in whatever room it is met - the presence
      // comes in by its pair's room, the maker of the code by the
      // code's. Taken, it is gone.
      deliverMail(ws, takeMail({ pub: ws.pub, room: roomId }));

      // If this side dropped moments ago, its departure is still being
      // held (see `returning`): they are back, the announcement dies
      // unsaid, and a knock that found nobody in the meantime - a cell
      // change at the wrong instant - is delivered now instead of
      // simply never having happened.
      if (side) {
        const back = returning.get(`${roomId}\n${side}`);
        if (back) {
          clearTimeout(back.timer);
          returning.delete(`${roomId}\n${side}`);
          for (const { name, at } of back.knocks) {
            send(ws, { type: 'notify', reason: 'knock', name, at });
          }
        }
      }

      for (const peer of others) {
        send(peer, {
          type: 'peer-joined',
          peerId: ws.peerId,
          name: ws.name,
          mode: ws.mode,
          since: ws.since,
          available: ws.present,
        });
        // Having just told whoever comes in that the other is there, it
        // is worth making sure it is true, instead of waiting for the
        // heartbeat's next round.
        checkPresence(peer);
        // If they come straight into the channel while the other is only
        // listening, this is the moment to let them know.
        if (ws.mode === 'active' && peer.mode === 'listening') {
          send(peer, { type: 'notify', reason: 'peer-active', name: ws.name, at: ws.since });
        }
      }
      return;
    }

    // --- 2) Change of state ---------------------------------------------
    /**
     * A new name, without leaving the room.
     *
     * The name used to travel only in the join: changing it meant the
     * phone left and came back - a whole connection remade, the sound of
     * entering the channel, a conversation cut for a moment. Now it is
     * said here, written on the seat, and told to the other side; the
     * next join carries it anyway.
     */
    if (msg.type === 'name') {
      const name = cleanName(msg.name);
      if (name === ws.name) return;
      ws.name = name;
      for (const peer of peersOf(ws.roomId, ws)) {
        send(peer, { type: 'peer-name', name: ws.name });
      }
      return;
    }

    if (msg.type === 'mode') {
      const next = MODES.includes(msg.mode) ? msg.mode : null;
      if (!next || next === ws.mode) return;
      const before = ws.mode;
      const now = Date.now();
      /**
       * Out and back in within half a minute is not a new stretch: a
       * test, a slip of the finger, an update. The state left is kept a
       * while, and coming back to it carries its moment on.
       */
      const back = ws.was && ws.was.mode === next && now < ws.was.until ? ws.was.since : 0;
      ws.was = { mode: before, since: ws.since, until: now + QUICK_RETURN_MS };
      ws.mode = next;
      ws.since = back || now;
      // The phone that moved is told the moment too: its own "in the
      // channel since", in its notification, is on the server's clock
      // like the other's.
      send(ws, { type: 'mode-since', mode: next, since: ws.since });
      for (const peer of peersOf(ws.roomId, ws)) {
        send(peer, { type: 'peer-mode', mode: next, name: ws.name, since: ws.since });
        if (next === 'active') checkPresence(peer);
        // Only the transition that counts is notified: somebody HAS COME
        // INTO the channel while the other was merely listening.
        if (before === 'listening' && next === 'active' && peer.mode === 'listening') {
          send(peer, { type: 'notify', reason: 'peer-active', name: ws.name, at: ws.since });
        }
      }
      return;
    }

    // --- 3) Forwarding the encrypted envelopes --------------------------
    if (msg.type === 'signal') {
      for (const peer of peersOf(ws.roomId, ws)) {
        send(peer, { type: 'signal', from: ws.peerId, payload: msg.payload });
      }
      return;
    }

    // --- 4) Pairing: the exchange of public keys -------------------------
    if (msg.type === 'pair') {
      for (const peer of peersOf(ws.roomId, ws)) {
        send(peer, { type: 'pair', from: ws.peerId, payload: msg.payload });
      }
      return;
    }

    // --- 4b) A code that waits, and the mail for it: see devices.js ----
    if (msg.type === 'await-room') {
      // Only whoever may open rooms, for the room they are in: the
      // room was written down as theirs at the door.
      if (!ws.opens || !ws.roomId) { send(ws, { type: 'error', error: 'not-yours' }); return; }
      const untilMs = Number(msg.until) || 0;
      if (untilMs <= Date.now()) {
        dropPending(ws.roomId, ws.who, ws.pub);
        send(ws, { type: 'awaiting', room: ws.roomId, until: null });
        return;
      }
      // The check of the seat's token, from a link with a secret: an
      // app from before sends none, and its room waits as it did.
      const seat = typeof msg.seat === 'string' && SEAT.test(msg.seat) ? msg.seat : '';
      const until = awaitRoom(ws.roomId, ws.who, ws.pub, untilMs, seat);
      console.log(`[duetto] ${ws.who} leaves room ${ws.roomId.slice(0, 4)}… waiting until ${until}`);
      send(ws, { type: 'awaiting', room: ws.roomId, until });
      return;
    }
    if (msg.type === 'pair-mail') {
      const waiting = pendingRoom(ws.roomId);
      if (!waiting) { send(ws, { type: 'pair-mail-result', ok: false, error: 'not-waiting' }); return; }
      if (!isLetter(msg.payload)) { send(ws, { type: 'pair-mail-result', ok: false, error: 'bad-letter' }); return; }
      const ok = leaveMail(ws.roomId, msg.payload, ws.pub, waiting.until);
      console.log(`[duetto] mail left in room ${ws.roomId.slice(0, 4)}… for ${waiting.owner}`);
      // The maker on line right now, in any room: handed over at once,
      // to every connection of that card - the pairing screen's and
      // the app's own may both be up, and only the first used to get
      // it, while the other went on waiting for a live answer.
      const makers = [...wss.clients].filter((peer) => peer !== ws && peer.joined
        && peer.pub && peer.pub === waiting.ownerPub);
      if (makers.length > 0) {
        const items = takeMail({ pub: waiting.ownerPub });
        for (const peer of makers) deliverMail(peer, items);
      }
      send(ws, { type: 'pair-mail-result', ok });
      return;
    }

    // --- 4a) An invitation written on the work item of the person it
    //         is for: they are a beta tester who asked here, and the
    //         link is not a thing to leave in the open ---------------
    if (msg.type === 'invite-note') {
      handleInviteNote(ws, msg).catch((e) => {
        console.warn(`[duetto] invitation note failed: ${e.message}`);
        send(ws, { type: 'invite-note-result', ok: false, error: 'failed' });
      });
      return;
    }

    // --- 4b) A report for the beta testers' work item, carried by us ----
    if (msg.type === 'report') {
      handleReport(ws, msg).catch((e) => {
        console.warn(`[duetto] report from ${cleanName(ws.name)} failed: ${e.message}`);
        ws.report = null;
        send(ws, { type: 'report-result', ok: false, error: 'failed' });
      });
      return;
    }

    // --- 5) "Alert": an explicit notification to the other ---------------
    if (msg.type === 'knock') {
      // No brake: one knocks at a single person, who gave you the code in
      // person. If they do not answer, insisting is legitimate, and a
      // limit here would be felt exactly when insisting is what is
      // needed.
      const others = peersOf(ws.roomId, ws);
      if (others.length === 0) {
        // Honest with whoever knocked: right now there is nobody. But
        // if the other side dropped a breath ago and is being waited
        // for (see `returning`), the knock is left on their doormat -
        // a cell change at the wrong instant used to make it simply
        // never have happened. Only the last one: two knocks in four
        // seconds mean the same thing.
        const otherSide = ws.side === 'A' ? 'B' : ws.side === 'B' ? 'A' : null;
        if (otherSide) {
          const away = returning.get(`${ws.roomId}\n${otherSide}`);
          if (away) away.knocks = [{ name: cleanName(ws.name), at: Date.now() }];
        }
        send(ws, { type: 'knock-result', ok: false, error: 'peer-offline' });
        return;
      }
      for (const peer of others) {
        send(peer, { type: 'notify', reason: 'knock', name: ws.name, at: Date.now() });
        // Knocking is the moment when knowing whether they are really
        // there matters most: if they do not answer, within seconds their
        // departure reaches whoever knocked, instead of leaving them
        // "alerted" for nothing.
        checkPresence(peer);
      }
      send(ws, { type: 'knock-result', ok: true });
      return;
    }

    // --- 6) "Still there?": the other's state on request -----------------
    //
    // The channel is made of announcements: who comes in, who goes out,
    // who drops. But the announcement of a drop only arrives when the
    // server notices, and with the slow heartbeat of somebody who is
    // merely listening that can take minutes. Whoever is waiting for
    // somebody looks at that line - "listening" or "disconnected" - and
    // deserves to be able to refresh it.
    //
    // The answer is what the server knows right now; along with it a tap
    // goes out to the other, so that if that presence is a ghost the
    // `peer-left` arrives within seconds and the line corrects itself.
    if (msg.type === 'presence') {
      const other = peersOf(ws.roomId, ws)[0];
      send(ws, {
        type: 'presence',
        peerPresent: !!other,
        peerActive: other ? other.mode === 'active' : false,
        peerName: other ? other.name : '',
        peerSince: other ? other.since : undefined,
        peerAvailable: other ? other.present : undefined,
        peerGone: other ? undefined : goneFor(ws.roomId, ws.side) ?? undefined,
      });
      if (other) checkPresence(other);
      return;
    }

    /**
     * Inviting somebody, and seeing who is in, from the app.
     *
     * The one asking is already at the other end of a connection this
     * server let in by signature: it knows which phone it is and
     * whether it is one of the owner's. So there is nothing new to
     * prove, no page to expose, no secret in a URL - the authority is
     * the same key that opened the door a moment ago.
     *
     * Only the phones written in the .env may do this. Somebody let in
     * by an invitation is a guest: they can talk to whoever they like,
     * and hand out nothing.
     */
    if (isOwnersBusiness(msg.type)) {
      ownersBusiness(ws, msg);
      return;
    }

    if (msg.type === 'bye') {
      ws.saidBye = true;
      leaveRoom(ws);
      return;
    }
  }

  ws.on('close', () => { leaveRoom(ws); handoverGone(ws); });
  ws.on('error', () => { leaveRoom(ws); handoverGone(ws); });
});

/**
 * One side has broken a pair: the other is told, now or later.
 *
 * Now, if they are in the room; later, at their next join, from the
 * list of broken rooms. Whoever says it is one of the pair: the owner
 * of the room, its second party or its guest - a guest breaks a pair as
 * much as an owner does. A room the list does not know, by whoever is
 * in it.
 *
 * Anybody of any room, it used to be, and that did harm: a guest -
 * a phone nobody on the list ever looked at - could tell the owner,
 * at every join, that a pair of theirs was broken, and could write
 * thousands of rooms into the list, one rewrite of the whole file
 * each, holding every other pair's messages up while it went on.
 */
function pairBroken(ws, msg) {
  const room = typeof msg.room === 'string' ? msg.room.trim() : '';
  if (!room || room.length > 128) return;
  const ours = roomOf(room) ? sitsIn(room, ws.pub, ws.who, ws.opens) : ws.joined && ws.roomId === room;
  if (!ours) {
    // Once per connection: a phone saying it over and over is not to
    // fill the journal either.
    if (!ws.saidNotOurs) console.log(`[duetto] ${ws.who || ws.name} says a pair is broken that is not theirs: ignored`);
    ws.saidNotOurs = true;
    return;
  }
  markBroken(room);
  const told = tellPairBroken(room, ws);
  console.log(`[duetto] ${ws.who || ws.name} breaks a pair (${told} told now)`);
}

/** Tells the parties of a room, other than `ws`, that its pair is broken. */
function tellPairBroken(room, ws) {
  // Told now: whoever is in that room, and - since the server knows
  // who the two parties of a noted room are - the other party wherever
  // they are connected, in another room with somebody else included.
  const told = new Set();
  const here = rooms.get(room);
  if (here) for (const peer of here) if (peer !== ws) told.add(peer);
  const noted = roomOf(room);
  if (noted) {
    for (const peer of wss.clients) {
      if (peer === ws || !peer.joined) continue;
      const isOwner = peer.who && peer.who === noted.owner && peer.opens;
      const isPartner = peer.who && noted.partner && peer.who === noted.partner && peer.opens;
      const isGuest = peer.pub && peer.pub === noted.guest;
      if (isOwner || isPartner || isGuest) told.add(peer);
    }
  }
  for (const peer of told) send(peer, { type: 'pair-broken', room });
  return told.size;
}

/**
 * The relay users of phones that may have no place here any more: said
 * once the list is written, and dropped only for those that sit nowhere.
 *
 * Two phones with two pairs between them, one forgotten: the guest lost
 * its relay user with that room, and the other pair was left without a
 * relay until it came in again.
 */
function dropTurnOfGone(pubs) {
  for (const pub of new Set(pubs)) {
    if (pub && !AUTHORISED_KEYS.has(pub) && !placeOf(pub)) dropTurn(pub);
  }
}

/**
 * Leaving the server, from the app: the member's own decision.
 *
 * Being taken off the list was the owner's alone; being in a pair one
 * can break oneself, and this is the same courtesy. The owner cannot:
 * leaving the house would leave it to nobody. Their rooms go, and the
 * guests in them are told at their next knock.
 */
function leaveServer(ws) {
  if (!ws.who) { send(ws, { type: 'error', error: 'not-yours' }); return; }
  if (ws.invites) { send(ws, { type: 'error', error: 'not-for-owner' }); return; }
  // Their rooms, before they go: whoever was in a pair with them is
  // told that it is broken, wherever they are.
  const theirs = read().rooms.filter((r) => r.owner === ws.who || r.partner === ws.who);
  const gone = removePerson(ws.who);
  // Their relay user, and those of the guests of their rooms.
  dropTurnOfGone([ws.pub, ...theirs.filter((r) => r.owner === ws.who).map((r) => r.guest)]);
  console.log(`[duetto] ${ws.who} leaves the server (${gone})`);
  send(ws, { type: 'left' });
  for (const r of theirs) tellPairBroken(r.room, ws);
  // And the owner is told in words, not only by a shorter list.
  for (const peer of wss.clients) {
    if (peer !== ws && peer.invites && (peer.joined || peer.atDoor)) {
      send(peer, { type: 'member-left', name: ws.who });
    }
  }
  tellOwners();
}

// --- A phone handing its place over to another ------------------------------
//
// Changing phone without losing the pairs. The old phone shows a QR
// code, the new one reads it, and the two talk through here for a few
// minutes, in envelopes sealed with a key that lives in the QR code
// alone: what passes - the pairs, the settings - is the two phones'
// business, and this server sees its length. Then the old card, signed
// in, hands its place to the new one (handOver, in devices.js), and the
// old phone empties itself.
//
// The meeting is known by a fingerprint of the QR code's secret, never
// by the secret, and kept in memory: it lasts minutes, and a restart
// that cuts it short closes both sockets, which is how the phones learn
// to start again.

/**
 * @type {Map<string, { id: string, card: string, oldWs: any, newWs: any,
 *   until: number, bytes: number, count: number, timer: any }>}
 */
const handovers = new Map();
/** How long the code waits for the new phone. */
const HANDOVER_WAIT_MS = ms(process.env.HANDOVER_WAIT_MS, 5 * 60_000);
/** And the whole of it, at most, once the new phone has come. */
const HANDOVER_LIFE_MS = 15 * 60_000;
/** What may pass between the two: a phone's pairs and settings are a few kilobytes. */
const HANDOVER_BYTES = 2 * 1024 * 1024;
const HANDOVER_MESSAGES = 64;

function isHandover(type) {
  return type === 'handover-open' || type === 'handover-join' || type === 'handover-msg'
    || type === 'handover-close' || type === 'handover';
}

function handoverMessage(ws, msg) {
  if (msg.type === 'handover-open') openHandover(ws, msg);
  else if (msg.type === 'handover-join') joinHandover(ws, msg);
  else if (msg.type === 'handover-msg') relayHandover(ws, msg);
  else if (msg.type === 'handover-close') {
    const h = ws.handover ? handovers.get(ws.handover) : null;
    if (h) endHandover(h, 'closed', ws);
  } else handPlaceOver(ws, msg);
}

/** A meeting ends: its sockets forget it, and whoever is left is told why. */
function endHandover(h, why, by = null) {
  if (handovers.get(h.id) !== h) return;
  handovers.delete(h.id);
  clearTimeout(h.timer);
  for (const peer of [h.oldWs, h.newWs]) {
    if (!peer) continue;
    if (peer.handover === h.id) peer.handover = null;
    if (peer !== by) send(peer, { type: 'handover-closed', why });
  }
}

/** A socket gone: its meeting goes with it. */
function handoverGone(ws) {
  const h = ws.handover ? handovers.get(ws.handover) : null;
  if (h) endHandover(h, 'gone', ws);
}

/**
 * The old phone opens the meeting: a card proved at the door that sits
 * somewhere here - or there is nothing to hand over. A card written in
 * the settings is the operator's to move, in the settings.
 */
function openHandover(ws, msg) {
  const id = String(msg.id || '');
  const no = (error) => send(ws, { type: 'handover-error', error });
  if (!/^[0-9a-f]{64}$/.test(id)) { no('bad-id'); return; }
  if (!ws.card) { no('not-yours'); return; }
  if (AUTHORISED_KEYS.has(ws.card)) { no('in-settings'); return; }
  if (!placeOf(ws.card)) { no('no-place'); return; }
  // One meeting per card: a new code puts the one before out.
  for (const h of [...handovers.values()]) {
    if (h.card === ws.card || h.id === id) endHandover(h, 'replaced');
  }
  const h = {
    id, card: ws.card, oldWs: ws, newWs: null,
    until: Date.now() + HANDOVER_WAIT_MS, bytes: 0, count: 0, timer: null,
  };
  // Nobody in time: the code is worth nothing any more.
  h.timer = setTimeout(() => { if (!h.newWs) endHandover(h, 'expired'); }, HANDOVER_WAIT_MS);
  h.timer.unref?.();
  handovers.set(id, h);
  ws.handover = id;
  console.log(`[duetto] ${ws.who || `phone ${ws.card.slice(0, 12)}…`} opens a hand-over to a new phone`);
  send(ws, { type: 'handover-opened', until: h.until });
}

/**
 * The new phone comes, with a card of its own that sits nowhere here:
 * one phone, the first - a second one finds the meeting taken, which is
 * how a code read by somebody else shows.
 */
function joinHandover(ws, msg) {
  const no = (error) => send(ws, { type: 'handover-error', error });
  // Counted as knocks are: a meeting is not to be found by trying.
  if (tooManyJoins(ws.ip)) {
    send(ws, { type: 'error', error: 'too-many-attempts' });
    ws.close(4004, 'too-many-attempts');
    return;
  }
  if (!ws.card) { no('not-signed'); return; }
  // A card that sits here already would be two places in one phone.
  if (placeOf(ws.card) || AUTHORISED_KEYS.has(ws.card)) { no('has-place'); return; }
  const h = handovers.get(String(msg.id || ''));
  if (!h) { no('unknown'); return; }
  if (h.newWs || h.card === ws.card) { no('taken'); return; }
  h.newWs = ws;
  ws.handover = h.id;
  clearTimeout(h.timer);
  h.timer = setTimeout(() => endHandover(h, 'expired'), HANDOVER_LIFE_MS);
  h.timer.unref?.();
  console.log(`[duetto] a new phone ${ws.card.slice(0, 12)}… comes to the hand-over`);
  send(h.oldWs, { type: 'handover-arrived' });
  send(ws, { type: 'handover-joined' });
}

/** Between the two, as it is: sealed by them, for them. */
function relayHandover(ws, msg) {
  const h = ws.handover ? handovers.get(ws.handover) : null;
  const to = !h ? null : ws === h.oldWs ? h.newWs : ws === h.newWs ? h.oldWs : null;
  if (!to) { send(ws, { type: 'handover-error', error: 'unknown' }); return; }
  const payload = typeof msg.payload === 'string' ? msg.payload : '';
  h.count += 1;
  h.bytes += payload.length;
  if (!payload || h.count > HANDOVER_MESSAGES || h.bytes > HANDOVER_BYTES) {
    endHandover(h, 'too-much');
    return;
  }
  send(to, { type: 'handover-msg', payload });
}

/**
 * The old card hands its place over. Proved at this door a moment ago,
 * it is the one sitting there, and it decides: nobody else, and no role.
 * The new card must be a card, and sit nowhere here (see handOver).
 */
function handPlaceOver(ws, msg) {
  const no = (error) => send(ws, { type: 'handover-error', error });
  const old = ws.card;
  const to = String(msg.to || '');
  if (!old) { no('not-yours'); return; }
  if (AUTHORISED_KEYS.has(old)) { no('in-settings'); return; }
  if (!asKey(to)) { no('bad-card'); return; }
  const moved = handOver(old, to);
  if (moved.error) { no(moved.error); return; }
  console.log(`[duetto] ${moved.name || ws.who || `phone ${old.slice(0, 12)}…`} hands their place over`
    + ` to a new phone ${to.slice(0, 12)}… (${moved.rooms.length} room(s)${moved.owner ? ', the owner' : ''})`);
  // The old card is nobody here from now on: its relay user goes, and
  // so does every connection it still has - this one too, as far as
  // the server is concerned, once it has heard the answer. The new
  // card's is made now, for its first coming in.
  dropTurn(old);
  relayUserFor(to);
  ws.card = null;
  ws.pub = '';
  ws.who = null;
  ws.opens = false;
  ws.invites = false;
  ws.atDoor = false;
  for (const peer of wss.clients) {
    if (peer !== ws && (peer.pub === old || peer.card === old)) {
      send(peer, { type: 'removed', why: 'handed-over' });
      try { peer.close(4006, 'removed'); } catch { /* noop */ }
    }
  }
  send(ws, { type: 'handed-over', rooms: moved.rooms.length, owner: moved.owner });
  // The new phone, when it is the one at this meeting, hears it here.
  const h = ws.handover ? handovers.get(ws.handover) : null;
  if (h?.newWs && h.newWs.card === to) send(h.newWs, { type: 'handover-done' });
  // The other side of each room: now, if connected, or at its next
  // coming in, from the room (see newPhoneIn).
  const day = new Date().toISOString().slice(0, 10);
  for (const room of moved.rooms) tellNewPhone(room, day, [old, to]);
  if (moved.name) setTimeout(tellOwners, 0);
}

/** The other parties of a room, wherever they are connected: a new phone sits opposite. */
function tellNewPhone(room, day, cards) {
  const noted = roomOf(room);
  if (!noted) return;
  for (const peer of wss.clients) {
    if (!peer.joined) continue;
    const card = peer.pub || '';
    if (!card || cards.includes(card)) continue;
    const isOwner = noted.ownerPub ? card === noted.ownerPub : peer.opens && peer.who === noted.owner;
    const isPartner = noted.partnerPub
      ? card === noted.partnerPub
      : !!noted.partner && peer.opens && peer.who === noted.partner;
    if (isOwner || isPartner || card === noted.guest) send(peer, { type: 'peer-new-phone', room, day });
  }
}

function isOwnersBusiness(type) {
  return type === 'invite' || type === 'people' || type === 'forget' || type === 'invite-noted';
}

/**
 * Inviting somebody, seeing who is in, taking somebody off: the
 * owner's business, from the app.
 *
 * The one asking has already shown a card this server recognised - at
 * the door, or on joining - and the server knows whether it is one of
 * the owner's. So there is nothing new to prove, no page to expose, no
 * secret in a URL: the authority is the same key that opened the door
 * a moment ago. Somebody let in by an invitation is a guest: they can
 * talk to whoever they like, and hand out nothing.
 */
function ownersBusiness(ws, msg) {
  // Forgetting a room of one's own is anybody's who may open one; the
  // rest is the owner's.
  if (msg.type === 'forget' && msg.room) {
    if (!ws.opens) { send(ws, { type: 'error', error: 'not-yours' }); return; }
    const room = String(msg.room);
    const guest = roomOf(room)?.guest;
    dropPending(room, ws.who, ws.pub);
    // A waiting code taken back is not a pair forgotten: if somebody
    // has come in as the room's guest in the meantime, the pair was
    // made on it and the room stays - a phone lost its pair this way,
    // and was turned away every twenty seconds after.
    if (msg.pending && guest) {
      console.log(`[duetto] ${ws.who} takes a waiting code back; its room stays, somebody is in`);
      if (!ws.invites) return;
    } else {
      const gone = removeRoom(room, ws.who);
      console.log(`[duetto] ${ws.who} forgets a room of theirs (${gone})`);
      if (gone && guest) dropTurnOfGone([guest]);
      if (!ws.invites) return;
    }
  } else if (!ws.invites) {
    send(ws, { type: 'error', error: 'not-yours' });
    return;
  }
  if (msg.type === 'invite') {
    const name = String(msg.name || '').trim().slice(0, 32);
    if (!name) { send(ws, { type: 'error', error: 'no-name' }); return; }
    const made = addInvitation(name);
    if (!made) {
      send(ws, { type: 'error', error: 'name-taken' });
      return;
    }
    console.log(`[duetto] ${ws.who} invites ${name}`);
    send(ws, { type: 'invited', name, code: made.code, days: made.days });
    // And the list right after, without being asked: the invitation
    // just made belongs in it, and one round trip is enough.
  }
  if (msg.type === 'invite-noted') {
    // Written by the phone, with a token of its own, or before this
    // server kept the day: it did not see the note go, and is told.
    // Nothing to tell the owners when it knew already, or the
    // invitation is gone.
    const name = noteInvitation(msg.code);
    if (!name) return;
    console.log(`[duetto] ${ws.who} says the invitation for ${cleanName(name)} is on its work item`);
  }
  if (msg.type === 'forget') {
    if (msg.room) {
      // done above
    } else if (msg.code) {
      // An unused invitation, taken back.
      const gone = removeInvitation(msg.code);
      console.log(`[duetto] ${ws.who} takes back an invitation (${gone})`);
    } else {
      const name = String(msg.name || '').trim();
      // Never the phone asking: the app does not offer it, and a name
      // that was its own as well took it away with the other phone.
      if (name === ws.who) { send(ws, { type: 'error', error: 'not-yourself' }); return; }
      // Their card first: whoever is connected with it is told, and
      // let go, so the phone learns at once and not at its next try.
      const pubs = read().devices.filter((d) => d.name === name).map((d) => d.pub);
      const guests = read().rooms.filter((r) => r.owner === name).map((r) => r.guest);
      const gone = removePerson(name);
      dropTurnOfGone([...pubs, ...guests]);
      console.log(`[duetto] ${ws.who} takes ${name} off the list (${gone})`);
      for (const peer of wss.clients) {
        if (peer !== ws && peer.pub && pubs.includes(peer.pub)) {
          send(peer, { type: 'removed' });
          try { peer.close(4006, 'removed'); } catch { /* noop */ }
        }
      }
    }
  }
  tellOwners();
}

/** The list as this socket is to see it: which row is "you" depends on who asks. */
function peopleMessage(ws) {
  const { devices: list, invitations, rooms: theirRooms } = read();
  return {
    type: 'people',
    people: list.map((d) => ({
      name: d.name,
      since: d.since,
      // Who they are on this server, on what phone, and whether it is
      // the one asking: "you, the owner, on the POCO" reads better than
      // a name one may not even have set.
      owner: d.owner === true,
      model: d.model || '',
      you: !!ws.pub && d.pub === ws.pub,
      rooms: theirRooms.filter((r) => r.owner === d.name).length,
      // Whether the invitation became a habit, by the day: see noteVisit.
      // Null where nothing was ever counted - a server older than the
      // counting - so the app does not say "never" about what it does
      // not know.
      days: typeof d.days === 'number' ? d.days : null,
      met: typeof d.met === 'number' ? d.met : null,
      lastMet: d.lastMet || '',
      seen: d.seen || '',
      version: d.version || '',
      brought: theirRooms.filter((r) => r.owner === d.name && r.guest).length,
      // The day this line passed to a new phone, the last time: the day,
      // never the hour, as for everything on this list.
      newPhone: d.newPhone || '',
      // The rooms themselves, only on the asking phone's own line: it
      // knows its own by the names it gave them, and can say "the pair
      // with Anna" where a count says "1". Anybody else's are counted
      // above and never listed - the app never read them, and a room's
      // id is what a stranger needs to sit in the seat a link keeps
      // for the person it was sent to (point 7 of the analysis).
      theirs: ws.pub && d.pub === ws.pub
        ? theirRooms.filter((r) => r.owner === d.name)
          .map((r) => ({ room: r.room, guest: !!r.guest }))
        : [],
    })),
    invitations: invitations
      .filter((i) => Date.parse(i.expires) > Date.now())
      // `noted`: the day it was written on its work item, '' while it
      // is not (see noteInvitation). A server that keeps no such day
      // sends no field, and the phone has only its own mark.
      .map((i) => ({ name: i.name, code: i.code, expires: i.expires, noted: i.noted || '' })),
  };
}

/**
 * The list, to every phone of the owner's that is connected.
 *
 * It used to be answered only when asked - on opening the screen - and
 * then stood still: an invitation accepted, a member gone, showed only
 * on leaving the screen and coming back. Now every change sends it,
 * to whoever may see it, wherever they are.
 */
function tellOwners() {
  for (const peer of wss.clients) {
    if (peer.invites && (peer.joined || peer.atDoor)) send(peer, peopleMessage(peer));
  }
}

/**
 * Why a knock was turned away, for whoever is holding the phone.
 *
 * Three different "no"s used to be the same word, and the app could
 * only say "the key does not fit" - to somebody who had written an
 * invitation, or nothing at all.
 */
function refusalReason(msg) {
  if (msg.invite) return 'bad-invite';
  if (SERVER_KEY && String(msg.key || '') !== '') return 'bad-key';
  return 'stranger';
}

/**
 * The owner's cards that another card has just taken the house from.
 *
 * Let go at once, like a phone taken off the list: their relay users
 * and those of their rooms' guests go, whoever is connected with one
 * of those cards is told why and closed, and whoever is in one of
 * their rooms right now is told that the pair is broken. On a phone
 * lost, nobody hears it; on one still in somebody's hand, the word
 * says that somebody has the key - which is the moment to change it.
 */
function letGoOwners(took, ws) {
  const cards = took.gone.map((g) => g.pub);
  dropTurnOfGone([...cards, ...took.guests]);
  for (const peer of wss.clients) {
    if (peer !== ws && peer.pub && cards.includes(peer.pub)) {
      send(peer, { type: 'removed', why: 'new-owner' });
      try { peer.close(4006, 'removed'); } catch { /* noop */ }
    }
  }
  for (const room of took.rooms) tellPairBroken(room, ws);
}

/**
 * What this server is to the phone at the door.
 *
 * The phone shows its card, signed, and says what it has - the key of
 * the server, an invitation - and is told one word: `owner`, `member`,
 * `guest` or `stranger`, with whether the house has an owner and
 * whether it asks for a key. From that word alone the first screen
 * knows what to ask for and what not to: nothing on a free server, the
 * key where one is wanted, and for a stranger at an owned house the two
 * ways in.
 *
 * It is not only a question. A free house is taken here, by the first
 * card shown - with the key, if the operator set one - and an
 * invitation carried here is spent here. A house already taken changes
 * hands here too, and only here: a card that comes with the key, and
 * says `claim` beside it, takes the owner's place - the way home after
 * a reinstall, or from a new phone when the old one is lost. The key
 * alone does not do it: the apps before this one kept the key and sent
 * it at every knock, and a phone taken off the list was back the next
 * minute. The app asks for `claim` with the key just typed, and keeps
 * neither. What the join does on its own remains, for apps that never
 * knock first: a free house, and nothing more.
 */
function answerDoor(ws, msg) {
  const pub = String(msg.pub || '');
  const hasOwner = doorIsShut();
  const needsKey = !!SERVER_KEY;
  const reply = (rest) => send(ws, { type: 'door', hasOwner, needsKey, ...rest });
  // A refusal written where fail2ban reads it, in the words of the
  // rooms' door (see deploy/fail2ban): a signature that is not one, a
  // key or an invitation guessed wrong, a knock too many. A stranger
  // who only asks what this server is to them is refused nothing. The
  // door wrote none, and a flood of knocks went by unseen.
  const turnedAway = (why) => console.log(`[duetto] turned away: ${(pub || 'no key').slice(0, 12)}`
    + ` from ${ws.ip}, room -, at the door: ${why}, app ${cleanVersion(msg.version) || '?'}`);

  if (!pub || !signed(msg, ws.nonce)) {
    turnedAway('bad-signature');
    reply({ role: 'stranger', error: 'bad-signature' });
    return;
  }
  // The card is shown and proved: whatever it is here, a hand-over may
  // go on from this socket (see openHandover).
  ws.card = pub;
  // Knocking counts like joining: keys and invitations are not to be
  // guessed at the door any more than in the room. A card of the list
  // guesses nothing, and is not counted: counted with the strangers, a
  // flood of them kept its owner out as well - 650 knocks from six
  // addresses, in a test, and the owner, from a seventh, was told
  // "too many attempts".
  if (!onTheList(pub) && tooManyJoins(ws.ip)) {
    turnedAway('too-many-attempts');
    send(ws, { type: 'error', error: 'too-many-attempts' });
    ws.close(4004, 'too-many-attempts');
    return;
  }

  const known = whoIsThere(msg, ws.nonce);
  if (known) {
    ws.pub = pub;
    ws.who = refresh(pub, saidName(msg.name), cleanModel(msg.model)) || known.name;
    ws.opens = known.opens === true;
    ws.invites = known.invites === true;
    ws.atDoor = true;
    // Its own relay user, made now if it has none, in the background:
    // a phone just let in by an invitation comes into its first room a
    // moment later, and gets its own credentials there instead of the
    // shared ones - which a phone taken off the list would keep.
    relayUserFor(pub);
    reply({ role: ws.invites ? 'owner' : 'member', name: ws.who });
    return;
  }
  // An invitation that whoIsThere did not spend is no invitation.
  if (msg.invite) {
    turnedAway('bad-invite');
    reply({ role: 'stranger', error: 'bad-invite' });
    return;
  }
  const keySaid = String(msg.key || '') !== '';
  if (needsKey && keySaid && !keyIsRight(msg.key)) {
    turnedAway('bad-key');
    reply({ role: 'stranger', error: 'bad-key' });
    return;
  }
  // The house is taken by the first card - with the key, if one is
  // wanted - and a house already taken by the card that comes with the
  // key and asks for it.
  const mayTake = hasOwner ? (needsKey && keySaid && msg.claim === true) : (!needsKey || keySaid);
  if (mayTake) {
    const took = takeHouse(saidName(msg.name) || 'the first phone', pub, cleanModel(msg.model));
    if (took) {
      console.log(`[duetto] ${took.name} takes the server at the door: `
        + `phone ${pub.slice(0, 12)}…${took.gone.length
          ? `, in place of ${took.gone.map((g) => g.name).join(', ')}` : ''}`);
      letGoOwners(took, ws);
      setTimeout(tellOwners, 0);
      ws.pub = pub;
      ws.who = took.name;
      ws.opens = true;
      ws.invites = true;
      ws.atDoor = true;
      reply({ role: 'owner', name: took.name, adopted: true, replaced: took.gone.length });
      return;
    }
  }
  // Somebody's guest is known in their room alone, and only there.
  const rooms = read().rooms.filter((r) => r.guest === pub).length;
  reply({ role: rooms > 0 ? 'guest' : 'stranger' });
}

/** How often this phone is to be asked. */
function heartbeatInterval(ws) {
  // Whoever has not joined yet is taking up a place without saying who
  // they are: they get checked quickly, like whoever is in the channel.
  if (!ws.joined || ws.mode === 'active') return HEARTBEAT_ACTIVE_MS;
  return HEARTBEAT_LISTENING_MS;
}

/**
 * Asks this phone at once, outside the normal round.
 *
 * It is used at the moments when the other's presence is about to be
 * taken as good - somebody knocks, comes in, or looks into the channel -
 * because with the slow heartbeat a dead connection could stay on its
 * feet for minutes, and the other would see present somebody who is gone.
 *
 * It does not settle the request under way, which goes out regardless: it
 * makes sure that within seconds the truth comes out by itself, with the
 * `peer-left` that follows the closing.
 */
function checkPresence(ws) {
  if (!ws || ws.pingSentAt) return;   // already waiting for an answer
  ws.pingSentAt = Date.now();
  try { ws.ping(); } catch { /* noop */ }
}

// Ping/pong to close dead connections (phones that lose the network)
const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const ws of wss.clients) {
    // Let go a moment ago and still here: a client that does not
    // answer the closing is not waited for.
    if (ws.letGoAt) {
      if (now - ws.letGoAt > 5_000) ws.terminate();
      continue;
    }
    // Nobody, for too long: see SILENT_MS.
    if (ws.joined || ws.atDoor || ws.handover) ws.idleSince = 0;
    else if (!ws.idleSince) ws.idleSince = now;
    else if (now - ws.idleSince > SILENT_MS) {
      ws.letGoAt = now;
      send(ws, { type: 'error', error: 'silent' });
      try { ws.close(4007, 'silent'); } catch { /* noop */ }
      continue;
    }
    if (ws.pingSentAt) {
      // Asked and still silent: past the wait they are given up for dead.
      if (now - ws.pingSentAt > ANSWER_WAIT_MS) ws.terminate();
      continue;
    }
    if (now - (ws.lastSeen ?? 0) < heartbeatInterval(ws)) continue;
    checkPresence(ws);
  }
}, HEARTBEAT_TICK_MS);

wss.on('close', () => clearInterval(heartbeat));

/**
 * A phone taken off the list at the terminal is let go.
 *
 * Taken away from the app, its connections are closed at once (see
 * ownersBusiness). From the terminal - `npm run devices -- --remove`,
 * another process - the list changed under the server, and a phone
 * already in went on as before, in its room, until it came back to the
 * door: hours, on a steady network. So every phone here by its card is
 * looked for on the list now and then, and one not there any more is
 * told and let go, as the app's taking away does. Only with a list
 * that is there and reads: with none, there is nobody to be off it,
 * and one that cannot be read says nothing of who is on it.
 */
const offTheList = setInterval(() => {
  if (!doorIsShut() || listUnreadable() || !existsSync(listFile())) return;
  for (const ws of wss.clients) {
    if (ws.letGoAt || ws.opens !== true || !ws.pub || !(ws.joined || ws.atDoor)) continue;
    if (onTheList(ws.pub)) continue;
    console.log(`[duetto] ${ws.who || `phone ${ws.pub.slice(0, 12)}…`} is not on the list any more: let go`);
    ws.letGoAt = Date.now();
    send(ws, { type: 'removed' });
    try { ws.close(4006, 'removed'); } catch { /* noop */ }
  }
}, LIST_CHECK_MS);
wss.on('close', () => clearInterval(offTheList));

/*
 * A door left open on a public address is a house for the first
 * stranger to knock: the first card at the door takes it. It is written
 * in the deploy notes, and it is still the easiest mistake there is - a
 * container publishes its port on every interface, and the .env "is
 * fine as it is". So the server refuses to start that way: on anything
 * but loopback the door has to be shut, by a key or by a phone already
 * on the list, unless OPEN_DOOR=yes says the risk is understood - a
 * LAN behind a firewall, say.
 */
const doorOpen = !doorIsShut() && !SERVER_KEY;
if (doorOpen && !LOOPBACK.test(HOST) && process.env.OPEN_DOOR !== 'yes') {
  console.error(`[duetto] refusing to start: the door is open and HOST=${HOST} is not loopback.\n`
    + '[duetto] The first phone to knock would become the owner of this server, and on a\n'
    + '[duetto] public address that may not be yours. Set SERVER_KEY in the .env\n'
    + '[duetto] (openssl rand -hex 12), or OPEN_DOOR=yes if this address is really\n'
    + '[duetto] reachable by you alone.');
  process.exit(1);
}

httpServer.listen(PORT, HOST, () => {
  console.log(`[duetto] signalling listening on ws://${HOST}:${PORT}`);
  const onTheList = AUTHORISED_KEYS.size + listed().length;
  console.log(`[duetto] door: ${onTheList > 0
    ? `${onTheList} phone(s) allowed in, by signature`
    : listUnreadable()
      ? 'shut - the list cannot be read'
      : SERVER_KEY
        ? 'a key is asked for'
        : 'open - anybody who knows the address can use this server'}`);
  // Where the list is: one not found is a door that knows nobody, and
  // after a move the path is the first thing to look at.
  console.log(`[duetto] list: ${listFile()}`);
  console.log(`[duetto] signatures: ${HOST_NAMES.size === 0
    ? 'of the bare number only - HOST_NAMES is not set'
    : `bound to ${[...HOST_NAMES].join(', ')}; the bare number ${OLD_SIGNATURES
      ? 'still taken from the phones not seen signing the new way'
      : 'refused (OLD_SIGNATURES=off)'}`}`);
  if (HOST_NAMES.size === 0 && process.env.OLD_SIGNATURES === 'off') {
    console.warn('[duetto] OLD_SIGNATURES=off ignored: without HOST_NAMES there is no other signature');
  }
  console.log(`[duetto] TURN fallback: ${turnConfig() ? TURN_URL : 'not configured (different networks will not connect)'}`);
  // The latest Duetto, for the link pages and the phones: releases.js.
  watchReleases();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[duetto] ${sig}, shutting down...`);
    // Before the sockets close: closing them writes departures of
    // their own, which are not true - it is the server leaving.
    const states = [];
    for (const [room, set] of rooms) {
      for (const ws of set) {
        if (ws.side && ws.mode && ws.since) {
          states.push({ room, side: ws.side, mode: ws.mode, since: ws.since, present: ws.present });
        }
      }
    }
    saveMoments({
      saved: Date.now(),
      states,
      departed: [...departed].map(([key, d]) => ({ key, ...d })),
    });
    for (const ws of wss.clients) ws.close(1001, 'server-shutdown');
    httpServer.close(() => process.exit(0));
    // A client that never finishes its close handshake would keep the
    // server hanging here until systemd loses patience and pulls the
    // plug; we leave on our own feet instead.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

// A throw outside the messages - theirs are caught per connection, see
// takeMessage - leaves the whole server in an unknown state. Better to
// say what happened and leave: systemd puts us back up in seconds, and
// the phones rejoin by themselves - a clean restart beats limping on
// with corrupt state.
process.on('uncaughtException', (err) => {
  console.error('[duetto] uncaught exception:', err?.stack || err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('[duetto] unhandled rejection:', err?.stack || err);
  process.exit(1);
});
