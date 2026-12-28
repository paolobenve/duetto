/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  StatusBar, Platform, PermissionsAndroid, Alert, View, AppState, DeviceEventEmitter,
  ActivityIndicator, StyleSheet, BackHandler, Dimensions, Linking,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PETITION_LINK, parseLink, type DuettoLink } from './links';
import { MediaStream } from 'react-native-webrtc';
import InCallManager from 'react-native-incall-manager';
import {
  Foreground, Pip, AppWindow, Visibility, Codecs, Audio, Alerts, Journal, Volume, Call, AudioDevices,
  Heartbeat, Network,
  Alarm, OtherSounds, Leveller,
} from 'duetto-platform';
import { attachWatchdog, Watchdog } from './watchdog';
import {
  DuoConfig, PairInfo, ServerRole, loadConfig, saveConfig,
  isServerConfigured, isPaired, displayServer, opensHere, VIDEO_PROFILES,
  addPair, switchToPair, forgetPair, markPairBroken, rememberPeerName, keyForPair,
  alertSoundFor, alignPairServer, renamePair, pairFileKey, pairName, peerShown, namePeer, nameMyself,
  oweToPeer, paidToPeer, sharedChoiceHeard,
  CUE_GAIN, ALERT_GAIN, OTHER_APPS_GAIN,
  storeSettingsInPair, DEFAULT_CONFIG, markNewPhoneSeen,
} from './config';
import { Signaling, PresenceStatus } from './signaling';
import type { Hand, PersonOnServer, InvitationOnServer } from './signaling';
import { useLanguage, t, dayText } from './i18n';
import { alarmLabel, sentGain, wireName, soundName, KNOCK_ECHO_MS } from './alarms';
import { BUILD, VERSION_FULL, VERSION_LABEL } from './version';
import { PROTOCOL_SAID, protocolFit } from './protocol';
import { updateFor, type LatestRelease } from './releases';
import UpdateModal from './UpdateModal';
import { inTurn } from './inTurn';
import { logger, setLogging } from './log';
import { ChannelSession } from './webrtc';
import type { VideoStats } from './webrtc';
import SettingsScreen from './SettingsScreen';
import SetupScreen from './SetupScreen';
import PairingScreen from './PairingScreen';
import WelcomeScreen from './WelcomeScreen';
import UnreadScreen from './UnreadScreen';
import HandoverScreen from './HandoverScreen';
import { leaveServer, knock, watchDoor, openDoorLine } from './door';
import { emptyThisPhone } from './device';
import {
  type HandoverQr, type Moving, isEmptyPhone, incomingReady, dropIncoming,
} from './handover';
import ChannelScreen, { LevelBubble } from './ChannelScreen';
import { loadPipPosition } from './VideoStage';
import { useAudioRoute, type AudioRoute } from './audioRoute';
import { anotherInside, nowInside } from './inCharge';
import { pairFromLetter } from './pairing';
import CallAlert, { CallBand, CALL_ALERT_MS } from './CallAlert';
import {
  refreshStandby, stopStandby, onStandbyCall, onStandbyAsk, onStandbyName, onStandbyChoice, helloStandby,
  sendStandby,
} from './standby';
import { takeCall } from './callsUnseen';
import { sendJournalOver, JOURNAL_PIECE } from './journalSwap';
import { callerInUse } from './notificationCall';
import { onNewDay } from './dayTurn';
import { alertSaid } from './alertWords';
import DiagnosticsAskCard from './DiagnosticsAskCard';
import {
  type AskState, ourAsk, setOurAsk, deliverAsk, answerHeard, noteAskedOfUs,
  laterAskedOfUs, clearAskedOfUs, dueAmong, said as saidOfThem,
  noteTheirJournal, theirJournalRecent,
} from './diagnosticsAsk';
import { reportDirectly, inviteOnWorkItem } from './gitlab';
import type { ReportOutcome } from './gitlab';
import {
  startListening, stopListening, presenceCode, presenceLine, deathStory, myDeathStory, interfaceInCharge,
  news, deathCause,
} from './presence';
import { avatarFor, peerAvatar } from './avatar';

// No screen in between: either you are setting things up, or pairing,
// or in the channel. Opening the app - from the icon or from a
// notification - means going in.
type Screen = 'loading' | 'welcome' | 'settings' | 'pairing' | 'setup' | 'channel' | 'handover' | 'unread';

/**
 * How long the other person's seat is kept when their network drops.
 *
 * Disappearing and coming back within a few seconds is what a change of
 * network normally looks like: taking their seat apart means putting it
 * back a moment later, and whoever is watching sees their own video
 * rise to full screen and come back down for nothing. If they left,
 * though, nobody waits: the server says which it was, telling a
 * goodbye from a drop.
 */
const RETURN_WAIT_MS = 6000;
/** a newer Duetto put off with "Later" is offered again after this: see UpdateModal */
const UPDATE_ASK_AGAIN_MS = 3 * 86400_000;
/** how often a configuration that could not be read is read again: see readAgain */
const REREAD_MS = 5_000;

/**
 * How often our own journal goes to the other phone.
 *
 * Five minutes, which is the pace at which the lines are written: one
 * at a time, a couple of hundred bytes. Hourly would have cost little
 * too, but a journal that arrives at once helps to understand what has
 * just happened over there - an app that vanished, say - while one that
 * arrives an hour late tells an old story. And it only goes out while
 * connected, that is, when the network is already in use.
 */
const JOURNAL_SWAP_MS = 5 * 60 * 1000;

const rtcLog = logger('[duetto-rtc]');
const uiLog = logger('[duetto-ui]');

/**
 * How many journal lines have already been sent, per connection.
 *
 * There cannot be a single count: with several connections, the lines
 * sent to one would count as sent to the other, which would never
 * receive them. Each has its own bookmark.
 */

/** The last death already told to the other phone: it is not repeated. */
const DEATH_TOLD_KEY = 'duetto.death.told';
/** The other's view rebuilt on frames coming back, at most this often. */
const FLOWING_REBUILD_GAP_MS = 10_000;
/** A return of the other side to the server, given this long before the link is rebuilt. */
const PEER_BACK_WAIT_MS = 4_000;
/**
 * While the link goes through the relay, the direct road is looked for
 * again after these waits, one after the other; then every ten minutes
 * for as long as the relay stays. See the effect that uses them.
 */
const RELAY_RETRY_MS = [10_000, 60_000, 3 * 60_000, 10 * 60_000];
/** A direct road that held this long: the next relay starts its tries from the first. */
const DIRECT_HELD_MS = 5 * 60_000;
/** the video button waits at most this long, on coming in: see videoSettling */
const VIDEO_SETTLE_MAX_MS = 15_000;
/** A session renewed in place at most this often: see renewSession. */
const RENEW_GAP_MS = 120_000;
/** A grainy picture's cure this soon after another one found it low again: see renewSession. */
const GRAINY_RELAPSE_MS = 180_000;
/** The call closed with a Bluetooth headset there, placed again only after this: see placeAgain. */
const HEADSET_HANGUP_WAIT_MS = 8_000;
/**
 * The last stretch of being unavailable by choice: `from` when it was
 * chosen, `to` when the app was opened again (0 while it lasts).
 *
 * A phone closes an app that has nothing to do, and a detached Duetto
 * has nothing to do: the Edge's Motorola closed it at the next o'clock,
 * three times in one afternoon, and on reopening the other side read
 * "disappeared at 16:00" about somebody who had left at 15:45 by their
 * own choice. A death inside this stretch is not told.
 */
const DETACHED_KEY = 'duetto.detached';
/** Opened again: the stretch of being unavailable ends now. */
function closeDetached() {
  AsyncStorage.getItem(DETACHED_KEY).then((raw) => {
    const d = raw ? JSON.parse(raw) : null;
    if (!d || d.to) return;
    return AsyncStorage.setItem(DETACHED_KEY, JSON.stringify({ ...d, to: Date.now() }));
  }).catch(() => {});
}

/**
 * Where the drawers below are kept, so that they survive the app.
 *
 * They used to live in memory alone, and an update - which kills the
 * process - lost them: coming back after installing, the microphone was
 * on again although it had been left muted. The phone closing the app
 * did the same. What decides whether to restore is the time that has
 * passed, not whether the process is the same one.
 */
const HOW_IT_WAS_KEY = 'duetto.how-it-was';

/**
 * The level, in loudness.
 *
 * The phone's own scale is not linear in the signal but in loudness:
 * every step is about the same number of decibels. Ours works the
 * same way, so that a press feels the same at the bottom and at the
 * top. A press is two decibels: three presses double the loudness.
 *
 * The keys move OUR gain only; the phone's knob is left where it is
 * and stays a factor. The level - the knob times the gain - runs from
 * five per cent of the phone's top (-26 dB) to four times it (+12 dB),
 * beyond which a voice starts to distort. Zero decibels is the phone's
 * own top: on the scale it is marked, so one sees where the phone
 * ends and Duetto goes on. Moving the knob from outside leaves the
 * gain alone and moves the level with it; past an end, the level is
 * held at the end.
 */
/** where the way back to the connection left by the last move is kept */
const PREVIOUS_PAIR_KEY = 'duetto.previous-pair';

const LEVEL_STEP_DB = 2;
const LEVEL_MIN_DB = -26;
/** how far Duetto's gain takes the voice below the phone's lowest step */
const ATTENUATION_SPAN_DB = 20;
const LEVEL_MAX_DB = 12;
const dbOf = (x: number) => 20 * Math.log10(x);
const ofDb = (d: number) => Math.pow(10, d / 20);

/**
 * Our gain kept under `key` - an output, or "BLUETOOTH:<device>" - and
 * for a device never set, the one Bluetooth had before devices were
 * told apart.
 */
const gainOf = (gains: Record<string, number> | undefined, key: string) =>
  gains?.[key] ?? gains?.[key.split(':')[0]] ?? 1;

/**
 * A step of the phone's call volume, in dB below its top: from
 * Android's own table when it gives one (Volume.steps), else as the
 * step's share, as it always was.
 */
function stepDb(step: number, max: number, steps: number[]): number {
  if (steps.length === max + 1) return steps[step];
  return step > 0 ? dbOf(step / max) : -96;
}

/** The lowest step the call volume has: Android's table says, else 1. */
function minStep(max: number, steps: number[]): number {
  if (steps.length === max + 1) {
    const i = steps.findIndex((d) => d > -90);
    if (i >= 1) return i;
  }
  return 1;
}

/** The step whose level is nearest to `db`, never below the first. */
function nearestStep(db: number, max: number, steps: number[]): number {
  let best = max;
  let gap = Infinity;
  for (let i = 1; i <= max; i++) {
    const d = Math.abs(stepDb(i, max, steps) - db);
    if (d < gap) { gap = d; best = i; }
  }
  return best;
}

/**
 * One rung of the ladder the keys climb, from where the level stands.
 *
 * The ladder in three stretches: the gain below 1 with the knob at its
 * lowest step; the knob, step by step, with the gain at 1; the gain
 * above 1 with the knob at its top. Up, in that order; down, the other
 * way. With no knob - or one that changes nothing - the gain alone,
 * between its two ends.
 */
function nextRung(
  at: { g: number; volume: number },
  up: boolean,
  ladder: { max: number; low: number; ignored: boolean },
): { g: number; volume: number } {
  /** the gain by a rung, kept between `lo` and `hi` decibels */
  const gainBy = (d: number, lo = LEVEL_MIN_DB, hi = LEVEL_MAX_DB) => {
    const now = Math.round(dbOf(at.g) / LEVEL_STEP_DB) * LEVEL_STEP_DB;
    const next = Math.max(lo, Math.min(hi, now + d * LEVEL_STEP_DB));
    return { g: next === 0 ? 1 : Math.round(ofDb(next) * 1000) / 1000, volume: at.volume };
  };
  if (ladder.max <= 0 || ladder.ignored) return gainBy(up ? 1 : -1);
  if (up) {
    if (at.g < 0.999) return gainBy(1, -ATTENUATION_SPAN_DB, 0);
    return at.volume < ladder.max ? { g: at.g, volume: at.volume + 1 } : gainBy(1);
  }
  if (at.g > 1.001) return gainBy(-1, 0, LEVEL_MAX_DB);
  return at.volume > ladder.low
    ? { g: at.g, volume: at.volume - 1 }
    : gainBy(-1, -ATTENUATION_SPAN_DB, 0);
}



/**
 * How often we ask again whether the other person is there, while
 * waiting for them.
 *
 * The server announces changes, but it takes its time noticing that
 * somebody who is merely listening has dropped - its heartbeat is four
 * minutes, and that is on purpose, so as not to keep the radio awake
 * all night. Until then the line would say "waiting" about somebody who
 * is no longer there.
 *
 * Often at first, when you have just come in and are watching the
 * screen; sparsely after a quarter of an hour, when the wait has become
 * a background and nobody is staring at that line any more. A question
 * every five minutes costs about as much as a heartbeat: it is waking
 * the radio that costs, not the twenty bytes.
 */
/**
 * How long before a notification line that was not written is retried.
 *
 * It happens when the system refuses to start the service: a few
 * seconds later, usually, the app is back in a state where it can.
 */
const NOTICE_RETRY_MS = 5_000;
/**
 * How long a new notification line waits before being written.
 *
 * Somebody leaving for good changes the line three times within a
 * second - out of the channel, gone from the server, the goodbye - and
 * Android drops updates of a notification that come that thick, without
 * a word: the last, true one was lost, and the shade said "waiting"
 * while the app said "disconnected". Waiting a moment writes only the
 * last.
 */
const NOTICE_SETTLE_MS = 600;

/**
 * How long we keep quiet before saying the server is gone.
 *
 * Five seconds: a change of cell sorts itself out in one or two and
 * does not deserve an alarm; a real fault lasts far longer and will be
 * seen anyway.
 */
const SERVER_GRACE_MS = 5_000;
/** how long "the server is restarting" is believed (see serverRestarting) */
const SERVER_RESTART_WORD_MS = 10 * 60_000;

/**
 * Coming back, what was chosen is what one finds - with one exception.
 *
 * The microphone comes back AS IT WAS LEFT, however long ago: it used
 * to have a five-minute window, and re-entering after an evening meant
 * re-making a choice already made. A microphone's state shows nothing
 * to anybody; there is no cost in remembering it for good.
 *
 * The camera, one minute: switching itself back on is another matter,
 * because it films a room and a face. Within the minute it is plainly
 * the same scene as before; beyond it you are starting again, and you
 * start with it off.
 */
const RESUME_VIDEO_MS = 60_000;

/**
 * How long a death is given to undo itself before any cure is given:
 * on the networks that kill a pair on a clock, it rises again by
 * itself within a couple of seconds almost every time, and a cure
 * given sooner turns an invisible stitch into a black screen.
 */
const FAILED_PATIENCE_MS = 8_000;
/**
 * How long a link may stay "connecting" before it is made again.
 *
 * Rebuilt several times over on both sides in a few seconds, the POCO
 * and the OPPO were left on two versions of the same link: a road
 * found through the relay, and nothing ever crossing it - "connecting"
 * for minutes, with no "failed" to set the cures going. Twenty seconds
 * is well past any honest handshake, relay and TLS included.
 */
const STUCK_CONNECTING_MS = 20_000;
/** one remaking per stuck episode: a second one within this is noted, not tried */
const STUCK_RETRY_GAP_MS = 120_000;

/** How often we look to see whether we are still without a server. */
const SERVER_CHECK_MS = 3_000;

/**
 * A short sound for a thing that just happened in the channel - the
 * camera or the microphone going on or off, the camera turning round,
 * somebody coming in or going out - heard on both phones: here at
 * the touch, over there when the change arrives. On the voice's own
 * stream, quiet, as the knock's echo is: a cue, not an alarm.
 */
/**
 * How loud, as the settings say: a share of the top of the stream they
 * come out of, whatever the voice's volume stands at (Alarm.apartFromKnob
 * takes the knob back out). Kept here, beside the one function that plays them, and set by
 * the effect that follows the configuration.
 */
let cueGain = CUE_GAIN.veryLow;
/** how long the other's leaving waits, in case a goodbye follows it */
const LEAVE_CUE_WAIT_MS = 1000;
/** how long a read-back of the knob after our own move is taken as its echo */
const OWN_KNOB_ECHO_MS = 600;
/** how long after our own call goes active its taking of the audio is read as ours */
const OWN_CALL_GRAB_MS = 3000;
/** how long one's own leaving cues last: the call's audio waits for them */
const LEAVE_CUE_MS = 1300;
const DETACH_CUE_MS = 1800;
/**
 * A shared choice of theirs that arrives with a moment older than ours:
 * ours stands. Without a moment - an older Duetto - theirs is taken, as
 * it always was.
 */
const theirsIsOlder = (ours: number | undefined, theirs: number) =>
  theirs > 0 && (ours ?? 0) > theirs;

/**
 * How long the alert of the other's coming in stays: it rings so that one
 * knows, then goes - the standing notification says the same, and left
 * there it was the same news twice.
 */
const ENTRY_ALERT_MS = 15_000;

const cue = (name: string) => {
  if (cueGain > 0) Alarm.play(name, true, 0, cueGain).catch(() => { /* noop */ });
};

/**
 * How long one may stay without a server before rebuilding everything.
 *
 * Measured from the last working connection: ten seconds without a
 * server are ten seconds, whether three attempts were made in between
 * or thirty.
 */
const NO_SERVER_WAIT_MS = 10 * 1000;

const PRESENCE_OFTEN_MS = 60 * 1000;
const PRESENCE_SPARSE_MS = 5 * 60 * 1000;
const PRESENCE_PATIENCE_MS = 15 * 60 * 1000;

/**
 * Asks for ALL the permissions at once, at the first start.
 *
 * Note: since Android 6, microphone, camera and notifications are
 * runtime permissions and the system does NOT allow granting them at
 * install time. Asking for them together is the nearest thing: after
 * the first time Android does not ask again.
 */
async function requestAllPermissions(): Promise<{ mic: boolean; camera: boolean }> {
  if (Platform.OS !== 'android') return { mic: true, camera: true };

  const wanted: any[] = [
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    PermissionsAndroid.PERMISSIONS.CAMERA,
  ];
  if (Number(Platform.Version) >= 33) {
    wanted.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  }
  /**
   * The bluetooth one, from Android 12, is what lets the app SEE a
   * headset - not use it: the phone plays through it either way. Denied
   * or never asked for, the earpiece one has connected does not appear
   * among the outputs at all, and there is nothing to choose. It was
   * declared in the manifest and never asked for, which is the same as
   * not having it; a reinstall brought that to light. Refusing it costs
   * only the bluetooth's name in the list, like refusing the microphone
   * costs the channel and not the listening.
   */
  if (Number(Platform.Version) >= 31) {
    wanted.push('android.permission.BLUETOOTH_CONNECT' as any);
  }
  try {
    const res = await PermissionsAndroid.requestMultiple(wanted);
    return {
      mic: res[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === 'granted',
      camera: res[PermissionsAndroid.PERMISSIONS.CAMERA] === 'granted',
    };
  } catch {
    return { mic: false, camera: false };
  }
}

export default function App() {
  /** this interface, for interfaceInCharge: Android may start two (see inCharge.ts) */
  const thisUi = useRef(null);
  const [screen, setScreen] = useState<Screen>('loading');
  /** the screen, for what runs outside the drawing: see enterChannel */
  const screenRef = useRef<Screen>('loading');
  useEffect(() => { screenRef.current = screen; }, [screen]);
  /** a pairing code typed at the welcome, handed to the pairing screen */
  const [pairingCode, setPairingCode] = useState('');
  /** the maker's key, when the code came as a link that carried one: see links.ts */
  const [pairingPub, setPairingPub] = useState('');
  /** and the link's secret, when it had one after the key: see pairing.ts */
  const [pairingSecret, setPairingSecret] = useState('');
  /** the pairing opened on typing a code, from the settings */
  /** the welcome opened to accept an invitation or a connection handed over */
  const [accepting, setAccepting] = useState(false);
  /**
   * The pairing is being made on another server than the pair in use:
   * what the door there said. The app's own server stays the pair's -
   * the channel would otherwise be torn down and rebuilt on a server
   * that has never heard of its room - and the pairing screen alone
   * works over there; the pair it makes remembers that server.
   */
  const [pairingServer, setPairingServer] = useState<{
    serverUrl: string; serverKey: string; serverRole?: ServerRole;
  } | null>(null);
  const [cfg, setCfg] = useState<DuoConfig | null>(null);

  /**
   * The language in use, chosen before anything is drawn.
   *
   * Set here, during the render, and not inside an effect: effects run
   * AFTER the children have been drawn, and the first screen would have
   * come out in the previous language. Changing connection changes
   * `cfg`, so everything is redrawn and the words follow by themselves.
   */
  useLanguage(cfg?.language);

  /**
   * Saves the configuration, and the connection's settings with it.
   *
   * Every choice one makes belongs to the person one is talking to:
   * writing it "in the app" alone would mean finding it on top of you
   * when moving to another connection. Here it is written in both
   * places at once, so it cannot be forgotten.
   */
  const saveCfg = useCallback((next: DuoConfig) => {
    const merged = storeSettingsInPair(next);
    saveConfig(merged).catch(() => { /* noop */ });
    return merged;
  }, []);

  const [inChannel, setInChannel] = useState(false);
  /**
   * Whether the phone is in another call.
   *
   * Android takes the audio away from us for a telephone call or a
   * WhatsApp one and says so - the library passed the word on, and
   * nobody was listening: the other person's voice went on playing
   * over the call, and the microphone went on sending it. Now the
   * session is hushed both ways for as long as the call lasts, and
   * lowered for the lighter case, a sound of the phone's own that asks
   * only for room.
   */
  const [onCall, setOnCall] = useState(false);
  /**
   * A word about Google, once you are in: from September 2026 the
   * certified Android phones refuse the apps of whoever has not handed
   * Google their identity, wherever the app comes from. Said once, with
   * the petition to sign; "later" is a week, "never" is never.
   */
  const GOOGLE_NOTICE_LATER_MS = 7 * 24 * 3600_000;
  useEffect(() => {
    if (!inChannel || screen !== 'channel' || !cfg) return;
    const at = cfg.googleNoticeAt;
    if (at === 'never' || (typeof at === 'number' && at > Date.now())) return;
    // In turn with the other questions of the entry (see inTurn): it
    // came up in the middle of the volume test's beeps. When its turn
    // comes, asked only if still owed and still in the channel.
    const timer = setTimeout(() => inTurn((done) => {
      const now = cfgRef.current?.googleNoticeAt;
      if (!inChannelRef.current || now === 'never' || (typeof now === 'number' && now > Date.now())) {
        done();
        return;
      }
      const remember = (next: number | 'never') => {
        setCfg((prev) => (prev ? saveCfg({ ...prev, googleNoticeAt: next }) : prev));
        done();
      };
      Journal.mark('google-notice:shown').catch(() => {});
      Alert.alert(
        t('google.title'),
        t('google.body'),
        [
          { text: t('google.never'), onPress: () => { Journal.mark('google-notice:never').catch(() => {}); remember('never'); } },
          { text: t('google.later'), onPress: () => { Journal.mark('google-notice:later').catch(() => {}); remember(Date.now() + GOOGLE_NOTICE_LATER_MS); } },
          {
            text: t('google.sign'),
            onPress: () => {
              Journal.mark('google-notice:sign').catch(() => {});
              remember('never');
              Linking.openURL(PETITION_LINK).catch(() => {});
            },
          },
        ],
        { cancelable: true, onDismiss: () => remember(Date.now() + GOOGLE_NOTICE_LATER_MS) },
      );
    }), 6000);
    return () => clearTimeout(timer);
  }, [inChannel, screen, cfg?.googleNoticeAt]);

  useEffect(() => {
    if (!inChannel) { setOnCall(false); return; }
    /**
     * Three losses, and they are not the same thing.
     *
     * A call - the telephone, WhatsApp - takes the audio for a while
     * and gives it back: "transient". That is the one to be silent for,
     * both ways. Somebody playing a voice message or a video takes it
     * for good - "loss", full stop - and Android never says "back":
     * the first build treated that as a call and stayed mute, saying
     * "in another call" to somebody who had only listened to a message.
     * Now a plain loss only lowers the other voice, and says nothing;
     * and in both cases the focus is asked for again every few seconds,
     * so that the way back does not depend on anybody's courtesy.
     *
     * A telephone that rings takes the audio too, exactly as one that has
     * been answered, and for a while the silence came with the ringtone:
     * one did not even hear the other say "go on, answer". While the
     * phone only rings, now, the channel stays as it is; the mode is
     * watched, and the silence comes when the call is taken.
     */
    let retry: ReturnType<typeof setInterval> | null = null;
    let ringing: ReturnType<typeof setInterval> | null = null;
    /** lost the audio and not given it back yet */
    let lost = false;
    /**
     * The channel's call is on hold (Calls.kt): a real call - a phone
     * call, a WhatsApp call, a Meet call - was answered. While it lasts
     * nothing is asked back, and two things say it is over: the audio
     * returning by itself (AUDIOFOCUS_GAIN), or the native side giving
     * the call back ('resumed'), which watches the telephone's mode and
     * another app's call gone for good. Asked for, the audio would have
     * been granted in the middle of a WhatsApp call, and taken from it;
     * and another app's voice stopping for a moment says nothing: see
     * 'other-call:over' below.
     */
    let held = false;
    /** another app's call is on: see the call subscription below */
    let otherCall = false;
    const stopRinging = () => {
      if (ringing) { clearInterval(ringing); ringing = null; }
    };
    const silence = (why: string) => {
      stopRinging();
      const sess = sessionRef.current;
      sess?.hush(true);
      sess?.duck(false);
      setOnCall(true);
      Journal.mark(`audio-focus:call${why}`).catch(() => {});
      if (!held) keepAsking();
    };
    const watchRinging = () => {
      if (ringing) return;
      Journal.mark('audio-focus:ringing').catch(() => {});
      ringing = setInterval(async () => {
        let mode = '';
        try { mode = String(await Audio.phoneMode()); } catch { return; }
        if (!lost || !ringing || mode === 'ringtone') return;
        if (mode === 'call') { silence(':answered'); return; }
        // Not ringing any more, and not a telephone call: either nobody
        // answered, or an app's call - WhatsApp - was taken, and both
        // look like our own "communication". Asking for the audio tells
        // them apart: given back, the call was not taken.
        stopRinging();
        try {
          const res = String(await (InCallManager as any).requestAudioFocus?.() ?? '');
          if (res.includes('GRANTED')) { back('rang'); return; }
        } catch { /* taken as a call: the asking below finds the way back */ }
        if (lost) silence(':answered');
      }, 500);
    };
    const back = (why: string) => {
      if (otherCall) return;
      if (held) {
        // Only the audio given back says the other call ended.
        if (why !== 'told') return;
        held = false;
        // Given back, our call takes the audio again: that is ours too.
        callActiveAt.current = Date.now();
        Call.resume().catch(() => { /* noop */ });
      }
      lost = false;
      stopRinging();
      if (retry) { clearInterval(retry); retry = null; }
      sessionRef.current?.hush(false);
      sessionRef.current?.duck(false);
      setOnCall(false);
      Journal.mark(`audio-focus:back:${why}`).catch(() => {});
    };
    const keepAsking = () => {
      if (retry) return;
      retry = setInterval(async () => {
        try {
          const res = String(await (InCallManager as any).requestAudioFocus?.() ?? '');
          if (res.includes('GRANTED')) back('asked');
        } catch { /* asked again in a moment */ }
      }, 4000);
    };
    // The retry above stands still while the app is not in front: the
    // heartbeat asks too, once a beat, as long as we are asking.
    const askBeat = Heartbeat.subscribe(() => {
      if (!retry) return;
      Promise.resolve((InCallManager as any).requestAudioFocus?.()).then((r: any) => {
        if (String(r ?? '').includes('GRANTED')) back('asked');
      }).catch(() => { /* asked again at the next beat */ });
    });
    // "Go to waiting", one of the two buttons of the standing
    // notification, comes as a word from the service. The other one,
    // "Enter", comes as a link, and links are read below, in an effect
    // that lives whether we are in the channel or not - this one does
    // not, and a link arriving while waiting used to fall on nobody.
    const actions = DeviceEventEmitter.addListener('duettoNotificationAction', (a: string) => {
      if (a !== 'wait') return;
      Journal.mark('command:notification:wait').catch(() => {});
      leaveChannelRef.current?.();
    });
    const callSub = Call.subscribe((st) => {
      if (st === 'held') {
        held = true;
        if (retry) { clearInterval(retry); retry = null; }
        lost = true;
        silence(':held');
      } else if (st.startsWith('other-call:')) {
        /**
         * Another app's call - WhatsApp, where it does not go through
         * telecom - seen by our microphone taken away or by its voice
         * playing beside ours (Calls.kt). Silent both ways while it
         * lasts, and the card says why.
         */
        if (st === 'other-call:over') {
          otherCall = false;
          // Held, ours does not come back from here: the native side
          // does it, once the other call has been gone a few seconds
          // (DuettoConnection.otherAppGone). Meet's voice stops for a
          // moment while it opens its call, and taking ours back then
          // put Meet on hold - which Meet takes as the end of its call:
          // in, and out after a second.
          back('other-call-over');
        } else {
          otherCall = true;
          sessionRef.current?.hush(true);
          setOnCall(true);
        }
      } else if (st === 'resumed' && held) {
        // Given back by the native side - the call focus returned, or
        // the telephone's mode ended: the silence goes with it.
        held = false;
        callActiveAt.current = Date.now();
        back('call-resumed');
      }
    });
    const sub = DeviceEventEmitter.addListener('onAudioFocusChange', (data: any) => {
      const what = String(data?.eventText || '');
      const call = what === 'AUDIOFOCUS_LOSS_TRANSIENT';
      const media = what === 'AUDIOFOCUS_LOSS';
      const duck = what === 'AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK';
      if (!call && !media && !duck) { back('told'); return; }
      // Our own call taking the audio: the telecom framework grabs it
      // for the channel's call the moment that goes active (Calls.kt),
      // and this read it as a telephone - "a call on the phone", both
      // sides silent, every time one came in. It is taken back instead,
      // so that a real call later still takes it from us and is heard.
      if (call && Date.now() - callActiveAt.current < OWN_CALL_GRAB_MS) {
        Journal.mark('audio-focus:own-call').catch(() => {});
        setTimeout(() => {
          Promise.resolve((InCallManager as any).requestAudioFocus?.()).catch(() => {});
        }, 500);
        return;
      }
      lost = true;
      if (call) {
        // Ringing or answered: the mode says which.
        Promise.resolve(Audio.phoneMode()).catch(() => '').then((mode: any) => {
          if (!lost) return;
          if (String(mode) === 'ringtone') watchRinging();
          else silence('');
        });
        return;
      }
      stopRinging();
      const sess = sessionRef.current;
      sess?.hush(false);
      sess?.duck(true);
      setOnCall(false);
      Journal.mark(`audio-focus:${media ? 'media' : 'duck'}`).catch(() => {});
      if (media) keepAsking();
    });
    return () => {
      sub.remove();
      callSub();
      actions.remove();
      askBeat();
      if (retry) clearInterval(retry);
      stopRinging();
      sessionRef.current?.hush(false);
      sessionRef.current?.duck(false);
    };
  }, [inChannel]);

  /**
   * Everything that arrives as a link.
   *
   * Three things speak this way: the standing notification's "Enter"
   * button, which says duetto://channel/enter; an invitation, which
   * says duetto://the.server/invite/ABCD-2345; and a pairing code,
   * which says .../pair/12345678. The last two carry the server they
   * belong to, so whoever is invited types nothing - not even the
   * address - and the app names no server of its own.
   *
   * They used to be read inside the audio effect, which only lives
   * while we are in the channel: an invitation had nowhere to land,
   * and neither had "Enter" pressed while waiting.
   */
  const [arrived, setArrived] = useState<DuettoLink | null>(null);
  const arrivedRef = useRef<DuettoLink | null>(null);
  /** the configuration could not be read: see openOn */
  const unreadRef = useRef(false);
  useEffect(() => {
    const onLink = (url: string | null) => {
      if (!url) return;
      /**
       * The stuck decoder's first cure, asked by hand - from a computer:
       * adb shell am start -a android.intent.action.VIEW -d duetto://channel/renew-video
       * A decoder does not get stuck when wanted, the cure can be tried
       * at will. With the diagnostics on and in the channel; nothing
       * else.
       */
      if (url.startsWith('duetto://channel/renew-video')) {
        if (cfgRef.current?.diagnostics && inChannelRef.current) {
          sessionRef.current?.renewIncomingVideo('asked').catch(() => { /* noop */ });
        }
        return;
      }
      if (url.startsWith('duetto://channel')) {
        Journal.mark('command:notification:enter').catch(() => {});
        // Asked for by name: the leaving of a moment ago does not hold it back.
        leftByHandAt.current = 0;
        if (!inChannelRef.current) enterChannelRef.current?.();
        return;
      }
      const link = parseLink(url);
      if (!link) return;
      Journal.mark(`link:${link.kind}`).catch(() => {});
      // The welcome knows what to do with both: it knocks at the
      // server the link names, with the invitation or with the code,
      // exactly as it does for a QR code held up by the other phone.
      arrivedRef.current = link;
      setArrived(link);
      // The configuration not read: the link waits, and the welcome
      // takes it once it is (see openOn).
      if (unreadRef.current) return;
      setScreen('welcome');
    };
    // Cold start: the link that opened the app. The boot below asks
    // this ref before choosing a screen, so the answer is not raced.
    Linking.getInitialURL().then(onLink).catch(() => {});
    const links = Linking.addEventListener('url', ({ url }) => onLink(url));
    return () => links.remove();
  }, []);
  /** the link has been knocked with: a later visit starts clean */
  const forgetArrived = useCallback(() => {
    arrivedRef.current = null;
    setArrived(null);
  }, []);

  /** where to go back to when the system-settings screen is closed */
  const [setupFrom, setSetupFrom] = useState<'start' | 'settings'>('start');

  const [status, setStatus] = useState<PresenceStatus>('connecting');
  const [peerPresent, setPeerPresent] = useState(false);
  /**
   * Reachable, or detached altogether.
   *
   * Leaving the channel one normally stays listening: that is the point
   * of the app, being there without keeping the screen on. But
   * sometimes one really wants not to be there - and then leaving is
   * not enough, the presence has to go: no connection, no standing
   * notification, no alerts, and to the other side you are unreachable,
   * which is the truth.
   *
   * It lasts until the app is opened again: opening it is already
   * saying "I am here".
   */
  const [available, setAvailable] = useState(true);
  /**
   * Handing over to a new phone, this one quiet.
   *
   * From the moment the person has seen the same figures on both
   * phones, nothing connects from here - not the interface, not the
   * connections waiting, not the presence in the background - so that
   * nothing new comes in after what there is has gone across. Once the
   * place has started moving, `handingOver` in the configuration keeps
   * it so, restarts included. See handover.ts.
   */
  const [giving, setGiving] = useState(false);
  const handoverQuiet = giving || !!cfg?.handingOver;
  /** the quiet reached, said by the connection effect: see quietForHandover */
  const quietReached = useRef<(() => void) | null>(null);
  /** what the hand-over's screen shows: this phone's place going, or another's coming */
  const [handover, setHandover] = useState<{ left?: Moving | null } | { qr: HandoverQr } | null>(null);
  /**
   * How a call on the connection in use sounds and buzzes.
   *
   * It lives in Android, in the notification channel, which has to be
   * built again at every change, and made ready before it is needed:
   * creating it at the first alert would mean creating it while it is
   * being used. It was told at start-up and when the sound was changed,
   * not on moving to another connection: the settings showed the new
   * one's sound, and the calls rang with the old one's until Duetto
   * started again. Now whatever changes it - the start, a choice, a
   * move - tells it.
   */
  const alertVibration = cfg?.alertVibration;
  const alertSoundNow = cfg ? alertSoundFor(cfg) : '';
  const alertKind = cfg?.alertSound;
  // The call-waiting beeps' option, to the native side where the ringing is heard.
  const quietBeeps = cfg ? cfg.quietWaitingBeeps !== false : null;
  useEffect(() => {
    if (quietBeeps === null) return;
    Call.setQuietWaitingBeeps(quietBeeps).catch(() => { /* noop */ });
  }, [quietBeeps]);
  // The other apps' sounds in the channel, to the native side where the notifications arrive.
  const otherApps = cfg ? OTHER_APPS_GAIN[cfg.otherAppsSound ?? 'off'] ?? 0 : null;
  useEffect(() => {
    if (otherApps === null) return;
    OtherSounds.setShare(otherApps).catch(() => { /* noop */ });
  }, [otherApps]);
  // And how loud: see AlertLevel.
  const alertGain = ALERT_GAIN[cfg?.alertLevel ?? 'full'] ?? 1;
  useEffect(() => {
    if (!alertVibration || !alertKind) return;
    Alerts.configure(alertVibration, alertKind, alertSoundNow, alertGain).catch(() => {});
  }, [alertVibration, alertKind, alertSoundNow, alertGain]);
  /**
   * The connections not in use, waiting: kept in line with the
   * configuration and with being available - see standby.ts. Asked at
   * every save; opening one already open costs nothing.
   */
  useEffect(() => {
    if (!cfg) return;
    // Handing over: nobody waits here, and with no goodbye - the new
    // phone takes the seats in a moment.
    if (handoverQuiet) {
      stopStandby();
      return;
    }
    refreshStandby(available ? cfg : null).catch(() => { /* noop */ });
  }, [cfg?.pairs, cfg?.pair?.id, available, handoverQuiet]);
  /**
   * The next close is a goodbye, not a handover.
   *
   * Raised by whoever leaves on purpose - "make yourself unavailable",
   * breaking a connection, moving to another one - and lowered by the
   * close itself.
   */
  const sayGoodbye = useRef(false);
  /**
   * And with that goodbye the presence ends: the service stops.
   *
   * It is NOT the same thing as saying goodbye. Moving to another
   * connection is a goodbye for whoever is left behind, but the phone
   * stays reachable - over there - so the service has to carry on: had
   * the two travelled together, every switch would have switched the
   * presence off and on again, and in that gap nobody could reach you.
   */
  const stopService = useRef(false);
  /**
   * The latest piece of news to show inside the app.
   *
   * Outside there is the silent notification, but whoever is looking at
   * this screen does not pull the shade down: the same sentence has to
   * be here too, where the eye already is.
   */
  const [notice, setNotice] = useState<string | null>(null);
  /** the notice that does not fade by itself: see readOwnDeath */
  const [stayingNotice, setStayingNotice] = useState<string | null>(null);
  /**
   * Leaving is under way: the journal is being flushed.
   *
   * It lasts a few tenths of a second, but without saying so the button
   * would look as though it had done nothing - and whoever sees no
   * reaction presses again.
   */
  const [leaving, setLeaving] = useState(false);
  /**
   * When the channel was last left by the button. Leaving puts the
   * window away, and coming back to the foreground means coming back
   * in - but not when the window bounces back within a moment of the
   * leaving, as one phone did: the leaving was annulled by itself.
   */
  const leftByHandAt = useRef(0);

  /**
   * How far we are lifting the other voice, 1 = as it arrived.
   *
  /**
   * The phone's call volume, read from Android.
   *
   * It is half of what one hears, and it is not ours: it has a knob per
   * output, other apps move it too, and until now the app did not look
   * at it - it showed its own number as if that were the whole truth.
   */
  const [systemVolume, setSystemVolume] = useState({ volume: 0, max: 0 });
  /**
   * The phone's volume as it was, output by output.
   *
   * A phone keeps one for each - earpiece, speaker, Bluetooth - and
   * answers only about the one in use; switching, the old figure stood
   * there for half a second and then jumped. What is remembered here
   * goes up at once, and the system's own answer corrects it.
   */
  const knownVolume = useRef<Record<string, { volume: number; max: number }>>({});
  /**
   * The call volume's steps for the output in use, in dB below its top
   * (Volume.steps). Empty where Android cannot say: then a step is taken
   * as its share, as it always was.
   */
  const [stepsDb, setStepsDb] = useState<number[]>([]);
  const stepsRef = useRef<number[]>([]);
  /** the step Duetto last set the phone's knob to, and when */
  const ownKnob = useRef<{ step: number; at: number } | null>(null);
  useEffect(() => { stepsRef.current = stepsDb; }, [stepsDb]);
  /**
   * Counts the sessions born in the channel: a session renewed in place
   * (see renewSession) is told again what the effects below had told the
   * old one - battery, network, output, gain, level, watching.
   */
  const [sessionGen, setSessionGen] = useState(0);
  /**
   * A call or a sound from the other side, in the middle of the screen
   * until `until` or a touch: see CallAlert. The half minute runs only
   * with the app in front: arriving behind, or going behind while it
   * shows, it waits (`until` null) and counts from the moment the app
   * comes back to the front. The little window of picture-in-picture
   * is not the front: there the yellow fills it instead, for the half
   * minute after the call arrived (`at`), and the card waits for the
   * full screen.
   */
  const [callAlert, setCallAlert] = useState<{
    text: string; until: number | null; at: number;
    /** from a connection not in use: which one, for the button */
    pairId?: string;
  } | null>(null);
  /** in the little window: see inPip, below */
  const inPipRef = useRef(false);
  const inFront = (st: string) => st === 'active' && !inPipRef.current;
  /**
   * The notification of a call that rang with the app in front: held
   * back, and posted - silent - only if the call goes unseen.
   *
   * With Duetto in front and the screen on, a call came three times:
   * in the middle of the screen, as a notification, and as a sound.
   * The notification only said it again; but on a phone lying lit on a
   * table with nobody there, it was the one trace left once the half
   * minute was over. So it waits: a touch on the card and it is never
   * posted; the card going by itself, or the app going behind while it
   * shows, and it is posted, saying nothing (see Notifier.show).
   */
  const heldNote = useRef<{ words: () => string; pairId: string } | null>(null);
  const postHeldNote = (why: string) => {
    const n = heldNote.current;
    heldNote.current = null;
    if (!n) return;
    Journal.mark(`call-alert:note-after:${why}`).catch(() => { /* noop */ });
    Foreground.notifySilent('', n.words(), n.pairId).catch(() => { /* noop */ });
    alertSaid(n.words);
  };
  const showCallAlert = useCallback((text: string, pairId?: string,
    held?: { words: () => string; pairId: string }) => {
    heldNote.current = held ?? null;
    setCallAlert({
      text, pairId, at: Date.now(),
      until: inFront(AppState.currentState) ? Date.now() + CALL_ALERT_MS : null,
    });
  }, []);
  const frontChanged = useCallback((st: string) => {
    if (!inFront(st)) postHeldNote('behind');
    setCallAlert((was) => (was ? {
      ...was, until: inFront(st) ? Date.now() + CALL_ALERT_MS : null,
    } : was));
  }, []);
  useEffect(() => {
    if (!callAlert) return;
    const sub = AppState.addEventListener('change', frontChanged);
    if (callAlert.until === null) return () => sub.remove();
    const timer = setTimeout(() => {
      postHeldNote('unseen');
      setCallAlert(null);
    }, Math.max(0, callAlert.until - Date.now()));
    return () => { clearTimeout(timer); sub.remove(); };
  }, [callAlert, frontChanged]);
  // Gone by a touch: seen, and its notification is never posted.
  useEffect(() => { if (!callAlert) heldNote.current = null; }, [callAlert]);
  /** the yellow in the little window, for the half minute after the call */
  const [callBand, setCallBand] = useState(false);
  useEffect(() => {
    const left = callAlert ? callAlert.at + CALL_ALERT_MS - Date.now() : 0;
    setCallBand(left > 0);
    if (left <= 0) return;
    const timer = setTimeout(() => setCallBand(false), left);
    return () => clearTimeout(timer);
  }, [callAlert]);
  // A call from a connection not in use, in the middle of the screen
  // too: see standby.ts.
  // With the app in front it rings here, and its notification is held
  // back (see heldNote).
  useEffect(() => onStandbyCall((pairId, text, words) => {
    const front = inFront(AppState.currentState);
    showCallAlert(text, pairId, front ? { words, pairId } : undefined);
    return front;
  }), [showCallAlert]);
  // The other side's name heard on a connection not in use: written in
  // its pair, as the one in use does (see standby.ts).
  useEffect(() => onStandbyName((pairId, name) => setCfg((prev) => {
    if (!prev) return prev;
    const next = rememberPeerName(prev, pairId, name);
    return next ? saveCfg(next) : prev;
  })), [saveCfg]);
  // And the choices that hold for both, heard there: written in its pair.
  useEffect(() => onStandbyChoice((pairId, msg) => setCfg((prev) => {
    if (!prev) return prev;
    const next = sharedChoiceHeard(prev, pairId, msg);
    return next ? saveCfg(next) : prev;
  })), [saveCfg]);
  // A call heard while Duetto was closed, by the presence with no
  // window: shown on opening, if it is still news. See callsUnseen.ts.
  useEffect(() => {
    const take = () => {
      takeCall().then((c) => {
        if (!c) return;
        Journal.mark('call-alert:unseen').catch(() => { /* noop */ });
        showCallAlert(c.text, c.pairId);
      }).catch(() => { /* noop */ });
    };
    take();
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') take(); });
    return () => sub.remove();
  }, [showCallAlert]);
  /**
   * The button of a call from a connection not in use: it goes to a
   * channel, and says which - by its name, when it has one. Who called
   * is already in the words above it.
   */
  /**
   * The way back's channel: its name, or null when it has none.
   * Undefined when there is nothing to go back to - no move yet, or
   * that connection gone, broken, or the one in use again.
   */
  const backName = (c: DuoConfig) => {
    const prev = previousPair && previousPair.id !== c.pair?.id
      ? c.pairs.find((p) => p.id === previousPair.id && !p.brokenByPeer) : undefined;
    if (!prev) return undefined;
    return prev.label?.trim() || null;
  };
  const switchName = (pairId: string) =>
    cfgRef.current?.pairs.find((p) => p.id === pairId)?.label?.trim() || null;
  /**
   * The next entry comes from a change of connection: the output is the
   * one that connection was left with, whatever the entry's own rule
   * says. Moving away and back used to open in the earpiece a pair left
   * on the Bluetooth headset.
   */
  const enteringBySwitch = useRef(false);
  /**
   * Where the next connection made goes: into the channel (true), not
   * into it (false), or by the entry's rule (null). See the call's
   * button, and the way back to the connection left.
   */
  const enterOnConnect = useRef<boolean | null>(null);
  /** onSwitchPair, for what is born before it */
  const onSwitchPairRef = useRef<((id: string) => void) | null>(null);
  /**
   * "Go to them", from a call of a connection not in use: out of the
   * channel we are in, onto theirs, and in.
   */
  const switchToCaller = useCallback((pairId: string) => {
    setCallAlert(null);
    Journal.mark(`standby:switch:${pairId.slice(0, 8)}`).catch(() => { /* noop */ });
    if (cfgRef.current?.pair?.id === pairId) {
      if (!inChannelRef.current) enterChannelRef.current?.();
      return;
    }
    enterOnConnect.current = true;
    onSwitchPairRef.current?.(pairId);
  }, []);
  /**
   * Opened by the touch of a call's notification from a connection not
   * in use: the app comes up on that connection - not into its channel,
   * which stays one's own choice. Asked at the start and at every
   * return to the front.
   */
  const cfgLoaded = !!cfg;
  /**
   * The word of the notification that opened the app, as `take` below
   * asked for it: coming back to the front reads it too, before going
   * into the channel in use (see the re-entry, further down).
   */
  const openedAsked = useRef<Promise<string | null> | null>(null);
  useEffect(() => {
    const take = () => {
      // Not before the configuration is read: taken, the word is gone,
      // and with no connections to look it up in it would be lost. Nor
      // while it could not be read (see loadConfig): none in it either.
      if (!cfgRef.current || cfgRef.current.unread) { openedAsked.current = null; return; }
      const asked = Foreground.takeOpenedPair();
      openedAsked.current = asked;
      asked.then((got) => {
        const c = cfgRef.current;
        // "Enter" on a connection's line of the standing notification:
        // onto it, and in.
        const enter = !!got && got.startsWith('enter:');
        const id = enter ? got!.slice('enter:'.length) : got;
        if (!id || !c || !c.pairs.some((p) => p.id === id)) return;
        if (enter) {
          Journal.mark(`command:notification:enter:${id.slice(0, 8)}`).catch(() => { /* noop */ });
          // Asked for by name: the leaving of a moment ago does not hold it back.
          leftByHandAt.current = 0;
          switchToCaller(id);
          return;
        }
        // Touched, the call's notification has been seen: its card goes
        // too, instead of staying with a button for the channel the
        // touch has just brought us to.
        setCallAlert((was) => (was?.pairId === id ? null : was));
        if (c.pair?.id === id) return;
        Journal.mark(`standby:opened-for:${id.slice(0, 8)}`).catch(() => { /* noop */ });
        onSwitchPairRef.current?.(id);
      }).catch(() => { /* noop */ });
    };
    take();
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') take(); });
    return () => sub.remove();
  }, [cfgLoaded, switchToCaller]);
  /** counts the changes of network: the network mark is read again at each */
  const [netTick, setNetTick] = useState(0);
  /** the last time the other's view was rebuilt on frames coming back */
  const flowingRebuiltAt = useRef(0);
  /** the wait after the other side came back to the server: see onPeerJoined */
  const peerBackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** the last renewal, for not renewing more than once in two minutes */
  const renewedAt = useRef(0);
  /** the last microphone renewed alone, the trial before the whole session */
  const micRenewedAt = useRef(0);
  /** the last incoming picture renewed alone, the stuck decoder's first cure */
  const videoRenewedAt = useRef(0);
  /** the grainy picture's cures, close together: see renewSession */
  const grainyCures = useRef<number[]>([]);
  /** the grainy picture's cure given up, until the road changes: see renewSession */
  const grainyBraked = useRef(false);
  /** the other's network as last told: a change of it lets the brake go */
  const peerNetSeen = useRef<string | null>(null);
  /** A new road, ours or theirs: the grainy picture's cure may try again. */
  const releaseGrainyBrake = (why: string) => {
    if (grainyBraked.current) Journal.mark(`session:renew:unbraked:${why}`).catch(() => { /* noop */ });
    grainyBraked.current = false;
    grainyCures.current = [];
  };
  // And a channel left starts the next with a clean slate.
  useEffect(() => {
    if (inChannel) return;
    grainyBraked.current = false;
    grainyCures.current = [];
    peerNetSeen.current = null;
  }, [inChannel]);
  // With the diagnostics on, WebRTC's own warnings go to Android's log
  // from the next start: see VoiceEffects.webrtcLogWanted.
  useEffect(() => {
    if (cfg) AudioDevices.setWebrtcLog(!!cfg.diagnostics).catch(() => {});
  }, [cfg?.diagnostics]);
  /** the battery, shown with the diagnostics beside the volumes */
  const [battery, setBattery] = useState<{ percent: number; charging: boolean } | null>(null);
  /** the network carrying us, shown and told with the battery */
  const [network, setNetwork] = useState<string | null>(null);
  useEffect(() => {
    if (!inChannel || !cfg?.diagnostics) {
      setBattery(null); setNetwork(null); sessionRef.current?.setNetwork(null);
      return;
    }
    let alive = true;
    const read = () => {
      Foreground.battery().then((b) => {
        if (alive && b && b.percent >= 0) {
          const mine = { percent: b.percent, charging: b.charging === true };
          setBattery(mine);
          // Told to the other side too: their diagnostics show it.
          sessionRef.current?.setBattery(mine);
        }
      }).catch(() => { /* not this time */ });
      // And the network carrying us, beside it: "wifi or mobile data?"
      // is the question that comes right after the battery.
      Network.kind().then((k) => {
        if (!alive) return;
        setNetwork(k);
        sessionRef.current?.setNetwork(k);
      }).catch(() => { /* not this time */ });
    };
    read();
    // A JavaScript timer sleeps with the screen: with the phone in a
    // pocket for hours the level stayed at its last reading, and the
    // other side was told a battery of the afternoon in the evening.
    // The heartbeat is native and rings with the screen off: the level
    // is read at every beat as well.
    const timer = setInterval(read, 30_000);
    const beat = Heartbeat.subscribe(read);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') read(); });
    return () => { alive = false; clearInterval(timer); beat(); sub.remove(); };
  }, [inChannel, cfg?.diagnostics, sessionGen, netTick]);

  /** the last moment something asked for the controls to be seen */
  const [controlsWakeAt, setControlsWakeAt] = useState(0);
  /** the last volume key pressed away from the channel's screen: see LevelBubble */
  const [levelPressAt, setLevelPressAt] = useState(0);
  /** a menu open over the channel: the scale goes over it, see LevelBubble */
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  /** the pause before taking the place back after a "replaced", doubling each time */
  const replacedWait = useRef(3000);
  /** whether the server carries reports to the beta testers' work items */
  const [reportsOpen, setReportsOpen] = useState(false);
  /** the latest Duetto out, as the server said it last: the settings say if this one is behind */
  const [latestOut, setLatestOut] = useState<LatestRelease | null>(null);
  /** who installed Duetto, and whether this is the light build: the road to a newer one */
  const [installedBy, setInstalledBy] = useState<{ installer: string; light: boolean } | null>(null);
  useEffect(() => {
    Promise.all([Journal.installer(), OtherSounds.declared()])
      .then(([installer, listener]) => {
        setInstalledBy({ installer: String(installer || ''), light: !listener });
        Journal.mark(`installed-by:${installer || '?'}:${listener ? 'full' : 'light'}`).catch(() => { /* noop */ });
      })
      .catch(() => { /* noop */ });
  }, []);
  const update = React.useMemo(
    () => (installedBy ? updateFor(latestOut, installedBy.installer, installedBy.light) : null),
    [latestOut, installedBy],
  );
  /** the report on its way through the server, waiting for the answer */
  const reportPending = useRef<((o: ReportOutcome) => void) | null>(null);
  /**
   * A report: with the person's own token straight to GitLab, in their
   * name; else through the server, which writes it in the project's
   * name with theirs in the first line. With the journal, through the
   * server wherever it carries reports, token or not: there the journal
   * - both sides' - goes in an internal note, which the person's own
   * token cannot write.
   */
  const sendReport = useCallback(async (text: string, withJournal: boolean): Promise<ReportOutcome> => {
    const phone = await Journal.phone().catch(() => '');
    const token = (cfgRef.current?.gitlabToken || '').trim();
    const name = (cfgRef.current?.betaName || '').trim();
    const serverRoad = !!signalingRef.current?.connected && reportsOpen;
    if (token && !(withJournal && serverRoad)) {
      return reportDirectly({ token, name, text, withJournal, version: VERSION_FULL, phone });
    }
    const sig = signalingRef.current;
    if (!sig?.connected || !reportsOpen) return { ok: false, error: 'no-road' };
    return new Promise<ReportOutcome>((resolve) => {
      const timer = setTimeout(() => {
        reportPending.current = null;
        resolve({ ok: false, error: 'timeout' });
      }, 90_000);
      reportPending.current = (o) => { clearTimeout(timer); reportPending.current = null; resolve(o); };
      (async () => {
        sig.sendReport({ part: 'begin', text, name, version: VERSION_FULL, phone });
        if (withJournal) {
          const files = await Journal.files(3).catch(() => [] as { name: string; text: string }[]);
          for (const f of files) {
            for (let i = 0; i < f.text.length; i += JOURNAL_PIECE) {
              sig.sendReport({ part: 'file', name: f.name, text: f.text.slice(i, i + JOURNAL_PIECE) });
            }
          }
        }
        sig.sendReport({ part: 'end' });
      })().catch(() => {
        reportPending.current?.({ ok: false, error: 'failed' });
      });
    });
  }, [reportsOpen]);
  /** the invitation on its way to a work item, waiting for the answer */
  const invitePending = useRef<((o: ReportOutcome) => void) | null>(null);
  /**
   * The invitation, written on the work item of the person it is for:
   * with our own token straight to GitLab, else through the server.
   */
  const sendInviteNote = useCallback(async (
    name: string, link: string, expires: string,
  ): Promise<ReportOutcome> => {
    const token = (cfgRef.current?.gitlabToken || '').trim();
    if (token) return inviteOnWorkItem({ token, name, link, expires });
    const sig = signalingRef.current;
    if (!sig?.connected || !reportsOpen) return { ok: false, error: 'no-road' };
    return new Promise<ReportOutcome>((resolve) => {
      const timer = setTimeout(() => {
        invitePending.current = null;
        resolve({ ok: false, error: 'timeout' });
      }, 60_000);
      invitePending.current = (o) => {
        clearTimeout(timer); invitePending.current = null; resolve(o);
      };
      sig.sendInviteNote(name, link, expires);
    });
  }, [reportsOpen]);
  /**
   * The output hushed by its button: the level stays where it was, and
   * comes back at the second touch. Kept from one entry to the next, as
   * the microphone is: see noteHowItIs.
   */
  const [outputMuted, setOutputMuted] = useState(false);
  const outputMutedRef = useRef(false);
  outputMutedRef.current = outputMuted;
  /**
   * They left on purpose; their line did not drop.
   *
   * The server tells the two apart - whoever says goodbye and whoever
   * disappears - and the difference matters to the one left behind: you
   * come out of a tunnel, you do not come out of a decision.
   * "Unreachable" about somebody who disconnected deliberately would
   * sound like a fault worth waiting out.
   */
  const [peerDetached, setPeerDetached] = useState(false);
  /**
   * Since when the other person is in the state the notification tells
   * - waiting, out of reach, disconnected - as the server saw it; 0
   * when nobody knows, and then no time is said.
   */
  const [peerSince, setPeerSince] = useState(0);
  /** since when WE are in our state - in the channel, waiting - on the server's clock */
  const [mySince, setMySince] = useState(0);
  /** since when each of the two is available at all, as the server says: see presenceLine */
  const [myAvailable, setMyAvailable] = useState(0);
  const [peerAvailable, setPeerAvailable] = useState(0);
  /**
   * They are waiting because their phone closed the app on them.
   *
   * Worth telling apart: "waiting" suggests a choice of theirs, and on
   * some phones - a recent Motorola, to name one - the app gets torn
   * down at night with nobody touching it. Whoever reads it deserves to
   * know that nothing was decided on the other side.
   */
  const [peerTornDown, setPeerTornDown] = useState(false);
  /** and what took their window away: a swipe out of the recents, or the phone */
  const [peerTornDownBy, setPeerTornDownBy] = useState<'phone' | 'recents'>('phone');
  const [peerName, setPeerName] = useState('');
  /**
   * Who this server lets in, when it lets us ask.
   *
   * Only a phone of the owner's is answered: `canInvite` comes from the
   * server itself, in the joining message, and the whole section in the
   * settings hangs on it. A guest's phone never even shows it.
   */
  const [canInvite, setCanInvite] = useState(false);
  /**
   * Whether this phone may open connections of its own here.
   *
   * On a server that keeps a list, a phone let in beside somebody else
   * may talk to them and to nobody new: pairing would make a room
   * nobody can open, and the app would try in silence until it gave up.
   * Better to say so and take the button away.
   */
  const [canAddPair, setCanAddPair] = useState(true);
  const [people, setPeople] = useState<PersonOnServer[]>([]);
  const [invitations, setInvitations] = useState<InvitationOnServer[]>([]);
  /** the server's answer to the last invitation asked for: see SettingsScreen */
  const [inviteAnswer, setInviteAnswer] = useState<{ ok: boolean; at: number } | null>(null);
  /** rooms already told to the server as gone: once is enough */
  const forgottenRooms = useRef<Set<string>>(new Set());
  const [connState, setConnState] = useState('new');
  /**
   * The processor kept awake in the channel only with somebody to hear:
   * the other in it too, or the link to them up (see ChannelForegroundService).
   * Alone in the channel the phone sleeps as it does waiting, and the
   * other's coming - a message from the server - wakes it.
   */
  const peerHere = inChannel && (status === 'together' || connState === 'connected'
    || connState === 'connecting' || connState === 'checking');
  useEffect(() => {
    if (!inChannel) return;
    Journal.mark(`cpu:awake:${peerHere ? 'peer-here' : 'alone'}`).catch(() => { /* noop */ });
    Foreground.setPeerHere(peerHere).catch(() => { /* noop */ });
  }, [inChannel, peerHere]);

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [audioOn, setAudioOn] = useState(true);
  const [videoOn, setVideoOn] = useState(false);
  /** a camera operation under way: the video button waits, faded (see onCamera in webrtc) */
  const [cameraBusy, setCameraBusy] = useState(false);
  /**
   * Just come in: not yet known whether the camera comes back on by
   * itself, or it is coming back on. The video button waits, faded: a
   * press then crossed the switching on - or switched off a camera
   * about to open. A net under it, should the entry stop half-way.
   */
  const [videoSettling, setVideoSettling] = useState(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleVideo = useCallback((on: boolean) => {
    if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = null; }
    setVideoSettling(on);
    if (on) {
      settleTimer.current = setTimeout(() => {
        settleTimer.current = null;
        Journal.mark('video:settling-timeout').catch(() => { /* noop */ });
        setVideoSettling(false);
      }, VIDEO_SETTLE_MAX_MS);
    }
  }, []);
  /**
   * The same two, readable from where the state is not: out of the
   * channel the buttons set what one WANTS on entering - the camera,
   * the microphone - and the drawer is written from these.
   */
  const audioOnRef = useRef(true);
  const videoOnRef = useRef(false);
  useEffect(() => { audioOnRef.current = audioOn; }, [audioOn]);
  useEffect(() => { videoOnRef.current = videoOn; }, [videoOn]);
  const [localAspect, setLocalAspect] = useState<number | undefined>(undefined);
  /**
   * Which camera the "Turn" button shows.
   *
   * The truth lives in the session, but the session is born after us:
   * the starting value is the one of the connection in use, and it
   * changes with the connection.
   */
  const [frontCamera, setFrontCamera] = useState(true);
  const [peerState, setPeerState] = useState<{
    audio: boolean; video: boolean; aspect?: number;
    /** which camera films there: 'front' or 'back' */
    camera?: string;
    /** in another call on their phone: silent both ways until it ends */
    busy?: boolean;
    /** their battery, when they say */
    battery?: { percent: number; charging: boolean } | null;
    /** the network carrying them, when they say */
    net?: string | null;
    /** the two halves of `volume`, when they say them */
    volSys?: number | null;
    gain?: number;
    /** the level with their listening on, told even while it is off */
    held?: number;
    /** where the sound comes out over there: they say so */
    output?: string;
    /** which Duetto they have; missing if older than this field */
    version?: string;
    /** which APK of that version; missing if older than this field */
    build?: number;
    /** how they talk, and the oldest way they understand: see protocol.ts */
    protocol?: number;
    protocolMin?: number;
    /** whether their diagnostics are on, as their hello says; missing from an older app */
    diagnostics?: boolean;
    /** the two halves their phone can time: with ours they make both journeys */
    sendDelay?: number;
    recvDelay?: number;
    /** how loudly they are hearing us: 1 = as we send it */
    volume?: number;
    /** they let us talk through their listening turned off; missing from an older app */
    talkThrough?: boolean;
    /** they hear our voice levelled; missing from an older app */
    levelled?: boolean;
  }>({ audio: true, video: false });
  /** their voice heard here through our listening turned off: see talkThrough in webrtc.ts */
  const [heardThrough, setHeardThrough] = useState(false);
  /** and they hear our answer meanwhile, if our microphone is on: see answerHeard in webrtc.ts */
  const [heardThroughAnswer, setHeardThroughAnswer] = useState(false);
  /**
   * Whether they have told us how they are yet.
   *
   * Before their first state arrives we know nothing about them, and a
   * missing version does not mean "they have an old build": it only
   * means they have not spoken yet.
   */
  const [peerSeen, setPeerSeen] = useState(false);
  /** whether the server and this Duetto understand each other: see protocol.ts */
  const [serverFit, setServerFit] = useState<'ok' | 'theirs-old' | 'mine-old'>('ok');
  /** a state of theirs has been heard since we met: the next ones are changes */
  const peerStateHeard = useRef(false);
  /** their finger's stamps, as last rung for: see Hand */
  const peerHandSeen = useRef<Hand>({});
  /** VP9 in hardware: ours and theirs. The option shows only with both. */
  const [localVp9, setLocalVp9] = useState(false);
  const [peerVp9, setPeerVp9] = useState(false);
  /** the real resolution and bandwidth, shown under the controls */
  const [videoStats, setVideoStats] = useState<VideoStats>({});
  const [knockPending, setKnockPending] = useState(false);
  /** their video track really arriving, not merely announced */
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  /**
   * The screen stays awake only while there is video to look at.
   *
   * Said again at every return to the foreground: InCallManager sets
   * "keep the screen on" back on its own each time the app resumes
   * (its onHostResume restarts its events), so saying it once after
   * start was not enough - one opening of the app and the screen was
   * held again for hours.
   */
  const keepScreenRef = useRef(false);
  useEffect(() => {
    keepScreenRef.current = inChannel && (videoOn || remoteHasVideo);
    if (!inChannel) return;
    try { InCallManager.setKeepScreenOn(keepScreenRef.current); } catch { /* noop */ }
  }, [inChannel, videoOn, remoteHasVideo]);
  /**
   * Bumped every time their video starts again. It serves as a React
   * key: it forces the viewer to be recreated instead of reattached to
   * an old surface, which would stay black.
   */
  const [remoteVideoKey, setRemoteVideoKey] = useState(0);
  /**
   * Our own camera's track: the view of our picture is built anew when
   * it changes. The camera opened again after another app took it is a
   * new track in the same stream, and the view, which takes the track
   * once, went on showing the dead one.
   */
  const [localVideoKey, setLocalVideoKey] = useState('');
  /**
   * The other's picture arriving and decoded, and not drawn.
   *
   * On 9 October the edge saw the POCO's picture frozen for minutes with
   * 30 frames a second decoded underneath: the view had stopped drawing,
   * and only leaving and coming back built it anew. The view itself now
   * says so (scripts/patch-webrtc-view.js), and it is built anew here -
   * the other's at once, once in ten seconds at most; one's own only
   * written down, since the little square can be touched to swap.
   */
  const remoteStreamRef = useRef<MediaStream | null>(null);
  remoteStreamRef.current = remoteStream;
  const renderRebuiltAt = useRef(0);
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('duetto-render-stalled', (e: { streamURL?: string; arrived?: number }) => {
      const theirs = !!e?.streamURL && e.streamURL === remoteStreamRef.current?.toURL();
      // One's own little square with the app behind has nowhere to be
      // drawn, and that is no fault: on 18 October it was written every
      // four seconds for a minute and a half.
      if (!theirs && AppState.currentState !== 'active') return;
      Journal.mark(`video:render-stalled:${theirs ? 'peer' : 'own'}:${e?.arrived ?? '?'}`).catch(() => { /* noop */ });
      if (!theirs) return;
      const now = Date.now();
      if (now - renderRebuiltAt.current < 10_000) return;
      renderRebuiltAt.current = now;
      setRemoteVideoKey((k) => k + 1);
    });
    return () => sub.remove();
  }, []);

  const signalingRef = useRef<Signaling | null>(null);
  const sessionRef = useRef<ChannelSession | null>(null);
  const politeRef = useRef(false);
  const peerActiveRef = useRef(false);
  const cameraGranted = useRef(false);
  const inChannelRef = useRef(false);
  const appStateRef = useRef(AppState.currentState);
  /** The battery warning is given once per opening, not at every glance. */
  const batteryWarned = useRef(false);
  /** enterChannel is needed inside an effect that is born before it */
  const enterChannelRef = useRef<(() => void) | null>(null);
  /** renewSession, for the session's own events, born before it */
  const renewSessionRef = useRef<((why: string) => void) | null>(null);
  /** leaving, for whoever is born before the function that does it */
  const leaveChannelRef = useRef<(() => void) | null>(null);
  /** and forgetting a pair, for the same reason */
  const onForgetPairRef = useRef<((id: string) => void) | null>(null);
  /** attachPeer too: the watchdog's beat is born before it */
  const attachPeerRef = useRef<((force?: boolean, why?: string) => void) | null>(null);
  /**
   * When the last repair of the link was set off, whoever set it off.
   *
   * The heartbeat's medicine and the ladder's must not demolish on each
   * other's toes: a repair younger than a beat is left to work.
   */
  const recoveryBegunAt = useRef(0);

  /**
   * Patience for the deaths: a `failed` is given time to undo itself.
   *
   * On the networks that kill a pair on a clock - one carrier was
   * watched doing it every forty seconds for a whole afternoon, on
   * every transport - the pair rises again BY ITSELF within a couple
   * of seconds, almost every time. Cures given at the instant of
   * death turned every invisible stitch into a demolition with a
   * black screen: the cure hurt more than the cut. A single timer
   * waits the death out; only one that stays dead is medicated.
   *
   * The gears that used to engage here - all traffic through the
   * relay, then through its TCP door alone - are gone. They existed
   * because the deck held relay legs a carrier's NAT could reap on a
   * clock; since the relay is reached over TLS alone - the one dress
   * such a NAT respects - there is no better road left to shift to.
   * And the gear remembered across re-entries had proved poisonous:
   * whole evenings forced through the server on a stale lesson.
   */
  const failedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** a link stuck "connecting": see STUCK_CONNECTING_MS */
  const connectingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stuckRetriedAt = useRef(0);
  /** sick rounds of the answerer's net, in a row: two are a sickness */
  const netSickTicks = useRef(0);
  /** the heartbeat saw the link sick at the previous beat too */
  const beatSickTwice = useRef(false);

  /**
   * The emergency lane: mobile data while the wifi plays deaf.
   *
   * Leaving the house, the wifi stops carrying long before the phone
   * lets go of it, and mid-conversation a minute of silence is not a
   * price anyone agreed to. When the link fails while words or
   * pictures are flowing, the server is probed once: if it answers,
   * the wifi carries and the trouble is on the other side; if it too
   * is silent, the deafness is ours - mobile data is switched on and
   * every socket bound to it, wifi or no wifi. The lane costs radio,
   * so it closes when the wifi has been back in health for a while
   * (in no hurry: coming home may wait a few seconds), or when the
   * conversation ends. While merely waiting, none of this runs - the
   * slow escalation is enough, and the radio stays cheap.
   */
  const laneOpen = useRef(false);
  const laneProbe = useRef<ReturnType<typeof setTimeout> | null>(null);
  const laneRelease = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** when the server last answered a presence question: the probe reads it */
  const lastPresenceAt = useRef(0);
  /**
   * When a lane was refused because the server was silent on the
   * mobile road too. Until he is heard from again there is no point
   * asking the radio every few seconds whether he is still silent.
   */
  const laneRefusedAt = useRef(0);

  const closeLane = useCallback((why: string) => {
    if (laneProbe.current) { clearTimeout(laneProbe.current); laneProbe.current = null; }
    if (laneRelease.current) { clearTimeout(laneRelease.current); laneRelease.current = null; }
    if (!laneOpen.current) return;
    laneOpen.current = false;
    Journal.mark(`mobile-lane:closed:${why}`).catch(() => { /* noop */ });
    Network.releaseMobile().catch(() => { /* noop */ });
  }, []);

  const maybeOpenLane = useCallback(() => {
    if (laneOpen.current || laneProbe.current) return;
    if (!inChannelRef.current || !peerActiveRef.current) return;
    // After a lane that bought nothing, none until the server has been
    // heard from again: see laneRefusedAt.
    if (laneRefusedAt.current && lastPresenceAt.current <= laneRefusedAt.current) return;
    // Only while something is actually flowing: with both microphones
    // shut and the cameras off, the slow road costs nobody anything.
    const s = sessionRef.current;
    const live = (s?.isAudioEnabled() ?? false) || (s?.isVideoEnabled() ?? false)
      || peerStateRef.current.audio || peerStateRef.current.video;
    if (!live) return;
    const asked = Date.now();
    signalingRef.current?.askPresence();
    // The timer stays marked busy through the whole judgement, probe
    // included: a second failure knocking meanwhile must not start a
    // second one.
    laneProbe.current = setTimeout(() => {
      const done = () => { laneProbe.current = null; };
      if (connStateRef.current === 'connected') { done(); return; }
      // The server answered over the wifi: it carries, the trouble is
      // on the other side of the road. No lane.
      if (lastPresenceAt.current > asked) { done(); return; }
      // Packets from the other side still landing here are the same
      // proof: a wifi that delivers is not deaf, whatever the server's
      // silence means.
      if (sessionRef.current?.mediaArrivedWithin(4000)) { done(); return; }
      /**
       * The server is silent on our road - but silence does not say
       * whose the deafness is: from here, a wifi gone deaf and a
       * server down for everybody sound exactly the same. It happened:
       * the server rebooted mid-call, the lane concluded "the deaf one
       * is me", bound every socket to the carrier's network and broke
       * a direct link that would have healed by itself. So one
       * question goes out through the mobile radio alone, with nothing
       * bound to it: is the server alive over there?
       */
      const url = String(cfgRef.current?.serverUrl ?? '');
      const host = url.replace(/^wss?:\/\//, '').split('/')[0].split(':')[0];
      if (!host) { done(); return; }
      Network.probeViaMobile(host, 443, 4000).then((alive: boolean) => {
        done();
        if (!alive) {
          // Silent on both roads: the trouble is his, and a lane would
          // buy nothing at the price of breaking what can heal alone.
          laneRefusedAt.current = Date.now();
          Journal.mark('mobile-lane:refused:server-down-everywhere')
            .catch(() => { /* noop */ });
          return;
        }
        if (connStateRef.current === 'connected') return;
        if (!inChannelRef.current || !peerActiveRef.current) return;
        laneOpen.current = true;
        Journal.mark('wifi-deaf:mobile-lane').catch(() => { /* noop */ });
        // Both words go out: Android is told to check the wifi (it may
        // demote it by itself), and the lane opens without waiting for
        // its verdict.
        Network.reportNotCarrying().catch(() => { /* noop */ });
        Network.requestMobile().catch(() => { /* noop */ });
      }).catch(() => { done(); });
    }, 3000);
  }, []);
  /** the relay announced by the server, valid while the connection lasts */
  const serverTurnRef = useRef<any[]>([]);
  /** the wait before the light repair of a fallen link */
  const softTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** the wait before rebuilding it entirely, if the light one is not enough */
  const hardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** the link's current state, readable inside the timers */
  const connStateRef = useRef('new');
  /**
   * The connection to the server has dropped since we were connected.
   *
   * It matters because an offer sent while the server is out of reach
   * is dropped in silence: on coming back it has to be made again, even
   * if from our side the connection looked freshly built and therefore
   * healthy.
   */
  const signalingWasDown = useRef(false);
  /** their video was already there: so the view is not recreated for nothing */
  const hadRemoteVideo = useRef(false);
  /** how many times a better road has been looked for, since the last change of network */
  const relayTries = useRef(0);
  /** when the last look happened - or, before the first, when the relay began */
  const relayTriedAt = useRef(0);
  /** since when the road has been direct, 0 while it is not */
  const directSince = useRef(0);

  const clearRecovery = useCallback(() => {
    if (softTimer.current) { clearTimeout(softTimer.current); softTimer.current = null; }
    if (hardTimer.current) { clearTimeout(hardTimer.current); hardTimer.current = null; }
  }, []);

  /**
   * The audio output is remembered by the pair, not by the app.
   *
   * The hook no longer saves it by itself: it receives it from here and
   * hands the choices back to us, and they end up in the pair in use.
   */
  const rememberOutput = useCallback((route: string) => {
    // Written down: on 8 October the entry took back the earpiece, and
    // nothing said when the earpiece had been remembered.
    if (cfgRef.current?.audioOutput !== route) {
      // Picked by hand, or the phone's own output after a headset
      // gone: see useAudioRoute.
      Journal.mark(`output:remembered:${route}`).catch(() => { /* noop */ });
    }
    setCfg((prev) => (prev && prev.audioOutput !== route
      ? saveCfg({ ...prev, audioOutput: route })
      : prev));
    /*
     * The first turn to the speaker: a word on the option. The channel
     * opens in the earpiece from now on, as a call does, and whoever
     * would rather have it open as it was left the last time - the
     * kitchen, the whole evening - is told once where that is said.
     */
    if (route === 'SPEAKER_PHONE' && cfgRef.current && !cfgRef.current.speakerNoticeShown) {
      setCfg((prev) => (prev ? saveCfg({ ...prev, speakerNoticeShown: true }) : prev));
      Alert.alert(t('channel.speakerNoticeTitle'), t('channel.speakerNoticeBody'), [
        { text: t('channel.speakerNoticeFine'), style: 'cancel' },
        // The choice itself, from the notice: no trip to the settings.
        {
          text: t('channel.speakerNoticeAsLeft'),
          onPress: () => {
            setCfg((prev) => (prev ? saveCfg({ ...prev, outputOnEntry: 'asLeft' }) : prev));
            Journal.mark('output-on-entry:as-left:from-notice').catch(() => {});
          },
        },
        {
          text: t('channel.speakerNoticeGo'),
          onPress: () => {
            setCfg((prev) => (prev ? saveCfg({ ...prev, settingsTab: 'use' }) : prev));
            setScreen('settings');
          },
        },
      ]);
    }
  }, [saveCfg]);

  // Where the sound comes out on entering: the earpiece unless asked
  // to pick up where it was left. The pair's memory is kept either
  // way; the option only decides what the entry starts from.
  const preferredOutput = (cfg?.outputOnEntry ?? 'earpiece') === 'asLeft'
    ? cfg?.audioOutput : 'EARPIECE';
  // At every entry: the output it starts from, and by which rule.
  useEffect(() => {
    if (!inChannel) return;
    Journal.mark(`output:entry:${cfgRef.current?.outputOnEntry ?? 'earpiece'}:${preferredOutput ?? '?'}`)
      .catch(() => { /* noop */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inChannel]);
  /**
   * The Bluetooth audio device connected now, if any, and whether it
   * takes the channel on connecting: each device its own choice, asked
   * the first time it is met (see below). The old single choice holds
   * only where no device can be named.
   */
  const [btHere, setBtHere] = useState<{ id: string; name: string } | null>(null);
  /** the audio's and the call's answers to the last Bluetooth device going: see below */
  const btGoneRef = useRef<(() => void) | null>(null);
  /** the output's brake let go, on moving to another connection: see useAudioRoute */
  const audioCalmRef = useRef<(() => void) | null>(null);
  const headsetGoneRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    AudioDevices.list().then((l) => setBtHere(l[0] ?? null)).catch(() => {});
    return AudioDevices.subscribe((d) => {
      if (d.event === 'battery') {
        if (d.level != null && d.id === btHereIdRef.current) setBtBattery(d.level);
        return;
      }
      Journal.mark(`bt-device:${d.event}:${d.name}`).catch(() => {});
      if (d.event === 'added') { setBtHere({ id: d.id, name: d.name }); return; }
      // A headset shows itself twice - calls and music - and one of the
      // two going is not the headset going: the system is asked what is
      // still there. Clearing it at the first removal made the choice
      // made for it vanish, and the old single choice took its place.
      AudioDevices.list().then((l) => {
        setBtHere((was) => {
          if (!was) return l[0] ?? null;
          return l.find((x) => x.id === was.id) ?? l[0] ?? null;
        });
        // None left: the sound goes back to the phone's own output, and
        // the call closed while the headset went away comes back now.
        if (l.length === 0) {
          btGoneRef.current?.();
          headsetGoneRef.current?.();
        }
      }).catch(() => setBtHere((was) => (was && was.id === d.id ? null : was)));
    });
  }, []);
  /**
   * The headset's battery, shown on the output button and in the card
   * while the sound goes through it. Asked when it arrives and every
   * minute after - the headset's own news comes in between, when the
   * phone passes it on.
   */
  const [btBattery, setBtBattery] = useState<number | null>(null);
  const btHereIdRef = useRef<string | null>(null);
  btHereIdRef.current = btHere?.id ?? null;
  useEffect(() => {
    setBtBattery(null);
    if (!btHere || !inChannel) return;
    const read = () => {
      AudioDevices.battery(btHere.id)
        .then((l) => { if (l != null) setBtBattery(l); })
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, 60_000);
    return () => clearInterval(timer);
  }, [btHere, inChannel]);
  // Not chosen yet, the old single choice: a device met and never asked
  // about - the car's, a helmet's - was refused every time, in silence.
  const btAuto = btHere
    ? (cfg?.btDevices?.[btHere.id]?.auto ?? (cfg?.autoBluetooth ?? true))
    : (cfg?.autoBluetooth ?? true);
  const audio = useAudioRoute(inChannel, preferredOutput, rememberOutput, {
    ear: cfg?.earOnProximity ?? true,
    earWithVideo: cfg?.earEvenWithVideo ?? false,
    videoOn: videoOn || remoteHasVideo,
    bluetooth: btAuto,
    wired: cfg?.autoWired ?? true,
    // Said in the line of a refusal: which device the app saw then, and
    // the choice it had for it - a headset set to "always" was refused
    // for days, and the journal could not say why.
    btSeen: btHere
      ? `${btHere.name || btHere.id}=${cfg?.btDevices?.[btHere.id]?.auto === undefined ? 'unknown' : (cfg.btDevices[btHere.id].auto ? 'always' : 'asked')}`
      : `none:global=${(cfg?.autoBluetooth ?? true) ? 'always' : 'asked'}`,
    btHere: !!btHere,
  });
  btGoneRef.current = audio.btGone;
  audioCalmRef.current = audio.calm;

  /**
   * Where the gain is kept: under the output, and on Bluetooth under the
   * device as well - the helmet and the earphones are not heard at the
   * same level. A device met for the first time starts from what
   * Bluetooth had before: see gainOf.
   */
  const gainKey = audio.route === 'BLUETOOTH' && btHere ? `BLUETOOTH:${btHere.id}` : audio.route;
  const gainKeyRef = useRef(gainKey);
  gainKeyRef.current = gainKey;

  /**
   * How far the other voice is lifted ABOVE the phone's own top.
   *
   * One per output: the right level against the ear is not the right
   * level on speaker. It is 1 until more than the top is asked for.
   */
  const gain = gainOf(cfg?.gains, gainKey);

  /**
   * Copies for the handlers, which are born once and would never see a
   * value that changed afterwards.
   */
  const audioRouteRef = useRef(audio.route);
  useEffect(() => { audioRouteRef.current = audio.route; }, [audio.route]);
  const systemVolumeRef = useRef(systemVolume);
  useEffect(() => { systemVolumeRef.current = systemVolume; }, [systemVolume]);

  /**
   * The level: what is really heard, and the only number shown.
   *
   * It is the product of the two halves - the phone's knob and our gain
   * - because that is the volume you are listening at. The old number
   * was our half alone, and it lied every time somebody moved the
   * other: a journal was seen with a phone's call volume at one of
   * eight and our 100% on top, and neither number, on its own,
   * explained the "I cannot hear you".
   */
  /**
   * The phone's own volume, as a share of its top - never more than
   * the top itself. A phone was seen answering "volume 12" and
   * "highest 11" for the same output, and taken at its word the strip
   * put the phone's share a little above the rung that means the
   * phone's top.
   */
  /**
   * The phone's knob does nothing to the voice on some phones (the
   * volume test said so): there Duetto's gain is the only knob, below
   * the top too, as it always was before.
   */
  const knobIgnored = cfg?.knobWorks === 'no';
  const sysFraction = systemVolume.max > 0 && !knobIgnored
    ? ofDb(stepDb(Math.min(systemVolume.volume, systemVolume.max), systemVolume.max, stepsDb))
    : 1;
  /**
   * The phone's knob times our gain, and the gain never below 1.
   *
   * The gain is a choice made in Duetto and stays where it is whatever
   * the phone's knob does: lowered from outside by a step, the voice is
   * a step lower, not stripped of its lift. It used to go below 1 too -
   * lowered in Duetto to a quarter, the gain went to a quarter under a
   * knob left at its top, and outside the keys started from 100% over a
   * voice already low. In Duetto, going up moves the knob first and the
   * gain after; going down takes the gain off first and the knob after.
   */
  const boost = gain;
  /**
   * The ladder's bottom: twenty decibels below the phone's lowest step,
   * or the old -26 dB where that is lower. A Motorola Edge's lowest step
   * is already -21 dB, and the old bottom left Duetto five decibels of
   * its own below it.
   */
  const knobFloorDb = !knobIgnored && systemVolume.max > 0
    ? stepDb(minStep(systemVolume.max, stepsDb), systemVolume.max, stepsDb)
    : null;
  const levelMinDb = knobFloorDb != null
    ? Math.min(LEVEL_MIN_DB, knobFloorDb - ATTENUATION_SPAN_DB)
    : LEVEL_MIN_DB;
  const levelMinRef = useRef(levelMinDb);
  levelMinRef.current = levelMinDb;
  /** the top the level can reach: four times the phone's top */
  const levelCeiling = ofDb(LEVEL_MAX_DB);
  const level = sysFraction > 0
    ? Math.round(Math.min(levelCeiling, Math.max(ofDb(levelMinDb), sysFraction * boost)) * 100000) / 100000
    : 0;
  /** the gain actually put on the voice */
  const appliedGain = boost;
  // Remembered like the microphone, at every touch: see noteHowItIs.
  useEffect(() => { if (inChannel) noteHowItIsRef.current?.(); }, [outputMuted]);
  const toggleOutputMute = useCallback(() => {
    setOutputMuted((m) => {
      Journal.mark(m ? 'output:on' : 'output:hushed').catch(() => { /* noop */ });
      // Heard on both phones, as the microphone's: the cue goes out on
      // a player of its own, so a hushed output does not hush it.
      cue(m ? 'cue_output_on' : 'cue_output_off');
      return !m;
    });
  }, []);

  /**
   * In a ref because `enterChannel` calls it, and that is born earlier
   * and must not be rebuilt every time something about the audio
   * changes.
   */
  const reapplyRouteRef = useRef<(() => void) | null>(null);
  const audioCallUpRef = useRef<(() => void) | null>(null);
  useEffect(() => { audioCallUpRef.current = audio.callUp; }, [audio.callUp]);
  useEffect(() => { reapplyRouteRef.current = audio.reapply; }, [audio.reapply]);
  /**
   * A Bluetooth device met: written down at once, and what to do with it
   * asked until it is answered.
   *
   * It was asked once per start of the app, and only by a window that
   * Android shows with the app in front: the car's Blue&Me and a
   * helmet's Y10 connected with Duetto behind, the question went
   * nowhere, was taken as asked, and the devices were refused in
   * silence and never listed in the settings. Now each device is listed
   * when met, "not chosen yet"; the question comes whenever it is
   * connected with the app in front and no answer given - once per
   * connection - and with the app behind a quiet notification says that
   * it waits.
   */
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => setAppActive(st === 'active'));
    return () => sub.remove();
  }, []);
  /** asked, or told by notification, for the device connected now */
  const btAsked = useRef<{ id: string; asked: boolean; noted: boolean } | null>(null);
  useEffect(() => {
    if (!btHere || !cfg) return;
    if (!cfg.btDevices?.[btHere.id]) {
      const name = btHere.name || t('settings.btUnnamed');
      setCfg((prev) => (prev && !prev.btDevices?.[btHere.id] ? saveCfg({
        ...prev,
        btDevices: { ...(prev.btDevices ?? {}), [btHere.id]: { name } },
      }) : prev));
    }
  }, [btHere, cfg, saveCfg]);
  useEffect(() => {
    if (!btHere) { btAsked.current = null; return; }
    if (btAsked.current?.id !== btHere.id) btAsked.current = { id: btHere.id, asked: false, noted: false };
    if (!inChannel || !cfg || cfg.btDevices?.[btHere.id]?.auto !== undefined) return;
    const dev = btHere;
    const name = dev.name || t('settings.btUnnamed');
    const mark = btAsked.current;
    if (!appActive) {
      if (!mark.noted) {
        mark.noted = true;
        Foreground.note('', t('settings.btAskNote', { name })).catch(() => {});
      }
      return;
    }
    if (mark.asked) return;
    mark.asked = true;
    const answer = (auto: boolean) => {
      Journal.mark(`bt-device:chosen:${auto ? 'auto' : 'asked'}:${name}`).catch(() => {});
      setCfg((prev) => (prev ? saveCfg({
        ...prev,
        btDevices: { ...(prev.btDevices ?? {}), [dev.id]: { name, auto } },
      }) : prev));
      // Whatever the hook believes the output is: after refusing the
      // headset a moment ago, it could think it was there already.
      if (auto) resumeRouteRef.current?.('BLUETOOTH');
    };
    const always = { text: t('settings.btAskAlways'), onPress: () => answer(true) };
    const only = { text: t('settings.btAskOnly'), onPress: () => answer(false) };
    Alert.alert(
      t('settings.btAskTitle', { name }),
      t('settings.btAskBody'),
      cfg.autoBluetooth ?? true ? [only, always] : [always, only],
      // Put away unanswered: asked again the next time the app is in front.
      { cancelable: true, onDismiss: () => { if (btAsked.current === mark) mark.asked = false; } },
    );
  }, [inChannel, btHere, cfg, saveCfg, audio, appActive]);
  // Behind again with no answer given: the question comes back in front.
  useEffect(() => {
    if (!appActive && btAsked.current && btHere
        && cfg?.btDevices?.[btHere.id]?.auto === undefined) {
      btAsked.current.asked = false;
    }
    // Only the going behind matters: the device and its choice are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appActive]);

  const resumeRouteRef = useRef<((r: AudioRoute, present?: boolean) => void) | null>(null);
  const btHereRef = useRef(btHere);
  btHereRef.current = btHere;
  useEffect(() => { resumeRouteRef.current = audio.resume; }, [audio.resume]);

  /**
   * The other side should know where we are listening from.
   *
   * It is the thing people ask each other out loud all the time - "are
   * you on speaker?" - and the phone knows it already. It is sent at
   * every change, and costs nothing: one more field in a state message
   * that goes out anyway.
   */
  useEffect(() => {
    sessionRef.current?.setOutput(audio.route);
  }, [audio.route, inChannel, sessionGen]);

  /**
   * What the other person is called: whatever they called themselves,
   * or nothing.
   *
   * The connection's name has nothing to do with it - that is the name
   * of the thread, not of the person - and indeed it does not appear
   * here: if they never gave themselves a name they stay "the other",
   * and which connection you are in is said by the label, on its own
   * account.
   */
  // As chosen on this phone: no name, theirs if allowed, or one of
  // our own (see peerShown).
  const shownName = peerShown(cfg?.pair, peerName);

  /**
   * The other side's last state, so we can notice what CHANGES.
   *
   * The state message arrives even when nothing has changed: without a
   * comparison, the journal would fill up with lines saying the same
   * thing.
   */
  const peerStateRef = useRef<{
    audio?: boolean; video?: boolean; camera?: string; output?: string; busy?: boolean;
    volume?: number; levelled?: boolean;
  }>({});

  /**
   * Which version they have, written to the journal once per session.
   *
   * It matters when something does not add up on the far phone: half
   * the time the explanation is that a two-week-old version is running
   * over there, and without this line one has to ask out loud and trust
   * the answer. It goes into our own journal, which a cable can reach.
   */
  const peerVersionSeen = useRef('');
  useEffect(() => {
    const v = peerState.version;
    if (!v) return;
    // The build goes with it: the version alone no longer says which
    // APK is over there, now that all three of its numbers are raised
    // by hand.
    // And the protocol, where it is not the one everybody speaks.
    const fit = protocolFit(peerState.protocol, peerState.protocolMin);
    const said = (peerState.build ? `${v}+${peerState.build}` : v)
      + (fit === 'ok' ? '' : ` protocol:${peerState.protocol ?? 1}/${peerState.protocolMin ?? 1}:${fit}`);
    if (said === peerVersionSeen.current) return;
    peerVersionSeen.current = said;
    Journal.mark(`peer-version:${said}`).catch(() => { /* noop */ });
  }, [peerState.version, peerState.build, peerState.protocol, peerState.protocolMin]);

  const versionWarning = React.useMemo(() => {
    /**
     * Before any difference of version, one that stops the two from
     * understanding each other: the server's first, which is everybody's,
     * then the other phone's. See protocol.ts.
     */
    if (serverFit === 'theirs-old') return t('news.serverTooOld');
    if (serverFit === 'mine-old') return t('news.selfTooOldForServer');
    const fit = protocolFit(peerState.protocol, peerState.protocolMin);
    if (fit === 'theirs-old') return t('news.peerTooOld');
    if (fit === 'mine-old') return t('news.selfTooOld');
    const theirs = peerState.version;
    /**
     * Said from the hello, while merely waiting too: the version
     * arrives as soon as the two find each other, and before going in
     * is when it is worth knowing. A missing version - an older Duetto,
     * which does not say it - is told only of somebody seen in the
     * channel: before, their state is empty for everybody. Asking to
     * have been seen in any case hid the line whenever the other was
     * not in there (20 October, the Edge waiting).
     */
    if (!theirs && !peerSeen) return null;
    /**
     * The build goes with the version, on both sides.
     *
     * Two phones can differ by a whole version or by one compilation,
     * and in a beta the second happens far more often: saying "0.9.0
     * here, 0.9.0 over there" while one of the two is twenty builds
     * behind would explain nothing. Where the other side does not say
     * its build - an older Duetto - only the version is named, which is
     * everything that is known.
     */
    // The label, not the bare number: a build on the way to a version
    // says so, "0.9.12-pre", here as in the badge.
    const mine = `${VERSION_LABEL} (${t('news.build', { n: String(BUILD) })})`;
    const theirBuild = peerState.build;
    if (!theirs) return t('news.versionsDifferOlder', { here: mine });
    const said = theirBuild
      ? `${theirs} (${t('news.build', { n: String(theirBuild) })})`
      : theirs;
    if (theirs !== VERSION_LABEL) return t('news.versionsDiffer', { here: mine, there: said });
    /**
     * The same version, a different APK.
     *
     * The version used to end with the build counter, so any two phones
     * built at different moments called themselves differently and this
     * line appeared by itself. Now the three numbers are raised by hand
     * and two 0.9.0 can be weeks apart - which is exactly the case one
     * needs telling about, because it is what happens after installing
     * on one phone only.
     *
     * An older Duetto does not send the build: there we say nothing,
     * rather than blame a difference we cannot see.
     */
    if (!theirBuild || theirBuild === BUILD) return null;
    return t('news.buildsDiffer', { here: String(BUILD), there: String(theirBuild) });
    // The language is among the dependencies because the sentence is
    // built here: without it, changing language would leave this line in
    // the one it was born in.
  }, [peerSeen, peerState.version, peerState.build, peerState.protocol, peerState.protocolMin,
    serverFit, cfg?.language]);

  /** A Bluetooth device's call volume, written down when it changes: see the reading below. */
  const keepBtKnob = useCallback((id: string, v: { volume: number; max: number }) => {
    setCfg((prev) => {
      if (!prev) return prev;
      const dev = prev.btDevices?.[id];
      if (dev?.knob?.volume === v.volume && dev.knob.max === v.max) return prev;
      return saveCfg({
        ...prev,
        btDevices: { ...(prev.btDevices ?? {}), [id]: { ...(dev ?? { name: id }), knob: v } },
      });
    });
  }, [saveCfg]);

  /**
   * The call volume is read again whenever it may have changed.
   *
   * On entering the channel and at a change of output, because each
   * output has its own knob; and at every announcement from the system,
   * which arrives when another app moves it too. Without this, the
   * level shown would sit on a value that is no longer true.
   */
  useEffect(() => {
    let alive = true;
    const where = audio.route;
    // What we knew of this output, at once: the system answers about
    // the output the sound is on, and it has not moved yet.
    const known = knownVolume.current[where];
    if (known) setSystemVolume(known);
    /**
     * On Bluetooth, the device's own volume put back. Android keeps one
     * call volume for all of Bluetooth: the helmet took the earphones'
     * level, and the other way. Each device's is written down while it
     * is in use and put back once the sound has moved onto it - and
     * until then nothing is written under it, as the answer may still be
     * the device before's.
     */
    const btId = inChannel && where === 'BLUETOOTH' ? btHereIdRef.current : null;
    const btKnob = btId ? cfgRef.current?.btDevices?.[btId]?.knob : undefined;
    let toRestore = btKnob && btKnob.max > 0 && btKnob.volume > 0 ? btKnob : null;
    /**
     * `settled` says the sound has had time to move, and only then is
     * the answer about this output: before that it is about the one
     * before, and writing it down under this one is how the jump came
     * back, in both directions - the memory being filled with the
     * wrong figure at every switch.
     */
    const reread = (settled: boolean, moved = false) => {
      Volume.read().then((v) => {
        if (!alive || !v || !(v.max > 0)) return;
        if (moved && toRestore) {
          const want = toRestore;
          toRestore = null;
          if (want.max === v.max && want.volume !== v.volume) {
            Journal.mark(`level:knob ${want.volume}/${want.max}:bt-device`).catch(() => { /* noop */ });
            knownVolume.current[where] = want;
            ownKnob.current = { step: want.volume, at: Date.now() };
            setSystemVolume(want);
            Volume.set(want.volume).catch(() => { /* the read-back puts the truth back */ });
            return;
          }
        }
        // The echo of our own move: a key held down moves the knob a step
        // at a time, and each move's announcement, read back late, brought
        // an older step back - up one, down one, up two. What differs from
        // the step just set, within half a second of setting it, is ours.
        const own = ownKnob.current;
        if (own && Date.now() - own.at < OWN_KNOB_ECHO_MS && v.volume !== own.step) return;
        if (settled) knownVolume.current[where] = { volume: v.volume, max: v.max };
        if (settled && btId && !toRestore) keepBtKnob(btId, { volume: v.volume, max: v.max });
        // Nothing remembered: even an answer about the output before is
        // better than the zero the strip starts from.
        if (settled || !known) setSystemVolume({ volume: v.volume, max: v.max });
      }).catch(() => { /* noop */ });
    };
    reread(false);
    // And again a moment later, and once more after that.
    //
    // The phone keeps a volume for every output - on one of these
    // phones the earpiece sits at 12, the speaker at 10, the Bluetooth
    // at 7 - and the one the system answers with is the one in use at
    // that instant. Entering the conversation moves the sound to
    // another output, and the answer given a moment before was about
    // the one before: the strip then drew the phone's share in the
    // wrong place, and Duetto's share along with it.
    const again = [setTimeout(() => reread(true, true), 700), setTimeout(() => reread(true, true), 2500)];
    /**
     * A volume moved from outside leaves our gain alone.
     *
     * The gain used to be cleared here, on the thought that an outside
     * choice should not be multiplied by the leftover of an earlier
     * one. In practice the clearing did more harm than the falsity it
     * prevented: telling our own presses from somebody else's needed
     * an echo detector, a quick run of presses slipped past it, and
     * the gain vanished in the middle of one's own ladder - the
     * journal caught it doing exactly that. The gain is a choice made
     * in Duetto and only Duetto changes it; the level on screen is the
     * product of both knobs, so nothing shown is ever false. The mute
     * (gain zero) stays a Duetto matter for the same reason it always
     * did: nobody else lifts it.
     */
    const stop = Volume.listenToSystem(() => {
      // Somebody moved the phone's own knob: that is about the output
      // in use, and it is worth remembering.
      reread(true);
    });
    return () => {
      alive = false;
      stop();
      for (const t of again) clearTimeout(t);
    };
  }, [inChannel, audio.route, btHere?.id, saveCfg, keepBtKnob]);

  /**
   * The gain is applied again at every change and at every re-entry
   * into the channel: the session can have been born after the value
   * was already there.
   */
  useEffect(() => {
    // The second: what their voice gets when they talk through our
    // silence - the level the listening on would give it.
    sessionRef.current?.setRemoteGain(outputMuted ? 0 : appliedGain, appliedGain);
  }, [appliedGain, outputMuted, inChannel, sessionGen]);
  /**
   * The other's voice levelled, if asked: see Leveller.kt. The native
   * side says when it really works - WebRTC's track playing, the effect
   * hung on it - and only then the level moves from the track to it.
   */
  /**
   * Whether this phone can level at all, tried by the native side at the
   * start: where it cannot, the choices are not shown and nothing is
   * asked of it. Not known yet, they are.
   */
  const [levellerAvailable, setLevellerAvailable] = useState('');
  useEffect(() => {
    const known = (a: string) => {
      if (!a) return;
      setLevellerAvailable((was) => {
        if (was !== a) Journal.mark(`leveller:available:${a}`).catch(() => { /* noop */ });
        return a;
      });
    };
    const stop = Leveller.onAvailable(known);
    Leveller.available().then((a) => { if (a) known(a); }).catch(() => { /* noop */ });
    return stop;
  }, []);
  const levellerUsable = !levellerAvailable.startsWith('no');
  const levelWanted = cfg?.levelVoice === true && levellerUsable;
  const [levellerState, setLevellerState] = useState('off');
  const levellerOn = levellerState.startsWith('on');
  /** its limiter alone, for a level over the maximum: see Leveller.kt, `above` */
  const limiterOn = levellerState.startsWith('limit:');
  useEffect(() => {
    const stop = Leveller.subscribe((s) => {
      setLevellerState(s);
      Journal.mark(`leveller:${s}`).catch(() => { /* noop */ });
    });
    return stop;
  }, []);
  // Said to the other, as the output is: the mark beside our output on
  // their screen.
  useEffect(() => {
    sessionRef.current?.setLevelled(levellerOn);
  }, [levellerOn, inChannel, sessionGen]);
  useEffect(() => {
    Leveller.setWanted(levelWanted).catch(() => { /* noop */ });
  }, [levelWanted]);
  useEffect(() => {
    sessionRef.current?.setGainOnEffect(levellerOn || limiterOn);
  }, [levellerOn, limiterOn, inChannel, sessionGen]);
  // Whether they may: said to the session, which says it to them.
  const talkThroughAllowed = cfg?.talkThrough !== false;
  useEffect(() => {
    sessionRef.current?.setTalkThroughAllowed(talkThroughAllowed);
  }, [talkThroughAllowed, inChannel, sessionGen]);

  /**
   * What is declared to the other side is the LEVEL, not the gain.
   *
   * They need to know how loudly you are hearing them, and that volume
   * is the product of the two halves: our multiplier on its own would
   * tell them nothing useful, because they cannot know where the knob
   * on your phone stands.
   */
  useEffect(() => {
    sessionRef.current?.setHeardLevel(
      outputMuted ? 0 : level,
      systemVolume.max > 0 ? sysFraction : null,
      appliedGain,
      // Hushed, the level they would hear us at all the same: a voice
      // talked through the silence comes out at it.
      level,
    );
  }, [level, inChannel, systemVolume.max, sysFraction, appliedGain, outputMuted, sessionGen]);

  /**
   * Turns the LEVEL up or down, sharing the work between the two
   * halves.
   *
   * Going up: first the phone's call volume is taken to its top, since
   * that is the real knob - Android remembers it per output, other apps
   * see it, and it does not touch the sound - and only when that is
   * finished does our own multiplier start, which is there for the
   * phones where the top is not enough.
   *
   * Going down it is the other way round: ours comes off first, then
   * theirs comes down. That way the multiplier, which is the part that
   * can distort, is used as little as possible.
   *
   * Two callers: the volume keys, when the phone will not obey them,
   * and the audio menu, which is there for whoever cannot see those
   * keys move anything at all - some phones slide the call volume index
   * without anything changing at the ear, and from outside that case
   * cannot be told from a working one.
   */
  /**
   * A level pointed at on the scale, instead of stepped to with the
   * keys: the same ladder, and the same two ends.
   */
  const setLevelTo = useCallback((db: number, done: boolean) => {
    const output = gainKeyRef.current;
    const phone = systemVolumeRef.current;
    const steps = stepsRef.current;
    // The controls are called back once, when the finger lands: doing
    // it at every move would restart their fading a hundred times.
    if (!done) setControlsWakeAt((was) => (Date.now() - was > 2000 ? Date.now() : was));
    const rung = Math.round(db / LEVEL_STEP_DB) * LEVEL_STEP_DB;
    const next = Math.min(LEVEL_MAX_DB, Math.max(levelMinRef.current, rung));
    // A hushed output stays hushed: the level moves, and it is the one
    // the voice comes back at when the output is switched on again. Only
    // the output's button turns it on - see changeLevel.
    if (done) {
      Journal.mark(`level:${next > 0 ? '+' : ''}${Math.round(next)}dB:dragged`)
        .catch(() => { /* noop */ });
    }
    const target = ofDb(next);
    // From where the keys left it, if they just did: see keysGain.
    const g = keysGain.current?.output === output
      ? keysGain.current.g
      : gainOf(cfgRef.current?.gains, output);
    const r3 = (x: number) => Math.round(x * 1000) / 1000;
    if (phone.max <= 0 || cfgRef.current?.knobWorks === 'no') {
      // No knob known: the gain alone, as it always was.
      setGain(output, r3(target));
      return;
    }
    const low = minStep(phone.max, steps);
    const sysAt = (i: number) => ofDb(stepDb(i, phone.max, steps));
    const sys = sysAt(Math.min(phone.volume, phone.max));
    /**
     * The ladder in three stretches: the gain above 1 with the knob at
     * its top; the knob, step by step, with the gain at 1; the gain
     * below 1 with the knob at its lowest step - on a Motorola Edge on
     * speaker even that step was very loud. Down, the gain above 1 goes
     * first, then the knob, then the gain below 1; up, the other way.
     */
    if (target < sys * g) {
      if (g > 1 && target >= sys) { setGain(output, r3(target / sys)); return; }
      const floor = sysAt(low);
      if (target >= floor) {
        moveKnob(nearestStep(dbOf(target), phone.max, steps));
        setGain(output, 1);
      } else {
        moveKnob(low);
        setGain(output, r3(target / floor));
      }
      return;
    }
    if (g < 1 && target <= sys) { setGain(output, r3(target / sys)); return; }
    const lift = Math.max(1, g);
    const need = target / lift;
    if (need <= 1) {
      moveKnob(nearestStep(dbOf(need), phone.max, steps));
      setGain(output, lift);
    } else {
      moveKnob(phone.max);
      setGain(output, r3(target));
    }
  }, [saveCfg]);

  /** The phone's call volume put at a step, and remembered for this output. */
  const moveKnob = (step: number) => {
    const phone = systemVolumeRef.current;
    if (phone.max <= 0 || step === phone.volume) return;
    const v = { volume: step, max: phone.max };
    systemVolumeRef.current = v;
    setSystemVolume(v);
    knownVolume.current[audioRouteRef.current] = v;
    if (audioRouteRef.current === 'BLUETOOTH' && btHereIdRef.current) keepBtKnob(btHereIdRef.current, v);
    ownKnob.current = { step, at: Date.now() };
    Volume.set(step).catch(() => { /* the read-back puts the truth back */ });
  };

  /**
   * The gain the keys last asked for, ahead of `cfg`.
   *
   * On the POCO, on 30 October, every press saved the whole
   * configuration and redrew the app, and the presses queued behind
   * it: three a second, while a key held down sends many more. The
   * level went on going down for two seconds after the key up had been
   * pressed, and up for five after that. Now the presses are summed and
   * climbed in one go (see the keys below), and the level is saved once
   * the keys are let go; meanwhile the next presses climb from here, not
   * from a configuration the redraw has not caught up with. It goes
   * when the level is saved, and at any other way of setting the gain.
   */
  const keysGain = useRef<{ output: string; g: number } | null>(null);
  const levelSaveDue = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveLevelNow = useCallback(() => {
    if (levelSaveDue.current) { clearTimeout(levelSaveDue.current); levelSaveDue.current = null; }
    keysGain.current = null;
    setCfg((prev) => (prev ? saveCfg(prev) : prev));
  }, [saveCfg]);
  const saveLevelSoon = useCallback(() => {
    if (levelSaveDue.current) clearTimeout(levelSaveDue.current);
    levelSaveDue.current = setTimeout(saveLevelNow, 700);
  }, [saveLevelNow]);

  /**
   * Our gain for an output, written down only when it changes; `later`,
   * by the keys, saved when they are let go (keysGain).
   */
  const setGain = (output: string, wanted: number, later = false) => {
    if (!later) keysGain.current = null;
    setCfg((prev) => {
      if (!prev) return prev;
      if (wanted === gainOf(prev.gains, output) && prev.gains?.[output] !== undefined) return prev;
      const next = { ...prev, gains: { ...(prev.gains ?? {}), [output]: wanted } };
      return later ? next : saveCfg(next);
    });
  };

  /** The level by rungs: up for a positive count, down for a negative one. */
  const changeLevel = useCallback((presses: number) => {
    if (!presses) return;
    // The keys are pressed without looking: whatever the controls were
    // doing - faded, or gone altogether - they come back, and with them
    // the scale that says where the level is going.
    setControlsWakeAt(Date.now());
    const output = gainKeyRef.current;
    const phone = systemVolumeRef.current;
    const from = {
      g: keysGain.current?.output === output ? keysGain.current.g : gainOf(cfgRef.current?.gains, output),
      volume: phone.volume,
    };
    // Not unhushed by the keys either, nor by the strip (setLevelTo): on
    // 20 December the volume moved while hushed turned the voice back on,
    // and that is the output's button's to say. The scale shows the
    // level moving all the same, so the press is not lost.
    const ladder = {
      max: phone.max,
      low: minStep(phone.max, stepsRef.current),
      ignored: cfgRef.current?.knobWorks === 'no',
    };
    let at = from;
    for (let i = 0; i < Math.abs(presses); i++) at = nextRung(at, presses > 0, ladder);
    // One line for the presses climbed together, with how many they were.
    const many = Math.abs(presses) > 1 ? ` x${Math.abs(presses)}` : '';
    if (at.volume !== from.volume) {
      moveKnob(at.volume);
      Journal.mark(`level:knob ${at.volume}/${phone.max}${many}`).catch(() => { /* noop */ });
    }
    if (at.g !== from.g) {
      keysGain.current = { output, g: at.g };
      setGain(output, at.g, true);
      saveLevelSoon();
      const db = Math.round(dbOf(at.g));
      Journal.mark(`level:gain ${db > 0 ? '+' : ''}${db}dB${many}`).catch(() => { /* noop */ });
    }
  }, [saveCfg, saveLevelSoon]);

  /**
   * A gain below 1 is a leftover of the two knobs: it is turned into the
   * phone's step it amounted to, and the gain back to 1.
   */
  useEffect(() => {
    if (!inChannel || systemVolume.max <= 0 || knobIgnored || cfg?.ladderLaidOut) return;
    if (gain >= 0.999) {
      setCfg((prev) => (prev ? saveCfg({ ...prev, ladderLaidOut: true }) : prev));
      return;
    }
    // Below 1 is the ladder's bottom stretch, with the knob at its lowest.
    if (systemVolume.volume <= minStep(systemVolume.max, stepsDb)) return;
    // Left over from the two knobs of before, with the knob higher: the
    // same level, laid out on the ladder.
    const was = Math.max(ofDb(LEVEL_MIN_DB), sysFraction * gain);
    const low = minStep(systemVolume.max, stepsDb);
    const floor = ofDb(stepDb(low, systemVolume.max, stepsDb));
    Journal.mark(`level:gain-below-one ${gain}`).catch(() => { /* noop */ });
    if (was >= floor) {
      moveKnob(nearestStep(dbOf(was), systemVolume.max, stepsDb));
      setGain(gainKey, 1);
    } else {
      moveKnob(low);
      setGain(gainKey, Math.round((was / floor) * 1000) / 1000);
    }
    setCfg((prev) => (prev ? saveCfg({ ...prev, ladderLaidOut: true }) : prev));
  }, [inChannel, gain, gainKey, systemVolume.max, systemVolume.volume, stepsDb, sysFraction, knobIgnored, cfg?.ladderLaidOut]);

  /**
   * The volume test: does the phone's call volume change what one hears?
   *
   * Three beeps on the voice's own stream with the phone's knob at its
   * top, three more with it at a third; then the question. The answer
   * decides the knob: "no" - a Motorola Edge moved its knob and the ear
   * heard nothing - makes Duetto's gain the only one. Asked once, on
   * the first entry after it exists, and again from the settings.
   */
  const volumeTestAsked = useRef(false);
  /** `done`: when asked at the entry, its turn passes on (see inTurn) */
  const runVolumeTest = useCallback(async (done: () => void = () => {}) => {
    if (!inChannelRef.current) {
      Alert.alert(t('volumeTest.title'), t('volumeTest.needChannel'));
      done();
      return;
    }
    const phone = systemVolumeRef.current;
    if (phone.max <= 0) { done(); return; }
    const was = phone.volume;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    Journal.mark('volume-test:start').catch(() => {});
    await Volume.set(phone.max).catch(() => {});
    await pause(400);
    await Alarm.test().catch(() => {});
    await pause(1700);
    await Volume.set(Math.max(1, Math.round(phone.max / 3))).catch(() => {});
    await pause(400);
    await Alarm.test().catch(() => {});
    await pause(1700);
    await Volume.set(was).catch(() => {});
    const answer = (works: 'yes' | 'no') => {
      Journal.mark(`volume-test:${works}`).catch(() => {});
      setCfg((prev) => (prev ? saveCfg({ ...prev, knobWorks: works }) : prev));
      // Duetto's gain alone: the phone's knob to its top, where it can do
      // no harm if it ever starts working.
      if (works === 'no') Volume.set(phone.max).catch(() => {});
    };
    let answered = false;
    Alert.alert(t('volumeTest.title'), t('volumeTest.question'), [
      { text: t('volumeTest.again'), onPress: () => { answered = true; runVolumeTest(done); } },
      { text: t('volumeTest.no'), onPress: () => { answered = true; answer('no'); done(); } },
      { text: t('volumeTest.yes'), onPress: () => { answered = true; answer('yes'); done(); } },
    ], { cancelable: true, onDismiss: () => { if (!answered) done(); } });
  }, [saveCfg]);
  const offerVolumeTest = useCallback(() => {
    // In turn with the other questions of the entry: see inTurn.
    inTurn((done) => {
      let answered = false;
      Alert.alert(t('volumeTest.title'), t('volumeTest.intro'), [
        {
          text: t('volumeTest.later'),
          style: 'cancel',
          onPress: () => { answered = true; Journal.mark('volume-test:later').catch(() => {}); done(); },
        },
        { text: t('volumeTest.start'), onPress: () => { answered = true; runVolumeTest(done); } },
      ], { cancelable: true, onDismiss: () => { if (!answered) done(); } });
    });
  }, [runVolumeTest]);
  useEffect(() => {
    if (!inChannel || volumeTestAsked.current || cfg?.knobWorks !== 'unknown') return;
    volumeTestAsked.current = true;
    const tm = setTimeout(offerVolumeTest, 4000);
    return () => clearTimeout(tm);
  }, [inChannel, cfg?.knobWorks, offerVolumeTest]);

  /** The steps of the output in use, read again at every change of output. */
  useEffect(() => {
    if (!inChannel) return;
    let alive = true;
    Volume.steps(audio.route).then((st) => {
      if (!alive || !Array.isArray(st)) return;
      setStepsDb(st);
      if (st.length) {
        Journal.mark(`volume-steps:${audio.route}:${st.map((d) => Math.round(d)).join(',')}`)
          .catch(() => { /* noop */ });
      }
    }).catch(() => { /* noop */ });
    return () => { alive = false; };
  }, [inChannel, audio.route]);

  useEffect(() => {
    if (!inChannel) return;
    Volume.takeKeys(true).catch(() => {});
    // The presses that come while the app is busy, summed and climbed
    // in one go: one by one, each with its redraw, they queued (see
    // keysGain). Away from the channel's screen the scale comes up for
    // a moment, or nothing would show where the level went: see
    // LevelBubble.
    let presses = 0;
    let due: ReturnType<typeof setTimeout> | null = null;
    const stop = Volume.subscribe((d) => {
      presses += d;
      if (due) return;
      due = setTimeout(() => {
        due = null;
        const n = presses;
        presses = 0;
        changeLevel(n);
        if (screenRef.current !== 'channel' || menuOpenRef.current) setLevelPressAt(Date.now());
      }, 0);
    });
    return () => {
      stop();
      if (due) clearTimeout(due);
      if (levelSaveDue.current) saveLevelNow();
      if (!anotherInside(thisUi)) Volume.takeKeys(false).catch(() => {});
    };
  }, [inChannel, changeLevel, saveLevelNow]);

  /**
   * The name is needed inside the connection handlers too, and those
   * are born once and would never see a name that arrived later.
   */
  const shownNameRef = useRef(shownName);
  useEffect(() => { shownNameRef.current = shownName; }, [shownName]);

  /**
   * Under which name to file the journal that arrives.
   *
   * In a ref because the message handler reads it, and that is born
   * once: on renaming the connection, without this it would keep
   * writing under the old name until the next reconnection.
   */
  const journalKeyRef = useRef('');
  useEffect(() => { journalKeyRef.current = pairFileKey(cfg?.pair); }, [cfg?.pair]);
  // The connection on every row of the journal: by a piece of its id,
  // the same as its files' names. Its name - the other person's, often
  // - went in public with every report that had the journal along.
  useEffect(() => {
    Journal.pair(pairFileKey(cfg?.pair)).catch(() => { /* noop */ });
  }, [cfg?.pair]);

  /**
   * The name of this connection, if I gave it one.
   *
   * It is shown where knowing which connection you are in is useful: on
   * the badge at the top, in place of the app's name, and in front of
   * the standing notification. With no name nothing appears: whoever
   * has a single connection has nothing to tell apart.
   */
  const connectionName = cfg?.pair?.label || '';
  /** the same, for the message handlers, which are born once */
  const channelRef = useRef(connectionName);
  /**
   * The call's audio, taken down after one's own leaving cue is heard.
   *
   * Leaving played its cue and took the audio down in the same instant:
   * the phone left "communication" mode, and the cue - which comes out
   * of that very mode's signalling stream - was cut or thrown elsewhere
   * halfway. Everything else goes at once - microphone, connection, the
   * word to the other side, the window - and only the mode waits for
   * the cue to end. Coming back in within that moment calls it off.
   */
  const audioTailUntil = useRef(0);
  const audioDownTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * The window goes once the audio has come down: see leaveChannel.
   *
   * Leaving put the window away at once, while the call's audio waited
   * for the leaving sound on a JavaScript timer - and with the app behind
   * and no task of the presence running, React Native's timers stand
   * still. On 12 October the moto, a minute after "Leave", still had
   * the channel's call open for Android and the call library's wake
   * lock held: waiting, with the processor awake and the audio in call
   * mode, until the app was opened again.
   */
  const minimizeAfterAudio = useRef(false);
  /** when the call was last closed from here: its "ended" is no news */
  const callEndedHere = useRef(0);
  const callAudioDown = () => {
    // The call Android sees closes with the audio: see Calls.kt. Not
    // under another interface in the channel: see inCharge.ts.
    if (anotherInside(thisUi)) {
      Journal.mark('call-audio:left-to-the-other').catch(() => { /* noop */ });
    } else {
      callEndedHere.current = Date.now();
      try { InCallManager.stop(); } catch { /* noop */ }
      Call.end().catch(() => { /* noop */ });
    }
    if (minimizeAfterAudio.current) {
      minimizeAfterAudio.current = false;
      AppWindow.minimize().catch(() => { /* noop */ });
      setLeaving(false);
    }
  };
  const stopCallAudio = () => {
    if (audioDownTimer.current) { clearTimeout(audioDownTimer.current); audioDownTimer.current = null; }
    const wait = audioTailUntil.current - Date.now();
    // Not in front - the notification's button, from the shade - the
    // timer below would stand still: down at once.
    if (wait <= 0 || appStateRef.current !== 'active') {
      callAudioDown();
      return;
    }
    audioDownTimer.current = setTimeout(() => {
      audioDownTimer.current = null;
      if (inChannelRef.current) { minimizeAfterAudio.current = false; return; }
      callAudioDown();
    }, wait);
  };
  // Gone behind before the leaving sound had finished - the Home key in
  // that second and a half: the audio comes down now, not when the app
  // comes back to the front.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'background' || !audioDownTimer.current) return;
      clearTimeout(audioDownTimer.current);
      audioDownTimer.current = null;
      if (inChannelRef.current) return;
      Journal.mark('call-audio:down-early').catch(() => { /* noop */ });
      minimizeAfterAudio.current = false;
      setLeaving(false);
      callAudioDown();
    });
    return () => sub.remove();
  }, []);

  /**
   * When the channel's call last went active, for Android's telephony
   * (see Calls.kt): the audio focus it takes in that moment is ours, not
   * a telephone's.
   */
  const callActiveAt = useRef(0);
  /** entered over a telephone call: the channel waits silent for it to end */
  const phoneBusy = useRef(false);
  /**
   * The channel's call, closed from outside while one is still in the
   * channel, is placed again.
   *
   * Switched off with its button held down, or touched by chance, the
   * Y10 sent the phone "hang up": Android closed Duetto's call, the
   * channel went on without it, and with no call of ours Android's own
   * choice ruled the sound and the headset's keys. A headset's hang-up
   * is not taken as leaving: the call comes back at once.
   *
   * Not while another app's call is on, though. During a WhatsApp call
   * the Y10's button closed Duetto's - the only one Android knows of on
   * that phone - and Duetto's, placed again at once, put WhatsApp's on
   * hold: a new call holds the one in progress. Then it waits for that
   * call to end. Three times a minute at most; past that it is not
   * given up for good, but tried again a minute later, or as soon as
   * the app comes to the front or another call ends.
   *
   * With a Bluetooth headset there, not at once but after eight
   * seconds. The Y10 switches off with its button held down - the same
   * button that, during a call, hangs it up: on 16 October Paolo held it
   * four times between 17:58:55 and 17:59:06, and each press closed the
   * channel's call, which came back half a second later and put the
   * helmet in a call again, so that the next press hung up instead of
   * switching off. Now the press that hangs up leaves the helmet free
   * for the next, which switches it off; and the headset going brings
   * the call back at once, on the phone's own output.
   */
  const replacedAt = useRef<number[]>([]);
  useEffect(() => {
    /** another app's call, or a telephone holding ours: see the audio focus */
    let otherCall = false;
    /** our call closed meanwhile, to be placed again when it may */
    let owed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const placeAgain = (why: string) => {
      if (retry) { clearTimeout(retry); retry = null; }
      if (!inChannelRef.current) { owed = false; return; }
      if (otherCall || phoneBusy.current) {
        if (!owed) Journal.mark(`call:placed-later:${why}`).catch(() => { /* noop */ });
        owed = true;
        return;
      }
      const now = Date.now();
      replacedAt.current = replacedAt.current.filter((at) => now - at < 60_000);
      if (replacedAt.current.length >= 3) {
        Journal.mark('call:placed-later:too-often').catch(() => { /* noop */ });
        owed = true;
        retry = setTimeout(() => placeAgain('a-minute-later'), 60_000);
        return;
      }
      replacedAt.current.push(now);
      const headsetWait = why === 'closed-outside' && btHereIdRef.current !== null;
      // Owed while the headset is waited for: its going places it at once.
      owed = headsetWait;
      if (headsetWait) Journal.mark('call:placed-later:headset-hangup').catch(() => { /* noop */ });
      retry = setTimeout(() => {
        retry = null;
        owed = false;
        if (!inChannelRef.current || otherCall) { owed = inChannelRef.current; return; }
        Journal.mark(`call:placed-again:${why}`).catch(() => { /* noop */ });
        callActiveAt.current = Date.now();
        // Closed by us and not from outside, the audio went with it.
        if (why === 'ended-under-us') {
          try {
            InCallManager.start({ media: 'audio' });
            InCallManager.setKeepScreenOn(false);
            InCallManager.stopProximitySensor();
          } catch { /* noop */ }
          Foreground.setInChannel(true).catch(() => { /* noop */ });
          Audio.claimVolumeKeys(true).catch(() => { /* noop */ });
        }
        Call.start(channelRef.current || shownNameRef.current || '').then((r) => {
          if (r === 'waiting-phone') {
            phoneBusy.current = true;
            sessionRef.current?.hush(true);
            setOnCall(true);
            return;
          }
          if (r !== 'placed' && r !== 'already') Journal.mark(`call:not:${r}`).catch(() => {});
        }).catch(() => { /* noop */ });
      }, headsetWait ? HEADSET_HANGUP_WAIT_MS : 500);
    };
    const stopCalls = Call.subscribe((st) => {
      if (st === 'active' || st === 'resumed' || st === 'phone-free') callActiveAt.current = Date.now();
      if (st === 'active' && phoneBusy.current) {
        phoneBusy.current = false;
        sessionRef.current?.hush(false);
        setOnCall(false);
      }
      if (st.startsWith('other-call:')) {
        otherCall = st !== 'other-call:over';
        if (!otherCall && owed) placeAgain('other-call-over');
        return;
      }
      if (st === 'held') { otherCall = true; return; }
      if (st === 'resumed' || st === 'active') otherCall = false;
      if (st === 'phone-free' && owed) { placeAgain('phone-free'); return; }
      if (st === 'ended-by-system' && inChannelRef.current) placeAgain('closed-outside');
      // Closed by Duetto itself with this interface in the channel, and
      // not from here: the net under inCharge.ts. The voice would go on
      // from the earpiece, with nobody to put it right.
      if (st === 'ended' && inChannelRef.current && Date.now() - callEndedHere.current > 3000) {
        placeAgain('ended-under-us');
      }
    });
    const front = AppState.addEventListener('change', (st) => {
      if (st === 'active' && owed) placeAgain('front');
    });
    /**
     * A Bluetooth headset switching off closes the call several times
     * while it goes - on 11 October the helmet, four times in six
     * seconds - and the brake took it for a fight: a minute without the
     * call, the sound left to the old library, on the earpiece. Once the
     * headset is gone the closings were it: they stop counting, and the
     * call owed comes back at once.
     */
    headsetGoneRef.current = () => {
      replacedAt.current = [];
      if (owed) placeAgain('headset-gone');
    };
    return () => {
      stopCalls();
      front.remove();
      if (retry) clearTimeout(retry);
      headsetGoneRef.current = null;
    };
  }, []);

  /**
   * The phone permission, asked once, on the first entry with the
   * channel's call: with it Duetto plays the ringtone that Android
   * replaces with call-waiting beeps while a call - ours - is on.
   */
  const askRingPermission = () => {
    const c = cfgRef.current;
    if (!c || Platform.OS !== 'android') return;
    // In turn with the other questions of the entry (see inTurn): put
    // up 4 seconds before the volume test, it was closed by it unread.
    inTurn((done) => {
      if (cfgRef.current?.ringPermissionAsked) { askOtherAppsAccess(done); return; }
      // Asked once it is answered, not once it is up: closed unread, it
      // comes again at the next entry.
      let answered = false;
      const asked = () => {
        answered = true;
        setCfg((prev) => (prev ? saveCfg({ ...prev, ringPermissionAsked: true }) : prev));
      };
      Alert.alert(t('channel.ringPermTitle'), t('channel.ringPermBody'), [
        {
          text: t('channel.ringPermNo'),
          style: 'cancel',
          onPress: () => {
            asked();
            Journal.mark('ring-permission:not-now').catch(() => {});
            askOtherAppsAccess(done);
          },
        },
        {
          text: t('channel.ringPermOk'),
          onPress: () => {
            asked();
            PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE).then((r) => {
              Journal.mark(`ring-permission:${r}`).catch(() => {});
              if (r === PermissionsAndroid.RESULTS.GRANTED) Call.watchRinging().catch(() => {});
            }).catch(() => {}).finally(() => askOtherAppsAccess(done));
          },
        },
      ], { cancelable: true, onDismiss: () => { if (!answered) done(); } });
    });
  };

  /**
   * The notification access, asked once on entering, after the phone
   * permission and never on top of it: with it Duetto sounds the other
   * apps' notifications, which Android keeps quiet in the channel as in
   * a call (see OtherSounds.kt). The warning is said before Android's
   * own, which is a stern one; refused, they stay silent, and the
   * settings can change it. Accepted, the sound starts as Android's.
   * `done`: the turn of the entry's questions passes on (see inTurn).
   */
  const askOtherAppsAccess = (done: () => void = () => {}) => {
    const c = cfgRef.current;
    if (!c || c.otherAppsAsked || Platform.OS !== 'android') { done(); return; }
    // A build without the listener has nothing to ask for, and the
    // question stays for the build that has it.
    OtherSounds.declared().then((has) => (has ? OtherSounds.allowed() : null)).then((yes) => {
      if (yes === null) { done(); return; }
      setCfg((prev) => (prev ? saveCfg({ ...prev, otherAppsAsked: true }) : prev));
      if (yes) { done(); return; }
      // From Android 13 an app installed from a file gets this access
      // only after "allow restricted settings": the way is said here.
      const body = t('channel.otherAppsPermBody')
        + (Number(Platform.Version) >= 33 ? `\n\n${t('channel.otherAppsPermRestricted')}` : '');
      Alert.alert(t('channel.otherAppsPermTitle'), body, [
        {
          text: t('channel.ringPermNo'),
          style: 'cancel',
          onPress: () => { Journal.mark('other-apps-permission:not-now').catch(() => {}); done(); },
        },
        {
          text: t('channel.ringPermOk'),
          onPress: () => {
            Journal.mark('other-apps-permission:continue').catch(() => {});
            setCfg((prev) => (prev && (prev.otherAppsSound ?? 'off') === 'off'
              ? saveCfg({ ...prev, otherAppsSound: 'android' }) : prev));
            OtherSounds.openAccess().catch(() => {});
            done();
          },
        },
      ], { cancelable: true, onDismiss: done });
    }).catch(done);
  };

  /** the other's leaving, waiting to be heard: see onPeerMode */
  const leaveCueDue = useRef<ReturnType<typeof setTimeout> | null>(null);
  const forgetLeaveCue = () => {
    if (leaveCueDue.current) { clearTimeout(leaveCueDue.current); leaveCueDue.current = null; }
  };
  useEffect(() => { cueGain = CUE_GAIN[cfg?.cueVolume ?? 'veryLow'] ?? CUE_GAIN.veryLow; },
    [cfg?.cueVolume]);
  useEffect(() => { channelRef.current = connectionName; }, [connectionName]);

  /**
   * The picture to show in place of the other person's video.
   *
   * It depends on the pair alone, so it never changes; before the first
   * pairing it is of no use, but a value has to be there.
   */
  const face = React.useMemo(
    () => (cfg?.pair ? peerAvatar(cfg.pair.id, cfg.pair.side) : avatarFor('duetto')),
    [cfg?.pair],
  );

  useEffect(() => { inChannelRef.current = inChannel; }, [inChannel]);

  /**
   * The status to SHOW, which is not always the true one.
   *
   * Losing the server for a second is normal life for a phone that
   * moves: changing cell changes the address, and with it every open
   * connection dies - it happens to every app, only in the others there
   * is nothing visible hanging off that socket. Saying it at once
   * raises an alarm about something that sorts itself out in a couple
   * of seconds.
   *
   * So the bad news waits a few seconds before going on screen: if the
   * link comes back in the meantime, nothing is said. It is the same
   * breath the video's own notice already takes.
   *
   * It applies to what is SEEN - the card in the middle and the
   * notification - not to what is done: whoever decides to rebuild the
   * connection looks at the true status, which is the only one that
   * knows how things really stand.
   *
   * The breath is counted from the moment the server was lost, not
   * from the last change: without a server the status goes "offline",
   * "connecting", "offline" at every try, every half second to four,
   * and a wait started again at each step never ended. At the reboot of
   * 19 October the screens went on saying the other was "waiting" for
   * four minutes - "together" had gone at once, "no server" never came.
   */
  const [shownStatus, setShownStatus] = useState<PresenceStatus>(status);
  /**
   * The server said, on its way out, that it was going for a restart.
   *
   * It closes every link with "server-shutdown" before stopping, and
   * comes back by itself: a reboot of the machine for its updates, a
   * new version. Knowing it, the screen says so - "restarting, back by
   * itself" - at once, instead of the alarm of a lost connection, which
   * at the reboot of 19 October was what sent somebody leaving and
   * coming back in. Gone when the server is back, or after ten minutes:
   * a restart that long is no longer one.
   */
  const [serverRestarting, setServerRestarting] = useState(false);
  useEffect(() => {
    if (!serverRestarting) return;
    const timer = setTimeout(() => setServerRestarting(false), SERVER_RESTART_WORD_MS);
    return () => clearTimeout(timer);
  }, [serverRestarting]);
  const shownLostAt = useRef(0);
  /**
   * The server was really lost, not only being reached: from then on a
   * try under way is still "no server". Shown as it comes, the card
   * went from "server unreachable" to "connecting" and back at every
   * try; at the start, with no server lost yet, "connecting" stays.
   */
  const shownWasOffline = useRef(false);
  useEffect(() => {
    if (status !== 'offline' && status !== 'connecting') {
      shownLostAt.current = 0;
      shownWasOffline.current = false;
      setShownStatus(status);
      return;
    }
    if (status === 'offline') shownWasOffline.current = true;
    const shown: PresenceStatus = shownWasOffline.current ? 'offline' : status;
    const since = shownLostAt.current || (shownLostAt.current = Date.now());
    // Said by the server itself: no breath to take, it is not a cell
    // being changed.
    const left = serverRestarting ? 0 : Math.max(0, SERVER_GRACE_MS - (Date.now() - since));
    const t = setTimeout(() => setShownStatus(shown), left);
    return () => clearTimeout(t);
  }, [status, serverRestarting]);

  /**
   * No server, and still together.
   *
   * The voice and the picture go from phone to phone: the server only
   * introduces them. Losing it - a reboot, a fault - takes nothing from
   * a conversation under way, and while the link holds the screen and
   * the notification say "with them", with a word about the server,
   * instead of "connection lost". At the reboot of 19 October they said
   * the alarm over a voice still arriving, and leaving and coming back
   * in to mend it was the one thing that broke the link.
   */
  const linkHolds = inChannel && connState === 'connected';
  const throughLink = linkHolds && (shownStatus === 'offline' || shownStatus === 'connecting');
  /**
   * The server says they are not in; the link says they are.
   *
   * The mirror of the above: the server is ours again, not yet theirs.
   * At the server's restart of 19 October the POCO was back in a second
   * and the Edge in sixteen, and for those fifteen the POCO said "the
   * Edge is unreachable" over the Edge's voice. Whoever can be heard is
   * there: shown together, whatever the server says until it knows.
   */
  const peerByLink = linkHolds && shownStatus === 'alone';
  useEffect(() => {
    if (peerByLink) Journal.mark('peer:by-link').catch(() => { /* noop */ });
  }, [peerByLink]);
  const screenStatus: PresenceStatus = throughLink || peerByLink ? 'together' : shownStatus;

  const noticeCode = React.useMemo(() => presenceCode({
    inChannel,
    peerActive: status === 'together' || peerByLink,
    peerPresent,
    detached: peerDetached,
    tornDown: peerTornDown,
    server: shownStatus === 'offline' ? 'down'
      : shownStatus === 'connecting' ? 'connecting' : 'ok',
    throughLink,
    restarting: serverRestarting,
  }), [inChannel, status, shownStatus, peerPresent, peerDetached, peerTornDown, throughLink,
    serverRestarting, peerByLink]);
  const noticeCodeRef = useRef(noticeCode);
  useEffect(() => { noticeCodeRef.current = noticeCode; }, [noticeCode]);
  /** the day turned: the line's times are written again, with their day (see dayTurn.ts) */
  const [dayTick, setDayTick] = useState(0);
  useEffect(() => onNewDay(() => setDayTick((d) => d + 1)), []);
  const noticeText = React.useMemo(() => presenceLine({
    inChannel,
    peerActive: status === 'together' || peerByLink,
    peerPresent,
    detached: peerDetached,
    tornDown: peerTornDown,
    // their moment is the server's, and the server does not have them yet
    since: peerByLink ? 0 : peerSince,
    tornDownBy: peerTornDownBy,
    mySince,
    myAvailable,
    peerAvailable,
    channel: connectionName,
    name: shownName,
    server: shownStatus === 'offline' ? 'down'
      : shownStatus === 'connecting' ? 'connecting' : 'ok',
    throughLink,
    restarting: serverRestarting,
    // `status` is READ here, so it belongs in this list: without it a
    // change of status alone left the line on its old words until
    // something else happened to move. It was masked - `shownStatus`
    // follows `status` a breath later and dragged the line along - but
    // masked is not cured.
  }), [inChannel, status, shownStatus, throughLink, serverRestarting, peerByLink, peerPresent, peerDetached, peerTornDown, shownName, peerSince,
    mySince, connectionName, peerTornDownBy, myAvailable, peerAvailable,
    // The words change with the language: the line is written again.
    cfg?.language,
    // And with the day: "since 09:33" becomes "since 09:33 on Friday 16".
    dayTick]);

  /**
   * Since when we have been without a server, or 0 when we have one.
   *
   * A single number instead of the previous state: it says both when to
   * write the journal lines and how long it has lasted - which is the
   * only good measure for deciding to rebuild everything.
   */
  const noServerSince = useRef(0);

  /**
   * When our own link to the server last came back.
   *
   * Whoever comes back from an outage finds the other person there and
   * has no way, from the presence alone, of telling "they came back"
   * from "we came back": the two look identical from here. The moment
   * of our own return says which of the two it was.
   */
  const serverBackAt = useRef(0);

  /**
   * How long a return of ours goes on explaining the other person's.
   *
   * Long enough for the answer to the first question after reconnecting
   * to arrive, short enough that a real return a minute later is still
   * told.
   */
  const OUR_RETURN_MS = 20_000;

  const noticeTextRef = useRef(noticeText);
  /**
   * The line is only written when the presence is really there.
   *
   * `setText` does not merely change the text: it goes through
   * `startForegroundService`, and a stopped service is started again by
   * it. Without this check, making yourself unavailable would have
   * brought the notification back a moment after it was taken away -
   * and before pairing at all, one would have appeared for a presence
   * that does not exist.
   */
  const presenceLive = !!cfg && isPaired(cfg) && isServerConfigured(cfg) && available;
  const presenceLiveRef = useRef(presenceLive);
  /**
   * The line we know is really on the screen, or null if none is.
   *
   * The difference between this and `noticeTextRef` is the whole point:
   * one is what we want said, the other what was actually written down.
   * They came apart for a whole morning - the app knew perfectly well
   * that the other person was in the channel, and the shade went on
   * saying they were waiting - and nothing could ever notice, because
   * writing was attempted only when the words changed.
   */
  const writtenNotice = useRef<string | null>(null);
  const noticeRetry = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Writes the line, and remembers whether the writing took.
   *
   * A failed write is retried a few times - the system can refuse to
   * start the service while the app is in the background - and what is
   * written is always read afresh from the ref, so a retry carries the
   * words of the moment it fires rather than the ones that failed.
   */
  const writeNotice = useCallback((left = 3) => {
    if (noticeRetry.current) { clearTimeout(noticeRetry.current); noticeRetry.current = null; }
    if (!presenceLiveRef.current) return;
    const text = noticeTextRef.current;
    // The button beside the line: "Enter" while waiting, "Go to
    // waiting" while in.
    // No name in front: the channel's name is inside the line itself.
    // And "Call", while the other is there to hear it.
    Foreground.setText(text, '',
      `${inChannelRef.current ? 'wait' : 'enter'}${peerPresentRef.current ? ',alert' : ''}`,
      { enter: t('presence.enter'), wait: t('presence.wait'), alert: t('buttons.call') }).then(() => {
      writtenNotice.current = text;
    }).catch(() => {
      if (left <= 0) return;
      noticeRetry.current = setTimeout(() => writeNotice(left - 1), NOTICE_RETRY_MS);
    });
  }, []);

  /**
   * Says again what the shade should be saying, if it is not saying it.
   *
   * Called where there is reason to believe the writing can succeed now
   * and may not have succeeded before: coming back to the foreground,
   * and at the heartbeat. A line identical to the one really written is
   * never written again - that is what keeps a notification somebody
   * swept away from being born again a minute later, which is the trap
   * the old rewrite-every-minute fell into. Only a line that DIFFERS
   * from what we managed to write is worth another try.
   */
  const catchUpNotice = useCallback(() => {
    if (!presenceLiveRef.current) return;
    if (writtenNotice.current === noticeTextRef.current) return;
    Journal.mark(`notice:again:${noticeCodeRef.current}`).catch(() => { /* noop */ });
    writeNotice();
  }, [writeNotice]);
  const catchUpNoticeRef = useRef(catchUpNotice);
  useEffect(() => { catchUpNoticeRef.current = catchUpNotice; }, [catchUpNotice]);

  useEffect(() => {
    noticeTextRef.current = noticeText;
    presenceLiveRef.current = presenceLive;
    if (!presenceLive) return;
    const settle = setTimeout(() => {
      // Into the journal, because it is the one thing the journal never
      // said: what the shade was told to show. Without it, a line that
      // stayed behind cannot be told from a line that was never sent.
      Journal.mark(`notice:${noticeCodeRef.current}`).catch(() => { /* noop */ });
      writeNotice();
    }, NOTICE_SETTLE_MS);
    return () => {
      clearTimeout(settle);
      if (noticeRetry.current) { clearTimeout(noticeRetry.current); noticeRetry.current = null; }
    };
  }, [noticeText, presenceLive, writeNotice]);

  /**
   * If we stay without a server too long, everything is rebuilt.
   *
   * The ordinary reconnection tries again every half second up to four,
   * and nearly always that is enough. It is not enough when the socket
   * is neither alive nor dead: to the system it is still opening, no
   * event arrives any more, and the wait never ends - the app sits
   * there saying "no link to the server" with the phone perfectly
   * online.
   *
   * It is counted from the last WORKING connection, not from how long
   * the current state has lasted. Counting the state, this net never
   * fired once - zero lines in days of journal: a failed attempt
   * changes state every couple of seconds, `offline -> opening ->
   * offline`, and the countdown started again every time without ever
   * reaching the end. Somebody who has been without a server for half a
   * minute has been, however many times they tried in between.
   */
  const pairedNow = !!cfg && isPaired(cfg);
  useEffect(() => {
    if (!available) return;
    if (status !== 'offline' && status !== 'connecting') return;
    // No pair, no connection to rebuild: on a phone at the welcome or
    // the pairing the status stays "connecting" for good, and this net
    // wrote a line every twelve seconds to rebuild nothing - two
    // journals of beta testers were full of it.
    if (!pairedNow) return;
    const t = setInterval(() => {
      // If we are not counting yet, we start now: we are here because
      // there is no link, and the worst case - the socket that stays
      // "opening" for ever, with never a drop to record - is precisely
      // the one that would start no count at all.
      const since = noServerSince.current || (noServerSince.current = Date.now());
      const stuck = Date.now() - since;
      if (stuck < NO_SERVER_WAIT_MS) return;
      Journal.mark(`server:rebuilt:${Math.round(stuck / 1000)}s`)
        .catch(() => { /* noop */ });
      // The count starts again now: rebuilding is an attempt, and if it
      // is not enough another will follow after as long again.
      noServerSince.current = Date.now();
      signalingRef.current?.rebuild();
    }, SERVER_CHECK_MS);
    return () => clearInterval(t);
  }, [status, available, pairedNow]);

  /**
   * The connection's watchdog, shared with the headless presence.
   *
   * The listening and the judging live in watchdog.ts: here we only
   * hold the handle, to tell it when the server has answered and to
   * stop it when the interface steps aside.
   */
  const watchdog = useRef<Watchdog | null>(null);

  /**
   * "Their app was closed on them" holds while they stay waiting.
   *
   * The moment they enter the channel, or disappear altogether, that
   * explanation no longer describes the present.
   */
  useEffect(() => {
    if (!peerPresent || status === 'together') setPeerTornDown(false);
  }, [peerPresent, status]);


  /**
   * The watchdog watches over the connection: the network's changes and
   * the native heartbeat, the only alarm clock that rings with the
   * screen off. The whole story is in watchdog.ts - the same ears also
   * serve the headless presence, which for years ran deaf without them.
   */
  useEffect(() => {
    if (!available) return;
    const w = attachWatchdog(() => signalingRef.current, {
      onNoServer: () => {
        noServerSince.current = noServerSince.current || Date.now();
      },
      /**
       * The beat also looks at the link between the two, not only at
       * the socket to the server.
       *
       * Every repair of a fallen link used to hang from JavaScript
       * timers, which stand still with the screen off: a call that
       * died in a pocket, with the socket in perfect health, was
       * repaired at the exact instant the screen came back on. The
       * beat ticks with the screen off (in the channel the service
       * holds the CPU), so the same medicine as the safety net below
       * is given from here: the asking side asks, the offering side
       * rebuilds. And the beat quickens while the link is sick, so the
       * repair comes within seconds, not within the minute.
       */
      onBeat: () => {
        // The one clock that ticks with the screen off: if the shade
        // stayed behind, this is where it is caught up with.
        catchUpNoticeRef.current?.();
        if (!inChannelRef.current || !peerActiveRef.current) return;
        const sess = sessionRef.current;
        if (!sess) return;
        const sick = !sess.isPeerHealthy() || sess.isStalled();
        Heartbeat.fast(sick).catch(() => { /* noop */ });
        if (!sick) { beatSickTwice.current = false; return; }
        // Patience here too: one sick beat may be a stitch halfway
        // done. Two in a row - fifteen seconds at the quick pace - are
        // a sickness worth operating on.
        if (!beatSickTwice.current) { beatSickTwice.current = true; return; }
        beatSickTwice.current = false;
        // Not on the ladder's toes: a repair set off moments ago -
        // screen on, timers running - is left to work.
        if (Date.now() - recoveryBegunAt.current < 15_000) return;
        recoveryBegunAt.current = Date.now();
        Journal.mark('heartbeat:peer-sick').catch(() => { /* noop */ });
        if (politeRef.current) signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'heartbeat' });
        else attachPeerRef.current?.(true, 'heartbeat');
      },
      /**
       * The network changed under our feet: the link goes looking for
       * the roads the new network may have opened.
       *
       * Android often changes network without breaking anything - the
       * new one comes up before the old goes down - so no outage ever
       * told the link to look again. It kept walking a dead road
       * through the relay while the two phones sat on the same wifi:
       * video squeezed to nothing, the connection stumbling on every
       * consent check. An ICE restart is exactly the tool for this -
       * media keeps flowing on the old road until a better one is
       * ready. Only with a standing socket: with a broken one, the
       * rejoining already restarts everything.
       */
      onNetwork: (what) => {
        // The network mark under the controls is read again now, not at
        // the next half minute - and told to the other side with it.
        setNetTick((n) => n + 1);
        /**
         * The wifi is back in health while the lane is open: the lane
         * closes, but in no hurry - twenty seconds of proven health,
         * so the edge of the wifi's reach does not become a ping-pong.
         * Coming home a few seconds late was agreed to be no problem.
         */
        if (what === 'wifi-back') {
          if (!laneOpen.current || laneRelease.current) return;
          laneRelease.current = setTimeout(() => {
            laneRelease.current = null;
            closeLane('wifi-healthy-again');
          }, 20_000);
          return;
        }
        const sig = signalingRef.current;
        if (!sig?.connected) return;
        if (!inChannelRef.current || !peerActiveRef.current) return;
        if (!sessionRef.current?.hasPeer()) return;
        /**
         * A healthy link is not renegotiated over a twitch.
         *
         * On some phones the wifi rotates its private IPv6 addresses
         * every minute or so, and each rotation arrives here as an
         * `address` event: answering every one with an ICE restart
         * filled a quiet evening on the home wifi with churn that was
         * all ours - one side renegotiating, the other stumbling over
         * it, turn and turn about. Only a change of the DEFAULT
         * network reshuffles a healthy link's roads; a twitch that
         * really broke something brings the link down by itself, and
         * the patient machinery cures that in its own time.
         */
        if (what !== 'arrived'
            && (sessionRef.current?.isPeerHealthy() ?? false)
            && !sessionRef.current?.isStalled()) return;
        // A new network is the one moment a direct road may have
        // appeared: the escape from the relay starts its tries afresh.
        relayTries.current = 0;
        recoveryBegunAt.current = Date.now();
        /**
         * A new network: a change of road, not a rebuild. Making the link
         * again at every change was tried, and it blacked out a picture
         * that was already at its best; the rebuild is left to the
         * stuck-estimate watch, which in the half minute after the change
         * acts within seconds - and only when the picture needs it.
         */
        if (what === 'arrived') {
          releaseGrainyBrake('own-network');
          Journal.mark('network:ice-restart').catch(() => { /* noop */ });
          if (politeRef.current) sig.sendSignal({ kind: 'renegotiate', road: true });
          else sessionRef.current?.restartIce();
          // And a fresh microphone track on the link as it stands: see
          // freshMicOnRoad.
          sessionRef.current?.freshMicOnRoad()
            .then((ok) => Journal.mark(`mic:fresh-track:road${ok ? '' : ':none'}`))
            .catch((e) => Journal.mark(`mic:fresh-track:road:failed:${String(e?.message ?? e)}`))
            .catch(() => { /* noop */ });
          return;
        }
        Journal.mark('network:ice-restart').catch(() => { /* noop */ });
        if (politeRef.current) sig.sendSignal({ kind: 'renegotiate', why: 'network-twitch' });
        else sessionRef.current?.restartIce();
      },
    });
    watchdog.current = w;
    return () => {
      watchdog.current = null;
      w.stop();
    };
  }, [available]);

  /**
   * The polite side's own net against an offer that never comes.
   *
   * In the channel, the other believed active, and no connection born
   * after ten seconds: the beat is meant to cure this, but it ticks
   * slowly and did not here, and a phone sat at "establishing the
   * link" for minutes. So a timer of our own, while the screen is on:
   * the server is asked the truth about the other side, and if they
   * are really there, they are asked to offer; again every fifteen
   * seconds while it lasts, each time written down.
   */
  useEffect(() => {
    if (!inChannel || status !== 'together' || !politeRef.current) return;
    const born = () => {
      const s = sessionRef.current;
      return !!s && s.hasPeer() && !s.isStalled() && connState !== 'new';
    };
    if (born()) return;
    let tries = 0;
    const ask = () => {
      if (born()) return;
      tries += 1;
      Journal.mark(`stuck:no-offer:${tries}`).catch(() => { /* noop */ });
      signalingRef.current?.askPresence();
      if (peerActiveRef.current) signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'no-offer' });
    };
    const first = setTimeout(ask, 10_000);
    const again = setInterval(ask, 15_000);
    return () => { clearTimeout(first); clearInterval(again); };
  }, [inChannel, status, connState]);

  /**
   * The heartbeat quickens while we are without a server.
   *
   * With the screen off it is the only engine running, so its pace is
   * also the pace of the attempts: one a minute when all is well, one
   * every fifteen seconds when there is something to put right.
   */
  useEffect(() => {
    const without = status === 'offline' || status === 'connecting';
    Heartbeat.fast(available && without).catch(() => { /* noop */ });
  }, [status, available]);

  /**
   * Every so often we ask the server again whether they are there.
   *
   * Only while waiting for them: once they enter the channel there is
   * nothing left to ask, and outside the channel there is no screen
   * saying anything about it.
   *
   * The first quarter of an hour is when one is really waiting, often
   * watching the screen: there, a question a minute is a small thing.
   * After that the wait has become a background and it thins out to
   * five minutes, which is the pace of the server's own heartbeat.
   */
  useEffect(() => {
    if (!inChannel || status !== 'alone') return;
    const start = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const round = () => {
      signalingRef.current?.askPresence();
      const wait = Date.now() - start >= PRESENCE_PATIENCE_MS
        ? PRESENCE_SPARSE_MS : PRESENCE_OFTEN_MS;
      timer = setTimeout(round, wait);
    };
    // Not straight away: entering the channel, the server's answer has
    // just arrived, and asking again in the same instant would be
    // asking twice.
    timer = setTimeout(round, PRESENCE_OFTEN_MS);
    return () => clearTimeout(timer);
  }, [inChannel, status]);

  /**
   * When the interface is born and when it dies, written out in full.
   *
   * It looks redundant - the "listening" line is already there - and
   * yet it is precisely the ambiguity of that line that cost a night:
   * "listening" is written both by whoever leaves the channel and by an
   * interface starting over, and telling the two apart is the
   * difference between "they closed it" and "it rebuilt itself while
   * they were asleep".
   *
   * The teardown is written while the JavaScript engine is already
   * closing: the line sets off, but if the process dies in the same
   * instant it may not reach the file. Better an uncertain line than
   * none.
   */
  useEffect(() => {
    Journal.mark('ui-started').catch(() => { /* noop */ });
    return () => {
      Journal.mark('ui-torn-down').catch(() => { /* noop */ });
      // If we are not leaving on purpose, the connection is lost here:
      // the JavaScript engine dies with the interface, and nobody knows
      // except us, in this instant. We hand over to the headless
      // presence, which opens it again.
      //
      // The foreground service is not enough: it keeps the process
      // alive, not the connection. They are two different things, and
      // the other side needs only one of them to see you disappear.
      if (!sayGoodbye.current) {
        /**
         * The reason is only told when it mattered.
         *
         * If the window is torn down while IN THE CHANNEL, the other
         * person sees you disappear with no explanation and deserves to
         * know it was not you: that is the case this message exists
         * for. If instead you had already left and the app was in the
         * background, being torn down is ordinary business - on some
         * phones it happens a few seconds after every exit - and saying
         * so made them read "their phone closed the app on them" right
         * after an exit they had chosen. True, and misleading.
         */
        interfaceInCharge(thisUi, false, inChannelRef.current);
        Foreground.resumePresence().catch(() => { /* noop */ });
      }
    };
  }, []);

  /**
   * The journal follows the state: without it the lines would say how
   * far the phone had come down without saying what the app was doing,
   * which is the one thing that makes those figures comparable.
   */
  // The four things being used, on every line of the journal: a
  // microphone left open from the moment one entered wrote no line at
  // all, and a day later its band was empty where it should have been
  // full.
  useEffect(() => {
    Journal.using(
      inChannel && audioOn,
      inChannel && peerState.audio === true,
      inChannel && peerState.video === true,
    ).catch(() => { /* noop */ });
  }, [inChannel, audioOn, peerState.audio, peerState.video]);
  useEffect(() => {
    const state = !inChannel ? 'waiting' : videoOn ? 'channel+video' : 'channel';
    Journal.state(state).catch(() => {});
    // A line at every change of state: it marks the border between two
    // stretches, and without borders neither can be measured.
    Journal.mark(state).catch(() => {});
  }, [inChannel, videoOn]);

  /**
   * "I died, and this is why."
   *
   * Nobody can give warning while dying: a process killed by the system
   * gets no notice at all. But on starting again the phone remembers
   * how it went, and then we tell the other side - who meanwhile saw a
   * person disappear with no way of knowing whether it was a tunnel, a
   * phone switched off or an app that died.
   *
   * Told once only: the same death told at every reconnection would
   * become a refrain.
   */
  const deathToTell =
    useRef<{ when: number; cause: string; back: number } | null>(null);

  /**
   * Since when the other person has been gone, and the return to
   * announce.
   *
   * Disappearing and coming back are both worth telling, but not at
   * every hiccup of the network: an absence of a few seconds is a
   * change of cell, and saying it would be noise. Over a minute,
   * though, something happened, and whoever was waiting deserves to
   * know it is over.
   *
   * The return is announced a few seconds late, because if that absence
   * was a death the story of why arrives too, and that says everything
   * already: two pieces of news for one fact are one too many.
   */
  const awaySince = useRef(0);
  const returnDue = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ABSENCE_WORTH_TELLING_MS = 60_000;
  const TELLING_DELAY_MS = 6_000;

  const forgetReturn = useCallback(() => {
    if (returnDue.current) {
      clearTimeout(returnDue.current);
      returnDue.current = null;
    }
  }, []);

  useEffect(() => {
    /**
     * Without a server, they are not absent: they are unknown.
     *
     * The count used to start from "we cannot see them", which is also
     * true while the app is starting up and while our own link is down.
     * From there came the sentence told about the wrong person: the
     * phone that had been away was this one, and the moment the server
     * answered - "they are there" - it read a whole absence of theirs
     * and announced their return.
     */
    if (status === 'connecting' || status === 'offline') {
      awaySince.current = 0;
      forgetReturn();
      return;
    }
    if (!peerPresent) {
      if (awaySince.current === 0) awaySince.current = Date.now();
      forgetReturn();
      return;
    }
    const gone = awaySince.current;
    awaySince.current = 0;
    if (!gone || Date.now() - gone < ABSENCE_WORTH_TELLING_MS) return;
    // Our own link has just come back: what looks like their return is
    // ours. Theirs, if it happens, will be told when it happens.
    if (Date.now() - serverBackAt.current < OUR_RETURN_MS) return;
    forgetReturn();
    // The moment they came back, not the moment it is told.
    const back = Date.now();
    returnDue.current = setTimeout(() => {
      returnDue.current = null;
      // With the time to the second: a notification found later,
      // without it, does not say whether they came back a minute ago or
      // this morning. In the shade only: inside the app the same
      // sentence would appear twice, once in the card and once in the
      // notification behind it.
      Foreground.note('', news.reachable(shownNameRef.current, channelRef.current, back))
        .catch(() => {});
    }, TELLING_DELAY_MS);
  }, [peerPresent, status, forgetReturn]);

  /**
   * "Reachable again" stops being true when they disappear again.
   *
   * The notice expires by itself after ten minutes anyway, but if they
   * go before that there is no sense leaving it there: whoever pulls
   * the shade down would read the opposite of what the standing
   * notification says two lines below.
   */
  useEffect(() => {
    if (peerPresent) return;
    Foreground.clearNote().catch(() => { /* noop */ });
  }, [peerPresent]);

  const readOwnDeath = useCallback(async () => {
    try {
      const m = await Journal.lastDeath();
      if (!m || !m.when) return;
      // An update of the app is not a death: it is the normal way an
      // app gets replaced, and announcing it would be an alarm about
      // something wanted. Android's own updates are, and with their
      // reason: see deathCause.
      const cause = deathCause(m);
      if (cause === 'updated-self') return;
      // Nor is a permission taken away: Android closes any app it takes
      // one from, and whoever took it knows. Told as a death, it spoke of
      // the battery to somebody who had only switched a permission off.
      if (m.cause === 'permissions-changed') {
        Journal.mark('death:permissions-changed:not-told').catch(() => {});
        return;
      }
      // Closed while unavailable by choice: nobody missed anything, the
      // leaving had already been told when it happened.
      const d = JSON.parse((await AsyncStorage.getItem(DETACHED_KEY)) || 'null');
      if (d && d.from && m.when >= d.from && (!d.to || m.when <= d.to)) {
        Journal.mark('death:while-detached').catch(() => {});
        return;
      }
      const told = await AsyncStorage.getItem(DEATH_TOLD_KEY);
      if (Number(told) >= m.when) return;
      // The time of the return is now: the app is starting again at
      // this very moment, and this is the only phone that can know it.
      deathToTell.current = { when: m.when, cause, back: Date.now() };
      // And it is said on this phone too: whoever holds it was
      // unreachable all that while without knowing, and is the only
      // one who can tell the phone to stop doing it.
      //
      // Until touched, not ten seconds: on 28 October the app was opened
      // to answer a call, and the story faded under the hurry of
      // entering. Said here, the notification that said it goes.
      const story = myDeathStory(m.when, cause, m.description);
      setStayingNotice(story);
      setNotice(story);
      Foreground.clearKeptNote().catch(() => {});
    } catch { /* if the phone does not know, it does not know */ }
  }, []);

  useEffect(() => {
    if (!peerPresent) return;
    const death = deathToTell.current;
    const sig = signalingRef.current;
    if (!death || !sig?.connected) return;
    sig.sendSignal({
      kind: 'death', when: death.when, cause: death.cause, back: death.back,
    });
    deathToTell.current = null;
    AsyncStorage.setItem(DEATH_TOLD_KEY, String(death.when)).catch(() => {});
  }, [peerPresent, status]);

  /**
   * Sends the other side the journal lines that have not gone yet: see
   * journalSwap.ts.
   *
   * It sits outside the periodic effect because leaving calls it too:
   * that is the last useful moment, with the connection still open and
   * about to stop being so.
   */
  const sendJournal = useCallback(() => sendJournalOver(signalingRef.current), []);

  useEffect(() => {
    if (!peerPresent) return;
    // Only with diagnostics on: it is a few hundred bytes every five
    // minutes, but it is bytes on somebody else's phone, spent on
    // something neither of you has asked to read.
    if (!cfg?.diagnostics) return;
    let alive = true;

    const send = () => { if (alive) sendJournal(); };

    // The first round TEN SECONDS after finding each other, not a
    // minute.
    //
    // The minute was wasted caution: a round costs a few hundred bytes.
    // And above all it worked against us in exactly the case the
    // journal is for - a phone whose app keeps dying - because that
    // phone did not stay connected long enough to reach the first send,
    // and the lines explaining its deaths never left.
    //
    // It is enough that the other side is CONNECTED, not that you are
    // in the channel: journals are exchanged while merely waiting too.
    const first = setTimeout(send, 10_000);
    const timer = setInterval(send, JOURNAL_SWAP_MS);
    // JavaScript's timers stand still while the app is not in front:
    // with Duetto put away the journal stopped going out, and the
    // other side's copy ended an hour before. The native heartbeat
    // rings all the same: every five minutes of it, the journal goes.
    let lastBeatSend = Date.now();
    const beat = Heartbeat.subscribe(() => {
      if (Date.now() - lastBeatSend < JOURNAL_SWAP_MS) return;
      lastBeatSend = Date.now();
      send();
    });
    return () => { alive = false; clearTimeout(first); clearInterval(timer); beat(); };
  }, [peerPresent, sendJournal, cfg?.diagnostics]);

  /**
   * While we are going through the relay, the direct road is looked for
   * again, and again.
   *
   * ICE does not go back on its own: once it has chosen a road that
   * works it never reconsiders, not even when a far better one appears
   * - coming back onto wifi the link went on bouncing off the server
   * for ever. A renegotiation gathers the candidates again and has the
   * pairs re-scored: if the direct one is there, it wins on priority.
   *
   * It used to be tried ONCE per link, eight seconds in, on a
   * JavaScript timer. In December the POCO and the Edge, both on wifi,
   * spent nine hours out of twenty-five on the relay: a hole in the
   * wifi of a few seconds moves the link onto the TLS relay - TCP rides
   * out the hole, the direct pair does not - and from there the one try
   * came too early (four out of seven found nothing, the direct road
   * came back by itself twenty to seventy minutes later) or was skipped
   * as late (three out of seven: the app was in the background, where
   * the timer sleeps, and the link stayed on the server five hours).
   * Several gigabytes a week through the server, for nothing.
   *
   * So: tries after RELAY_RETRY_MS, then every ten minutes. The first
   * goes on a timer, as before; all of them also on the heartbeat,
   * which rings with the screen off too. A restart of ICE does not cut
   * anything: the old road carries the voice until the new one is
   * chosen. The count starts again from the first only after a change
   * of network, or after a direct road that held five minutes - a link
   * that keeps falling back is not chased every ten seconds.
   *
   * Both sides count, and both act: the offering side restarts ICE,
   * the other asks it to (why 'relay'). The asking is what makes the
   * tries happen with an older build on the offering side; with both
   * on this one, the offering side lets go of a request arriving within
   * a minute of a restart of its own - same moment, same thing.
   */
  useEffect(() => {
    if (connState !== 'connected') return;
    if (videoStats.path !== 'relay') {
      if (videoStats.path && !directSince.current) directSince.current = Date.now();
      return;
    }
    const now = Date.now();
    if (directSince.current && now - directSince.current >= DIRECT_HELD_MS) relayTries.current = 0;
    directSince.current = 0;
    relayTriedAt.current = now;
    let alive = true;
    const look = (from: 'timer' | 'beat') => {
      if (!alive || !inChannelRef.current || !peerActiveRef.current) return;
      const at = Date.now();
      const wait = RELAY_RETRY_MS[Math.min(relayTries.current, RELAY_RETRY_MS.length - 1)];
      const since = at - relayTriedAt.current;
      if (since < wait) return;
      // A JavaScript timer sleeps while the app is not in front and
      // fires when it comes back: a try landing then is not a search
      // for a better road, it is a "connecting" out of the blue at the
      // very moment the person opens the app to talk. Late, the timer
      // leaves it to the heartbeat.
      if (from === 'timer' && since - wait > 15_000) return;
      relayTries.current += 1;
      relayTriedAt.current = at;
      Journal.mark(`relay-retry:${relayTries.current}:${from}`).catch(() => { /* noop */ });
      rtcLog('going through the relay: looking for a direct road, try', relayTries.current);
      if (politeRef.current) {
        signalingRef.current?.sendSignal({ kind: 'renegotiate', road: true, why: 'relay' });
      } else {
        sessionRef.current?.restartIce();
      }
    };
    const first = setTimeout(() => look('timer'), RELAY_RETRY_MS[0]);
    const beat = Heartbeat.subscribe(() => look('beat'));
    return () => { alive = false; clearTimeout(first); beat(); };
  }, [connState, videoStats.path]);

  // Which profile the interface is REALLY showing: it tells "it did not
  // arrive" from "it arrived but cannot be seen".
  useEffect(() => {
    if (cfg) uiLog('profile shown:', cfg.videoQuality);
  }, [cfg?.videoQuality]);

  /**
   * Somebody opened the app: the leaving of a moment ago does not hold.
   *
   * The activity is the only one who can tell an opening from a bounce
   * of the window - an intent arrives with the first and not with the
   * second - and it arrives before the app is active again, so the net
   * below finds the ground already cleared.
   */
  useEffect(() => AppWindow.onOpened(() => {
    leftByHandAt.current = 0;
    Journal.mark('ui:opened').catch(() => { /* noop */ });
  }), []);

  // Knowing whether we are in the foreground decides whether to show a
  // notification.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      const wasActive = appStateRef.current === 'active';
      appStateRef.current = s;
      if (wasActive !== (s === 'active')) {
        Journal.mark(s === 'active' ? 'ui:front' : `ui:back:${s}`).catch(() => { /* noop */ });
      }
      if (s !== 'active') return;

      Foreground.clearNotification().catch(() => {});
      // InCallManager has just set "keep the screen on" again on its
      // own resume: our word, once more, a moment later.
      if (inChannelRef.current) {
        setTimeout(() => {
          try { InCallManager.setKeepScreenOn(keepScreenRef.current); } catch { /* noop */ }
        }, 300);
      }
      // The fixed line, if the shade is not showing what it should: a
      // write refused while we were in the background, or a service
      // put back on its feet underneath us with the words of before.
      catchUpNoticeRef.current?.();
      // Opening the app again is already saying "I am here": if you had
      // detached, the presence comes back by itself. Whoever wants to
      // stay invisible does not open it. Said to the native side too,
      // where the choice survives a reboot.
      setAvailable(true);
      Foreground.setAvailable(true).catch(() => {});
      closeDetached();
      /**
       * The battery exemption is looked at again, every time.
       *
       * It was asked for once, during setup - but the system, or one of
       * the makers' "optimizers", can quietly take it back, and its
       * loss is the classic way of becoming unreachable without
       * knowing. The check costs one cheap read; the warning is given
       * once per opening of the app, not at every glance.
       */
      Foreground.isBatteryUnrestricted().then((ok: boolean) => {
        if (ok || batteryWarned.current || !signalingRef.current) return;
        batteryWarned.current = true;
        Journal.mark('battery:restricted').catch(() => {});
        Alert.alert(
          t('errors.batteryRestricted'),
          t('errors.batteryRestrictedBody'),
          [
            { text: t('settings.cancel'), style: 'cancel' },
            {
              text: t('errors.batteryRestrictedAction'),
              onPress: () => { Foreground.requestBatteryUnrestricted().catch(() => {}); },
            },
          ],
        );
      }).catch(() => {});
      // Coming back to the foreground there is no sense waiting for the
      // next scheduled attempt: we try again now.
      signalingRef.current?.reconnectNow();
      // And we ask again where the other person is: the phone may have
      // slept for hours, and the countdowns sleep with it. Whoever
      // turns the screen back on looks at that line first, and has to
      // find it fresh, not frozen at how it was before the night.
      if (inChannelRef.current) signalingRef.current?.askPresence();
      // Coming back to the foreground - from the icon or by touching
      // the notification - means wanting to be in the channel: we go
      // back in without asking anything. Only for whoever asked the
      // app to go straight in: with the door as the way the app opens,
      // coming back finds the door too - it used to go in by itself
      // after fifteen seconds and show the door before, and a person
      // who had just left, came back and found the door took it for a
      // failure to get in, pressed what was under it, left for good.
      if (!wasActive && !inChannelRef.current && signalingRef.current) {
        if ((cfgRef.current?.openInto ?? 'door') === 'door') {
          Journal.mark('reentry-skipped:door').catch(() => {});
          return;
        }
        // A net, now, not the rule: whoever opens the app from the
        // icon or the notification has already cleared this above, and
        // what is left here is the one gesture that carries no intent -
        // coming back from the recent apps - which from here looks
        // exactly like the bounce that follows minimizing. Three
        // seconds tell them apart: the bounce is an instant, and
        // finding a hand on the screen takes longer than that. It used
        // to be fifteen, which kept out whoever came back on purpose;
        // whoever lands here finds the door, and one touch opens it.
        if (Date.now() - leftByHandAt.current < 3_000) {
          Journal.mark('reentry-skipped:just-left').catch(() => {});
          return;
        }
        // Opened by the touch of a notification for another connection,
        // the app goes there (see takeOpenedPair, above), and not into
        // its channel: it used to go into this one first, for a second,
        // the camera on, and the other side heard us arrive and leave.
        // The word is read once the take above has asked for it: both
        // run on this same change, in no order to count on.
        const inUse = cfgRef.current?.pair?.id;
        setTimeout(() => {
          (openedAsked.current ?? Promise.resolve(null)).catch(() => null).then((got) => {
            const enter = !!got && got.startsWith('enter:');
            const id = enter ? got!.slice('enter:'.length) : got;
            const elsewhere = !!id && id !== inUse && !!cfgRef.current?.pairs.some((p) => p.id === id);
            // "Enter" on a line of the notification goes in by itself.
            if (enter || elsewhere) {
              Journal.mark(`reentry-skipped:opened-for${enter ? ':enter' : ''}`).catch(() => {});
              return;
            }
            if (inChannelRef.current || appStateRef.current !== 'active') return;
            enterChannelRef.current?.();
          });
        }, 0);
      }
    });
    return () => sub.remove();
  }, []);

  // What this phone can do: asked once, at start-up.
  useEffect(() => {
    Codecs.hasHardwareVp9Encoder().then((v: boolean) => {
      setLocalVp9(!!v);
      sessionRef.current?.setLocalVp9(!!v);
    }).catch(() => {});
  }, []);

  /**
   * We tell the other side when we stop watching, so they can switch
   * their sending off: a video towards a dark screen costs about
   * 300 kB/s to whoever sends it, which on a mobile network is paid
   * for.
   *
   * We do not use AppState: on Android it reports the activity being
   * paused, and in Picture-in-Picture the activity is paused while
   * being perfectly visible.
   */
  useEffect(() => {
    Visibility.get().then((v: boolean) => {
      sessionRef.current?.setLocalWatching(!!v);
    }).catch(() => {});
    return Visibility.subscribe((visible: boolean) => {
      sessionRef.current?.setLocalWatching(visible);
    });
  }, [sessionGen]);

  // --- start-up ------------------------------------------------------------
  /**
   * The screen the app opens on, for the configuration just read: at
   * the start, and when one that could not be read is read at last.
   */
  const openOn = useCallback((c: DuoConfig) => {
    unreadRef.current = c.unread === true;
    // Not read (see loadConfig): not the welcome, which would set the
    // phone up again on top of nothing - the screen that says so, and
    // reads again.
    if (c.unread) {
      setScreen('unread');
      return;
    }
    // Handing over to a new phone, and stopped half way - the app
    // closed, the phone restarted: finishing it is all that is left.
    if (c.handingOver) {
      setHandover({ left: c.handingOver });
      setScreen('handover');
      return;
    }
    // Opened on an invitation or on a pairing code: the welcome,
    // which has them in hand and knocks by itself.
    if (arrivedRef.current) setScreen('welcome');
    // No server yet: the welcome, which asks for the server and
    // for nothing else until the server says what it needs.
    else if (!isServerConfigured(c)) setScreen('welcome');
    // No pair yet: the pairing, if the server has said what we are
    // to it; otherwise the welcome, which knocks and finds out.
    // No pair yet: the settings, where the server is and the two
    // ways to a pair - not the code itself, which opens a room on
    // the server at every start and leaves it there if nobody comes.
    else if (!isPaired(c)) setScreen(opensHere(c) ? 'settings' : 'welcome');
    // The system settings are offered once, as soon as there is a
    // pair: before that there would be no sense explaining them.
    else if (!c.setupShown) setScreen('setup');
    // Opening the app means wanting to be in the channel: no buttons
    // in between. The "waiting" state is for after pressing Leave.
    else setScreen('channel');
  }, []);

  useEffect(() => {
    (async () => {
      // Before the configuration: if it arrived later, the little
      // square would appear where it was born and then jump.
      await loadPipPosition();
      const c = await loadConfig();
      if (c.unread) Journal.mark('config:unread').catch(() => { /* noop */ });
      setCfg(c);
      readOwnDeath();
      openOn(c);
    })();
  }, [openOn]);

  /**
   * The configuration that could not be read, read again: every few
   * seconds while its screen is up, and at once at "Try again". Read,
   * the app opens where it would have at the start.
   */
  const rereading = useRef<Promise<void> | null>(null);
  const readAgain = useCallback((): Promise<void> => {
    if (!rereading.current) {
      rereading.current = (async () => {
        const c = await loadConfig();
        if (c.unread) return;
        Journal.mark('config:read-again').catch(() => { /* noop */ });
        setCfg(c);
        openOn(c);
      })().finally(() => { rereading.current = null; });
    }
    return rereading.current;
  }, [openOn]);
  const [retrying, setRetrying] = useState(false);
  const retryByHand = useCallback(() => {
    setRetrying(true);
    readAgain().finally(() => { setRetrying(false); });
  }, [readAgain]);
  useEffect(() => {
    if (screen !== 'unread') return;
    const timer = setInterval(() => { readAgain(); }, REREAD_MS);
    return () => clearInterval(timer);
  }, [screen, readAgain]);

  /**
   * What, on changing, really forces the connection to be rebuilt.
   *
   * The effect used to depend on the whole of `cfg`: changing the video
   * quality - which is only an encoder parameter - tore signalling and
   * session down and rebuilt them. You saw your own video go off, the
   * other side read "link interrupted", and the preferences closed by
   * themselves because going back into the channel changes screen.
   */
  // The key and the invitation go in the first message to the
  // server: written after the connection was made, they reached it
  // only at the next one, whenever that was - which is how an
  // invitation typed one evening was never used.
  /** the pairs the server has just said are broken, before the saved mark arrives */
  const brokenHeard = useRef(new Set<string>());
  const connKey = cfg
    ? [
        // Not the name: it is said without leaving the room - see the
        // effect below. In here, a new name remade the whole connection,
        // with the sound of entering the channel.
        cfg.serverUrl, cfg.serverKey, cfg.invitation,
        cfg.pair?.id, cfg.pair?.side, cfg.pair?.key,
        // Broken from the other side: the connection closes, and stays so.
        cfg.pair?.brokenByPeer ? 'broken' : '',
      ].join('|')
    : '';

  // My name on the connection in use, said as it changes (Signaling.setName).
  const ownName = cfg?.displayName ?? '';
  useEffect(() => {
    signalingRef.current?.setName(ownName || 'Someone');
  }, [ownName]);

  /**
   * The other person's real name, remembered in the connection.
   *
   * At pairing the name can be missing - it is optional - or be changed
   * later. With several connections in the list it is the only thing
   * that tells them apart: the room's fingerprint means nothing to
   * anybody. It is written only when it really changes, so doing it at
   * every entry costs nothing.
   */
  /**
   * Says which Duetto is on this phone, in the encrypted envelope.
   *
   * Sent when the two find each other, from both sides, so that neither
   * has to ask. It costs a few dozen bytes once per meeting, and it is
   * what lets the warning about different versions be shown while
   * merely waiting - before going in, which is when it is worth
   * something.
   */
  const sayHello = useCallback((diagnostics?: boolean) => {
    // The label, not the bare number: a build on the way to a version
    // calls itself 0.9.14 like the version itself, and the two looked
    // like the same one with different builds.
    signalingRef.current?.sendSignal({
      kind: 'hello', version: VERSION_LABEL, build: BUILD, ...PROTOCOL_SAID,
      // Said by whoever has just changed it: the configuration's
      // reference catches up a moment later, and the hello said the old
      // state - the other side learnt the new one ten seconds on, from
      // the journal.
      diagnostics: diagnostics ?? cfgRef.current?.diagnostics === true,
    });
    // And a request for their diagnostics, if one waits to go: the two
    // have just found each other. See diagnosticsAsk.ts.
    deliverAsk(signalingRef.current, cfgRef.current?.pair?.id).catch(() => { /* noop */ });
  }, []);
  // Turned on or off here: the other side is told, as by the hello.
  const diagnosticsOn = !!cfg?.diagnostics;
  useEffect(() => {
    if (peerPresent) sayHello(diagnosticsOn);
    // And the connections not in use, which say it too: see standby.ts.
    helloStandby(diagnosticsOn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagnosticsOn]);

  /**
   * Asking the other side for their diagnostics, and being asked: see
   * diagnosticsAsk.ts. Our request's state, for the settings; theirs,
   * as a card due on this phone - from any connection, the one in use
   * or one waiting, since diagnostics are the phone's - looked at on
   * opening and whenever the app comes to the front.
   */
  const [askState, setAskState] = useState<AskState | null>(null);
  /** the connection whose request for our diagnostics shows now */
  const [diagAskedBy, setDiagAskedBy] = useState<string | null>(null);
  /** their journal has arrived on this connection, lately: their diagnostics are on */
  const [theirJournal, setTheirJournal] = useState(false);
  const pairIdNow = cfg?.pair?.id;
  useEffect(() => {
    setAskState(null);
    setTheirJournal(false);
    if (!pairIdNow) return;
    ourAsk(pairIdNow).then(setAskState).catch(() => { /* noop */ });
    // Their journal in the last day: see noteTheirJournal.
    theirJournalRecent(pairIdNow).then((r) => { if (r) setTheirJournal(true); }).catch(() => { /* noop */ });
    const look = () => {
      const ids = (cfgRef.current?.pairs ?? []).map((p) => p.id);
      dueAmong(ids).then(setDiagAskedBy).catch(() => { /* noop */ });
    };
    look();
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') look(); });
    const off = onStandbyAsk((id) => setDiagAskedBy(id));
    return () => { sub.remove(); off(); };
  }, [pairIdNow]);
  const peerPresentRef = useRef(peerPresent);
  peerPresentRef.current = peerPresent;
  /**
   * The standing notification's "Call" on the connection in use, while
   * the app holds it: see notificationCall.ts.
   */
  useEffect(() => callerInUse(() => {
    const sig = signalingRef.current;
    if (!sig) return null;
    const hears = sig.connected && peerPresentRef.current;
    if (hears) {
      sig.knock();
      Journal.mark('knock:from-notification').catch(() => {});
    }
    return { sent: hears, who: shownNameRef.current, channel: cfgRef.current?.pair?.label || '' };
  }), []);
  const askDiagnostics = useCallback(() => {
    const id = cfgRef.current?.pair?.id;
    if (!id) return;
    Journal.mark('diagnostics:ask').catch(() => { /* noop */ });
    setAskState('waiting');
    setOurAsk(id, 'waiting')
      .then(() => { if (peerPresentRef.current) return deliverAsk(signalingRef.current, id); })
      .catch(() => { /* noop */ });
  }, []);
  const answerAsk = useCallback((answer: 'on' | 'later' | 'no') => {
    const id = diagAskedByRef.current;
    setDiagAskedBy(null);
    if (!id) return;
    Journal.mark(`diagnostics:answered:${answer}`).catch(() => { /* noop */ });
    if (answer === 'later') laterAskedOfUs(id).catch(() => { /* noop */ });
    else clearAskedOfUs(id).catch(() => { /* noop */ });
    if (answer === 'on') setCfg((prev) => (prev ? saveCfg({ ...prev, diagnostics: true }) : prev));
    // Back the way it came: the connection in use, or the one waiting.
    const msg = { kind: 'diagnosticsAnswer' as const, answer };
    if (id === cfgRef.current?.pair?.id) signalingRef.current?.sendSignal(msg);
    else sendStandby(id, msg);
  }, [saveCfg]);
  const diagAskedByRef = useRef<string | null>(null);
  diagAskedByRef.current = diagAskedBy;
  /** who asks, for the card: the name of that connection's other side */
  const askerName = (c: DuoConfig | null) => {
    if (!diagAskedBy || !c) return '';
    if (diagAskedBy === c.pair?.id) return shownName;
    return peerShown(c.pairs.find((p) => p.id === diagAskedBy)) || '';
  };

  const noteName = useCallback((n: string) => {
    setPeerName(n);
    setCfg((prev) => {
      if (!prev?.pair) return prev;
      const next = rememberPeerName(prev, prev.pair.id, n);
      if (!next) return prev;
      return saveCfg(next);
    });
  }, [saveCfg]);

  // --- the standing connection --------------------------------------------
  // It lives as long as there is a pair: moving from "waiting" to "in
  // the channel" reconnects nothing, it only changes the state declared
  // to the server.
  useEffect(() => {
    /*
     * Handing over: nobody connects from here. The interface holds the
     * phone with nothing in its hands, so that the headless presence
     * does not open a connection of its own either; and the service
     * goes, or its line would promise a presence there is not.
     */
    if (handoverQuiet) {
      interfaceInCharge(thisUi, true);
      stopListening();
      Foreground.stop().catch(() => { /* noop */ });
      quietReached.current?.();
      quietReached.current = null;
      return () => { interfaceInCharge(thisUi, false); };
    }
    if (!cfg || !isPaired(cfg) || !isServerConfigured(cfg) || !available) return;
    // A pair broken from the other side has nobody to knock for: its
    // room is gone, and the knocking went on every few seconds, turned
    // away every time. The card says it and offers to take it away.
    if (cfg.pair?.brokenByPeer) return;
    const pair = cfg.pair!;

    // If the presence was being kept alive by the headless service
    // (after a reboot), the app takes over now: two connections from
    // the same device would push each other out.
    stopListening();
    /**
     * Ours from this very moment, not from when the connection is made.
     *
     * Said only after the permissions were asked, it left a hole: the
     * cleanup of the connection being remade had just said "not ours",
     * and a heartbeat falling in the wait found no connection and no
     * interface in charge - the presence opened its own, the two pushed
     * each other off the server, and the channel was entered once more,
     * with its sound. On the moto, at 16:23:45 on 10 October.
     */
    interfaceInCharge(thisUi, true);
    let cancelled = false;

    (async () => {
      const perms = await requestAllPermissions();
      cameraGranted.current = perms.camera;
      if (!perms.mic) {
        Alert.alert(t('errors.permissionDenied'), t('errors.noMicrophone'));
        setScreen('settings');
        // Listening needs no microphone - only entering the channel
        // does. The headless connection was closed above to make room
        // for ours; without this, refusing the permission silently cost
        // the phone its reachability as well.
        interfaceInCharge(thisUi, false);
        startListening().catch(() => {});
        return;
      }
      if (cancelled) return;

      Foreground.start(noticeTextRef.current, false).catch(() => {});
      // There is a pair and a connection to watch over: the watchdog
      // alarm's net goes up (it may have been lowered while unpaired).
      Foreground.watchdogWanted(true).catch(() => {});

      const sig = new Signaling(
        {
          serverUrl: cfg.serverUrl.trim(),
          serverKey: cfg.serverKey,
          invitation: cfg.invitation,
          room: pair.id,
          displayName: cfg.displayName || 'Someone',
          key: pair.key,
          side: pair.side,
          mode: 'listening',
        },
        {
          // Pushed out by the headless presence, which should not be
          // up while the interface is: the presence is stopped, and
          // the interface takes its place back after a pause that
          // doubles each time - once is a crossing of the two, a
          // second time is something to look at, not to fight.
          onReplaced: () => {
            stopListening();
            if (appStateRef.current !== 'active') return;
            const wait = replacedWait.current;
            replacedWait.current = Math.min(wait * 2, 60_000);
            setTimeout(() => {
              if (signalingRef.current !== sig || sig.connected) return;
              sig.connect();
            }, wait);
          },
          onStatus: (st, detail) => {
            setStatus(st);
            // The server's own word on its way out (see serverRestarting).
            if (st === 'offline' && detail === '1001/server-shutdown') setServerRestarting(true);
            else if (st === 'together' || st === 'alone') setServerRestarting(false);
            if (st === 'offline') signalingWasDown.current = true;
            /**
             * The drops of the link to the server, in the journal.
             *
             * It was the one thing we did not record: what you do, what
             * they do, when the app dies, when they fall - and not when
             * the server disappears for us. It is the hole that cost
             * two days on another front. The code says who closed: 1006
             * a network drop, 1000 an orderly close, 4xxx a refusal
             * from the server.
             *
             * The return is measured from when we were left without,
             * not from the previous step. Looking only at the state
             * before, `server:ok` demanded a direct jump from "offline"
             * to "connected" - but one always passes through "opening",
             * so that line was never written, and the journal could not
             * say when the link had come back. Which is exactly the
             * question the journal exists for.
             */
            if (st === 'offline') {
              if (!noServerSince.current) {
                noServerSince.current = Date.now();
                Journal.mark(`server:down:${detail ?? '?'}`).catch(() => {});
              }
            } else if (st !== 'connecting' && noServerSince.current) {
              const howLong = Math.round((Date.now() - noServerSince.current) / 1000);
              noServerSince.current = 0;
              serverBackAt.current = Date.now();
              Journal.mark(`server:ok:after ${howLong}s`).catch(() => {});
            }
          },

          onJoined: ({
            peerPresent: present, peerActive, peerName: n, turn, stun, owner, opens, reports,
            peerSince: since, peerGone, since: ownSince, available, peerAvailable: theirs, latest,
            serverProtocol, serverProtocolMin,
          }) => {
            setMySince(ownSince || Date.now());
            setMyAvailable(available);
            setPeerAvailable(present ? theirs : 0);
            // Found as they are: the server says since when, and if
            // they are away, whether they said goodbye - a phone that
            // comes back after a restart used to call "unreachable"
            // somebody who had disconnected on purpose.
            setPeerSince(present ? since : peerGone?.at ?? 0);
            if (!present && peerGone) setPeerDetached(peerGone.reason === 'bye');
            setCanInvite(owner);
            setReportsOpen(reports);
            if (latest) setLatestOut(latest);
            const fit = protocolFit(serverProtocol, serverProtocolMin);
            setServerFit(fit);
            if (fit !== 'ok') {
              Journal.mark(`server-protocol:${serverProtocol ?? 1}/${serverProtocolMin ?? 1}:${fit}`)
                .catch(() => { /* noop */ });
            }
            replacedWait.current = 3000;
            setCanAddPair(opens);
            // The word the door gave is kept true by every join: what
            // the pairing screen shows next time hangs on it.
            const role = owner ? 'owner' : opens ? 'member' : 'guest';
            setCfg((prev) => (prev && prev.serverRole !== role
              ? saveCfg({ ...prev, serverRole: role })
              : prev));
            // Finding them connected, whatever they had done before no
            // longer counts.
            if (present) {
              setPeerDetached(false);
              sayHello();
            }
            // The relay is configured by the server: nothing is typed
            // on the phones. The same goes for a STUN of the house, if
            // the operator names one - it comes before the hardcoded
            // public fallback.
            serverTurnRef.current = [stun, turn].filter(Boolean) as any[];
            sessionRef.current?.setServerIceServers(serverTurnRef.current);
            // If we had been left without a server, any offer that went
            // out meanwhile was lost: we start from scratch.
            const afterOutage = signalingWasDown.current;
            signalingWasDown.current = false;
            // Only a real change of network makes looking for a direct
            // road worthwhile: it is the one moment when one that was
            // not there before may have appeared.
            if (afterOutage) relayTries.current = 0;
            // The role CANNOT depend on who comes in first: the
            // connection reattaches at every change of network, and
            // whoever was "first" can find themselves second. Two
            // unlucky reconnections were enough for both to think
            // themselves the offering side, and for the offers to
            // collide.
            //
            // The side of the pairing, on the other hand, is fixed for
            // good and is by construction different on the two phones.
            politeRef.current = pair.side === 'A';
            peerActiveRef.current = peerActive;
            setPeerPresent(present);
            if (n) noteName(n);
            if (peerActive && inChannelRef.current) {
              if (afterOutage) resumeAfterOutage(); else attachPeer();
              /**
               * Started afresh - an update, a restart, another connection
               * just taken up - with no link at all, on the side that
               * cannot offer: the other side is told at once. It used to
               * find out by itself, waiting four seconds to see whether
               * its old link still carried (see onPeerJoined) and more
               * with its app behind: ten seconds to connect at opening.
               */
              if (politeRef.current && !sessionRef.current?.hasPeer()) {
                signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'fresh' });
              }
            }
          },

          onPeerJoined: (n, mode, since, available) => {
            setPeerAvailable(available);
            Journal.mark(`peer-back:${mode === 'active' ? 'channel' : 'waiting'}`)
              .catch(() => { /* noop */ });
            setPeerSince(since);
            setPeerPresent(true);
            setPeerDetached(false);
            noteName(n);
            sayHello();
            // They are back: the wait that was about to forget them is off.
            stopWaiting();
            peerActiveRef.current = mode === 'active';
            forgetLeaveCue();
            if (mode === 'active' && inChannelRef.current) {
              /**
               * The cue only for a return from scratch.
               *
               * Back on the server already in the channel is either a
               * change of network - the link carries on - or an app
               * started afresh. On 16 October the edge left home, from
               * wifi to mobile data, and the entry cue rang here for a
               * conversation that had never stopped. With no link it
               * rings at once; with one, after the wait below, and only
               * if the link has to be made again.
               */
              /**
               * Back on the server is not back from scratch.
               *
               * A change of network brings the other phone back to the
               * server once or twice - the socket again, then the
               * mobile-data lane - and every return used to rebuild the
               * link: two black pictures in two seconds for a link that
               * was carrying, whose road the other side was already
               * changing. Now a return is given four seconds: a link up
               * and packets arriving mean it was only the server, and it
               * is left alone; nothing arriving means they started
               * afresh - an update, a restart - and the link is made
               * again. Two returns close together are one.
               */
              if (peerBackTimer.current) clearTimeout(peerBackTimer.current);
              if (!sessionRef.current?.hasPeer()) {
                cue('cue_enter');
                attachPeer(true, 'peer-back-no-link');
                /*
                 * The side that cannot offer asks for it, as at its own
                 * start ("fresh"): the other may believe it offered
                 * already. On 22 October the edge's offer left a second
                 * before its server dropped, and was lost; back two
                 * seconds later, it waited for an answer, the POCO for
                 * an offer, and twenty seconds went by.
                 */
                if (politeRef.current) {
                  signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'peer-back-no-link' });
                }
                return;
              }
              /*
               * The link of the moment of the return. Made again since -
               * they asked for it, starting afresh - the return has had
               * its answer. On 27 October the edge's timer, frozen with
               * its app behind, went off five minutes late, when the app
               * came forward: it found the link made a second after the
               * return, and rebuilt it.
               */
              const sessAtReturn = sessionRef.current;
              const linkAtReturn = sessAtReturn?.linkGeneration();
              peerBackTimer.current = setTimeout(async () => {
                peerBackTimer.current = null;
                if (!inChannelRef.current || !peerActiveRef.current) return;
                const sess = sessionRef.current;
                if (sess !== sessAtReturn || sess?.linkGeneration() !== linkAtReturn) {
                  Journal.mark('peer-back:answered').catch(() => { /* noop */ });
                  return;
                }
                // Asked of the link itself, now: with the app behind the
                // sampled counters are ten seconds old and the timer
                // itself can fire late - a link carrying audio was
                // rebuilt 45 seconds after the return it answered.
                if (sess?.hasPeer() && await sess.mediaFlowingNow()) {
                  Journal.mark('peer-back:link-kept').catch(() => { /* noop */ });
                  return;
                }
                /*
                 * Nothing arriving, and nothing to arrive: their voice
                 * paused because we are not listening, or their
                 * microphone off, or a call of theirs, and no picture
                 * of theirs. Silence then says nothing of the link -
                 * on 27 October the edge, its listening off, rebuilt a
                 * link that was fine. Its state says it instead.
                 */
                const them = peerStateRef.current;
                const voiceDue = them.audio === true && them.busy !== true && !outputMutedRef.current;
                if (sess?.hasPeer() && !voiceDue && them.video !== true
                  && sess.linkState() === 'connected') {
                  Journal.mark('peer-back:link-kept:quiet').catch(() => { /* noop */ });
                  return;
                }
                if (!inChannelRef.current || !peerActiveRef.current) return;
                if (sessionRef.current !== sess) return;
                cue('cue_enter');
                attachPeer(true, 'peer-back');
              }, PEER_BACK_WAIT_MS);
            }
          },

          onPeerLeft: (why, at) => {
            setPeerSince(at);
            setPeerAvailable(0);
            // Into the journal, because it is the question one asks
            // afterwards: "they disappeared - did they close it or did
            // they drop?". The notification says it on the spot to
            // whoever is watching; this line says it to whoever reads
            // tomorrow with a cable, and it sits on the phone over
            // here, so it can be read without waiting for any exchange.
            Journal.mark(`peer-gone:${why}`).catch(() => { /* noop */ });
            // Gone for good - they said so - is a sound; a drop is not,
            // they may be back in a moment.
            if (why === 'bye') {
              // The leaving that came a moment before is part of this
              // one: only the going out for good is heard.
              forgetLeaveCue();
              if (inChannelRef.current) cue('cue_detach');
            }
            peerStateHeard.current = false;
            setPeerPresent(false);
            setPeerSeen(false);
            setPeerDetached(why === 'bye');
            peerActiveRef.current = false;
            sessionRef.current?.detachPeer();
            // If they said goodbye they really left; if they dropped,
            // their seat is kept for a few seconds, which is how long a
            // change of network takes.
            forgetPeer(why === 'bye');
            setConnState('new');
            connStateRef.current = 'new';
          },

          /**
           * The answer to "are they still there?".
           *
           * Usually it confirms what was already known. When it does
           * not - they turn out to be in the channel and we had not
           * noticed - it means an announcement was lost, and this is
           * the chance to catch up instead of sitting in front of a
           * waiting screen while they wait for us.
           */
          onPresence: ({
            peerPresent: present, peerActive, peerName: n, peerSince: since, peerGone,
            peerAvailable: theirs,
          }) => {
            setPeerAvailable(present ? theirs : 0);
            // An older server says no moment: then what we know stays.
            const moment = present ? since : peerGone?.at ?? 0;
            if (moment) setPeerSince(moment);
            if (!present && peerGone) setPeerDetached(peerGone.reason === 'bye');
            // The server has answered: whatever doubt we had about the
            // socket, it is alive. It goes for the probe after a change
            // of network, for the heartbeat's own, and for the
            // emergency lane's, which reads the time below.
            watchdog.current?.noteAnswer();
            lastPresenceAt.current = Date.now();
            setPeerPresent(present);
            if (present) {
              setPeerDetached(false);
              sayHello();
            }
            if (n) noteName(n);
            peerActiveRef.current = peerActive;
            if (peerActive) {
              stopWaiting();
              setStatus('together');
              if (inChannelRef.current) attachPeer();
            } else if (present) {
              // The other way round too: "in the channel" remembered
              // from before, while the server says they are merely
              // listening, kept a phone at "establishing the link" for
              // an offer nobody was going to make.
              setStatus('alone');
              sessionRef.current?.detachPeer();
            }
          },

          onModeSince: (since) => { if (since) setMySince(since); },

          // A new name of theirs, without them leaving the room.
          onPeerName: (n) => noteName(n),

          onPeerMode: (mode, n, since) => {
            setPeerSince(since);
            if (n) noteName(n);
            peerActiveRef.current = mode === 'active';
            forgetLeaveCue();
            if (mode === 'active') {
              if (inChannelRef.current) cue('cue_enter');
            } else {
              // A moment's wait: going out for good arrives as "waiting"
              // and, within the same second, the goodbye. Played at once,
              // the first cue was cut by the second - half an arpeggio,
              // then another.
              leaveCueDue.current = setTimeout(() => {
                leaveCueDue.current = null;
                if (inChannelRef.current) cue('cue_leave');
              }, LEAVE_CUE_WAIT_MS);
            }
            if (mode === 'active') {
              stopWaiting();
              if (inChannelRef.current) attachPeer();
            } else {
              peerStateHeard.current = false;
              sessionRef.current?.detachPeer();
              // A deliberate exit: they pressed Leave and went back to waiting.
              forgetPeer(true);
              setConnState('new');
              connStateRef.current = 'new';
            }
          },

          onNotify: (reason, n, at) => {
            Journal.mark(reason === 'knock' ? 'peer-knocks' : 'peer-enters').catch(() => {});
            noteName(n);
            setKnockPending(false);
            // The name is optional: without one we avoid writing
            // "Someone".
            // The name as chosen on this phone, not as it travels.
            const who = peerShown(cfgRef.current?.pair, n);
            // The channel is named inside the sentence, with one
            // connection too: which of them is calling is half the
            // news, and one may not remember which one one is in.
            const channel = channelRef.current;

            if (reason === 'knock') {
              // An explicit call always goes through, even with the app
              // open: whoever knocks does it precisely because the
              // other one is not answering, and the phone may be lying
              // lit on a table with nobody in front of it.
              const words = () => news.called(who, channel, at);
              // In front with the screen on, the middle of the screen
              // says it: the sound and buzz alone, the notification held
              // back for a call nobody saw (see heldNote).
              if (inFront(AppState.currentState)) {
                Journal.mark('call-alert:front').catch(() => { /* noop */ });
                Foreground.ringFor().catch(() => { /* noop */ });
                showCallAlert(words(), undefined, { words, pairId: '' });
                return;
              }
              Foreground.notify('', words()).catch(() => {});
              alertSaid(words);
              // And in the middle of the screen, for half a minute: in a
              // noisy room the sound and the shade go unnoticed.
              showCallAlert(words());
              // The vibration is no longer done here: it lives in the
              // notification channel, together with the sound, because
              // that is where they can be adjusted - and because
              // vibrating ourselves as well, with the channel's
              // vibration on, would be felt twice.
              return;
            }

            // Their arrival, on the other hand, is plain to see in the
            // foreground: notifying it would be noise.
            if (appStateRef.current !== 'active') {
              // Heard, then gone: the standing notification says it too.
              Foreground.notifyBrief('', news.inChannel(who, channel, at), ENTRY_ALERT_MS).catch(() => {});
              alertSaid(() => news.inChannel(who, channel, at));
            }
          },

          onSignal: async (msg) => {
            /**
             * First what has nothing to do with the connection.
             *
             * Below there is a session to hand the message to, and
             * without one there is nothing to do - one is not in the
             * channel. But four of these messages have never needed it:
             * a journal to file away, a death to tell, a sound to play,
             * a window taken apart. Sitting after that guard, they were
             * dropped in silence at exactly the moment they matter -
             * with the other person merely waiting, which is where a
             * sound is sent to get somebody up from their chair.
             */
            // Which Duetto they have: it arrives as soon as you find
            // each other, waiting or not.
            if (msg.kind === 'hello') {
              setPeerState((prev) => ({
                ...prev,
                version: msg.version,
                build: msg.build,
                protocol: msg.protocol,
                protocolMin: msg.protocolMin,
                diagnostics: typeof msg.diagnostics === 'boolean' ? msg.diagnostics : undefined,
              }));
              // On already: nothing left to ask for.
              const id = cfgRef.current?.pair?.id;
              if (msg.diagnostics === true && id) {
                setOurAsk(id, null).catch(() => { /* noop */ });
                setAskState(null);
              }
              return;
            }

            // Asked for our diagnostics: see diagnosticsAsk.ts. Said
            // received at once; the card answers the rest.
            if (msg.kind === 'askDiagnostics') {
              const id = cfgRef.current?.pair?.id;
              if (!id) return;
              Journal.mark('diagnostics:asked').catch(() => {});
              if (cfgRef.current?.diagnostics) {
                signalingRef.current?.sendSignal({ kind: 'diagnosticsAnswer', answer: 'already' });
                return;
              }
              signalingRef.current?.sendSignal({ kind: 'diagnosticsAnswer', answer: 'received' });
              noteAskedOfUs(id).then(() => setDiagAskedBy(id)).catch(() => {});
              if (appStateRef.current !== 'active') {
                Foreground.note('', saidOfThem('diagAsk.note', shownNameRef.current)).catch(() => {});
              }
              return;
            }
            // Their answer to ours.
            if (msg.kind === 'diagnosticsAnswer') {
              const id = cfgRef.current?.pair?.id;
              if (!id) return;
              Journal.mark(`diagnostics:answer:${msg.answer}`).catch(() => {});
              // On: known at once, not at their next hello.
              if (msg.answer === 'on' || msg.answer === 'already') {
                setPeerState((prev) => ({ ...prev, diagnostics: true }));
              }
              answerHeard(id, msg.answer).then((st) => {
                setAskState(st);
                if (st === 'on') setNotice(saidOfThem('diagAsk.turnedOn', shownNameRef.current));
                if (st === 'no') setNotice(saidOfThem('diagAsk.refused', shownNameRef.current));
              }).catch(() => {});
              return;
            }

            // "I did not leave, the app was closed on me."
            if (msg.kind === 'tornDown') {
              const by = msg.how === 'recents' ? 'recents' : 'phone';
              setPeerTornDown(true);
              setPeerTornDownBy(by);
              Journal.mark(by === 'recents' ? 'peer-torn-down:recents' : 'peer-torn-down').catch(() => {});
              return;
            }

            // They died and are back now: say it, without sounding
            // anything. It is news, not a call.
            if (msg.kind === 'death') {
              // This story already contains the return: the generic
              // announcement is no longer needed.
              forgetReturn();
              const story = deathStory(
                Number(msg.when), String(msg.cause), shownNameRef.current,
                Number(msg.back) || 0, channelRef.current,
              );
              Foreground.note('', story).catch(() => {});
              setNotice(story);
              Journal.mark(`peer-death:${msg.cause}`).catch(() => {});
              return;
            }

            // A sound to wake us: this phone plays it, loud, from the
            // alarm volume. It can only come from the one person this
            // phone is paired with, in the channel or waiting.
            if (msg.kind === 'alarm') {
              // As loud as this connection's calls were asked to sound.
              Alarm.play(soundName(String(msg.sound ?? '')), false, 0,
                ALERT_GAIN[cfgRef.current?.alertLevel ?? 'full'] ?? 1).catch(() => {});
              Journal.mark(`alarm:${msg.sound}`).catch(() => {});
              // Outside the channel it also says who it is: a rooster
              // going off on a phone lying on a table, with nothing on
              // the screen, is a riddle. It is the same case as a call
              // - somebody wants you - and it gets the same words.
              const callerName = shownNameRef.current;
              const callChannel = channelRef.current;
              const calledAt = Number((msg as any).at) || Date.now();
              const sound = alarmLabel(String(msg.sound ?? ''));
              const said = news.called(callerName, callChannel, calledAt, sound);
              // Silent: the sound itself is the call, and the
              // notification's own on top of it made two at once, on two
              // different volumes. It still buzzes as chosen.
              const words = () => news.called(callerName, callChannel, calledAt, sound);
              const front = inFront(AppState.currentState);
              if (!inChannelRef.current && !front) {
                Foreground.notifyFor('', said, '', { sound: 'none' }).catch(() => { /* noop */ });
                alertSaid(words);
              }
              // In the middle of the screen, in the channel too: the
              // sound may be drowned by the room. In front, the
              // notification waits for it to go unseen (see heldNote).
              showCallAlert(said, undefined,
                !inChannelRef.current && front ? { words, pairId: '' } : undefined);
              return;
            }

            // The other phone's journal of what it consumed, which ends
            // up in a file beside ours: so that connecting ONE phone
            // gives you both. It travels in the encrypted envelope like
            // everything else: the server forwards it without being able
            // to read it.
            if (msg.kind === 'journal') {
              Journal.appendOther(String(msg.text ?? ''), journalKeyRef.current)
                .catch(() => {});
              // Sent only with their diagnostics on: the proof of it an
              // older app gives, whose hello does not say.
              setTheirJournal(true);
              noteTheirJournal(cfgRef.current?.pair?.id);
              return;
            }

            const sess = sessionRef.current;
            if (!sess) return;
            // They have been left without a connection and ask us to
            // make the offer again: it is up to us, the offering side.
            // Sent by the builds that rebuilt the link on a stuck
            // estimate; nothing to do with it now.
            if (msg.kind === 'netChanged') return;
            if (msg.kind === 'renegotiate') {
              if (politeRef.current || !inChannelRef.current) return;
              // A change of road does not demolish anything: the voice
              // keeps going while the new road is tried.
              // "Started afresh" finding a link built a moment ago - for
              // the very return it announces - is already answered.
              if (msg.why === 'fresh' && (sessionRef.current?.linkAge() ?? Infinity) < 3000) return;
              if (msg.road) {
                // Asked to leave the relay a moment after doing it of our
                // own accord: the same try twice. See the relay effect.
                if (msg.why === 'relay' && (sessionRef.current?.iceRestartAge() ?? Infinity) < 60_000) return;
                sessionRef.current?.restartIce();
              } else if (msg.offer) {
                const done = await sessionRef.current?.offerAgain(msg.why ?? '?').catch(() => false);
                if (!done) attachPeer(true, `asked:${msg.why ?? '?'}`);
              } else attachPeer(true, `asked:${msg.why ?? '?'}`);
              return;
            }
            // They changed the quality: it holds for both, so that one
            // does not end up with two different settings without
            // knowing which of them is on screen. It is not sent back:
            // that would bounce for ever.
            if (msg.kind === 'quality') {
              applyQuality(msg.value as DuoConfig['videoQuality'], false, Number(msg.at) || 0);
              return;
            }
            // Like the resolution: it holds for both, and whoever
            // receives it does not send it back.
            if (msg.kind === 'shortPackets') {
              applyShortPackets(msg.on, false, msg.permanent === true, Number(msg.at) || 0);
              return;
            }
            if (msg.kind === 'audio') {
              applyAudio(msg.richer, false, Number(msg.at) || 0);
              return;
            }
            // They made their link from scratch while ours is the old
            // one: ours goes too, and a new one - with a fresh
            // microphone track - receives their offer. See
            // fromNewPeerConnection.
            if (msg.kind === 'desc' && msg.type === 'offer' && inChannelRef.current
                && sess.fromNewPeerConnection(msg.sdp)) {
              Journal.mark('link:rebuilt-for-peer').catch(() => { /* noop */ });
              sess.detachPeer();
            }
            // If they rebuilt before us, their offer arrives when we
            // still have nothing to receive it with and would be thrown
            // away: first we get ready, then we deal with it.
            if (!sess.hasPeer() && inChannelRef.current && peerActiveRef.current) {
              try { await sess.attachPeer(politeRef.current); } catch { /* noop */ }
            }
            sess.onSignal(msg);
          },

          onReportResult: (ok, error, url) => {
            reportPending.current?.({ ok, error, url });
          },
          onInviteNoteResult: (ok, error, url) => {
            invitePending.current?.({ ok, error, url });
          },
          onKnockResult: (ok, _error) => {
            if (ok) {
              // Only a confirmation on screen: the button stays
              // pressable, because insisting is exactly what one wants
              // to do when the first call got no answer.
              setKnockPending(true);
              setTimeout(() => setKnockPending(false), 2000);
            }
            // No little window when the server answers "not there":
            // the button is already dim and unpressable when their
            // phone is not connected, so either you never got here, or
            // they have just dropped - and for that there is already
            // the line saying how they are, without stopping whatever
            // one was doing.
          },

          // The other side broke this pair: it cannot work any more,
          // and the screen must stop saying "waiting" for somebody who
          // is not coming.
          onPeerNewPhone: (room, day) => peerNewPhoneRef.current?.(room, day),
          onPairBroken: (room) => {
            // The room named, when it is: one may be told of a pair
            // other than the one in use, from another room.
            const id = room || cfgRef.current?.pair?.id;
            const pair = cfgRef.current?.pairs.find((p) => p.id === id);
            if (!id || !pair || pair.brokenByPeer || brokenHeard.current.has(id)) return;
            brokenHeard.current.add(id);
            Journal.mark(`pair-broken:${pair.peerName || id.slice(0, 8)}`).catch(() => { /* noop */ });
            setCfg((prev) => (prev ? saveCfg(markPairBroken(prev, id)) : prev));
            // In the channel of that very pair: out of it. There is
            // nobody to wait for there, and staying in would keep the
            // microphone open for nobody.
            if (id === cfgRef.current?.pair?.id && inChannelRef.current) {
              leaveChannelRef.current?.();
            }
            // Said out loud, with the choice: a line under the card was
            // easy to miss, and a pair that cannot work is worth a
            // decision.
            const who = pairName(pair) || t('channel.theOther');
            Alert.alert(
              t('channel.pairBrokenTitle', { who }),
              t('channel.pairBrokenAsk', { who }),
              [
                { text: t('channel.pairBrokenKeep'), style: 'cancel' },
                { text: t('channel.pairBrokenRemove'), style: 'destructive',
                  onPress: () => onForgetPairRef.current?.(id) },
              ],
            );
          },
          // Taken off the list by the owner: what this phone is here
          // has changed, and the buttons hang on it. Out of the channel
          // and to the welcome, which knocks and finds out. Or this
          // phone was the owner, and another took its place with the
          // key: said in those words, since it may not have been us.
          onRemoved: (why) => {
            // This phone's own doing: its place went to a new phone, and
            // the hand-over's screen says what is happening.
            if (why === 'handed-over') {
              Journal.mark('removed-from-server:handed-over').catch(() => { /* noop */ });
              return;
            }
            Journal.mark(why === 'new-owner' ? 'removed-from-server:new-owner' : 'removed-from-server')
              .catch(() => { /* noop */ });
            const server = displayServer(cfgRef.current?.serverUrl || '');
            setCfg((prev) => (prev ? saveCfg({ ...prev, serverRole: 'stranger' }) : prev));
            leaveChannelRef.current?.();
            setScreen('welcome');
            if (why === 'new-owner') Alert.alert(t('errors.newOwner'), t('errors.newOwnerBody', { server }));
            else Alert.alert(t('errors.removed'), t('errors.removedBody', { server }));
          },
          onMemberLeft: (name) => {
            Journal.mark(`member-left:${name}`).catch(() => { /* noop */ });
            Alert.alert(
              t('errors.memberLeft', { who: name }),
              t('errors.memberLeftBody', { who: name, server: displayServer(cfgRef.current?.serverUrl || '') }),
            );
          },
          onPeople: (list, waiting) => {
            setPeople(list);
            setInvitations(waiting);
            // Rooms of ours the server still keeps and this phone no
            // longer has a pair for: broken here, never told there. The
            // list that comes back after has them gone.
            const me = list.find((p) => p.you);
            const pairs = cfgRef.current?.pairs ?? [];
            const codesWaiting = cfgRef.current?.pending ?? [];
            for (const r of me?.theirs ?? []) {
              // A room with no pair yet may be a code that waits: it
              // is the server's to keep until its day is out.
              if (codesWaiting.some((p) => p.id === r.room)) continue;
              if (r.room && !pairs.some((p) => p.id === r.room) && !forgottenRooms.current.has(r.room)) {
                forgottenRooms.current.add(r.room);
                sig.forgetRoom(r.room);
              }
            }
          },
          onInvited: () => {
            // The list follows on its own: the server sends it right
            // after, with this invitation already in it.
            setInviteAnswer({ ok: true, at: Date.now() });
          },
          // The letter of somebody who opened a link of ours: the
          // pair is made from it, here and now, as if they had been
          // in the room. See PendingPair.
          onMail: (items) => {
            for (const item of items) {
              const p = cfgRef.current?.pending?.find((x) => x.id === item.room);
              if (!p || item.payload.kind !== 'pubkey') continue;
              const made = pairFromLetter(p, item.payload.pub, item.payload.name, 'A', item.payload.proof);
              // A link's secret and no proof: not who opened our link.
              if (!made) { Journal.mark('pairing:letter-refused').catch(() => { /* noop */ }); continue; }
              Journal.mark('paired:by-letter').catch(() => { /* noop */ });
              onPaired(made);
              sayPaired(item.payload.name);
            }
          },

          onError: (code, reason) => {
            if (code === 'room-full' || code === 'replaced') {
              // Nearly always transient: the previous connection has
              // not been declared dead yet, or the phone reattached
              // somewhere else. The automatic reattachment takes care
              // of it: a notice here would be pure alarmism.
            }
            else if (code === 'decrypt-failed') {
              Alert.alert(t('errors.differentKeys'), t('errors.differentKeysBody'));
            }
            // An invitation under a name somebody has already: said in
            // the settings, under the name, which stays there to change.
            else if (code === 'name-taken') {
              setInviteAnswer({ ok: false, at: Date.now() });
            }
            // The server does not know us: it is not a fault of the
            // pair, and trying again would change nothing until
            // somebody writes the key down.
            else if (code === 'not-allowed') {
              // The server says why, when it can: a stranger is not
              // somebody with the wrong key, and an invitation that did
              // not work is not a missing one.
              if (reason === 'stranger') {
                // And the word is kept true: the buttons hang on it.
                setCfg((prev) => (prev && prev.serverRole !== 'stranger'
                  ? saveCfg({ ...prev, serverRole: 'stranger' }) : prev));
                // Said once: the connection tries again on its own, and
                // the same alert every twenty seconds is a nuisance, not
                // news. The pair is marked as broken from the other
                // side - a guest turned away is a guest whose room is
                // gone - which is the card that says so and offers to
                // take it away.
                const id = cfgRef.current?.pair?.id;
                const pair = cfgRef.current?.pairs.find((p) => p.id === id);
                // Not when the server has just said the pair is broken:
                // the refusal that follows is the same news, already told.
                if (id && pair && !pair.brokenByPeer && !brokenHeard.current.has(id)) {
                  Journal.mark(`stranger:${id.slice(0, 8)}`).catch(() => { /* noop */ });
                  setCfg((prev) => (prev ? saveCfg(markPairBroken(prev, id)) : prev));
                  Alert.alert(t('errors.stranger'), t('errors.strangerBody'));
                }
              } else if (reason === 'bad-invite') {
                Alert.alert(t('errors.badInvite'), t('errors.badInviteBody'));
              } else if (reason === 'taken-room') {
                // Somebody else's room, with both seats spoken for: a
                // pairing code typed wrong, or a code of the past.
                Alert.alert(t('errors.takenRoom'), t('errors.takenRoomBody'));
              } else {
                Alert.alert(t('errors.notAllowed'), t('errors.notAllowedBody'));
              }
            }
          },
        },
      );

      signalingRef.current = sig;
      // From here on the connection is ours: the listening without an
      // interface must know, or it would open a second one that would
      // push this one out.
      interfaceInCharge(thisUi, true);
      sig.connect();

      // Automatic entry, if asked for. setMode updates the declared
      // state even before the WebSocket is open, and the join that
      // follows carries it already right: there is no need to wait for
      // the connection. With the door instead, the card with Enter is
      // what one sees, and one touch opens it.
      // Or asked by the button of a call from this connection, when it
      // was not the one in use: "go to them" means into the channel.
      // Or by the way back to a connection left, as one was there.
      const asked = enterOnConnect.current;
      enterOnConnect.current = null;
      if (!cancelled && (asked ?? (cfgRef.current?.openInto ?? 'door') === 'channel')) await enterChannel();
    })();

    return () => {
      cancelled = true;
      sessionRef.current?.leaveChannel();
      sessionRef.current = null;
      // We say goodbye only if we are really leaving, that is if
      // somebody chose to become unavailable or broke up the pair.
      // All the other teardowns are hand-overs, and the other person
      // must not read "they went offline" for a connection that is
      // being remade.
      interfaceInCharge(thisUi, false);
      const goodbye = sayGoodbye.current;
      sayGoodbye.current = false;
      signalingRef.current?.close(goodbye);
      signalingRef.current = null;
      /**
       * The service stops ONLY if we are really leaving.
       *
       * It used to stop at every teardown, and that includes the case
       * where the user swipes the app out of the recents: there React
       * Native tears everything down, this line switched the service
       * off, and from that moment the process was an empty shell
       * waiting to be recycled. It shows plainly in the journal -
       * "exit", and a quarter of an hour later the death - and it was
       * the fault that remained after removing the shortcut from the
       * recents inside the service itself: there were two shortcuts,
       * and I had removed only one.
       */
      if (stopService.current) {
        stopService.current = false;
        Foreground.stop().catch(() => {});
      } else if (inChannelRef.current && !anotherInside(thisUi)) {
        // Torn down while still in the channel (a change of pair): the
        // service stays for the next connection, the wake lock does not.
        Foreground.setInChannel(false).catch(() => {});
      }
      closeLane('torn-down');
      stopCallAudio();
      if (!anotherInside(thisUi)) Audio.claimVolumeKeys(false).catch(() => {});
      nowInside(thisUi, false);
    };
    // attachPeer is stable: it only uses refs. `cfg` is read from the
    // closure but is not a dependency: only connKey must redo it all.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connKey, available, handoverQuiet]);

  const absenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopWaiting = useCallback(() => {
    if (absenceTimer.current) {
      clearTimeout(absenceTimer.current);
      absenceTimer.current = null;
    }
  }, []);

  /**
   * They are gone: their microphone and camera are nobody's any more.
   *
   * As long as that state stays on, the big place keeps waiting for a
   * video that will not come: that is what kept one's own video small
   * after the other person had left.
   *
   * @param now true if they left, false if the network dropped
   */
  const forgetPeer = useCallback((now: boolean) => {
    stopWaiting();
    const clear = () => {
      // Which Duetto they have stays: leaving the channel does not
      // change it, an update says a new hello, and only another
      // connection forgets it (resetPeerMemory). Wiped here, the line
      // about different versions went out while they waited.
      setPeerState((prev) => ({ audio: true, video: false, version: prev.version, build: prev.build }));
      // "I have seen them" as well: without it, it stayed true while
      // their state was empty, and since an old Duetto is recognised
      // precisely by not declaring its version, once out of the channel
      // they were credited with an old version they never had.
      setPeerSeen(false);
    };
    if (now) { clear(); return; }
    absenceTimer.current = setTimeout(() => {
      absenceTimer.current = null;
      clear();
    }, RETURN_WAIT_MS);
  }, [stopWaiting]);

  useEffect(() => stopWaiting, [stopWaiting]);

  /**
   * Makes sure a live direct connection exists, when we are both in the
   * channel.
   *
   * `force` is for when they have just reconnected: their connection is
   * new by definition, so ours has to be remade anyway, even if from
   * our side it still looked good.
   *
   * Without this, after a network outage a dead connection stayed up
   * and nothing was seen any more until the app was closed: the code
   * found a connection already there and did nothing.
   */
  const attachPeer = useCallback(async (force = false, why?: string) => {
    const sig = signalingRef.current;
    const s = sessionRef.current;
    if (!sig || !s) return;
    // Every forced rebuild says who asked for it: one at 08:45, on a
    // settled wifi, could not be told apart from the others.
    if (force) {
      Journal.mark(`link:rebuild:${why ?? '?'}`).catch(() => { /* noop */ });
      s.detachPeer();
      /*
       * The link thrown away: its state goes with it. Only the link in
       * use tells its states, and the one thrown away says nothing on
       * its way out: the state stayed the old one's. On 22 October the
       * edge rebuilt a connected link, its offer was lost when its
       * server dropped a second later, and the six seconds' net after
       * the server's return found "connected" and stood down: twenty
       * seconds with no link, until the stalled one was noticed.
       */
      setConnState('new');
      connStateRef.current = 'new';
    } else if (!s.isPeerHealthy()) {
      const st = s.linkState();
      // Disconnected is a road being changed, not a death: a word from
      // the server arriving in those seconds demolished a link that was
      // mending - a black picture at 08:54:53. Its own ladder rebuilds
      // it if it does not come back.
      if (st === 'disconnected') return;
      if (st) Journal.mark(`link:rebuild:unhealthy:${st}`).catch(() => { /* noop */ });
      s.detachPeer();
      setConnState('new');
      connStateRef.current = 'new';
    }

    // The answering side rebuilds nothing on its own initiative: it
    // waits for the offer, which will bring the connection to life at
    // the right moment (see onSignal). Rebuilding at once would mean
    // demolishing, an instant later, precisely the one the incoming
    // offer is creating: that is how three rebuilds in two seconds were
    // born.
    if (politeRef.current) return;

    try {
      await s.attachPeer(politeRef.current);
      s.broadcastState();
    } catch (e: any) {
      // The microphone is opened in here now too, and it can be denied
      // (permission revoked while the app was open). It used to be an
      // impossible error that could be ignored: now, if we keep quiet,
      // the other person comes in and nothing connects, with nothing to
      // explain it.
      rtcLog('attachPeer failed:', String(e?.message ?? e));
      // Only if the microphone was the one missing. The other failures
      // of attachPeer happen during reconnections and sort themselves
      // out: a notice at every attempt would be noise, and would cover
      // this one.
      if (!s.hasMic()) Alert.alert(t('errors.micError'), String(e?.message ?? e));
    }
  }, []);

  /**
   * The network is back: ICE is restarted, everything is not rebuilt.
   *
   * Rebuilding destroys the other person's track, and with it the
   * surface that was drawing it: hence the black screen at every change
   * of network. Restarting ICE, instead, leaves decoder and surface
   * standing and the picture holds still on the last frame until the
   * packets resume - which is what the other apps are seen to do.
   *
   * The rebuild stays as a safety net: if after six seconds we are not
   * connected, it is demolished and made again. It used to be the main
   * road, because an offer sent while the server was unreachable is
   * lost; but here the server has just come back, and the offer leaves
   * now.
   */
  const resumeAfterOutage = useCallback(() => {
    const s = sessionRef.current;
    if (!s || !s.hasPeer()) { attachPeer(true, 'outage-no-link'); return; }

    rtcLog('network back: restarting ICE without rebuilding');
    // A change of road, said as such: asked without the word, the other
    // side rebuilt the whole link - a black picture at every return of
    // the server, the very thing this restart is here to spare.
    if (politeRef.current) signalingRef.current?.sendSignal({ kind: 'renegotiate', road: true, why: 'outage' });
    else s.restartIce();

    clearRecovery();
    recoveryBegunAt.current = Date.now();
    hardTimer.current = setTimeout(() => {
      if (connStateRef.current === 'connected') return;
      if (!inChannelRef.current || !peerActiveRef.current) return;
      rtcLog('the restart was not enough: rebuilding');
      attachPeer(true, 'outage-restart-failed');
    }, 6000);
  }, [attachPeer, clearRecovery]);

  // --- coming into the channel and going out ------------------------------
  /**
   * @param renew the session renewed in place, inside a channel we never
   *   left: what it carried is passed on, and nothing of the entering is
   *   done again - no call, no cue, no word to the server.
   */
  const enterChannel = useCallback(async (renew?: {
    audio: boolean; video: boolean; front: boolean; hushed: boolean;
  }) => {
    const sig = signalingRef.current;
    if (!sig || !cfg) return;
    // The video button waits until it is known whether the camera comes
    // back on by itself - and if it does, until it is on (see
    // videoSettling).
    if (!renew) settleVideo(true);

    /**
     * Coming in, the first state from the other says how things stand,
     * not what changed: no cue for it. The rule held only when THEY came
     * in; coming back ourselves, their first state was set against the
     * one remembered from before - or against nothing, after a move from
     * another channel - and every difference rang: the camera turning,
     * the microphone, one cutting the other.
     */
    peerStateHeard.current = false;

    if (!sessionRef.current) {
      // A camera left hanging by the session before is not this one's:
      // its word, late, is not listened to.
      setCameraBusy(false);
      let session: ChannelSession | null = null;
      session = new ChannelSession(cfg, sig, {
        onCameraBusy: (busy) => {
          if (session && sessionRef.current === session) setCameraBusy(busy);
        },
        onLocalStream: (st) => {
          setLocalStream(st);
          setLocalVideoKey(st?.getVideoTracks()[0]?.id ?? '');
          // The proportions are read again at every change of our own
          // picture, not only when the video is switched on: changing
          // profile reopens the camera inside the session, without
          // coming through here, and the little square kept the old
          // shape.
          setLocalAspect(sessionRef.current?.getLocalVideoAspect());
        },
        onRemoteStream: setRemoteStream,
        onConnectionState: (st) => {
          setConnState(st);
          connStateRef.current = st;
          // Written down: a link that stays "connecting" for half a
          // minute has to be readable the day after.
          Journal.mark(`link:${st}`).catch(() => { /* noop */ });

          if (st !== 'connecting' && connectingTimer.current) {
            clearTimeout(connectingTimer.current);
            connectingTimer.current = null;
          }
          // Stuck "connecting": made again once, by the side that offers
          // - asked of it, from the side that answers. A second time
          // within two minutes is only written down: the trouble is then
          // elsewhere, and the journal says so.
          if (st === 'connecting' && !connectingTimer.current) {
            connectingTimer.current = setTimeout(() => {
              connectingTimer.current = null;
              if (connStateRef.current !== 'connecting') return;
              if (!inChannelRef.current || !peerActiveRef.current) return;
              if (Date.now() - stuckRetriedAt.current < STUCK_RETRY_GAP_MS) {
                Journal.mark('link:stuck-again').catch(() => { /* noop */ });
                return;
              }
              stuckRetriedAt.current = Date.now();
              Journal.mark('link:stuck-connecting').catch(() => { /* noop */ });
              if (politeRef.current) {
                signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'stuck-connecting' });
              } else {
                attachPeer(true, 'stuck-connecting');
              }
            }, STUCK_CONNECTING_MS);
          }

          if (st === 'connected') {
            clearRecovery();
            // The death undid itself: the waiting cure is called off,
            // and the nets' memories of sickness are wiped - "sick
            // twice in a row" must mean twice in the SAME illness, or
            // the beat's slow pace aliases across two separate deaths
            // and hands out medicine at the second one's first breath.
            if (failedTimer.current) {
              clearTimeout(failedTimer.current);
              failedTimer.current = null;
            }
            beatSickTwice.current = false;
            netSickTicks.current = 0;
            return;
          }
          if (st !== 'failed' && st !== 'disconnected') return;

          // The emergency lane's own clock: mid-conversation a minute
          // of silence was not agreed to by anybody. See `laneOpen`.
          maybeOpenLane();

          /**
           * Medicine only for a death that stays dead.
           *
           * On this class of network the pair rises again by itself
           * within a couple of seconds, almost every time: the timer
           * waits the death out, and if the link is back before it
           * fires, nobody is ever told. Only the death that stays dead
           * gets the ordinary medicine, with the hard rebuild as its
           * net. (The gears that used to shift here are gone: see the
           * note at the timer.)
           */
          if (st === 'failed' && inChannelRef.current && peerActiveRef.current
              && !failedTimer.current) {
            failedTimer.current = setTimeout(() => {
              failedTimer.current = null;
              if (connStateRef.current === 'connected') return;
              if (!inChannelRef.current || !peerActiveRef.current) return;
              const s0 = sessionRef.current;
              const sig0 = signalingRef.current;
              if (!s0 || !sig0) return;
              recoveryBegunAt.current = Date.now();
              if (politeRef.current) sig0.sendSignal({ kind: 'renegotiate', why: 'failed' });
              else s0.restartIce();
              hardTimer.current = setTimeout(() => {
                if (connStateRef.current === 'connected') return;
                if (inChannelRef.current && peerActiveRef.current) attachPeer(true, 'failed-hard');
              }, 8000);
            }, FAILED_PATIENCE_MS);
          }

          // On `failed`, the timer above is the ONE clock. The ladder
          // below fired its own copy at the very same patient hour,
          // and the two negotiations tripped on each other - a chain
          // of rebuilds, one phone and then the other.
          if (st === 'failed') return;

          // ICE often recovers by itself: demolishing at once cut
          // audio and video precisely while things were sorting
          // themselves out. We wait, we try the light repair, and only
          // if that is not enough do we rebuild.
          clearRecovery();
          recoveryBegunAt.current = Date.now();
          softTimer.current = setTimeout(async () => {
            if (connStateRef.current === 'connected') return;
            if (signalingWasDown.current) return;
            if (!inChannelRef.current || !peerActiveRef.current) return;

            if (politeRef.current) {
              // We cannot offer: we ask the other side to.
              signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'disconnected' });
            } else {
              await sessionRef.current?.restartIce();
            }

            hardTimer.current = setTimeout(() => {
              if (connStateRef.current === 'connected') return;
              if (signalingWasDown.current) return;
              if (inChannelRef.current && peerActiveRef.current) attachPeer(true, 'disconnected-hard');
            }, 8000);
            // Only `disconnected` comes this way now - `failed` is the
            // gear timer's alone - and a wobble deserves the longer
            // wait it always had.
          }, 12000);
        },
        onVideoStats: setVideoStats,
        // Made again from scratch, as leaving and entering does: the
        // offering side rebuilds, the other asks it to.
        onSessionRenewWanted: (why) => { renewSessionRef.current?.(why); },
        onHeardThrough: (on, answer) => { setHeardThrough(on); setHeardThroughAnswer(answer); },
        onPeerState: (st) => {
          // The first state after meeting says how things stand, not
          // what changed: no cue for it, or every meeting would ring
          // two or three times.
          // And what they are putting back on coming in is how things
          // were, not a choice of the moment: no cue for it either -
          // it rang "video on", "microphone on", each cutting the one
          // before, the sound of their entering first of all.
          const heard = peerStateHeard.current && st.restoring !== true;
          peerStateHeard.current = true;
          /**
           * And only what a finger did. The cues are the other's
           * buttons heard here; but a change came also from the app by
           * itself - a session made again, the camera put back - and
           * each was silenced one by one, after it had rung for nothing
           * (24 October). The sender stamps what a finger moved, and a
           * change rings when its stamp moved with it. An older Duetto
           * stamps nothing: every change, as before.
           */
          const hand = st.hand;
          if (!heard && hand) peerHandSeen.current = { ...hand };
          const touched = (k: keyof Hand) => {
            if (!hand) return true;
            const at = hand[k] ?? 0;
            if (at === (peerHandSeen.current[k] ?? 0)) return false;
            peerHandSeen.current[k] = at;
            return true;
          };
          // Their network changing is a new road: the grainy picture's
          // cure may try again.
          const net = st.net ?? null;
          if (net !== null && net !== peerNetSeen.current) {
            if (peerNetSeen.current !== null) releaseGrainyBrake('peer-network');
            peerNetSeen.current = net;
          }
          setPeerSeen(true);
          // Only the changes: the state arrives even when nothing has
          // changed, and a line for every message would be a journal
          // that tells of silence.
          const before = peerStateRef.current;
          if (before.audio !== st.audio) {
            Journal.mark(`peer-audio:${st.audio ? 'on' : 'off'}`).catch(() => {});
            if (heard && inChannelRef.current && touched('audio')) cue(st.audio ? 'cue_audio_on' : 'cue_audio_off');
          }
          // Their listening hushed or back: the volume they hear us at
          // goes to zero and comes back. Not a call of theirs, which has
          // its own telling.
          const deafBefore = typeof before.volume === 'number' && before.volume <= 0;
          const deafNow = typeof st.volume === 'number' && st.volume <= 0;
          if (deafBefore !== deafNow && !before.busy && !st.busy
              && heard && inChannelRef.current) {
            cue(deafNow ? 'cue_output_off' : 'cue_output_on');
          }
          if (before.video !== st.video) {
            Journal.mark(`peer-video:${st.video ? 'on' : 'off'}`).catch(() => {});
            if (heard && inChannelRef.current && touched('video')) cue(st.video ? 'cue_video_on' : 'cue_video_off');
          }
          if (st.camera && before.camera !== st.camera) {
            Journal.mark(`peer-camera:${st.camera}`).catch(() => {});
            if (heard && inChannelRef.current && touched('camera')) cue('cue_camera');
          }
          if (st.output && before.output !== st.output) {
            Journal.mark(`peer-audio-output:${st.output}`).catch(() => {});
          }
          if ((before.levelled === true) !== (st.levelled === true)) {
            Journal.mark(`peer-levelled:${st.levelled ? 'on' : 'off'}`).catch(() => {});
          }
          if ((before.busy === true) !== (st.busy === true)) {
            Journal.mark(`peer-busy:${st.busy ? 'on' : 'off'}`).catch(() => {});
          }
          peerStateRef.current = {
            audio: st.audio, video: st.video, camera: st.camera, output: st.output,
            busy: st.busy, volume: st.volume, levelled: st.levelled,
          };
          // If they send us their state they are back, whatever the
          // countdown was saying: without stopping it, a moment later
          // it would clear a state that has only just arrived.
          stopWaiting();
          // Their state replaces what we knew of them, but not what only
          // their hello says: their diagnostics, lost at every state, and
          // a 0.9.20 taken for an app too old to be asked.
          setPeerState((prev) => ({ ...st, diagnostics: prev.diagnostics }));
          setPeerVp9(st.hwVp9 === true);
        },
        // The frames really arriving: the view is made again on them.
        // Made when "video on" was announced, before the first frame, it
        // stayed black with 720p flowing underneath - on 4 October,
        // for over a minute, until leaving and entering again.
        // Not more than once in ten seconds: a picture coming at a
        // trickle stops and resumes every couple of seconds, and each
        // resumption rebuilt the view - the picture flashed on and off.
        onRemoteVideoFlowing: () => {
          hadRemoteVideo.current = true;
          const now = Date.now();
          if (now - flowingRebuiltAt.current < FLOWING_REBUILD_GAP_MS) return;
          flowingRebuiltAt.current = now;
          Journal.mark('remote-video:flowing').catch(() => { /* noop */ });
          setRemoteVideoKey((k) => k + 1);
        },
        onRemoteVideo: (present) => {
          setRemoteHasVideo(present);
          // Only when the video COMES BACK after having been missing.
          //
          // Recreating the view keeps us from hanging on to a dead
          // surface, which would stay black. But doing it at every
          // confirmation of "video present" - and one arrives at every
          // change of resolution, when the encoder steps down or back
          // up - destroyed and rebuilt the picture continuously: a
          // flash that looks like a reconnection, and is not.
          if (present && !hadRemoteVideo.current) {
            setRemoteVideoKey((k) => k + 1);
          }
          hadRemoteVideo.current = present;
        },
      });
      sessionRef.current = session;
      /**
       * Made again, not entered: from its first word to the camera back
       * on, the new session is putting back how things were, and says
       * so (see setRestoring). Its first state went out with the camera
       * still off, and the other phone rang "video off, video on" and
       * went black for a picture nobody had touched - nine times on the
       * evening of 23 October.
       */
      if (renew) session.setRestoring(true);
    }
    sessionRef.current.setServerIceServers(serverTurnRef.current);
    if (renew) {
      const s = sessionRef.current;
      if (s.isAudioEnabled() !== renew.audio) setAudioOn(s.toggleAudio());
      if (renew.hushed) s.hush(true);
      setSessionGen((g) => g + 1);
      // The camera before the link, and not by its button: the button
      // sounds, and a link made first told the other side "video off,
      // video on" - both phones rang for a picture nobody touched.
      if (renew.video) {
        if (s.isFrontCamera() !== renew.front) s.switchCamera();
        try {
          await s.enableVideo();
          setLocalAspect(s.getLocalVideoAspect());
        } catch (e: any) {
          Journal.mark(`session:renew:camera-failed:${String(e?.message ?? e)}`).catch(() => {});
          setVideoOn(false);
          Foreground.setCameraActive(false).catch(() => {});
        }
      }
      s.setRestoring(false);
      // The link from scratch: the offering side makes it, the other
      // asks for it.
      if (politeRef.current) sig.sendSignal({ kind: 'renegotiate', why: 'session-renew' });
      else attachPeer(true, 'session-renew');
      return;
    }
    // The microphone is not opened here: the session opens it when the
    // other person really arrives. Whoever comes in first may wait a
    // long time, and during that wait there is nothing to send.
    setAudioOn(sessionRef.current.isAudioEnabled());

    // Back in before the last leaving's audio came down: it stays up.
    if (audioDownTimer.current) { clearTimeout(audioDownTimer.current); audioDownTimer.current = null; }
    if (minimizeAfterAudio.current) { minimizeAfterAudio.current = false; setLeaving(false); }
    audioTailUntil.current = 0;
    /**
     * The channel, as Android's telephony sees it: a call of our own.
     * A process in a call is one the system keeps; a Motorola closed
     * Duetto at the stroke of the hour in the middle of a conversation.
     * Refused, nothing else changes - the journal says why.
     */
    // Counted from the asking, not from the answer: the audio is taken
    // the moment the call goes active, and that news reached JavaScript
    // before the call's own - the grab was read as a telephone.
    callActiveAt.current = Date.now();
    Call.start(channelRef.current || shownNameRef.current || '').then((r) => {
      if (r === 'waiting-phone') {
        // Come in over a telephone call - restarted by an update in the
        // middle of one: silent both ways until it ends, when our call
        // is placed (Calls.kt).
        phoneBusy.current = true;
        sessionRef.current?.hush(true);
        setOnCall(true);
        return;
      }
      if (r !== 'placed' && r !== 'already') {
        Journal.mark(`call:not:${r}`).catch(() => {});
        return;
      }
      // Up already, and its "active" said before we listened: opened by
      // the interface before this one (see inCharge.ts).
      if (r === 'already') audioCallUpRef.current?.();
      askRingPermission();
    }).catch(() => { /* noop */ });
    try {
      InCallManager.start({ media: 'audio' });
      // InCallManager, like a phone app in a call, sets "keep the
      // screen on" at start: with Duetto left in front for hours the
      // screen never went off, and it was the screen - 600 to 1300 mA
      // an hour - that emptied one phone. Off here: the phone's own
      // timeout rules, and only the video keeps the screen awake.
      InCallManager.setKeepScreenOn(false);
      // And its proximity sensor off: it took a phone lying on the table
      // for one at the ear, and turned the screen off by itself. Duetto
      // listens to its own, which knows how the phone lies (audioRoute).
      InCallManager.stopProximitySensor();
    } catch { /* noop */ }
    // From here on the CPU must not doze: the service holds the wake
    // lock only while one is really in the channel.
    Foreground.setInChannel(true).catch(() => { /* noop */ });
    // On switching the audio back on, InCallManager takes the output
    // back to the default one: this pair's choice has to be put back
    // now, not before.
    reapplyRouteRef.current?.();

    // The volume keys have to be claimed by hand: without that, on
    // some phones they adjust the media volume and have no effect on
    // the other person's voice.
    Audio.claimVolumeKeys(true).catch(() => {});

    // "You were in the channel: touch Enter to go back in", left by the
    // presence after a closing, is not true any more: see tellOwnDeath.
    Foreground.clearKeptNote().catch(() => {});

    setInChannel(true);
    inChannelRef.current = true;
    nowInside(thisUi, true);
    // In front, unless a pairing or the welcome is under way: an entry
    // by itself - a connection rebuilt, its way back in - closed them
    // half done. One is in the channel all the same, behind them.
    if (screenRef.current !== 'pairing' && screenRef.current !== 'welcome'
      && screenRef.current !== 'handover') setScreen('channel');
    sig.setMode('active');
    // Now, until the server says its own moment (onModeSince).
    setMySince(Date.now());
    cue('cue_enter');

    if (peerActiveRef.current) {
      attachPeer();
      // As at joining the server: no link, and the side that cannot
      // offer - the other is told at once (see onJoined).
      if (politeRef.current && !sessionRef.current?.hasPeer()) {
        sig.sendSignal({ kind: 'renegotiate', why: 'fresh' });
      }
    }
    // And the server is asked how the other side really is: what is
    // remembered from before the wait may be stale - a phone that went
    // back to listening while we were out - and a stale "active" on
    // the polite side is a wait for an offer that never comes.
    sig.askPresence();

    /**
     * Coming back in right after going out: things resume as they were.
     *
     * The microphone is put back here; the camera a moment later,
     * because switching it on needs the permission and the service with
     * the right type, and at this instant the session is still taking
     * its place.
     */
    const mine = cfg.pair?.id;
    // The drawers are read from disk at start-up, and the entry into
    // the channel is automatic: the two raced, and on a quick phone the
    // entry could win and find nothing. Not before the reading is done.
    await howItWasLoading.current;
    const before = mine ? howItWas.current[mine] : undefined;
    const bySwitch = enteringBySwitch.current;
    enteringBySwitch.current = false;
    // The listening: as it was left, however long ago - like the
    // microphone. It used to come back on at every entry.
    // Putting back, from here to the camera: said in the state, so
    // that the other side does not ring for it (see setRestoring).
    if (before) sessionRef.current?.setRestoring(true);
    const hushedBefore = before?.output === false;
    if (hushedBefore) Journal.mark('resume-output-hushed').catch(() => { /* noop */ });
    setOutputMuted(hushedBefore);
    // The microphone: always off when the connection says so, else as
    // it was left the last time.
    if (cfg.micOnEntry === 'off') {
      if (sessionRef.current?.isAudioEnabled() !== false) {
        Journal.mark('mic-off:on-entry').catch(() => { /* noop */ });
        const on = sessionRef.current?.toggleAudio();
        if (on !== undefined) setAudioOn(on);
      }
    }
    if (before) {
      const still = Date.now() - before.when;
      // Closed under us while in the channel, or come here from another
      // connection: the output in use then.
      const was = cfgRef.current?.audioOutput;
      if ((before.live || bySwitch) && was && ['SPEAKER_PHONE', 'EARPIECE', 'WIRED_HEADSET', 'BLUETOOTH'].includes(was)) {
        Journal.mark(`resume-output:${was}${bySwitch ? ':switch' : ''}`).catch(() => { /* noop */ });
        // A Bluetooth headset remembered that is not connected now: the
        // phone's own output instead of Android's earpiece.
        resumeRouteRef.current?.(was as AudioRoute, was !== 'BLUETOOTH' || !!btHereRef.current);
      }
      // The microphone: as it was left, however long ago. The clock
      // below judges only the camera.
      if (!before.audio && cfg.micOnEntry !== 'off') {
        Journal.mark(`resume-mic:after ${Math.round(still / 1000)}s`)
          .catch(() => { /* noop */ });
        const on = sessionRef.current?.toggleAudio();
        if (on !== undefined) setAudioOn(on);
      }
      // The camera's minute is for whoever left and came back: a live
      // drawer - written at a touch, left behind by an app that was
      // killed - says how the channel WAS, and the time since the last
      // touch says nothing.
      if (before.video && (before.live || still < RESUME_VIDEO_MS)) {
        Journal.mark(`resume-video:after ${Math.round(still / 1000)}s`)
          .catch(() => { /* noop */ });
        setTimeout(() => {
          Promise.resolve(turnVideoBackOnRef.current?.())
            .catch(() => { /* noop */ })
            .finally(() => {
              sessionRef.current?.setRestoring(false);
              settleVideo(false);
            });
        }, 300);
      } else {
        // The camera stays off - and the button has to say so. Left on
        // by the leaving (see leaveChannel), it went on saying "video"
        // over a camera nobody opened: on 20 December from 16:37 to
        // 21:54, four entries in a row, the Edge seeing nothing and the
        // POCO's own little square empty.
        if (before.video && videoOnRef.current) {
          Journal.mark(`resume-video:expired:after ${Math.round(still / 1000)}s`)
            .catch(() => { /* noop */ });
          videoOnRef.current = false;
          setVideoOn(false);
        }
        sessionRef.current?.setRestoring(false);
        settleVideo(false);
      }
      // The drawer used to be emptied here, and filled again only at
      // the next touch of a button: two updates in a row with nothing
      // touched in between, and the second one found it empty - the
      // mute survived the first and died at the second. Written again
      // now, with how things stand after the restoring.
      noteHowItIsRef.current?.();
    } else {
      settleVideo(false);
    }
  }, [cfg, attachPeer, stopWaiting, settleVideo]);

  useEffect(() => { enterChannelRef.current = enterChannel; }, [enterChannel]);

  /**
   * The session thrown away and made again, inside the channel.
   *
   * Leaving and entering again was the one thing that brought back a
   * picture stuck grainy - every time, within seconds - where rebuilding
   * the link and switching the camera or the microphone off and on did
   * nothing. This is that throwing away, without the leaving: the
   * telephony call, the audio, the server and the other side's notices
   * stay as they are. Not more than once in two minutes.
   */
  const renewSession = useCallback(async (why: string) => {
    const old = sessionRef.current;
    if (!old || !inChannelRef.current || !peerActiveRef.current) return;
    /**
     * Two cures of the grainy picture and no more, while the road stays
     * the same.
     *
     * On 18 October, with the POCO on mobile data, the edge cured a
     * picture that was low because the road was narrow ten times in 27
     * minutes: each cure blacked the picture out, brought it up for a
     * minute and down again, and two minutes later the next one came. A
     * cure that comes less than three minutes after the one before has
     * found the picture low again: past two like that, no more, until
     * either network changes - ours or theirs. The stalled decoder is
     * another illness, with its own cure: it is not braked here.
     */
    if (!why.startsWith('decoder-stalled')) {
      if (grainyBraked.current) return;
      const now = Date.now();
      grainyCures.current = grainyCures.current.filter((at) => now - at < GRAINY_RELAPSE_MS);
      // Up after the cure and down again soon: the cure did its work
      // and the road narrowed again, and the next one - the whole
      // session - would only black the picture out. A picture that
      // never came up still goes on to the whole session.
      if (why.endsWith(':relapse') && grainyCures.current.length >= 1) {
        grainyBraked.current = true;
        grainyCures.current = [];
        Journal.mark(`session:renew:braked:relapse:${why}`).catch(() => { /* noop */ });
        return;
      }
      if (grainyCures.current.length >= 2) {
        grainyBraked.current = true;
        grainyCures.current = [];
        Journal.mark(`session:renew:braked:${why}`).catch(() => { /* noop */ });
        return;
      }
      grainyCures.current.push(now);
    }
    /**
     * A stuck decoder: first its picture alone, made again on the link
     * as it stands - nothing stops but their picture here, for a
     * second (see renewIncomingVideo). Still stuck 8 seconds later, the
     * watch asks again, and the cures below come in turn.
     */
    if (why.startsWith('decoder-stalled') && Date.now() - videoRenewedAt.current >= RENEW_GAP_MS) {
      videoRenewedAt.current = Date.now();
      if (await old.renewIncomingVideo(why)) return;
    }
    /**
     * First the trial: the microphone's track alone, and the link made
     * again. If the picture comes right, that was the brake, and the
     * whole renewal is never needed; if it is still grainy at the next
     * look, the session goes, as before.
     */
    if (Date.now() - micRenewedAt.current >= RENEW_GAP_MS) {
      micRenewedAt.current = Date.now();
      Journal.mark(`session:renew-mic:${why}`).catch(() => { /* noop */ });
      // The old link goes on this side too, so that the new one is born
      // here - and every new link opens a fresh microphone track (see
      // buildPeer): the offering side makes it, and the other, having
      // let go of its own, asks for it.
      attachPeer(true, 'renew-mic');
      if (politeRef.current) signalingRef.current?.sendSignal({ kind: 'renegotiate', why: 'renew-mic' });
      return;
    }
    if (Date.now() - renewedAt.current < RENEW_GAP_MS) return;
    renewedAt.current = Date.now();
    Journal.mark(`session:renew:${why}`).catch(() => { /* noop */ });
    const carried = {
      audio: old.isAudioEnabled(), video: old.isVideoEnabled(),
      front: old.isFrontCamera(), hushed: old.isHushed(),
    };
    old.leaveChannel();
    sessionRef.current = null;
    await enterChannel(carried);
  }, [enterChannel, attachPeer]);
  useEffect(() => { renewSessionRef.current = renewSession; }, [renewSession]);
  useEffect(() => { attachPeerRef.current = attachPeer; }, [attachPeer]);

  /**
   * Switching the camera back on after an immediate return.
   *
   * It lives in a reference because whoever calls it - the entry into
   * the channel - is born before the function that turns the video on.
   */
  const turnVideoBackOnRef = useRef<(() => Promise<void>) | null>(null);
  /** Writes down how the channel stands: see noteHowItIs. */
  const noteHowItIsRef = useRef<(() => void) | null>(null);

  /**
   * How long we wait at most before leaving anyway.
   *
   * With the network slow or absent, the journal does not go: "wait a
   * moment" must never become "the app will not leave".
   */
  const LEAVING_CAP_MS = 2000;
  /**
   * A breath between the send and the closing of the socket.
   *
   * Sending a message and closing in the same instant risks closing
   * before it has really left: what is gained by writing it would be
   * lost by not posting it.
   */
  const BREATH_MS = 250;

  /**
   * How the conversation stood when it was put away, one drawer per
   * connection.
   *
   * Leaving and coming straight back is nearly always not a choice: it
   * is a wrong touch, or the phone closing the app. And even when it is
   * a choice - I put it down a moment, I am back - finding the video
   * off and having to switch it on by hand is a nuisance. Things resume
   * as they were, the microphone for good and the camera within its minute:
   * see RESUME_VIDEO_MS.
   *
   * With a name on each drawer, because moving to another connection is
   * a way of leaving too, and there whoever goes out and whoever comes
   * in are two different people: with a single drawer, going from Anna
   * to Bruno you would find Bruno's microphone off because you had
   * switched it off with Anna - and going Anna, Bruno, Anna the memory
   * of Anna would have been overwritten on the way past.
   */
  /**
   * `live` says how the drawer was filled.
   *
   * Leaving or switching connection fills it and the app goes on
   * living, so the time that has passed is what decides whether to
   * restore: coming back after an hour, the microphone is not put back
   * on mute by surprise.
   *
   * An app that is killed - an update, or the phone closing it - fills
   * nothing: the drawer left behind is the one written at the last
   * touch of the buttons, and there the time says nothing, because
   * nobody went anywhere. What it says is "this is how the channel was
   * when the app disappeared", and that is worth restoring whenever it
   * comes back.
   */
  /** `output`: the listening on (false: hushed by its button) */
  type HowItWas = { when: number; video: boolean; audio: boolean; output?: boolean; live?: boolean };
  const howItWas = useRef<Record<string, HowItWas>>({});

  /**
   * How the channel stands right now, written down at every touch.
   *
   * Without this the update lost the mute: putting the channel away is
   * what fills the drawer, and an app that is killed does not put
   * anything away - it is simply not there any more.
   */
  const noteHowItIs = useCallback((pairId: string | undefined) => {
    if (!pairId) return;
    // In the channel the session is the truth; out of it, the buttons
    // say what is wanted on entering, and that is what goes in the
    // drawer the entry reads.
    const s = sessionRef.current;
    howItWas.current[pairId] = {
      when: Date.now(),
      video: s ? s.isVideoEnabled() === true : videoOnRef.current,
      audio: s ? s.isAudioEnabled() !== false : audioOnRef.current,
      output: !outputMutedRef.current,
      live: true,
    };
    saveHowItWasRef.current?.();
  }, []);
  // By way of a reference, because the video button is born before this
  // function and could not name it.
  const noteHowItIsPair = useRef<string | undefined>(undefined);
  useEffect(() => { noteHowItIsPair.current = cfg?.pair?.id; }, [cfg?.pair?.id]);
  noteHowItIsRef.current = () => noteHowItIs(noteHowItIsPair.current);

  /**
   * The microphone and the listening together, each to the state given:
   * see voiceBoth.
   *
   * The same as the two buttons touched one after the other, but for
   * the sound: two of them on top of each other said nothing clearly.
   * One is played - the listening's if it changes, since that is what
   * matters to the other person; else the microphone's.
   */
  const setVoice = useCallback((mic: boolean, listening: boolean) => {
    const s = inChannelRef.current ? sessionRef.current : null;
    const micChanges = (s ? s.isAudioEnabled() !== false : audioOnRef.current) !== mic;
    const listeningChanges = outputMutedRef.current === listening;
    if (micChanges) {
      if (s) {
        s.markHand('audio');
        setAudioOn(s.toggleAudio());
        Journal.mark(`audio:${mic ? 'on' : 'off'}`).catch(() => { /* noop */ });
      } else {
        // Out of the channel: what is wanted on entering.
        audioOnRef.current = mic;
        setAudioOn(mic);
        Journal.mark(`audio:wanted:${mic ? 'on' : 'off'}`).catch(() => { /* noop */ });
      }
    }
    if (listeningChanges) {
      // Read at once by the drawer, below: the render comes later.
      outputMutedRef.current = !listening;
      setOutputMuted(!listening);
      Journal.mark(listening ? 'output:on' : 'output:hushed').catch(() => { /* noop */ });
    }
    if (!micChanges && !listeningChanges) return;
    noteHowItIsRef.current?.();
    if (listeningChanges) cue(listening ? 'cue_output_on' : 'cue_output_off');
    else if (s) cue(mic ? 'cue_audio_on' : 'cue_audio_off');
  }, []);

  /**
   * How the microphone and the listening were before the microphone held
   * down silenced them both: what the next long press puts back.
   */
  const silencedFrom = useRef<{ mic: boolean; listening: boolean } | null>(null);
  // Gone with the channel: a silence of yesterday must not turn the
  // microphone on today.
  useEffect(() => { if (!inChannel) silencedFrom.current = null; }, [inChannel]);

  /**
   * The microphone held down (see the controls in ChannelScreen):
   * silence both ways, and back.
   *
   * The first time, the microphone and the listening go off together,
   * and how they were is kept. The second time they go back to it, even
   * if one of them was touched in between: a word said during the film,
   * and then everything as it was before it. Already put back by hand,
   * it starts again: both off. Both off by hand, with nothing to go back
   * to, both come back on.
   */
  const voiceBoth = useCallback(() => {
    const s = inChannelRef.current ? sessionRef.current : null;
    const now = {
      mic: s ? s.isAudioEnabled() !== false : audioOnRef.current,
      listening: !outputMutedRef.current,
    };
    const back = silencedFrom.current;
    silencedFrom.current = null;
    if (back && (back.mic !== now.mic || back.listening !== now.listening)) {
      Journal.mark('voice-both:back').catch(() => { /* noop */ });
      setVoice(back.mic, back.listening);
    } else if (now.mic || now.listening) {
      silencedFrom.current = now;
      Journal.mark('voice-both:silence').catch(() => { /* noop */ });
      setVoice(false, false);
    } else {
      Journal.mark('voice-both:on').catch(() => { /* noop */ });
      setVoice(true, true);
    }
  }, [setVoice]);

  /** Puts the drawers away, without anybody waiting for it. */
  const saveHowItWas = useCallback(() => {
    AsyncStorage.setItem(HOW_IT_WAS_KEY, JSON.stringify(howItWas.current))
      .catch(() => { /* a lost drawer costs one switch by hand */ });
  }, []);
  const saveHowItWasRef = useRef<(() => void) | null>(null);
  saveHowItWasRef.current = saveHowItWas;

  /**
   * And takes them out again at start-up, throwing away the old ones.
   *
   * Older than the longest of the two waits, a drawer can no longer be
   * used by anybody: keeping it would only mean carrying it around for
   * ever.
   */
  /** the reading of the drawers, for whoever must not get there first */
  const howItWasLoading = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    howItWasLoading.current = (async () => {
      try {
        const raw = await AsyncStorage.getItem(HOW_IT_WAS_KEY);
        if (!raw) return;
        const stored = JSON.parse(raw) as Record<string, HowItWas>;
        const fresh: Record<string, HowItWas> = {};
        for (const [id, was] of Object.entries(stored)) {
          // Nothing expires here any more: the microphone is restored
          // however long ago it was left, and the camera judges its own
          // minute at the moment of use.
          if (was) fresh[id] = was;
        }
        howItWas.current = fresh;
      } catch { /* nothing to take out */ }
    })();
  }, []);

  /**
   * Putting the channel away: what leaving and switching have in
   * common.
   *
   * They are the same act - the channel is let go, the session comes
   * down, one goes elsewhere - so the same three things are done, in
   * the same order: the line in the journal, the memory of how it was,
   * and the last exchange of journals while the connection is still
   * open. Leaving first, the story of what one had just done stayed on
   * this phone - and if the app died in the meantime, nobody read it
   * any more.
   *
   * What the two do NOT share stays with the callers: leaving hides the
   * app's window, switching does not.
   */
  const putAwayChannel = useCallback(async (reason: string, pairId?: string) => {
    // The line is written BEFORE sending, otherwise everything goes
    // except the very thing one is doing.
    await Journal.mark(reason).catch(() => { /* noop */ });

    if (pairId) {
      howItWas.current[pairId] = {
        when: Date.now(),
        video: sessionRef.current?.isVideoEnabled() === true,
        audio: sessionRef.current?.isAudioEnabled() !== false,
        output: !outputMutedRef.current,
        live: false,
      };
      saveHowItWas();
    }

    setLeaving(true);
    try {
      // Not in front - the button on the notification, from the shade -
      // and JavaScript's timers stand still: a wait on them never ends,
      // and the leaving stayed half done until the app was opened
      // again. The journal goes out all the same; the breath is skipped.
      if (appStateRef.current !== 'active') {
        await sendJournal().catch(() => { /* noop */ });
      } else {
        const wait = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
        await Promise.race([
          (async () => {
            await sendJournal();
            await wait(BREATH_MS);
          })(),
          wait(LEAVING_CAP_MS),
        ]);
      }
    } finally {
      setLeaving(false);
    }
  }, [sendJournal]);

  /** Leaving the channel, after putting the journal in a safe place. */
  /**
   * @param quiet the app stays in front: the leaving was not asked for
   *   with the button - the other side broke the pair, the server took
   *   us off - and there is something on the screen to read.
   */
  const leaveChannel = useCallback(async (stayAvailable = true, quiet = false) => {
    // Said before the audio comes down: going out, or going out for good
    // - and the audio waits for it to end (see stopCallAudio).
    if (inChannelRef.current && cueGain > 0) {
      cue(stayAvailable ? 'cue_leave' : 'cue_detach');
      audioTailUntil.current = Date.now() + (stayAvailable ? LEAVE_CUE_MS : DETACH_CUE_MS);
    }
    await putAwayChannel(
      stayAvailable ? 'left-channel' : 'unavailable', cfg?.pair?.id,
    );

    const sig = signalingRef.current;
    sessionRef.current?.leaveChannel();
    sessionRef.current = null;
    stopCallAudio();
    Audio.claimVolumeKeys(false).catch(() => {});
    Foreground.setCameraActive(false).catch(() => {});
    // Waiting again: the wake lock goes, the watchdog alarm remains -
    // and the emergency lane, which belongs to the conversation, goes
    // with it.
    closeLane('left-channel');
    Foreground.setInChannel(false).catch(() => {});
    setLocalStream(null);
    setRemoteStream(null);
    setRemoteHasVideo(false);
    // The button keeps saying what was on: it is what the drawer holds
    // and what the next entry restores, and out here it can be changed.
    setLocalAspect(undefined);
    setConnState('new');
    connStateRef.current = 'new';
    setInChannel(false);
    inChannelRef.current = false;
    nowInside(thisUi, false);
    sig?.setMode('listening');
    setMySince(Date.now());
    // Detaching is not something to do by hand here: it is enough to
    // declare ourselves unavailable, and the connection effect tears
    // everything down by itself - session, signalling, foreground
    // service - as it does at every change of pair.
    if (!stayAvailable) {
      sayGoodbye.current = true;
      // Here the presence really does end: nobody is left to reach.
      // The native side is told as well: the choice used to live in the
      // interface's memory alone, and a reboot made the phone reachable
      // again against an explicit request.
      stopService.current = true;
      setAvailable(false);
      Foreground.setAvailable(false).catch(() => {});
      AsyncStorage.setItem(DETACHED_KEY, JSON.stringify({ from: Date.now(), to: 0 }))
        .catch(() => {});
    }

    // Leaving the channel is leaving the app: the window disappears.
    // The process stays alive, though, so that you remain reachable and
    // get the notification when the other person comes in. Opening the
    // app again brings you straight back into the channel - unless it
    // comes back within a moment, which is no opening at all.
    // After the leaving sound, though, with the audio come down while
    // still in front - "Leaving, one moment..." meanwhile: behind, the
    // timer that brings it down would stand still (see minimizeAfterAudio).
    if (!quiet) {
      leftByHandAt.current = Date.now();
      if (audioDownTimer.current) {
        minimizeAfterAudio.current = true;
        setLeaving(true);
      } else {
        AppWindow.minimize().catch(() => {});
      }
    }
  }, [putAwayChannel, cfg?.pair?.id]);

  /**
   * A safety net against the connection that does not come back.
   *
   * The answering side cannot offer: if it is left without a
   * connection and the other one does not notice - because from over
   * there everything looks fine - it would wait for ever. Every few
   * seconds, whoever finds themselves without a connection while both
   * are in the channel deals with it: the offering side rebuilds, the
   * answering side asks for it.
   */
  useEffect(() => {
    if (screen !== 'channel') return;
    let refresh = 0;
    // Also at every native heartbeat: the interval below stands still
    // while the app is not in front, and two people talking with the
    // screen off are exactly the case this net is for.
    const check = () => {
      /**
       * The drawer is kept fresh while one is in the channel.
       *
       * It used to be written only when a button was touched, so its
       * clock said "last touch", not "last seen alive": an update that
       * killed the app minutes after the touch read as an interruption
       * of minutes, and a camera put back on after seconds found its
       * minute already spent. Refreshed every few ticks, the clock
       * measures the interruption itself.
       */
      refresh += 1;
      if (inChannelRef.current && refresh % 3 === 0) noteHowItIsRef.current?.();
      const sess = sessionRef.current;
      const sig = signalingRef.current;
      if (!sess || !sig?.connected) return;
      if (!inChannelRef.current || !peerActiveRef.current) return;
      // Sick, or stalled: a connection whose negotiation met silence
      // stays NEW for ever, which this net used to read as health.
      if (sess.isPeerHealthy() && !sess.isStalled()) {
        netSickTicks.current = 0;
        return;
      }
      // A plain `failed` belongs to the gear timer, which owns the one
      // patient clock for deaths: this net racing it just moved the
      // medicine's hour around at random. What is left to this net is
      // its original prey - the sickness no state ever declares: the
      // stalled, and the healthy-looking that carry nothing.
      if (connStateRef.current === 'failed') return;
      // Patience: it rises again by itself within a couple of seconds
      // almost every time, and this net used to demolish the very pair
      // that was stitching itself back together. Two sick rounds in a
      // row are a real sickness.
      netSickTicks.current += 1;
      if (netSickTicks.current < 2) return;
      netSickTicks.current = 0;

      // Noted for the heartbeat's sake: its medicine and this one are
      // the same, and they must not demolish on each other's toes.
      recoveryBegunAt.current = Date.now();
      if (politeRef.current) sig.sendSignal({ kind: 'renegotiate', why: 'net-sick' });
      else attachPeer(true, 'net-sick');
    };
    const timer = setInterval(check, 5000);
    const beat = Heartbeat.subscribe(check);
    return () => { clearInterval(timer); beat(); };
  }, [screen, attachPeer]);

  // --- the Back key: Picture-in-Picture ------------------------------------
  const pipSupported = useRef(false);
  useEffect(() => {
    Pip.isSupported().then((v) => { pipSupported.current = v; }).catch(() => {});
  }, []);

  /**
   * Whether we are inside the little window right now.
   *
   * The screen used to work it out from its own width, and on a good
   * many phones React Native goes on reporting the full screen while
   * the window has shrunk: the buttons and the technical lines were
   * drawn onto a postage stamp. The activity is the only one told the
   * truth, and this is where it arrives.
   */
  const [inPip, setInPip] = useState(false);
  useEffect(() => Pip.subscribe(setInPip), []);
  // In and out of the little window, the call's card stops and starts
  // its half minute: see callAlert.
  useEffect(() => {
    inPipRef.current = inPip;
    frontChanged(AppState.currentState);
  }, [inPip, frontChanged]);

  const stageAspect =
    (peerState.video ? peerState.aspect : undefined) ??
    (videoOn ? localAspect : undefined) ??
    9 / 16;

  /*
   * Registered once, the state read when the key comes. Back handlers
   * are asked newest first, and this one was registered again at every
   * change of the configuration - the volume keys save it - and so got
   * in ahead of an open menu's: Back after the volume keys took the
   * channel into the little window instead of closing the menu.
   */
  const stageAspectRef = useRef(stageAspect);
  stageAspectRef.current = stageAspect;
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const where = screenRef.current;
      const c = cfgRef.current;
      // From the settings the Back key takes you into the channel,
      // instead of closing the app and leaving you without a way out.
      if (where === 'settings' && c && isPaired(c)) {
        setScreen('channel');
        return true;
      }
      // From the pairing you always go back to the settings: from
      // there you come back into the channel, or change server.
      // Without this, the Back key on the "Connect the two phones"
      // screen closed the app - and whoever had got there to add a
      // connection had no way of going back where they came from.
      if (where === 'pairing') {
        setScreen('settings');
        return true;
      }
      if (where !== 'channel') return false;
      if (!pipSupported.current) return false;
      Journal.mark('back:pip').catch(() => { /* noop */ });
      Pip.enter(stageAspectRef.current).catch(() => {});
      return true;
    });
    return () => sub.remove();
  }, []);

  // Turning the phone changes the shape of our own video: it has to be
  // told again.
  useEffect(() => {
    if (screen !== 'channel') return;
    const sub = Dimensions.addEventListener('change', () => {
      const s = sessionRef.current;
      if (!s || !s.isVideoEnabled()) return;
      setLocalAspect(s.getLocalVideoAspect());
      s.broadcastState();
    });
    return () => sub.remove();
  }, [screen]);

  /** `quiet`: putting the video back as it was, on coming in - no cue. */
  const onToggleVideo = useCallback(async (quiet = false) => {
    const s = sessionRef.current;
    // Out of the channel: no camera to open, but a choice to make for
    // when one goes in - the button shows it, and the entry obeys it.
    if (!s || !inChannelRef.current) {
      const want = !videoOnRef.current;
      videoOnRef.current = want;
      setVideoOn(want);
      noteHowItIsRef.current?.();
      Journal.mark(`video:wanted:${want ? 'on' : 'off'}`).catch(() => { /* noop */ });
      return;
    }
    // Every way out of a press is written down: on 20 October, on the
    // Edge, four presses after a switch-off did nothing and the journal
    // had not a word to say which way they had gone.
    if (s.isVideoEnabled()) {
      Journal.mark('video:asked:off').catch(() => { /* noop */ });
      setVideoOn(await s.disableVideo());
      setLocalAspect(undefined);
      Foreground.setCameraActive(false).catch(() => {});
      noteHowItIsRef.current?.();
      cue('cue_video_off');
      return;
    }
    if (!cameraGranted.current) {
      const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
      cameraGranted.current = res === 'granted';
      if (!cameraGranted.current) {
        Journal.mark('video:enable:no-permission').catch(() => { /* noop */ });
        Alert.alert(t('errors.permissionDenied'), t('errors.noCamera'));
        return;
      }
    }
    const askedAt = Date.now();
    Journal.mark('video:asked:on').catch(() => { /* noop */ });
    await Foreground.setCameraActive(true).catch(() => {});
    try {
      const on = await s.enableVideo();
      // Left while the camera was opening: the session has closed it
      // again, and the button says what the next entry will do (see
      // leaveChannel) - it is not for this press to change it.
      const now = sessionRef.current;
      if (!now) {
        Journal.mark('video:enable:left').catch(() => { /* noop */ });
        return;
      }
      Journal.mark(`video:enable:${on ? 'ok' : 'failed'}:${Date.now() - askedAt}ms`)
        .catch(() => { /* noop */ });
      setVideoOn(on);
      if (!on) Foreground.setCameraActive(false).catch(() => {});
      setLocalAspect(now.getLocalVideoAspect());
      // The camera opens on the chosen one, which may have been
      // changed with the video off: here we only align the icon.
      setFrontCamera(now.isFrontCamera());
      noteHowItIsRef.current?.();
      if (on && !quiet) cue('cue_video_on');
    } catch (e: any) {
      Journal.mark(`video:enable:error:${String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 120)}`)
        .catch(() => { /* noop */ });
      // Left meanwhile: there is no camera to speak of out here.
      if (!sessionRef.current) return;
      Foreground.setCameraActive(false).catch(() => {});
      Alert.alert(t('errors.cameraError'), String(e?.message ?? e));
    }
  }, []);

  /**
   * The immediate return switches the camera back on through here.
   *
   * By way of a reference, because the entry into the channel is born
   * before this function and could not name it.
   */
  /**
   * Out of the channel, the video button left on by the leaving goes off
   * when its minute is over.
   *
   * Out here the button says what the entry will do (see leaveChannel),
   * and the entry reopens the camera only within RESUME_VIDEO_MS of the
   * leaving: after that, a lit button at the door promised a picture the
   * entry would not open. A choice made at the door with the button
   * writes a live drawer, and that one stays as it is: it is asked for.
   *
   * On a timer, and again when the app comes to the front: in the
   * background the timer sleeps.
   */
  useEffect(() => {
    if (inChannel || !videoOn) return;
    const lapse = () => {
      const pair = cfgRef.current?.pair?.id;
      const d = pair ? howItWas.current[pair] : undefined;
      if (!d || d.live || !d.video) return null;
      return RESUME_VIDEO_MS - (Date.now() - d.when);
    };
    const expire = () => {
      if (inChannelRef.current || !videoOnRef.current) return;
      const left = lapse();
      if (left === null || left > 0) return;
      Journal.mark('video:wanted:expired').catch(() => { /* noop */ });
      videoOnRef.current = false;
      setVideoOn(false);
    };
    const left = lapse();
    if (left === null) return;
    const timer = setTimeout(expire, Math.max(0, left) + 500);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') expire(); });
    return () => { clearTimeout(timer); sub.remove(); };
  }, [inChannel, videoOn]);

  useEffect(() => {
    turnVideoBackOnRef.current = async () => {
      if (sessionRef.current?.isVideoEnabled()) return;
      await onToggleVideo(true);
    };
  }, [onToggleVideo]);

  // --- saving --------------------------------------------------------------
  /**
   * Changes the video quality on BOTH phones.
   *
   * The profile acts on the encoder of whoever is sending, so on its
   * own it would only change what the other person sees. Keeping them
   * aligned, the choice means "how we look at each other", which is
   * what one intends; if it does not suit, the other side changes it
   * back and it is aligned again.
   */
  /**
   * Whether the other side can hear a choice now: connected, and in the
   * room. If not, it is owed to them - see the meeting effect below.
   */
  const otherHears = () => !!signalingRef.current?.connected && peerPresentRef.current;
  const applyQuality = useCallback(
    (q: DuoConfig['videoQuality'], tell: boolean, at = 0) => {
      if (!tell && theirsIsOlder(cfgRef.current?.videoQualityAt, at)) {
        Journal.mark(`peer-quality:${q}:older`).catch(() => {});
        return;
      }
      const when = tell ? Date.now() : at || Date.now();
      const owe = tell && !otherHears();
      setCfg((prev) => {
        if (!prev) return prev;
        let next = prev.videoQuality === q ? prev : { ...prev, videoQuality: q, videoQualityAt: when };
        if (owe && prev.pair) next = oweToPeer(next, prev.pair.id, 'quality');
        return next === prev ? prev : saveCfg(next);
      });
      sessionRef.current?.setVideoQuality(q);
      Journal.mark(`${tell ? '' : 'peer-'}quality:${q}`).catch(() => {});
      if (tell) signalingRef.current?.sendSignal({ kind: 'quality', value: q, at: when });
    },
    [saveCfg],
  );

  /**
   * The audio options, on both phones.
   *
   * "Richer voice" turned up on one side only improves one of the two
   * directions, and whoever turned it up hears no difference at all:
   * the audio they listen to is sent by the other person.
   */
  /**
   * The letter came and the pair is made: said, or the person who
   * shared the link and went on with their day would find a new
   * connection in the list and no word about it.
   */
  const sayPaired = (who: string) => {
    const named = who && who !== 'Someone' && who !== 'Qualcuno';
    Journal.mark('paired:said').catch(() => { /* noop */ });
    Alert.alert(
      t('pairing.doneTitle'),
      news.paired(named ? who : '', Date.now()),
    );
  };

  /**
   * Short packets, for both phones: see shortPackets in config.ts.
   * Written in the settings when `permanent`, for this session alone
   * otherwise; told to the other side when the choice was made here.
   */
  const applyShortPackets = useCallback((on: boolean, tell: boolean, permanent: boolean, at = 0) => {
    if (permanent && !tell && theirsIsOlder(cfgRef.current?.shortPacketsAt, at)) {
      Journal.mark(`peer-short-packets:${on ? 'yes' : 'no'}:older`).catch(() => {});
      return;
    }
    const when = tell ? Date.now() : at || Date.now();
    if (permanent) {
      const owe = tell && !otherHears();
      setCfg((prev) => {
        if (!prev) return prev;
        let next = prev.shortPackets === on ? prev : { ...prev, shortPackets: on, shortPacketsAt: when };
        if (owe && prev.pair) next = oweToPeer(next, prev.pair.id, 'shortPackets');
        return next === prev ? prev : saveCfg(next);
      });
    }
    sessionRef.current?.setShortPackets(on, permanent).catch(() => { /* noop */ });
    Journal.mark(`${tell ? '' : 'peer-'}short-packets:${on ? 'yes' : 'no'}${permanent ? '' : ':this-time'}`)
      .catch(() => {});
    if (tell) signalingRef.current?.sendSignal({ kind: 'shortPackets', on, permanent, at: when });
  }, [saveCfg]);

  const applyAudio = useCallback((richer: boolean, tell: boolean, at = 0) => {
    if (!tell && theirsIsOlder(cfgRef.current?.richerAudioAt, at)) {
      Journal.mark(`peer-rich-voice:${richer ? 'yes' : 'no'}:older`).catch(() => {});
      return;
    }
    const when = tell ? Date.now() : at || Date.now();
    const owe = tell && !otherHears();
    setCfg((prev) => {
      if (!prev) return prev;
      let next = prev.richerAudio === richer ? prev : { ...prev, richerAudio: richer, richerAudioAt: when };
      if (owe && prev.pair) next = oweToPeer(next, prev.pair.id, 'audio');
      return next === prev ? prev : saveCfg(next);
    });
    sessionRef.current?.setAudioOptions(richer);
    Journal.mark(`${tell ? '' : 'peer-'}rich-voice:${richer ? 'yes' : 'no'}`)
      .catch(() => {});
    if (tell) signalingRef.current?.sendSignal({ kind: 'audio', richer, at: when });
  }, [saveCfg]);

  /**
   * The choices owed to the other side, told as soon as the two meet.
   *
   * The resolution, the short packets and the richer voice hold for
   * both, and a change was told only to a phone there to hear it: made
   * while the other was away, it stayed on this side, and at the next
   * meeting each phone went on with its own - on 10 October the moto on
   * "saver", the POCO on "better", and nobody the wiser. With its moment,
   * so that the other does not take it over a newer choice of its own.
   */
  useEffect(() => {
    if (!peerPresent) return;
    const c = cfgRef.current;
    const id = c?.pair?.id;
    const owed = id ? c?.owedToPeer?.[id] : undefined;
    const sig = signalingRef.current;
    if (!c || !id || !owed?.length || !sig?.connected) return;
    if (owed.includes('quality')) {
      sig.sendSignal({ kind: 'quality', value: c.videoQuality, at: c.videoQualityAt });
    }
    if (owed.includes('shortPackets')) {
      sig.sendSignal({ kind: 'shortPackets', on: c.shortPackets, permanent: true, at: c.shortPacketsAt });
    }
    if (owed.includes('audio')) {
      sig.sendSignal({ kind: 'audio', richer: c.richerAudio, at: c.richerAudioAt });
    }
    Journal.mark(`owed-told:${owed.join('+')}`).catch(() => { /* noop */ });
    setCfg((prev) => (prev ? saveCfg(paidToPeer(prev, id)) : prev));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs and a stable saver: the meeting is the trigger
  }, [peerPresent]);


  /**
   * What settings this connection started with.
   *
   * One line only, when we begin and at every change of connection. The
   * journal tells the actions line by line, but without knowing where
   * one starts from there is no telling what NOT changing them means:
   * if the camera stays the back one all evening, the line that
   * explains it is missing, because nobody turned it round.
   *
   * Only at a change of connection: writing it at every little
   * adjustment would repeat what the action's own line has just said.
   */
  const cfgRef = useRef<DuoConfig | null>(null);
  useEffect(() => { cfgRef.current = cfg; }, [cfg]);

  // --- changing phone: see handover.ts and HandoverScreen ---------------------
  /** The configuration as it is this moment, for a conversation that lasts minutes. */
  const currentCfg = useCallback(() => cfgRef.current ?? DEFAULT_CONFIG, []);

  /**
   * The old phone goes quiet, before what it has goes across: out of
   * the channel, the connections closed - the effect says when.
   */
  const quietForHandover = useCallback(() => new Promise<void>((resolve) => {
    Journal.mark('handover:quiet').catch(() => { /* noop */ });
    if (inChannelRef.current) leaveChannelRef.current?.();
    Foreground.watchdogWanted(false).catch(() => { /* noop */ });
    stopListening();
    stopStandby();
    quietReached.current = resolve;
    setGiving(true);
    // A word that does not come is not waited for long.
    setTimeout(() => {
      quietReached.current?.();
      quietReached.current = null;
    }, 2000);
  }), []);

  /** Stopped before anything moved: the phone is itself again. */
  const wakeAfterHandover = useCallback(() => {
    Journal.mark('handover:wake').catch(() => { /* noop */ });
    setGiving(false);
  }, []);

  /** Where the place has got to, on disk before the next server is asked. */
  const handoverMoving = useCallback(async (m: Moving) => {
    const base = cfgRef.current;
    if (!base) return;
    const next = storeSettingsInPair({ ...base, handingOver: m });
    cfgRef.current = next;
    await saveConfig(next);
    setCfg(next);
  }, []);

  /** All moved: nothing of Duetto is left on this phone, as on the day it was installed. */
  const emptyAfterHandover = useCallback(async () => {
    Journal.mark('handover:emptied').catch(() => { /* noop */ });
    Foreground.stop().catch(() => { /* noop */ });
    Foreground.watchdogWanted(false).catch(() => { /* noop */ });
    stopStandby();
    stopListening();
    await emptyThisPhone();
    cfgRef.current = DEFAULT_CONFIG;
    setCfg(DEFAULT_CONFIG);
    setPeerName('');
    setPeerPresent(false);
    setPeople([]);
  }, []);

  /**
   * The new phone: what came is in use from now, and kept aside no
   * more. Then where any phone goes with what it has: the system
   * settings first, which this phone has never seen.
   */
  const onTaken = useCallback(async (got: DuoConfig) => {
    Journal.mark(`handover:taken:${got.pairs.length}`).catch(() => { /* noop */ });
    const next = storeSettingsInPair(got);
    cfgRef.current = next;
    try {
      await saveConfig(next);
      await dropIncoming();
    } catch { /* kept aside still: the next start takes it again */ }
    setHandover(null);
    setCfg(next);
    setPeerName(next.pair?.peerName || '');
    setPeerPresent(false);
    setSetupFrom('start');
    if (!isPaired(next)) setScreen(opensHere(next) ? 'settings' : 'welcome');
    else setScreen(next.setupShown ? 'channel' : 'setup');
  }, []);

  /**
   * Opposite, a new phone: the other person changed phone with a
   * hand-over - or somebody did, with their old phone in hand. Said
   * once for each change, with the way out at hand: a pair whose other
   * side is nobody one knows is taken away here.
   */
  const newPhoneAsked = useRef(new Set<string>());
  const peerNewPhone = useCallback((room: string, day: string) => {
    const p = cfgRef.current?.pairs.find((x) => x.id === room);
    const asked = `${room}|${day}`;
    if (!p || p.newPhoneSeen === day || newPhoneAsked.current.has(asked)) return;
    newPhoneAsked.current.add(asked);
    Journal.mark(`peer-new-phone:${room.slice(0, 8)}:${day}`).catch(() => { /* noop */ });
    const who = peerShown(p) || t('channel.theOther');
    Alert.alert(
      t('channel.peerNewPhoneTitle'),
      t('channel.peerNewPhoneBody', { who, when: dayText(day) }),
      [
        {
          text: t('channel.peerNewPhoneRemove'),
          style: 'destructive',
          // Not marked first: the pair goes, and a mark written after
          // its going would bring it back.
          onPress: () => {
            Journal.mark('peer-new-phone:removed').catch(() => { /* noop */ });
            onForgetPairRef.current?.(room);
          },
        },
        {
          text: t('channel.peerNewPhoneOk'),
          onPress: () => {
            Journal.mark('peer-new-phone:ok').catch(() => { /* noop */ });
            setCfg((prev) => (prev ? saveCfg(markNewPhoneSeen(prev, room, day)) : prev));
          },
        },
      ],
      { cancelable: false },
    );
  }, [saveCfg]);
  const peerNewPhoneRef = useRef(peerNewPhone);
  useEffect(() => { peerNewPhoneRef.current = peerNewPhone; }, [peerNewPhone]);

  /** A hand-over's code, read on the first screen: only a phone with nothing on it takes it. */
  const onHandoverScanned = useCallback((qr: HandoverQr) => {
    const c = cfgRef.current;
    if (!c || !isEmptyPhone(c)) {
      Journal.mark('handover:scanned:not-empty').catch(() => { /* noop */ });
      Alert.alert(t('handover.takeTitle'), t('handover.notEmpty'));
      return;
    }
    Journal.mark('handover:scanned').catch(() => { /* noop */ });
    forgetArrived();
    setAccepting(false);
    setHandover({ qr });
    setScreen('handover');
  }, [forgetArrived]);

  /**
   * What came from an old phone and was kept aside, and the place came
   * meanwhile - the old phone finished while this one was not looking:
   * in use now. Asked whenever an empty phone shows its first screen;
   * with nothing kept aside, nothing is asked of the server.
   */
  const emptyNow = !!cfg && isEmptyPhone(cfg);
  useEffect(() => {
    if (screen !== 'welcome' || !emptyNow) return undefined;
    let gone = false;
    incomingReady((url) => openDoorLine(url, {})).then((got) => {
      if (gone || !got) return;
      Journal.mark('handover:taken-later').catch(() => { /* noop */ });
      Alert.alert(t('handover.takenTitle'), t('handover.takenBody', {
        server: displayServer(got.cfg.serverUrl), n: got.cfg.pairs.length,
      }));
      onTaken(got.cfg);
    }).catch(() => { /* noop */ });
    return () => { gone = true; };
  }, [screen, emptyNow, onTaken]);
  const levelRef = useRef(level);
  useEffect(() => { levelRef.current = level; }, [level]);
  // Said to the journal at every change: the periodic line carries the
  // system half already, and without the product nobody could say from
  // the file how loud it really was. Zero with the listening off, as
  // the other side is told (setHeardLevel): it holds its voice then, and
  // a journal with nothing coming in all day could not say why.
  useEffect(() => {
    Journal.level(outputMuted ? 0 : Math.round(level * 100)).catch(() => {});
  }, [level, outputMuted]);
  useEffect(() => {
    const c = cfgRef.current;
    if (!c?.pair) return;
    const bits = [
      // The server first: with pairs on more than one, the file has
      // to say which house each stretch was spent in.
      `server=${displayServer(c.serverUrl)}`,
      `camera=${c.frontCamera !== false ? 'front' : 'back'}`,
      `output=${c.audioOutput}`,
      `quality=${c.videoQuality}`,
      `rich-voice=${c.richerAudio ? 'yes' : 'no'}`,
      `volume=${Math.round(levelRef.current * 100)}%`,
      `alert=${c.alertSound}`,
      `vibration=${c.alertVibration}`,
      `controls=${c.controls}`,
      `diagnostics=${c.diagnostics ? 'yes' : 'no'}`,
    ];
    Journal.mark(`settings:${bits.join(',')}`).catch(() => { /* noop */ });
  }, [cfg?.pair?.id]);

  /**
   * Diagnostics, wherever they reach.
   *
   * Four things follow this switch: the logs, which go quiet; the
   * journal's periodic sampling, which stops on the native side; the
   * pace at which the connection is measured; and the technical lines,
   * which are handed to the screen further down. The exchange of
   * journals is in the effect that sends them.
   *
   * It runs at the first reading of the settings as well, not only at a
   * change: before that the logs are silent, which is the quiet choice
   * for whoever never turns this on.
   */
  useEffect(() => {
    const on = !!cfg?.diagnostics;
    setLogging(on);
    Journal.sampling(on).catch(() => { /* noop */ });
    sessionRef.current?.setDiagnostics(on);
  }, [cfg?.diagnostics]);

  /**
   * The camera button follows the connection in use.
   *
   * Giving it to the session is not enough: the button is looked at
   * with the video off as well, and that is where it says which camera
   * will open.
   */
  useEffect(() => {
    if (cfg) setFrontCamera(cfg.frontCamera !== false);
  }, [cfg?.frontCamera, cfg?.pair?.id]);

  const resetPeerMemory = useCallback(() => {
    // The memory of how the other person was, too: this is somebody
    // else, and their first messages are not "changes" with respect to
    // the previous one - nor heard as changes at all.
    peerStateRef.current = {};
    peerStateHeard.current = false;
    // Our own buttons say what OUR session is doing, which may have
    // been put back already - the camera restored after an update
    // showed a lit picture under a dark button.
    setVideoOn(sessionRef.current?.isVideoEnabled() === true);
    setAudioOn(sessionRef.current?.isAudioEnabled() ?? true);
    setLocalStream(null);
    setLocalAspect(undefined);
    setRemoteStream(null);
    setRemoteHasVideo(false);
    setPeerState({ audio: true, video: false });
    setPeerSeen(false);
    setPeerVp9(false);
    setConnState('new');
    connStateRef.current = 'new';
  }, []);

  /**
   * The connection left by the last move, and whether one was inside
   * its channel: the way back, at the top of the channel.
   *
   * Kept on the phone, not only while Duetto runs: an update closes the
   * app and opens it again, and so does Android when it reclaims it,
   * and the way back went with it. A pair gone meanwhile shows none
   * (see backName).
   */
  const [previousPair, keepPreviousPair] = useState<{ id: string; wasIn: boolean } | null>(null);
  const setPreviousPair = useCallback((p: { id: string; wasIn: boolean } | null) => {
    keepPreviousPair(p);
    AsyncStorage.setItem(PREVIOUS_PAIR_KEY, JSON.stringify(p)).catch(() => { /* noop */ });
  }, []);
  useEffect(() => {
    AsyncStorage.getItem(PREVIOUS_PAIR_KEY).then((raw) => {
      const p = raw ? JSON.parse(raw) : null;
      // A move made before this was read wins over the one kept.
      if (p && typeof p.id === 'string') keepPreviousPair((now) => now ?? { id: p.id, wasIn: !!p.wasIn });
    }).catch(() => { /* none kept */ });
  }, []);

  /**
   * Switches to another connection already set up.
   *
   * There is nothing to tear down by hand: changing the pair changes
   * `connKey`, and the connection effect starts again from scratch -
   * it closes the old one, opens the new one, comes back into the
   * channel. Here we only switch off what can be seen, which would
   * otherwise stay there showing the person one has just left.
   *
   * The controls go back to the state of a freshly opened connection:
   * microphone on, camera off, no pictures. The buttons used to stay as
   * you had left them with the other person, and a "video" button lit
   * over a video that is not there is not a graphical oversight: it is
   * the button telling a lie, and pressing it switches off something
   * that was never on.
   */
  const onSwitchPair = useCallback(async (id: string) => {
    if (!cfg) return;
    const next = switchToPair(cfg, id);
    if (next === cfg) return;
    if (cfg.pair) setPreviousPair({ id: cfg.pair.id, wasIn: inChannelRef.current });
    // Moving is leaving: the same journal line, the same memory of how
    // it was, the same last exchange - and a goodbye, because from over
    // there you disappear by choice, not because the line dropped. The
    // service is not stopped: you stay reachable, on the other person.
    await putAwayChannel('pair-switch', cfg.pair?.id);
    // Coming into the next one is a resumption, not an entry: see
    // enterChannel.
    enteringBySwitch.current = true;
    audioCalmRef.current?.();
    sayGoodbye.current = true;
    setCfg(saveCfg(next));
    setPeerName(next.pair?.peerName || '');
    setPeerPresent(false);
    peerActiveRef.current = false;
    resetPeerMemory();
    stopWaiting();
    setScreen('channel');
  }, [cfg, stopWaiting, resetPeerMemory, putAwayChannel]);
  useEffect(() => { onSwitchPairRef.current = onSwitchPair; }, [onSwitchPair]);
  /**
   * Back to the connection left by the last move, as one was there:
   * inside its channel or not. Going back is a move too, so the way
   * back then leads to the one just left - two channels, to and fro.
   */
  const goBackToPair = useCallback(() => {
    if (!previousPair) return;
    Journal.mark(`pair-back:${previousPair.id.slice(0, 8)}`).catch(() => { /* noop */ });
    enterOnConnect.current = previousPair.wasIn;
    onSwitchPair(previousPair.id);
  }, [previousPair, onSwitchPair]);

  /**
   * The names of a connection, from its pencil.
   *
   * The one I give it travels nowhere: the other person does not see it
   * and will never know it. It is needed here, where the connections
   * stand in a row and without a name they all look alike. So does the
   * one the other goes by here. The one I go by with them does travel,
   * without leaving the room (Signaling.setName): on the connection in
   * use from the effect below connKey, on a waiting one from standby.ts.
   */
  const onRenamePair = useCallback(async (
    id: string, name: string, peerUse: 'none' | 'theirs' | 'mine', alias: string,
    myName: string,
  ) => {
    if (!cfg) return;
    const next = nameMyself(namePeer(renamePair(cfg, id, name), id, peerUse, alias), id, myName);
    setCfg(saveCfg(next));
  }, [cfg]);

  /**
   * Sends the other person a sound to wake them.
   *
   * It does not go through the server the way the call does: it travels
   * inside the encrypted envelope of the conversation, which is already
   * there because you are both in the channel. The server does not even
   * know it happened.
   */
  const onAlarm = useCallback((sound: string) => {
    // With its moment: a sound delivered late still says when it was sent.
    signalingRef.current?.sendSignal({ kind: 'alarm', sound: wireName(sound), at: Date.now() });
    // It is heard on this side too: whoever sends a sound must know
    // what they sent, and hear that it really left. Here, though, it
    // comes out quietly and by way of the conversation, not the alarm:
    // at full volume it would go straight into one's own microphone and
    // come back to the other person doubled, on top of what is already
    // playing over there.
    if (cueGain > 0) Alarm.play(sound, true, 0, sentGain(sound, cueGain)).catch(() => {});
    Journal.mark(`alarm-sent:${sound}`).catch(() => {});
  }, []);

  const onPaired = useCallback(async (made: PairInfo) => {
    if (!cfg) return;
    setPairingCode('');
    // Made on another server: the pair remembers it, and the app moves
    // there with it, as switching to it would.
    const pair: PairInfo = pairingServer ? { ...pairingServer, ...made } : made;
    setPairingServer(null);
    // Moving to the new pair is leaving the one in use, exactly as a
    // switch is: the channel put away, its memory written under its
    // own name. Without this the session went on as it was - camera
    // on - into a pair that had never seen it, and the new pair opened
    // on video nobody had asked for.
    if (isPaired(cfg)) {
      // And, as after a switch, the way back to it in the channel: a
      // pair made while talking to somebody else opened the new one
      // with no "Back to" - the old one was only in the settings.
      if (cfg.pair) setPreviousPair({ id: cfg.pair.id, wasIn: inChannelRef.current });
      await putAwayChannel('paired', cfg.pair?.id);
      sayGoodbye.current = true;
    }
    // It does not replace the previous connection: it stands beside it,
    // and moves to the front. Pairing with somebody else is not saying
    // you want to forget the first one.
    // The code that made it, if it was waiting, waits no more.
    const next = addPair(
      {
        ...cfg,
        pending: (cfg.pending ?? []).filter((p) => p.id !== pair.id),
        ...(pair.serverUrl ? {
          serverUrl: pair.serverUrl,
          serverKey: keyForPair(pair, cfg),
          serverRole: pair.serverRole ?? cfg.serverRole,
        } : {}),
      },
      pair,
    );
    setCfg(saveCfg(next));
    setPeerName(pair.peerName);
    setPeerPresent(false);
    peerActiveRef.current = false;
    resetPeerMemory();
    stopWaiting();
    setScreen(next.setupShown ? 'channel' : 'setup');
  }, [cfg, pairingServer, putAwayChannel, resetPeerMemory, stopWaiting]);

  /**
   * A phone with no pair yet, and a code that waits.
   *
   * The connections that take the mail - the app's own and the
   * headless presence - exist for a pair, and the very first pairing
   * has none: whoever installed Duetto, made a code, sent the link and
   * closed the screen would never hear the letter. So, while the app is
   * open and there is nothing else to listen with, a small connection
   * sits in the room of the newest waiting code, for the letter alone;
   * the server hands it over at the door of that room.
   */
  const onPairedRef = useRef(onPaired);
  useEffect(() => { onPairedRef.current = onPaired; }, [onPaired]);
  // Keyed on what matters, not on the whole configuration: a change of
  // level would otherwise tear the connection down and up again.
  const waitingRoom = !cfg || isPaired(cfg) || !isServerConfigured(cfg) || !(cfg.pending ?? []).length
    ? '' : cfg.pending![cfg.pending!.length - 1].id;
  useEffect(() => {
    if (!waitingRoom || screen === 'pairing' || screen === 'handover' || handoverQuiet) return;
    const c = cfgRef.current;
    if (!c) return;
    const sig = new Signaling(
      {
        serverUrl: c.serverUrl.trim(),
        serverKey: c.serverKey,
        invitation: c.invitation,
        room: waitingRoom,
        displayName: c.displayName || '',
        key: null,
        side: 'A',
        mode: 'listening',
      },
      {
        onMail: (items) => {
          for (const item of items) {
            const mine = (cfgRef.current?.pending ?? []).find((x) => x.id === item.room);
            if (!mine || item.payload.kind !== 'pubkey') continue;
            const made = pairFromLetter(mine, item.payload.pub, item.payload.name, 'A', item.payload.proof);
            if (!made) { Journal.mark('pairing:letter-refused').catch(() => { /* noop */ }); continue; }
            Journal.mark('paired:by-letter:unpaired').catch(() => { /* noop */ });
            onPairedRef.current(made);
            sayPaired(item.payload.name);
          }
        },
      },
    );
    sig.connect();
    return () => sig.close();
  }, [waitingRoom, screen, handoverQuiet]);

  /**
   * Leaving the server, as a member: the pairs made on it go too,
   * because without the list they cannot work, and the welcome is
   * where one lands, as a stranger.
   */
  const onLeaveServer = useCallback(async () => {
    if (!cfg) return;
    try {
      await leaveServer(cfg.serverUrl, { key: cfg.serverKey, name: cfg.displayName });
    } catch (e: any) {
      Alert.alert(t('errors.leaveFailed'), t('errors.leaveFailedBody', { why: String(e?.message || '') }));
      return;
    }
    Journal.mark('left-server').catch(() => { /* noop */ });
    let next = cfg;
    for (const p of cfg.pairs) {
      if (!p.serverUrl || p.serverUrl === cfg.serverUrl) next = forgetPair(next, p.id);
    }
    if (!isPaired(next)) stopService.current = true;
    setCfg(saveCfg({ ...next, serverUrl: cfg.serverUrl, serverRole: 'stranger' }));
    setPeerName('');
    setPeerPresent(false);
    setScreen('welcome');
  }, [cfg]);

  /**
   * The word kept true while nobody is watching.
   *
   * A phone with no pair never joins, and so never hears that it was
   * taken off the list: it went on offering connections it could not
   * open. Opening the settings with no pair is the moment to ask.
   */
  useEffect(() => {
    // The settings, and the pairing screen as well: typing a code, a
    // phone has no socket at all, and would be the last to know.
    // Only for whoever may open connections: it is the owner and the
    // members that can be taken off. A guest typing a code is a
    // stranger to the server until the pair is made, and that is not
    // a revocation.
    if ((screen !== 'settings' && screen !== 'pairing') || !cfg || isPaired(cfg)
      || !isServerConfigured(cfg) || !opensHere(cfg)) return;
    let gone = false;
    knock(cfg.serverUrl, { key: cfg.serverKey, name: cfg.displayName }).then((a) => {
      if (gone || a.role === 'unknown' || a.role === cfg.serverRole) return;
      Journal.mark(`door:${a.role}:refreshed`).catch(() => { /* noop */ });
      setCfg((prev) => (prev ? saveCfg({ ...prev, serverRole: a.role }) : prev));
      if (a.role === 'stranger') setScreen('welcome');
    }).catch(() => { /* not reachable: the word stays as it was */ });
    // And a thread kept at the door while one stays here: taken off
    // the list meanwhile, the screen resets by itself.
    const stop = opensHere(cfg)
      ? watchDoor(cfg.serverUrl, { key: cfg.serverKey, name: cfg.displayName }, (word) => {
        if (gone) return;
        Journal.mark(`door-watch:${word}`).catch(() => { /* noop */ });
        setCfg((prev) => (prev ? saveCfg({ ...prev, serverRole: 'stranger' }) : prev));
        setScreen('welcome');
        const server = displayServer(cfg.serverUrl);
        if (word === 'new-owner') Alert.alert(t('errors.newOwner'), t('errors.newOwnerBody', { server }));
        else Alert.alert(t('errors.removed'), t('errors.removedBody', { server }));
      })
      : () => { /* nothing to watch */ };
    return () => { gone = true; stop(); };
  }, [screen]);

  useEffect(() => { leaveChannelRef.current = () => { leaveChannel(true, true); }; }, [leaveChannel]);

  const onForgetPair = useCallback(async (id: string) => {
    if (!cfg) return;
    // Breaking up a connection is a real goodbye: whoever is left on
    // the other side must know it was not a drop.
    if (cfg.pair?.id === id) sayGoodbye.current = true;
    const next = forgetPair(cfg, id);
    // The other side is told - now if they are there, at their next
    // join if not: a pair broken from one side alone went on looking
    // alive on the other, with no way of noticing.
    signalingRef.current?.tellBroken(id);
    // The room on the server goes with it, if we are the one who
    // opened it: a guest cannot, and the server would say so.
    if (opensHere(cfg)) {
      forgottenRooms.current.add(id);
      signalingRef.current?.forgetRoom(id);
    }
    // With nothing left to connect to, the presence ends here; if
    // another connection remains, the phone stays reachable there.
    if (cfg.pair?.id === id && !isPaired(next)) stopService.current = true;
    setCfg(saveCfg(next));
    if (cfg.pair?.id === id) {
      setPeerName(next.pair?.peerName || '');
      setPeerPresent(false);
      peerActiveRef.current = false;
      resetPeerMemory();
      // Breaking up the last one leaves nothing to connect to, and one
      // stays in the settings, where the two ways to a pair are; if
      // another one remains, we have already moved to it.
      setScreen(isPaired(next) ? 'channel' : opensHere(next) ? 'settings' : 'welcome');
    }
  }, [cfg, resetPeerMemory]);
  useEffect(() => { onForgetPairRef.current = (id) => { onForgetPair(id); }; }, [onForgetPair]);

  // --- what is drawn -------------------------------------------------------
  /** The level as the scale draws it, in the channel and over the other screens. */
  const levelOnScale = {
    pct: Math.round(100 * 2 ** (dbOf(level) / 10)),
    level: level > 0 ? dbOf(level) : levelMinDb,
    phone: sysFraction > 0 ? dbOf(sysFraction) : levelMinDb,
    ceiling: dbOf(levelCeiling),
    min: levelMinDb,
    knobFloor: knobFloorDb ?? undefined,
    max: LEVEL_MAX_DB,
    muted: outputMuted,
  };
  // While the channel is on, the keys are Duetto's on every screen.
  const levelBubble = inChannel
    ? <LevelBubble at={levelPressAt} level={levelOnScale} route={audio.route} onPick={setLevelTo} />
    : null;

  if (screen === 'loading' || !cfg) {
    return (
      <View style={styles.center}>
        <StatusBar barStyle="light-content" />
        <ActivityIndicator size="large" color="#2f7cf6" />
      </View>
    );
  }

  if (screen === 'unread') {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <UnreadScreen trying={retrying} onRetry={retryByHand} />
      </View>
    );
  }

  /**
   * The call card's button takes us to the channel of the connection
   * that called, so it is there only while that is another connection.
   * Once we are on it - by the touch of the call's notification, or by
   * hand - "Go to the channel of …" would send us where we already are.
   */
  const callerElsewhere = callAlert?.pairId && callAlert.pairId !== cfg.pair?.id
    ? callAlert.pairId : undefined;

  /**
   * A newer Duetto, offered at a quiet moment: the app in front, on the
   * channel or in the settings, not while the two are talking or a call
   * rings; once a version, and again three days after "Later".
   */
  const asked = cfg.updateAsked;
  const updateOffer = update && appActive && !inPip
    && !(inChannel && status === 'together') && !callAlert && !diagAskedBy
    && !(asked && asked.version === update.version && Date.now() - asked.at < UPDATE_ASK_AGAIN_MS)
    ? update : null;
  const updateAnswered = (how: 'now' | 'later') => {
    if (!updateOffer) return;
    Journal.mark(`update:${how}:${updateOffer.via}:${updateOffer.version}`).catch(() => { /* noop */ });
    setCfg((prev) => (prev
      ? saveCfg({ ...prev, updateAsked: { version: updateOffer.version, at: Date.now() } })
      : prev));
    if (how === 'now') Linking.openURL(updateOffer.url).catch(() => { /* noop */ });
  };
  const updateSheet = (
    <UpdateModal
      update={updateOffer}
      onUpdate={() => updateAnswered('now')}
      onLater={() => updateAnswered('later')}
    />
  );

  if (screen === 'welcome') {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <WelcomeScreen
          initial={cfg}
          arrived={arrived}
          accept={accepting}
          onHandover={onHandoverScanned}
          onDone={(next, knocked, code, pub, secret) => {
            // Opened by a link, or by "accept": the two ways a phone
            // with a pair reaches another server without meaning to
            // move; "change server" is the third way in, and means it.
            const handedOver = accepting || !!arrivedRef.current;
            forgetArrived();
            const wasAccepting = handedOver;
            setAccepting(false);
            Journal.mark(`door:${next.serverRole || 'unknown'}`).catch(() => { /* noop */ });
            setPairingCode(code || '');
            setPairingPub(pub || '');
            setPairingSecret(pub ? secret || '' : '');
            /*
             * Two ways to come out of the welcome with a pair in use.
             * "Change server" moves the pair along: its server is
             * rewritten, and one goes back in. Accepting an invitation
             * on another server does not: the pair in use keeps its
             * server, and the new one is where a pair is made next -
             * the pairing opens there at once, and the pair it makes
             * remembers that server. Backing out of it puts the phone
             * back on the pair's server as if nothing had happened.
             */
            const elsewhere = wasAccepting && isPaired(next) && !!next.pair?.serverUrl
              && next.serverUrl !== next.pair.serverUrl;
            if (elsewhere) {
              Journal.mark('door:elsewhere:to-pair').catch(() => { /* noop */ });
              setPairingServer({
                serverUrl: next.serverUrl, serverKey: next.serverKey, serverRole: next.serverRole,
              });
              setScreen('pairing');
              return;
            }
            /*
             * A code accepted on the server in use leaves the connection
             * in use as it is: only the word the door said is kept.
             * Written over with what the welcome had - the invitation
             * field among it, always empty there - it looked like
             * another connection, was rebuilt, came back into the
             * channel and in front of the pairing under way, which
             * closed half done: on 26 October the moto finished the
             * pair alone, and the POCO never had it.
             */
            if (code && isPaired(cfg) && next.serverUrl === cfg.serverUrl) {
              setCfg((prev) => (prev && prev.serverRole !== next.serverRole
                ? saveCfg({ ...prev, serverRole: next.serverRole })
                : prev));
            } else {
              setCfg(saveCfg(alignPairServer(next)));
            }
            // With a code - typed, scanned, or opened as a link - the
            // pairing, which runs it: a phone already paired is adding
            // a pair, and used to be sent back into the channel with
            // the code dropped on the floor. Without one: already
            // paired, the pair has just moved to the new server with
            // us and there is nothing to do but go back in. Just come in
            // - an invitation spent, a free server taken - the code for
            // the other phone: it is the one thing left to do, and in
            // the settings, among the boxes, the people who had just
            // come in with an invitation stopped there, never to make
            // it. Otherwise the settings, where one sees where one is.
            const cameIn = opensHere(next) && (!!knocked.adopted
              || next.serverRole !== cfg.serverRole || next.serverUrl !== cfg.serverUrl);
            setScreen(code ? 'pairing' : isPaired(next) ? 'channel' : cameIn ? 'pairing' : 'settings');
          }}
          // From the settings there is somewhere to go back to; at the
          // first start there is not.
          // Back is the settings, paired or not: a phone with no pair
          // used to be sent to the pairing, which opened on a code.
          onClose={isServerConfigured(cfg)
            ? () => { forgetArrived(); setAccepting(false); setScreen('settings'); }
            : undefined}
        />
        {levelBubble}
      </View>
    );
  }

  if (screen === 'handover' && handover) {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        {'qr' in handover ? (
          <HandoverScreen
            mode="take"
            qr={handover.qr}
            onTaken={onTaken}
            onClose={() => { setHandover(null); setScreen('welcome'); }}
          />
        ) : (
          <HandoverScreen
            mode="give"
            cfg={currentCfg}
            left={handover.left}
            quiet={quietForHandover}
            wake={wakeAfterHandover}
            moving={handoverMoving}
            emptied={emptyAfterHandover}
            onClose={(done) => {
              setHandover(null);
              setGiving(false);
              setScreen(done ? 'welcome' : 'settings');
            }}
          />
        )}
      </View>
    );
  }

  if (screen === 'settings') {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <SettingsScreen
          initial={cfg}
          levellerUsable={levellerUsable}
          onVolumeTest={runVolumeTest}
          onChangeServer={() => setScreen('welcome')}
          onLeaveServer={onLeaveServer}
          onHandover={() => {
            Journal.mark('handover:give:open').catch(() => { /* noop */ });
            setHandover({});
            setScreen('handover');
          }}
          onForgetPair={onForgetPair}
          onSwitchPair={onSwitchPair}
          onRenamePair={onRenamePair}
          // No existing connection is touched: the new one is added, if
          // and when it succeeds.
          onRepair={() => { setScreen(opensHere(cfg) ? 'pairing' : 'welcome'); }}
          onHaveCode={() => { setAccepting(true); setScreen('welcome'); }}
          onClose={isPaired(cfg) ? () => setScreen('channel') : undefined}
          onOpenSetup={() => { setSetupFrom('settings'); setScreen('setup'); }}
          reportsOpen={reportsOpen}
          update={update}
          onReport={sendReport}
          onInviteToWorkItem={sendInviteNote}
          onInviteNoted={(code) => signalingRef.current?.sendInviteNoted(code)}
          onQualityChange={(q) => applyQuality(q, true)}
          canInvite={canInvite}
        canAddPair={canAddPair}
        people={people}
        invitations={invitations}
        inviteAnswer={inviteAnswer}
        onAskPeople={() => signalingRef.current?.askPeople()}
        onInvite={(name) => signalingRef.current?.askInvite(name)}
        onForget={(name) => signalingRef.current?.forgetPerson(name)}
        onForgetInvitation={(code) => signalingRef.current?.forgetInvitation(code)}
        // Only what is still a code: a letter taken makes a pair with
        // the same id, and that row is a connection now.
        pending={(cfg.pending ?? []).filter((p) => !cfg.pairs.some((x) => x.id === p.id))}
        onForgetPending={(id) => {
          // The wait goes on the server, and the room with it unless
          // somebody has come in meanwhile.
          signalingRef.current?.forgetPending(id);
          forgottenRooms.current.add(id);
          setCfg((prev) => (prev
            ? saveCfg({ ...prev, pending: (prev.pending ?? []).filter((x) => x.id !== id) })
            : prev));
        }}
        onLive={(patch) => setCfg((prev) => {
            if (!prev) return prev;
            const next = saveCfg({ ...prev, ...patch });
            // The audio options have to be applied as well: the
            // ceiling right away, the processing on reopening the
            // microphone.
            if ('richerAudio' in patch) applyAudio(next.richerAudio, true);
            if ('shortPackets' in patch) applyShortPackets(next.shortPackets, true, true);
            if ('videoCodec' in patch) sessionRef.current?.setVideoCodec(next.videoCodec);
            return next;
          })}
          vp9Here={localVp9}
          vp9Peer={peerVp9}
          diagAsk={isPaired(cfg) ? {
            name: shownName,
            // Their hello says it; their journal only for an older app,
            // whose hello does not - or turning them off over there would
            // go unseen here for a day.
            theirsOn: peerState.diagnostics === true
              || (peerState.diagnostics === undefined && theirJournal),
            // Their hello heard, without the word: an app too old to
            // understand the request - unless their journal says it all.
            tooOld: !!peerState.version && peerState.diagnostics === undefined && !theirJournal,
            state: askState, onAsk: askDiagnostics,
          } : undefined}
        />
        {/* A call found in the settings too: one may be adjusting the
            volume with the phone at arm's length. */}
        {callAlert ? <CallAlert
          text={callAlert.text}
          onClose={() => setCallAlert(null)}
          switchName={callerElsewhere ? switchName(callerElsewhere) : undefined}
          onSwitch={callerElsewhere ? () => switchToCaller(callerElsewhere) : undefined}
        /> : null}
        {diagAskedBy ? <DiagnosticsAskCard
          name={askerName(cfg)}
          onYes={() => answerAsk('on')}
          onLater={() => answerAsk('later')}
          onNo={() => answerAsk('no')}
        /> : null}
        {updateSheet}
        {levelBubble}
      </View>
    );
  }

  if (screen === 'setup') {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <SetupScreen
          onDone={async () => {
            if (!cfg.setupShown) {
              // `setupShown` belongs to the app - a screen shown once
              // in the phone's life - but the saving goes through there
              // all the same, so that the pair's settings stay in
              // line.
              setCfg(saveCfg({ ...cfg, setupShown: true }));
            }
            setScreen(setupFrom === 'settings' ? 'settings' : 'channel');
          }}
        />
        {levelBubble}
      </View>
    );
  }

  if (screen === 'pairing') {
    return (
      <View style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <PairingScreen
          cfg={pairingServer ? { ...cfg, ...pairingServer } : cfg}
          role={pairingServer ? pairingServer.serverRole : cfg.serverRole}
          joinWith={pairingCode}
          joinWithKey={pairingPub}
          joinWithSecret={pairingSecret}
          onHaveCode={() => { setAccepting(true); setScreen('welcome'); }}
          onRefused={(reason) => {
            // Not what we thought we were here: the welcome knocks
            // again and finds out what we are now.
            Journal.mark(`refused:${reason}`).catch(() => { /* noop */ });
            setCfg((prev) => (prev ? saveCfg({ ...prev, serverRole: 'stranger' }) : prev));
            setPairingCode('');
            setScreen('welcome');
          }}
          onPaired={onPaired}
          onPending={(p) => setCfg((prev) => (prev
            ? saveCfg({ ...prev, pending: [...(prev.pending ?? []).filter((x) => x.id !== p.id), p] })
            : prev))}
          onPendingGone={(id) => {
            forgottenRooms.current.add(id);
            setCfg((prev) => (prev
              ? saveCfg({ ...prev, pending: (prev.pending ?? []).filter((x) => x.id !== id) })
              : prev));
          }}
          // Before the first pairing, a guest goes back to the welcome:
          // there is nothing in the settings yet worth going back to.
          // Whoever may open connections goes to the settings, as at
          // the start of the app: the welcome would ask again for the
          // server just come in to.
          onBack={() => {
            // Out of a pairing begun on another server, with no pair
            // made there: nothing to put back, the app's own server
            // never left the pair's.
            setPairingServer(null);
            setScreen(isPaired(cfg) || opensHere(cfg) ? 'settings' : 'welcome');
          }}
        />
        {levelBubble}
      </View>
    );
  }

  return (
    <View style={styles.safe}>
      <StatusBar barStyle="light-content" />
      <ChannelScreen
        onMenuOpen={(open) => { menuOpenRef.current = open; setMenuOpen(open); }}
        pip={inPip}
        connectionName={connectionName}
        peerName={shownName}
        peerAvatar={face}
        peerPresent={peerPresent}
        peerDetached={peerDetached}
        peerTornDown={peerTornDown}
        peerTornDownBy={peerTornDownBy}
        videoStats={videoStats}
        peerSendDelay={peerState.sendDelay ?? null}
        peerRecvDelay={peerState.recvDelay ?? null}
        delayTotalOnly={cfg.delayTotalOnly}
        qualityLabel={t(`quality.${(VIDEO_PROFILES[cfg.videoQuality] ?? VIDEO_PROFILES.standard).key}`)}
        showStats={cfg.diagnostics}
        controls={cfg.controls}
        onSelectControls={(v) => setCfg((prev) => {
          if (!prev) return prev;
          // The same word as from the settings, said from the picture:
          // saved at once, for this connection like every setting.
          return saveCfg({ ...prev, controls: v });
        })}
        news={notice}
        newsStays={!!notice && notice === stayingNotice}
        onNewsRead={() => setNotice(null)}
        // The screen is given the LEVEL, not the gain: it is the number
        // that says how loud you are hearing the other person.
        ownGain={appliedGain}
        peerGain={outputMuted ? 0 : level}
        levelDb={levelOnScale}
        systemVolume={systemVolume}
        onChangeLevel={changeLevel}
        wakeAt={controlsWakeAt}
        onToggleOutputMute={toggleOutputMute}
        onTalkThrough={(on) => sessionRef.current?.talkThrough(on)}
        talkButton={cfg.talkButton !== false}
        // Taken away from where it shows: said what that means, and
        // where it comes back from, before doing it.
        onHideTalkButton={() => {
          Alert.alert(t('channel.talkButtonHideTitle'), t('channel.talkButtonHideBody', { who: shownName || t('channel.theOther') }), [
            { text: t('channel.talkButtonKeep'), style: 'cancel' },
            {
              text: t('channel.talkButtonHide'),
              onPress: () => {
                Journal.mark('talk-button:hidden:channel').catch(() => {});
                setCfg((prev) => (prev ? saveCfg({ ...prev, talkButton: false }) : prev));
              },
            },
          ]);
        }}
        heardThrough={heardThrough}
        answerHeard={heardThroughAnswer}
        levelChoice={levelWanted ? 'on' : 'off'}
        levellerState={levellerState}
        // The same setting as in the Settings, for this connection.
        onLevelChoice={!levellerUsable ? undefined : (c) => setCfg((prev) => {
          if (!prev) return prev;
          Journal.mark(`command:level-voice:${c}`).catch(() => { /* noop */ });
          return saveCfg({ ...prev, levelVoice: c === 'on' });
        })}
        onSetLevel={setLevelTo}
        versionWarning={versionWarning}
        frontCamera={frontCamera}
        quality={cfg.videoQuality}
        onSelectQuality={(q) => applyQuality(q, true)}
        localStream={localStream}
        remoteStream={remoteStream}
        // The one to show, not the true one: see shownStatus, and
        // throughLink for a server lost under a conversation.
        status={screenStatus}
        serverNote={!throughLink ? undefined
          : serverRestarting ? t('channel.serverRestartingLinkHolds')
            : t('channel.noServerLinkHolds')}
        serverRestarting={serverRestarting}
        connectionState={connState}
        audioOn={audioOn}
        videoOn={videoOn}
        cameraBusy={cameraBusy || videoSettling}
        peerState={peerState}
        remoteHasVideo={remoteHasVideo && peerState.video}
        remoteVideoKey={remoteVideoKey}
        localVideoKey={localVideoKey}
        localAspect={localAspect}
        remoteAspect={peerState.aspect}
        knockPending={knockPending}
        audioRoute={audio.route}
        btBattery={audio.route === 'BLUETOOTH' ? btBattery : null}
        audioRoutes={audio.available}
        onToggleAudio={() => {
          if (!sessionRef.current || !inChannelRef.current) {
            // Out of the channel: what is wanted on entering.
            const want = !audioOnRef.current;
            audioOnRef.current = want;
            setAudioOn(want);
            noteHowItIs(cfg?.pair?.id);
            Journal.mark(`audio:wanted:${want ? 'on' : 'off'}`).catch(() => {});
            return;
          }
          sessionRef.current.markHand('audio');
          const on = sessionRef.current.toggleAudio();
          setAudioOn(on);
          noteHowItIs(cfg?.pair?.id);
          Journal.mark(`audio:${on ? 'on' : 'off'}`).catch(() => {});
          cue(on ? 'cue_audio_on' : 'cue_audio_off');
        }}
        onVoiceBoth={voiceBoth}
        // Never with an argument: one would be taken for `quiet`.
        onToggleVideo={() => { sessionRef.current?.markHand('video'); onToggleVideo(); }}
        onSwitchCamera={() => {
          const s = sessionRef.current;
          if (!s || !inChannelRef.current) {
            // Out of the channel: the next session opens with it.
            const front = !(cfgRef.current?.frontCamera !== false);
            setFrontCamera(front);
            setCfg((prev) => (prev ? saveCfg({ ...prev, frontCamera: front }) : prev));
            Journal.mark(`camera:wanted:${front ? 'front' : 'back'}`).catch(() => {});
            return;
          }
          // The truth lives in the session, with the video off too: it
          // is the session that remembers which camera will open.
          s.markHand('camera');
          const front = s.switchCamera();
          setFrontCamera(front);
          cue('cue_camera');
          // If the choice is not written down, the next session starts
          // from the front one again and it has to be turned round
          // every time.
          setCfg((prev) => (prev ? saveCfg({ ...prev, frontCamera: front }) : prev));
          Journal.mark(`camera:${front ? 'front' : 'back'}`).catch(() => {});
        }}
        onSelectRoute={audio.select}
        onKnock={() => {
          signalingRef.current?.knock();
          // A bell's ding, quietly, on this side too: the call
          // leaves towards a phone far away and from here nothing would
          // be heard - the button just blinks. Knowing that it left is
          // worth as much as sending it.
          if (cueGain > 0) Alarm.play('bell', true, KNOCK_ECHO_MS, sentGain('bell', cueGain)).catch(() => {});
          Journal.mark('knock').catch(() => {});
        }}
        onLeave={leaveChannel}
        leaving={leaving}
        onAlarm={onAlarm}
        /**
         * The zoom stays over here: it changes how I look, not what
         * they see. It goes into the journal all the same, because it
         * explains a framing that would not add up on rereading later.
         */
        onZoom={(z) => {
          Journal.mark(z > 1.01 ? `zoom:${z.toFixed(1)}x` : 'zoom:full')
            .catch(() => {});
        }}
        onOpenSettings={() => setScreen('settings')}
        backName={backName(cfg)}
        onBack={goBackToPair}
        onCall={onCall}
        pairBroken={!!cfg.pair?.brokenByPeer}
        battery={battery}
        network={network}
        entered={inChannel}
        onEnter={() => { leftByHandAt.current = 0; Journal.mark('command:enter-card').catch(() => {}); enterChannel(); }}
        openInto={cfg.openInto ?? 'door'}
        onEnterAlways={() => {
          // Said from the door itself: from now on the app goes in by
          // itself, and it goes in now.
          setCfg((prev) => (prev ? saveCfg({ ...prev, openInto: 'channel' }) : prev));
          leftByHandAt.current = 0;
          Journal.mark('command:enter-always').catch(() => {});
          enterChannel();
        }}
      />
      {/* Over a menu open in the channel, the scale the keys move: the
          channel's own is under the menu, with the controls. */}
      {menuOpen && !inPip ? levelBubble : null}
      {/* Not in the little window of picture-in-picture: it would
          cover the picture, and nobody can touch it away there. The
          yellow fills the little window instead, for half a minute. */}
      {callAlert && inPip && callBand ? <CallBand text={callAlert.text} /> : null}
      {callAlert && !inPip ? <CallAlert
          text={callAlert.text}
          onClose={() => setCallAlert(null)}
          switchName={callerElsewhere ? switchName(callerElsewhere) : undefined}
          onSwitch={callerElsewhere ? () => switchToCaller(callerElsewhere) : undefined}
        /> : null}
      {/* Asked for this phone's diagnostics: see diagnosticsAsk.ts. */}
      {diagAskedBy && !inPip ? <DiagnosticsAskCard
          name={askerName(cfg)}
          onYes={() => answerAsk('on')}
          onLater={() => answerAsk('later')}
          onNo={() => answerAsk('no')}
        /> : null}
      {updateSheet}
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0b0e14' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0b0e14' },
});
