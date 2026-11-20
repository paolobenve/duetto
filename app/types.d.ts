/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
// Declarations for the modules with no types of their own.

declare module 'tweetnacl-util' {
  export function decodeUTF8(s: string): Uint8Array;
  export function encodeUTF8(a: Uint8Array): string;
  export function encodeBase64(a: Uint8Array): string;
  export function decodeBase64(s: string): Uint8Array;
}

declare module 'duetto-platform' {
  /** The sounds for calling the other back: they use the alarm volume. */
  export const Alarm: {
    /**
     * `echo`: played by whoever sent it, and then it comes out quietly -
     * `volume` (0 to 1) says how quietly, a third if left out
     */
    play(name: string, echo?: boolean, maxMs?: number, volume?: number): Promise<boolean>;
    stop(): Promise<boolean>;
    /** the volume test's beeps, on the voice's own stream */
    test(): Promise<boolean>;
    list(): Promise<string[]>;
  };

  /** The Bluetooth audio devices, each by name. */
  export const AudioDevices: {
    list(): Promise<{ id: string; name: string }[]>;
    subscribe(cb: (d: {
      event: 'added' | 'removed' | 'battery'; id: string; name: string; level?: number;
    }) => void): () => void;
    /** the battery of the Bluetooth device `id`, 0-100, or null when unknown */
    battery(id: string): Promise<number | null>;
    /** how the voice is taken now, one line for the journal */
    voice(): Promise<string>;
    /** WebRTC's warnings in Android's log, from the next start */
    setWebrtcLog(on: boolean): Promise<boolean>;
  };

  /** The channel as a call, for Android's telephony. */
  export const Call: {
    start(name: string): Promise<string>;
    end(): Promise<boolean>;
    resume(): Promise<boolean>;
    watchRinging(): Promise<boolean>;
    /** the call-waiting beeps made faint while the phone rings, or not */
    setQuietWaitingBeeps(on: boolean): Promise<boolean>;
    setRoute(route: string): Promise<boolean>;
    /** where the sound really is, as Android's audio has it; null when unknown */
    whereNow(): Promise<string | null>;
    subscribe(cb: (state: string) => void): () => void;
  };

  export const Volume: {
    /** in the channel the app takes the volume keys; outside it leaves them */
    takeKeys(active: boolean): Promise<boolean>;
    /** `cb(+1|-1)` when the system volume did not move */
    subscribe(cb: (direction: number) => void): () => void;
    /** the phone's call volume, and its maximum */
    read(): Promise<{ volume: number; max: number }>;
    /** puts it at an exact value */
    set(value: number): Promise<boolean>;
    /** the call volume's steps, in dB below the top, for an output; [] if unknown */
    steps(route: string): Promise<number[]>;
    /** all of Android's volumes, in the order to show them */
    streams(): Promise<{
      name: 'call' | 'media' | 'ring' | 'notification' | 'alarm';
      volume: number; max: number; min: number;
    }[]>;
    /** one of them at an exact value, and how it went */
    setStream(name: string, value: number): Promise<'ok' | 'held' | 'refused' | 'failed' | 'unknown'>;
    /** `cb(value)` when the call volume changes, from outside as well */
    listenToSystem(cb: (value: number) => void): () => void;
  };

  /** Reading a QR code with the camera: its text, or '' if none was read. */
  export const Scanner: {
    scan(hint: string): Promise<string>;
  };

  /** The language the phone is set to, as a two-letter code. */
  export const Locale: {
    language: string;
    current(): Promise<string>;
  };

  /** When something covers the screen: a pocket, a closed case. */
  export const Proximity: {
    get(): Promise<boolean>;
    subscribe(cb: (covered: boolean) => void): () => void;
    /** at the ear: near, and the phone not lying flat */
    subscribeEar(cb: (atEar: boolean) => void): () => void;
    /** the screen held off at the ear, or let go */
    darken(on: boolean): Promise<boolean>;
  };

  /** A beat every minute, arriving with the screen off too. */
  export const Heartbeat: {
    subscribe(cb: () => void): () => void;
    /** close together while without a server, far apart when connected */
    fast(quick: boolean): Promise<boolean>;
    /** a beat every two seconds for `ms`, under `tag`, while a lost server is dialled again; 0 lets go */
    redial(tag: string, ms: number): Promise<boolean>;
    subscribeRedial(cb: () => void): () => void;
  };

  /** The phone's changes of network: cell, wifi, new address. */
  export const Network: {
    subscribe(cb: (what: string) => void): () => void;
    /** React Native's WebSocket without WebView's cookies: "ok", or why not */
    socketsWithoutCookies(): string;
    /** "on this network the traffic does not get through, check it now" */
    reportNotCarrying(): Promise<boolean>;
    /** looks at the network now, and announces a change nobody heard */
    recheck(): Promise<boolean>;
    /** which network carries the traffic now: 'wifi', 'mobile', 'other' or 'none' */
    kind(): Promise<string>;
    /** the emergency lane: mobile data on and every socket bound to it */
    requestMobile(): Promise<boolean>;
    probeViaMobile(host: string, port: number, timeoutMs: number): Promise<boolean>;
    releaseMobile(): Promise<boolean>;
  };

  /** Android foreground service: keeps presence in the channel alive. */
  export const Foreground: {
    start(text?: string, withCamera?: boolean): Promise<boolean>;
    setCameraActive(active: boolean): Promise<boolean>;
    /** in the channel or merely waiting: the wake lock follows this */
    setInChannel(active: boolean): Promise<boolean>;
    /** the other there to hear: the processor is kept awake only then */
    setPeerHere(here: boolean): Promise<boolean>;
    /** "leave and become unavailable", written where a reboot cannot erase it */
    setAvailable(v: boolean): Promise<boolean>;
    isAvailable(): Promise<boolean>;
    recentsClearedAt(): Promise<number>;
    /** whether the watchdog alarm has anything to watch over */
    watchdogWanted(v: boolean): Promise<boolean>;
    /**
     * text of the standing notification, and the connection name to put in
     * front; `actions` the buttons of the connection in use, comma apart:
     * 'enter' or 'wait', and 'alert' when the other can be called
     */
    setText(text: string, name?: string, actions?: string,
      labels?: { enter: string; wait: string; alert?: string }): Promise<boolean>;
    /** a word over everything, gone by itself */
    toast(text: string): Promise<boolean>;
    stop(): Promise<boolean>;
    notify(name: string, text: string): Promise<boolean>;
    /**
     * a call from a connection not in use: touched, it opens the app on
     * it; it sounds as that connection was set to (empty: the one in use's)
     */
    /** an alert gone by itself after `ms`: news the standing notification says too */
    notifyBrief(name: string, text: string, ms: number): Promise<boolean>;
    renewAlert(text: string): Promise<boolean>;
    ringFor(sound?: { vibration?: string; sound?: string; uri?: string; level?: number }): Promise<boolean>;
    notifySilent(name: string, text: string, pairId?: string): Promise<boolean>;
    notifyFor(name: string, text: string, pairId: string,
      sound?: { vibration?: string; sound?: string; uri?: string; level?: number }): Promise<boolean>;
    /**
     * the connection the app was opened for by a notification, once; null
     * if none; "enter:" in front when it is to go into its channel too
     */
    takeOpenedPair(): Promise<string | null>;
    /** quiet news: it does not sound and does not buzz */
    note(name: string, text: string): Promise<boolean>;
    /** takes the news away when it is not true any more */
    clearNote(): Promise<boolean>;
    /** why Android closed Duetto: stays until touched or clearKeptNote, ten minutes if `fades` */
    noteKept(name: string, text: string, fades?: boolean): Promise<boolean>;
    clearKeptNote(): Promise<boolean>;
    /** the other connections under the standing notification's own: "id\tstate\twords" a line */
    setPairLines(lines: string): Promise<boolean>;
    /** starts listening without an interface, when the app is about to go */
    resumePresence(): Promise<boolean>;
    clearNotification(): Promise<boolean>;
    deviceName(): Promise<string>;
    battery(): Promise<{ percent: number; charging: boolean }>;
    isBatteryUnrestricted(): Promise<boolean>;
    requestBatteryUnrestricted(): Promise<boolean>;
    lastAutoStart(): Promise<number>;
    uptimeMs(): Promise<number>;
    /** the processor held up for at most `ms`, while a lost server is dialled again */
    holdAwake(tag: string, ms: number): Promise<boolean>;
    letSleep(tag: string): Promise<boolean>;
    hasAutoStartScreen(): Promise<boolean>;
    openAutoStartSettings(): Promise<boolean>;
    openAppSettings(): Promise<boolean>;
  };

  /** The system's Picture-in-Picture. */
  export const Pip: {
    isSupported(): Promise<boolean>;
    enter(aspect?: number): Promise<boolean>;
    /** when the little window begins or ends; gives back the stop */
    subscribe(cb: (inPip: boolean) => void): () => void;
  };

  /** The app's window. */
  export const AppWindow: {
    minimize(): Promise<boolean>;
    /** somebody opened the app from outside; gives back the stop */
    onOpened(cb: () => void): () => void;
  };

  /** The other's voice levelled by a compressor: see Leveller.kt. */
  export const Leveller: {
    setWanted(on: boolean): Promise<boolean>;
    /** the level chosen is over the maximum: see Leveller.kt, `above` */
    setAbove(on: boolean): Promise<boolean>;
    setGain(gain: number): Promise<boolean>;
    /** "on:frequency:<who wrote it>", "limit:frequency:<who wrote it>", "off", "waiting",
     * "failed:why" or "limit-failed:why" */
    state(): Promise<string | false>;
    /** Gives back the function to stop listening. */
    subscribe(cb: (state: string) => void): () => void;
    /** whether this phone can level: "" not known yet, "yes", "no:why" */
    available(): Promise<string | false>;
    /** Gives back the function to stop listening. */
    onAvailable(cb: (available: string) => void): () => void;
  };

  /** What the video side of this phone can do. */
  export const Codecs: {
    hasHardwareVp9Encoder(): Promise<boolean>;
  };

  /** Consumption journal: lines written by the service, read from here. */
  export const Journal: {
    state(s: string): Promise<boolean>;
    /** who has the microphone open and who the camera, on both phones */
    using(mic: boolean, peerMic: boolean, peerVideo: boolean): Promise<boolean>;
    /** how loud the voice is, out and in, its bitrate and its packets a second; '' where unknown */
    voice(mic: string, rx: string, out?: string, inn?: string, pktOut?: string, pktIn?: string): Promise<boolean>;
    /** the picture out and in, the estimated bandwidth, the limit, our ceiling; '' where unknown */
    video(out: string, inn: string, bwe: string, limit: string, cap: string): Promise<boolean>;
    road(loss: string, peerLoss: string, jitter: string, rtt: string,
      vLoss: string, vPeerLoss: string): Promise<boolean>;
    mark(why: string): Promise<boolean>;
    /** the level really heard, in percent: it goes on the periodic line */
    level(percent: number): Promise<boolean>;
    /** whether to write the periodic line: it follows the diagnostics switch */
    sampling(on: boolean): Promise<boolean>;
    /** the name of the connection in use: it goes on every row */
    pair(name: string): Promise<boolean>;
    /** the rows not yet handed to the other side, and the cursor to confirm with markSent */
    unsent(): Promise<{ text: string; cursor: string }>;
    markSent(cursor: string): Promise<boolean>;
    /** the journal emptied, every file of it: the old phone at the end of a hand-over */
    forget(): Promise<boolean>;
    /** the journal's files of the last days, newest first */
    files(days: number): Promise<{ name: string; path: string; text: string }[]>;
    /** Android's share sheet with those files */
    share(days: number, title: string): Promise<boolean>;
    /** which phone this is, for the head of a report */
    phone(): Promise<string>;
    /** which app installed Duetto: its package, '' if Android does not say */
    installer(): Promise<string>;
    /** `who`: which connection it comes from, to keep the files apart */
    appendOther(text: string, who?: string): Promise<boolean>;
    path(): Promise<string>;
    /** how the app died last time; null if the phone does not know */
    lastDeath(): Promise<{
      when: number; cause: string; was: string; description: string;
      /** the name of what Android was updating, if it lets the app see it */
      updatedName?: string;
    } | null>;
  };

  /** The alert's vibration and sound. */
  export const Alerts: {
    configure(
      vibration: 'default' | 'always' | 'never',
      sound: 'default' | 'none' | 'chosen' | 'duetto',
      /** the picked sound's address, or the name of one of Duetto's own */
      uri?: string,
      /** how loud the calls received sound, 0 to 1: see AlertLevel */
      level?: number,
    ): Promise<boolean | string>;
    /** the sound of a call at a level, 0 to 1, to hear it while choosing */
    preview(sound: string, uri: string, level: number): Promise<boolean>;
    pickSound(currentUri?: string): Promise<{ uri: string; name: string } | null>;
  };

  /** Points the volume keys at the conversation's stream. */
  export const Audio: {
    claimVolumeKeys(active: boolean): Promise<boolean>;
    phoneMode(): Promise<string>;
  };

  /**
   * Whether the app is really showing anything. Different from AppState:
   * in Picture-in-Picture the activity is paused but the little window
   * can be seen.
   */
  export const Visibility: {
    get(): Promise<boolean>;
    /** The screen out of screenshots, recordings and the recent apps while on: see handover.ts. */
    secure(on: boolean): Promise<boolean>;
    /** Gives back the function to stop listening. */
    subscribe(cb: (visible: boolean) => void): () => void;
  };

  /** The other apps' notification sounds in the channel: see OtherSounds.kt. */
  export const OtherSounds: {
    /** the level, a share of the cues' stream top; 0 = off, -1 = Android's notification volume */
    setShare(share: number): Promise<boolean>;
    /** whether this build has the listener at all */
    declared(): Promise<boolean>;
    /** whether the notification access is granted */
    allowed(): Promise<boolean>;
    /** Android's screen where the access is granted or taken back */
    openAccess(): Promise<boolean>;
  };
}
