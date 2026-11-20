/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import { NativeModules, NativeEventEmitter, Platform } from 'react-native';

const isAndroid = Platform.OS === 'android';
const NativeForeground = NativeModules.DuettoForeground;
const NativePip = NativeModules.DuettoPip;
const NativeVisibility = NativeModules.DuettoVisibility;
const NativeNetwork = NativeModules.DuettoNetwork;
const NativeHeartbeat = NativeModules.DuettoHeartbeat;
const NativeProximity = NativeModules.DuettoProximity;
const NativeLocale = NativeModules.DuettoLocale;
const NativeCodecs = NativeModules.DuettoCodecs;
const NativeScanner = NativeModules.DuettoScanner;
const NativeAudio = NativeModules.DuettoAudio;
const NativeAlerts = NativeModules.DuettoAlerts;
const NativeJournal = NativeModules.DuettoJournal;
const NativeReport = NativeModules.DuettoReport;
const NativeVolume = NativeModules.DuettoVolume;
const NativeAlarm = NativeModules.DuettoAlarm;
const NativeCalls = NativeModules.DuettoCalls;
const NativeAudioDevices = NativeModules.DuettoAudioDevices;
const NativeOtherSounds = NativeModules.DuettoOtherSounds;
const NativeLeveller = NativeModules.DuettoLeveller;

/**
 * Calls a native method only if it really exists.
 *
 * The JS side and the native side can drift apart: an APK built with an
 * earlier version of the module is enough. Without this protection, a
 * call to a missing method brings the whole app down with "undefined is
 * not a function", and far from where the real trouble is, at that.
 * Better to do nothing and give back false.
 */
function call(mod, name, ...args) {
  const fn = mod && mod[name];
  if (typeof fn !== 'function') {
    if (__DEV__) console.warn(`[duetto-platform] native method missing: ${name}`);
    return Promise.resolve(false);
  }
  try {
    return Promise.resolve(fn.apply(mod, args));
  } catch (e) {
    return Promise.resolve(false);
  }
}

const unavailable = () => Promise.resolve(false);

/**
 * Android's foreground service.
 *
 * Without this, putting the app in the background or turning the screen
 * off makes Android suspend the process: the connection would drop and
 * you would fall out of the channel. The "microphone" type is also the
 * only way Android 14+ allows the microphone to be used outside the
 * foreground.
 *
 * The price is the standing notification in the status bar: compulsory,
 * it is Android that imposes it in return.
 */
export const Foreground = isAndroid && NativeForeground
  ? {
      /** Starts the service. `withCamera` adds the camera type. */
      start: (text = 'Listening', withCamera = false) =>
        call(NativeForeground, 'start', String(text), !!withCamera),

      /**
       * To be called when the video goes on or off: on Android 14+, using
       * the camera outside the foreground requires the service to declare
       * the "camera" type as well.
       */
      setCameraActive: (active) =>
        call(NativeForeground, 'setCameraActive', !!active),

      /**
       * In the channel or merely waiting: the service holds the CPU
       * awake only for a conversation. See the service's own note.
       */
      setInChannel: (active) =>
        call(NativeForeground, 'setInChannel', !!active),
      /** the other there to hear: the processor is kept awake only then */
      setPeerHere: (here) => call(NativeForeground, 'setPeerHere', !!here),

      /**
       * "Leave and become unavailable", written where a reboot cannot
       * erase it.
       */
      setAvailable: (v) => call(NativeForeground, 'setAvailable', !!v),
      /** that choice, read back */
      isAvailable: () => call(NativeForeground, 'isAvailable'),
      /** when Duetto was last swiped out of the recents, 0 if never */
      recentsClearedAt: () => call(NativeForeground, 'recentsClearedAt'),

      /**
       * Whether the watchdog alarm has anything to watch over: false
       * while no pair is set up.
       */
      watchdogWanted: (v) => call(NativeForeground, 'watchdogWanted', !!v),

      /**
       * Updates the standing notification: the text, and the name of the
       * connection.
       *
       * The name goes in front of the text, in italics, and Android puts
       * it together: in the title it cannot be seen when the notification
       * is folded, and that is exactly where one needs to know which of
       * the connections one is in.
       */
      setText: (text, name, actions, labels) =>
        call(NativeForeground, 'setText', String(text), String(name || ''), String(actions || ''),
          String(labels?.enter || ''), String(labels?.wait || ''), String(labels?.alert || '')),

      /** a word over everything, gone by itself: what a notification's button did */
      toast: (text) => call(NativeForeground, 'toast', String(text)),

      /** Stops the service and releases the wake lock. */
      stop: () => call(NativeForeground, 'stop'),

      /** An alert to show when the app is not in the foreground. */
      notify: (name, text) =>
        call(NativeForeground, 'notify', String(name || ''), String(text)),
      /** the same, gone by itself after `ms` */
      notifyBrief: (name, text, ms) =>
        call(NativeForeground, 'notifyBrief', String(name || ''), String(text), Number(ms) || 0),
      /** a call's sound and buzz with no notification: the app in front */
      ringFor: (sound = {}) =>
        call(NativeForeground, 'ringFor', String(sound.vibration ?? ''), String(sound.sound ?? ''),
          String(sound.uri ?? ''), sound.level === undefined ? -1 : Number(sound.level)),
      /** a call that rang with the app in front and was not seen: its trace, silent */
      notifySilent: (name, text, pairId) =>
        call(NativeForeground, 'notifySilent', String(name || ''), String(text), String(pairId || '')),
      /** the alert still on show, its words made again, silent; false: none */
      renewAlert: (text) => call(NativeForeground, 'renewAlert', String(text)),
      /** a call from a connection not in use: touched, it opens the app on it */
      notifyFor: (name, text, pairId, sound = {}) =>
        call(NativeForeground, 'notifyFor', String(name || ''), String(text), String(pairId),
          String(sound.vibration ?? ''), String(sound.sound ?? ''), String(sound.uri ?? ''),
          sound.level === undefined ? -1 : Number(sound.level)),
      /** the connection the app was opened for by a call's notification, once; null if none */
      takeOpenedPair: () => call(NativeForeground, 'takeOpenedPair'),

      /** News to be read at leisure: it does not sound and does not buzz. */
      note: (name, text) =>
        call(NativeForeground, 'note', String(name || ''), String(text)),

      /** Takes the news away, when what it said does not hold any more. */
      clearNote: () => call(NativeForeground, 'clearNote'),

      /**
       * Why Android closed Duetto, on a place of its own: until touched,
       * or until the app says it or enters the channel and takes it away
       * with clearKeptNote. `fades`: gone after ten minutes all the same.
       */
      noteKept: (name, text, fades = false) =>
        call(NativeForeground, 'noteKept', String(name || ''), String(text), !!fades),
      clearKeptNote: () => call(NativeForeground, 'clearKeptNote'),

      /** the other connections, one line each under the standing notification's own */
      setPairLines: (lines) => call(NativeForeground, 'setPairLines', String(lines || '')),

      /**
       * Hands over to listening without an interface: it is called when
       * the interface is about to disappear without anybody having asked.
       */
      resumePresence: () => call(NativeForeground, 'resumePresence'),

      /** Takes the alert away, when one comes back into the app. */
      clearNotification: () => call(NativeForeground, 'clearNotification'),

      /** The phone's name as its owner sees it, or '' */
      deviceName: () => call(NativeForeground, 'deviceName'),

      /** The battery: { percent, charging }, for the diagnostics */
      battery: () => call(NativeForeground, 'battery'),

      /** True if the app may stay active with no battery limits. */
      isBatteryUnrestricted: () => call(NativeForeground, 'isBatteryUnrestricted'),

      /** The system dialog for granting it: one tick and that is all. */
      requestBatteryUnrestricted: () =>
        call(NativeForeground, 'requestBatteryUnrestricted'),

      /**
       * When the app last started up by itself after a reboot (ms), 0 if
       * never.
       *
       * The auto-start permission cannot be read by any app: one can know
       * whether it worked, though, which is the thing that really
       * matters.
       */
      lastAutoStart: () => call(NativeForeground, 'lastAutoStart'),

      /** How long the phone has been on, to date the last reboot. */
      uptimeMs: () => call(NativeForeground, 'uptimeMs'),

      /**
       * The processor held up for at most `ms`, under a name, while a lost
       * server is dialled again; `letSleep` lets it go before.
       */
      holdAwake: (tag, ms) => call(NativeForeground, 'holdAwake', String(tag), Number(ms) || 0),
      letSleep: (tag) => call(NativeForeground, 'letSleep', String(tag)),

      /** True if this phone has an auto-start screen. */
      hasAutoStartScreen: () => call(NativeForeground, 'hasAutoStartScreen'),

      /** Opens that screen: it cannot be granted from code. */
      openAutoStartSettings: () => call(NativeForeground, 'openAutoStartSettings'),

      /** Fallback: the app's page in the system settings. */
      openAppSettings: () => call(NativeForeground, 'openAppSettings'),
    }
  : {
      start: unavailable,
      setCameraActive: unavailable,
      setInChannel: unavailable,
      setPeerHere: unavailable,
      setAvailable: unavailable,
      isAvailable: () => Promise.resolve(true),
      recentsClearedAt: () => Promise.resolve(0),
      watchdogWanted: unavailable,
      setText: unavailable,
      toast: unavailable,
      stop: unavailable,
      notify: unavailable,
      notifyBrief: unavailable,
      renewAlert: () => Promise.resolve(false),
      ringFor: unavailable,
      notifySilent: unavailable,
      notifyFor: unavailable,
      takeOpenedPair: () => Promise.resolve(null),
      note: unavailable,
      clearNote: unavailable,
      noteKept: unavailable,
      clearKeptNote: unavailable,
      setPairLines: () => Promise.resolve(false),
      resumePresence: unavailable,
      clearNotification: unavailable,
      deviceName: unavailable,
      battery: () => Promise.resolve({ percent: -1, charging: false }),
      isBatteryUnrestricted: unavailable,
      requestBatteryUnrestricted: unavailable,
      lastAutoStart: unavailable,
      uptimeMs: unavailable,
      holdAwake: () => Promise.resolve(false),
      letSleep: () => Promise.resolve(false),
      hasAutoStartScreen: unavailable,
      openAutoStartSettings: unavailable,
      openAppSettings: unavailable,
    };

/**
 * The system's Picture-in-Picture: the little window that stays on top of
 * the other apps. Used by the Back key, so as not to leave the channel by
 * mistake.
 */
export const Pip = isAndroid && NativePip
  ? {
      /** True if the phone supports it (Android 8+ and the feature there). */
      isSupported: () => call(NativePip, 'isSupported'),

      /** Enters PiP with the given aspect ratio (width/height). */
      enter: (aspect = 9 / 16) =>
        call(NativePip, 'enter', Number(aspect) || 9 / 16),

      /**
       * Calls `cb(inPip)` when the little window begins or ends. The
       * activity is the only one told the truth: the window's measures,
       * as React Native reports them, may go on describing the full
       * screen. Gives back the function to stop.
       */
      subscribe(cb) {
        const emitter = new NativeEventEmitter(NativePip);
        const sub = emitter.addListener('duetto-pip', (v) => cb(!!v));
        return () => sub.remove();
      },
    }
  : { isSupported: unavailable, enter: unavailable, subscribe: () => () => {} };

/**
 * The app's window.
 *
 * "minimize" sends the app to the background like the Home key, without
 * closing it: the process stays alive and with it the connection that
 * keeps us reachable. Really closing it would cut the notifications off.
 */
export const AppWindow = isAndroid && NativePip
  ? {
      minimize: () => call(NativePip, 'minimize'),

      /**
       * Calls `cb()` every time somebody opens the app from outside:
       * the icon, the notification, a link. A window that comes back
       * by itself after minimizing - the bounce some phones do - does
       * not call it, because no intent arrives with it, and that is
       * the whole point: from JavaScript the two look the same.
       * Gives back the function to stop.
       */
      onOpened(cb) {
        const emitter = new NativeEventEmitter(NativePip);
        const sub = emitter.addListener('duetto-opened', () => cb());
        return () => sub.remove();
      },
    }
  : { minimize: unavailable, onOpened: () => () => {} };

/**
 * What the video side of this phone can do.
 *
 * VP9 compresses better than VP8, but only when hardware does the
 * encoding: in software it costs more battery than the bandwidth it
 * saves. So it has to be asked of the phone, not guessed from the model.
 */
/**
 * The other's voice levelled: a compressor on what arrives, so that it
 * comes out at nearly the same level. See Leveller.kt.
 *
 * While it is "on" the level chosen is applied by it, after the
 * compressor - `setGain` - and the track plays at 1; otherwise the
 * track's volume does it, as before. The same while it is "limit": its
 * limiter alone, for a level over the maximum with the leveller off,
 * which the track would cut (`setAbove`).
 */
export const Leveller = isAndroid && NativeLeveller
  ? {
      setWanted: (on) => call(NativeLeveller, 'setWanted', !!on),
      /** the level chosen is over the maximum: see Leveller.kt, `above` */
      setAbove: (on) => call(NativeLeveller, 'setAbove', !!on),
      setGain: (gain) => call(NativeLeveller, 'setGain', Number(gain) || 0),
      /** "on:frequency:<who wrote it>", "limit:frequency:<who wrote it>", "off", "waiting",
       * "failed:why" or "limit-failed:why" */
      state: () => call(NativeLeveller, 'state'),
      /** Calls `cb(state)` at every change. Gives back the function to stop. */
      subscribe(cb) {
        const emitter = new NativeEventEmitter(NativeLeveller);
        const sub = emitter.addListener('duetto-leveller', (s) => cb(String(s)));
        return () => sub.remove();
      },
      /** whether this phone can level: "" not known yet, "yes", "no:why" */
      available: () => call(NativeLeveller, 'available'),
      /** Calls `cb(available)` when it is known, or changes. */
      onAvailable(cb) {
        const emitter = new NativeEventEmitter(NativeLeveller);
        const sub = emitter.addListener('duetto-leveller-available', (s) => cb(String(s)));
        return () => sub.remove();
      },
    }
  : { setWanted: unavailable, setAbove: unavailable, setGain: unavailable, state: unavailable,
      subscribe: () => () => {},
      available: () => Promise.resolve('no:not-android'), onAvailable: () => () => {} };

export const Codecs = isAndroid && NativeCodecs
  ? { hasHardwareVp9Encoder: () => call(NativeCodecs, 'hasHardwareVp9Encoder') }
  : { hasHardwareVp9Encoder: unavailable };

/**
 * The consumption journal.
 *
 * The lines are written by the foreground service, which is alive even
 * when JavaScript is not. From here we only say which state we are in,
 * read what there is to send to the other phone, and put aside what the
 * other one sends us.
 *
 * Mind what it does NOT hold: how much the other apps use. No app can
 * know that - Android keeps that account and shows it only in its own
 * "Battery" screen or through `adb shell dumpsys batterystats`.
 */
export const Journal = isAndroid && NativeJournal
  ? {
      /** "waiting" | "channel" | "channel+video": it ends up on every line. */
      state: (s) => call(NativeJournal, 'state', String(s)),
      /** who has the microphone open and who the camera, on both phones */
      using: (mic, peerMic, peerVideo) =>
        call(NativeJournal, 'using', !!mic, !!peerMic, !!peerVideo),
      /** What the road loses, six cells on every line: '' for unknown. */
      road: (loss, peerLoss, jitter, rtt, vLoss, vPeerLoss) =>
        call(NativeJournal, 'road', String(loss ?? ''), String(peerLoss ?? ''),
          String(jitter ?? ''), String(rtt ?? ''), String(vLoss ?? ''), String(vPeerLoss ?? '')),
      /** how loud the voice is, out and in, in dBFS, its bitrate and its packets a second: '' for unknown */
      voice: (mic, rx, out, inn, pktOut, pktIn) => call(NativeJournal, 'voice', String(mic ?? ''), String(rx ?? ''),
        String(out ?? ''), String(inn ?? ''), String(pktOut ?? ''), String(pktIn ?? '')),
      /** the picture out and in, the estimated bandwidth, the limit, our ceiling: '' for unknown */
      video: (out, inn, bwe, limit, cap) => call(NativeJournal, 'video', String(out ?? ''),
        String(inn ?? ''), String(bwe ?? ''), String(limit ?? ''), String(cap ?? '')),
      /** A line right now, to mark a moment that counts. */
      mark: (why) => call(NativeJournal, 'mark', String(why)),
      /** the level really heard, in percent: it goes on the periodic line */
      level: (percent) => call(NativeJournal, 'level', Math.round(Number(percent) || 0)),
      /**
       * Whether to write the periodic line as well: it follows the
       * diagnostics switch. The lines written by events go on either
       * way.
       */
      sampling: (on) => call(NativeJournal, 'sampling', !!on),
      /** the name of the connection in use: it goes on every row */
      pair: (name) => call(NativeJournal, 'pair', String(name || '')),
      /** the rows not yet handed to the other side, and the cursor to confirm with markSent */
      unsent: () => call(NativeJournal, 'unsent'),
      markSent: (cursor) => call(NativeJournal, 'markSent', String(cursor || '')),
      /** the journal emptied, every file of it: the old phone at the end of a hand-over */
      forget: () => call(NativeJournal, 'forget'),
      /** the journal's files of the last days, ours and the other's, newest first: {name, text} */
      files: (days) => call(NativeReport, 'journalFiles', Math.max(1, Number(days) || 3)),
      /** Android's share sheet with those files */
      share: (days, title) => call(NativeReport, 'shareJournal', Math.max(1, Number(days) || 3), String(title || 'Duetto')),
      /** which phone this is, for the head of a report */
      phone: () => call(NativeReport, 'phone'),
      /** which app installed Duetto: its package, '' if Android does not say */
      installer: () => call(NativeReport, 'installer'),
      appendOther: (text, who) =>
        call(NativeJournal, 'appendOther', String(text), String(who || '')),
      path: () => call(NativeJournal, 'path'),
      /** How the app died last time; null if the phone does not know. */
      lastDeath: () => call(NativeJournal, 'lastDeath'),
    }
  : {
      state: unavailable,
      using: unavailable,
      road: unavailable,
      voice: unavailable,
      mark: unavailable,
      sampling: unavailable,
      level: unavailable,
      pair: unavailable,
      files: () => Promise.resolve([]),
      share: unavailable,
      phone: () => Promise.resolve(''),
      installer: () => Promise.resolve(''),
      unsent: () => Promise.resolve({ text: '', cursor: '' }),
      markSent: unavailable,
      forget: unavailable,
      appendOther: unavailable,
      path: () => Promise.resolve(''),
      lastDeath: () => Promise.resolve(null),
    };

/**
 * How the other person's alert has to make itself heard.
 *
 * From Android 8 on, sound and vibration are fixed when the notification
 * channel is born and cannot be changed any more: `configure` creates a
 * new one and throws the old away. It has to be called at start-up, not
 * only when one changes one's mind, because the channel may not exist
 * yet.
 */
export const Alerts = isAndroid && NativeAlerts
  ? {
      /**
       * @param vibration 'default' | 'always' | 'never'
       * @param sound     'default' | 'none' | 'chosen'
       * @param uri       address of the sound, only with 'chosen'
       */
      configure: (vibration, sound, uri = '', level = 1) =>
        call(NativeAlerts, 'configure', String(vibration), String(sound), String(uri), Number(level)),

      /** The sound of a call at a level, to hear it while choosing. */
      preview: (sound, uri, level) =>
        call(NativeAlerts, 'preview', String(sound), String(uri || ''), Number(level)),

      /**
       * Opens the system's sound picker.
       * Gives back `{uri, name}`, or null if it is cancelled.
       */
      pickSound: (currentUri = '') =>
        call(NativeAlerts, 'pickSound', String(currentUri)),
    }
  : { configure: unavailable, preview: unavailable, pickSound: () => Promise.resolve(null) };

/**
 * The volume keys.
 *
 * The conversation's sound comes out of the "call" volume, but the side
 * keys adjust whatever the system believes the active stream is: for an
 * ordinary app, media. On some phones - the Motorola Edge 50 Fusion among
 * them - pressing them therefore has no effect at all on the other voice,
 * which stays at the volume it had.
 */
export const Audio = isAndroid && NativeAudio
  ? {
      /** `true` on entering the channel, `false` on leaving it. */
      // Named apart from the native method: a JS name starting with
      // "use" reads as a React hook to the lint, and this is not one.
      claimVolumeKeys: (active) =>
        call(NativeAudio, 'useCallVolumeKeys', !!active),
      /** "ringtone", "call", "communication", "normal" */
      phoneMode: () => call(NativeAudio, 'phoneMode'),
    }
  : { claimVolumeKeys: unavailable, phoneMode: unavailable };

/**
 * The language the phone is set to, as a two-letter code.
 *
 * It arrives ready at start-up, without waiting for an answer: the first
 * screen has to be writable straight away. See LocaleModule.
 */
/**
 * Reading a QR code with the camera: the text it says, or '' if the
 * screen was left without reading one. Rejects 'no-camera-permission'.
 */
export const Scanner = isAndroid && NativeScanner
  ? { scan: (hint) => NativeScanner.scan(String(hint || '')) }
  : { scan: () => Promise.resolve('') };

export const Locale = isAndroid && NativeLocale
  ? {
      language: String(NativeLocale.language || 'en').toLowerCase(),
      current: () => call(NativeLocale, 'current'),
    }
  : { language: 'en', current: () => Promise.resolve('en') };

/**
 * When something covers the screen: a pocket, a closed case - and when
 * the phone is at the ear.
 *
 * It is there so that the touches reaching the glass of a phone in a
 * pocket are not taken for choices, and for the speaker to give way to
 * the earpiece. A phone lying flat is at nobody's ear. See
 * ProximityModule.
 */
function proximityWatch(key, cb) {
  call(NativeProximity, 'start');
  const emitter = new NativeEventEmitter(NativeProximity);
  // Each listener hears only its own changes; the first always, since
  // whoever asked `get` beforehand may know otherwise.
  let last = null;
  const sub = emitter.addListener('duetto-proximity', (v) => {
    const now = !!(v && v[key]);
    if (now === last) return;
    last = now;
    cb(now);
  });
  return () => {
    sub.remove();
    call(NativeProximity, 'stop');
  };
}

export const Proximity = isAndroid && NativeProximity
  ? {
      /** How it is now. */
      get: () => call(NativeProximity, 'covered'),

      /**
       * Calls `cb(covered)` at every change, and starts listening.
       * Gives back the function to stop.
       */
      subscribe: (cb) => proximityWatch('covered', cb),

      /** Calls `cb(atEar)` at every change; the same, for the sound. */
      subscribeEar: (cb) => proximityWatch('ear', cb),

      /** The screen held off at the ear, or let go; see ProximityModule. */
      darken: (on) => call(NativeProximity, 'darken', !!on),
    }
  : {
      get: () => Promise.resolve(false),
      subscribe: () => () => {},
      subscribeEar: () => () => {},
      darken: () => Promise.resolve(false),
    };

/**
 * The heartbeat that arrives with the screen off too.
 *
 * JavaScript's timers, in React Native, follow the rhythm of the screen's
 * frames: with the screen off they never fire. This one is born of a
 * native Handler and is an event, and events the JavaScript engine
 * receives anyway. See HeartbeatModule.
 */
let beatListeners = 0;
/**
 * The channel as a call, for Android's telephony: opened on entering,
 * closed on leaving. See Calls.kt.
 */
export const Call = isAndroid && NativeCalls
  ? {
      /** "placed", or why not: the state follows through subscribe */
      start: (name) => call(NativeCalls, 'start', String(name || '')),
      end: () => call(NativeCalls, 'end'),
      /** gives the call back after a real one ended */
      resume: () => call(NativeCalls, 'resume'),
      /** the phone permission was just granted */
      watchRinging: () => call(NativeCalls, 'watchRinging'),
      /** the call-waiting beeps made faint while the phone rings, or not */
      setQuietWaitingBeeps: (on) => call(NativeCalls, 'setQuietWaitingBeeps', !!on),
      /** the output through our call; false with no call */
      setRoute: (route) => call(NativeCalls, 'setRoute', String(route)),
      /** where the sound really is, as Android's audio has it; null when unknown */
      whereNow: () => call(NativeCalls, 'whereNow'),
      /** `cb(state)`: active, held, failed, ended, ended-by-system */
      subscribe(cb) {
        const emitter = new NativeEventEmitter(NativeCalls);
        const sub = emitter.addListener('duetto-call', (s) => cb(String(s)));
        return () => sub.remove();
      },
    }
  : { start: () => Promise.resolve('unavailable'), end: unavailable, resume: unavailable, watchRinging: unavailable, setQuietWaitingBeeps: unavailable, setRoute: () => Promise.resolve(false), whereNow: () => Promise.resolve(null), subscribe: () => () => {} };

/**
 * The Bluetooth audio devices, each by name: which are connected, and
 * which come and go. See AudioDevicesModule.kt.
 */
export const AudioDevices = isAndroid && NativeAudioDevices
  ? {
      /** `[{ id, name }]`, the ones connected now */
      list: () => call(NativeAudioDevices, 'list'),
      /** `cb({ event: 'added' | 'removed' | 'battery', id, name, level? })`; gives back the stop */
      subscribe(cb) {
        call(NativeAudioDevices, 'watch');
        const emitter = new NativeEventEmitter(NativeAudioDevices);
        const sub = emitter.addListener('duetto-audio-device', (d) => cb(d));
        return () => sub.remove();
      },
      /** how the voice is taken now, one line for the journal */
      voice: () => call(NativeAudioDevices, 'voice'),
      /** the battery of the Bluetooth device `id`, 0-100, or null when unknown */
      battery: (id) => call(NativeAudioDevices, 'battery', String(id)),
      /** WebRTC's warnings in Android's log, from the next start */
      setWebrtcLog: (on) => call(NativeAudioDevices, 'setWebrtcLog', !!on),
    }
  : {
      list: () => Promise.resolve([]), subscribe: () => () => {},
      voice: () => Promise.resolve(''),
      battery: () => Promise.resolve(null),
      setWebrtcLog: () => Promise.resolve(false),
    };

export const Heartbeat = isAndroid && NativeHeartbeat
  ? {
      /**
       * Close together while we are without a server (a beat every
       * fifteen seconds), far apart when the connection is there.
       */
      fast: (quick) => call(NativeHeartbeat, 'fast', !!quick),

      /**
       * The quick beat of a server just lost, held for `ms` under `tag`
       * (0 lets go): one every two seconds, heard through
       * subscribeRedial. See HeartbeatModule.redial.
       */
      redial: (tag, ms) => call(NativeHeartbeat, 'redial', String(tag), Number(ms) || 0),

      /** Calls `cb()` at every quick beat. Gives back the function to stop. */
      subscribeRedial(cb) {
        const emitter = new NativeEventEmitter(NativeHeartbeat);
        const sub = emitter.addListener('duetto-heartbeat-redial', () => cb());
        return () => sub.remove();
      },

      /**
       * Calls `cb()` at every beat. Gives back the function to stop.
       *
       * The beat is started by the first listener and stopped by the
       * last: it used to be stopped by ANY of them going away, and with
       * several listeners one leaving - the journal's, when the other
       * person left the channel - silenced the beat for the rest, the
       * watchdog included: a phone sat thirteen minutes without its
       * server, in a pocket, until something else subscribed again.
       */
      subscribe(cb) {
        if (beatListeners++ === 0) call(NativeHeartbeat, 'start');
        const emitter = new NativeEventEmitter(NativeHeartbeat);
        const sub = emitter.addListener('duetto-heartbeat', () => cb());
        let gone = false;
        return () => {
          if (gone) return;
          gone = true;
          sub.remove();
          if (--beatListeners === 0) call(NativeHeartbeat, 'stop');
        };
      },
    }
  : { subscribe: () => () => {}, fast: unavailable, redial: unavailable, subscribeRedial: () => () => {} };

/**
 * The phone's changes of network: cell, wifi, new address.
 *
 * It is there to rebuild the connection as soon as there is a new
 * network, instead of waiting for somebody to trip over the dead socket.
 * See NetworkModule.
 */
export const Network = isAndroid && NativeNetwork
  ? {
      /**
       * Calls `cb(what)` at every change: "arrived", "lost", "address",
       * "valid". Gives back the function to stop.
       */
      subscribe(cb) {
        call(NativeNetwork, 'start');
        const emitter = new NativeEventEmitter(NativeNetwork);
        const sub = emitter.addListener('duetto-network', (v) => cb(String(v || '')));
        return () => sub.remove();
      },

      /**
       * Tells Android that on this network the traffic does not get
       * through, and to check it now. See NetworkModule.
       */
      /**
       * React Native's WebSocket without WebView's cookies, so that a
       * WebView update does not close Duetto: "ok", or why not.
       * Synchronous, as it must come before the first socket. See
       * SocketsWithoutCookies.
       */
      socketsWithoutCookies() {
        try {
          const fn = NativeNetwork.socketsWithoutCookies;
          return typeof fn === 'function' ? String(fn()) : 'missing';
        } catch {
          return 'failed';
        }
      },

      reportNotCarrying: () => call(NativeNetwork, 'reportNotCarrying'),

      /**
       * Looks at which network is carrying us now, and announces the
       * change if the announcement never came. It is what the
       * heartbeat asks with the screen off, when nobody was awake to
       * hear the system's word. See NetworkModule.
       */
      recheck: () => call(NativeNetwork, 'recheck'),
      /** which network carries the traffic now: 'wifi', 'mobile', 'other' or 'none' */
      kind: () => call(NativeNetwork, 'kind'),

      /**
       * The emergency lane: mobile data switched on and every socket
       * bound to it, deaf wifi or not. Costs radio - whoever opens it
       * closes it. See NetworkModule.
       */
      requestMobile: () => call(NativeNetwork, 'requestMobile'),
      releaseMobile: () => call(NativeNetwork, 'releaseMobile'),

      /**
       * One question through the mobile radio alone, with nothing
       * bound to it: is this host reachable over there? It tells a
       * deaf wifi from a server that is down for everybody - from the
       * wifi's side the two are the same silence. See NetworkModule.
       */
      probeViaMobile: (host, port, timeoutMs) =>
        call(NativeNetwork, 'probeViaMobile', String(host), Number(port), Number(timeoutMs)),
    }
  : {
      subscribe: () => () => {},
      socketsWithoutCookies: () => 'not-android',
      reportNotCarrying: unavailable,
      recheck: unavailable,
      requestMobile: unavailable,
      releaseMobile: unavailable,
      probeViaMobile: unavailable,
    };

/**
 * Whether the app is really showing anything on the screen.
 *
 * Different from React Native's AppState, which on Android reports the
 * activity's pause: in Picture-in-Picture the activity is paused but the
 * little window is perfectly visible. What counts here is onStart/onStop,
 * which in PiP do not fire.
 */
export const Visibility = isAndroid && NativeVisibility
  ? {
      /** True if the app is visible right now. */
      get: () => call(NativeVisibility, 'isVisible'),

      /**
       * Keeps the screen out of screenshots, recordings and the recent
       * apps while `on`: for the hand-over's QR code.
       */
      secure: (on) => call(NativeVisibility, 'secure', !!on),

      /**
       * Calls `cb(visible)` at every change. Gives back the function to
       * stop.
       */
      subscribe(cb) {
        call(NativeVisibility, 'start');
        const emitter = new NativeEventEmitter(NativeVisibility);
        const sub = emitter.addListener('duetto-visibility', (v) => cb(!!v));
        return () => sub.remove();
      },
    }
  : { get: unavailable, secure: unavailable, subscribe: () => () => {} };


/**
 * The volume keys, while one is in the channel.
 *
 * The app takes them in hand and passes them to the system; the event
 * arrives here only when the system did NOT move, because the call volume
 * is at its limit - which on a good many phones, on speaker, is the
 * normal state of things. In that case it is up to the app to raise the
 * other voice on its own account.
 */
export const Volume = isAndroid && NativeVolume
  ? {
      /** In the channel yes, outside no: outside the keys are the system's. */
      takeKeys: (active) => call(NativeVolume, 'takeKeys', !!active),

      /**
       * Calls `cb(+1 | -1)` when the system volume does not move.
       * Gives back the function to stop listening.
       */
      subscribe(cb) {
        const emitter = new NativeEventEmitter(NativeVolume);
        const sub = emitter.addListener('duetto-volume', (d) => cb(Number(d) || 0));
        return () => sub.remove();
      },

      /**
       * The phone's call volume: `{ volume, max }`.
       *
       * It is half of what one hears - the other half is Duetto's gain -
       * and it is the half Android remembers separately for every output
       * and which moves from outside as well.
       */
      read: () => call(NativeVolume, 'read'),

      /** Puts it at an exact value, with no sounds and no system bar. */
      set: (value) => call(NativeVolume, 'set', Math.round(Number(value) || 0)),

      /** the call volume's steps in dB below the top, for an output; [] if unknown */
      steps: (route) => call(NativeVolume, 'steps', String(route || '')),

      /** all of Android's volumes: [{ name, volume, max, min }] */
      streams: () => call(NativeVolume, 'streams'),

      /** one of them at an exact value: 'ok' | 'held' | 'refused' | 'failed' */
      setStream: (name, value) =>
        call(NativeVolume, 'setStream', String(name), Math.round(Number(value) || 0)),

      /**
       * Calls `cb(value)` when the call volume changes, by another app's
       * hand as well.
       */
      listenToSystem(cb) {
        call(NativeVolume, 'listenToSystem');
        const emitter = new NativeEventEmitter(NativeVolume);
        const sub = emitter.addListener('duetto-volume-system', (v) => cb(Number(v)));
        return () => sub.remove();
      },
    }
  : {
      takeKeys: unavailable,
      subscribe: () => () => {},
      read: () => Promise.resolve({ volume: 0, max: 0 }),
      set: unavailable,
      steps: () => Promise.resolve([]),
      streams: () => Promise.resolve([]),
      setStream: () => Promise.resolve('unknown'),
      listenToSystem: () => () => {},
    };


/**
 * The sounds for calling the other back when they are in the channel but
 * do not answer.
 *
 * They come out of the alarm volume, not the conversation one: see
 * Alarm.kt.
 */
export const Alarm = isAndroid && NativeAlarm
  ? {
      // `volume`: for the echoes and the cues, 0 to 1; left out, a third.
      play: (name, echo, maxMs, volume) =>
        call(NativeAlarm, 'play', String(name), !!echo, Number(maxMs) || 0,
          volume === undefined ? -1 : Number(volume)),
      stop: () => call(NativeAlarm, 'stop'),
      /** the volume test's beeps, on the voice's own stream */
      test: () => call(NativeAlarm, 'test'),
      list: () => call(NativeAlarm, 'list'),
    }
  : { play: unavailable, stop: unavailable, test: unavailable, list: () => Promise.resolve([]) };

/**
 * The other apps' notification sounds in the channel, where Android
 * keeps them quiet as in a call. See OtherSounds.kt.
 */
export const OtherSounds = isAndroid && NativeOtherSounds
  ? {
      /** the level, a share of the cues' stream top; 0 = off, -1 = Android's notification volume */
      setShare: (share) => call(NativeOtherSounds, 'setShare', Number(share) || 0),
      /** whether this build has the listener at all */
      declared: () => call(NativeOtherSounds, 'declared'),
      /** whether the notification access is granted */
      allowed: () => call(NativeOtherSounds, 'allowed'),
      /** Android's screen where the access is granted or taken back */
      openAccess: () => call(NativeOtherSounds, 'openAccess'),
    }
  : { setShare: () => Promise.resolve(false), declared: () => Promise.resolve(false), allowed: () => Promise.resolve(false), openAccess: () => Promise.resolve(false) };
