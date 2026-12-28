/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { Foreground, Journal, Alarm, Heartbeat } from 'duetto-platform';
import {
  loadConfig, saveConfig, addPair, isPaired, isServerConfigured, pairFileKey, peerShown,
  markPairBroken, ALERT_GAIN,
} from './config';
import { interfaceHolds, letGo, takeCharge } from './inCharge';
import { pairFromLetter } from './pairing';
import { Signaling } from './signaling';
import { attachWatchdog, Watchdog } from './watchdog';
import { t, momentText } from './i18n';
import { alarmLabel } from './alarms';
import { logger, setLogging } from './log';
import { VERSION_LABEL, BUILD } from './version';
import { PROTOCOL_SAID } from './protocol';
import { refreshStandby, stopStandby } from './standby';
import { keepCall } from './callsUnseen';
import { sendJournalOver } from './journalSwap';
import { callerInUse, CallOutcome } from './notificationCall';
import { onNewDay } from './dayTurn';
import { alertSaid } from './alertWords';
import {
  deliverAsk, answerHeard, noteAskedOfUs, noteTheirJournal, said as saidOfThem,
} from './diagnosticsAsk';

/**
 * Presence with no interface.
 *
 * This is what runs after the phone reboots: a native service starts the
 * JavaScript engine without opening the app (see PresenceService.kt) and
 * runs the task at the bottom of this file, which brings the listening
 * connection back up. From that moment you are reachable again and you
 * get the notification when the other person enters the channel,
 * without having touched anything.
 *
 * It does not "open the app by itself": since Android 10 starting an
 * interface from the background is forbidden. The app opens when you
 * touch the notification.
 */

let signaling: Signaling | null = null;

/**
 * The same watchdog the interface uses, because for years this path ran
 * without one - and this is the path the app exists for. After a
 * reboot, with the screen off, JavaScript's own timers do not fire: a
 * socket that died silently stayed dead until the server's unhurried
 * heartbeat tripped over it, minutes later, while the phone believed
 * itself reachable. The native heartbeat and the network's
 * announcements are events, and events arrive even here.
 */
let watchdog: Watchdog | null = null;

/**
 * The interface has a connection of its own.
 *
 * This is here so that one phone never holds two: the server keeps one
 * seat per side, and the second connection would push the first out,
 * back and forth, forever. The app says so when it opens its own and
 * when it closes it - each interface for itself: see inCharge.ts.
 */

/**
 * The interface went away without anybody asking it to.
 *
 * Not the same thing as leaving: there, somebody chose; here, a phone
 * tore the app down. We remember it so we can tell the other side, as
 * soon as the headless presence reopens the connection.
 */
let tornDown = false;
/** how recent a swipe out of the recents must be to explain a teardown */
const RECENTS_WINDOW_MS = 60_000;

export function interfaceInCharge(who: object, alive: boolean, closedByThePhone = false) {
  if (alive) {
    takeCharge(who);
    return;
  }
  // Torn down with another one open: nobody saw us disappear.
  if (letGo(who) && closedByThePhone) tornDown = true;
}

/**
 * The placeholder name, in both languages.
 *
 * A phone that has never been given a name introduces itself with this,
 * and the other side must not read it as a person's name. The Italian
 * one is still around: it travelled to the other phone before this file
 * spoke English, and it is stored there.
 */
const NO_NAME = ['Someone', 'Qualcuno'];
export const isRealName = (name?: string | null): boolean =>
  !!name && !NO_NAME.includes(name);
const named = (name: string) => isRealName(name);

/**
 * How to say out loud what killed the app.
 *
 * It lives here because two callers need it: the app, and the headless
 * presence below. A phone that has just got back on its feet can find
 * the other one in either state, and the story has to be the same.
 */
/** The cause of a death, as a sentence: the same words on both phones. */
function deathWhy(cause: string): string {
  if (cause.startsWith('updated:')) {
    return t('death.updatedNamed', { name: cause.slice('updated:'.length) });
  }
  return t(`death.${{
    'out-of-memory': 'outOfMemory',
    crash: 'crashed',
    'native-crash': 'crashed',
    frozen: 'frozen',
    // Not a person stopping the app, whatever the cause's name says: it
    // is Android's REASON_USER_STOPPED, an Android user stopped - a work
    // profile paused, a private space locked - with its apps. The name
    // stays, as the other phones know the cause by it.
    'force-stopped': 'profileStopped',
    'closed-by-user': 'closed',
    'too-many-resources': 'resources',
    'permissions-changed': 'permissions',
    signal: 'phoneClosedIt',
    other: 'phoneClosedIt',
    'updated-self': 'updatedDuetto',
    'updated-webview': 'updatedWebview',
  }[cause] ?? 'unknown'}`);
}

/** The parts of Android that get updated most, by their package. */
const KNOWN_PARTS: Record<string, string> = {
  'com.google.android.gms': 'Google Play Services',
  'com.android.vending': 'Google Play Store',
  'com.android.chrome': 'Chrome',
  'com.google.android.tts': 'Speech Services by Google',
  'com.google.android.inputmethod.latin': 'Gboard',
  'com.google.android.googlequicksearchbox': 'Google',
};

/**
 * The cause of a death, with the updates told apart.
 *
 * Android closes an app when something it uses is updated - on 9
 * October the Play Store updated Android System WebView at 20:22, and
 * Duetto went with it - and says so only in the description: "stop
 * com.google.android.webview due to installPackageLI". The cause itself
 * reads "unknown", and the story said "nobody knows why".
 *
 * An update can also close the app twice. If the app is back up before
 * Android has finished replacing it, it is closed again a couple of
 * seconds later, and that one is written "closed by the user", with
 * "stop com.duetto due to pkg removed". Only the last closing is read,
 * and the notice told of an app closed by hand after an update. An
 * uninstall writes the same words, and needs no notice either: whoever
 * uninstalled knows.
 */
export function deathCause(
  m: { cause: string; description?: string; updatedName?: string },
): string {
  const up = /stop\s+(\S+)\s+due to (?:installPackage|pkg removed)/i.exec(m.description || '');
  if (up) {
    const pkg = up[1];
    if (pkg === 'com.duetto') return 'updated-self';
    // Trichrome is the code WebView and Chrome share: updating it is
    // updating WebView.
    if (/webview|trichrome/i.test(pkg)) return 'updated-webview';
    // Named, so that "one of its components" says which: by the table
    // first, since Android often keeps other packages out of sight, then
    // by the name the phone gives it, then by the package itself. The
    // name travels inside the cause, and the other phone says it as it
    // is; commas and line breaks would break the journal's rows.
    const name = KNOWN_PARTS[pkg] || m.updatedName || pkg;
    return `updated:${name.replace(/[,\r\n]+/g, ' ').trim()}`;
  }
  if (/installPackage|PackageUpdate/i.test(m.description || '')) return 'updated-self';
  return m.cause;
}

/** The moment of a death, as this phone would say it aloud. */
function deathWhen(when: number): string {
  return t('death.atTime', { time: momentText(when) });
}

/**
 * The same story, for a death of our own: the phone closed Duetto, and
 * from then until this very moment nobody could reach this phone. It is
 * the only phone that can tell it, and the person holding it is the one
 * who can do something about it.
 *
 * Except when it may not have been the phone. "Closed by the user" is
 * what Android writes for Force stop in the settings, for a swipe out of
 * the recents on the phones where that stops apps, and for a cleaning
 * app that stops it, without saying which. On 6 November a force stop
 * made for a test came back as "The phone closed Duetto: the app was
 * closed", with the battery advice, as if the phone had done it. So the
 * three ways are named, and the advice is for when the person did not
 * close it. A force stop through adb is written the same way, but only
 * whoever develops the app uses it, and knows.
 *
 * Where Android says who asked, and it was the settings, the person did
 * it: they are told so plainly, with no advice (see closedFromSettings).
 *
 * And the battery advice only where the phone's limits can be the
 * cause: see batteryMayHelp.
 */
export function myDeathStory(when: number, cause: string, description?: string): string {
  if (cause === 'closed-by-user') {
    if (closedFromSettings(description)) {
      return t('death.mineClosedInSettingsStory', { when: deathWhen(when) });
    }
    return t('death.mineClosedStory', { when: deathWhen(when) });
  }
  if (!batteryMayHelp(cause)) {
    return t('death.mineStoryNoAdvice', { when: deathWhen(when), why: deathWhy(cause) });
  }
  return t('death.mineStory', { when: deathWhen(when), why: deathWhy(cause) });
}

/**
 * The closings the battery advice can do nothing about.
 *
 * "Lift the background limits" is the cure when the phone itself closed
 * Duetto, to save power or memory: a signal, "other", a closing for
 * consumption or for memory, one Android does not name. It was said
 * after every death, though, and after an error of Duetto's own, a
 * freeze, Android updating a part of itself or a stopped profile it
 * sent the person to the battery settings for a cause that is not
 * there.
 */
const NOT_THE_BATTERY = [
  'crash', 'native-crash', 'frozen', 'start-failed', 'dependency-died', 'self-exit',
  'force-stopped',
];

function batteryMayHelp(cause: string): boolean {
  // updated-self, updated-webview, updated:<name>
  if (cause.startsWith('updated')) return false;
  return !NOT_THE_BATTERY.includes(cause);
}

/**
 * The processes the phone's settings close apps from.
 *
 * HyperOS writes who asked for a force stop. On 7 November, Force stop
 * from App info came back "stop com.duetto due to from
 * process:com.miui.securitycenter" - on Xiaomi phones App info lives in
 * the Security app - while a force stop through adb gave a pid. Phones
 * closer to plain Android keep App info in Settings itself.
 *
 * Only the whole name counts. The Security app also runs
 * "com.miui.securitycenter.remote" and "com.miui.securitycenter:ui", and
 * a closing from a process never seen doing it keeps the three ways. If
 * one day the Security app closes Duetto by itself from that very
 * process, the notice will say "you closed it": in the POCO's journals,
 * from 7 October on, it never did.
 */
const SETTINGS_PROCESSES = ['com.miui.securitycenter', 'com.android.settings'];

function closedFromSettings(description?: string): boolean {
  const asked = /\bfrom process:(\S+)/.exec(description || '');
  return !!asked && SETTINGS_PROCESSES.includes(asked[1]);
}

export function deathStory(
  when: number, cause: string, name: string, back?: number, channel = '',
): string {
  const who = named(name) ? name : t('death.theOther');
  const why = deathWhy(cause);
  // "Not reachable since 12:00:03": to the second, like every other
  // moment the notifications say.
  const whenSaid = t('death.sinceTime', { time: momentText(when) });

  /**
   * The time of the return, down to the second.
   *
   * It is sent by whoever came back, because they are the only ones who
   * know it: if we were disconnected at that moment, their message
   * reaches us when WE reconnect, and "now" would be the time of our own
   * return. It happened: "disappeared at 17:00, now (19:32) it is back",
   * where 19:32 was the moment the reader came back. An older Duetto
   * does not send it, and then we fall back on now, which is what we
   * used to do.
   */
  const backAt = momentText(back && back > 0 ? back : Date.now());

  return t('death.story', {
    who, when: whenSaid, why, back: backAt, channel: inTheChannel(channel),
  });
}

/** " in the channel Home", or nothing for a connection with no name. */
export function inTheChannel(name?: string): string {
  const n = (name || '').trim();
  return n ? t('presence.inTheChannel', { name: n }) : '';
}

/** " Home", to follow a "channel" the sentence already has. */
export function channelName(name?: string): string {
  const n = (name || '').trim();
  return n ? t('presence.channelName', { name: n }) : '';
}

/**
 * The words of the alerts and of the quiet news, the same from the app
 * and from the presence without a window. Every one of them names the
 * channel, when it has a name - one may not remember which one one was
 * left in - and says the moment to the second.
 */
export const news = {
  /** they pressed Call; or sent a sound, whose name goes in brackets */
  called: (who: string, channel: string, at: number, sound?: string) => {
    const o = { who, channel: inTheChannel(channel), when: momentSaid(at, 'atTime'), sound: sound ?? '' };
    if (sound) return named(who) ? t('alert.alarmFrom', o) : t('alert.alarm', o);
    return named(who) ? t('alert.calledYouFrom', o) : t('alert.calledYou', o);
  },
  /** the simple alert from the standing notification's button: sent, or nobody to hear it */
  callFromNotification: (who: string, channel: string, sent: boolean) => {
    const o = { who, channel: inTheChannel(channel) };
    if (sent) return named(who) ? t('alert.alertSentTo', o) : t('alert.alertSent', o);
    return named(who) ? t('alert.alertNotSentTo', o) : t('alert.alertNotSent', o);
  },
  /** they came into the channel while we were not there */
  inChannel: (who: string, channel: string, at: number) => {
    const o = { who, channel: channelName(channel), when: momentSaid(at, 'sinceTime') };
    return named(who) ? t('alert.inChannelFrom', o) : t('alert.inChannel', o);
  },
  /**
   * Where the other side of a connection not in use stands, in the
   * standing notification's words - in the channel, waiting, Duetto
   * switched off, unreachable - since when. The connection's name goes
   * in front, as Android writes it (see Notifier.showPairNote).
   */
  pairState: (who: string, state: 'in' | 'waiting' | 'detached' | 'unreachable', at: number) => {
    const name = named(who) ? who : t('presence.theOther');
    const o = { who: name.charAt(0).toUpperCase() + name.slice(1), when: momentSaid(at, 'sinceTime') };
    return t(`alert.${{ in: 'pairIn', waiting: 'pairWaiting', detached: 'pairDetached', unreachable: 'pairUnreachable' }[state]}`, o);
  },
  /** somebody paired with us through a link of ours */
  paired: (who: string, at: number) => {
    const o = { who, when: momentSaid(at, 'atTime') };
    return named(who) ? t('alert.pairedWith', o) : t('alert.paired', o);
  },
  /** back after more than a minute away */
  reachable: (who: string, channel: string, at: number) => t('news.reachableAgain', {
    who: named(who) ? who : t('death.theOther'),
    channel: inTheChannel(channel),
    when: momentSaid(at, 'sinceTime'),
  }),
};

/** " at 15:45:27" or " since 15:45:27"; nothing for an unknown moment. */
function momentSaid(at: number, key: 'sinceTime' | 'atTime'): string {
  return at > 0 ? t(`presence.${key}`, { time: clockTime(at) }) : '';
}

/**
 * What the standing notification says, in one line.
 *
 * It lives here because two callers write it: the app, which knows
 * everything, and the headless presence below, which after a reboot is
 * the only thing that speaks to the user until they open the app. They
 * have to say the same words, and those are the words of the waiting
 * screen.
 *
 * The connection name is not written here: Android puts it in front of
 * the text, in italics, and it does so for every Duetto notification -
 * this line says how things are, the name says which room.
 *
 *  - "waiting": connected to the server, an alert would reach them;
 *  - "unreachable": their phone is not connected to the server, and an
 *    alert has nowhere to go.
 */
/** The same branches as presenceLine, as a short code for the journal. */
export function presenceCode(o: {
  inChannel: boolean;
  peerActive: boolean;
  peerPresent: boolean;
  detached?: boolean;
  tornDown?: boolean;
  server?: 'ok' | 'down' | 'connecting';
  throughLink?: boolean;
  restarting?: boolean;
}): string {
  if (o.server !== 'ok' && o.server !== undefined && o.throughLink) {
    return o.restarting ? 'with-peer-server-restarting' : 'with-peer-no-server';
  }
  if (o.server !== 'ok' && o.server !== undefined && o.restarting) return 'server-restarting';
  if (o.server === 'down') return 'no-server';
  if (o.server === 'connecting') return 'connecting';
  if (o.peerActive) return o.inChannel ? 'with-peer' : 'peer-in-channel';
  if (!o.peerPresent) return o.detached ? 'peer-detached' : 'peer-unreachable';
  if (!o.inChannel) return 'both-waiting';
  return o.tornDown ? 'peer-waiting-torn-down' : 'peer-waiting';
}

function presenceFirstLine(o: {
  /** we are in the channel */
  inChannel: boolean;
  /** the other person is in the channel */
  peerActive: boolean;
  /** the other person is at least connected to the server */
  peerPresent: boolean;
  /**
   * They left on purpose: they disconnected, the line did not drop.
   *
   * Worth telling apart: whoever reads "unreachable" expects them back
   * any moment, whoever reads "disconnected" knows it is up to them.
   */
  detached?: boolean;
  /**
   * They are waiting because their phone closed the app on them.
   *
   * "Waiting" suggests a choice of theirs, and on some phones it is
   * nothing of the sort: the app gets torn down on its own, at night
   * too.
   */
  tornDown?: boolean;
  /** what took their window away: a swipe out of the recents, or the phone */
  tornDownBy?: 'phone' | 'recents';
  name: string;
  /** how OUR own link to the server is doing */
  server?: 'ok' | 'down' | 'connecting';
  /**
   * Without a server, the two still linked to each other.
   *
   * The voice goes from phone to phone, not through the server: losing
   * it - a reboot, say - leaves a conversation under way going on. At
   * the reboot of 19 October the line said "waiting" and then "no
   * server" over a voice still arriving, and leaving and coming back in
   * to mend it was what broke the link that was holding.
   */
  throughLink?: boolean;
  /**
   * The server said it was going for a restart: it comes back by
   * itself, and there is nothing to do but wait.
   */
  restarting?: boolean;
  /**
   * Since when the other person is in the state the line tells, as the
   * server saw it; 0 when nobody knows, and then no time is said.
   */
  since?: number;
  /** since when WE are in our state, on the same clock; 0 = unknown */
  mySince?: number;
  /**
   * The name given to this connection, said inside the line: one may
   * not remember which channel one was left in. Empty: no name.
   */
  channel?: string;
}): string {
  // Disconnecting is a moment ("at"), waiting and being out of reach
  // are states that last ("since").
  const at = (moment: number | undefined, key: 'sinceTime' | 'atTime' = 'sinceTime') =>
    (moment && moment > 0 ? t(`presence.${key}`, { time: clockTime(moment) }) : '');
  // "In the channel Home", "Waiting in the channel Home": the name
  // reads after "channel", and where the line has no "channel" of its
  // own it brings one.
  const channel = channelName(o.channel);
  const inChannelNamed = inTheChannel(o.channel);
  const mine = at(o.mySince);
  const ours = o.inChannel
    ? t('presence.inChannel', { channel, when: mine })
    : t('presence.waiting', { channel: inChannelNamed, when: mine });
  const who = named(o.name) ? o.name : t('presence.theOther');
  const theirs = at(o.since);
  if (o.server !== 'ok' && o.server !== undefined && o.throughLink) {
    return o.restarting
      ? t('presence.withPeerServerRestarting', { channel, who })
      : t('presence.withPeerNoServer', { channel, who });
  }
  if (o.server !== 'ok' && o.server !== undefined && o.restarting) {
    return t('presence.serverRestarting', { ours });
  }
  if (o.server === 'down') return t('presence.noServer', { ours });
  if (o.server === 'connecting') return ours;
  if (o.peerActive) {
    if (!o.inChannel) return t('presence.peerInChannel', { ours, who, when: theirs });
    return mine || theirs
      ? t('presence.withPeerSince', { channel, mine, who, theirs })
      : t('presence.withPeer', { channel, who });
  }
  if (!o.peerPresent) {
    return o.detached
      ? t('presence.peerDetached', { ours, who, when: at(o.since, 'atTime') })
      : t('presence.peerUnreachable', { ours, who, when: theirs });
  }
  if (!o.inChannel) {
    return mine || theirs
      ? t('presence.bothWaitingSince', { channel: inChannelNamed, mine, who, theirs })
      : t('presence.bothWaiting', { channel: inChannelNamed });
  }
  if (o.tornDown && o.tornDownBy === 'recents') {
    return t('presence.peerWaitingRecents', { ours, who, when: theirs });
  }
  return o.tornDown
    ? t('presence.peerWaitingTornDown', { ours, who, when: theirs })
    : t('presence.peerWaiting', { ours, who, when: theirs });
}

/**
 * The standing line: how things stand, and - on a second line, read
 * with the notification opened - since when the two are available at
 * all, on the server, in the channel or waiting. Going in and out of the
 * channel moves the first line's moments, not these: they are the
 * server's (see ws.present there), and an older server says none.
 */
export function presenceLine(o: Parameters<typeof presenceFirstLine>[0] & {
  /** since when WE are available; 0 = unknown */
  myAvailable?: number;
  /** since when the other is available; 0 = unknown or away */
  peerAvailable?: number;
}): string {
  const first = presenceFirstLine(o);
  if (o.server === 'down' || o.server === 'connecting') return first;
  const since = (at?: number) => (at && at > 0 ? t('presence.sinceTime', { time: momentText(at) }).trim() : '');
  const mine = since(o.myAvailable);
  const theirs = o.peerPresent ? since(o.peerAvailable) : '';
  const who = named(o.name) ? o.name : t('presence.theOther');
  const second = mine && theirs ? t('presence.availableBoth', { mine, who, theirs })
    : mine ? t('presence.availableMine', { mine })
      : theirs ? t('presence.availableTheirs', { who, theirs })
        : '';
  return second ? `${first}\n${second}` : first;
}

/**
 * A moment down to the second, with its day when it is not today:
 * "since 15:45:27" read tomorrow morning would lie. See momentText.
 */
const clockTime = momentText;

const log = logger('[duetto-presence]');

/** Starts listening, if a pair has been set up. */
/**
 * One start at a time.
 *
 * The service was started twice within a second - the channel service
 * handing over and the system restarting us after a kill - and both
 * tasks passed the "already listening" check, because it came before
 * the reads of the configuration and the drawer. Two connections were
 * made; the server kept the newer and told the older it was replaced;
 * the older, stepping aside, closed the module's connection - which
 * was the newer one - and the phone sat alive and deaf for two hours,
 * until a screen came on. Now the second caller waits for the first.
 */
let starting: Promise<boolean> | null = null;
/** the refusal for being unavailable is journaled once, not at every try */
let saidUnavailable = false;
/** said once: the watchdog's net asks again every few minutes */
let saidBroken = false;
/** the same for a configuration that could not be read */
let saidUnread = false;
/** how often the presence sends its journal, at most: see swapJournal */
const JOURNAL_IDLE_MS = 15 * 60 * 1000;

export function startListening(): Promise<boolean> {
  if (signaling) return Promise.resolve(true);
  if (starting) return starting;
  starting = listenNow().finally(() => { starting = null; });
  return starting;
}

/** the last death of ours told at once, by its moment */
const DEATH_SHOWN_KEY = 'duetto.death-shown';

/**
 * Why Duetto was closed, said the moment it is back.
 *
 * A closing heard as a sound and the app found connecting again, with
 * no word of why: "would you rather know" - yes. Android says why the
 * last process ended as soon as the next one starts; started again by
 * itself a few seconds later, Duetto says it at once, quietly, with a
 * short sound once: the moment, the reason, and whether one was in the
 * channel - Enter is on the standing notification. Not for a closing
 * of one's own making, nor for old news.
 *
 * Old news is about the closing, not the reading: once said, it stays
 * until it is touched, or the app says it in its place or enters the
 * channel - where "touch Enter" is not true any more. With the ten
 * minutes of the other news it went away unread on 28 October, closed
 * at 06:16 and looked for at seven.
 */
async function tellOwnDeath(channel: string, wasIn: boolean): Promise<void> {
  const m = await Journal.lastDeath().catch(() => null);
  if (!m || !m.when || Date.now() - m.when > 10 * 60_000) return;
  const shown = Number(await AsyncStorage.getItem(DEATH_SHOWN_KEY).catch(() => '0')) || 0;
  if (shown >= m.when) return;
  await AsyncStorage.setItem(DEATH_SHOWN_KEY, String(m.when)).catch(() => { /* noop */ });
  const cause = deathCause(m);
  if (['force-stopped', 'closed-by-user', 'self-exit', 'permissions-changed'].includes(cause)) return;
  // The app open already: it says it itself, and "touch Enter to go back
  // in" would be read under a channel it has entered by itself.
  if (interfaceHolds()) {
    Journal.mark(`death:left-to-app:${cause}`).catch(() => { /* noop */ });
    return;
  }
  Journal.mark(`death:told-here:${cause}`).catch(() => { /* noop */ });
  const text = `${t('death.closedNow', { when: deathWhen(m.when), why: deathWhy(cause) })} ${
    wasIn ? t('death.wereInChannel', { channel: inTheChannel(channel) }) : t('death.waitingAgain')}`;
  // Duetto's own update fades as other news: whoever installed it knows.
  await Foreground.noteKept('', text, cause === 'updated-self').catch(() => { /* noop */ });
  // The app opened meanwhile: it may have entered, and taken the notice
  // away, a moment before it was there.
  if (interfaceHolds()) {
    Foreground.clearKeptNote().catch(() => { /* noop */ });
    return;
  }
  Alarm.play('cue_leave', true, 0, 0.5).catch(() => { /* noop */ });
}

async function listenNow(): Promise<boolean> {
  if (signaling) return true;
  if (interfaceHolds()) {
    log('the app already has its own connection: not opening another');
    return false;
  }
  /**
   * Unavailable by choice: nothing starts.
   *
   * Every road back to listening - the reboot, the watchdog alarm, the
   * handover - read the choice on its own, except the idle net, which
   * put the presence back on its feet fourteen seconds after somebody
   * had asked to be out of reach. Asked here, it holds for every road,
   * the ones still to come too.
   */
  if (!(await Foreground.isAvailable().catch(() => true))) {
    // Once: the idle net asks again every five minutes.
    if (!saidUnavailable) Journal.mark('presence:skipped:unavailable').catch(() => { /* noop */ });
    saidUnavailable = true;
    // Out of reach by choice is out of reach on every connection.
    stopStandby();
    return false;
  }
  saidUnavailable = false;

  const cfg = await loadConfig();
  /**
   * Not read is not "no pair". Taken for one, it told the watchdog
   * there was nothing to listen for, and the watchdog stopped coming:
   * the presence stayed down until the app was opened, or the phone
   * restarted. Left as it is, its next round asks again.
   */
  if (cfg.unread) {
    log('the configuration could not be read: trying again at the next round');
    if (!saidUnread) Journal.mark('presence:skipped:unread').catch(() => { /* noop */ });
    saidUnread = true;
    return false;
  }
  saidUnread = false;
  // Here too, before the first line: the headless side has settings of
  // its own to read, and without this it would talk to a log nobody
  // asked for.
  setLogging(cfg.diagnostics);
  /**
   * Handing the place over to a new phone (see handover.ts): the pairs
   * are the new phone's already, and where the place has moved this
   * card is nobody - a connection would only be turned away, and the
   * refusal read as a pair broken. Nothing starts until it is done.
   */
  if (cfg.handingOver) {
    log('handing over to a new phone: nothing to hold');
    Foreground.watchdogWanted(false).catch(() => { /* noop */ });
    return false;
  }
  if (!isPaired(cfg) || !isServerConfigured(cfg)) {
    log('no pair set up: there is nothing to listen for');
    // Said to the watchdog alarm too, or it would spend the night
    // starting a service that has nothing to listen for.
    Foreground.watchdogWanted(false).catch(() => { /* noop */ });
    return false;
  }
  Foreground.watchdogWanted(true).catch(() => { /* noop */ });

  const pair = cfg.pair!;
  /**
   * A pair broken from the other side: there is nobody to knock for.
   * Its room is gone on the server, and the knocking went on every
   * minute for days, turned away every time. The other connections
   * still wait (see standby.ts), and the app's card says it and offers
   * to take this one away.
   */
  if (pair.brokenByPeer) {
    if (!saidBroken) {
      log('the pair in use is broken from the other side: not knocking');
      Journal.mark('presence:skipped:broken').catch(() => { /* noop */ });
    }
    saidBroken = true;
    refreshStandby(cfg).catch(() => { /* noop */ });
    return false;
  }
  saidBroken = false;
  log('listening');

  /**
   * Which connection the alerts arrive on: said inside every sentence,
   * with one connection too - one may not remember which channel one
   * was left in. No name, nothing said. It used to go in front, in
   * italics, and only with more than one connection.
   */
  const channel = pair.label || '';
  /**
   * Whether the app was killed while in the channel.
   *
   * It used to be said with a notification of its own - "you were in
   * the channel: touch to go back in" - which the standing one now says
   * already, with the moment and an Enter button: "Waiting in the
   * channel since 18:40:44". Only the journal keeps it, for whoever
   * reads afterwards why the channel was left.
   */
  try {
    const raw = await AsyncStorage.getItem('duetto.how-it-was');
    const was = raw ? (JSON.parse(raw)?.[pair.id] ?? null) : null;
    if (was && was.live === true) {
      Journal.mark('were-in-channel').catch(() => { /* noop */ });
    }
    tellOwnDeath(channel, !!(was && was.live === true)).catch(() => { /* noop */ });
  } catch { /* an unreadable drawer says nothing */ }

  /**
   * How the other side is doing, for the notification alone.
   *
   * Nothing is asked for the line's own sake: after a reboot nobody is
   * looking at a screen, and waking the radio to refresh a line nobody
   * reads would be the opposite of what this part of the app is for.
   * We listen to what the server sends of its own accord - and to the
   * answers the watchdog gets to its liveness questions, which cost
   * nothing extra and catch up on any announcement that got lost.
   */
  let present = false;
  let active = false;
  let detached = false;
  /** since when they are in their state, as the server saw it; 0 = unknown */
  let since = 0;
  /** since when WE are waiting, as the server saw it */
  let mySince = 0;
  /** since when each of the two is available at all: see presenceLine */
  let myAvailable = 0;
  let peerAvailable = 0;
  let name = pair.peerName || '';

  const refresh = () => {
    Foreground.setText(presenceLine({
      inChannel: false, peerActive: active, peerPresent: present, name: peerShown(pair, name),
      detached, since,
      mySince, channel: pair.label || '', myAvailable, peerAvailable,
    }), '', [detached ? '' : 'enter', present ? 'alert' : ''].filter(Boolean).join(','),
    { enter: t('presence.enter'), wait: t('presence.wait'), alert: t('buttons.call') }).catch(() => { /* noop */ });
    // A stale alert is worse than no alert: "waiting for you in the
    // channel" is only true while they are actually in there.
    if (!active) Foreground.clearNotification().catch(() => { /* noop */ });
  };

  /** Which Duetto is on this phone: see the same in App.tsx. */
  const sayHello = () => {
    signaling?.sendSignal({
      kind: 'hello', version: VERSION_LABEL, build: BUILD, ...PROTOCOL_SAID, diagnostics: cfg.diagnostics === true,
    });
    // A request for their diagnostics waiting to go goes now: see
    // diagnosticsAsk.ts.
    deliverAsk(signaling, pair.id).catch(() => { /* noop */ });
  };

  /**
   * Our journal for the other side, from here too.
   *
   * Only the app sent it, and a phone whose app keeps being closed
   * spends its time here, waiting: the lines that say why it was
   * closed never left. With the diagnostics on and the other side
   * connected, as in the app: ten seconds after finding each other -
   * the case it is for - and then at most every quarter of an hour,
   * only when the watchdog's question has just had its answer: the
   * radio is awake already, and nothing is woken for this.
   */
  let journalSentAt = 0;
  const swapJournal = (now: boolean) => {
    if (!cfg.diagnostics || !present) return;
    if (!now && Date.now() - journalSentAt < JOURNAL_IDLE_MS) return;
    journalSentAt = Date.now();
    sendJournalOver(signaling).catch(() => { /* noop */ });
  };
  const swapJournalSoon = () => { setTimeout(() => swapJournal(true), 10_000); };

  /**
   * Marked broken, said quietly, and no more knocking: see above. The
   * app finds the pair marked when it opens, with its card.
   */
  let broken = false;
  const brokenHere = () => {
    if (broken) return;
    broken = true;
    Journal.mark(`pair-broken:headless:${pair.id.slice(0, 8)}`).catch(() => { /* noop */ });
    watchdog?.stop();
    watchdog = null;
    signaling?.close(false);
    signaling = null;
    loadConfig().then((fresh) => saveConfig(markPairBroken(fresh, pair.id))).catch(() => { /* noop */ });
    const who = peerShown(pair, name) || t('channel.theOther');
    Foreground.note('', t('channel.pairBrokenByPeer', { who })).catch(() => { /* noop */ });
  };

  const sig = new Signaling(
    {
      serverUrl: cfg.serverUrl.trim(),
      serverKey: cfg.serverKey,
      invitation: cfg.invitation,
      room: pair.id,
      displayName: cfg.displayName || NO_NAME[0],
      key: pair.key,
      side: pair.side,
      mode: 'listening',
    },
    {
      // Pushed out by the interface, which is the one in charge when
      // it is there: the presence yields. It comes back the next time
      // the interface hands over.
      onReplaced: () => {
        // A connection of ours that is no longer the module's: a
        // duplicate already superseded here. It goes quietly, and the
        // survivor is not touched.
        if (signaling !== sig) {
          Journal.mark('presence:replaced:duplicate').catch(() => { /* noop */ });
          sig.close(false);
          return;
        }
        if (interfaceHolds()) {
          log('replaced by the interface: stopping');
          stopListening();
          return;
        }
        // Replaced by something that is not the interface - a socket of
        // ours the server had not yet let go of. Stepping back, not
        // fighting it every second; the idle beat brings us back.
        log('replaced by an unknown connection of ours: stepping back');
        Journal.mark('presence:replaced:stale').catch(() => { /* noop */ });
        stopListening();
      },
      onJoined: ({
        peerPresent, peerActive, peerName, peerSince, peerGone, since: own,
        available, peerAvailable: theirs,
      }) => {
        mySince = own || Date.now();
        myAvailable = available;
        peerAvailable = peerPresent ? theirs : 0;
        since = peerPresent ? peerSince : peerGone?.at ?? 0;
        if (!peerPresent && peerGone) detached = peerGone.reason === 'bye';
        // "I did not leave": said once, as soon as we are connected, and
        // only if there is somebody there to hear it.
        if (tornDown && peerPresent) {
          tornDown = false;
          // Which gesture took the window away: a swipe out of the
          // recents a moment ago is the person's, anything else the
          // phone's.
          Foreground.recentsClearedAt().catch(() => 0).then((at) => {
            const how = Date.now() - Number(at) < RECENTS_WINDOW_MS ? 'recents' : 'phone';
            signaling?.sendSignal({ kind: 'tornDown', how });
          });
        }
        present = peerPresent;
        if (peerPresent) detached = false;
        active = peerActive;
        if (peerName) name = peerName;
        // Which Duetto is on this phone, said from here too: the app
        // over there shows it while merely waiting, and a phone that is
        // listening with no interface would otherwise look like one
        // that has nothing to say.
        if (peerPresent) sayHello();
        if (peerPresent) swapJournalSoon();
        refresh();
      },
      onPeerJoined: (peerName, mode, at, available) => {
        since = at;
        peerAvailable = available;
        present = true;
        detached = false;
        active = mode === 'active';
        if (peerName) name = peerName;
        sayHello();
        swapJournalSoon();
        refresh();
      },
      onPeerLeft: (why, at) => {
        since = at;
        present = false;
        peerAvailable = 0;
        active = false;
        detached = why === 'bye';
        refresh();
      },
      onPeerName: (peerName) => { name = peerName; },
      onPeerMode: (mode, peerName, at) => {
        since = at;
        present = true;
        active = mode === 'active';
        if (peerName) name = peerName;
        refresh();
      },
      /**
       * Even with no interface, what the other side sends is kept.
       *
       * Without this, a journal sent to a phone that is listening with
       * no app open - after a reboot, or after the system killed us -
       * reached a JavaScript that was not looking at it, while the
       * sender had already marked those lines as sent: lost for good.
       * And they are exactly the lines that tell why that phone died.
       */
      onSignal: (msg) => {
        // Asked for our diagnostics with no window open: kept for the
        // app's card, said quietly, and "received" said back. See
        // diagnosticsAsk.ts.
        if (msg.kind === 'askDiagnostics') {
          Journal.mark('diagnostics:asked').catch(() => { /* noop */ });
          if (cfg.diagnostics) {
            signaling?.sendSignal({ kind: 'diagnosticsAnswer', answer: 'already' });
            return;
          }
          signaling?.sendSignal({ kind: 'diagnosticsAnswer', answer: 'received' });
          noteAskedOfUs(pair.id).catch(() => { /* noop */ });
          Foreground.note('', saidOfThem('diagAsk.note', peerShown(pair, name))).catch(() => { /* noop */ });
          return;
        }
        // Their answer to ours.
        if (msg.kind === 'diagnosticsAnswer') {
          Journal.mark(`diagnostics:answer:${msg.answer}`).catch(() => { /* noop */ });
          answerHeard(pair.id, msg.answer).then((st) => {
            const who = peerShown(pair, name);
            if (st === 'on') Foreground.note('', saidOfThem('diagAsk.turnedOn', who)).catch(() => { /* noop */ });
            if (st === 'no') Foreground.note('', saidOfThem('diagAsk.refused', who)).catch(() => { /* noop */ });
          }).catch(() => { /* noop */ });
          return;
        }
        if (msg.kind === 'journal') {
          Journal.appendOther(String(msg.text ?? ''), pairFileKey(pair))
            .catch(() => { /* noop */ });
          noteTheirJournal(pair.id);
          return;
        }
        if (msg.kind === 'death') {
          Foreground.note(
            '',
            deathStory(
              Number(msg.when), String(msg.cause), peerShown(pair, name), Number(msg.back) || 0,
              channel,
            ),
          ).catch(() => { /* noop */ });
          return;
        }
        /**
         * A sound to call somebody back, arriving at a phone with no
         * interface open.
         *
         * It is the case the sounds are for: the other person is not
         * answering, and their phone is across the room. Here there is
         * nobody watching a screen, so along with the sound goes the
         * notification that says who wants them - a rooster on its own,
         * from a phone lying on a table, explains nothing.
         */
        if (msg.kind === 'alarm') {
          // As loud as this connection's calls were asked to sound.
          Alarm.play(String(msg.sound ?? ''), false, 0,
            ALERT_GAIN[cfg.alertLevel ?? 'full'] ?? 1).catch(() => { /* noop */ });
          Journal.mark(`alarm:${msg.sound}`).catch(() => { /* noop */ });
          const at = Number(msg.at) || Date.now();
          const words = () => news.called(peerShown(pair, name), channel, at,
            alarmLabel(String(msg.sound ?? '')));
          const text = words();
          // Silent: the sound is the call; see the app's own.
          Foreground.notifyFor('', text, '', { sound: 'none' }).catch(() => { /* noop */ });
          alertSaid(words);
          // For the middle of the screen, when the app opens: see callsUnseen.ts.
          keepCall(text);
        }
      },

      /**
       * The watchdog's questions come back here. The answer settles the
       * doubt about the socket - and since it also says how the other
       * side is doing, the notification line catches up with any
       * announcement that got lost along the way.
       */
      onPresence: ({ peerPresent, peerActive, peerName, peerSince, peerGone, peerAvailable: theirs }) => {
        watchdog?.noteAnswer();
        peerAvailable = peerPresent ? theirs : 0;
        const moment = peerPresent ? peerSince : peerGone?.at ?? 0;
        if (moment) since = moment;
        if (!peerPresent && peerGone) detached = peerGone.reason === 'bye';
        present = peerPresent;
        if (peerPresent) detached = false;
        active = peerActive;
        if (peerName) name = peerName;
        swapJournal(false);
        refresh();
      },

      // The pair taken away from the other side, said by the server -
      // or, from an older one, only "stranger", which for somebody's
      // guest means the same: the room is gone.
      onPairBroken: (room) => { if (!room || room === pair.id) brokenHere(); },
      onError: (code, reason) => {
        if (code === 'not-allowed' && reason === 'stranger') brokenHere();
      },

      /**
       * The letter of somebody who opened a link of ours, arriving at
       * a phone with no interface open: the pair is made and written
       * down, and the notification says who, for the interface to
       * find when it comes. Read fresh: the codes that wait are kept
       * by the interface, which may have made one after we started.
       */
      onMail: (items) => {
        loadConfig().then(async (fresh) => {
          let next = fresh;
          let made = 0;
          for (const item of items) {
            const p = next.pending?.find((x) => x.id === item.room);
            if (!p || item.payload.kind !== 'pubkey') continue;
            const made1 = pairFromLetter(p, item.payload.pub, item.payload.name, 'A', item.payload.proof);
            if (!made1) {
              Journal.mark('pairing:letter-refused:headless').catch(() => { /* noop */ });
              continue;
            }
            next = addPair(
              { ...next, pending: (next.pending ?? []).filter((x) => x.id !== p.id) },
              made1,
            );
            made += 1;
            Journal.mark('paired:by-letter:headless').catch(() => { /* noop */ });
            const who = item.payload.name;
            const at = Date.now();
            Foreground.notify('', news.paired(who, at))
              .catch(() => { /* noop */ });
            alertSaid(() => news.paired(who, at));
          }
          if (made > 0) await saveConfig(next);
        }).catch(() => { /* noop */ });
      },

      onNotify: (reason, peerName, at) => {
        // The same words as the app's: a call is a call, whether the
        // window is open or not.
        const who = peerShown(pair, peerName);
        const words = () => (reason === 'knock'
          ? news.called(who, channel, at)
          : news.inChannel(who, channel, at));
        const text = words();
        log('alert:', text);
        // A coming in rings, then goes: the standing notification says it too.
        if (reason === 'knock') Foreground.notify('', text).catch(() => { /* noop */ });
        else Foreground.notifyBrief('', text, 15_000).catch(() => { /* noop */ });
        alertSaid(words);
        if (reason === 'knock') keepCall(text);
      },
    },
  );
  signaling = sig;
  // The day turned: the line's times are written again, with their day.
  dayRefresh = () => { if (!interfaceHolds() && signaling === sig) refresh(); };
  // The standing notification's "Call", while this connection is ours.
  callNow = () => {
    if (interfaceHolds() || signaling !== sig) return null;
    const hears = sig.connected && present;
    if (hears) sig.knock();
    return { sent: hears, who: peerShown(pair, name), channel };
  };
  sig.connect();
  // And the other connections, waiting too: see standby.ts.
  refreshStandby(cfg).catch(() => { /* noop */ });
  // Nobody else is watching over this connection: the pace-setting is
  // the watchdog's too (driveFast), one beat a minute when all is well
  // and one every fifteen seconds while the server is out of reach.
  // With no wake lock the beats only come while the CPU is awake anyway
  // - a network change, a packet from the server, the alarm's net - so
  // waiting costs next to nothing.
  watchdog = attachWatchdog(() => signaling, { driveFast: true });
  return true;
}

/** The presence's answer to the notification's "Call": see notificationCall.ts. */
let callNow: (() => CallOutcome | null) | null = null;
callerInUse(() => callNow?.() ?? null);
/** The presence's line written again at the turn of the day: see dayTurn.ts. */
let dayRefresh: (() => void) | null = null;
onNewDay(() => dayRefresh?.());

/** Steps aside: the interface will take the connection over. */
export function stopListening() {
  if (!signaling) return;
  log('connection handed over to the app');
  watchdog?.stop();
  watchdog = null;
  // No goodbye: we are not leaving, we are handing over to the app that
  // has just opened. Saying goodbye here made the other side write
  // "they disconnected" every time this phone was picked up.
  signaling.close(false);
  signaling = null;
}

export function isListening(): boolean {
  return signaling !== null;
}

/**
 * The net under an idle presence.
 *
 * The alarm every ten minutes strikes a beat by hand and, finding the
 * engine alive, leaves it at that: it could not see that nobody was
 * listening. This listener hears that beat - and the ordinary ones -
 * and, with no connection, no start under way and no interface in
 * charge, starts listening again. Not more often than every five
 * minutes, because on a phone with no pair each try reads the
 * configuration for nothing.
 */
let idleBeat: (() => void) | null = null;
let idleTriedAt = 0;
function watchIdle() {
  if (idleBeat) return;
  idleBeat = Heartbeat.subscribe(() => {
    if (signaling || starting || interfaceHolds()) return;
    if (Date.now() - idleTriedAt < 5 * 60_000) return;
    idleTriedAt = Date.now();
    Journal.mark('presence:relisten').catch(() => { /* noop */ });
    startListening().catch(() => { /* the next beat tries again */ });
  });
}

/**
 * The task the headless service runs.
 *
 * It never finishes, on purpose: as long as it lives, the connection
 * lives. If the app opens, `stopListening` closes the connection and the
 * task sits idle until the app hands it back.
 */
export async function presenceTask(): Promise<void> {
  // The service is often born in the middle of the interface's
  // teardown, when the state still reads as "open": a moment's
  // patience, then the flags speak for themselves - startListening
  // steps aside on its own if the interface really holds the
  // connection.
  if (AppState.currentState === 'active') {
    log('app looks open: waiting a moment before deciding');
    await new Promise<void>((r) => setTimeout(r, 4000));
  }
  watchIdle();
  if (await startListening()) {
    return new Promise<void>(() => { /* never resolved: it has to stay alive */ });
  }
  // Nothing to hold: the app is in charge, or no pair is set up. This
  // used to park for ever anyway, leaving a foreground service whose
  // notification promised a presence that did not exist. Ending the
  // task lets the service stop and take the notification with it; if
  // the interface later dies without a handover, the watchdog alarm
  // brings presence back.
  log('nothing to hold: stepping down');
}
