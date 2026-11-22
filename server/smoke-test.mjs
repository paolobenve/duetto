/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
// Smoke test of the signalling server.
// It checks presence, the listening/active states, the notifications, the
// forwarding of encrypted envelopes, the pairing exchange, "alert" and
// the limit of two.
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { generateKeyPairSync, sign } from 'node:crypto';
import { tmpdir, arch, cpus, loadavg, totalmem } from 'node:os';
import { unlinkSync } from 'node:fs';

const PORT = 8799;
/** The second server, the one with a list of phones. */
const PORT2 = 8798;
/** And the third, the one that hands out invitations. */
const PORT3 = 8797;
/** The list of phones lives in a file of its own, thrown away at the end. */
const LIST_FILE = `${tmpdir()}/duetto-devices-${process.pid}.json`;
// Before anything reads it: the module takes the name once, at import.
process.env.DEVICES_FILE = LIST_FILE;
const URL = `ws://127.0.0.1:${PORT}`;

// The real heartbeat is 30 seconds and 4 minutes: here everything is
// shrunk, otherwise checking it would mean sitting and watching for a
// quarter of an hour. The ratios between the times stay the same.

/**
 * How much slower than a PC the machine may be: SMOKE_SLOW=4 makes every
 * time four times as long, the server's and the test's own waits alike,
 * so the ratios still hold. Shrunk times are tight on purpose, and a
 * small board still busy after an install can miss one by a fraction of
 * a second while the real server, with its 30 seconds, would be fine.
 * The times below are written for a PC; slow() is what reaches the clock.
 */
const SLOW = Math.max(1, Number(process.env.SMOKE_SLOW) || 1);
const slow = (ms) => Math.round(ms * SLOW);
/** The key of the house: every join in this test carries it. */
const KEY = 'chiave-di-prova';

/**
 * Two phones with a key of their own: one written in the server's list,
 * one not. What the phones do with tweetnacl, here node does - it is
 * the same Ed25519, and the point of the test is the door, not the
 * arithmetic.
 */
const phone = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return {
    pub: pub.toString('base64'),
    signs: (nonce) =>
      sign(null, Buffer.from(nonce, 'base64'), privateKey).toString('base64'),
  };
};
const anna = phone();
const stranger = phone();

const HEARTBEAT_ACTIVE_MS = 400;
const HEARTBEAT_LISTENING_MS = 4000;
const ANSWER_WAIT_MS = 600;
/** The real wait for a dropped peer's return is four seconds. */
const GRACE_MS = 300;

const srv = spawn('node', ['src/index.js'], {
  env: {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
    // The relay is told to the phones by the server: here we check that
    // it really arrives in the joining message.
    TURN_URL: 'turn:example.org:3478', TURN_USER: 'duo', TURN_PASS: 'secret',
    SERVER_KEY: KEY,
    HEARTBEAT_ACTIVE_MS: String(slow(HEARTBEAT_ACTIVE_MS)),
    HEARTBEAT_LISTENING_MS: String(slow(HEARTBEAT_LISTENING_MS)),
    HEARTBEAT_TICK_MS: String(slow(50)),
    ANSWER_WAIT_MS: String(slow(ANSWER_WAIT_MS)),
    PEER_LEFT_GRACE_MS: String(slow(GRACE_MS)),
    // A goodbye's half minute and a drop's minute, short enough to be
    // told apart here.
    QUICK_RETURN_MS: String(slow(1000)),
    RECENT_MS: String(slow(4000)),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const wait = (ms) => new Promise((r) => setTimeout(r, slow(ms)));

/** A client with a queue of messages, to wait for one specific type. */
function client(port = PORT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const queue = [];
  const waiters = [];
  let nonce = null;
  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'hello') { nonce = msg.nonce; return; }
    const i = waiters.findIndex((x) => x.type === msg.type);
    if (i !== -1) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  // The heartbeat is not a message: they are the protocol's ping frames,
  // which the library does not show among the messages. Here they are
  // counted.
  let pings = 0;
  ws.on('ping', () => { pings++; });
  let closedWith = null;
  ws.on('close', (code) => { closedWith = code; });
  return {
    // With a limit: a server that does not come up would otherwise
    // leave the whole test waiting for ever, saying nothing.
    open: () => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the server does not open')), slow(3000));
      ws.once('open', () => { clearTimeout(t); resolve(); });
    }),
    /** The number the server greeted us with, to be signed. */
    nonce: () => nonce,
    send: (o) => ws.send(JSON.stringify(o)),
    /** A frame as it is, for what no app would ever send. */
    raw: (text) => ws.send(text),
    pings: () => pings,
    /** Stops reading: from here on it no longer answers the pings. */
    die: () => ws.pause(),
    closed: (ms) => new Promise((r) => {
      const t = setTimeout(() => r(false), slow(ms));
      ws.once('close', () => { clearTimeout(t); r(true); });
    }),
    /** The code it was closed with, or null if still open after ms. */
    closeCode: (ms) => new Promise((r) => {
      if (closedWith !== null) { r(closedWith); return; }
      const t = setTimeout(() => r(null), slow(ms));
      ws.once('close', (code) => { clearTimeout(t); r(code); });
    }),
    expect(type) {
      const i = queue.findIndex((m) => m.type === type);
      if (i !== -1) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        setTimeout(() => reject(new Error(`timeout on "${type}"`)), slow(3000));
      });
    },
    /** true if NO message of that type arrives within ms */
    async expectNone(type, ms = 400) {
      await wait(ms);
      return !queue.some((m) => m.type === type);
    },
    close: () => ws.close(),
  };
}

let failures = 0;
/** the last check that passed: where an error came, for whoever reads it */
let lastOk = '(none yet)';
const check = (cond, name) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
  else lastOk = name;
};

try {
  await wait(500);

  // --- A connects, only listening ---------------------------------------
  const a = client();
  await a.open();
  a.send({ type: 'join', key: KEY, room: 'pair1', name: 'Anna', mode: 'listening', side: 'A' });
  const aJoined = await a.expect('joined');
  check(aJoined.polite === true, 'first connected: the polite role');
  check(aJoined.peerPresent === false, 'first connected: the other is not there');
  check(aJoined.turn?.urls?.[0] === 'turn:example.org:3478',
    'the server tells the relay: it is not configured on the phones');
  check(aJoined.turn?.credential === 'secret', 'with the credentials to use it');
  check(aJoined.stun?.urls?.[0] === 'stun:example.org:3478',
    'and a STUN of the house, derived from the relay: nothing of Google’s');

  // --- B connects, listening as well -------------------------------------
  const b = client();
  await b.open();
  b.send({ type: 'join', key: KEY, room: 'pair1', name: 'Bruno', mode: 'listening', side: 'B' });
  const bJoined = await b.expect('joined');
  check(bJoined.polite === false, 'second connected: the impolite role (roles kept apart)');
  check(bJoined.peerPresent === true, 'second connected: sees the other');
  check(bJoined.peerActive === false, 'second connected: the other is only listening');

  const aPeer = await a.expect('peer-joined');
  check(aPeer.name === 'Bruno', 'A knows who has connected');

  // No notification if both are merely listening: it would be noise.
  check(await a.expectNone('notify'), 'two listening: no notification');

  // --- B comes into the channel ------------------------------------------
  b.send({ type: 'mode', mode: 'active' });
  const aNotify = await a.expect('notify');
  check(aNotify.reason === 'peer-active', 'A alerted that the other has come in');
  check(aNotify.name === 'Bruno', 'the notification carries the name');
  check(typeof aNotify.at === 'number', 'and the moment they came in');
  const told = await b.expect('mode-since');
  check(told.mode === 'active' && told.since === aNotify.at,
    'whoever moved is told the same moment');

  // --- A comes in too: now no notification to B --------------------------
  a.send({ type: 'mode', mode: 'active' });
  const bMode = await b.expect('peer-mode');
  check(bMode.mode === 'active', 'B sees that A has come in as well');
  check(await b.expectNone('notify'), 'whoever is already in the channel is not notified');

  // --- a new name, without leaving the room -------------------------------
  b.send({ type: 'name', name: 'Bruno B.' });
  const bName = await a.expect('peer-name');
  check(bName.name === 'Bruno B.', 'a new name reaches the other side at once');
  check(await b.expectNone('peer-name'), 'whoever changed it is not told back');
  b.send({ type: 'name', name: 'Bruno B.' });
  check(await a.expectNone('peer-name'), 'the same name again is not news');

  // --- forwarding an encrypted envelope ----------------------------------
  const payload = 'OPAQUE_ENVELOPE_BASE64==';
  b.send({ type: 'signal', payload });
  const aSignal = await a.expect('signal');
  check(aSignal.payload === payload, 'signalling envelope forwarded whole');

  // --- forwarding the pairing --------------------------------------------
  b.send({ type: 'pair', payload: { kind: 'pubkey', pub: 'PUBLIC_KEY' } });
  const aPair = await a.expect('pair');
  check(aPair.payload?.pub === 'PUBLIC_KEY', 'pairing exchange forwarded');

  // --- alert --------------------------------------------------------------
  a.send({ type: 'knock' });
  const knock = await a.expect('knock-result');
  check(knock.ok === true, 'alert accepted');
  const bNotify = await b.expect('notify');
  check(bNotify.reason === 'knock' && bNotify.name === 'Anna', 'B receives the alert');
  check(typeof bNotify.at === 'number', 'with the moment of the knock');

  // Insisting is legitimate: if the first alert gets no answer, the second
  // has to go through, and really reach the other.
  a.send({ type: 'knock' });
  const knock2 = await a.expect('knock-result');
  check(knock2.ok === true, 'a second alert right away: accepted');
  const bNotify2 = await b.expect('notify');
  check(bNotify2.reason === 'knock', 'the second alert reaches B too');

  // --- leaving ------------------------------------------------------------
  b.close();
  const left = await a.expect('peer-left');
  check(left.type === 'peer-left', 'A alerted of the disconnection');

  // --- alerting when the other is offline ---------------------------------
  await wait(100);
  const c0 = client();
  await c0.open();
  c0.send({ type: 'join', key: KEY, room: 'alone', name: 'Carla', mode: 'active' });
  await c0.expect('joined');
  c0.send({ type: 'knock' });
  const k3 = await c0.expect('knock-result');
  check(k3.ok === false && k3.error === 'peer-offline', 'alert to somebody absent: reported');


  // --- hooking up again after a dip in the network ------------------------
  // The phone loses the wifi: the server does not notice at once, the dead
  // connection stays in the room. Reconnecting, the phone has to take its
  // OWN place back, not find "pair full".
  await wait(100);
  const r1 = client();
  await r1.open();
  r1.send({ type: 'join', key: KEY, room: 'rehook', name: 'Anna', side: 'A' });
  await r1.expect('joined');
  const r2 = client();
  await r2.open();
  r2.send({ type: 'join', key: KEY, room: 'rehook', name: 'Bruno', side: 'B' });
  await r2.expect('joined');

  // Anna reappears without the old connection having been declared dead
  const r1bis = client();
  await r1bis.open();
  r1bis.send({ type: 'join', key: KEY, room: 'rehook', name: 'Anna', side: 'A' });
  const again = await r1bis.expect('joined');
  check(again.type === 'joined', 'hooking up again one takes one’s own place back');
  check(again.peerPresent === true, 'and finds the other still there');
  const kicked = await r1.expect('error');
  check(kicked.error === 'replaced', 'the old connection is dismissed');
  check(await r2.expectNone('peer-left'), 'to the other nobody has left');

  // A real third device stays out all the same
  const r3 = client();
  await r3.open();
  r3.send({ type: 'join', key: KEY, room: 'rehook', name: 'Cip', side: null });
  const r3res = await r3.expect('error');
  check(r3res.error === 'room-full', 'a real third device stays out');
  r1bis.close(); r2.close(); r3.close();

  // --- third device --------------------------------------------------------
  const d = client();
  await d.open();
  d.send({ type: 'join', key: KEY, room: 'pair1', name: 'X', mode: 'listening' });
  await d.expect('joined');
  const e = client();
  await e.open();
  e.send({ type: 'join', key: KEY, room: 'pair1', name: 'Y', mode: 'listening' });
  const eRes = await e.expect('error');
  check(eRes.error === 'room-full', 'the third device is turned away');

  // --- pairs that do not see each other ------------------------------------
  const f = client();
  await f.open();
  f.send({ type: 'join', key: KEY, room: 'pair2', name: 'Z', mode: 'listening' });
  const fRes = await f.expect('joined');
  check(fRes.peerPresent === false, 'another pair does not see the first');

  // --- heartbeat: close together only where it is needed -------------------
  // The periodic tap costs the phone, not the server: every packet wakes
  // its radio. It has to be rare while one is merely listening, close
  // together in the channel, and immediate when the other's presence is
  // about to be taken as good.
  const h1 = client();
  await h1.open();
  h1.send({ type: 'join', key: KEY, room: 'heartbeat', name: 'H1', side: 'A', mode: 'listening' });
  await h1.expect('joined');

  const listeningBefore = h1.pings();
  await wait(HEARTBEAT_ACTIVE_MS * 3);
  check(h1.pings() === listeningBefore, 'listening, no taps arrive');

  h1.send({ type: 'mode', mode: 'active' });
  await wait(HEARTBEAT_ACTIVE_MS * 3);
  check(h1.pings() >= 2, 'in the channel the heartbeat gets closer together');

  const h2 = client();
  await h2.open();
  h2.send({ type: 'join', key: KEY, room: 'heartbeat', name: 'H2', side: 'B', mode: 'listening' });
  const h2Joined = await h2.expect('joined');
  // On this field depends whether whoever arrives hooks up to the other at
  // once: get it wrong and both would be left in front of a waiting screen.
  check(h2Joined.peerActive === true, 'whoever arrives knows the other is already in the channel');
  await h1.expect('peer-joined');
  await wait(100);

  const knockBefore = h2.pings();
  h1.send({ type: 'knock' });
  await h1.expect('knock-result');
  await wait(150);
  check(h2.pings() > knockBefore, 'knocking, the other is asked at once');

  // And if they no longer answer, their departure reaches whoever knocked
  // instead of leaving them with an "alerted" addressed to nobody.
  h2.die();
  h1.send({ type: 'knock' });
  const dismissed = await h1.expect('peer-left').then((m) => m, () => null);
  check(!!dismissed, 'whoever stops answering is dismissed, and the other knows');
  // The reason tells a drop from a departure: whoever drops will most
  // likely be back, and the other had better keep their place a while
  // longer.
  check(dismissed?.reason === 'dropped', 'a dead connection is announced as a drop');

  h1.close(); h2.close();

  // --- "still there?": the other's state on request -------------------------
  // Whoever waits looks at a line saying "waiting" or "cannot be reached".
  // The announcements tell the changes, but the drop of somebody who is
  // merely listening is found out by the server at its leisure: with no
  // way of asking, that line would go on saying something no longer true.
  const p1 = client();
  await p1.open();
  p1.send({ type: 'join', key: KEY, room: 'ask', name: 'P1', side: 'A', mode: 'active' });
  await p1.expect('joined');

  p1.send({ type: 'presence' });
  const alone = await p1.expect('presence');
  check(alone.peerPresent === false, 'on one’s own: the other is absent');

  const p2 = client();
  await p2.open();
  p2.send({ type: 'join', key: KEY, room: 'ask', name: 'P2', side: 'B', mode: 'listening' });
  await p2.expect('joined');
  await p1.expect('peer-joined');

  p1.send({ type: 'presence' });
  const listening = await p1.expect('presence');
  check(listening.peerPresent === true && listening.peerActive === false,
    'the other listening: present but not in the channel');
  check(listening.peerName === 'P2', 'the answer also says what they are called');

  p2.send({ type: 'mode', mode: 'active' });
  await p1.expect('peer-mode');
  p1.send({ type: 'presence' });
  const inChannel = await p1.expect('presence');
  check(inChannel.peerActive === true, 'the other in the channel: the answer says so');

  // Asking also makes that presence be checked. It is watched with the
  // other LISTENING, where the ordinary heartbeat is slow: that way a tap
  // arriving at once can only be the one asked for from here, and not the
  // ordinary round that would have gone by anyway.
  p2.send({ type: 'mode', mode: 'listening' });
  await p1.expect('peer-mode');
  await wait(100);
  const beforeAsking = p2.pings();
  p1.send({ type: 'presence' });
  await p1.expect('presence');
  await wait(150);
  check(p2.pings() > beforeAsking, 'asking questions the other');

  // And if that presence is a ghost, the dismissal comes within seconds
  // instead of at the next round of the slow heartbeat.
  p2.die();
  p1.send({ type: 'presence' });
  await p1.expect('presence');
  const ghost = await p1.expect('peer-left').then((m) => m, () => null);
  check(!!ghost, 'a dead presence is unmasked by the question');

  p1.close(); p2.close();

  // Whoever has not gone into any room has nobody to ask about: they are
  // reminded to introduce themselves, instead of being answered "not
  // there", which would be true by accident.
  const p3 = client();
  await p3.open();
  p3.send({ type: 'presence' });
  const withoutRoom = await p3.expect('error');
  check(withoutRoom.error === 'expected-join', 'with no room one is asked to join first');
  p3.close();

  // --- the key of the house --------------------------------------------------
  // Whoever does not have it is turned away at the door, before being
  // told anything: the relay's credentials travel in the very first
  // message, and they are not for strangers.
  const k1 = client();
  await k1.open();
  k1.send({ type: 'join', room: 'pair1', name: 'X', side: 'A' });
  const noKey = await k1.expect('error');
  check(noKey.error === 'not-allowed', 'with no key one does not get in');
  check(await k1.closed(1000), 'and the door is closed');

  const k2 = client();
  await k2.open();
  k2.send({ type: 'join', room: 'pair1', key: 'sbagliata', name: 'X', side: 'A' });
  const badKey = await k2.expect('error');
  check(badKey.error === 'not-allowed', 'with the wrong key, the same');

  const kOk = client();
  await kOk.open();
  kOk.send({ type: 'join', room: 'chiave', key: KEY, name: 'X', side: 'A' });
  const good = await kOk.expect('joined');
  check(good.type === 'joined', 'with the right key one gets in');
  check(!!good.turn, 'and only then are the relay credentials handed over');
  kOk.close();

  // --- a wanted departure ---------------------------------------------------
  const v1 = client();
  await v1.open();
  v1.send({ type: 'join', key: KEY, room: 'goodbyes', name: 'V1', side: 'A', mode: 'listening' });
  await v1.expect('joined');
  const v2 = client();
  await v2.open();
  v2.send({ type: 'join', key: KEY, room: 'goodbyes', name: 'V2', side: 'B', mode: 'listening' });
  await v2.expect('joined');
  await v1.expect('peer-joined');

  v2.send({ type: 'bye' });
  const saidBye = await v1.expect('peer-left');
  check(saidBye.reason === 'bye', 'whoever says goodbye is announced as gone, not as dropped');
  check(typeof saidBye.at === 'number' && Date.now() - saidBye.at < slow(5000),
    'and with the moment it happened');

  // Whoever comes in afterwards learns when, and how, the other left.
  v1.close();
  await wait(200);
  const v1b = client();
  await v1b.open();
  v1b.send({ type: 'join', key: KEY, room: 'goodbyes', name: 'V1', side: 'A', mode: 'listening' });
  const back = await v1b.expect('joined');
  check(back.peerPresent === false && back.peerGone?.reason === 'bye'
    && back.peerGone?.at === saidBye.at,
    'coming back, one learns the other said goodbye, and when');

  // And one who is there says since when it is in its state.
  const v2b = client();
  await v2b.open();
  v2b.send({ type: 'join', key: KEY, room: 'goodbyes', name: 'V2', side: 'B', mode: 'listening' });
  const met = await v2b.expect('joined');
  check(typeof met.since === 'number', 'whoever comes in is told its own moment too');
  check(typeof met.peerSince === 'number' && met.peerGone === undefined,
    'finding the other there, one learns since when');
  const joinedV2 = await v1b.expect('peer-joined');
  check(typeof joinedV2.since === 'number', 'and whoever arrives is announced with its moment');
  v2b.send({ type: 'mode', mode: 'active' });
  const moved = await v1b.expect('peer-mode');
  check(typeof moved.since === 'number' && moved.since >= joinedV2.since,
    'a change of state carries its moment');
  // Out and straight back in: the same stretch, the same moment.
  v2b.send({ type: 'mode', mode: 'listening' });
  await v1b.expect('peer-mode');
  await wait(50);
  v2b.send({ type: 'mode', mode: 'active' });
  const backIn = await v1b.expect('peer-mode');
  check(backIn.since === moved.since, 'out and back in within half a minute keeps the moment');
  // Available: since when on the server at all, in the channel or not.
  check(typeof met.available === 'number' && met.available === joinedV2.available,
    'whoever comes in is told since when it is available, and announced with it');
  check(met.peerAvailable === back.available,
    'and learns since when the other is available');
  check(moved.since > joinedV2.available || moved.since === joinedV2.available,
    'going into the channel does not move the moment one became available');
  v2b.send({ type: 'presence' });
  const asked = await v2b.expect('presence');
  check(asked.peerAvailable === back.available, 'asked, the server says it again');
  v1b.close(); v2b.close();

  // --- a move to another connection and back keeps the moment ---------------
  // Moving away says goodbye to the channel, and the seat that waits for
  // calls takes the place at once, listening; back within half a minute,
  // the channel carries on from its old moment.
  const mv = client();
  await mv.open();
  mv.send({ type: 'join', key: KEY, room: 'moves', name: 'M', side: 'A', mode: 'listening' });
  await mv.expect('joined');
  await wait(50);
  mv.send({ type: 'mode', mode: 'active' });
  const mvIn = await mv.expect('mode-since');
  await wait(50);
  mv.send({ type: 'bye' });
  await wait(50);
  const mvWaiting = client();
  await mvWaiting.open();
  mvWaiting.send({ type: 'join', key: KEY, room: 'moves', name: 'M', side: 'A', mode: 'listening' });
  const mvWaitJoined = await mvWaiting.expect('joined');
  check(mvWaitJoined.since !== mvIn.since, 'the seat that waits does not take the channel\'s moment');
  await wait(300);
  const mvBack = client();
  await mvBack.open();
  mvBack.send({ type: 'join', key: KEY, room: 'moves', name: 'M', side: 'A', mode: 'listening' });
  await mvBack.expect('joined');
  mvBack.send({ type: 'mode', mode: 'active' });
  const mvBackIn = await mvBack.expect('mode-since');
  check(mvBackIn.since === mvIn.since,
    'moved away and back within half a minute, the channel keeps its moment');
  const mvDirect = client();
  await mvDirect.open();
  mvBack.send({ type: 'bye' });
  await wait(50);
  mvWaiting.close();
  const mvWaiting2 = client();
  await mvWaiting2.open();
  mvWaiting2.send({ type: 'join', key: KEY, room: 'moves', name: 'M', side: 'A', mode: 'listening' });
  await mvWaiting2.expect('joined');
  mvDirect.send({ type: 'join', key: KEY, room: 'moves', name: 'M', side: 'A', mode: 'active' });
  const mvDirectJoined = await mvDirect.expect('joined');
  check(mvDirectJoined.since === mvIn.since, 'and so when coming back straight into the channel');
  mv.close(); mvBack.close(); mvWaiting2.close(); mvDirect.close();

  // An update: Duetto dropped in the channel, back at once waiting, and
  // into the channel when opened - past a goodbye's half minute, within
  // a drop's minute, counted from the drop.
  const up = client();
  await up.open();
  up.send({ type: 'join', key: KEY, room: 'update', name: 'U', side: 'A', mode: 'listening' });
  await up.expect('joined');
  await wait(50);
  up.send({ type: 'mode', mode: 'active' });
  const upIn = await up.expect('mode-since');
  up.close();
  await wait(50);
  const upWaiting = client();
  await upWaiting.open();
  upWaiting.send({ type: 'join', key: KEY, room: 'update', name: 'U', side: 'A', mode: 'listening' });
  await upWaiting.expect('joined');
  await wait(1500);
  const upOpened = client();
  await upOpened.open();
  upOpened.send({ type: 'join', key: KEY, room: 'update', name: 'U', side: 'A', mode: 'listening' });
  await upOpened.expect('joined');
  upOpened.send({ type: 'mode', mode: 'active' });
  const upBackIn = await upOpened.expect('mode-since');
  check(upBackIn.since === upIn.since,
    'after an update, back in the channel within the minute keeps its moment');
  upWaiting.close(); upOpened.close();

  // --- a drop followed by a quick return is never announced -------------------
  // A drop is usually a change of network: the same phone is back within
  // seconds. The departure is held for a moment, and if they return in
  // time nobody downstream ever flinches.
  const gr1 = client();
  await gr1.open();
  gr1.send({ type: 'join', key: KEY, room: 'grace', name: 'G1', side: 'A', mode: 'listening' });
  await gr1.expect('joined');
  const gr2 = client();
  await gr2.open();
  gr2.send({ type: 'join', key: KEY, room: 'grace', name: 'G2', side: 'B', mode: 'listening' });
  await gr2.expect('joined');
  await gr1.expect('peer-joined');

  gr2.close(); // a drop, not a goodbye
  const gr2b = client();
  await gr2b.open();
  gr2b.send({ type: 'join', key: KEY, room: 'grace', name: 'G2', side: 'B', mode: 'listening' });
  const gr2bJoined = await gr2b.expect('joined');
  await gr1.expect('peer-joined');
  check(await gr1.expectNone('peer-left', GRACE_MS * 3),
    'a drop followed by a quick return is never announced');

  // And whoever really stays away is announced all the same, a little
  // later, still as a drop.
  gr2b.close();
  const stayedAway = await gr1.expect('peer-left');
  check(stayedAway.reason === 'dropped',
    'whoever stays away is announced as dropped, after the wait');
  // Back within the minute - an update of the app takes a few seconds -
  // in the same state: it carries on from its old moment.
  const gr2c = client();
  await gr2c.open();
  gr2c.send({ type: 'join', key: KEY, room: 'grace', name: 'G2', side: 'B', mode: 'listening' });
  const gr2cJoined = await gr2c.expect('joined');
  check(gr2cJoined.since === gr2bJoined.since,
    'back within the minute in the same state, a phone keeps its moment');
  check(gr2cJoined.available === gr2bJoined.available,
    'and its moment of being available too');
  gr2c.close();
  gr1.close();

  // --- away longer than the server remembers ----------------------------------
  // An hour without signal, on 21 November, and "available since" came
  // back as the moment the signal did. The phone that never left says
  // so, sending back the moments it was given. One that says nothing,
  // or moments that cannot be, starts again.
  const away = {};
  for (const room of ['keptSame', 'keptOther', 'keptNone', 'keptFuture']) {
    const other = client();
    await other.open();
    other.send({ type: 'join', key: KEY, room, name: 'O', side: 'A', mode: 'listening' });
    await other.expect('joined');
    const me = client();
    await me.open();
    me.send({ type: 'join', key: KEY, room, name: 'M', side: 'B', mode: 'listening' });
    const joined = await me.expect('joined');
    await other.expect('peer-joined');
    me.send({ type: 'mode', mode: 'active' });
    const moved = await me.expect('mode-since');
    away[room] = { other, me, joined, moved };
  }
  for (const { me } of Object.values(away)) me.close(); // drops, not goodbyes
  // Longer than RECENT_MS: the server has forgotten them all.
  await wait(4600);
  const backFrom = async (room, mode, kept) => {
    const me = client();
    await me.open();
    me.send({ type: 'join', key: KEY, room, name: 'M', side: 'B', mode, kept });
    const joined = await me.expect('joined');
    const seen = await away[room].other.expect('peer-joined');
    return { me, joined, seen };
  };
  {
    const was = away.keptSame;
    const { me, joined, seen } = await backFrom('keptSame', 'active',
      { available: was.joined.available, since: was.moved.since, mode: 'active' });
    check(joined.available === was.joined.available && joined.since === was.moved.since,
      'away longer than the server remembers, the phone\'s own word keeps both moments');
    check(seen.available === was.joined.available && seen.since === was.moved.since,
      'and the other is told the old moments');
    me.close();
  }
  {
    const was = away.keptOther;
    const { me, joined } = await backFrom('keptOther', 'listening',
      { available: was.joined.available, since: was.moved.since, mode: 'active' });
    check(joined.available === was.joined.available && joined.since > was.moved.since,
      'back in another state: still available since then, waiting since now');
    me.send({ type: 'mode', mode: 'active' });
    const movedAgain = await me.expect('mode-since');
    check(movedAgain.since > was.moved.since,
      'and back into the channel it is a new stretch, not the one left long ago');
    me.close();
  }
  {
    const was = away.keptNone;
    const { me, joined } = await backFrom('keptNone', 'active', undefined);
    check(joined.available > was.joined.available && joined.since > was.moved.since,
      'without the phone\'s word, a long absence starts both moments again');
    me.close();
  }
  {
    const was = away.keptFuture;
    const later = Date.now() + 60_000;
    const { me, joined } = await backFrom('keptFuture', 'active',
      { available: later, since: later, mode: 'active' });
    check(joined.available > was.joined.available && joined.available < later,
      'moments yet to come are not believed');
    me.close();
  }
  for (const { other } of Object.values(away)) other.close();

  // --- a knock into the hole waits on the doormat ------------------------------
  // Knocking during the other's change of cell used to simply never have
  // happened: now it is honest with the knocker - there IS nobody - and
  // is delivered the moment they come back.
  const kk1 = client();
  await kk1.open();
  kk1.send({ type: 'join', key: KEY, room: 'gracek', name: 'K1', side: 'A', mode: 'listening' });
  await kk1.expect('joined');
  const kk2 = client();
  await kk2.open();
  kk2.send({ type: 'join', key: KEY, room: 'gracek', name: 'K2', side: 'B', mode: 'listening' });
  await kk2.expect('joined');
  await kk1.expect('peer-joined');

  const kk2b = client();
  await kk2b.open();
  kk2.close();
  await wait(50);
  kk1.send({ type: 'knock' });
  const missed = await kk1.expect('knock-result');
  check(missed.ok === false && missed.error === 'peer-offline',
    'knocking into the hole: told honestly there is nobody');
  const returnedAt = Date.now();
  kk2b.send({ type: 'join', key: KEY, room: 'gracek', name: 'K2', side: 'B', mode: 'listening' });
  await kk2b.expect('joined');
  const held = await kk2b.expect('notify');
  check(held.reason === 'knock' && held.name === 'K1',
    'and the knock is waiting for them on their return');
  check(typeof held.at === 'number' && held.at <= returnedAt,
    'with the moment it was made, not the moment it is delivered');
  kk1.close(); kk2b.close();

  // --- a refused join leaves no trace ----------------------------------------
  // Room names are chosen by whoever knocks: if a join turned away at
  // the door left an entry behind, made-up names would pile up in the
  // server's memory for ever.
  const healthz = async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    return res.json();
  };
  // The goodbyes above are still propagating: the baseline is taken
  // once the doors have finished swinging.
  await wait(300);
  const roomsBefore = (await healthz()).rooms;
  const shadow = client();
  await shadow.open();
  shadow.send({ type: 'join', room: 'made-up-name-xyz', key: 'wrong', name: 'G' });
  await shadow.expect('error');
  await shadow.closed(1000);
  check((await healthz()).rooms === roomsBefore, 'a refused join leaves no room behind');

  // --- a talkative connection is never taken for dead -------------------------
  // A phone busy speaking may answer the protocol's ping late: its
  // messages are proof enough that it is there, and must forgive the
  // pending ping - terminating a connection that is actively talking
  // would be the one way to get the heartbeat exactly wrong.
  const chatty = new WebSocket(URL, { autoPong: false });
  await new Promise((r) => chatty.once('open', r));
  chatty.send(JSON.stringify({ type: 'join', key: KEY, room: 'talkers', name: 'T', side: 'A', mode: 'active' }));
  let chattyClosed = false;
  chatty.on('close', () => { chattyClosed = true; });
  // Slower than the heartbeat (so pings do go out) but faster than the
  // answer window (so a message always lands before the patience runs
  // out) - the exact shape of a phone talking with a late pong.
  for (let i = 0; i < 5; i++) {
    await wait(Math.floor(ANSWER_WAIT_MS * 0.8));
    if (!chattyClosed) chatty.send(JSON.stringify({ type: 'presence' }));
  }
  check(!chattyClosed, 'messages forgive a late pong: the talkative one stays');
  try { chatty.close(); } catch { /* noop */ }

  // And the regression twin: silent AND pongless must still be found out.
  const mute = new WebSocket(URL, { autoPong: false });
  await new Promise((r) => mute.once('open', r));
  mute.send(JSON.stringify({ type: 'join', key: KEY, room: 'talkers2', name: 'M', side: 'A', mode: 'active' }));
  const muteGone = await new Promise((r) => {
    const t = setTimeout(() => r(false), slow(HEARTBEAT_ACTIVE_MS + ANSWER_WAIT_MS * 3));
    mute.once('close', () => { clearTimeout(t); r(true); });
  });
  check(muteGone, 'silent and pongless is still dismissed');

  // --- a message meant to hurt does not bring the house down ------------------
  // Junk in every field the handlers touch: the server may well answer
  // "error", but it must still be standing for the next one to knock.
  const poison = client();
  await poison.open();
  poison.send({ type: 'join', key: KEY, room: 'poison', name: { a: 1 }, side: 'X', mode: 42 });
  await poison.expect('joined');
  poison.send({ type: 'signal' });
  poison.send({ type: 'mode', mode: null });
  poison.send({ type: 'knock', extra: [Symbol] });
  poison.send({ type: 'invite', label: {} });
  poison.send({ type: 'forget', pub: 12345 });
  await wait(200);
  const after = client();
  await after.open();
  after.send({ type: 'join', key: KEY, room: 'poison2', name: 'OK', side: 'A' });
  await after.expect('joined');
  check(true, 'poisoned messages: the server is still standing');
  poison.close(); after.close();

  // Frames that are JSON and no message, a card that cannot be made a
  // string, a payload too deep to be forwarded: each of them brought
  // the whole server down, with every pair on it. Now they cost the
  // connection that sent them, and nothing else.
  const nothing = client();
  await nothing.open();
  for (const frame of ['null', '[]', '7', '"x"', 'true']) nothing.raw(frame);
  const answers = await Promise.all([1, 2, 3, 4, 5].map(() => nothing.expect('error')));
  check(answers.every((a) => a.error === 'invalid-json'),
    'null, a list, a number, a string: each answered as no message');
  check(await nothing.closeCode(300) === null, 'and the connection stays');
  nothing.close();

  const odd = client();
  await odd.open();
  odd.send({ type: 'door', pub: { toString: 1, valueOf: 1 }, sig: 'x' });
  check(await odd.closeCode(1000) === 1011, 'a card that is no string closes that connection alone');

  const deepA = client();
  await deepA.open();
  deepA.send({ type: 'join', key: KEY, room: 'deep', name: 'A', side: 'A' });
  await deepA.expect('joined');
  const deepB = client();
  await deepB.open();
  deepB.send({ type: 'join', key: KEY, room: 'deep', name: 'B', side: 'B' });
  await deepB.expect('joined');
  const depth = 100000;
  deepA.raw(`{"type":"signal","payload":${'['.repeat(depth)}${']'.repeat(depth)}}`);
  check(await deepA.closeCode(1000) === 1011, 'a payload too deep to forward closes its sender');
  check(await deepB.closeCode(300) === null, 'and the other side stays in');
  deepB.close();

  const standing = client();
  await standing.open();
  standing.send({ type: 'join', key: KEY, room: 'poison3', name: 'OK', side: 'A' });
  await standing.expect('joined');
  check(true, 'and after all of them the server is still standing');
  standing.close();

  // --- a phone with a key of its own ------------------------------------------
  // The server is restarted with a list of allowed phones: from that
  // moment the door is a signature, and the word of the house counts
  // for nothing.
  // --- the moments survive a restart ------------------------------------------
  // A phone waiting since 17:32 came back from a restart of the server
  // "waiting since 18:41". The server writes the moments on the way
  // out and reads them back on the way in.
  {
    const PORTR = 8796;
    const FILER = `${tmpdir()}/duetto-restart-${process.pid}.json`;
    const start = () => spawn('node', ['src/index.js'], {
      env: {
        ...process.env, PORT: String(PORTR), HOST: '127.0.0.1', SERVER_KEY: KEY,
        DEVICES_FILE: FILER, PEER_LEFT_GRACE_MS: String(slow(GRACE_MS)),
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const r1 = start();
    await wait(600);
    const x = client(PORTR);
    await x.open();
    x.send({ type: 'join', key: KEY, room: 'restart', name: 'X', side: 'A', mode: 'listening' });
    const xFirst = await x.expect('joined');
    const y = client(PORTR);
    await y.open();
    y.send({ type: 'join', key: KEY, room: 'restart', name: 'Y', side: 'B', mode: 'listening' });
    await y.expect('joined');
    await wait(300);
    const gone1 = new Promise((r) => r1.once('exit', r));
    r1.kill('SIGTERM');
    await gone1;
    const r2 = start();
    await wait(600);
    const x2 = client(PORTR);
    await x2.open();
    x2.send({ type: 'join', key: KEY, room: 'restart', name: 'X', side: 'A', mode: 'listening' });
    const xAgain = await x2.expect('joined');
    check(xAgain.since === xFirst.since,
      'after a restart of the server, a phone in the same state keeps its moment');
    check(xAgain.available === xFirst.available,
      'and its moment of being available');
    check(xAgain.peerGone?.reason === 'dropped' && xAgain.peerGone.at > xFirst.since,
      'and the other, not back yet, is out of reach since the restart');
    const y2 = client(PORTR);
    await y2.open();
    y2.send({ type: 'join', key: KEY, room: 'restart', name: 'Y', side: 'B', mode: 'active' });
    const yAgain = await y2.expect('joined');
    check(yAgain.peerSince === xFirst.since, 'and the other is told the old moment');
    check(yAgain.since > xFirst.since, 'while one that came back in another state starts again');
    x2.close(); y2.close();
    const gone2 = new Promise((r) => r2.once('exit', r));
    r2.kill('SIGTERM');
    await gone2;
    for (const f of [FILER, `${FILER}.bak`]) { try { unlinkSync(f); } catch { /* never written */ } }
  }

  // On the way out, it must leave on its own feet even with sockets
  // still open: a shutdown that waits for everybody's close handshake
  // can wait for ever.
  const exited = new Promise((r) => srv.once('exit', () => r(true)));
  srv.kill('SIGTERM');
  check(await Promise.race([exited, wait(4000).then(() => false)]),
    'told to stop, it stops within moments');
  await wait(300);
  const srv2 = spawn('node', ['src/index.js'], {
    env: {
      ...process.env, PORT: String(PORT2), HOST: '127.0.0.1',
      AUTHORISED_KEYS: `anna:${anna.pub}`,
      HEARTBEAT_TICK_MS: String(slow(50)),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await wait(600);

  const s1 = client(PORT2);
  await s1.open();
  await wait(150);
  check(!!s1.nonce(), 'the server says a number to sign, as soon as one connects');
  s1.send({ type: 'join', room: 'firme', name: 'Anna', side: 'A',
    pub: anna.pub, sig: anna.signs(s1.nonce()) });
  const signedIn = await s1.expect('joined');
  check(signedIn.type === 'joined', 'the phone on the list signs and gets in');

  const s2 = client(PORT2);
  await s2.open();
  await wait(150);
  s2.send({ type: 'join', room: 'una-stanza-di-nessuno', name: 'X', side: 'B',
    pub: stranger.pub, sig: stranger.signs(s2.nonce()) });
  const notOnList = await s2.expect('error');
  check(notOnList.error === 'not-allowed', 'a phone that is not on the list does not');

  const s3 = client(PORT2);
  await s3.open();
  await wait(150);
  // Anna's key, and a signature made for another connection: the number
  // is picked afresh every time, so a stolen signature is worth nothing.
  s3.send({ type: 'join', room: 'un-altra-stanza', name: 'X', side: 'B',
    pub: anna.pub, sig: anna.signs(s1.nonce()) });
  const replayed = await s3.expect('error');
  check(replayed.error === 'not-allowed', 'and neither does a signature made for another');

  const s4 = client(PORT2);
  await s4.open();
  await wait(150);
  s4.send({ type: 'join', room: 'una-terza-stanza', key: KEY, name: 'X', side: 'B' });
  const wordOnly = await s4.expect('error');
  check(wordOnly.error === 'not-allowed', 'with the list up, the word of the house is not enough');

  s1.close(); s2.close(); s3.close(); s4.close();
  srv2.kill('SIGTERM');
  await wait(200);

  // --- an invitation ----------------------------------------------------------
  // A code made for one person, spent by the first phone that uses it:
  // from then on that phone is on the list like any other, and the code
  // is worth nothing to anybody else.
  const invited = phone();
  const late = phone();
  const srv3 = spawn('node', ['src/index.js'], {
    env: {
      ...process.env, PORT: String(PORT3), HOST: '127.0.0.1',
      AUTHORISED_KEYS: `anna:${anna.pub}`,
      DEVICES_FILE: LIST_FILE,
      HEARTBEAT_TICK_MS: String(slow(50)),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await wait(600);

  const { addInvitation } = await import('./src/devices.js');
  const { code } = addInvitation('bruno');

  const i1 = client(PORT3);
  await i1.open();
  await wait(150);
  i1.send({ type: 'join', room: 'inviti', name: 'Bruno', side: 'A',
    pub: invited.pub, sig: invited.signs(i1.nonce()), invite: code });
  const enrolled = await i1.expect('joined');
  check(enrolled.type === 'joined', 'an invitation lets a phone in');
  i1.close();

  // The same phone, with no invitation: it is on the list now.
  const i2 = client(PORT3);
  await i2.open();
  await wait(150);
  i2.send({ type: 'join', room: 'inviti', name: 'Bruno', side: 'A',
    pub: invited.pub, sig: invited.signs(i2.nonce()) });
  const remembered = await i2.expect('joined');
  check(remembered.type === 'joined', 'and from then on it needs none');
  i2.close();

  // Somebody who came in with an invitation can open connections of
  // their own - and hands out nothing: otherwise the first person
  // invited could invite the world.
  const inv = client(PORT3);
  await inv.open();
  await wait(150);
  inv.send({ type: 'join', room: 'stanza-di-bruno', name: 'Bruno', side: 'A',
    pub: invited.pub, sig: invited.signs(inv.nonce()) });
  const invitedJoined = await inv.expect('joined');
  check(invitedJoined.owner === false, 'somebody invited is not told they may invite');
  check(invitedJoined.opens === true, 'but they may open connections of their own');
  inv.send({ type: 'invite', name: 'chiunque' });
  const noHandingOut = await inv.expect('error');
  check(noHandingOut.error === 'not-yours', 'and cannot hand out invitations');
  inv.close();

  // Somebody else with the same code: it was spent.
  const i3 = client(PORT3);
  await i3.open();
  await wait(150);
  i3.send({ type: 'join', room: 'inviti', name: 'X', side: 'B',
    pub: late.pub, sig: late.signs(i3.nonce()), invite: code });
  const spent = await i3.expect('error');
  check(spent.error === 'not-allowed', 'a code passed on is worth nothing: it is spent');
  i3.close();

  // Taken off the list, and out at the next knock without a restart.
  const { remove } = await import('./src/devices.js');
  remove('bruno');
  const i4 = client(PORT3);
  await i4.open();
  await wait(150);
  i4.send({ type: 'join', room: 'inviti', name: 'Bruno', side: 'A',
    pub: invited.pub, sig: invited.signs(i4.nonce()) });
  const revoked = await i4.expect('error');
  check(revoked.error === 'not-allowed', 'taken off the list, it is out at once');
  i4.close();

  // --- whoever is let in brings their own people -------------------------------
  // The other half of a connection has nothing to ask anybody: it is
  // let in beside the one on the list, and written down for that room
  // alone.
  const guest = phone();
  const g1 = client(PORT3);
  await g1.open();
  await wait(150);
  g1.send({ type: 'join', room: 'stanza-di-anna', name: 'Anna', side: 'A',
    pub: anna.pub, sig: anna.signs(g1.nonce()) });
  await g1.expect('joined');

  const g2 = client(PORT3);
  await g2.open();
  await wait(150);
  g2.send({ type: 'join', room: 'stanza-di-anna', name: 'La madre', side: 'B',
    pub: guest.pub, sig: guest.signs(g2.nonce()) });
  const alongside = await g2.expect('joined');
  check(alongside.type === 'joined', 'the other half is let in beside the one on the list');
  g2.close();

  // In another room that key is worth nothing: what one lets in does
  // not let in anybody else.
  const g3 = client(PORT3);
  await g3.open();
  await wait(150);
  g3.send({ type: 'join', room: 'una-stanza-sua', name: 'La madre', side: 'A',
    pub: guest.pub, sig: guest.signs(g3.nonce()) });
  const elsewhere = await g3.expect('error');
  check(elsewhere.error === 'not-allowed', 'and cannot open a room of their own');
  g3.close();

  // Anna leaves; her guest comes back to the room they share.
  g1.close();
  await wait(200);
  const g4 = client(PORT3);
  await g4.open();
  await wait(150);
  g4.send({ type: 'join', room: 'stanza-di-anna', name: 'La madre', side: 'B',
    pub: guest.pub, sig: guest.signs(g4.nonce()) });
  const backAlone = await g4.expect('joined');
  check(backAlone.type === 'joined', 'and comes back to that room on their own');
  g4.close();

  // A third phone that has merely learnt the room's name: the seat is taken.
  const outsider = phone();
  const g5 = client(PORT3);
  await g5.open();
  await wait(150);
  g5.send({ type: 'join', room: 'stanza-di-anna', name: 'X', side: 'A',
    pub: outsider.pub, sig: outsider.signs(g5.nonce()) });
  const notTheGuest = await g5.expect('error');
  check(notTheGuest.error === 'not-allowed', 'a stranger who knows the room stays out');
  g5.close();

  // --- the brake counts only strangers -----------------------------------------
  // At home every phone shares one address: counting the knocks of
  // those the server knows, a restart would lock the household out -
  // and each refusal answered by another knock keeps it that way.
  const many = client(PORT3);
  await many.open();
  await wait(150);
  for (let i = 0; i < 40; i += 1) {
    many.send({ type: 'join', room: 'stanza-di-anna', name: 'Anna', side: 'A',
      pub: anna.pub, sig: anna.signs(many.nonce()) });
  }
  const stillIn = await many.expect('joined');
  check(stillIn.type === 'joined', 'a phone it knows is not counted against the brake');
  many.close();

  // --- inviting from the app --------------------------------------------------
  // The phone asking is at the other end of a connection this server
  // let in by signature: there is nothing new to prove. A guest's phone
  // is answered no.
  const a1 = client(PORT3);
  await a1.open();
  await wait(150);
  a1.send({ type: 'join', room: 'ufficio-di-anna', name: 'Anna', side: 'A',
    pub: anna.pub, sig: anna.signs(a1.nonce()) });
  const asOwner = await a1.expect('joined');
  check(asOwner.owner === true, 'a phone of the owner\u2019s is told that it may invite');

  a1.send({ type: 'invite', name: 'carla' });
  const made = await a1.expect('invited');
  check(!!made.code && made.name === 'carla', 'and makes an invitation from the app');

  const list = await a1.expect('people');
  check(Array.isArray(list.people) && Array.isArray(list.invitations),
    'the list of people comes with it, unasked');
  check(list.invitations.some((i) => i.code === made.code),
    'and the invitation just made is in it');

  // Somebody uses it: from here on they are in the list by name.
  const carla = client(PORT3);
  await carla.open();
  await wait(150);
  carla.send({ type: 'join', room: 'stanza-di-carla', name: 'Carla', side: 'A',
    pub: late.pub, sig: late.signs(carla.nonce()), invite: made.code });
  await carla.expect('joined');
  carla.close();

  a1.send({ type: 'people' });
  const withCarla = await a1.expect('people');
  check(withCarla.people.some((p) => p.name === 'carla'),
    'and whoever used it is in the list by name');
  // Rooms by id only on one's own line: somebody else's are a count.
  const carlaRow = withCarla.people.find((p) => p.name === 'carla');
  check(carlaRow?.rooms === 1 && Array.isArray(carlaRow.theirs) && carlaRow.theirs.length === 0,
    'somebody else’s rooms are counted, never listed by id');

  a1.send({ type: 'forget', name: 'carla' });
  // The list now comes unasked at every change, and the one sent when
  // Carla came in may still be in the queue: the next one is the answer.
  let shorter = await a1.expect('people');
  if (shorter.people.some((p) => p.name === 'carla')) shorter = await a1.expect('people');
  check(!shorter.people.some((p) => p.name === 'carla'), 'taking somebody away, from the app');
  a1.close();

  // The one let in beside somebody is a guest: they hand out nothing.
  const g6 = client(PORT3);
  await g6.open();
  await wait(150);
  g6.send({ type: 'join', room: 'stanza-di-anna', name: 'La madre', side: 'B',
    pub: guest.pub, sig: guest.signs(g6.nonce()) });
  const asGuestJoined = await g6.expect('joined');
  check(asGuestJoined.owner === false, 'a guest is told they may not');
  check(asGuestJoined.opens === false,
    'and that they cannot open a connection of their own either');
  g6.send({ type: 'invite', name: 'chiunque' });
  const refused = await g6.expect('error');
  check(refused.error === 'not-yours', 'and asking anyway gets nowhere');
  g6.close();

  // Anna takes the pair away: the room goes, with its guest. Knocking
  // again, the guest is told the pair is broken, not only "stranger".
  const g7 = client(PORT3);
  await g7.open();
  await wait(150);
  g7.send({ type: 'join', room: 'stanza-di-anna', name: 'Anna', side: 'A',
    pub: anna.pub, sig: anna.signs(g7.nonce()) });
  await g7.expect('joined');
  g7.send({ type: 'broken', room: 'stanza-di-anna' });
  g7.send({ type: 'forget', room: 'stanza-di-anna' });
  await wait(150);
  g7.close();
  const g8 = client(PORT3);
  await g8.open();
  await wait(150);
  g8.send({ type: 'join', room: 'stanza-di-anna', name: 'La madre', side: 'B',
    pub: guest.pub, sig: guest.signs(g8.nonce()) });
  const toldBroken = await g8.expect('pair-broken');
  const stillOut = await g8.expect('error');
  check(toldBroken.room === 'stanza-di-anna' && stillOut.error === 'not-allowed',
    'a guest whose room was taken away is told the pair is broken');
  g8.close();

  // On its way out it writes the list once more: waited for, or the
  // list taken away here is written again after.
  const gone3 = new Promise((r) => srv3.once('exit', r));
  srv3.kill('SIGTERM');
  await gone3;
  for (const f of [LIST_FILE, `${LIST_FILE}.bak`]) { try { unlinkSync(f); } catch { /* it was never written */ } }

  a.close(); c0.close(); d.close(); e.close(); f.close();
} catch (err) {
  console.error('Error in the test:', err.message);
  console.error('  after:', lastOk);
  failures++;
} finally {
  srv.kill('SIGTERM');
  await wait(200);
  console.log(failures === 0 ? '\nALL OK' : `\n${failures} FAILURES`);
  // What is needed to read a failure from somewhere else: these lines,
  // pasted with the FAILs above them, are enough.
  if (failures > 0) {
    const cpu = cpus();
    console.log(`node ${process.version}, ${process.platform}/${arch()}, `
      + `${cpu.length} cores (${cpu[0]?.model ?? '?'}), `
      + `${Math.round(totalmem() / 2 ** 20)} MB, load ${loadavg().map((l) => l.toFixed(1)).join(' ')}, `
      + `times x${SLOW}`);
    if (SLOW < 4) {
      console.log('If the failures are timeouts, the machine may only be slow: '
        + 'SMOKE_SLOW=4 npm run test:smoke makes every time four times as long.');
    }
  }
  process.exit(failures === 0 ? 0 : 1);
}
