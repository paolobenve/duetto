/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DeviceEventEmitter } from 'react-native';
import InCallManager from 'react-native-incall-manager';
import { Journal, Call, Proximity } from 'duetto-platform';
import { t } from './i18n';

/**
 * Audio outputs: speakerphone, the phone's own earpiece, wired
 * headphones, Bluetooth. There are no others on a phone.
 *
 * Which ones are AVAILABLE changes on its own: Bluetooth appears when
 * you pair headphones, the wired one when you plug them in. That is why
 * we listen for the event instead of guessing.
 *
 * The chosen output is remembered: coming back into the channel you get
 * the one you set last time, not one the app decided for you.
 */
export type AudioRoute = 'SPEAKER_PHONE' | 'EARPIECE' | 'WIRED_HEADSET' | 'BLUETOOTH';

/** The order the button cycles through. */
const ORDER: AudioRoute[] = ['SPEAKER_PHONE', 'EARPIECE', 'WIRED_HEADSET', 'BLUETOOTH'];

/** What each output is called on screen. */
export function routeLabel(route: AudioRoute): string {
  return t(`audio.${{
    SPEAKER_PHONE: 'speaker',
    EARPIECE: 'earpiece',
    WIRED_HEADSET: 'wired',
    BLUETOOTH: 'bluetooth',
  }[route]}`);
}

export const ROUTE_ICON: Record<AudioRoute, string> = {
  SPEAKER_PHONE: '\u{1F50A}', // loudspeaker
  EARPIECE: '\u{1F4DE}',      // handset
  WIRED_HEADSET: '\u{1F50C}', // plug
  BLUETOOTH: '\u{1F3A7}',     // headphones
};

const isRoute = (v: any): v is AudioRoute =>
  typeof v === 'string' && (ORDER as string[]).includes(v);

/**
 * Keeps track of the output in use and of the ones available.
 *
 * @param enabled   only while we are in the channel
 * @param preferred the output remembered for THIS connection
 * @param remember  called when the user picks one, and when a headset
 *                  gone gives the sound back to the phone
 *
 * The output is not a setting of the app any more but of the
 * connection: with one person you talk on speaker while cooking, with
 * another one against your ear in the evening. So this hook no longer
 * remembers it by itself - it would not know whose it is - it receives
 * it and hands it back to whoever keeps the connections.
 */
/** What moves the sound by itself, and when. */
export type AutoOutput = {
  /** the phone at the ear, on speaker: the earpiece takes the sound */
  ear: boolean;
  /** ...even while the video is on */
  earWithVideo: boolean;
  /** video is flowing, one way or the other */
  videoOn: boolean;
  /** a Bluetooth earpiece that connects takes the sound */
  bluetooth: boolean;
  /** a wired headset that is plugged in takes the sound */
  wired: boolean;
  /** for the journal: which Bluetooth device was seen, and its choice */
  btSeen?: string;
  /** a Bluetooth headset is connected, by the app's own list of devices */
  btHere?: boolean;
};

/** More than this many changes of output within the window is a fight: see the brake. */
const ROUTE_MAX_CHANGES = 4;
const ROUTE_WINDOW_MS = 10_000;
/** The headset left by the sound: how long before asking whether it is still there. */
const KEEP_WAIT_MS = 1_500;
/** how long the call is given to confirm an output asked for: see confirmRoute */
const CONFIRM_MS = 1_500;
/** how long after the ear's own move the telephony's echo of it is taken as the ear's */
const EAR_ECHO_MS = 2_500;
/** a call closed this recently is the one before a move to another connection: see wornHeadset */
const WORN_WITHIN_MS = 30_000;

export function useAudioRoute(
  enabled: boolean,
  preferred?: string,
  remember?: (route: AudioRoute) => void,
  auto?: AutoOutput,
) {
  /** read from inside the listeners, which are born once */
  const autoRef = useRef(auto);
  autoRef.current = auto;
  // Until the first event arrives, assume the bare minimum.
  const [available, setAvailable] = useState<AudioRoute[]>([
    'SPEAKER_PHONE',
    'EARPIECE',
  ]);
  /** the outputs there are, for a decision taken in a timer */
  const availableRef = useRef(available);
  availableRef.current = available;
  const [current, setCurrent] = useState<AudioRoute>('SPEAKER_PHONE');
  const currentRef = useRef<AudioRoute>('SPEAKER_PHONE');
  useEffect(() => { currentRef.current = current; }, [current]);

  /** The last output picked by hand, restored on coming back in. */
  const wanted = useRef<AudioRoute | null>(null);
  const initialised = useRef(false);
  /** the channel's call is up: the telephony decides the output */
  const inCall = useRef(false);
  /** where the call says its sound is, as the telephony last reported it */
  const callRoute = useRef<AudioRoute | null>(null);
  /** the same, kept past the call's end: where the sound was in the call before */
  const lastCallRoute = useRef<AudioRoute | null>(null);
  /** when the last call ended: 0 while one is up */
  const lastCallEnded = useRef(0);
  /** the latest changes of output, for the brake; and until when it holds */
  const routeTimes = useRef<number[]>([]);
  const frozenUntil = useRef(0);
  const frozen = () => frozenUntil.current > Date.now();
  /**
   * The ear's last move - to the earpiece or back - and when: its echo
   * from the telephony is a moment, not a choice. Counted as a change of
   * output it tripped the brake (seven in twenty seconds, 11 October),
   * which took the earpiece for the output wanted and for the phone's own
   * used last: from then on every headset taken off sent the sound to the
   * earpiece.
   */
  const earMoved = useRef<{ route: AudioRoute; at: number } | null>(null);
  const earMovedNow = (route: AudioRoute) => { earMoved.current = { route, at: Date.now() }; };
  /** the wait before deciding whether a headset left by the sound is still there */
  const keepTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * The last built-in output - speaker or earpiece - the sound came out
   * of. When a Bluetooth earpiece or a wired headset goes away, the
   * call library falls back on ITS default (the earpiece, for audio);
   * the person expects the output they had before the headset.
   */
  const builtIn = useRef<AudioRoute>('SPEAKER_PHONE');
  /** the sound was coming out of a headset at the previous event */
  const headsetWas = useRef(false);
  /** the outputs there were at the previous event: what is new is what arrived */
  const known = useRef<AudioRoute[]>([]);
  const noteBuiltIn = (r: AudioRoute) => {
    if (r === 'SPEAKER_PHONE' || r === 'EARPIECE') builtIn.current = r;
  };
  /**
   * A headset the sound was on in the call just closed, still there.
   *
   * Moving to another connection closes the call and opens the next, and
   * twice the new connection's output - the speaker - was put on over
   * it: on resuming, and on the connection's output coming in. The
   * headset came back a moment later by itself, and two moves in a few
   * seconds made five changes of output: the brake took them for a
   * fight and left the sound on the speaker (the POCO, 1 November 17:44
   * and 17:52). The headset worn is the person's, not the connection's.
   * Only for a call closed a moment ago: a headset left connected on the
   * desk is not taken back hours later. Bluetooth by the app's own list
   * of devices - the library's says it gone for a moment, in between.
   */
  const wornHeadset = (): AudioRoute | null => {
    const was = lastCallRoute.current;
    const ended = lastCallEnded.current;
    if (!was || (ended > 0 && Date.now() - ended > WORN_WITHIN_MS)) return null;
    if (was === 'BLUETOOTH') return autoRef.current?.btHere ? was : null;
    if (was === 'WIRED_HEADSET') return availableRef.current.includes(was) ? was : null;
    return null;
  };
  const rememberRef = useRef(remember);
  rememberRef.current = remember;

  /**
   * Applies an output: through the channel's call when there is one
   * (Calls.kt) - with a call of its own the output is Android's to move
   * as well, and what the app set by the other road was overwritten -
   * else through the call library, with a fallback if it will not
   * choose.
   */
  const applyRoute = useCallback((route: AudioRoute) => {
    Call.setRoute(route).then((through) => {
      if (!through) applyByLibrary(route);
    }).catch(() => applyByLibrary(route));
    confirmRoute(route, 0);
    // Refs only, in both: the first render's are as good as any.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * A headset gone, the sound back on the phone's own output used last -
   * and that is now the output remembered for the pair. Remembered
   * only when picked by hand, the helmet switched off stayed the pair's
   * output: entering again twenty minutes later went looking for it, and
   * Android put the sound to the ear (27 October). Coming back, the
   * headset takes the sound by its own rule, asked or always.
   */
  const fallBack = useCallback((back: AudioRoute, why = '') => {
    wanted.current = back;
    currentRef.current = back;
    setCurrent(back);
    applyRoute(back);
    Journal.mark(`output:back:${back}${why}`).catch(() => { /* noop */ });
    rememberRef.current?.(back);
  }, [applyRoute]);

  /**
   * An output asked for during the call, confirmed.
   *
   * Moving from one connection to another closes a call and opens the
   * next in the same second; the speaker asked for on the new one was
   * lost between the two - the phone said speaker, the call stayed at
   * the ear. What the call reports is waited for: not there within a
   * second and a half, the output is asked once more; still not, it is
   * written down as refused.
   *
   * But the call does not always say. Entering, the speaker reached it
   * a moment before it was made active: it said speaker, then its own
   * earpiece, then put the speaker on in silence (20 October, and 14).
   * The button stayed on the earpiece with the sound on the speaker,
   * and the speaker asked again was written down as refused. So before
   * asking again Android's audio is asked where the sound is: there
   * already, the button follows it and nothing is asked.
   */
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmRoute = (route: AudioRoute, attempt: number) => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    const stands = () => inCall.current && !frozen() && callRoute.current !== route
      // Something newer was chosen meanwhile: that one stands.
      && !(wanted.current && wanted.current !== route);
    confirmTimer.current = setTimeout(() => {
      confirmTimer.current = null;
      if (!stands()) return;
      Call.whereNow().catch(() => null).then((real) => {
        if (!stands() || confirmTimer.current) return;
        const said = callRoute.current ?? '?';
        if (real === route) {
          callRoute.current = route;
          currentRef.current = route;
          setCurrent(route);
          if (route === wanted.current) noteBuiltIn(route);
          Journal.mark(`output:by-device:${route}:${said}`).catch(() => { /* noop */ });
          return;
        }
        if (attempt === 0) {
          Journal.mark(`output:retry:${route}:${said}:${real ?? '?'}`).catch(() => { /* noop */ });
          Call.setRoute(route).then((through) => {
            if (!through) applyByLibrary(route);
          }).catch(() => applyByLibrary(route));
          confirmRoute(route, 1);
          return;
        }
        Journal.mark(`output:refused:${route}:${said}:${real ?? '?'}`).catch(() => { /* noop */ });
      });
    }, CONFIRM_MS);
  };

  const applyByLibrary = (route: AudioRoute) => {
    const icm = InCallManager as any;
    try {
      if (typeof icm.chooseAudioRoute === 'function') {
        const res = icm.chooseAudioRoute(route);
        if (res && typeof res.catch === 'function') res.catch(() => { /* noop */ });
      } else {
        // Bare fallback: at least speakerphone on and off.
        InCallManager.setForceSpeakerphoneOn(route === 'SPEAKER_PHONE');
      }
    } catch {
      /* noop */
    }
  };

  /**
   * Where Android puts the call's sound, when the channel is a call.
   *
   * It moves it by itself as a phone does: a Bluetooth earpiece that
   * connects takes the call. With "only when asked" that is refused and
   * the output of before put back; asked for, or with the automatic
   * choice on, it is kept. And the call, born on Android's default -
   * the earpiece - is put on the output wanted.
   */
  useEffect(() => {
    if (!enabled) { inCall.current = false; return; }
    return Call.subscribe((st) => {
      if (st === 'ended' || st === 'ended-by-system' || st === 'failed') {
        inCall.current = false;
        callRoute.current = null;
        lastCallEnded.current = Date.now();
        return;
      }
      if (st === 'active' || st === 'resumed') {
        inCall.current = true;
        const w = wanted.current;
        if (w && !frozen()) setTimeout(() => applyRoute(w), 300);
        return;
      }
      if (!st.startsWith('route:')) return;
      const r = st.slice('route:'.length);
      if (!isRoute(r)) return;
      inCall.current = true;
      callRoute.current = r;
      lastCallRoute.current = r;
      lastCallEnded.current = 0;
      // The ear's own move, coming back: shown, and nothing else - not
      // counted for the brake, not taken for the output wanted.
      const em = earMoved.current;
      if ((em && em.route === r && Date.now() - em.at < EAR_ECHO_MS)
          || (earFrom.current && r === 'EARPIECE')) {
        currentRef.current = r;
        setCurrent(r);
        return;
      }
      /**
       * The brake: more than four changes of output in ten seconds is a
       * fight, not a choice - on 4 October two directors, the telephony
       * and the old audio library, tossed the sound between headset and
       * speaker several times a second for a minute and a half, and the
       * app was too busy to keep the link. Frozen, the output is taken
       * as it comes and nothing is applied, until ten quiet seconds.
       */
      const now = Date.now();
      routeTimes.current = [...routeTimes.current.filter((x) => now - x < ROUTE_WINDOW_MS), now];
      if (frozenUntil.current === 0 && routeTimes.current.length > ROUTE_MAX_CHANGES) {
        Journal.mark(`output:oscillation:${r}`).catch(() => { /* noop */ });
      }
      if (routeTimes.current.length > ROUTE_MAX_CHANGES) frozenUntil.current = now + ROUTE_WINDOW_MS;
      if (frozen()) {
        wanted.current = r;
        currentRef.current = r;
        setCurrent(r);
        return;
      }
      frozenUntil.current = 0;
      const a = autoRef.current;
      const headset = r === 'BLUETOOTH' || r === 'WIRED_HEADSET';
      if (headset && wanted.current !== r) {
        const allowed = r === 'BLUETOOTH' ? a?.bluetooth : a?.wired;
        if (!allowed) {
          const back = wanted.current && wanted.current !== r ? wanted.current : builtIn.current;
          Journal.mark(`route:${r === 'BLUETOOTH' ? `bt-declined:${a?.btSeen ?? '?'}` : 'wired-declined'}`)
            .catch(() => { /* noop */ });
          applyRoute(back);
          return;
        }
        wanted.current = r;
      }
      /**
       * The headset wanted, and the sound moved off it to the phone's
       * own output: by whom? If the headset is still there, by somebody
       * that was not asked - at entry, a moment after the headset was
       * put back, the earpiece took it and kept it. If it has gone, it
       * is the fallback of a headset switched off. The list of outputs
       * may say so a moment late: the answer waits a second and a half,
       * then puts the headset back, or goes to the phone's own output
       * used last.
       */
      const wantedHeadset = wanted.current === 'BLUETOOTH' || wanted.current === 'WIRED_HEADSET';
      if (!headset && wantedHeadset && !earFrom.current) {
        currentRef.current = r;
        setCurrent(r);
        if (keepTimer.current) clearTimeout(keepTimer.current);
        keepTimer.current = setTimeout(() => {
          keepTimer.current = null;
          const w = wanted.current;
          if ((w !== 'BLUETOOTH' && w !== 'WIRED_HEADSET') || currentRef.current === w || frozen()) return;
          if (availableRef.current.includes(w)) {
            Journal.mark(`output:kept:${w}`).catch(() => { /* noop */ });
            applyRoute(w);
            return;
          }
          fallBack(builtIn.current);
        }, KEEP_WAIT_MS);
        return;
      }
      // A headset gone: Android falls back on the earpiece, its own
      // default; the person expects the built-in output of before - on
      // speaker, a Bluetooth earpiece put on and taken off left the call
      // at the ear.
      const was = currentRef.current;
      const wasHeadset = was === 'BLUETOOTH' || was === 'WIRED_HEADSET';
      if (wasHeadset && !headset && r !== builtIn.current && wanted.current !== r) {
        fallBack(builtIn.current);
        return;
      }
      // Out of a headset onto the phone's own output: that is what is
      // wanted now. Left on the headset, the speaker the sound came back
      // to was never remembered, and the next restart looked for the
      // headset that had gone.
      if (wasHeadset && !headset) {
        wanted.current = r;
        rememberRef.current?.(r);
      }
      currentRef.current = r;
      setCurrent(r);
      // The phone's own output used last is the one chosen or reached,
      // not one Android passed through: the earpiece of a moment noted
      // here sent the sound to the ear when the headset was switched
      // off, instead of to the speaker in use before.
      if (r === wanted.current) noteBuiltIn(r);
    });
  }, [enabled, applyRoute, fallBack]);

  // The preference comes from the connection in use, and changes with it.
  useEffect(() => {
    if (!isRoute(preferred)) return;
    let want: AudioRoute = preferred;
    /*
     * A headset remembered and not here: the phone's own output used
     * last. Applied all the same, it went to Android's default - the
     * earpiece - on 27 October, the helmet switched off twenty minutes
     * before. Only once the outputs are known: before the first event
     * the list is a guess, and the first event looks after it (below).
     */
    if (enabled && initialised.current && (want === 'BLUETOOTH' || want === 'WIRED_HEADSET')
      && !availableRef.current.includes(want)) {
      want = builtIn.current;
      Journal.mark(`output:entry:${preferred}-absent:${want}`).catch(() => { /* noop */ });
    }
    // A headset worn stays here too: see wornHeadset.
    const worn = enabled ? wornHeadset() : null;
    if (worn && (want === 'SPEAKER_PHONE' || want === 'EARPIECE')) {
      noteBuiltIn(want);
      wanted.current = worn;
      currentRef.current = worn;
      setCurrent(worn);
      Journal.mark(`output:entry-kept:${worn}`).catch(() => { /* noop */ });
      applyRoute(worn);
      return;
    }
    wanted.current = want;
    noteBuiltIn(want);
    setCurrent(want);
    // Not applied outside the channel: an output is chosen when there is
    // a sound to send somewhere.
    if (enabled) applyRoute(want);
  }, [preferred, enabled, applyRoute]);

  /**
   * The phone at the ear.
   *
   * On speaker, the sensor covered means the phone has been brought to
   * the ear: the sound goes to the earpiece and the screen goes off,
   * as in a phone call; uncovered, both come back. The choice
   * remembered for the pair is not touched - this is a moment, not a
   * decision - and a choice made by hand in the meantime cancels the
   * way back. Not while a headset carries the sound, and not with the
   * video on unless asked, because then the phone is held to be looked
   * at. It cannot tell an ear from a pocket, which is why this is an
   * option. With the earpiece already the output, only the screen goes
   * off and comes back, as a phone does in a call.
   *
   * The sensor is Duetto's own, which does not count a phone lying flat
   * (see ProximityModule): the call library's, listened to before, took
   * the POCO on the table for a POCO at the ear, and the sound went to
   * the earpiece by itself. Its sensor is switched off where the
   * library is started. The screen is held off by the module too, which
   * so knows when a hand switches it on: then it says the ear is gone,
   * and the speaker comes back at once.
   */
  const earFrom = useRef<AudioRoute | null>(null);
  const earDark = useRef(false);
  useEffect(() => {
    if (!enabled) { earFrom.current = null; earDark.current = false; return; }
    const stop = Proximity.subscribeEar((near) => {
      const a = autoRef.current;
      if (near) {
        if (earFrom.current || earDark.current) return;
        if (currentRef.current === 'EARPIECE') {
          earDark.current = true;
          Proximity.darken(true).catch(() => { /* noop */ });
          return;
        }
        if (!a?.ear) return;
        if (a.videoOn && !a.earWithVideo) return;
        if (currentRef.current !== 'SPEAKER_PHONE') return;
        earFrom.current = 'SPEAKER_PHONE';
        currentRef.current = 'EARPIECE';
        setCurrent('EARPIECE');
        earMovedNow('EARPIECE');
        applyRoute('EARPIECE');
        Proximity.darken(true).catch(() => { /* noop */ });
        Journal.mark('output:ear').catch(() => { /* noop */ });
      } else if (earFrom.current) {
        const back = earFrom.current;
        earFrom.current = null;
        currentRef.current = back;
        setCurrent(back);
        earMovedNow(back);
        applyRoute(back);
        Proximity.darken(false).catch(() => { /* noop */ });
        Journal.mark('output:ear:back').catch(() => { /* noop */ });
      } else if (earDark.current) {
        earDark.current = false;
        Proximity.darken(false).catch(() => { /* noop */ });
      }
    });
    return () => {
      stop();
      if (earFrom.current || earDark.current) {
        earFrom.current = null;
        earDark.current = false;
        Proximity.darken(false).catch(() => { /* noop */ });
      }
    };
  }, [enabled, applyRoute]);

  useEffect(() => {
    if (!enabled) {
      initialised.current = false;
      // Coming back in, a headset already there counts as arrived.
      known.current = [];
      return;
    }

    const sub = DeviceEventEmitter.addListener(
      'onAudioDeviceChanged',
      (data: any) => {
        try {
          const raw = data?.availableAudioDeviceList;
          const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
          let routes: AudioRoute[] = [];

          if (Array.isArray(list)) {
            routes = list.filter(isRoute) as AudioRoute[];
            if (routes.length > 0) setAvailable(routes);
          }
          /**
           * One director only. With the channel's call up, the output is
           * the telephony's to decide (see the subscription above); this
           * library, which managed it before the call existed, is only
           * asked which outputs there are. Left to decide too, it read a
           * headset missing from its own list as a headset gone, put the
           * speaker back, then saw the headset and took it again - and
           * the telephony answered every move.
           */
          if (inCall.current || frozen()) {
            known.current = routes.length > 0 ? routes : known.current;
            return;
          }

          const selected: AudioRoute | null = isRoute(data?.selectedAudioDevice)
            ? data.selectedAudioDevice : null;
          if (selected) setCurrent(selected);
          // A headset gone - the one wanted, or simply the one in use:
          // back to the built-in output of before, not to the library's.
          const headsetGone = initialised.current && routes.length > 0
            && selected !== null
            && !routes.includes('BLUETOOTH') && !routes.includes('WIRED_HEADSET')
            && (wanted.current === 'BLUETOOTH' || wanted.current === 'WIRED_HEADSET'
              || headsetWas.current)
            && selected !== builtIn.current && routes.includes(builtIn.current);
          headsetWas.current = selected === 'BLUETOOTH' || selected === 'WIRED_HEADSET';
          if (headsetGone) {
            fallBack(builtIn.current);
          } else if (selected && selected === wanted.current) {
            // Only the output wanted, as for the call's own word: moving
            // from one connection to another, between the call closed and
            // the next one up, the library says its own earpiece for a
            // moment, and that was taken for the phone's output used last -
            // the headset switched off later went to the ear (1 November).
            noteBuiltIn(selected);
          }

          // On the first event we restore the last output chosen, if it
          // is still plugged in. Otherwise we stay on the system's own:
          // we force nothing of our own accord.
          if (!initialised.current && routes.length > 0) {
            initialised.current = true;
            let want = wanted.current;
            // A headset remembered and not here: the phone's own output
            // used last, not Android's default earpiece.
            if (want && !routes.includes(want) && routes.includes(builtIn.current)) {
              want = builtIn.current;
              wanted.current = want;
            }
            if (want && routes.includes(want) && want !== data?.selectedAudioDevice) {
              setCurrent(want);
              applyRoute(want);
            }
          }

          /*
           * A headset that has just appeared takes the sound, if asked
           * to - as the phone does with its own calls. The library would
           * do it by itself, but only while nobody has chosen an output,
           * and we always have: the pair's choice is put back on entry,
           * and from then on the library holds it sovereign. So what is
           * new in the list is looked at here. Arriving with the headset
           * already connected counts as arriving too. Going away, the
           * way back to the built-in output of before is above.
           */
          if (routes.length > 0) {
            const a = autoRef.current;
            const arrived = routes.filter((r) => !known.current.includes(r));
            known.current = routes;
            // With both, Bluetooth wins: a wire plugged in while a
            // Bluetooth earpiece carries the sound changes nothing.
            const take: AudioRoute | null =
              a?.bluetooth && arrived.includes('BLUETOOTH') ? 'BLUETOOTH'
                : a?.wired && arrived.includes('WIRED_HEADSET') && selected !== 'BLUETOOTH'
                  ? 'WIRED_HEADSET'
                  : null;
            if (take && selected !== take) {
              earFrom.current = null;
              wanted.current = take;
              currentRef.current = take;
              setCurrent(take);
              applyRoute(take);
              Journal.mark(`output:auto:${take}`).catch(() => { /* noop */ });
            }
          }
        } catch {
          // an event in an unexpected shape: better ignored than
          // allowed to break the audio
        }
      },
    );

    return () => sub.remove();
  }, [enabled, applyRoute, fallBack]);

  /** Moves to the next available output, and remembers it. */
  const cycle = useCallback(() => {
    const options = ORDER.filter((r) => available.includes(r));
    if (options.length < 2) return;
    const i = options.indexOf(current);
    const next = options[(i + 1) % options.length];

    setCurrent(next); // hopeful: the event will confirm it
    earFrom.current = null;
    wanted.current = next;
    noteBuiltIn(next);
    applyRoute(next);
    remember?.(next);
  }, [available, current, applyRoute, remember]);

  /**
   * Puts the chosen output back, right now.
   *
   * Needed after somebody else has had a hand in the audio:
   * InCallManager's `start` takes the output back to the system default,
   * and that happens on every entry into the channel - including the
   * entry that follows a change of connection. Without this, the choice
   * was applied to an audio path that had just been switched off, and
   * then overwritten by whoever switched it back on: it was saved and
   * never heard.
   */
  const reapply = useCallback(() => {
    const want = wanted.current;
    // The next device list can still put it right.
    initialised.current = false;
    if (want) {
      setCurrent(want);
      applyRoute(want);
    }
  }, [applyRoute]);

  /**
   * The call was up before this interface listened: its "active" went to
   * the one before (see inCharge.ts). Without knowing, the output was
   * asked of the old library and not of the telephony.
   */
  const callUp = useCallback(() => {
    if (inCall.current) return;
    inCall.current = true;
    const w = wanted.current;
    if (w && !frozen()) setTimeout(() => applyRoute(w), 300);
  }, [applyRoute]);

  /*
   * Only the outputs picked by hand are remembered - by the button and
   * the menu, see select and cycle. They used to be remembered at every
   * settled change too: on entering, before the list of Bluetooth
   * devices had arrived, a headset looked absent, the earpiece stood in
   * for it a moment - and was remembered; the next entry, set to take
   * up the output as it was left, started from the earpiece. A headset
   * picked by hand and not there at the next entry is not looked for:
   * the phone's own output used last stands in for it (see the first
   * event of the device list, and resume).
   */

  /**
   * Back in after the app was closed under us - an update, Android: the
   * output that was in use, whatever the entry's setting says. That
   * setting is for entries one makes.
   */
  const resume = useCallback((route: AudioRoute, present = true) => {
    // A headset remembered and not connected: the phone's own output.
    if (!present) route = builtIn.current;
    // A headset worn stays: the output remembered is only where to go
    // when it goes. See wornHeadset.
    const was = wornHeadset();
    if (was && (route === 'SPEAKER_PHONE' || route === 'EARPIECE')) {
      noteBuiltIn(route);
      wanted.current = was;
      currentRef.current = was;
      setCurrent(was);
      Journal.mark(`output:resume-kept:${was}`).catch(() => { /* noop */ });
      applyRoute(was);
      return;
    }
    wanted.current = route;
    noteBuiltIn(route);
    setCurrent(route);
    applyRoute(route);
  }, [applyRoute]);

  /** Picks one output in particular, and remembers it. */
  const select = useCallback((route: AudioRoute) => {
    if (route === current) return;
    setCurrent(route);
    earFrom.current = null;
    wanted.current = route;
    applyRoute(route);
    remember?.(route);
  }, [current, applyRoute, remember]);

  /**
   * The Bluetooth device the sound went to is gone, by the system's own
   * list - said by the app, which follows the devices.
   *
   * With the channel's call up, the telephony's own word sees to it
   * (see the subscription above). Without one - on 11 October the
   * helmet, switching off, had the call closed four times in a few
   * seconds, and for the minute of the brake there was none - the old
   * library chose, its default being the earpiece: the speaker in use
   * before was never put back, and the one chosen by hand went again
   * nine seconds later. Now the phone's own output used last is put back
   * here.
   */
  const btGone = useCallback(() => {
    if (!enabled) return;
    /**
     * And the brake is let go: the "fight" it saw was the headset going -
     * Android closing the call three or four times in a few seconds,
     * each time on another output. Left on, it was still holding when
     * the call came back a moment later: the output wanted was not put
     * back, and the earpiece the new call is born on was taken for it
     * (the POCO, 13 October 15:56 and 14 October 18:13).
     */
    frozenUntil.current = 0;
    routeTimes.current = [];
    if (inCall.current) return;
    if (wanted.current !== 'BLUETOOTH' && currentRef.current !== 'BLUETOOTH') return;
    fallBack(builtIn.current, ':bt-gone');
  }, [enabled, fallBack]);

  /**
   * Moving to another connection: the brake let go. It is for two
   * directors tossing the sound, not for the moves of a call closed and
   * the next opened - Android puts the new call on an output of its own
   * before the one wanted comes back; counted as a fight, they left the
   * sound where it stood (the POCO, 1 November 17:44 and 17:52).
   */
  const calm = useCallback(() => {
    frozenUntil.current = 0;
    routeTimes.current = [];
  }, []);

  return {
    route: current,
    reapply,
    callUp,
    resume,
    btGone,
    calm,
    /** only the ones really plugged in, in the order they are shown */
    available: ORDER.filter((r) => available.includes(r)),
    /** with a single output there is nothing to choose */
    canCycle: ORDER.filter((r) => available.includes(r)).length > 1,
    cycle,
    select,
  };
}
