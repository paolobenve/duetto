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
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, Animated,
  useWindowDimensions, Pressable, PanResponder, LayoutAnimation, UIManager, Platform,
  AppState,
} from 'react-native';
import type { GestureResponderEvent } from 'react-native';
import { MediaStream } from 'react-native-webrtc';
import { Journal, Proximity } from 'duetto-platform';
import { t, around } from './i18n';
import type { PresenceStatus } from './signaling';
import VideoStage from './VideoStage';
import { AudioRoute, routeLabel } from './audioRoute';
import { ALARMS } from './alarms';
import { VERSION_LABEL } from './version';
import ChangelogModal from './ChangelogModal';
import VolumesSheet from './VolumesSheet';
import SheetLayer from './SheetLayer';
import type { Avatar } from './avatar';
import { VIDEO_PROFILES } from './config';
import type { VideoQuality, LevelChoice } from './config';
import { LEVEL_CHOICES } from './config';
import type { VideoStats } from './webrtc';
import {
  VideoIcon, MicrophoneIcon, BellIcon, BellRingingIcon, LeaveIcon,
  SettingsIcon, FrontCameraIcon, BackCameraIcon,
  SpeakerIcon, EarpieceIcon, HeadphonesIcon, BluetoothIcon, LevelledIcon,
  CarBatteryIcon, ChargingIcon, WifiIcon, MobileDataIcon, ClockIcon,
} from './Icons';

/**
 * How long a piece of news stays on screen before fading.
 *
 * Ten seconds: long enough to read it without having to clear it by
 * hand.
 */
const NEWS_MS = 10_000;

/**
 * How the buttons go out: at once, but slowly.
 *
 * They used to stand still for a few seconds and then drop all at once:
 * a jump that catches the eye exactly when one wants to look at
 * something else. A continuous ten-second fade has no instant at which
 * something happens, and by the time you notice they are dim they have
 * been dim for a while.
 */
const FADE_MS = 10000;

/**
 * After how long the controls fall asleep.
 *
 * Faded and untouched for a minute: from there on the first touch only
 * wakes them, without pressing anything. It is the same rule as for the
 * invisible controls, extended to the faded ones: a phone left on with
 * Duetto in front must not be able to leave the channel because
 * something came to rest on it.
 */
const SLEEP_MS = 60000;

/**
 * How long the microphone must be held to take the listening along.
 *
 * The other buttons open a menu at 350 ms, and a slow touch there opens
 * at most a menu. Here it would silence the other person too: a touch
 * that lingers has to stay a touch.
 */
const VOICE_BOTH_MS = 600;

/**
 * How visible the controls stay once the fade is over.
 *
 * Forty per cent is the usual one: they can be read, but they do not
 * weigh. Fifteen reduces them to a shadow, for whoever is watching the
 * picture and wants nothing on top of it but not a darkness in which
 * the buttons have to be found from memory. Zero removes them
 * altogether.
 */
const CONTROLS_OPACITY: Record<'none' | 'dim' | 'faint' | 'hidden', number> = {
  /** they never step aside: whoever wants them there always, has them */
  none: 1,
  dim: 0.4,
  faint: 0.15,
  hidden: 0,
};

/**
 * The degrees of fading, for the settings and for the menu a long
 * press on the picture opens: one list, so the two can never disagree.
 */
export const FADING_CHOICES = (): {
  value: 'none' | 'dim' | 'faint' | 'hidden'; label: string; note: string;
}[] => [
  { value: 'none', label: t('settings.controlsNone'), note: t('settings.controlsNoneNote') },
  { value: 'dim', label: t('settings.controlsDim'), note: t('settings.controlsDimNote') },
  { value: 'faint', label: t('settings.controlsFaint'), note: t('settings.controlsFaintNote') },
  { value: 'hidden', label: t('settings.controlsHidden'), note: t('settings.controlsHiddenNote') },
];

/**
 * The "You"/"Not you" label never goes below this.
 *
 * Who one is looking at is the one thing the screen itself does not
 * tell, so it stays legible even when everything else has gone.
 */
const LABEL_DIM = 0.4;

/**
 * Below this width we are in the Picture-in-Picture window: controls
 * and badges would not fit there, so we show the video alone.
 */
const COMPACT_WIDTH = 340;

/**
 * An icon on a light pill: a dark drawing.
 *
 * The background colour is needed by the crossing-out bar as well,
 * which stands apart from the drawing thanks to a thread of the same
 * colour it rests on.
 */
const ON_LIGHT = { color: '#1e1f22', background: 'rgb(243,243,243)' } as const;

/** The drawing for each audio output, for the pill and for the menu. */
const OUTPUT_ICON: Record<
  AudioRoute,
  (p: { size?: number; color?: string; off?: boolean; background?: string }) => JSX.Element
> = {
  SPEAKER_PHONE: SpeakerIcon,
  EARPIECE: EarpieceIcon,
  WIRED_HEADSET: HeadphonesIcon,
  BLUETOOTH: BluetoothIcon,
};

/**
 * A level said in words: how loud it sounds against the phone's own
 * top. The same number the scale shows - ten decibels more sound twice
 * as loud - so that the pills, the audio menu and the scale do not each
 * speak their own tongue. Nothing at zero: the crossed-out mark beside
 * it says it, and "muted" next to it said it twice.
 */
function dbText(level?: number): string {
  if (level == null) return '';
  if (level <= 0) return '';
  return `${Math.round(loudness(20 * Math.log10(level)))}%`;
}

/**
 * The scale of the loudness. A rung every two decibels, the zero - the
 * phone's own top - marked with its figure, the reachable stretch a
 * shade lighter than the rest. Two things on it: the phone's knob, a
 * thin grey mark with a handset, and our level, the cursor, with the
 * figure above. Under it, the button that hushes the output.
 */
/** The rungs the strip snaps to, the same the keys move by. */
const SCALE_STEP_DB = 2;
/**
 * How far from the cursor a finger may land and still take hold of it:
 * about a thumb's width, the cursor itself being six points thin.
 */
const GRAB_DP = 28;
/** a finger holding the cursor moves it only past this, not by trembling */
const GRAB_SLOP_DP = 4;
/** how long the cursor stands out after a touch that missed it */
const BECKON_MS = 700;

/**
 * How loud something sounds, against the phone's own top.
 *
 * Ten decibels more sound twice as loud: that is the ear's own rule,
 * and it is the one the scale is drawn by. A hundred is the phone at
 * its top; fifty really is half as loud, not half the signal.
 */
const loudness = (db: number) => 100 * 2 ** (db / 10);

/**
 * Below this they hear us so faintly it sounds like nothing: a quarter
 * of their phone's top. The level never goes to zero - the scale stops
 * well above - but at its bottom a voice is lost in any room, and the
 * one talking did not know: only the diagnostics showed the figure.
 * Down here it is shown to everybody, in yellow.
 */
const PEER_QUIET_DB = -20;
/** The rungs, at round loudness, every quarter of the phone's own top. */
const LOUD_RUNGS = [25, 50, 75, 100, 125, 150, 175, 200, 225];

// On Android, with the old architecture, layout animations have to be
// switched on by hand, or the card jumps instead of sliding.
if (Platform.OS === 'android') UIManager.setLayoutAnimationEnabledExperimental?.(true);

/** How the card slides between its place beside the scale and the middle. */
const SLIDE = LayoutAnimation.create(250, 'easeInEaseOut', 'opacity');

/** a touch followed this soon by the screen being covered is a cover's */
const UNDO_COVER_MS = 700;
/** a press shorter than this is not a finger */
const MIN_PRESS_MS = 40;
/**
 * A press that begins this soon after another round button acted is
 * part of the same touch, and does nothing.
 *
 * React Native gives a touch to the button under its first finger: a
 * second finger put down meanwhile goes to that same button. But a hand
 * can lift the first finger before the second lands, and then they are
 * two touches. On the Edge, in the month to 3 December, two buttons 10
 * to 20 mm apart - two fingers - acted in the same second five times:
 * video and output, output and call, mic and output. It is Android's
 * own time for joining two taps into a double tap. The same button
 * counts too: output went on and off again within one second.
 */
const TOGETHER_MS = 300;

/** The share of the strip given to the stretch below the phone's lowest step. */
const BOTTOM_BAND = 0.18;

/** What the volume scale takes from the right edge, with air on both sides. */
const SCALE_ROOM = 8 + 72 + 8;

function VolumeScale(p: {
  level: number; phone: number; ceiling: number; min: number; max: number;
  pct: number; muted: boolean;
  /**
   * The phone's lowest step, in dB: below it only Duetto lowers the
   * voice, and the strip gives that stretch a band of its own at the
   * bottom. Missing where the phone's knob is not used.
   */
  knobFloor?: number;
  route: AudioRoute;
  onPick?: (db: number, done: boolean) => void;
  /**
   * A finger has landed on the strip: false, and this touch moves
   * nothing, not even from the cursor. See scaleLands.
   */
  onLand?: () => boolean;
  /**
   * A touch refused by onLand is over: whether it was on the cursor, how
   * long it stayed, and how many points down it slid.
   */
  onSpared?: (cursor: boolean, ms: number, down: number) => void;
  /** a long press on the figure: Android's volumes, all of them (VolumesSheet) */
  onFigureLong?: () => void;
}) {
  const [h, setH] = useState(0);
  /**
   * The bottom band: below the phone's lowest step, a fixed stretch of
   * the strip, even in decibels. Drawn in loudness like the rest it
   * would be a few pixels - on a Motorola Edge the lowest step is
   * already -21 dB - and the level sat on the bottom while the voice
   * went on getting lower.
   */
  const band = p.knobFloor != null && p.knobFloor > p.min ? h * BOTTOM_BAND : 0;
  const base = band > 0 ? p.knobFloor! : p.min;
  const floor = loudness(base);
  const roof = loudness(p.max);
  const span = roof - floor;
  /** how far up the strip a level stands, from the bottom */
  const up = (db: number) => {
    if (band > 0 && db < base) {
      return (Math.max(0, db - p.min) / (base - p.min)) * band;
    }
    const l = Math.min(roof, Math.max(floor, loudness(db)));
    return band + ((l - floor) / span) * (h - band);
  };
  /**
   * Where the finger is, while it is down.
   *
   * Drawn from here and not from the level that comes back: that one
   * travels through the settings and arrives a frame or two later, and
   * in between the strip drew the old level over the new - a white
   * flash over the upper half at every move.
   */
  const [dragging, setDragging] = useState<number | null>(null);
  const shown = dragging ?? p.level;
  /**
   * The finger's place is let go of only when the level that comes
   * back has caught up with it - or after a moment, if it cannot,
   * because an end of the ladder holds it.
   */
  const asked = React.useRef<number | null>(null);
  useEffect(() => {
    if (asked.current === null) return;
    if (Math.abs(p.level - asked.current) < 0.51) {
      asked.current = null;
      setDragging(null);
    }
  }, [p.level]);
  // Hushed, the figure stays: it is the level the output comes back
  // to, and it is what a long press opens all the volumes from. Left
  // blank (10 October to 19 December) it took the long press away with
  // it - a space is no place to hold a finger on.
  const figure = `${Math.round(loudness(shown))}`;
  const phone = up(p.phone);
  const level = up(shown);
  /** the cursor's place, for the finger's handlers, which are made once */
  const levelAt = React.useRef(0);
  levelAt.current = level;
  /**
   * A finger landed on the strip but not on the cursor: the cursor
   * grows for a moment, to show what is to be taken hold of.
   */
  const [beckon, setBeckon] = useState(false);
  const beckonTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (beckonTimer.current) clearTimeout(beckonTimer.current); }, []);

  /**
   * The strip under the finger.
   *
   * The cursor is taken and dragged: the level follows the finger, and
   * settles on the nearest step - the keys move by steps of two
   * decibels. A finger that lands elsewhere on the strip moves nothing.
   * The strip used to jump to wherever it was touched, and on 20
   * November a thumb taking hold of the phone landed on its middle and
   * slid down: the voice went from the top to the bottom, with nobody
   * meaning it. Now only the cursor moves it, and a touch that misses it
   * makes it stand out for a moment instead.
   */
  const pick = (locationY: number, done: boolean) => {
    if (!p.onPick || h <= 0) return;
    const fromBottom = (1 - Math.min(1, Math.max(0, locationY / h))) * h;
    // Back to decibels, which is what the level is kept in: evenly in
    // the bottom band, from loudness above it.
    const db = fromBottom < band
      ? p.min + (fromBottom / band) * (base - p.min)
      : 10 * Math.log2((floor + ((fromBottom - band) / (h - band)) * span) / 100);
    const rung = Math.min(p.ceiling, Math.max(p.min, Math.round(db / SCALE_STEP_DB) * SCALE_STEP_DB));
    setDragging(rung);
    asked.current = rung;
    if (done) {
      // If the level cannot get there - an end of the ladder holds it -
      // the finger's place is let go of all the same, in a moment.
      setTimeout(() => {
        if (asked.current === null) return;
        asked.current = null;
        setDragging(null);
      }, 400);
    }
    p.onPick(db, done);
  };
  /**
   * Where the strip has its top edge on the screen.
   *
   * The place of the finger INSIDE a view is only told truthfully while
   * the finger is on that view: step off it - sideways, or past either
   * end while dragging - and the number that arrives is measured from
   * the edge of whatever view lies under the finger instead. The strip
   * then read someone else's ruler and the level jumped about: at one
   * pixel above the top it read 76 per cent, higher up 132, 152, 174,
   * and below the bottom it ran to the top and then off the drawing.
   *
   * So the edge is written down once, when the finger lands and its
   * place inside the strip is still known, and from there on only
   * screen coordinates are used. Beyond the ends the reckoning goes on
   * being the strip's own, and the clamp in pick() pins it to the top
   * or to the bottom, which is what a finger dragged too far means.
   */
  const top = React.useRef(0);
  /**
   * How far the cursor was from the finger when the finger took hold of
   * it, kept while it drags, so that taking hold moves nothing. Null when
   * the finger landed elsewhere: then the touch moves nothing at all.
   */
  const hold = React.useRef<number | null>(null);
  /** the finger holding the cursor has moved it */
  const moved = React.useRef(false);
  /** the touch under way was refused by onLand: where and when it landed */
  const spared = React.useRef<{ cursor: boolean; at: number; y: number } | null>(null);
  const finger = React.useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      top.current = e.nativeEvent.pageY - e.nativeEvent.locationY;
      moved.current = false;
      const off = (h - levelAt.current) - e.nativeEvent.locationY;
      const cursor = Math.abs(off) <= GRAB_DP;
      const heard = p.onLand?.() ?? true;
      spared.current = heard ? null : { cursor, at: Date.now(), y: e.nativeEvent.pageY };
      if (heard && cursor) {
        hold.current = off;
        return;
      }
      hold.current = null;
      setBeckon(true);
      if (beckonTimer.current) clearTimeout(beckonTimer.current);
      beckonTimer.current = setTimeout(() => {
        beckonTimer.current = null;
        setBeckon(false);
      }, BECKON_MS);
    },
    onPanResponderMove: (e, g) => {
      if (hold.current === null) return;
      if (!moved.current && Math.abs(g.dy) < GRAB_SLOP_DP) return;
      moved.current = true;
      pick((e.nativeEvent.pageY || g.moveY) - top.current + hold.current, false);
    },
    onPanResponderRelease: (e, g) => {
      const s = spared.current;
      spared.current = null;
      if (s) {
        p.onSpared?.(s.cursor, Date.now() - s.at,
          Math.round((e.nativeEvent.pageY || g.moveY) - s.y));
        return;
      }
      const off = hold.current;
      hold.current = null;
      // Taken and let go where it was: nothing was asked.
      if (off === null || !moved.current) return;
      pick((e.nativeEvent.pageY || g.moveY) - top.current + off, true);
    },
    onPanResponderTerminationRequest: () => false,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [h, span, floor, p.onPick, p.onLand, p.onSpared]);

  return (
    <View style={styles.scaleBox} pointerEvents="box-none">
      {/* One line of fixed height, hushed or not: the scale must not
          change size under the finger that hushes it. The "%" sits
          beside the figure, smaller: on a line of its own it read as a
          number broken in two. */}
      <Pressable onLongPress={p.onFigureLong} delayLongPress={500}>
        <Text style={[styles.scaleFigure, styles.scaleFigureLine]} numberOfLines={1}>
          {figure}
          <Text style={styles.scaleUnitInline}>%</Text>
        </Text>
      </Pressable>
      <View
        style={styles.scaleTrack}
        onLayout={(e) => setH(e.nativeEvent.layout.height)}
        {...finger.panHandlers}>
        {/* Everything drawn here is deaf to the finger: touching one of
            these pieces would give a place measured against that piece
            and not against the scale - the wrong level, a jump, and a
            drag that sometimes would not start. The track alone
            listens, and it is the ruler. */}
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
        {h > 0 ? (
          <>
            {/* A strip that fills. White up to the phone's own volume,
                and what Duetto adds above it in the blue of the figure:
                the boost is seen as a boost. Taking away instead of
                adding, the white is what is left - up to where one is
                really listening - and above it the part given up,
                faint, so that the edge of the white and the bar always
                say the same thing. */}
            {/* The pieces are square and the frame is round: rounded
                each on its own, where two of them met there was a waist
                instead of a line, and the eye read it as a boundary
                that did not fall on the rung. */}
            <View style={[styles.stripClip, { height: h }]}>
              {/* Below the phone's lowest step: only Duetto lowers the
                  voice there, and the band says so, darker. */}
              {band > 0 ? <View style={[styles.stripBand, { bottom: 0, height: band }]} /> : null}
              <View style={[styles.stripHeard, { bottom: 0, height: Math.min(level, phone) }]} />
              {level > phone ? (
                <View style={[styles.stripBoost, { bottom: phone, height: level - phone }]} />
              ) : level < phone ? (
                <View style={[styles.stripGiven, { bottom: level, height: phone - level }]} />
              ) : null}
              {/* What is heard inside the bottom band: attenuated by
                  Duetto, and drawn dimmer. */}
              {band > 0 ? (
                <View style={[styles.stripBand, { bottom: 0, height: Math.min(level, band) }]} />
              ) : null}
              {/* Above what the road can carry there is no answer to a
                  press: the strip says so by going dim. */}
              {up(p.ceiling) < h ? (
                <View style={[styles.stripOut, {
                  bottom: up(p.ceiling), height: h - up(p.ceiling),
                }]} />
              ) : null}
            </View>
            {/* Rungs in the bottom band too: every four decibels, and one
                at the phone's lowest step, where the band begins. */}
            {band > 0 ? [0, 4, 8, 12, 16].map((d) => (
              <View
                key={`band-${d}`}
                style={[styles.rung, d === 0 ? styles.rungBandTop : null, { bottom: up(base - d) }]}
              />
            )) : null}
            {LOUD_RUNGS.map((l) => {
              const db = 10 * Math.log2(l / 100);
              const top = l === 100;
              return (
                <React.Fragment key={l}>
                  <View style={[styles.rung, top ? styles.rungMajor : null, { bottom: up(db) }]} />
                  <Text style={[styles.rungText, top ? styles.rungTextMajor : null, {
                    bottom: up(db) - 7,
                  }]}>
                    {String(l)}
                  </Text>
                </React.Fragment>
              );
            })}
            <View style={[styles.phoneMark, { bottom: phone - 6 }]}>
              <EarpieceIcon size={11} color="#8a94a3" />
            </View>
            {/* Where one is listening, in a colour nothing else on the
                strip wears: it is the one thing here that moves, and it
                has to look like it can be taken hold of. Bigger for a
                moment after a touch that missed it: see pick. */}
            {!p.muted ? (
              <View style={[
                styles.handle, beckon ? styles.handleBeckon : null,
                { bottom: level - (beckon ? 5 : 3) },
              ]} />
            ) : null}
          </>
        ) : null}
        </View>
      </View>
    </View>
  );
}

/** How long the scale stays over another screen after the last press. */
const BUBBLE_MS = 1800;

type LevelOnScale = Omit<
  Parameters<typeof VolumeScale>[0],
  'route' | 'onPick' | 'onLand' | 'onSpared' | 'onFigureLong'
>;

/**
 * The scale, for a moment, over a screen that is not the channel's.
 *
 * In the channel the volume keys are Duetto's (Volume.kt), and the
 * settings opened from it leave the channel on: on 30 October the keys
 * went on moving the level there, and nothing said so. The scale lives
 * on the channel's screen, and the system's own bar does not come for
 * a key Duetto has taken. Now the same scale comes up at every press,
 * on the right edge as in the channel, and goes a moment after the
 * last one - not while a finger is on it: it can be dragged there too.
 *
 * `at` is the moment of the last press. One made before the scale was
 * there - in the channel, a moment before the settings opened - does
 * not bring it up.
 */
export function LevelBubble(p: {
  at: number;
  level: LevelOnScale;
  route: AudioRoute;
  onPick?: (db: number, done: boolean) => void;
}) {
  const opacity = useRef(new Animated.Value(0)).current;
  const [shown, setShown] = useState(false);
  const since = useRef(p.at);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const goLater = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (held.current) return;
      Animated.timing(opacity, { toValue: 0, duration: 300, useNativeDriver: true })
        .start(({ finished }) => { if (finished) setShown(false); });
    }, BUBBLE_MS);
  }, [opacity]);
  useEffect(() => {
    if (!p.at || p.at === since.current) return;
    since.current = p.at;
    setShown(true);
    opacity.stopAnimation();
    Animated.timing(opacity, { toValue: 1, duration: 120, useNativeDriver: true }).start();
    goLater();
  }, [p.at, opacity, goLater]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  if (!shown) return null;
  return (
    <Animated.View pointerEvents="box-none" style={[styles.bubble, { opacity }]}>
      <VolumeScale
        {...p.level}
        route={p.route}
        onPick={(db, done) => {
          // Held, it stays; let go, it goes a moment later, as after a key.
          held.current = !done;
          if (done) {
            goLater();
          } else {
            if (timer.current) { clearTimeout(timer.current); timer.current = null; }
            opacity.stopAnimation();
            opacity.setValue(1);
          }
          p.onPick?.(db, done);
        }}
      />
    </Animated.View>
  );
}

type Props = {
  /**
   * We are inside the system's little window, says the activity.
   *
   * Not worked out from the width: on a good many phones React Native
   * goes on reporting the full screen while the window has shrunk, and
   * the buttons and the technical lines were drawn onto it.
   */
  pip?: boolean;
  /**
   * The name given to this connection, if it has one.
   *
   * It takes the place of the app's name on the pill at the top: with
   * several connections set up, knowing which one you are in is worth
   * more than reading "Duetto" again.
   */
  connectionName: string;
  peerName: string;
  /** the other person's picture, when they have no name */
  peerAvatar: Avatar;
  /**
   * They are connected to the server, even if not in the channel.
   *
   * It is the difference between waiting for somebody who may turn up
   * at any moment and waiting for somebody whose phone is not even on:
   * in the first case the call reaches them, in the second it does not.
   */
  peerPresent: boolean;
  /**
   * They are not there because they disconnected, not because the line
   * dropped.
   *
   * The server tells whoever says goodbye from whoever disappears, and
   * for whoever is left the difference is everything: you come out of a
   * tunnel, you do not come out of a decision.
   */
  peerDetached: boolean;
  /**
   * They are waiting because their phone closed the app on them.
   *
   * It is not their choice, and it is the opposite of what "waiting"
   * suggests: some phones tear the app down by themselves, at night
   * too, and whoever reads it deserves to know.
   */
  peerTornDown?: boolean;
  /** a swipe out of the recents, or the phone */
  peerTornDownBy?: 'phone' | 'recents';
  /** the real resolution and bandwidth, outgoing and incoming */
  videoStats: VideoStats;
  /** the two halves the other phone times; null if it does not say */
  peerSendDelay?: number | null;
  peerRecvDelay?: number | null;
  /** show only the total, not the two directions */
  delayTotalOnly?: boolean;
  /** the chosen profile: without it those numbers depend on nothing */
  qualityLabel: string;
  /** the two technical lines under the buttons, off by default */
  showStats: boolean;
  /** how far the controls step aside; 'none' = they never do */
  controls: 'none' | 'dim' | 'faint' | 'hidden';
  /**
   * A long press on the picture asks to change the fading: the choice
   * lands here, and whoever sits above saves it like any setting.
   */
  onSelectControls?: (v: 'none' | 'dim' | 'faint' | 'hidden') => void;
  /**
   * A piece of news to read: their app died and came back, or they are
   * back after a long absence.
   *
   * Outside the app the same thing is said by a silent notification,
   * which however lives in the shade - that is, in a place whoever is
   * looking at this screen does not look. Here it stands in front, and
   * goes away when touched.
   */
  news?: string | null;
  /** the news stays until touched: see NEWS_MS */
  newsStays?: boolean;
  onNewsRead?: () => void;
  /**
   * How loud the other person is being heard, while pressing.
   *
   * `null` nearly always: it is shown only on phones where the call
   * volume does not move and the app takes care of it, and only for the
   * couple of seconds that follow the press. Without it, pressing would
   * produce nothing visible and the keys would look broken all the
   * same.
   */
  /** Duetto's own gain for the output in use, the second half of the level */
  ownGain?: number;
  /**
   * The level right now, for the audio menu.
   *
   * There is a control by hand there because the keys are not enough
   * everywhere: on some phones the call volume index moves and nothing
   * changes to the ear, and from outside that case cannot be told from
   * one that works.
   *
   * It is the product of the two halves: the phone's call volume and
   * Duetto's gain. See `systemVolume`.
   */
  peerGain?: number;
  /**
   * The phone's call volume and its maximum.
   *
   * It is shown among the technical lines, because it is the other half
   * of the level: knowing that the phone sits at 3 out of 12 explains
   * on its own an "I cannot hear you" that no percentage, alone, would
   * explain.
   */
  systemVolume?: { volume: number; max: number };
  onChangeLevel?: (direction: number) => void;
  /**
   * The moment something outside asked for the controls: the volume
   * keys, which are pressed without looking. Faded or hidden, they
   * come back at full strength, so one sees what one is doing.
   */
  wakeAt?: number;
  /**
   * The level in decibels, for the scale: ours, the phone's knob, the
   * reachable top, the two ends, and whether the output is hushed.
   */
  levelDb?: {
    level: number; phone: number; ceiling: number; min: number; max: number;
    /** the level as a share of the phone's own top: 100 is that top */
    pct: number;
    muted: boolean;
    /** the phone's lowest step, in dB; missing where its knob is not used */
    knobFloor?: number;
  };
  onToggleOutputMute?: () => void;
  /**
   * A level asked for by hand, on the scale: a touch anywhere on the
   * strip, or a finger dragged along it. `done` says the finger has
   * been lifted, which is when it is worth writing down.
   */
  onSetLevel?: (db: number, done: boolean) => void;
  /**
   * The two sides have different versions of Duetto.
   *
   * `null` when they are the same, which is the normal case and does
   * not deserve a line. When they are not, it explains half the
   * oddities on its own - something that is here and not there - and it
   * belongs where one goes to look when something does not add up:
   * among the technical lines.
   */
  versionWarning?: string | null;
  /** which camera is filming: the "Flip" icon says so */
  frontCamera: boolean;
  /** profile in use and how to change it: opens by holding "Video" */
  quality: VideoQuality;
  onSelectQuality: (q: VideoQuality) => void;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  status: PresenceStatus;
  /**
   * A word about the server lost under a conversation still going on:
   * said as news, not as an alarm (see throughLink in the app).
   */
  serverNote?: string;
  /** the server said it was going for a restart: it comes back by itself */
  serverRestarting?: boolean;
  /** false when the screen is up but the phone is not in the channel: it shows the way in */
  entered?: boolean;
  onEnter?: () => void;
  /** what opening the app does; the door offers to change it */
  openInto?: 'channel' | 'door';
  onEnterAlways?: () => void;
  /** a menu open over the channel, or none: the level's scale goes over it (see App) */
  onMenuOpen?: (open: boolean) => void;
  connectionState: string;
  audioOn: boolean;
  videoOn: boolean;
  /** `output`: where the sound comes out over there, if they say so */
  peerState: {
    audio: boolean; video: boolean; aspect?: number; output?: string;
    /** which camera films there: 'front' or 'back' */
    camera?: string;
    /** how loud they are hearing US: 1 = as we send it */
    volume?: number;
    /** in another call on their phone */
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
    /** they let us talk through their listening turned off */
    talkThrough?: boolean;
    /** they hear our voice levelled: the mark beside their output */
    levelled?: boolean;
  };
  /**
   * Held down, our voice through their silence: see talkThrough in
   * webrtc.ts. The button shows only while they do not hear us and let
   * us.
   */
  onTalkThrough?: (on: boolean) => void;
  /** that button shown here, unless taken away (DuoConfig.talkButton) */
  talkButton?: boolean;
  /** its little cross: asks, and takes it away */
  onHideTalkButton?: () => void;
  /** their voice heard here through our silence, right now */
  heardThrough?: boolean;
  /** and they hear our answer meanwhile, if our microphone is on: see answerHeard in webrtc.ts */
  answerHeard?: boolean;
  /** the voice levelled, and how hard, as the connection's settings say: see Leveller.kt */
  levelChoice?: LevelChoice;
  /** what the leveller is really doing: "on:engine", "off", "waiting", "failed:why" */
  levellerState?: string;
  onLevelChoice?: (c: LevelChoice) => void;
  /** in another call on THIS phone: Duetto is silent until it ends */
  onCall?: boolean;
  /** the other side broke this pair: it cannot work any more */
  pairBroken?: boolean;
  /** the battery, with the diagnostics on: percent and charger */
  battery?: { percent: number; charging: boolean } | null;
  /** the network carrying us: 'wifi', 'mobile', ... */
  network?: string | null;
  /** the other person's video track really arriving */
  remoteHasVideo: boolean;
  /** changes at every restart of the remote video, to rebuild the view */
  remoteVideoKey: number;
  /** our own camera's track: a new one rebuilds the view */
  localVideoKey?: string;
  /** the shape of the two videos, for the shape of the little square */
  localAspect?: number;
  remoteAspect?: number;
  knockPending: boolean;
  audioRoute: AudioRoute;
  /** the Bluetooth headset's battery, while the sound goes through it */
  btBattery?: number | null;
  /** the audio outputs really connected right now */
  audioRoutes: AudioRoute[];
  onToggleAudio: () => void;
  /** the microphone held down: microphone and listening off, and back as they were (see voiceBoth in App) */
  onVoiceBoth?: () => void;
  onToggleVideo: () => void;
  /** a camera operation under way: the video button waits, faded */
  cameraBusy?: boolean;
  onSwitchCamera: () => void;
  onSelectRoute: (r: AudioRoute) => void;
  onKnock: () => void;
  /**
   * Leaves the channel.
   *
   * `available` says whether to stay reachable: leaving, one keeps
   * receiving the other person's call, unless one chooses to disconnect
   * altogether.
   */
  onLeave: (available: boolean) => void;
  /**
   * The exit is under way: the journal is being put in a safe place.
   *
   * It lasts a few tenths of a second. Without saying so, the button
   * looks as though it had done nothing, and whoever sees no reaction
   * presses again.
   */
  leaving?: boolean;
  /**
   * Sends the other person a loud sound to call them back.
   *
   * It only makes sense while you are both in the channel: if they are
   * not, the sound has nowhere to play, and that is what the call is
   * for.
   */
  onAlarm: (sound: string) => void;
  /** how far the big video was zoomed, once the gesture is over */
  onZoom?: (zoom: number) => void;
  onOpenSettings: () => void;
  /**
   * The way back to the connection left by the last move: its channel's
   * name, null when it has none, undefined when there is no way back.
   */
  backName?: string | null;
  onBack?: () => void;
};

/**
 * The channel screen. There is nothing to "call": you are inside, and
 * you see whether the other person is inside too. If they are not, you
 * can call them.
 */
export default function ChannelScreen(props: Props) {
  const {
    entered, onEnter, openInto, onEnterAlways, onMenuOpen, ownGain, network,
    connectionName, peerName, peerAvatar, peerPresent, peerDetached, peerTornDown, peerTornDownBy, videoStats, peerSendDelay, peerRecvDelay, delayTotalOnly, qualityLabel, showStats, controls, onSelectControls, news, newsStays, onNewsRead, peerGain, systemVolume, onChangeLevel,
    versionWarning, frontCamera, quality, onSelectQuality, localStream, remoteStream, status, connectionState,
    audioOn, videoOn, peerState, remoteHasVideo, remoteVideoKey, localVideoKey, localAspect, remoteAspect,
    knockPending, audioRoute, audioRoutes, btBattery,
    onToggleAudio, onToggleVideo, onSwitchCamera, onSelectRoute, onKnock, onLeave, leaving,
    onAlarm, onZoom, onOpenSettings, onCall, pairBroken, battery, backName, onBack, serverNote,
    serverRestarting,
  } = props;
  const { levelDb, onToggleOutputMute, onSetLevel, wakeAt } = props;
  const outputMuted = !!levelDb?.muted;

  // In Picture-in-Picture the window is tiny: no controls. The width
  // is kept as a second witness for the phones where the activity's
  // word arrives late.
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const compact = props.pip || winWidth < COMPACT_WIDTH;

  /**
   * The rectangle the video really takes up.
   *
   * The video sits "inside" the screen without being cut, so it leaves
   * two black bands. Resting the controls against the edges of the
   * SCREEN put them half on the picture and half on the black: resting
   * them against the edges of the VIDEO keeps them all inside, which is
   * what an overlay is meant to be.
   *
   * With no video at all the rectangle is the whole screen, and rightly
   * so: there is no edge there to line up with.
   */
  const [bigAspect, setBigAspect] = useState<number | null>(null);

  /**
   * The declared shape, corrected by the frames that really arrive.
   *
   * The shape each side declares is the CAMERA's: when the encoder
   * squeezes the picture under a thin road, the coded frame comes out
   * a slightly different rectangle (multiples of sixteen: 1920×1072 is
   * not the shape of 480×256), and the controls stood lined up with
   * the edge of a picture that was no longer there. The statistics
   * carry the real measures; only the RATIO is taken from them - the
   * encoder reports frames unrotated, so which side is up is still the
   * declaration's to say.
   */
  const refine = (declared?: number, real?: { w: number; h: number }) => {
    if (!declared || !real || !real.w || !real.h) return declared;
    const ratio = Math.max(real.w, real.h) / Math.min(real.w, real.h);
    return declared < 1 ? 1 / ratio : ratio;
  };
  const localAspectShown = refine(localAspect, videoOn ? videoStats.out : undefined);
  const remoteAspectShown = refine(remoteAspect, remoteHasVideo ? videoStats.in : undefined);
  /**
   * The last known inset, kept even with no video.
   *
   * Switching the last camera off makes the video's rectangle disappear
   * and the inset would go to zero: the controls slid to the bottom of
   * the screen and the little square changed area, for a change that
   * from the watcher's point of view never happened. They stay where
   * they are, waiting for the picture to come back.
   */
  const lastInset = useRef({ v: 0, h: 0 });
  const inset = React.useMemo(() => {
    if (winWidth <= 0 || winHeight <= 0) return lastInset.current;
    if (!bigAspect) return lastInset.current;
    const screen = winWidth / winHeight;
    const v = bigAspect > screen
      ? { v: Math.round((winHeight - winWidth / bigAspect) / 2), h: 0 }
      : { v: 0, h: Math.round((winWidth - winHeight * bigAspect) / 2) };
    lastInset.current = v;
    return v;
  }, [bigAspect, winWidth, winHeight]);

  /**
   * How tall the panel of controls is: the volume scale rests on it, at
   * the bottom of the room left, a gap above. It hung from a fixed share
   * of the screen and its top reached the little square of one's own
   * picture.
   */
  const [panelHeight, setPanelHeight] = useState(0);
  const [routeMenu, setRouteMenu] = useState(false);
  /** Android's volumes, all of them: see VolumesSheet */
  const [volumesOpen, setVolumesOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [qualityMenu, setQualityMenu] = useState(false);
  /** the two ways out, by holding "Leave" */
  const [leaveMenu, setLeaveMenu] = useState(false);
  /** "unavailable" touched once: the sheet asks again */
  const [confirmDetach, setConfirmDetach] = useState(false);
  useEffect(() => { if (!leaveMenu) setConfirmDetach(false); }, [leaveMenu]);
  /**
   * Where the row of controls sits, measured when the question opens:
   * "Stay in the channel" is laid over that very band, so that a
   * second touch in the same place as the first - a finger that
   * doubles, a screen that touches itself - lands on staying, and the
   * two ways out sit above, where nothing was touched.
   */
  const controlsRef = useRef<View>(null);
  const [leaveBand, setLeaveBand] = useState<{ bottomGap: number; height: number } | null>(null);
  const windowHeight = useWindowDimensions().height;
  const openLeaveMenu = useCallback(() => {
    const node = controlsRef.current;
    if (!node) { setLeaveBand(null); setLeaveMenu(true); return; }
    node.measureInWindow((_x, y, _w, h) => {
      setLeaveBand(h > 0 ? { bottomGap: windowHeight - (y + h), height: h } : null);
      setLeaveMenu(true);
    });
  }, [windowHeight]);
  /** the fading menu, opened by holding a finger on the picture */
  const [fadeMenu, setFadeMenu] = useState(false);
  /** the sounds for calling the other person back, by holding "Call" */
  const [alarmMenu, setAlarmMenu] = useState(false);
  // Any of them open: the volume keys' scale, under the menu with the
  // controls, comes up over it instead.
  const menuOpen = routeMenu || volumesOpen || qualityMenu || leaveMenu || fadeMenu || alarmMenu;
  const onMenuOpenRef = useRef(onMenuOpen);
  onMenuOpenRef.current = onMenuOpen;
  useEffect(() => { onMenuOpenRef.current?.(menuOpen); }, [menuOpen]);
  /** who fills the screen when there is only one video: 'you', 'peer', or nothing */
  const [onlyBig, setOnlyBig] = useState<'you' | 'peer' | null>(null);

  const together = status === 'together';
  const linked = connectionState === 'connected';
  /**
   * The link carries, whatever its state is called.
   *
   * An ICE restart - the search for a road the new network may have
   * opened - takes the state away from "connected" while the old road
   * goes on carrying every word: the screen said "establishing the
   * connection" over a conversation nobody had interrupted. Coming
   * home, where the phone changes network two or three times on the
   * doorstep, it said it three times. What is said now follows the
   * packets, which are the thing one actually lives through.
   */
  const carrying = videoStats.carrying === true;
  const speaking = linked || carrying;

  /**
   * An interruption under way: they are there but the direct connection
   * is not. It is not a "nobody is here": it is a wait, and it should
   * be said instead of leaving a black screen with no explanation.
   */
  const serverLost = status === 'offline';

  /**
   * A REAL interruption, not a renegotiation.
   *
   * Renegotiating - a change of resolution, the search for a direct
   * road, a change of cell - takes the connection into "connecting" for
   * a few seconds without anything having broken: the frames come back
   * by themselves. Counting that state as an interruption showed
   * "connection interrupted" precisely while the connection was
   * working.
   *
   * Only "failed" and "disconnected" are interruptions, which is what
   * ICE says when the packets really are not arriving.
   */
  const broken = connectionState === 'failed' || connectionState === 'disconnected';
  const notConnected = serverLost || (together && broken && !carrying);

  /**
   * An interruption is declared only if it lasts.
   *
   * The delay holds both for the notice and for the LAYOUT of the
   * squares, and the second matters more: the notice used to wait while
   * the layout rearranged itself at once, so the little square jumped
   * to full screen and came back at every renegotiation - the search
   * for a direct road, a change of resolution - without anything having
   * really happened.
   *
   * Three seconds: below that, interruptions close up by themselves,
   * and the only thing worse than a video that stops for a moment is an
   * interface that rearranges itself twice to say so.
   */
  const [showNotice, setShowNotice] = useState(false);
  useEffect(() => {
    if (!notConnected) { setShowNotice(false); return; }
    const t = setTimeout(() => setShowNotice(true), 3000);
    return () => clearTimeout(t);
  }, [notConnected]);

  /**
   * The big place stays theirs as long as they declare they are
   * sending.
   *
   * This does NOT wait the notice's three seconds: the wait is for the
   * message, which is an alarm, not for the layout. Delaying it here
   * too left a window in which one's own video rose to full screen only
   * to come back down when the other's arrived - the very dance one
   * wanted to avoid, moved three seconds later.
   *
   * If their camera is off, on the other hand, one's own at full screen
   * is the right thing: there we are waiting for nothing.
   *
   * Outside the channel there is no interruption to wait out: their
   * video is not arriving because we left, not because the road broke.
   * Counting it as one kept the screen deliberately black and empty -
   * and the black swallowed the door, so that whoever came back found
   * neither "you are in" nor "you are not": buttons over nothing.
   */
  const interrupted = entered !== false && peerState.video && !remoteHasVideo;

  /**
   * The call has somewhere to land.
   *
   * It is enough that their phone be connected to the server: in the
   * channel or waiting makes no difference, the call goes through in
   * both cases. If they are not connected - disconnected on purpose, or
   * without a network - there is nobody to knock for.
   */
  const reachable = peerPresent || status === 'together';

  /**
   * A picture fills the screen, so the card is not drawn: what it says
   * of a call - theirs, or ours on this phone - goes over the picture,
   * in the card's order. A call stops only the sound, the video goes
   * on, and with it on the screen nothing said why they did not answer
   * (20 November). Not in the little window: the sentence does not fit.
   */
  const overPicture = !compact && onlyBig !== null && together;
  // Without this, losing the server left a mute black screen: their
  // video is still there but no frame arrives any more, and nothing
  // explained it.
  // The server lost under a conversation still going on is not an
  // interruption: said over their picture when there is one, and
  // otherwise in the card, which the notice would cover.
  const notice = !showNotice
    ? [
        overPicture && speaking && peerState.busy === true
          ? t('channel.peerOnCall', { who: peerName || t('channel.theOther') })
          : undefined,
        remoteHasVideo ? serverNote : undefined,
        overPicture && onCall ? t('channel.onPhoneCall') : undefined,
      ].filter(Boolean).join('\n') || undefined
    : serverLost
      ? t(serverRestarting ? 'channel.serverRestartingNotice' : 'channel.connectionLost')
      : (connectionState === 'failed'
          ? t('channel.linkLost')
          : t('channel.linkInterrupted'));
  // remoteHasVideo arrives as a prop: it is an explicit event of the
  // session, because the tracks come into the same MediaStream and
  // React would not notice by looking at the reference.
  const localHasVideo =
    !!localStream && videoOn && localStream.getVideoTracks().length > 0;
  /** the technical lines' inputs: for drawing them and for their height alike */
  const statsArgs = {
    stats: videoStats, showUp: localHasVideo, showDown: remoteHasVideo,
    peerSend: peerSendDelay, peerRecv: peerRecvDelay, totalOnly: delayTotalOnly,
    battery, peerBattery: peerState.battery,
  };

  /**
   * The news is read and goes: ten seconds, then it fades.
   *
   * It used to stay until touched, and since news ages fast - "reachable
   * again" while meanwhile they have gone out again - the box ended up
   * saying things that were no longer true in the very place the eye
   * goes first. It can still be touched to clear it at once.
   *
   * Except news that does not age - why Android closed Duetto - which
   * stays until touched.
   */
  const newsOpacity = useRef(new Animated.Value(1)).current;
  /**
   * The callback by reference: handed down as a new function at every
   * render of the app, it started the ten seconds again each time, and
   * the news stayed for as long as anything moved on the screen.
   */
  const onNewsReadRef = useRef(onNewsRead);
  onNewsReadRef.current = onNewsRead;
  const newsRef = useRef(news);
  newsRef.current = news;
  useEffect(() => {
    if (!news) return;
    newsOpacity.setValue(1);
    if (newsStays) return;
    const anim = Animated.timing(newsOpacity, {
      toValue: 0,
      delay: NEWS_MS,
      duration: 700,
      useNativeDriver: true,
    });
    anim.start(({ finished }) => { if (finished) onNewsReadRef.current?.(); });
    return () => anim.stop();
  }, [news, newsStays, newsOpacity]);
  // Leaving the screen with news on it: it has been seen, and does not
  // come back on returning - it used to, for another ten seconds.
  useEffect(() => () => { if (newsRef.current) onNewsReadRef.current?.(); }, []);

  // The buttons ALWAYS stay on the screen: they never disappear, they
  // only fade, and they come back full at the first touch.
  const opacity = useRef(new Animated.Value(1)).current;
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * When the fade under way will reach the bottom.
   *
   * It is needed to read a touch on the picture: while the controls are
   * still fading they can be seen, and whoever touches wants them gone;
   * once at the bottom they cannot be seen, and whoever touches wants
   * them back.
   *
   * A plain "are they full yes/no" was not enough: it became "no" as
   * soon as the fade started, that is after a tenth of a second, and
   * from there on a touch called them back instead of clearing them -
   * which is the fault one could see, controls that would not go away.
   */
  const fadeEnd = useRef(0);

  /**
   * Controls gone altogether: from there on they cannot be pressed.
   *
   * With "hidden" they stayed pressable even while invisible, and a
   * finger resting where a button used to be switched the video off or
   * left the channel with nothing to announce it. A control that cannot
   * be seen is not a control: the first touch calls them back, and from
   * there one decides by looking.
   *
   * It holds only for absolute zero: faded to 15% they can still be
   * seen, and whoever knows where they are has the right to press them
   * without two touches.
   */
  const [gone, setGone] = useState(false);
  const goneRef = useRef(false);
  useEffect(() => { goneRef.current = gone; }, [gone]);

  /** The fade: it starts at once and lasts ten seconds. */
  const fade = useCallback((duration = FADE_MS) => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    fadeEnd.current = Date.now() + duration;
    const target = CONTROLS_OPACITY[controls] ?? CONTROLS_OPACITY.dim;
    Animated.timing(opacity, {
      toValue: target,
      duration,
      useNativeDriver: true,
    }).start(({ finished }) => {
      // Only once the fade is over: on the way down they can still be seen.
      if (finished && target === 0) {
        // The card slides to the middle as the scale goes: see SCALE_ROOM.
        LayoutAnimation.configureNext(SLIDE);
        setGone(true);
      }
    });
  }, [opacity, controls]);

  /**
   * There is something to look at under the controls: a video in the
   * big place, theirs or our own taken full screen.
   *
   * With no video the controls cover nothing, and fading them would
   * leave a dark screen with faded buttons on it: they step aside to
   * let a picture be seen, and if there is no picture there is no
   * reason.
   */
  // And only in the big place: our own picture alone in the little
  // square, with the card in the big place, covers nothing the controls
  // stand on - the little square never comes down over them - and fading
  // them there only hid them.
  const toWatch = onlyBig !== null;

  /**
   * Whether a touch is to be dropped because the screen is covered -
   * with a way out.
   *
   * Some phones have no proximity sensor but an ultrasonic one, which
   * takes a hand over the top of the phone for a pocket, and the
   * buttons went dead with nobody saying why. So the refusal is said
   * on the screen, and three touches within four seconds - which a
   * pocket does not do, and a person does - set the guard aside for a
   * minute.
   */
  const [coveredNotice, setCoveredNotice] = useState(false);
  const coveredTaps = useRef<number[]>([]);
  const coveredOverrideUntil = useRef(0);
  const blocked = useCallback(() => {
    if (!coveredRef.current) return false;
    const now = Date.now();
    if (now < coveredOverrideUntil.current) return false;
    coveredTaps.current = coveredTaps.current.filter((at) => now - at < 4000).concat(now);
    if (coveredTaps.current.length >= 3) {
      coveredTaps.current = [];
      coveredOverrideUntil.current = now + 60_000;
      setCoveredNotice(false);
      Journal.mark('covered:overridden').catch(() => { /* noop */ });
      return false;
    }
    Journal.mark('command:ignored-screen-covered').catch(() => { /* noop */ });
    setCoveredNotice(true);
    setTimeout(() => setCoveredNotice(false), 2000);
    return true;
  }, []);
  const toIgnore = blocked;

  const wake = useCallback(() => {
    // Only when it changes: a layout animation armed for nothing would
    // catch the next change of anything else.
    if (goneRef.current) LayoutAnimation.configureNext(SLIDE);
    setGone(false);
    fadeEnd.current = 0;
    if (idleTimer.current) clearTimeout(idleTimer.current);
    Animated.timing(opacity, {
      toValue: 1, duration: 120, useNativeDriver: true,
    }).start(({ finished }) => {
      // The fade starts again as soon as they are full: no standing
      // wait, and so no instant at which they "snap" away.
      if (finished && toWatch) fade();
    });
  }, [opacity, fade, toWatch]);

  /**
   * The label follows the others as they fade, but no further.
   *
   * With "Hide the controls" the others go to zero; this one does not,
   * because the one piece of information the screen itself does not
   * give is precisely who one is looking at.
   */
  const labelOpacity = opacity.interpolate({
    inputRange: [0, 1],
    outputRange: [LABEL_DIM, 1],
  });

  /**
   * A touch on the picture: if the controls can be seen, it clears them
   * out of the way.
   *
   * Waiting the ten seconds of the automatic fade, when all one wants
   * is to look at the picture, is a small imprisonment.
   */
  const touch = useCallback(() => {
    // Covered, a touch on the picture is said too, and wakes nothing:
    // the buttons refused in silence were this touch, most of the time.
    if (blocked()) return;
    const still = Date.now() - lastTouch.current;
    lastTouch.current = Date.now();
    // A touch on the picture counts as a waking too, and if it came
    // after a long silence it is worth knowing: it is the good twin of
    // the touch nobody meant.
    if (still > SLEEP_MS) {
      Journal.mark(`controls-woken:still ${Math.round(still / 1000)}s`)
        .catch(() => { /* noop */ });
    }
    // Asking for them to go is not the same as letting them fade: here
    // one wants to see the picture now.
    if (Date.now() < fadeEnd.current) fade(400); else wake();
  }, [fade, wake, blocked]);

  // Asked from outside - a volume key - the controls come back whole.
  useEffect(() => {
    if (wakeAt) wake();
  }, [wakeAt, wake]);

  // `wake` changes when `toWatch` changes: switching the last camera
  // off brings the controls back to full and there they stay.
  useEffect(() => {
    wake();
    return () => { if (idleTimer.current) clearTimeout(idleTimer.current); };
  }, [wake]);

  /** When the screen was last touched. */
  const lastTouch = useRef(Date.now());

  /**
   * Every press brings the buttons back to the front and then does its
   * work - except the first after a long silence, which only wakes
   * them.
   *
   * It guards against the touch nobody meant: one night, on the other
   * phone, an exit from the channel appeared at 4:46 that nobody had
   * pressed, and the Leave button does its work at the first touch
   * without asking anything. With the controls faded and untouched for
   * a minute, that touch now does not press: it lights.
   */
  /**
   * The last button touched, with what undoes it.
   *
   * A flip cover closing on a Motorola Edge touched the glass on its
   * way down - the microphone went off - and the proximity sensor saw
   * the cover only a moment later, when the touch had counted. A touch
   * followed within UNDO_COVER_MS by the screen being covered is the
   * cover's, and is undone.
   */
  const lastTap = useRef<{ undo: () => void; at: number } | null>(null);
  const [backBefore, backAfter] = around('channel.backTo', 'name');
  const press = useCallback(
    (action: () => void, undo: (() => void) | null = action) => () => {
      // The screen is covered: whatever touched the glass, it is
      // nobody's choice - unless somebody insists, see `blocked`.
      if (blocked()) return;
      const still = Date.now() - lastTouch.current;
      lastTouch.current = Date.now();
      const faded = toWatch && (CONTROLS_OPACITY[controls] ?? 0.4) < 1;
      if (faded && still > SLEEP_MS) {
        wake();
        Journal.mark(`controls-woken:still ${Math.round(still / 1000)}s`)
          .catch(() => { /* noop */ });
        return;
      }
      wake();
      action();
      lastTap.current = undo ? { undo, at: Date.now() } : null;
    },
    [wake, toWatch, controls],
  );

  /** When Duetto last came to the front: whoever brought it there is here. */
  const frontAt = useRef(Date.now());
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') frontAt.current = Date.now();
    });
    return () => sub.remove();
  }, []);

  /**
   * A finger lands on the volume scale: is it to move it?
   *
   * With a picture on, the phone stands somewhere for minutes and is
   * then taken by its edge, where the scale is. In the month to 23
   * December the hand that took the POCO came down on the cursor ten
   * times and pulled it down: the last time from 76 per cent to 11,
   * with the light on the phone's back changing under that very touch.
   * The other's voice was then found low, and nobody had lowered it.
   *
   * So the first touch after SLEEP_MS moves nothing: the cursor stands
   * out, the controls come back, and the next touch moves it. The
   * buttons have the same rule (`press`), but only with the controls
   * faded: with nothing but our own picture, in the little square, they
   * never fade, and seven of the ten were like that.
   *
   * A volume key and coming to the front count as touches here: whoever
   * has just done either has the phone in hand already.
   */
  const scaleLands = useCallback(() => {
    const now = Date.now();
    const still = now - Math.max(lastTouch.current, frontAt.current, wakeAt ?? 0);
    lastTouch.current = now;
    if (still <= SLEEP_MS || !(localHasVideo || remoteHasVideo)) return true;
    wake();
    Journal.mark(`scale-woken:still ${Math.round(still / 1000)}s`)
      .catch(() => { /* noop */ });
    return false;
  }, [wake, wakeAt, localHasVideo, remoteHasVideo]);
  /** What the touch it refused would have done: the diary's word on a hand or a wish. */
  const scaleSpared = useCallback((cursor: boolean, ms: number, down: number) => {
    Journal.mark(`scale-spared:${cursor ? 'cursor' : 'beside'} ${ms}ms down ${down}`)
      .catch(() => { /* noop */ });
  }, []);

  /**
   * A bell that rings the instant "Call" is pressed.
   *
   * `knockPending` comes from the server, and with a slow network it
   * can be late: the finger would be left without an answer at the very
   * moment one waits for it. This is only the reply to the touch; the
   * real confirmation is still the server's, which then keeps the bell
   * ringing for its two seconds.
   */
  const [justKnocked, setJustKnocked] = useState(false);
  const knockTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (knockTimer.current) clearTimeout(knockTimer.current);
  }, []);
  /**
   * How the other person is listening, to put beside "Not you".
   *
   * The icon says where their sound comes out - speaker, ear,
   * headphones, bluetooth - and is crossed out when their microphone is
   * off. They are the two things one asks aloud during a conversation
   * ("can you hear me?", "are you on speaker?") and that the phone
   * already knows.
   *
   * If they have a version that does not declare them, `output` does
   * not arrive and the speaker is shown, which is the normal case on
   * coming into the channel.
   */
  /**
   * They do not hear us: listening off, the volume at zero, or a call of
   * their own. Their output crossed out, as our own button is when we
   * hush ours; their microphone has a mark of its own beside it.
   */
  const peerDeaf = peerState.busy === true || (peerState.volume != null && peerState.volume <= 0);
  /** they hear us, but so faintly it is as if they did not: see PEER_QUIET_DB */
  const peerQuiet = !peerDeaf && peerState.volume != null && peerState.volume > 0
    && 20 * Math.log10(peerState.volume) < PEER_QUIET_DB - 0.05;
  /**
   * Their listening off by choice, and the level it would be at on: a
   * voice talked through it comes out at that level, and without the
   * number there was no telling whether it would be heard. Grey, since
   * nothing is heard now; yellow if faint, as `peerQuiet`.
   */
  const peerHeld = peerDeaf && peerState.busy !== true && peerState.held != null && peerState.held > 0
    ? peerState.held : null;
  const peerHeldQuiet = peerHeld != null && 20 * Math.log10(peerHeld) < PEER_QUIET_DB - 0.05;
  /** their listening off by choice - not a call of theirs - and they let us through it */
  const talkThroughOpen = !!props.onTalkThrough && speaking && peerDeaf && peerState.busy !== true
    && peerState.talkThrough === true && !props.onCall && props.talkButton !== false;
  const peerMark = React.useCallback((size: number, background: string) => {
    const where = (peerState.output as AudioRoute) ?? 'SPEAKER_PHONE';
    const Icon = OUTPUT_ICON[where] ?? OUTPUT_ICON.SPEAKER_PHONE;
    // The background is what lets the crossing-out bar stand apart from
    // the drawing: it changes with whatever the mark rests on. Beside
    // it, the levelled voice's mark when they hear us levelled, as ours
    // is beside our output.
    return (
      <>
        <Icon size={size} color="#e6ebf1" off={peerDeaf} background={background} />
        {peerState.levelled ? <LevelledIcon size={Math.round(size * 0.8)} color="#e6ebf1" /> : null}
      </>
    );
  }, [peerState.output, peerState.levelled, peerDeaf]);
  const peerMicMark = React.useCallback((size: number, background: string) => (
    <MicrophoneIcon size={size} color="#e6ebf1" off={!peerState.audio} background={background} />
  ), [peerState.audio]);
  /**
   * Which camera films, theirs and ours: the front one or the back one,
   * with the drawings of the "Turn" button. Said in the pills and on the
   * card without video too - with no picture it is the camera that will
   * open.
   */
  const peerCameraMark = React.useCallback((size: number) => {
    if (peerState.camera !== 'front' && peerState.camera !== 'back') return null;
    return peerState.camera === 'front'
      ? <FrontCameraIcon size={size} color="#e6ebf1" />
      : <BackCameraIcon size={size} color="#e6ebf1" />;
  }, [peerState.camera]);
  const ownCameraMark = React.useCallback((size: number) => (frontCamera
    ? <FrontCameraIcon size={size} color="#e6ebf1" />
    : <BackCameraIcon size={size} color="#e6ebf1" />), [frontCamera]);
  // Their microphone always, on or crossed out: with their video full
  // screen it was shown only when off, and "on" could not be read.
  const peerBadge = React.useMemo(() => (
    <>
      {peerMicMark(13, '#1b1d21')}
      {peerMark(13, '#1b1d21')}
      {peerCameraMark(13)}
      {peerHeld != null ? (
        <Text style={[styles.pillVolume, styles.volumeHeld, peerHeldQuiet && styles.volumeQuiet]}>{dbText(peerHeld)}</Text>
      ) : (showStats || peerQuiet) && peerState.volume != null ? (
        <Text style={[styles.pillVolume, styles.peerVolume, peerQuiet && styles.volumeQuiet]}>{dbText(peerState.volume)}</Text>
      ) : null}
    </>
  ), [peerMark, peerMicMark, peerCameraMark, showStats, peerState.volume, peerQuiet, peerHeld, peerHeldQuiet]);

  /**
   * The leveller really working on what we hear - not only chosen, not
   * waiting for a voice: its little mark beside our output (1 November).
   * It is about what this phone plays; theirs comes in their state, and
   * goes beside their output (peerMark).
   */
  const levelling = !!props.levellerState?.startsWith('on');

  /** Where the sound comes out HERE, as `peerMark` does for theirs. */
  const ownOutputMark = React.useCallback((size: number, background: string) => {
    const Icon = OUTPUT_ICON[audioRoute] ?? OUTPUT_ICON.SPEAKER_PHONE;
    // Crossed out when the listening is off - it followed the
    // microphone, and went crossed out at the wrong button.
    return (
      <>
        <Icon size={size} color="#e6ebf1" off={outputMuted} background={background} />
        {levelling ? <LevelledIcon size={Math.round(size * 0.8)} color="#e6ebf1" /> : null}
      </>
    );
  }, [audioRoute, outputMuted, levelling]);

  // The same as theirs: microphone, output, camera.
  const ownBadge = React.useMemo(() => {
    return (
      <>
        <MicrophoneIcon size={13} color="#e6ebf1" off={!audioOn} background="#1b1d21" />
        {ownOutputMark(13, '#1b1d21')}
        {ownCameraMark(13)}
        {showStats ? (
          <Text style={styles.pillVolume}>{dbText(peerGain)}</Text>
        ) : null}
      </>
    );
  }, [ownOutputMark, ownCameraMark, audioOn, showStats, peerGain]);

  /**
   * Something is covering the screen: a pocket, a closed cover.
   *
   * While it is covered the controls cannot be pressed. A phone in a
   * pocket receives touches that are nobody's choices - the journal
   * showed exits from the channel with contacts of forty milliseconds,
   * while the other person was leaving home with the phone in a pocket
   * and the speaker on, which is the state in which the system does not
   * switch the screen off.
   *
   * In a reference as well as in a state: the touch handlers read it,
   * and they are born once only.
   */
  const [covered, setCovered] = useState(false);
  const coveredRef = useRef(false);
  useEffect(() => {
    if (compact) return;
    let alive = true;
    Proximity.get().then((v) => {
      if (!alive) return;
      coveredRef.current = !!v;
      setCovered(!!v);
    }).catch(() => { /* noop */ });
    const stop = Proximity.subscribe((v) => {
      coveredRef.current = v;
      setCovered(v);
      const tap = lastTap.current;
      if (v && tap && Date.now() - tap.at < UNDO_COVER_MS) {
        lastTap.current = null;
        tap.undo();
        Journal.mark('command:undone:cover').catch(() => { /* noop */ });
      }
    });
    return () => { alive = false; stop(); };
  }, [compact]);

  /**
   * The signature of a touch on a panel row.
   *
   * The round buttons write it themselves; the panel rows did not, and
   * the exit - the very thing under investigation - went through there
   * leaving no trace. There is no contact duration here, because a
   * panel row has no separate initial touch: there is the point, which
   * is already something.
   */
  const signTouch = useCallback((what: string, e: GestureResponderEvent) => {
    const x = Math.round(e?.nativeEvent?.pageX ?? -1);
    const y = Math.round(e?.nativeEvent?.pageY ?? -1);
    // How long the finger stayed, when the row said when it came down:
    // the other half of the signature, as on the round buttons.
    const held = rowDown.current ? ` after ${Date.now() - rowDown.current}ms` : '';
    rowDown.current = 0;
    Journal.mark(
      `command:${what} ${x},${y}${held} covered=${coveredRef.current ? 'yes' : 'no'}`,
    ).catch(() => { /* noop */ });
  }, []);
  /** when the finger came down on a row of the ways out */
  const rowDown = useRef(0);
  const markDown = useCallback(() => { rowDown.current = Date.now(); }, []);

  /** True if the touch is to be dropped: the screen is covered. */

  /** The flash of the bell: it says something really left. */
  const knockFlash = useCallback(() => {
    setJustKnocked(true);
    if (knockTimer.current) clearTimeout(knockTimer.current);
    knockTimer.current = setTimeout(() => setJustKnocked(false), 700);
  }, []);

  const knock = useCallback(() => {
    knockFlash();
    onKnock();
  }, [knockFlash, onKnock]);

  /** The Listen button's drawing: the output, the battery of a headset, the leveller's tag. */
  const listenIcon = (() => {
    const output = btBattery != null ? (
      <View style={styles.iconWithFigure}>
        {React.createElement(OUTPUT_ICON[audioRoute] ?? OUTPUT_ICON.SPEAKER_PHONE, {
          size: 24, off: outputMuted, ...(outputMuted ? {} : ON_LIGHT),
        })}
        <Text style={[styles.iconFigure, !outputMuted && styles.iconFigureOnLight]}>
          {btBattery}%
        </Text>
      </View>
    ) : React.createElement(OUTPUT_ICON[audioRoute] ?? OUTPUT_ICON.SPEAKER_PHONE, {
      off: outputMuted, ...(outputMuted ? {} : ON_LIGHT),
    });
    if (!levelling) return output;
    // A tag at the icon's corner: beside it there is no room,
    // the battery's figure already went under it for that.
    return (
      <View>
        {output}
        <View style={[styles.levelTag, !outputMuted && styles.levelTagOnLight]}>
          <LevelledIcon size={11} {...(outputMuted ? { color: '#e6ebf1' } : ON_LIGHT)} />
        </View>
      </View>
    );
  })();

  return (
    // The touch is gathered inside VideoStage, on the big picture
    // alone: on the little square it already means swapping the two
    // videos, and on the controls it means pressing them.
    <View style={styles.root}>
      {/* "Screen covered": the refusal said, instead of buttons that
          seem dead. */}
      {coveredNotice ? (
        <View style={styles.coveredNotice} pointerEvents="none">
          <Text style={styles.coveredNoticeText}>{t('channel.screenCovered')}</Text>
        </View>
      ) : null}
      <VideoStage
        localStream={localStream}
        remoteStream={remoteStream}
        localHasVideo={localHasVideo}
        remoteHasVideo={remoteHasVideo}
        remoteVideoKey={remoteVideoKey}
        localVideoKey={localVideoKey}
        awaitingRemote={interrupted}
        notice={notice}
        // The empty little square - when you are the only one with a
        // camera and you have gone full screen - is the one thing left
        // to say where the other person is: let it say the true thing,
        // not a "waiting" good for all seasons.
        emptyLabel={peerWord(status, peerName, peerPresent, peerDetached)}
        localAspect={localAspectShown}
        remoteAspect={remoteAspectShown}
        compact={compact}
        mirror={frontCamera}
        onBigAspect={setBigAspect}
        insetV={compact ? 0 : inset.v}
        insetH={compact ? 0 : inset.h}
        insetBottom={
          !compact && showStats
            ? statsLineCount(statsArgs) * STATS_LINE_H
            : 0
        }
        onBackground={touch}
        onBackgroundLong={
          // Not in the little window: there is nothing to press there.
          compact || !onSelectControls ? undefined : () => setFadeMenu(true)
        }
        onOnlyBig={setOnlyBig}
        onZoom={onZoom}
        peerBadge={peerBadge}
        ownBadge={ownBadge}
        placeholder={compact ? (
          /* In the Picture-in-Picture window the big summary does not
             fit: it runs past the edges and half a word can be read.
             There the face and a single word are enough, which is all
             one can read in a rectangle the size of a thumb. */
          <PresenceMini
            status={status}
            peerName={peerName}
            peerAvatar={peerAvatar}
            peerPresent={peerPresent}
            peerDetached={peerDetached}
          />
        ) : (
          <PresenceCard
            // Room for the scale only while it can be seen: with the
            // controls gone the card sits in the middle of the screen.
            clearOfScale={!!levelDb && !gone}
            entered={entered}
            onEnter={onEnter}
            openInto={openInto}
            onEnterAlways={onEnterAlways}
            connectionName={connectionName}
            // Everything about them under their name, on one line:
            // microphone, output - crossed out when they do not hear us -
            // how loud they hear us, and with the diagnostics their
            // battery and network. Ours on a line of our own, lower down;
            // our microphone and output are the buttons already.
            peerMark={
              <View style={styles.cardMarkRow}>
                {peerMicMark(17, '#0b0e14')}
                {peerMark(17, '#0b0e14')}
                {peerCameraMark(17)}
                {peerHeld != null ? (
                  <Text style={[styles.cardVolume, styles.volumeHeld, peerHeldQuiet && styles.volumeQuiet]}>
                    {dbText(peerHeld)}
                  </Text>
                ) : ((showStats && !peerDeaf) || peerQuiet) && peerState.volume != null ? (
                  <Text style={[styles.cardVolume, styles.peerVolume, peerQuiet && styles.volumeQuiet]}>
                    {dbText(peerState.volume)}
                  </Text>
                ) : null}
                {showStats ? <StatusMarks battery={peerState.battery} net={peerState.net} /> : null}
              </View>
            }
            // Ours too, always: with the controls hidden this is the one
            // place that says whether we can be heard and whether we
            // hear - the microphone crossed out when off, the output
            // when hushed, as the buttons say them.
            ownMarks={(
              <View style={styles.cardMarkRow}>
                <Text style={styles.cardVolume}>{t('channel.you')}</Text>
                <MicrophoneIcon size={17} color="#e6ebf1" off={!audioOn} background="#0b0e14" />
                {/* The headset and its battery side by side: the row's
                    spacing between them read as two separate things. */}
                <View style={styles.markWithFigure}>
                  {React.createElement(OUTPUT_ICON[audioRoute] ?? OUTPUT_ICON.SPEAKER_PHONE, {
                    size: 17, color: '#e6ebf1', off: outputMuted, background: '#0b0e14',
                  })}
                  {levelling ? <LevelledIcon size={13} color="#e6ebf1" /> : null}
                  {/* The battery's mark before the figure, the same as the
                      phone's: a bare percentage beside the headset read
                      as a volume. */}
                  {btBattery != null ? (
                    <>
                      <CarBatteryIcon size={13} color="#9aa4b0" />
                      <Text style={styles.cardVolume}>{btBattery}%</Text>
                    </>
                  ) : null}
                </View>
                {ownCameraMark(17)}
                {/* How loud one hears them, with the diagnostics: it was
                    on the little square's label only, which goes when
                    this row is on the screen (see VideoStage). */}
                {showStats ? <Text style={styles.cardVolume}>{dbText(peerGain)}</Text> : null}
                {showStats ? <StatusMarks battery={battery} net={network} /> : null}
              </View>
            )}
            peerPresent={peerPresent}
            peerDetached={peerDetached}
            peerTornDown={peerTornDown}
            peerTornDownBy={peerTornDownBy}
            status={status}
            // What the card calls "linked" is the link CARRYING: during
            // a restart the state leaves "connected" while every word
            // still gets through, and the card used to deny a
            // conversation that was going on.
            linked={speaking}
            serverNote={serverNote}
            serverRestarting={serverRestarting}
            connectionState={connectionState}
            peerName={peerName}
            peerAvatar={peerAvatar}
            peerAudio={peerState.audio}
            peerBusy={peerState.busy === true}
            onCall={onCall}
            pairBroken={pairBroken}
          />
        )}
      />

      {/*
        The reminder of the wait, over the video too.
        With no video the summary in the middle of the screen says it;
        with the camera on that summary is gone, and only one's own
        picture was left, with nothing to explain why nothing is
        happening. The other person's face does not belong here: over
        the picture it would weigh, and whoever is watching already
        knows who they are waiting for.
        It fades along with the controls: it is a reminder, not an
        alarm, and whoever waits a long time wants to see the picture,
        not the words.
      */}
      {!compact && onlyBig && status === 'alone' && !notice ? (
        <Animated.View
          style={[styles.waitOver, levelDb && !gone ? styles.waitOverClear : null, { opacity }]}
          pointerEvents="none">
          <Text style={styles.waitText}>
            {t('channel.youAreInChannel')}{'\n'}
            {peerStatusLine(peerName, peerPresent, peerDetached)}
            {peerPresent ? (
              <>
                {t('channel.touchPrefix')}
                <Text style={styles.bold}>{t('buttons.call')}</Text>
                {t('channel.touchSuffix')}
              </>
            ) : peerDetached ? (
              t('channel.detachedOnPurpose')
            ) : (
              t('channel.phoneNotConnected')
            )}
          </Text>
        </Animated.View>
      ) : null}

      {/* The way back to the connection left by the last move: small,
          under the name, fading with the controls. Before the news,
          which covers it while it is there. */}
      {!compact && backName !== undefined && onBack ? (
        <Animated.View
          pointerEvents={gone ? 'none' : 'box-none'}
          style={[styles.returnRow, { opacity, top: 56 + inset.v, right: 14 + inset.h }]}>
          <TouchableOpacity style={styles.returnPill} onPress={press(onBack, null)}>
            <Text style={styles.returnText}>
              {'\u21A9 '}
              {backName ? (
                <>{backBefore}<Text style={styles.returnName}>{backName}</Text>{backAfter}</>
              ) : t('channel.backToPrevious')}
            </Text>
          </TouchableOpacity>
        </Animated.View>
      ) : null}

      {/* The news stands above everything and does not fade with the
          controls: it is not a control, it is something to read once.
          Under the top bar, so as not to cover the settings. */}
      {!compact && news ? (
        <Animated.View
          style={[
            styles.newsOver,
            { top: 62 + inset.v, left: 14 + inset.h, right: 14 + inset.h },
            { opacity: newsOpacity },
          ]}>
          <TouchableOpacity activeOpacity={0.85} onPress={onNewsRead}>
            <Text style={styles.newsText}>{news}</Text>
            <Text style={styles.newsDismiss}>{t('channel.tapToDismiss')}</Text>
          </TouchableOpacity>
        </Animated.View>
      ) : null}

      {/* "Leaving": it covers the screen and stops the touches, so
          that nobody presses anything else while the journal is on its
          way. */}
      {leaving ? (
        <View style={styles.leavingOver}>
          <Text style={styles.leavingText}>
            {t('channel.leaving')}
          </Text>
        </View>
      ) : null}

      {/* In PiP it ends here: the little window shows the video alone. */}
      {compact ? null : (
        <>
      {/* The top bar: connection + state. It sits inside the video
          too: outside, on the black band, it looks detached from the
          picture it belongs to. The little square makes room for it by
          moving down, not the bar by moving up. */}
      {/* "You/Not you" fades with the other controls but never
          disappears: it says WHO is being watched full screen, and a
          touch on the little square swaps the two - it is easy to lose
          track. Even at its faintest it stays legible, which is all
          that is needed. */}
      {onlyBig ? (
        <Animated.View
          style={[
            styles.whoRow,
            { top: 14 + inset.v, left: 14 + inset.h, opacity: labelOpacity },
          ]}
          pointerEvents="none">
          <View style={styles.whoBadge}>
            <Text style={styles.whoText}>
              {onlyBig === 'you' ? t('channel.you') : t('channel.notYou')}
            </Text>
            {onlyBig === 'peer' ? peerBadge : ownBadge}
          </View>
          {/* No "Not you" pill when there is no picture of theirs at
              all: these labels say WHO is being watched, and one that
              names a video which does not exist looks like a second
              video that never arrives.

              With the technical lines on, though, one more pill is
              needed: if only they have video, the little square is not
              there, and with the little square went the only two things
              that say how you are hearing and how they hear you - the
              rest of the time the summary in the middle says it, and
              here that is covered by their video. This one promises no
              video: it carries the name and the two audio marks, and
              nothing else. */}
          {showStats && onlyBig === 'peer' && !localHasVideo ? (
            <View style={[styles.whoBadge, styles.whoBadgeAudio]}>
              <Text style={styles.whoTextFaint}>{t('channel.you')}</Text>
              {ownBadge}
            </View>
          ) : null}
        </Animated.View>
      ) : null}

      <Animated.View
        pointerEvents={gone ? 'none' : 'auto'}
        style={[styles.topBar, { opacity, top: 14 + inset.v, left: 14 + inset.h, right: 14 + inset.h }]}>
        <View style={styles.spacer} pointerEvents="none" />
        <TouchableOpacity
          style={styles.badge}
          // The name already carries the version: that is where one
          // goes to look for why something has changed.
          onPress={press(() => setChangelogOpen(true), () => setChangelogOpen(false))}>
          <View style={[styles.dot, together ? styles.dotGreen : styles.dotGrey]} />
          {/* In italics when it is a name you gave: that tells it from
              a word of the app's, and it is the same shape it has at
              the head of the notifications. */}
          <Text style={[styles.badgeText, connectionName ? styles.badgeName : null]}>
            {connectionName || 'Duetto'}
          </Text>
          <Text style={styles.version}>  {VERSION_LABEL}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.gear} onPress={press(onOpenSettings, null)}>
          <SettingsIcon size={21} color="#e6ebf1" />
        </TouchableOpacity>
      </Animated.View>

      {/* The loudness, on a scale that keeps the buttons' company: the
          phone's knob as a thin grey mark with a handset, our level as
          the cursor with its figure; between the two is the gain. The
          phone's own bubble vanishes in a second; this one fades with
          the controls. Under it, the button that hushes the output
          without losing where the level was. */}
      {levelDb ? (
        <Animated.View
          pointerEvents={gone ? 'none' : 'box-none'}
          style={[
            styles.scale,
            { opacity, right: 8 + inset.h },
            // Resting on the panel, a gap above it: see panelHeight.
            panelHeight > 0 ? { bottom: 8 + inset.v + panelHeight + SCALE_GAP } : null,
          ]}>
          <VolumeScale
            {...levelDb}
            route={audioRoute}
            // Covered, the glass decides nothing: it is the same rule
            // as for the buttons.
            onPick={(db, done) => { if (!blocked()) onSetLevel?.(db, done); }}
            onLand={scaleLands}
            onSpared={scaleSpared}
            onFigureLong={() => {
              if (blocked()) return;
              Journal.mark('command:volumes').catch(() => { /* noop */ });
              setVolumesOpen(true);
            }}
          />
        </Animated.View>
      ) : null}

      {/* The controls: always there, at the bottom, inside a dark panel.
          Built afresh when the talk button comes or goes: on 26 October
          it came while a layout animation was under way, and Android
          moved the buttons down and nothing else - the panel kept its
          old height and the statistics their old place, across the
          buttons. Taking the button away and back put it right. */}
      <Animated.View
        key={talkThroughOpen ? 'panel-talk' : 'panel'}
        pointerEvents={gone ? 'none' : 'auto'}
        onLayout={(e) => setPanelHeight(Math.round(e.nativeEvent.layout.height))}
        style={[
          styles.panel,
          { opacity, bottom: 8 + inset.v, left: 12 + inset.h, right: 12 + inset.h },
        ]}>
        {/* They turned the listening off, and something has to be
            said: held down, it is heard over there all the same. */}
        {talkThroughOpen ? (
          <TalkThroughButton
            who={peerName || t('channel.theOther')}
            onHold={(on) => props.onTalkThrough?.(on)}
            onHide={props.onHideTalkButton}
            refuse={() => {
              if (blocked()) return true;
              wake();
              return false;
            }}
          />
        ) : null}
        {/* And the other way: why a voice is heard with the listening
            off - and, the microphone on, that ours is heard too. */}
        {props.heardThrough && outputMuted ? (
          <Text style={styles.heardThroughLine} numberOfLines={1} adjustsFontSizeToFit
            minimumFontScale={0.7}>
            {t(props.answerHeard && audioOn ? 'channel.heardThroughAnswer' : 'channel.heardThrough',
              { who: peerName || t('channel.theOther') })}
          </Text>
        ) : null}
        {/* Different versions: it is said whatever one is doing, and
            without asking for Diagnostics. It is not a technical
            number: it is the explanation of things one notices by
            using the app - a sound that does not go off over there, a
            piece of news that never arrives - and whoever never opens
            Diagnostics is exactly the person left without it. In sight
            while merely waiting as well, which is where one would
            rather know before going in. */}
        {versionWarning ? (
          <Text style={styles.versionLine} numberOfLines={1} adjustsFontSizeToFit
            minimumFontScale={0.7}>
            {versionWarning}
          </Text>
        ) : null}
        <View style={styles.controls} ref={controlsRef} collapsable={false}>
        <CircleButton
          covered={covered}
          name="video"
          label={t('buttons.video')}
          // Switched on, the button is a white pill, and then the
          // drawing goes dark: what is working is what has to be seen
          // most, not what is off.
          icon={<VideoIcon off={!videoOn} {...(videoOn ? ON_LIGHT : {})} />}
          active={videoOn}
          // Faded while the camera is opening or closing: a press then
          // would only queue up behind it - or, a second after a
          // switch-off, catch the camera still closing.
          busy={props.cameraBusy}
          onPress={press(onToggleVideo)}
          // As with the audio: a touch switches on and off, a long
          // press opens the choices. Quality is judged by looking, and
          // going to fetch it in the settings loses sight of the very
          // thing being judged.
          onLongPress={press(() => setQualityMenu(true))}
        />
        {/* The voice both ways, a button each: the microphone - what
            they hear of me - and the output - what I hear of them -
            silenced by a touch. Held down, the output opens what one
            hears: where, how loud, levelled or not. The microphone
            opens nothing: it has no choices of its own - on Android it
            follows the output - and a menu all about the other's voice
            under it was the wrong one. The output's own little button
            under the scale is gone into this one.
            Held down, the microphone takes the output along instead:
            both off, and held down again both back as they were - the
            silence of a film watched together, one gesture instead of
            two (a tester, 28 November). See voiceBoth in App. */}
        <CircleButton
          covered={covered}
          name={audioOn ? 'mic' : 'mic-off'}
          // "Mic" on and off: the crossed-out drawing says which, as
          // the video's does - "Muted" under it said it twice.
          label={t('buttons.mic')}
          icon={<MicrophoneIcon off={!audioOn} {...(audioOn ? ON_LIGHT : {})} />}
          active={audioOn}
          onPress={press(onToggleAudio)}
          // Undone after a closing cover by doing it again: the
          // silence goes back to how things were.
          onLongPress={props.onVoiceBoth ? press(props.onVoiceBoth) : undefined}
          longPressMs={VOICE_BOTH_MS}
        />
        <CircleButton
          covered={covered}
          name={outputMuted ? 'output-off' : 'output'}
          label={outputMuted ? t('buttons.outputOff') : t('buttons.output')}
          // On a Bluetooth headset its battery too, small, under the
          // headset's mark inside the button: the one figure one checks
          // before walking off with it. Beside the word it made the
          // label too long.
          icon={listenIcon}
          active={!outputMuted}
          onPress={press(() => onToggleOutputMute?.())}
          onLongPress={press(() => setRouteMenu(true))}
        />
        <CircleButton
          covered={covered}
          name="flip"
          label={t('buttons.flip')}
          // The icon says which camera is on: a single person for the
          // front one, several people for the back one, which is what
          // one usually finds oneself framing with it.
          // A white pill with the front camera, dim with the back one:
          // the only difference between the two outlines - one person
          // or several - has to be read, while full or empty is seen.
          icon={frontCamera ? <FrontCameraIcon {...ON_LIGHT} /> : <BackCameraIcon />}
          active={frontCamera}
          // Pressable with the video off too: there it turns nothing,
          // it chooses which camera will open. It is for framing
          // something without first showing, for an instant, one's own
          // face.
          disabled={false}
          onPress={press(onSwitchCamera)}
        />
        <CircleButton
          covered={covered}
          name={knockPending ? 'called' : 'call'}
          label={knockPending ? t('buttons.called') : t('buttons.call')}
          // For the two seconds that follow the press the bell rings:
          // it is the sign that the call has left. The wording alone
          // changed too little to be noticed.
          icon={justKnocked || knockPending ? <BellRingingIcon /> : <BellIcon />}
          /**
           * Lit as long as the call has somewhere to go.
           *
           * It used to go out when you were both in the channel, on the
           * idea that there was nothing to call about there. But the
           * button stays pressable precisely for that case - they are
           * there and do not answer - so going out said nothing true,
           * and made a working button look broken.
           *
           * It goes out instead when their phone is not connected to
           * the server: there the call has nowhere to land, and a blue
           * button promising to call them promises something that does
           * not happen.
           */
          highlight={!justKnocked && reachable}
          // Pressable as long as they are reachable: they may be in the
          // channel but distracted, and insisting is exactly what one
          // wants to do when the first call got no answer.
          disabled={!reachable}
          onPress={press(knock, null)}
          // Held down, the sounds for calling them back. As long as
          // they can be reached, not only while you are both in the
          // channel: the sound travels in the encrypted envelope and
          // their phone plays it while merely waiting too - which is
          // exactly when somebody has to be got up from a chair.
          onLongPress={reachable ? press(() => setAlarmMenu(true)) : undefined}
        />
        <CircleButton
          covered={covered}
          name="leave"
          label={t('buttons.leave')}
          icon={<LeaveIcon background="#da373c" />}
          danger
          /**
           * A touch does not leave: it opens the two ways out, in the
           * middle of the screen.
           *
           * Leaving the channel was the one destructive thing this
           * screen could do, with a single touch, in a corner where
           * touches happen: exits appeared that nobody had pressed, at
           * night and in broad daylight. I had first tried with the
           * label turning into "Sure?", but that is small writing under
           * an icon, and it goes unseen.
           *
           * Now a touch opens the same panel as the long press: a big
           * question in the middle of the screen, with the two ways out
           * written in full, and one leaves by touching the one one
           * wants. A single touch no longer takes anybody out of
           * anywhere.
           */
          onPress={press(openLeaveMenu, () => setLeaveMenu(false))}
          onLongPress={press(openLeaveMenu)}
        />
        </View>
        {showStats ? (
          // A fixed height: with the second line appearing only once
          // the path is known, the panel grew under one's fingers and
          // the buttons moved.
          <View style={[
            styles.statsBox,
            { height: statsLineCount(statsArgs) * STATS_LINE_H },
          ]}>
            <StatsLine
              network={network}
              peerNet={peerState.net}
              stats={videoStats}
              quality={qualityLabel}
              showUp={localHasVideo}
              showDown={remoteHasVideo}
              peerSend={peerSendDelay}
              peerRecv={peerRecvDelay}
              totalOnly={delayTotalOnly}
              battery={battery}
              peerBattery={peerState.battery}
            />
          </View>
        ) : null}
      </Animated.View>
        </>
      )}

      <ChangelogModal visible={changelogOpen} onClose={() => setChangelogOpen(false)} />

      {/* Resolution: it opens by holding the Video button down. */}
      <SheetLayer
        visible={qualityMenu}
        onRequestClose={() => setQualityMenu(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setQualityMenu(false)}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{t('channel.resolution')}</Text>
            {(Object.keys(VIDEO_PROFILES) as VideoQuality[]).map((q) => (
              <TouchableOpacity
                key={q}
                style={styles.sheetRow}
                onPress={() => { onSelectQuality(q); setQualityMenu(false); }}>
                <View style={styles.sheetText}>
                  <Text style={[styles.sheetLabel, q === quality && styles.sheetLabelOn]}>
                    {t(`quality.${VIDEO_PROFILES[q].key}`)}
                  </Text>
                  <Text style={styles.sheetNote}>
                    {t(`quality.${VIDEO_PROFILES[q].key}Note`)}
                  </Text>
                </View>
                {q === quality ? <Text style={styles.sheetCheck}>{'\u2713'}</Text> : null}
              </TouchableOpacity>
            ))}
            <Text style={styles.sheetHint}>{t('channel.resolutionHint')}</Text>
          </View>
        </Pressable>
      </SheetLayer>

      {/* The sounds for calling back: opens by holding "Call" down. */}
      <SheetLayer
        visible={alarmMenu}
        onRequestClose={() => setAlarmMenu(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setAlarmMenu(false)}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{t('channel.callThem')}</Text>
            {ALARMS().map((sv) => (
              <TouchableOpacity
                key={sv.name}
                style={styles.sheetRow}
                onPress={() => {
                  setAlarmMenu(false);
                  // The same flash of the bell: the sound plays over
                  // there, and from here nothing is heard.
                  knockFlash();
                  onAlarm(sv.name);
                }}>
                <View style={styles.sheetText}>
                  <Text style={styles.sheetLabel}>{sv.label}</Text>
                  <Text style={styles.sheetNote}>{sv.note}</Text>
                </View>
              </TouchableOpacity>
            ))}
            <Text style={styles.sheetHint}>{t('channel.alarmHint')}</Text>
          </View>
        </Pressable>
      </SheetLayer>

      {/* How far the buttons step aside: opens by holding a finger on
          the picture. The same choices as the settings, one list for
          both, reachable without leaving what one is watching. */}
      <SheetLayer
        visible={fadeMenu}
        onRequestClose={() => setFadeMenu(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setFadeMenu(false)}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{t('settings.controlsWhileWatching')}</Text>
            {FADING_CHOICES().map((c) => (
              <TouchableOpacity
                key={c.value}
                style={styles.sheetRow}
                onPress={() => { setFadeMenu(false); onSelectControls?.(c.value); }}>
                <View style={styles.sheetText}>
                  <Text style={[styles.sheetLabel, c.value === controls && styles.sheetLabelOn]}>
                    {c.label}
                  </Text>
                  <Text style={styles.sheetNote}>{c.note}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        </Pressable>
      </SheetLayer>

      {/* The two ways out: opens by holding "Leave" down. */}
      <SheetLayer
        visible={leaveMenu}
        onRequestClose={() => setLeaveMenu(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setLeaveMenu(false)}>
          <View style={[
            styles.sheet,
            // Above the band of the controls, when it is known.
            leaveBand ? { marginBottom: leaveBand.bottomGap + leaveBand.height + 12 - 16 } : null,
          ]}>
            {confirmDetach ? (
              /**
               * Becoming unavailable is asked twice.
               *
               * It is the one way out the other person cannot undo: no
               * alert reaches you until you open the app again. One
               * afternoon it was chosen three times by somebody sure
               * they had never left, once with a finger that landed
               * just below the border between the two rows. The
               * explanation is plain text under the question, not part
               * of a button to be touched while reading it - and a
               * touch repeated where the first one landed falls on
               * those words, not on "Yes". "No" closes everything:
               * going back to the first question was the same question
               * twice.
               */
              <>
                <Text style={styles.sheetTitle}>{t('channel.detachConfirm')}</Text>
                <Text style={styles.sheetExplain}>{t('channel.leaveDetachNote')}</Text>
                <TouchableOpacity
                  style={[styles.sheetRow, styles.sheetBox]}
                  onPressIn={markDown}
                  onPress={(e) => { signTouch('leave-detach-no', e); setLeaveMenu(false); }}>
                  <View style={styles.sheetText}>
                    <Text style={styles.sheetAnswer}>
                      {entered !== false
                        ? t('channel.detachConfirmStay')
                        : t('channel.detachConfirmStayWaiting')}
                    </Text>
                  </View>
                </TouchableOpacity>
                <View style={styles.sheetGap} />
                <TouchableOpacity
                  style={[styles.sheetRow, styles.sheetBox]}
                  onPressIn={markDown}
                  onPress={(e) => {
                    signTouch('leave-detach-yes', e);
                    if (toIgnore()) return;
                    setLeaveMenu(false);
                    onLeave(false);
                  }}>
                  <View style={styles.sheetText}>
                    <Text style={styles.sheetAnswer}>{t('channel.detachConfirmYes')}</Text>
                  </View>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={styles.sheetTitle}>{t('channel.leaveTitle')}</Text>
                {/* The way out for good on top, far from the controls,
                    and a gap below it: the row one normally wants is
                    the nearer one, and a finger that falls short of it
                    falls on nothing. */}
                <TouchableOpacity
                  style={[styles.sheetRow, styles.sheetBox]}
                  onPressIn={markDown}
                  onPress={(e) => {
                    signTouch('leave-detach', e);
                    if (toIgnore()) return;
                    setConfirmDetach(true);
                  }}>
                  <View style={styles.sheetText}>
                    <Text style={styles.sheetLabel}>{t('channel.leaveDetach')}</Text>
                    <Text style={styles.sheetNote}>{t('channel.leaveDetachNote')}</Text>
                  </View>
                </TouchableOpacity>
                {/* Already waiting, there is no "go to waiting" to offer:
                    only the way out for good. */}
                {entered !== false ? (
                  <>
                    <View style={styles.sheetGap} />
                    <TouchableOpacity
                      style={[styles.sheetRow, styles.sheetBox]}
                      onPressIn={markDown}
                      onPress={(e) => {
                        signTouch('leave-stay', e);
                        if (toIgnore()) return;
                        setLeaveMenu(false);
                        onLeave(true);
                      }}>
                      <View style={styles.sheetText}>
                        <Text style={styles.sheetLabel}>{t('channel.leaveStay')}</Text>
                        <Text style={styles.sheetNote}>{t('channel.leaveStayNote')}</Text>
                      </View>
                    </TouchableOpacity>
                  </>
                ) : null}
              </>
            )}
            {/* Spelled out, for whoever ended up here without meaning
                to: touching outside works, but that is something one
                has to know, and whoever finds this question in front of
                them without having asked for it does not. */}
            {leaveBand ? null : (
              <TouchableOpacity
                style={styles.sheetRow}
                onPressIn={markDown}
                onPress={(e) => { signTouch('leave-cancel', e); setLeaveMenu(false); }}>
                <View style={styles.sheetText}>
                  <Text style={styles.sheetAnswer}>{t('channel.stayInChannel')}</Text>
                </View>
              </TouchableOpacity>
            )}
          </View>
          {leaveBand ? (
            // Over the controls, "Leave" included: the same place as
            // the touch that opened this.
            <TouchableOpacity
              style={[styles.stayBand, { bottom: leaveBand.bottomGap - 6, minHeight: leaveBand.height + 12 }]}
              onPressIn={markDown}
              onPress={(e) => { signTouch('leave-cancel', e); setLeaveMenu(false); }}>
              <Text style={styles.sheetLabel}>{t('channel.stayInChannel')}</Text>
            </TouchableOpacity>
          ) : null}
        </Pressable>
      </SheetLayer>

      <VolumesSheet visible={volumesOpen} onClose={() => setVolumesOpen(false)} />

      <SheetLayer
        visible={routeMenu}
        onRequestClose={() => setRouteMenu(false)}>
        <Pressable style={styles.sheetBack} onPress={() => setRouteMenu(false)}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{t('channel.audioOutput')}</Text>
            {audioRoutes.map((r) => (
              <TouchableOpacity
                key={r}
                style={styles.sheetRow}
                onPress={() => { onSelectRoute(r); setRouteMenu(false); }}>
                {React.createElement(OUTPUT_ICON[r], { size: 22, color: '#e6ebf1' })}
                <View style={styles.sheetText}>
                  <Text style={[styles.sheetLabel, r === audioRoute && styles.sheetLabelOn]}>
                    {routeLabel(r)}
                  </Text>
                  <Text style={styles.sheetNote}>{t(`channel.route${r}`)}</Text>
                </View>
                {r === audioRoute ? <Text style={styles.sheetCheck}>{'\u2713'}</Text> : null}
              </TouchableOpacity>
            ))}
            {audioRoutes.length < 2 ? (
              <Text style={styles.sheetHint}>{t('channel.moreOutputsHint')}</Text>
            ) : null}

            {/* The volume of the other person's voice, inside the app.
                The side keys do the same thing; this is for when one
                wants to see where one stands, and for the phones where
                the keys seem to do nothing.

                Not to be confused with the percentage on the "Not you"
                pill, which is the other half: that one is the volume at
                which THEY hear YOU. This is how loud you hear them. */}
            <Text style={styles.sheetTitle}>{t('channel.peerVoice')}</Text>
            <View style={styles.sheetRow}>
              <TouchableOpacity
                style={styles.step}
                onPress={() => onChangeLevel?.(-1)}>
                <Text style={styles.stepSign}>−</Text>
              </TouchableOpacity>
              <Text style={styles.stepValue}>{dbText(peerGain)}</Text>
              <TouchableOpacity
                style={styles.step}
                onPress={() => onChangeLevel?.(+1)}>
                <Text style={styles.stepSign}>+</Text>
              </TouchableOpacity>
            </View>
            {showStats && systemVolume && systemVolume.max > 0 ? (
              // The two halves, for whoever looks at the numbers: the
              // phone's call volume and how much Duetto multiplies on
              // top of it. The total is the percentage above.
              <Text style={styles.sheetMeta}>
                {t('channel.phoneVolume', { volume: systemVolume.volume, max: systemVolume.max })}
                {ownGain != null && Math.abs(ownGain - 1) > 0.01
                  ? `  ·  Duetto ×${ownGain.toFixed(2).replace(/0$/, '')}`
                  : ''}
              </Text>
            ) : null}
            <Text style={styles.sheetHint}>{t('channel.voiceHint')}</Text>

            {/* The voice levelled, beside its volume: tried while the
                other speaks, and the menu stays open to hear it. The
                line under it says what is really happening - a switch
                on that does nothing looked like one that works. */}
            {props.onLevelChoice ? (
              <>
                <Text style={styles.sheetTitle}>{t('settings.levelVoice')}</Text>
                <View style={styles.levelChoices}>
                  {LEVEL_CHOICES.map((c) => (
                    <TouchableOpacity
                      key={c}
                      style={[styles.levelChoice, props.levelChoice === c && styles.levelChoiceOn]}
                      onPress={() => props.onLevelChoice?.(c)}>
                      <Text style={[styles.levelChoiceText, props.levelChoice === c && styles.levelChoiceTextOn]}
                        numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
                        {t(`settings.levelVoice_${c}`)}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                {/* Always there, "off" included: the menu stands on the
                    bottom of the screen, and a line that came and went
                    moved all of it up and down at every touch. */}
                <Text style={styles.sheetMeta}>
                  {t(!props.levelChoice || props.levelChoice === 'off' ? 'channel.levellerOff'
                    : props.levellerState?.startsWith('on') ? 'channel.levellerOn'
                      : props.levellerState?.startsWith('failed') ? 'channel.levellerFailed'
                        : 'channel.levellerWaiting')}
                </Text>
              </>
            ) : null}
          </View>
        </Pressable>
      </SheetLayer>
    </View>
  );
}

/**
 * How the other person is while one waits for them, in one line.
 *
 * "Waiting" means connected to the server and reachable by a call;
 * "unreachable" means their phone is not connected to the server, and
 * then the call has nowhere to go. They are the notification's own
 * words, on purpose: they are the same thing.
 */
function peerStatusLine(name: string, present: boolean, detached = false): string {
  const who = name || t('channel.theOther');
  if (present) return t('channel.peerIsWaiting', { who });
  return detached
    ? t('channel.peerMadeUnreachable', { who })
    : t('channel.peerUnreachable', { who });
}

/**
 * How the other person is, in a couple of words.
 *
 * It lives outside the components because two of them use it: the
 * little summary of the window mode and the label of the empty little
 * square. Two vocabularies for the same thing, on the same screen,
 * would be two things to learn instead of one.
 */
function peerWord(
  status: PresenceStatus, peerName: string, peerPresent: boolean, peerDetached: boolean,
): string {
  return status === 'connecting' ? t('channel.connecting')
    : status === 'offline' ? t('channel.noServer')
      : status === 'together' ? (peerName || t('channel.here'))
        : peerDetached ? t('channel.disconnected')
          : peerPresent ? t('channel.waiting') : t('channel.unreachable');
}

/**
 * The same summary, cut down to what fits in a thumb.
 *
 * It is for Picture-in-Picture: whoever pressed Back is not reading,
 * they are keeping an eye. A face and a word.
 */
function PresenceMini(props: {
  status: PresenceStatus;
  peerName: string;
  peerAvatar: Avatar;
  peerPresent: boolean;
  peerDetached: boolean;
}) {
  const { status, peerName, peerAvatar, peerPresent, peerDetached } = props;
  const text = peerWord(status, peerName, peerPresent, peerDetached);
  const initial = peerName.trim().charAt(0).toUpperCase();
  return (
    <View style={styles.miniCard}>
      <View
        style={[
          styles.miniFace,
          { backgroundColor: peerAvatar.color + '33', borderColor: peerAvatar.color },
        ]}>
        <Text style={styles.miniSymbol}>{initial || peerAvatar.symbol}</Text>
      </View>
      <Text style={styles.miniText} numberOfLines={1}>{text}</Text>
    </View>
  );
}

function PresenceCard(props: {
  /** the volume scale stands at the right edge: the words keep clear of it */
  clearOfScale?: boolean;
  status: PresenceStatus;
  entered?: boolean;
  onEnter?: () => void;
  /** what opening the app does; the door offers to change it */
  openInto?: 'channel' | 'door';
  onEnterAlways?: () => void;
  /** the link is carrying: connected, or still delivering packets */
  linked: boolean;
  /** the server lost while the two are still linked */
  serverNote?: string;
  /** the server said it was going for a restart */
  serverRestarting?: boolean;
  connectionState: string;
  peerName: string;
  peerAvatar: Avatar;
  peerAudio: boolean;
  /** in another call on their phone: nothing is heard either way */
  peerBusy?: boolean;
  /** in another call on THIS phone: Duetto is silent until it ends */
  onCall?: boolean;
  /** the other side broke this pair: it cannot work any more */
  pairBroken?: boolean;
  peerPresent: boolean;
  peerDetached: boolean;
  /** waiting because the phone closed the app on them, not by choice */
  peerTornDown?: boolean;
  /** a swipe out of the recents, or the phone */
  peerTornDownBy?: 'phone' | 'recents';
  /** what is theirs - microphone, output, battery, network - under their name */
  peerMark: React.ReactNode;
  /** what is ours - battery, network - on a line of its own lower down */
  ownMarks?: React.ReactNode;
  /** the name given to this connection, if there is more than one */
  connectionName?: string;
}) {
  const {
    status, linked, connectionState, peerName, peerAvatar, peerBusy, onCall, pairBroken, peerPresent,
    peerDetached, peerTornDown, peerTornDownBy, peerMark, connectionName,
  } = props;

  if (status === 'connecting') {
    return (
      <View style={[styles.card, props.clearOfScale && styles.cardClear]}>
        <ActivityIndicator size="large" color="#2f7cf6" />
        <Text style={styles.cardTitle}>{t('channel.connectingToChannel')}</Text>
      </View>
    );
  }

  // The screen is up but the phone is not in: the automatic entry was
  // held back (a window that came back within a moment of leaving). No
  // "establishing" that never ends: the door, and one touch opens it.
  if (props.entered === false) {
    return (
      <View style={[styles.card, props.clearOfScale && styles.cardClear]}>
        <Text style={styles.cardTitle}>{t('channel.notEntered')}</Text>
        <Text style={styles.cardSub}>
          {peerPresent
            ? t('channel.peerInChannel', { who: peerName || t('channel.theOther') })
            : t('channel.notEnteredBody')}
        </Text>
        <TouchableOpacity style={styles.enterButton} onPress={props.onEnter}>
          <Text style={styles.enterButtonText}>{t('channel.enter')}</Text>
        </TouchableOpacity>
        {/* The option, from the door itself: whoever would rather not
            press Enter every time says so here, once - a second button,
            and under it where to take it back. */}
        {props.openInto === 'door' && props.onEnterAlways ? (
          <>
            <TouchableOpacity style={styles.enterAlwaysButton} onPress={props.onEnterAlways}>
              <Text style={styles.enterAlwaysText}>{t('channel.enterAlways')}</Text>
            </TouchableOpacity>
            <Text style={styles.doorNote}>{t('channel.enterAlwaysNote')}</Text>
          </>
        ) : null}
      </View>
    );
  }

  if (status === 'offline') {
    return (
      <View style={[styles.card, props.clearOfScale && styles.cardClear]}>
        <Text style={styles.avatarGhost}>{'\u{1F4F6}'}</Text>
        <Text style={styles.cardTitle}>
          {t(props.serverRestarting ? 'channel.serverRestarting' : 'channel.serverUnreachable')}
        </Text>
        <Text style={styles.cardSub}>
          {t(props.serverRestarting ? 'channel.backByItself' : 'channel.retryingAutomatically')}
        </Text>
      </View>
    );
  }

  if (status === 'alone') {
    return (
      <View style={[styles.card, props.clearOfScale && styles.cardClear]}>
        <PeerFace name={peerName} avatar={peerAvatar} live={false} />
        <Text style={styles.cardTitle}>
          {t('channel.youAreInChannelShort')}
          {connectionName ? (
            <Text style={styles.cardName}>{'  '}{connectionName}</Text>
          ) : null}
        </Text>
        <Text style={styles.cardSub}>
          {peerStatusLine(peerName, peerPresent, peerDetached)}
          {peerPresent && peerTornDown ? (
            // It is not their choice: some phones tear the app down by
            // themselves, at night too, and saying so keeps us from
            // crediting them with a decision they never took.
            <>
              {t(peerTornDownBy === 'recents' ? 'channel.recentsClearedApp' : 'channel.phoneClosedApp')}
              {'\n'}{t('channel.callArrivesAnyway')}
              <Text style={styles.bold}>{t('buttons.call')}</Text>
              {t('channel.touchSuffix')}
            </>
          ) : peerPresent ? (
            <>
              {t('channel.notInChannelButCall')}
              {'\n'}{t('channel.touchWord')}
              <Text style={styles.bold}>{t('buttons.call')}</Text>
              {t('channel.touchSuffix')}
            </>
          ) : peerDetached ? (
            <>
              {t('channel.detachedOnPurpose')}
              {'\n'}{t('channel.backWhenReopened')}
            </>
          ) : (
            <>
              {t('channel.phoneNotConnected')}
              {'\n'}{t('channel.untilBackNoCall')}
            </>
          )}
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.card, props.clearOfScale && styles.cardClear]}>
      <PeerFace name={peerName} avatar={peerAvatar} live />
      <Text style={styles.cardTitle}>
        {t('channel.peerInChannel', { who: peerName || t('channel.theOther') })}
      </Text>
      {/* The line below already says whether their microphone is muted,
          but not where their sound comes out: the mark adds it without
          making the line longer. */}
      {linked ? <View style={styles.cardMark}>{peerMark}</View> : null}
      {/* Linked, nothing to say: "Audio linked · video not active" told
          what the marks above and the missing picture already say, and
          "Has the microphone muted" what the crossed-out microphone
          does. Left: their other call, and the link not yet there. */}
      {linked && !peerBusy ? null : (
        <Text style={styles.cardSub}>
          {linked
            ? t('channel.peerOnCall', { who: peerName || t('channel.theOther') })
            : connectionState === 'failed'
              ? t('channel.directFailed')
              : t('channel.establishing')}
        </Text>
      )}
      {props.serverNote ? <Text style={styles.cardSub}>{props.serverNote}</Text> : null}
      {/* Our own call: said here, where the silence is felt. */}
      {onCall ? <Text style={styles.cardOnCall}>{t('channel.onPhoneCall')}</Text> : null}
      {linked && props.ownMarks ? <View style={styles.cardOwn}>{props.ownMarks}</View> : null}
      {/* The pair broken from the other side: nothing here can bring
          them back, and waiting would be waiting for nobody. */}
      {pairBroken ? (
        <Text style={styles.cardOnCall}>
          {t('channel.pairBrokenByPeer', { who: peerName || t('channel.theOther') })}
        </Text>
      ) : null}
      {/* The raw state helps to see where it stopped. */}
      {linked ? null : (
        <Text style={styles.cardTiny}>{t('channel.state', { state: connectionState })}</Text>
      )}
    </View>
  );
}

/**
 * The resolution and bandwidth really in play, under the controls.
 *
 * The chosen profile is a ceiling, not a promise: how much really goes
 * through depends on the network and on the scene, and knowing that one
 * is sending 1080p while receiving 640x352 explains at a glance why the
 * other person's picture is poor - without having to read a log.
 */
/**
 * How many technical lines there will be.
 *
 * The box has a fixed height and the video above it is inset by as
 * much: if the two disagree the buttons move under the finger when a
 * number appears. So they ask the same function.
 */
/**
 * How many technical lines there are, so the panel's height never
 * changes under one's fingers.
 *
 * The count follows the layout below: two lines with the voice alone,
 * three when a picture is flowing - the resolutions fill the first
 * line, and squeezing the waits in with everything else shrank the
 * type until the one number worth reading was the smallest thing on
 * the screen.
 */
export function statsLineCount(args: StatsArgs): number {
  const { second, third } = statsParts(args);
  return 1 + (second ? 1 : 0) + (third ? 1 : 0);
}

/** One line of the box is this tall; the height comes from the count. */
export const STATS_LINE_H = 18;

/** the room between the volume scale and the panel of controls under it */
const SCALE_GAP = 16;

/**
 * A row of words and marks that shrinks to the width it has, as the
 * text lines beside it do (adjustsFontSizeToFit): the marks made it a
 * row of pieces, and a row does not shrink by itself - it ran off the
 * screen.
 */
function FitRow({ children }: { children: React.ReactNode }) {
  const [room, setRoom] = useState(0);
  const [need, setNeed] = useState(0);
  const scale = room > 0 && need > room ? room / need : 1;
  return (
    <View style={styles.fitRowBox} onLayout={(e) => setRoom(e.nativeEvent.layout.width)}>
      <View
        style={[styles.statsRow, { transform: [{ scale }] }]}
        onLayout={(e) => setNeed(e.nativeEvent.layout.width)}>
        {children}
      </View>
    </View>
  );
}

/** Battery with its figure, the bolt on the charger, the network: one row of marks. */
function StatusMarks({ battery, net, tone = '#9aa4b0' }: {
  battery?: { percent: number; charging: boolean } | null;
  net?: string | null;
  tone?: string;
}) {
  if (!battery && net !== 'wifi' && net !== 'mobile') return null;
  return (
    <View style={styles.statusMarks}>
      {battery ? (
        <>
          <CarBatteryIcon size={15} color={tone} />
          <Text style={[styles.cardVolume, { color: tone }]}>{battery.percent}%</Text>
          {battery.charging ? <ChargingIcon size={14} color={tone} /> : null}
        </>
      ) : null}
      {net === 'wifi' ? <WifiIcon size={15} color={tone} />
        : net === 'mobile' ? <MobileDataIcon size={15} color={tone} /> : null}
    </View>
  );
}


/** What decides the technical lines: the same for drawing them and for their height. */
type StatsArgs = {
  stats: VideoStats;
  /** cameras really on: the statistics lag by one sample */
  showUp: boolean;
  showDown: boolean;
  /** the two halves the other phone times; null while it has not said */
  peerSend?: number | null;
  peerRecv?: number | null;
  /** only the total, for whoever wants one number and not two */
  totalOnly?: boolean;
  battery?: { percent: number; charging: boolean } | null;
  peerBattery?: { percent: number; charging: boolean } | null;
};

/**
 * The technical lines' pieces, and which lines there are.
 *
 * The box under the buttons has a fixed height, and the video above is
 * inset by as much: it was worked out by a function of its own, with
 * rules of its own - a camera counted as on the moment it was asked
 * for, a wait counted before it could be written - and the box grew
 * for a line that was never drawn, the resolution floating in the
 * middle of the room left. One function now says it, for both.
 */
function statsParts({
  stats, showUp, showDown, peerSend, peerRecv, totalOnly, battery, peerBattery,
}: StatsArgs) {
  /**
   * Bytes a second, everywhere on these lines.
   *
   * It is the unit one watches data use in, and having the voice in
   * bits beside the video in bytes meant two numbers that could not be
   * compared at a glance - which is the whole reason they sit next to
   * each other.
   *
   * Below ten it gets a decimal: the voice lives around four, and
   * rounded to a whole number the difference between an ordinary voice
   * and a rich one would disappear.
   */
  const bytes = (kbps: number | null | undefined) => {
    if (kbps === null || kbps === undefined) return null;
    const kBs = kbps / 8;
    if (kBs >= 1000) return `${(kBs / 1000).toFixed(1)}MB/s`;
    return kBs < 10 ? `${kBs.toFixed(1)}kB/s` : `${Math.round(kBs)}kB/s`;
  };

  const fmt = (v?: { w: number; h: number; fps: number; kbps: number | null }) => {
    if (!v || !v.w || !v.h) return null;
    const band = bytes(v.kbps);
    return `${v.w}×${v.h}·${v.fps}fps${band ? `·${band}` : ''}`;
  };
  // Switching a camera off leaves its RTP stream among the statistics
  // with the last sizes seen: without this filter the line would go on
  // declaring a resolution that is no longer going anywhere.
  const up = showUp ? fmt(stats.out) : null;
  const down = showDown ? fmt(stats.in) : null;
  /**
   * Which way the traffic goes.
   *
   * With the two phones on different networks it is the figure that
   * explains all the rest: if the bandwidth is lopsided or the picture
   * is poor, "relay" says at once that it is the road and not the
   * phone. Reading it from a log in the other person's house is not
   * practicable.
   *
   * The latency holds without video too: it is shown along with the
   * path. The profile is always shown, with the video off as well: it
   * is the choice that explains the numbers beside it, which would
   * otherwise seem to come from nowhere.
   */
  /**
   * A journey, from the three pieces that make it.
   *
   * One phone's send half - encoder and queue - the road, and the other
   * phone's receive half - jitter buffer, decoder, loudspeaker. Each
   * phone times its own two and tells them; the road is the round trip,
   * halved, and either of them can measure that.
   *
   * Nothing here is guessed: what is missing is only what no API
   * offers, the camera and the microphone before the first byte. That
   * is what the tilde says.
   */
  const road = stats.latency != null ? stats.latency / 2 : null;
  /**
   * The receiving half is what a journey cannot do without.
   *
   * It holds the jitter buffer, which is the term that makes this
   * different from a ping, and it is always measurable on the phone
   * that plays the sound. The sending half is not always there: the
   * encoder's time exists for video and not for audio, and the wait in
   * the send queue is not offered by every build of libwebrtc. Missing
   * it, the journey is written without it - short by a few
   * milliseconds, which the tilde already promises - rather than not
   * written at all, which is what used to happen.
   */
  const journey = (send?: number | null, recv?: number | null) =>
    (recv != null && road != null
      ? Math.round((send ?? 0) + road + recv)
      : null);
  /** Up: ours goes out and lands on their loudspeaker. */
  const upDelay = journey(stats.sendDelay, peerRecv);
  /** Down: theirs goes out and lands on ours. */
  const downDelay = journey(peerSend, stats.recvDelay);

  /**
   * The wait in the two directions, like the bandwidth above.
   *
   * What this phone can measure is the wait of what REACHES it, which
   * is the arrow down. The one going up is measured by the other phone
   * - each can only time what arrives - and it is told to us: without
   * that, half of the conversation would be invisible from here.
   *
   * Which of the two is the bad one is the thing worth knowing: the
   * road is the same in both directions, but the phones at its ends are
   * not, and a wait that is all on one side is not looked for on the
   * other.
   *
   * Added up they make what one lives through talking: if the other
   * answers the instant you stop, what comes back has waited twice.
   * That is the number the setting leaves alone on the line.
   */
  const together = upDelay != null && downDelay != null ? upDelay + downDelay : null;

  /** A picture is flowing: the lines arrange themselves around it. */
  const hasVideo = !!(up || down);
  const voiceSaid = stats.audioKbps != null
    ? t('channel.audioRate', { rate: bytes(stats.audioKbps) ?? '' })
    : '';
  const waitSaid = totalOnly && together != null
    // Only the total, and it is still called the wait: it is the one
    // being lived through, the two arrows are its halves.
    ? t('channel.delay', { ms: together })
    : upDelay != null && downDelay != null
      ? t('channel.delayBoth', { up: upDelay, down: downDelay })
      : downDelay != null
        ? t('channel.delayDown', { ms: downDelay })
        : '';

  // The same wait without its word, for the line of marks: a clock
  // stands in front of it.
  const waitShort = totalOnly && together != null
    ? `${together}ms`
    : upDelay != null && downDelay != null
      ? `\u2191${upDelay} \u2193${downDelay}ms`
      : downDelay != null
        ? `\u2193${downDelay}ms`
        : '';

  const path = stats.path === 'local'
    ? t('channel.pathLocal')
    : stats.path === 'direct'
      ? t('channel.pathDirect')
      : stats.path === 'relay'
        ? t('channel.pathRelay')
        : null;

  /** the second line: the road, the latency, the voice or the wait */
  const second = !!(path || stats.latency != null || (hasVideo ? voiceSaid : waitSaid));
  /** the third: with a picture flowing, the waits and the batteries */
  const third = hasVideo && !!(waitSaid || battery || peerBattery);
  return { up, down, hasVideo, voiceSaid, waitSaid, waitShort, path, second, third };
}

function StatsLine({
  stats, quality, showUp, showDown, peerSend, peerRecv, totalOnly, battery, peerBattery, network, peerNet,
}: {
  stats: VideoStats;
  quality: string;
  /** the battery, with the diagnostics on: with the video the card is gone, and this is where it shows */
  battery?: { percent: number; charging: boolean } | null;
  /** and the other side's, when they say */
  peerBattery?: { percent: number; charging: boolean } | null;
  /** the networks, ours and theirs, when known */
  network?: string | null;
  peerNet?: string | null;
  /** cameras really on: the statistics lag by one sample */
  showUp: boolean;
  showDown: boolean;
  /** the two halves the other phone times; null while it has not said */
  peerSend?: number | null;
  peerRecv?: number | null;
  /** only the total, for whoever wants one number and not two */
  totalOnly?: boolean;
}) {
  const { up, down, hasVideo, voiceSaid, waitSaid, waitShort, path, second, third } = statsParts({
    stats, showUp, showDown, peerSend, peerRecv, totalOnly, battery, peerBattery,
  });

  return (
    <>
      <Text
        style={styles.stats}
        numberOfLines={1}
        // With two videos on the line may not fit: better to shrink it
        // than to see it cut in the middle of a word.
        adjustsFontSizeToFit
        minimumFontScale={0.6}>
        {t('channel.resolutionLabel', { quality: quality.toLowerCase() })}
        {/* The voice's bandwidth goes where there is room: up here in
            the desert of an audio-only line, further down when the
            resolutions have taken the space. */}
        {!hasVideo && voiceSaid ? ` · ${voiceSaid}` : ''}
        {up ? ` · \u2191${up}` : ''}
        {down ? ` · \u2193${down}` : ''}

      </Text>
      {second ? (
        // Like the line above: with the latency at its end it went off
        // the screen, and a line cut in the middle of a number says
        // nothing.
        <Text
          style={styles.stats}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.6}>
          {/* On a relayed road, the leg that carries us to the relay:
              the number that says whether the carrier's NAT has a say. */}
          {path ? t('channel.linkLabel', { path })
            + (stats.path === 'relay' && stats.relayLeg ? ` (${stats.relayLeg})` : '') : ''}
          {hasVideo && voiceSaid ? ` · ${voiceSaid}` : ''}
          {stats.latency != null ? ` · ${t('channel.latency', { ms: stats.latency })}` : ''}
          {!hasVideo && waitSaid ? ` · ${waitSaid}` : ''}
        </Text>
      ) : null}
      {/* With a picture flowing, the waits get a line of their own:
          crowded in with the rest, the type shrank until the one
          number worth reading was the smallest thing on the screen. */}
      {/* The third line: the waits, and - with the video on, the card
          gone and the battery with it - the battery beside them. */}
      {third ? (
        // Batteries and networks as marks, the same as the card's: in
        // words the line shrank until it could not be read.
        <FitRow>
          {waitShort ? (
            <>
              <ClockIcon size={12} color="#c9d2de" />
              <Text style={styles.stats} numberOfLines={1}>{waitShort}</Text>
            </>
          ) : null}
          {battery || network ? (
            <>
              {waitShort ? <Text style={styles.stats}>·</Text> : null}
              <Text style={styles.stats}>{t('channel.you')}</Text>
              <StatusMarks battery={battery} net={network} tone="#c9d2de" />
            </>
          ) : null}
          {peerBattery || peerNet ? (
            <>
              {waitShort || battery || network ? <Text style={styles.stats}>·</Text> : null}
              <Text style={styles.stats}>{t('channel.theOther')}</Text>
              <StatusMarks battery={peerBattery} net={peerNet} tone="#c9d2de" />
            </>
          ) : null}
        </FitRow>
      ) : null}
    </>
  );
}

/**
 * The other person's face when their video is not there.
 *
 * Whoever had not set a name used to see a question mark, which looks
 * like an error. In its place a picture made from the pair: always the
 * same one, so it becomes "them" instead of being a placeholder.
 *
 * The name, if there is one, wins: an initial says more than a drawing.
 */
function PeerFace({ name, avatar, live }: { name: string; avatar: Avatar; live: boolean }) {
  const initial = name.trim().charAt(0).toUpperCase();
  return (
    <View
      style={[
        styles.avatar,
        { backgroundColor: avatar.color + '33', borderColor: avatar.color },
        live && styles.avatarLive,
      ]}>
      {initial
        ? <Text style={styles.avatarText}>{initial}</Text>
        : <Text style={styles.avatarSymbol}>{avatar.symbol}</Text>}
    </View>
  );
}

/** When a round button last acted (Date.now()), for all of them: see TOGETHER_MS. */
const lastCommand = { at: 0 };

/**
 * A round control, and the signature of the touch that pressed it.
 *
 * The journal records every press with the point on the screen and how
 * long the contact lasted, because on a distant phone that is the only
 * way of knowing WHAT reached the app. It serves one precise question:
 * for days exits from the channel have been appearing that nobody
 * pressed, and in the code that line has a single source, a touch on
 * this button. A finger leaves a recognisable signature - slightly
 * different coordinates every time, a contact of tens or hundreds of
 * milliseconds - which a synthetic touch or a ghost of the digitiser
 * do not have. And how long after the last command the touch began,
 * to see the real gaps behind TOGETHER_MS.
 */
function CircleButton(props: {
  /**
   * What the journal calls it: the same word in every language. The
   * label used to stand in for it, and a journal from a phone in
   * Italian said "esci" where one in English said "leave".
   */
  name: string;
  label: string;
  icon: React.ReactNode;
  /** the screen is covered: it is noted beside the touch */
  covered?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  /** how long the finger stays for the long press, if not 350 ms: see VOICE_BOTH_MS */
  longPressMs?: number;
  /** a small corner symbol: used for the audio output in use */
  badge?: (p: { size?: number; color?: string }) => JSX.Element;
  active?: boolean;
  highlight?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** faded, and a press is written down and goes nowhere; the long press still works */
  busy?: boolean;
}) {
  const down = useRef<{ t: number; x: number; y: number } | null>(null);
  const sign = (what: string) => {
    const g = down.current;
    const x = Math.round(g?.x ?? -1);
    const y = Math.round(g?.y ?? -1);
    const held = g ? Date.now() - g.t : -1;
    const gap = g && lastCommand.at ? g.t - lastCommand.at : -1;
    Journal.mark(
      `command:${what} ${x},${y} after ${held}ms covered=${props.covered ? 'yes' : 'no'} gap=${gap}ms`,
    ).catch(() => { /* noop */ });
  };
  /** Acted: the touches of the next TOGETHER_MS belong to this one. */
  const acted = () => { lastCommand.at = Date.now(); };

  return (
    <TouchableOpacity
      style={styles.ctrlItem}
      onPressIn={(e) => {
        down.current = {
          t: Date.now(),
          x: e.nativeEvent.pageX,
          y: e.nativeEvent.pageY,
        };
      }}
      onPress={() => {
        // Shorter than a finger presses: the glass touched by something
        // else - a cover closing, a cheek.
        const g = down.current;
        if (g && Date.now() - g.t < MIN_PRESS_MS) {
          sign(`ignored:too-short:${props.name}`);
          return;
        }
        // The second finger of a hand that came down on two buttons.
        if (g && g.t >= lastCommand.at && g.t - lastCommand.at < TOGETHER_MS) {
          sign(`ignored:too-close:${props.name}`);
          return;
        }
        if (props.busy) {
          sign(`ignored:busy:${props.name}`);
          return;
        }
        sign(props.name);
        acted();
        props.onPress();
      }}
      onLongPress={props.onLongPress
        ? () => { sign(`${props.name}-long`); acted(); props.onLongPress?.(); }
        : undefined}
      delayLongPress={props.longPressMs ?? 350}
      disabled={props.disabled}
      activeOpacity={0.6}>
      {/* The corner symbol lives OUTSIDE the pill, which clips what it
          contains: inside, jutting out, it would be cut in half. The
          box holds the two together. */}
      <View style={styles.circleBox}>
        <View
          style={[
            styles.circle,
            // As on Discord: the icon sits bare on the panel, and takes
            // a background only when the function is off or is to be
            // brought forward.
            props.danger
              ? styles.circleDanger
              : props.highlight
                ? styles.circleHighlight
                : props.active === true
                  ? styles.circleOn
                  : null,
            (props.disabled || props.busy) && styles.circleDisabled,
          ]}>
          {props.icon}
        </View>
        {props.badge ? (
          <View style={[styles.miniBadge, props.disabled && styles.circleDisabled]}>
            <props.badge size={13} color="#e6ebf1" />
          </View>
        ) : null}
      </View>
      <Text style={styles.ctrlLabel}>{props.label}</Text>
    </TouchableOpacity>
  );
}

/**
 * Held down, our voice through their silence: see talkThrough in
 * webrtc.ts. A button that goes away under the finger - their
 * listening back on, the link gone - lets go too: nothing else would,
 * and the microphone would stay open over there for good.
 */
function TalkThroughButton(props: {
  who: string;
  onHold: (on: boolean) => void;
  /**
   * The little cross, inside the pill at its end, past a thin line: beside
   * it, it looked like the cross that closes the controls. Its own touch,
   * not a part of the one held down, with no slop towards the words.
   */
  onHide?: () => void;
  /** the screen covered: the touch is nobody's */
  refuse: () => boolean;
}) {
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  const onHold = useRef(props.onHold);
  onHold.current = props.onHold;
  const hold = (on: boolean) => {
    if (on === heldRef.current) return;
    heldRef.current = on;
    setHeld(on);
    onHold.current(on);
  };
  useEffect(() => () => { if (heldRef.current) onHold.current(false); }, []);
  return (
    <View style={[styles.talkThrough, held && styles.talkThroughHeld]}>
      <Pressable
        style={styles.talkThroughHold}
        onPressIn={() => { if (!props.refuse()) hold(true); }}
        onPressOut={() => hold(false)}>
        <Text style={[styles.talkThroughText, held && styles.talkThroughTextHeld]}
          numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
          {t(held ? 'channel.talkingThrough' : 'channel.holdToTalk', { who: props.who })}
        </Text>
      </Pressable>
      {/* Hidden while held, its room kept: the pill growing narrower
          moved the words under the finger. */}
      {props.onHide ? (
        <>
          <View style={[styles.talkThroughSplit, held && styles.talkThroughGone]} />
          <Pressable
            style={[styles.talkThroughHide, held && styles.talkThroughGone]}
            disabled={held}
            hitSlop={{ top: 8, bottom: 8, right: 8 }}
            onPress={() => { if (!props.refuse()) props.onHide?.(); }}>
            <Text style={styles.talkThroughHideText}>{'\u2715'}</Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0b0e14' },

  card: { alignItems: 'center', paddingHorizontal: 32 },
  /**
   * With the volume scale at the right edge - 72 points, 8 from the
   * edge - the words used to run under it. The room is taken on the
   * right only: taken on both sides too, to stay in the middle of the
   * screen, it left the card a quarter narrower and the lines cut.
   * Face and words sit in the middle of what is left.
   */
  cardClear: { paddingLeft: 16, paddingRight: SCALE_ROOM },
  avatar: {
    width: 108, height: 108, borderRadius: 54,
    alignItems: 'center', justifyContent: 'center', marginBottom: 20, borderWidth: 3,
  },
  /** its own colour stays: inside the channel only the ring changes */
  avatarLive: { borderColor: '#38d16a' },
  avatarText: { color: '#e6ebf1', fontSize: 42, fontWeight: '700' },
  avatarSymbol: { fontSize: 52 },
  /** The height comes from statsLineCount: see there. */
  /**
   * The warning about versions, above the buttons.
   *
   * The colour of the technical warnings, but not their size: this one
   * is read by whoever has asked for nothing, so it is not a footnote.
   */
  versionLine: {
    color: '#e0b341', fontSize: 13, textAlign: 'center',
    marginBottom: 6, paddingHorizontal: 8,
  },
  talkThrough: {
    flexDirection: 'row', alignSelf: 'center', maxWidth: '100%', marginBottom: 8, overflow: 'hidden',
    borderRadius: 22, backgroundColor: '#2b2f36', borderWidth: 1, borderColor: '#2f7cf6',
  },
  talkThroughHold: {
    flexShrink: 1, justifyContent: 'center', paddingVertical: 10, paddingHorizontal: 22,
  },
  /** the thin line between the words and the cross */
  talkThroughSplit: { width: 1, marginVertical: 9, backgroundColor: '#4a5263' },
  talkThroughHide: { width: 42, alignItems: 'center', justifyContent: 'center' },
  talkThroughHideText: { color: '#8892a0', fontSize: 14, fontWeight: '700' },
  talkThroughGone: { opacity: 0 },
  talkThroughHeld: { backgroundColor: '#2f7cf6' },
  talkThroughText: { color: '#e6ebf1', fontSize: 15, fontWeight: '600' },
  talkThroughTextHeld: { color: '#ffffff' },
  heardThroughLine: {
    color: '#7fd4a0', fontSize: 14, textAlign: 'center',
    marginBottom: 6, paddingHorizontal: 8,
  },
  statsBox: { justifyContent: 'center' },
  /**
   * The technical lines have to stay legible even when faded.
   *
   * They used to be a footnote grey: right at full brightness,
   * unreadable as soon as the controls begin to step aside, because
   * fading multiplies what little contrast there was. Now they are a
   * light grey, with a dark shadow under them that sets them apart even
   * when the panel behind has all but gone.
   */
  stats: {
    color: '#c9d2de', fontSize: 11, textAlign: 'center',
    letterSpacing: 0.2, lineHeight: 16,
    textShadowColor: 'rgba(0,0,0,0.9)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },
  /** warning yellow: the one technical line that asks to be read */
  statsWarning: { color: '#e8b33a', fontWeight: '700' },
  avatarGhost: { fontSize: 54, marginBottom: 16 },
  cardTitle: { color: '#e6ebf1', fontSize: 21, fontWeight: '700', textAlign: 'center' },
  cardSub: { color: '#8892a0', fontSize: 15, textAlign: 'center', marginTop: 10, lineHeight: 22 },
  cardOnCall: { color: '#ffb454', fontSize: 14, marginTop: 6, textAlign: 'center' },
  coveredNotice: {
    position: 'absolute', top: 90, left: 24, right: 24, zIndex: 50,
    backgroundColor: '#2a2114', borderColor: '#ffb454', borderWidth: 1, borderRadius: 12,
    padding: 12, alignItems: 'center',
  },
  coveredNoticeText: { color: '#ffd28a', fontSize: 14, textAlign: 'center' },
  bold: { color: '#c9d2de', fontWeight: '700' },
  // Like VideoStage's notice: a pill in the middle, not a band, so
  // that as much of the picture as possible stays visible under it.
  leavingOver: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(11,14,20,0.82)',
    alignItems: 'center', justifyContent: 'center',
    zIndex: 10,
  },
  leavingText: {
    color: '#e6ebf1', fontSize: 16, fontWeight: '600',
  },
  // The loudness scale, on the right, between the top bar and the panel
  // Until the panel is measured, where it used to be; then on the panel,
  // a little shorter than before.
  scale: {
    position: 'absolute', bottom: '31%', height: '42%', width: 72, alignItems: 'center',
  },
  /**
   * The scale over another screen (LevelBubble): on the right edge, as
   * in the channel, on a card of its own - what lies under it is text,
   * not a picture.
   */
  bubble: {
    position: 'absolute', right: 8, top: '24%', height: '46%', width: 88,
    paddingTop: 12, alignItems: 'center',
    borderRadius: 18, backgroundColor: 'rgba(11,14,20,0.94)',
    borderWidth: 1, borderColor: 'rgba(230,235,241,0.12)',
  },
  scaleBox: { flex: 1, alignItems: 'center', width: 72 },
  scaleFigure: { color: '#7cc4ff', fontSize: 19, fontWeight: '800', lineHeight: 22 },
  scaleFigureLine: { marginBottom: 6 },
  scaleUnitInline: { color: '#9fb4c8', fontSize: 12, fontWeight: '700' },
  scaleTrack: { flex: 1, width: 72, alignItems: 'center', marginTop: 2, marginBottom: 20 },
  // The strip: dark ground, white up to the phone's own volume, and
  // Duetto's own share above it in blue. Thirteen points wide, so that the
  // two whites can be told apart at a glance from across a room.
  // The frame is round and holds the pieces, which are square: so two
  // of them meet on a line, and that line falls on the rung.
  stripClip: {
    position: 'absolute', bottom: 0, left: 25, width: 14, borderRadius: 7,
    overflow: 'hidden', backgroundColor: 'rgba(230,235,241,0.14)',
  },
  /** the bottom band, below the phone's lowest step */
  stripBand: {
    position: 'absolute', left: 0, right: 0,
    backgroundColor: 'rgba(11,14,20,0.55)',
  },
  /** what is heard, up to the phone's own volume */
  stripHeard: {
    position: 'absolute', left: 0, right: 0,
    backgroundColor: '#ffffff',
  },
  /** what Duetto adds above the phone's volume: the figure's blue */
  stripBoost: {
    position: 'absolute', left: 0, right: 0,
    backgroundColor: '#7cc4ff',
  },
  /** below the phone's volume, the part given up */
  stripGiven: {
    position: 'absolute', left: 0, right: 0,
    backgroundColor: 'rgba(238,240,235,0.16)',
  },
  stripOut: {
    position: 'absolute', left: 0, right: 0,
    backgroundColor: 'rgba(11,14,20,0.55)',
  },
  rung: {
    position: 'absolute', left: 21, width: 22, height: 1,
    backgroundColor: 'rgba(11,14,20,0.55)',
  },
  /** the rung where the bottom band begins: the phone's lowest step */
  rungBandTop: { left: 19, width: 26, height: 1.5, backgroundColor: 'rgba(11,14,20,0.8)' },
  rungMajor: {
    left: 17, width: 30, height: 2.5, backgroundColor: 'rgba(11,14,20,0.9)',
  },
  // The numbers beside the rungs: they say what the strip means, and
  // that going up doubles while going down halves.
  // Twenty-eight points wide: "100" in bold and "225" broke over two
  // lines in twenty, and a number in two lines reads as two numbers.
  rungText: {
    position: 'absolute', right: 0, width: 28, textAlign: 'left',
    color: '#8a94a3', fontSize: 9.5, fontWeight: '600',
  },
  rungTextMajor: { color: '#e6ebf1', fontSize: 11, fontWeight: '700' },
  phoneMark: { position: 'absolute', left: 4 },
  handle: {
    position: 'absolute', left: 19, width: 26, height: 6, borderRadius: 3,
    backgroundColor: '#ffb454',
    borderWidth: 1, borderColor: 'rgba(11,14,20,0.7)',
  },
  /** the cursor for a moment after a touch that missed it: see pick */
  handleBeckon: { left: 15, width: 34, height: 10, borderRadius: 5 },
  hushButton: {
    width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(30,31,34,0.94)', borderWidth: 1, borderColor: 'rgba(230,235,241,0.2)',
  },
  newsOver: {
    position: 'absolute',
    backgroundColor: 'rgba(20,26,36,0.94)', borderRadius: 14,
    paddingVertical: 12, paddingHorizontal: 16,
    borderWidth: 1, borderColor: '#2f7cf6',
  },
  newsText: { color: '#e6ebf1', fontSize: 14.5, lineHeight: 20 },
  newsDismiss: { color: '#6b7686', fontSize: 12, marginTop: 6 },
  waitOver: {
    position: 'absolute', left: 0, right: 0, top: '42%',
    alignItems: 'center', paddingHorizontal: 24,
  },
  waitOverClear: { paddingLeft: 16, paddingRight: SCALE_ROOM },
  waitText: {
    color: '#e6ebf1', fontSize: 15, textAlign: 'center', lineHeight: 21,
    backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 20,
    paddingVertical: 10, paddingHorizontal: 18, overflow: 'hidden',
  },
  cardTiny: { color: '#4a5462', fontSize: 12, marginTop: 10 },
  cardMark: { marginTop: 12 },
  cardMarkRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  iconWithFigure: { alignItems: 'center', justifyContent: 'center' },
  // the levelled voice's tag, at the output icon's lower right corner
  levelTag: {
    position: 'absolute', right: -8, bottom: -5, borderRadius: 8, padding: 1,
    backgroundColor: '#2a2d33',
  },
  levelTagOnLight: { backgroundColor: ON_LIGHT.background },
  markWithFigure: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  iconFigure: { color: '#e6ebf1', fontSize: 9, fontWeight: '700', lineHeight: 10, marginTop: -1 },
  iconFigureOnLight: { color: '#1e1f22' },
  statsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, height: 16 },
  fitRowBox: { alignSelf: 'stretch', alignItems: 'center', overflow: 'visible' },
  statusMarks: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 6 },
  cardOwn: { marginTop: 14 },
  cardVolume: { color: '#7d8794', fontSize: 13 },
  /** two lines at most, rather than cut or shrunk to nothing */
  cardVolumeWrap: { flexShrink: 1, textAlign: 'center' },
  cardMarkCol: { alignItems: 'center', gap: 4 },

  miniCard: { alignItems: 'center', paddingHorizontal: 10 },
  miniFace: {
    width: 34, height: 34, borderRadius: 17, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center', marginBottom: 6,
  },
  miniSymbol: { color: '#e6ebf1', fontSize: 15, fontWeight: '700' },
  miniText: { color: '#c9d2de', fontSize: 11, fontWeight: '600' },

  topBar: {
    position: 'absolute', top: 14, left: 14, right: 14,
    flexDirection: 'row', alignItems: 'center', gap: 8,
  },
  whoRow: { position: 'absolute', flexDirection: 'row', alignItems: 'center', gap: 8 },
  whoBadge: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 14,
    paddingHorizontal: 10, paddingVertical: 5,
  },
  whoText: { color: '#e6ebf1', fontSize: 12.5, fontWeight: '700' },
  /** the connection's name: it is a name, not a word of the app's */
  badgeName: { fontStyle: 'italic' },
  /** the same name, in the summary in the middle */
  cardName: { fontStyle: 'italic', fontWeight: '400', color: '#9fb4c8' },
  /** the two halves of the level, under the number, with the technical lines */
  sheetMeta: {
    color: '#7d8794', fontSize: 12.5, textAlign: 'center', marginTop: 2,
  },
  /** one's own audio pill: it is there but does not compete with the first */
  whoBadgeAudio: { backgroundColor: 'rgba(0,0,0,0.42)' },
  whoTextFaint: { color: '#9fb4c8', fontSize: 12, fontWeight: '600' },
  /** the percentage beside the output's mark, when the technical lines
   *  are on */
  pillVolume: { color: '#9fb4c8', fontSize: 11, fontWeight: '700' },
  /** they hear us too faintly: the yellow of the warnings */
  volumeQuiet: { color: '#e0b341', fontWeight: '700' },
  /** how loudly they hear us: white, as the marks before it */
  peerVolume: { color: '#e6ebf1' },
  /** their level while they do not listen: what a held button would sound at */
  volumeHeld: { color: '#5d6672' },
  badge: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 18,
  },
  dot: { width: 9, height: 9, borderRadius: 5, marginRight: 7 },
  dotGreen: { backgroundColor: '#38d16a' },
  dotGrey: { backgroundColor: '#6b7686' },
  badgeText: { color: '#e6ebf1', fontSize: 13, fontWeight: '600' },
  spacer: { flex: 1 },
  returnRow: { position: 'absolute' },
  // A button, plainly: boxed, light, the words dark.
  returnPill: {
    backgroundColor: '#e6ebf1', borderRadius: 6,
    borderWidth: 1, borderColor: '#ffffff',
    paddingHorizontal: 12, paddingVertical: 7,
  },
  returnText: { color: '#1e1f22', fontSize: 14 },
  returnName: { fontWeight: '800' },
  gear: {
    width: 36, height: 36, borderRadius: 18,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  gearText: { color: '#e6ebf1', fontSize: 17 },
  version: { color: 'rgba(230,235,241,0.45)', fontSize: 10 },
  miniBadge: {
    position: 'absolute', right: -4, bottom: -4,
    backgroundColor: '#1e1f22', borderRadius: 10, padding: 2,
    borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.45)',
  },
  sheetBack: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'flex-end', padding: 16,
  },
  sheet: {
    backgroundColor: '#151a23', borderRadius: 16, padding: 8, paddingBottom: 16,
    borderWidth: 1, borderColor: '#252c38',
  },
  /** what the menu is: above all the rest, the first thing one reads */
  sheetTitle: {
    color: '#f2f5f9', fontSize: 16, fontWeight: '700',
    paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8,
  },
  /** the space between the two ways out: a finger falling short lands on nothing */
  sheetGap: { height: 28 },
  /** the explanation under a question: read, not touched */
  sheetExplain: {
    color: '#8892a0', fontSize: 13.5, lineHeight: 19,
    paddingHorizontal: 14, paddingBottom: 12,
  },
  /** a way out in a box of its own: the two are told apart at a glance */
  sheetBox: { backgroundColor: '#1e2531', borderWidth: 1, borderColor: '#2f3846' },
  sheetRow: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    paddingHorizontal: 14, paddingVertical: 15, borderRadius: 12,
  },
  enterButton: {
    marginTop: 18, backgroundColor: '#2f7cf6', borderRadius: 12,
    paddingVertical: 14, paddingHorizontal: 34,
  },
  enterButtonText: { color: '#fff', fontSize: 17, fontWeight: '700' },
  enterAlwaysButton: {
    marginTop: 12, paddingVertical: 12, paddingHorizontal: 22, borderRadius: 14,
    borderWidth: 1, borderColor: '#2f7cf6',
  },
  enterAlwaysText: { color: '#2f7cf6', fontSize: 15, fontWeight: '600', textAlign: 'center' },
  doorNote: { color: '#6b7686', fontSize: 12, textAlign: 'center', marginTop: 8, lineHeight: 17 },
  stayBand: {
    position: 'absolute', left: 16, right: 16,
    justifyContent: 'center', alignItems: 'center',
    backgroundColor: '#151a23', borderRadius: 16, borderWidth: 1, borderColor: '#252c38',
    paddingHorizontal: 14,
  },
  sheetIcon: { fontSize: 20 },
  /*
   * No flex: in the column of a choice, `flex: 1` gave the label no
   * height of its own - it was to share out what was left, and nothing
   * was - and only the note under it showed.
   */
  sheetLabel: { color: '#c9d2de', fontSize: 17 },
  /**
   * A label alone in its row. The one above grows to fill what is left
   * (flex: 1) and, with no note under it to give the row a height, it
   * was given none: the buttons stood there empty.
   */
  sheetAnswer: { color: '#c9d2de', fontSize: 17 },
  sheetText: { flex: 1 },
  sheetNote: { color: '#6b7686', fontSize: 12.5, marginTop: 2 },
  sheetBody: { color: '#c9d1dc', fontSize: 14, lineHeight: 20, marginBottom: 10 },
  sheetLabelOn: { color: '#7cc4ff', fontWeight: '700' },
  sheetCheck: { color: '#7cc4ff', fontSize: 18, fontWeight: '700' },
  step: {
    width: 52, height: 44, borderRadius: 12,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#1e2531', borderWidth: 1, borderColor: '#2f3846',
  },
  stepSign: { color: '#e6ebf1', fontSize: 22, fontWeight: '700' },
  levelChoices: { flexDirection: 'row', gap: 8, paddingHorizontal: 14, paddingVertical: 8 },
  levelChoice: {
    flex: 1, height: 44, borderRadius: 12, paddingHorizontal: 4,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#1e2531', borderWidth: 1, borderColor: '#2f3846',
  },
  levelChoiceOn: { backgroundColor: '#2f7cf6', borderColor: '#2f7cf6' },
  levelChoiceText: { color: '#c9d2de', fontSize: 15 },
  levelChoiceTextOn: { color: '#ffffff', fontWeight: '700' },
  stepValue: {
    flex: 1, textAlign: 'center',
    color: '#7cc4ff', fontSize: 19, fontWeight: '800',
  },
  sheetHint: {
    color: '#5a6472', fontSize: 12, paddingHorizontal: 14, paddingTop: 6, lineHeight: 17,
  },

  panel: {
    position: 'absolute', bottom: 8, left: 12, right: 12,
    backgroundColor: 'rgba(30,31,34,0.94)',
    borderRadius: 28,
    paddingTop: 14, paddingBottom: 14, paddingHorizontal: 4,
  },
  controls: {
    flexDirection: 'row', justifyContent: 'space-evenly', alignItems: 'flex-start',
  },
  ctrlItem: { alignItems: 'center', flex: 1 },
  /**
   * Each control's pill.
   *
   * The four corners are declared one by one, and the pill clips what
   * it contains. With `borderRadius` alone the video button showed up
   * square when it was switched on - that one only, and only when on -
   * and on Android that happens: the background is redrawn while the
   * camera opens, and in that redraw the radius is lost. Declaring all
   * four and clipping takes the road that lost it out of the way.
   */
  circleBox: { width: 48, height: 48 },
  circle: {
    width: 48, height: 48,
    borderRadius: 16,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    overflow: 'hidden',
    alignItems: 'center', justifyContent: 'center',
  },
  // Off: a light background, the way Discord shows a muted microphone.
  circleOn: { backgroundColor: 'rgba(255,255,255,0.92)' },
  circleHighlight: { backgroundColor: '#2f7cf6' },
  circleDanger: { backgroundColor: '#da373c' },
  circleDisabled: { opacity: 0.35 },
  circleIcon: { fontSize: 22 },
  ctrlLabel: {
    color: 'rgba(255,255,255,0.72)', marginTop: 6, fontSize: 10, fontWeight: '600',
  },
});
