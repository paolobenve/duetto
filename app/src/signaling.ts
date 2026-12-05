/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import { Foreground, Heartbeat, Journal } from 'duetto-platform';
import { SignalCrypto } from './crypto';
import { logger } from './log';
import { deviceKey, deviceModel, deviceName, type DeviceKey } from './device';
import { signAtDoor } from './doorSign';
import { VERSION_LABEL, BUILD } from './version';
import { PROTOCOL_SAID } from './protocol';
import type { LatestRelease } from './releases';

/**
 * The connection to the signalling server.
 *
 * The same connection serves two phases:
 *
 *  - PAIRING: public keys are exchanged in the clear (`pair` messages).
 *    There is nothing to hide: without the code - and the secret of a
 *    link that carries one, which never reaches the server - those keys
 *    are not enough to work anything out (see pairing.ts).
 *
 *  - EVERYDAY USE: everything else travels inside `signal`, encrypted
 *    with the key settled while pairing. The server forwards opaque
 *    envelopes.
 *
 * The `mode` tells the server whether we are merely reachable
 * (`listening`) or inside the channel (`active`).
 */

/** When and how the other person left, as the server saw it. */
export type PeerGone = { at: number; reason: 'bye' | 'dropped' } | null;

/** A moment from the server: a positive number of milliseconds, or 0. */
function moment(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function gone(v: any): PeerGone {
  const at = moment(v?.at);
  return at ? { at, reason: v.reason === 'bye' ? 'bye' : 'dropped' } : null;
}

/** A day as the server writes it: YYYY-MM-DD, never the hour. */
const isDay = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * When a finger last moved the microphone, the camera, the video - a
 * stamp each, kept across a session made again. The other side rings
 * for a change only when the stamp of its kind moved with it: see
 * onPeerState in App.tsx.
 */
export type Hand = { audio?: number; video?: number; camera?: number };

export type SignalMessage =
  | { kind: 'desc'; type: 'offer' | 'answer'; sdp: string }
  | { kind: 'ice'; candidate: any }
  // `watching`: the other app is really showing something on screen.
  // Missing in older builds, and then we assume it is: better to send
  // for nothing than to show a black rectangle.
  // `output`: where the sound comes out on the other side - speaker,
  // earpiece, headphones, bluetooth. It says how they are listening to
  // you, which is the thing people ask out loud all the time ("are you
  // on speaker?").
  // `version`: which Duetto is running over there. It explains the odd
  // things - something here that is missing there - without having to
  // ask. Missing in older builds, which is already an answer: it means
  // older than this very field.
  // `camera`: which of the two is filming. Nothing about the picture
  // changes - it is the same image - but the journal can then say what
  // the other person did, and "they turned the camera round" explains a
  // shot that suddenly changes.
  // `volume`: how loudly I am listening to YOU. It is the only way to
  // know that the other person has you turned down: it is a setting of
  // theirs, on their phone, and without telling each other you end up
  // repeating "can you hear me?" and never finding out that you were at
  // a quarter volume.
  // `sendDelay` and `recvDelay`: the two halves of the wait that THEIR
  // phone can time - the encoder and the send queue on one side, the
  // jitter buffer, the decoder and the loudspeaker on the other. A
  // journey is one phone's send half plus the road plus the other's
  // receive half, so neither could ever write it alone: they tell each
  // other the pieces they measure at home, and both do the sum.
  | { kind: 'state'; audio: boolean; video: boolean; aspect?: number; watching?: boolean;
      hwVp9?: boolean; output?: string; version?: string; build?: number; camera?: string;
      volume?: number; sendDelay?: number; recvDelay?: number;
      /** in another call on the phone: silent both ways until it ends */
      busy?: boolean;
      /** the battery, for the other side's diagnostics */
      batteryPct?: number; charging?: boolean; volSys?: number | null; gain?: number;
      /** how loudly they would hear us with their listening on: `volume` is 0 while it is off */
      held?: number;
      net?: string;
      /** the frames a second our video goes out at: a dark camera sends few */
      sentFps?: number;
      /** when a finger last moved each of these: the other side rings only for those */
      hand?: Hand;
      /** putting back how things were on coming in: not choices of the moment */
      restoring?: boolean;
      /** we let them talk through our silence: see talkThrough in webrtc.ts */
      talkThrough?: boolean;
      /** we hear their voice levelled: see ourLevelled in webrtc.ts */
      levelled?: boolean }
  // "I did not leave: the phone closed the window on me."
  //
  // Sent by the headless presence when it takes the place of an app
  // that was torn down without anybody asking. On the other side the
  // two arrived identical - "waiting" - and whoever read it had to
  // guess which of the two it was.
  // `how`: 'recents' when the window went with a swipe out of the
  // recent apps; missing from an older Duetto, and then it was the phone
  | { kind: 'tornDown'; how?: 'phone' | 'recents' }
  // The answering side cannot offer: if it ends up without a link and
  // the other one does not notice, the only way out is to ask.
  // Which Duetto is on the other phone, said as soon as the two find
  // each other - in the channel or merely waiting. It used to travel
  // only inside `state`, which the session sends, and the session
  // exists only in the channel: so while waiting nobody knew anything,
  // which is exactly when one would rather know before going in.
  //
  // It goes in the encrypted envelope and not through the server: what
  // version somebody is running is their business, not his.
  // And whether its diagnostics are on: the other side shows it, and
  // does not offer to ask for what is there already.
  | { kind: 'hello'; version: string; build?: number; protocol?: number; protocolMin?: number; diagnostics?: boolean }
  /** one phone asking the other to turn diagnostics on: see diagnosticsAsk.ts */
  | { kind: 'askDiagnostics' }
  // `already`: they were on before the request - nothing to announce.
  | { kind: 'diagnosticsAnswer'; answer: 'received' | 'on' | 'already' | 'later' | 'no' }
  /**
   * "Do it again". `road` asks for the gentler kind: the channel is
   * shaken to find a better road, not demolished - what carries the
   * voice goes on carrying it while the new road is tried. An older
   * app ignores the field and rebuilds, which is what it always did.
   */
  /**
   * `offer`: a renegotiation of the link as it stands - a video channel
   * to open, packets to change - not a rebuild. An older app ignores it
   * and rebuilds, as it always did.
   */
  | { kind: 'renegotiate'; road?: boolean; offer?: boolean; why?: string }
  /**
   * This phone has just changed network: the other watches its own
   * bandwidth estimate closely, a new episode for the stuck-estimate
   * cure. An older app ignores it.
   */
  | { kind: 'netChanged' }
  /** short packets, for both: `permanent` when it was written in the settings */
  | { kind: 'shortPackets'; on: boolean; permanent?: boolean; at?: number }
  // Video quality belongs to both: changing it on one phone changes it
  // on the other. Whoever receives it does not send it back.
  | { kind: 'quality'; value: string; at?: number }
  // Audio options belong to the conversation, not to one phone: a
  // richer voice makes sense when both of you turn it on.
  | { kind: 'audio'; richer: boolean; at?: number }
  // The journal of what the phone is doing, which each phone sends to
  // the other every so often: plug one of them into a computer and you
  // can read both. The other phone is in somebody else's hands and a
  // cable never reaches it.
  | { kind: 'journal'; text: string }
  // "I died and I am back": whoever watched the other one disappear
  // with no explanation deserves to know, and the phone that died finds
  // out why when it starts again. Nobody can send this while dying.
  // `back` is the time the app started again, on the phone that had
  // died. Without it the receiver can only say "now" - and if they were
  // disconnected, that message reaches them when THEY come back, so the
  // notice gave the time of the reader's own return.
  | { kind: 'death'; when: number; cause: string; back?: number }
  // A loud sound to call back somebody who is in the channel but not
  // answering: asleep, or with the phone on the far side of the room.
  // The sender picks it, the receiver's phone plays it.
  | { kind: 'alarm'; sound: string; at?: number }
  // A finger held down over there to talk through our silence: heard
  // while it keeps coming, every two seconds. See talkThrough in
  // webrtc.ts. An older app does not know it and stays silent.
  // `hears`: our answer is heard over there meanwhile - missing from an
  // older app, which does not play it.
  | { kind: 'talkThrough'; on: boolean; hears?: boolean };

export type PairMessage =
  // From a link with its secret (see pairing.ts): `linked` says the
  // key has the secret in it, `proof` is the other side's word made
  // with that key, for a letter read with nobody to answer it.
  | { kind: 'pubkey'; pub: string; name: string; linked?: boolean; proof?: string }
  | { kind: 'confirm'; proof: string };

export type Mode = 'listening' | 'active';

/** An ICE server (STUN or TURN) as WebRTC describes it. */
export type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type PresenceStatus =
  | 'connecting'
  | 'alone'      // connected, the other one is not in the channel
  | 'together'   // we are both in the channel
  | 'offline';   // no network, or the server is out of reach

export type SignalingEvents = {
  /**
   * @param detail with `offline`, the socket's closing code
   *
   * The code says WHO closed: 1006 is a network drop, 1000 and 1001 an
   * orderly close, 4xxx a refusal from the server. It is for whoever
   * reads the journal tomorrow, not for whoever is looking at the
   * screen now.
   */
  onStatus?: (s: PresenceStatus, detail?: string) => void;
  /** The people this server lets in, when we are allowed to ask. */
  onPeople?: (people: PersonOnServer[], invitations: InvitationOnServer[]) => void;
  /** An invitation just made, ready to be handed over. */
  onInvited?: (name: string, code: string, days: number) => void;
  onJoined?: (info: {
    polite: boolean;
    peerPresent: boolean;
    peerActive: boolean;
    peerName: string;
    /** the fallback relay, configured on the server */
    turn: IceServer | null;
    /** a STUN of the house, if the operator names one */
    stun: IceServer | null;
    /** whether this phone may invite: it is one of the owner's */
    owner: boolean;
    /** whether it may open connections of its own on this server */
    opens: boolean;
    /** whether this server carries reports to the beta testers' work items */
    reports: boolean;
    /** since when WE are in our state, as the server saw it; 0 if unknown */
    since: number;
    /** since when the other is in its state, as the server saw it; 0 if unknown */
    peerSince: number;
    /** when and how the other left, if they are away and the server knows */
    peerGone: PeerGone;
    /** since when WE are available - on the server, in the channel or not; 0 if unknown */
    available: number;
    /** since when the other is available; 0 if unknown or away */
    peerAvailable: number;
    /** the latest Duetto out, as the server knows it; null if it does not say */
    latest: LatestRelease | null;
    /** how the server talks, and the oldest way it understands; undefined from an older one */
    serverProtocol?: number;
    serverProtocolMin?: number;
  }) => void;
  /** the answer to a report sent through the server */
  onReportResult?: (ok: boolean, error?: string, url?: string) => void;
  /** the answer to an invitation written on a work item */
  onInviteNoteResult?: (ok: boolean, error?: string, url?: string) => void;
  /**
   * This connection was pushed out by another of the same phone's:
   * the server keeps one per phone in a room. Nobody reconnects by
   * themselves on this - two connections of one phone doing so pushed
   * each other out every second, for an hour, on a real phone.
   */
  onReplaced?: () => void;
  /** @param since the moment they came, as the server says it */
  onPeerJoined?: (name: string, mode: Mode, since: number, available: number) => void;
  /**
   * @param why 'bye' if they left, 'dropped' if the network went
   * @param at the moment, as the server says it
   */
  onPeerLeft?: (why: 'bye' | 'dropped', at: number) => void;
  onPeerMode?: (mode: Mode, name: string, since: number) => void;
  /** the other side has taken a new name, without leaving the room */
  onPeerName?: (name: string) => void;
  /** the moment the server took note of OUR change of state */
  onModeSince?: (since: number) => void;
  /** the answer to `askPresence`: how the other side is doing now */
  onPresence?: (info: {
    peerPresent: boolean; peerActive: boolean; peerName: string;
    peerSince: number; peerGone: PeerGone;
    /** since when the other is available; 0 if unknown or away */
    peerAvailable: number;
  }) => void;
  /** the server tells us: the other one came in, or knocked */
  /** @param at the moment it happened, as the server says it */
  onNotify?: (reason: 'peer-active' | 'knock', name: string, at: number) => void;
  onSignal?: (msg: SignalMessage) => void;
  onPair?: (msg: PairMessage) => void;
  /** the server took note that this room waits for its other half, until when */
  onAwaiting?: (room: string, until: string | null) => void;
  /** the letter for the maker of a code was left, or could not be */
  onPairMailResult?: (ok: boolean, error?: string) => void;
  /**
   * The mail: what the other half of a code handed over as a link left
   * for this phone. One letter per room, handed over at the door of any
   * room and gone from the server the moment it is.
   */
  onMail?: (items: { room: string; payload: PairMessage }[]) => void;
  onKnockResult?: (ok: boolean, error?: string) => void;
  /** the other side broke this pair: told now, or found on joining; the room, when said */
  onPairBroken?: (room?: string) => void;
  /**
   * Taken off this server's list: by its owner, or - 'new-owner' - by
   * another phone that came with the key and took the owner's place;
   * or - 'handed-over' - by this phone itself, giving its place to a
   * new one (see handover.ts).
   */
  onRemoved?: (why?: 'new-owner' | 'handed-over') => void;
  /**
   * Opposite, in this room, a new phone: the other person handed their
   * place over to it (see handover.ts) - the day it did. Said when it
   * happens, and at every joining for thirty days after.
   */
  onPeerNewPhone?: (room: string, day: string) => void;
  /** a member left the server by themselves: only the owner is told */
  onMemberLeft?: (name: string) => void;
  /** @param reason with `not-allowed`: 'stranger', 'bad-invite', 'bad-key' or 'taken-room' */
  onError?: (code: string, reason?: string) => void;
};

/**
 * Diagnostics for the connection to the server.
 *
 * The drops happen here, and used to leave no trace: only the effect on
 * the video was visible. Read them with:
 *
 *   adb logcat -s ReactNativeJS | grep duetto-sig
 */
const log = logger('[duetto-sig]');

// The wait between one attempt and the next. Kept short on purpose:
// reconnecting is not a detail here, it is the difference between being
// reachable and not. A failed attempt costs next to nothing.
/**
 * How long the server is given to say its number before we knock
 * anyway. Long enough for a round trip on a poor network, short enough
 * that nobody notices it.
 */
const GREETING_WAIT_MS = 700;

const RECONNECT_MIN_MS = 500;
/** How long to stand still when the server says we knock too often. */
const TOO_MANY_WAIT_MS = 60_000;
const RECONNECT_MAX_MS = 4000;
/** The wait for a card that could not be read, doubled each time: see cardMissing. */
const CARD_WAIT_MIN_MS = 2_000;
const CARD_WAIT_MAX_MS = 60_000;
/**
 * How long an attempt may stay "opening" before it is given up.
 *
 * An attempt can neither open nor fail: on 19 October the Edge's first
 * knock after the server's restart hung for fifteen seconds, until the
 * heartbeat threw it away, and the night before the POCO's hung for
 * forty-seven - while the server was there, taking the other phone's.
 * Five seconds, then a fresh one. Doubled at every attempt given up, to
 * twenty: on a slow mobile road the handshake can take longer than
 * five, and an attempt that would have made it must not be cut forever.
 */
const OPEN_WAIT_MIN_MS = 5000;
const OPEN_WAIT_MAX_MS = 20_000;
/**
 * How long the processor is held up, at most, while a lost server is
 * dialled again.
 *
 * The attempts are timers, and timers stand still while the processor
 * sleeps - which it does alone in the channel and waiting: on 15 October
 * the moto lost the server at 09:55 and found it again only at 10:07, at
 * the watchdog alarm's round. A minute is a dozen attempts; a server
 * still away after that is left to the alarm, so that a phone with no
 * network for hours is not kept awake for hours.
 */
const REDIAL_AWAKE_MS = 60_000;
/** each connection's own name for its hold on the processor */
let redialTags = 0;

/**
 * What the server last said of this phone, per connection: since when
 * it is available, and in which state since when.
 *
 * Sent back at each join (`kept`), for the server to carry them on
 * when it no longer remembers the phone. It remembers a phone for a
 * minute after a drop. On 21 November the POCO was without signal for
 * an hour, with Duetto running and waiting all along, and came back
 * "available since" the moment the signal returned.
 *
 * Shared by every connection of the process: the app hands over to the
 * waiting seat and back, and a hole begun on one may end on another.
 * Kept only in memory, so a Duetto that was closed starts again. A
 * goodbye (made unavailable, the pair broken) forgets them too: see
 * close. The moments are on the server's clock, as it said them.
 */
const keptMoments = new Map<string, { available: number; since: number; mode: Mode }>();

/** Somebody the server lets in, as the app shows them. */
export type PersonOnServer = {
  name: string;
  since: string;
  /** how many connections they have opened, and how many brought somebody */
  rooms: number;
  brought: number;
  /** the owner of the server, or somebody let in by an invitation */
  owner: boolean;
  /** the phone's make and model, when it said */
  model: string;
  /** this very phone */
  you: boolean;
  /** their rooms: the id is the pair's, known to the phone that opened it */
  theirs: { room: string; guest: boolean }[];
  /**
   * The days the phone came, and those it found the other, with the
   * last of those (YYYY-MM-DD, UTC's): null from a server that does not
   * count them, where nothing can be said.
   */
  days?: number | null;
  met?: number | null;
  lastMet?: string;
  /** the last day it was at the door, and which Duetto it has */
  seen?: string;
  version?: string;
  /** the day this place last passed to a new phone (YYYY-MM-DD), if it ever did */
  newPhone?: string;
};

export type InvitationOnServer = {
  name: string;
  code: string;
  expires: string;
  /**
   * The day it was written on its work item (YYYY-MM-DD), '' while it
   * is not. Absent from a server that keeps no such day: there the
   * phone's own mark is all there is (see SettingsScreen's notedOn).
   */
  noted?: string;
};

export type SignalingOptions = {
  serverUrl: string;
  /**
   * The key of the server, when it asks for one.
   *
   * It says nothing about who you are and it does not protect the pair:
   * that is the pairing code's business. It protects the SERVER - it is
   * the key of the house, and without it a stranger who has learnt the
   * address is turned away before being told anything, the relay's
   * credentials included.
   */
  serverKey?: string;
  /** the invitation, used once at the first knock on a new server */
  invitation?: string;
  /** the room = the fingerprint of the pairing code */
  room: string;
  displayName: string;
  /** the pair's key; missing while pairing */
  key?: Uint8Array | string | null;
  /** which side of the pair: it identifies the device, so that on
   *  reconnecting it takes its own seat back instead of being turned
   *  away */
  side?: 'A' | 'B';
  mode?: Mode;
  /** the token for a waiting room's seat, from a link's secret: see pairing.ts */
  seat?: string;
};

export class Signaling {
  private ws: WebSocket | null = null;
  /** Already knocked on this socket: it is done once, greeting or not. */
  private joined = false;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  /** The number to sign, when the server has one. */
  private nonce: string | null = null;
  /** How the server wants it signed: 2 is with its name inside (see doorSign.ts). */
  private door: unknown = undefined;
  private crypto: SignalCrypto | null = null;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = RECONNECT_MIN_MS;
  /** how long the next attempt may stay opening: see OPEN_WAIT_MIN_MS */
  private openWait = OPEN_WAIT_MIN_MS;
  /** an attempt given up since the last open: written down once per loss */
  private openStuckTold = false;
  /** when the socket now opening was made */
  private openingSince = 0;
  /** when the scheduled try is due: what a beat looks at, its timer standing still */
  private nextTryAt = 0;
  /**
   * A long wait, when the server says we are knocking too often.
   *
   * Its brake counts the knocks from one address in a minute, and at
   * home every phone shares the same one: after a restart they all come
   * back at once and the budget goes. Answering that with another knock
   * half a second later is what turns a brake into a wall - two a
   * second against thirty a minute, and it never clears. So we stand
   * still for a minute, which is the length of the window.
   */
  private pausedUntil = 0;
  /** the sockets in a row that had no card to show */
  private cardMissed = 0;
  private mode: Mode;
  /** the state the last join said: the one its `since` belongs to */
  private modeJoined: Mode = 'listening';
  /**
   * In the room, until the socket goes: losing it is what holds the
   * processor up for the dialling again. Only once per loss - a server
   * that cannot be reached is not held up for again at each of the
   * alarm's rounds.
   */
  private linkUp = false;
  private holdingAwake = false;
  private readonly awakeTag: string;

  constructor(private opts: SignalingOptions, private events: SignalingEvents) {
    this.crypto = opts.key ? new SignalCrypto(opts.key) : null;
    this.mode = opts.mode ?? 'listening';
    this.awakeTag = `${opts.room.slice(0, 6)}-${++redialTags}`;
  }

  /**
   * Try again now, without waiting for the scheduled attempt.
   *
   * For when we know something has changed - the app is back in the
   * foreground, the network has returned - and waiting would be wasted
   * time.
   */
  reconnectNow() {
    if (this.closedByUser) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.backoff = RECONNECT_MIN_MS;
    log('trying again now');
    this.open();
  }

  /** The key only arrives once pairing is done. */
  setKey(key: Uint8Array | string) {
    this.crypto = new SignalCrypto(key);
  }

  connect() {
    this.closedByUser = false;
    this.backoff = RECONNECT_MIN_MS;
    this.open();
  }

  private open() {
    // The pause is honoured here, at the one gate every road passes
    // through: rebuild(), reconnectNow() and the heartbeat's repairs
    // all end in open(), and each of them used to walk straight past
    // it - so the brake the pause was written for got hammered anyway,
    // by the very machinery meant to be patient.
    if (Date.now() < this.pausedUntil) {
      log('paused by the brake, not dialing yet');
      this.scheduleReconnect();
      return;
    }
    // Whoever was across the table belonged to the old socket: the
    // fresh `joined` will say whether they are still there.
    this.peerThere = false;
    this.events.onStatus?.('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.serverUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    // The previous one gets properly closed: merely abandoning it
    // leaves it alive, drawing power and speaking out of turn.
    const previous = this.ws;
    this.ws = ws;
    if (previous && previous !== ws) {
      try { previous.close(); } catch { /* it was dead already */ }
    }

    /**
     * Is this still the socket in use?
     *
     * An abandoned socket does not go quiet: its close can arrive
     * minutes after we opened another one - on mobile networks it
     * happens at every change of cell, because the network is slow to
     * notice that the connection is gone. Without this check that late
     * close declared "no link to the server" while the new socket was
     * alive and working, and from the outside the app appeared to lose
     * the server by itself after a few calm minutes.
     */
    const inUse = () => this.ws === ws;

    // An attempt neither opened nor failed is given up, and a fresh one
    // made (see OPEN_WAIT_MIN_MS). With the app behind this timer stands
    // still, and the quick beat does the same through nudge().
    this.openingSince = Date.now();
    const openTimer = setTimeout(() => {
      if (!inUse() || ws.readyState !== WebSocket.CONNECTING) return;
      this.giveUpOpening();
    }, this.openWait);

    const openedAt = Date.now();
    ws.onopen = () => {
      clearTimeout(openTimer);
      if (!inUse()) { try { ws.close(); } catch { /* noop */ } return; }
      log('connected to the server');
      this.backoff = RECONNECT_MIN_MS;
      this.openWait = OPEN_WAIT_MIN_MS;
      this.openStuckTold = false;
      /**
       * A breath for the server to say its number, and then in we go.
       *
       * A server that keeps a list of phones greets with a number to
       * sign: the signature is what shows this phone holds the secret
       * half of its key. One that does not, says nothing - and an older
       * one has never heard of any of this - so after a moment we knock
       * anyway, without a signature. Waiting for a greeting that will
       * never come would mean a new app unable to use an old server.
       */
      this.joined = false;
      // The number belongs to the socket that said it: an old one,
      // signed on a new connection, is worth nothing and would be
      // refused.
      this.nonce = null;
      this.door = undefined;
      this.joinTimer = setTimeout(() => { this.join(); }, GREETING_WAIT_MS);
    };

    ws.onmessage = (ev) => { if (inUse()) this.handle(ev.data); };
    ws.onerror = (e: any) => {
      if (!inUse()) return;
      log('network error:', e?.message ?? '(no details)');
    };
    ws.onclose = (e: any) => {
      clearTimeout(openTimer);
      if (!inUse()) {
        log('a socket we had already abandoned went down: not our concern');
        return;
      }
      // The code says WHO closed and why: 1006 is a network drop,
      // 1000/1001 an orderly close, 4xxx a refusal of ours.
      log('down after', Math.round((Date.now() - openedAt) / 1000), 's',
        '- code', e?.code ?? '?', e?.reason ? `(${e.reason})` : '');
      this.events.onStatus?.('offline', `${e?.code ?? '?'}${e?.reason ? `/${e.reason}` : ''}`);
      const lost = this.linkUp;
      this.linkUp = false;
      // 4006 is the server's "no" to this phone - not allowed, or
      // removed - and knocking again changes nothing until somebody
      // does something: an invitation, a key, another code. Trying
      // every few seconds would only fill the server's log with
      // refusals, and get the address banned along with whoever
      // shares it at home.
      if (e?.code === 4006) {
        log('refused for good: not trying again by myself');
        this.letSleep();
        return;
      }
      if (e?.code === 4005) {
        log('replaced by another connection of this phone: not trying again by myself');
        Journal.mark('server:replaced').catch(() => { /* noop */ });
        this.letSleep();
        this.events.onReplaced?.();
        return;
      }
      if (!this.closedByUser) {
        if (lost) this.holdAwake();
        this.scheduleReconnect();
      }
    };
  }

  /**
   * Knocks, once per socket.
   *
   * With a number from the server it goes signed, with the public half
   * of the phone's key alongside: whoever reads the list knows which
   * phone this is. Without one - an older server, or one that lets
   * everybody in - it goes as it always did.
   */
  private async join() {
    if (this.joined || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.joined = true;
    if (this.joinTimer) { clearTimeout(this.joinTimer); this.joinTimer = null; }
    const ws = this.ws;

    let card: { pub: string; sig: string; sigv?: 2; host?: string } | null = null;
    if (this.nonce) {
      await deviceName();
      let key: DeviceKey;
      try {
        key = await deviceKey();
      } catch {
        this.cardMissing(ws);
        return;
      }
      this.cardMissed = 0;
      try {
        // The server's name inside, when it asks for it: see doorSign.ts.
        card = { pub: key.pub, ...signAtDoor(key.sec, this.nonce, this.opts.serverUrl, this.door) };
      } catch {
        // Unable to sign: we knock all the same, and a server that
        // wants a signature will say no. Better a clear "not allowed"
        // than a connection that never happens.
      }
    }

    this.modeJoined = this.mode;
    this.rawSend({
      type: 'join',
      room: this.opts.room,
      key: this.opts.serverKey || undefined,
      pub: card?.pub,
      sig: card?.sig,
      sigv: card?.sigv,
      host: card?.host,
      invite: this.opts.invitation || undefined,
      name: this.opts.displayName || 'Someone',
      model: deviceModel(),
      // Which Duetto this is, for the owner's list: "0.9.16 (364)".
      version: `${VERSION_LABEL} (${BUILD})`,
      // How it talks: the server judges it, and says its own (see protocol.ts).
      ...PROTOCOL_SAID,
      mode: this.modeJoined,
      side: this.opts.side,
      // A server from before does not read it, and lets in as it did.
      seat: this.opts.seat || undefined,
      // Our moments, for a server that no longer remembers us: see
      // keptMoments. An older one does not read them.
      kept: this.opts.side ? keptMoments.get(this.keptKey()) : undefined,
    });
  }

  /** where this connection's moments are kept: the server and the room */
  private keptKey(): string {
    return `${this.opts.serverUrl}\n${this.opts.room}`;
  }

  /**
   * No card to show (see deviceKey).
   *
   * Knocking without one is a "not allowed", 4006, and the app stops
   * trying for good: a pair taken for lost because the storage did not
   * answer once. The socket goes instead, as when the network drops,
   * and the next one asks for the card again - after two seconds, then
   * twice as long each time, up to a minute: a storage that never
   * answers is not worth a knock every half second, all day.
   */
  private cardMissing(ws: WebSocket | null) {
    this.cardMissed += 1;
    const wait = Math.min(CARD_WAIT_MIN_MS * 2 ** (this.cardMissed - 1), CARD_WAIT_MAX_MS);
    log('the card of this phone could not be read: trying again in', wait, 'ms');
    if (this.cardMissed === 1) Journal.mark('server:card-unreadable').catch(() => { /* noop */ });
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
    // A newer socket, opened meanwhile, knocks for itself.
    if (!ws || this.ws !== ws) return;
    try { ws.close(); } catch { /* noop */ }
  }

  /** Asks the server who it lets in. Answered only to the owner's phones. */
  askPeople() {
    this.rawSend({ type: 'people' });
  }

  /** Makes an invitation for one person, and hands back the code. */
  askInvite(name: string) {
    this.rawSend({ type: 'invite', name });
  }

  /** Takes somebody off the list, with their rooms and their guests. */
  forgetPerson(name: string) {
    this.rawSend({ type: 'forget', name });
  }

  /** Takes back an invitation not yet used. */
  forgetInvitation(code: string) {
    this.rawSend({ type: 'forget', code });
  }

  /** A connection this phone has broken: its room on the server goes. */
  forgetRoom(room: string) {
    this.rawSend({ type: 'forget', room });
  }

  /** A waiting code taken back: the room goes only if nobody has come in. */
  forgetPending(room: string) {
    this.rawSend({ type: 'forget', room, pending: true });
  }

  /** The other side is told, now or at their next join, that the pair is broken. */
  tellBroken(room: string) {
    this.rawSend({ type: 'broken', room });
  }

  private handle(data: any) {
    let msg: any;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    // A message is an object. `null` is JSON too, and any server - one a
    // link led to, say - could send it: reading its type brought the
    // whole app down.
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      // The server picks a number and asks for it signed: it wants to
      // know which phone this is. Answering means knocking straight
      // away, without waiting out the breath above.
      case 'hello':
        this.nonce = typeof msg.nonce === 'string' ? msg.nonce : null;
        this.door = msg.door;
        this.join();
        break;

      // Who is let in, and an invitation just made: only a phone of the
      // owner's is ever answered these.
      case 'people':
        this.events.onPeople?.(
          (msg.people ?? []).map((p: any) => ({
            name: String(p.name || ''),
            since: String(p.since || ''),
            rooms: Number(p.rooms) || 0,
            brought: Number(p.brought) || 0,
            owner: p.owner === true,
            model: String(p.model || ''),
            you: p.you === true,
            theirs: Array.isArray(p.theirs)
              ? p.theirs.map((r: any) => ({ room: String(r.room || ''), guest: r.guest === true }))
              : [],
            // How much they use it: null from a server that does not count.
            days: typeof p.days === 'number' ? p.days : null,
            met: typeof p.met === 'number' ? p.met : null,
            lastMet: String(p.lastMet || ''),
            seen: String(p.seen || ''),
            version: String(p.version || ''),
            newPhone: isDay(p.newPhone) ? String(p.newPhone) : '',
          })),
          (Array.isArray(msg.invitations) ? msg.invitations : []).map((i: any) => ({
            name: String(i?.name || ''),
            code: String(i?.code || ''),
            expires: String(i?.expires || ''),
            // Only from a server that keeps the day: see InvitationOnServer.
            ...(typeof i?.noted === 'string' ? { noted: isDay(i.noted) ? i.noted : '' } : {}),
          })),
        );
        break;

      case 'invited':
        this.events.onInvited?.(String(msg.name || ''), String(msg.code || ''),
          Number(msg.days) || 0);
        break;

      case 'joined':
        this.peerThere = !!msg.peerPresent;
        this.linkUp = true;
        this.letSleep();
        if (this.opts.side) {
          keptMoments.set(this.keptKey(), {
            available: moment(msg.available), since: moment(msg.since), mode: this.modeJoined,
          });
        }
        // The held facts go first, so they land in the order they were
        // born, before anything the handlers below decide to say.
        if (this.peerThere) this.flushOutbox();
        this.events.onStatus?.(msg.peerActive ? 'together' : 'alone');
        if (msg.broken === true) this.events.onPairBroken?.();
        if (isDay(msg.peerNewPhone)) this.events.onPeerNewPhone?.(this.opts.room, String(msg.peerNewPhone));
        this.events.onJoined?.({
          polite: !!msg.polite,
          owner: !!msg.owner,
          // Missing from an older server, and then it is a yes: that is
          // what it always was.
          opens: msg.opens !== false,
          peerPresent: !!msg.peerPresent,
          peerActive: !!msg.peerActive,
          peerName: msg.peerName || '',
          turn: msg.turn ?? null,
          stun: msg.stun ?? null,
          reports: msg.reports === true,
          since: moment(msg.since),
          peerSince: moment(msg.peerSince),
          peerGone: gone(msg.peerGone),
          available: moment(msg.available),
          peerAvailable: moment(msg.peerAvailable),
          latest: msg.latest && /^\d+\.\d+\.\d+$/.test(String(msg.latest.version))
            && /^https:\/\//.test(String(msg.latest.page))
            ? {
              version: String(msg.latest.version),
              page: String(msg.latest.page),
              apk: /^https:\/\//.test(String(msg.latest.apk || '')) ? String(msg.latest.apk) : '',
              full: /^https:\/\//.test(String(msg.latest.full || '')) ? String(msg.latest.full) : '',
              fdroid: /^\d+\.\d+\.\d+$/.test(String(msg.latest.fdroid || '')) ? String(msg.latest.fdroid) : '',
            }
            : null,
          serverProtocol: typeof msg.protocol === 'number' ? msg.protocol : undefined,
          serverProtocolMin: typeof msg.protocolMin === 'number' ? msg.protocolMin : undefined,
        });
        break;

      case 'mode-since': {
        const k = keptMoments.get(this.keptKey());
        // The state the moment belongs to, as the server says it.
        const mode: Mode = msg.mode === 'active' || msg.mode === 'listening' ? msg.mode : this.mode;
        if (k) keptMoments.set(this.keptKey(), { ...k, mode, since: moment(msg.since) });
        this.events.onModeSince?.(moment(msg.since));
        break;
      }

      case 'report-result':
        this.events.onReportResult?.(!!msg.ok, msg.error, msg.url);
        break;

      case 'invite-note-result':
        this.events.onInviteNoteResult?.(!!msg.ok, msg.error, msg.url);
        break;

      case 'peer-joined':
        this.peerThere = true;
        this.flushOutbox();
        if (msg.mode === 'active') this.events.onStatus?.('together');
        this.events.onPeerJoined?.(
          msg.name || 'Someone', msg.mode === 'active' ? 'active' : 'listening',
          // An older server says no moment: the news is fresh, so now.
          moment(msg.since) || Date.now(),
          moment(msg.available),
        );
        break;

      case 'peer-left':
        this.peerThere = false;
        this.events.onStatus?.('alone');
        // "bye" = they left; "dropped" = their connection went, and
        // they will most likely be back. Older servers do not say
        // which: with no reason given we treat it as a drop, which is
        // the case where being wrong costs less.
        this.events.onPeerLeft?.(msg.reason === 'bye' ? 'bye' : 'dropped',
          moment(msg.at) || Date.now());
        break;

      case 'presence':
        this.peerThere = !!msg.peerPresent;
        if (this.peerThere) this.flushOutbox();
        this.events.onPresence?.({
          peerPresent: !!msg.peerPresent,
          peerActive: !!msg.peerActive,
          peerName: msg.peerName || '',
          peerSince: moment(msg.peerSince),
          peerGone: gone(msg.peerGone),
          peerAvailable: moment(msg.peerAvailable),
        });
        break;

      case 'peer-mode':
        this.events.onStatus?.(msg.mode === 'active' ? 'together' : 'alone');
        this.events.onPeerMode?.(msg.mode, msg.name || '', moment(msg.since) || Date.now());
        break;

      case 'peer-name':
        if (msg.name) this.events.onPeerName?.(String(msg.name));
        break;

      case 'notify':
        this.events.onNotify?.(msg.reason, msg.name || 'Someone', moment(msg.at) || Date.now());
        break;

      case 'signal': {
        if (!this.crypto) return;
        const clear = this.crypto.open<SignalMessage>(msg.payload);
        if (!clear) {
          // An envelope we cannot open: different keys on the two
          // phones, or somebody tampered with it along the way.
          this.events.onError?.('decrypt-failed');
          return;
        }
        this.events.onSignal?.(clear);
        break;
      }

      case 'pair':
        this.events.onPair?.(msg.payload as PairMessage);
        break;

      case 'knock-result':
        this.events.onKnockResult?.(!!msg.ok, msg.error);
        break;

      case 'awaiting':
        this.events.onAwaiting?.(String(msg.room || ''),
          typeof msg.until === 'string' ? msg.until : null);
        break;

      case 'pair-mail-result':
        this.events.onPairMailResult?.(!!msg.ok, msg.error);
        break;

      case 'mail':
        this.events.onMail?.((Array.isArray(msg.items) ? msg.items : [])
          .filter((i: any) => i && typeof i.room === 'string' && i.payload)
          .map((i: any) => ({ room: String(i.room), payload: i.payload as PairMessage })));
        break;

      case 'peer-new-phone':
        if (isDay(msg.day)) this.events.onPeerNewPhone?.(String(msg.room || this.opts.room), String(msg.day));
        break;

      case 'removed':
        this.events.onRemoved?.(msg.why === 'new-owner' || msg.why === 'handed-over' ? msg.why : undefined);
        break;

      case 'member-left':
        this.events.onMemberLeft?.(String(msg.name || ''));
        break;

      case 'pair-broken':
        this.events.onPairBroken?.(typeof msg.room === 'string' ? msg.room : undefined);
        break;

      case 'error':
        // The brake on knocking: standing still is the only way out of
        // it, and half a second is not standing still.
        if (msg.error === 'too-many-attempts') {
          this.pausedUntil = Date.now() + TOO_MANY_WAIT_MS;
          log('too many knocks: waiting a minute before trying again');
        }
        this.events.onError?.(msg.error || 'unknown',
          typeof msg.reason === 'string' ? msg.reason : undefined);
        break;
    }
  }

  /**
   * The pocket of facts waiting for somebody to hear them.
   *
   * A message sent while the server is out of reach, or while the
   * other side is between two connections, used to vanish in silence -
   * and among them were exactly the lines that explain a death, the
   * "I did not leave", the sound meant to call somebody back. Those are
   * FACTS: true whenever they arrive, worth carrying across the hole.
   *
   * Negotiation is the opposite and is deliberately NOT kept: an offer
   * or a candidate replayed into a fresh negotiation is how glare bugs
   * are born. That side regenerates itself - the rejoining restarts it
   * from scratch, and the safety nets re-ask - so replaying it could
   * only do harm.
   *
   * A handful at most, each with a shelf life: a pocket, not a mailbox.
   */
  private outbox: { kind: string; sealed: unknown; born: number; keep: number }[] = [];

  /** How long each fact stays worth delivering. Absent = not kept. */
  private static readonly KEEPABLE: Record<string, number> = {
    // The story of a death and the journal make sense even much later.
    journal: 10 * 60_000, death: 10 * 60_000, tornDown: 10 * 60_000,
    // A call-back sound or a settings change grow stale in a minute.
    alarm: 60_000, quality: 60_000, audio: 60_000,
  };

  /**
   * Whether the other side is there to hear a signal: the server
   * forwards to whoever is in the room and lets the rest fall, so a
   * signal with nobody across the table is as lost as one with no
   * socket.
   */
  private peerThere = false;

  private flushOutbox() {
    if (this.outbox.length === 0) return;
    const now = Date.now();
    const worth = this.outbox.filter((m) => now - m.born <= m.keep);
    this.outbox = [];
    for (const m of worth) {
      log('outbox: delivering a held', m.kind);
      this.rawSend({ type: 'signal', payload: m.sealed });
    }
  }

  /** A WebRTC or state message, encrypted. */
  sendSignal(msg: SignalMessage) {
    if (!this.crypto) return;
    const sealed = this.crypto.seal(msg);
    const open = !!this.ws && this.ws.readyState === WebSocket.OPEN;
    const keep = Signaling.KEEPABLE[msg.kind];
    /**
     * `peerThere` decides one thing only: whether a FACT goes into the
     * pocket instead of to a room that may be empty. It must never
     * silence the rest - what we know of the other side can be stale
     * or simply not yet said (the moment between the socket opening
     * and the server's `joined` is exactly such a window), and an
     * offer withheld on stale knowledge left two phones facing each
     * other in silence, each believing its link healthy because it was
     * too NEW to be called sick. Negotiation goes out whenever there
     * is a socket to carry it, as it always did: at worst the server
     * lets it fall, which is the price of before.
     */
    if (open && (this.peerThere || !keep)) {
      this.rawSend({ type: 'signal', payload: sealed });
      return;
    }
    if (!keep) {
      log('dropped (no way to send it):', msg.kind);
      return;
    }
    log('outbox: holding a', msg.kind);
    this.outbox.push({ kind: msg.kind, sealed, born: Date.now(), keep });
    // A pocket, not a mailbox: the oldest falls out first.
    if (this.outbox.length > 8) this.outbox.shift();
  }

  /** A pairing message, in the clear (public keys). */
  sendPair(msg: PairMessage) {
    this.rawSend({ type: 'pair', payload: msg });
  }

  /**
   * This room - the code's - waits for its other half until `untilMs`:
   * whoever opens the link may come in alone and leave a letter. Zero
   * takes the wait back, letter included. `seat`, for a link with its
   * secret: the check of the token that alone may sit there while we
   * are away (seatCheck in pairing.ts). Without it, the server keeps
   * the one it was given before.
   */
  awaitRoom(untilMs: number, seat?: string) {
    this.rawSend({ type: 'await-room', until: untilMs, ...(seat ? { seat } : {}) });
  }

  /** The letter for the maker of the code: our public key, for later. */
  sendPairMail(msg: PairMessage) {
    this.rawSend({ type: 'pair-mail', payload: msg });
  }

  /** Enters or leaves the channel. This is what alerts the other side. */
  setMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    // Since when, only the server's answer says ('mode-since'). Until
    // it comes, or if the server cannot be reached, the moment is
    // unknown and the next join starts it again.
    const k = keptMoments.get(this.keptKey());
    if (k) keptMoments.set(this.keptKey(), { ...k, mode, since: 0 });
    this.rawSend({ type: 'mode', mode });
  }

  /**
   * A new name, said without leaving the room: the server writes it on
   * the seat and tells the other side. It used to travel only in the
   * join, and changing it remade the whole connection - the sound of
   * entering the channel, a conversation cut for a moment. Kept for the
   * next join too; a server that does not know the word lets it be, and
   * the name arrives then.
   */
  setName(name: string) {
    const said = name || 'Someone';
    if (said === (this.opts.displayName || 'Someone')) return;
    this.opts = { ...this.opts, displayName: said };
    this.rawSend({ type: 'name', name: said });
  }

  getMode(): Mode {
    return this.mode;
  }

  /**
   * Asks the server how the other side is doing right now.
   *
   * This is for whoever is waiting: announcements tell you about
   * changes, but the server takes its time noticing that somebody who
   * was merely listening has dropped, and until then the "waiting" line
   * sits there saying something that is no longer true. Asking
   * refreshes it, and makes the server check that presence from its own
   * side as well.
   */
  askPresence() {
    this.rawSend({ type: 'presence' });
  }

  /** Asks the server to alert the other side. */
  knock() {
    this.rawSend({ type: 'knock' });
  }

  /** one part of a report for the server to carry: begin, file, end */
  sendReport(part: Record<string, unknown>) {
    this.rawSend({ type: 'report', ...part });
  }

  /** an invitation to be written on the work item of the person named */
  sendInviteNote(name: string, link: string, expires: string) {
    this.rawSend({ type: 'invite-note', name, link, expires });
  }

  /**
   * An invitation this phone knows is on its work item, told to a
   * server that keeps the day and does not know it: written with the
   * phone's own token, or before the server kept it.
   */
  sendInviteNoted(code: string) {
    this.rawSend({ type: 'invite-noted', code });
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Throws the current socket away and opens a new one, right now.
   *
   * `reconnectNow` is not enough when the socket is neither alive nor
   * dead: as far as the system is concerned it is still "opening", no
   * event arrives any more and the wait never ends. Here we close it by
   * hand - the close does not count as deliberate, so reconnecting
   * stays on - and start over.
   */
  rebuild() {
    if (this.closedByUser) return;
    log('connection rebuilt from scratch');
    if (this.linkUp) {
      this.linkUp = false;
      this.holdAwake();
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const old = this.ws;
    this.ws = null;
    if (old) {
      // Silenced before closing it: its `onclose` would arrive once the
      // new one is already up, and would declare that one dead.
      try {
        old.onopen = null;
        old.onmessage = null;
        old.onerror = null;
        old.onclose = null;
        old.close();
      } catch { /* noop */ }
    }
    this.backoff = RECONNECT_MIN_MS;
    this.open();
  }

  private rawSend(obj: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return;
    }
    // A message dropped because the server is out of reach used to be
    // invisible: all you saw was the effect, a negotiation that never
    // arrived.
    const kind = (obj as any)?.type ?? '?';
    log('dropped (server out of reach):', kind);
  }

  /** The processor up while the server is dialled again: see REDIAL_AWAKE_MS. */
  private holdAwake() {
    this.holdingAwake = true;
    Foreground.holdAwake(this.awakeTag, REDIAL_AWAKE_MS).catch(() => { /* noop */ });
    // and the quick beat for as long, to do what the timers will not
    // with the app behind (see nudge)
    Heartbeat.redial(this.awakeTag, REDIAL_AWAKE_MS).catch(() => { /* noop */ });
    Journal.mark(`server:redial-awake:${this.opts.room.slice(0, 8)}`).catch(() => { /* noop */ });
  }

  private letSleep() {
    if (!this.holdingAwake) return;
    this.holdingAwake = false;
    Foreground.letSleep(this.awakeTag).catch(() => { /* noop */ });
    Heartbeat.redial(this.awakeTag, 0).catch(() => { /* noop */ });
  }

  /** The attempt now opening has had its time: a fresh one. */
  private giveUpOpening() {
    const waited = this.openWait;
    log('still opening after', waited, 'ms: given up, trying again');
    if (!this.openStuckTold) {
      this.openStuckTold = true;
      Journal.mark(`server:open-stuck:${Math.round(waited / 1000)}s`).catch(() => { /* noop */ });
    }
    this.openWait = Math.min(this.openWait * 2, OPEN_WAIT_MAX_MS);
    this.rebuild();
  }

  /**
   * An attempt under way that still has its time: a beat must leave it
   * be. Throwing it away and opening another, as the beat used to, cut
   * short every handshake slower than the beat itself.
   */
  get attemptYoung(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.CONNECTING
      && Date.now() - this.openingSince < this.openWait;
  }

  /**
   * What the timers would have done by now, done at a beat.
   *
   * With the app behind, JavaScript's timers stand still (see
   * HeartbeatModule.redial): the try scheduled half a second after a
   * loss, and the limit on an attempt that hangs, wait for the screen.
   * A beat comes from the native side and is heard all the same, so at
   * each one this looks at the clock instead: the try that was due is
   * made, the attempt past its time is given up, the one still within
   * it is left to finish.
   */
  nudge() {
    if (this.closedByUser || this.connected) return;
    const now = Date.now();
    if (this.reconnectTimer) {
      if (now < this.nextTryAt) return;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.open();
      return;
    }
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.CONNECTING) {
      if (now - this.openingSince >= this.openWait) this.giveUpOpening();
      return;
    }
    // Neither a try scheduled nor one under way: one now.
    this.open();
  }

  private scheduleReconnect() {
    if (this.closedByUser || this.reconnectTimer) return;
    const held = this.pausedUntil - Date.now();
    // A pinch of chance on top of the backoff: two phones behind the
    // same address that lost the server together would otherwise knock
    // again in step, forever, and trip its brake together too.
    const jitter = Math.floor(Math.random() * (this.backoff / 2));
    const delay = held > 0 ? held : this.backoff + jitter;
    if (held <= 0) this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    log('trying again in', delay, 'ms');
    this.nextTryAt = Date.now() + delay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  /**
   * Closes the connection to the server.
   *
   * @param goodbye tell the other side we are REALLY leaving
   *
   * The goodbye is not a matter of manners: the server passes it on as
   * "they left on purpose", and their phone writes "they
   * disconnected". It must only be said when it is true.
   *
   * Almost every close is not: we close in order to reopen right away -
   * the headless presence handing over to the app, a change of
   * connection, the link being rebuilt. Saying goodbye in those cases
   * accused somebody who had done nothing of disconnecting on purpose,
   * and whoever read it stopped waiting for them.
   *
   * With no goodbye the server sees the socket drop and tells it for
   * what it is: a drop, after which coming back is the normal thing.
   */
  close(goodbye = false) {
    this.closedByUser = true;
    this.linkUp = false;
    // Leaving on purpose ends the stretch: coming back is a new one.
    if (goodbye) keptMoments.delete(this.keptKey());
    this.letSleep();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      if (goodbye) {
        try { this.rawSend({ type: 'bye' }); } catch { /* noop */ }
      }
      try { this.ws.close(); } catch { /* noop */ }
      this.ws = null;
    }
  }
}
