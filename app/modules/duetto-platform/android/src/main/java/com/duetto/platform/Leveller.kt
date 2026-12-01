/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
package com.duetto.platform

import android.content.Context
import android.media.AudioManager
import android.media.audiofx.DynamicsProcessing
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min

/**
 * The other's voice levelled: the faint raised, the loud brought down,
 * so that it comes out at nearly the same level whoever speaks how.
 *
 * WebRTC's gain control works on the microphone over there, within its
 * limits: somebody walking away from the phone, or speaking low, still
 * arrives faint. Here, on the voice that arrives, Android's own
 * DynamicsProcessing (Android 9 and later): a compressor, with a gate
 * under it that keeps the room's hiss between words from being lifted
 * too, and a limiter at the end.
 *
 * The level chosen with the keys comes AFTER the compressor and the
 * limiter, as the limiter's own gain: put before them, as the track's
 * volume is, the compressor would undo it, and the ceiling would move
 * with the level. So while the leveller works the track plays at 1 and
 * the level is the limiter's gain here (see setGain, and applyGain in
 * webrtc.ts).
 *
 * With the leveller off, the same effect serves the level over the
 * maximum too, with its limiter alone: there the track's gain cut the
 * voice instead of raising it (see `above`).
 *
 * It hangs on WebRTC's AudioTrack, which WebRTC does not show: the app's
 * LevelledAudio reaches it and says when it starts and stops. Where it
 * cannot - another WebRTC, a phone without the effect - the voice plays
 * as before, and the state says why.
 */
object Leveller {

    private const val TAG = "Duetto"

    /**
     * How hard: above `threshold` the voice is brought down by `ratio`,
     * and raised back by `makeup`. One strength only: light and medium
     * were heard to do nothing, and were taken away (1 November).
     *
     * The makeup used to give back, at -18 dB - where WebRTC's gain
     * control puts a voice - just what the ratio took: the voice that
     * arrives there came out where it was, the faint rose, and since
     * hardly anything arrives above that, nothing was heard to come
     * down (31 October, on the POCO). Now the makeup is what leaves a
     * voice at -24 dB where it was: (-24 - threshold) * (1 - 1/ratio).
     * The faint still rise, a voice at -18 comes down three to five dB,
     * a shout ten and more; what is lost in loudness the keys give back.
     */
    private class Strength(
        val threshold: Float, val ratio: Float, val makeup: Float,
        /** the same three for the band over SPLIT_HZ: see below */
        val hiThreshold: Float, val hiRatio: Float, val hiMakeup: Float,
    )

    /*
     * Two bands, not one. A shrill voice is not louder than another: it
     * has more over 2 kHz, where the ear hears most, and a compressor
     * that weighs all the voice together found it at a normal level and
     * let it through as it was (31 October, "voce acuta"). Over SPLIT_HZ
     * a band of its own, held harder: an ordinary voice has some 10 dB
     * less up there than in all, and its makeup leaves it where it was
     * there - (-34 - hiThreshold) * (1 - 1/hiRatio) - so the voice is
     * not made duller; a voice with 10 dB more up there comes down
     * seven to nine.
     *
     * That reckoning failed: with strong, shrill voices came out even
     * louder (1 November). A makeup is added whether the compressor has
     * worked or not, and where a band arrives under its threshold it is
     * only a lift: up there, nearly 9 dB more of the shrill. Now the
     * band over SPLIT_HZ has no makeup, and can only bring down; the
     * body's makeup is smaller, 6 dB, so that a faint voice raised does
     * not turn dull against its own treble.
     *
     * And still too little was heard: -40 and -18 came out at -34 and
     * -24, 22 dB become 10, while 22 should become about 5 and 40 about
     * 10 (Paolo, 1 November). -40 was under the threshold, so only
     * lifted, never pressed. Now the threshold is under the whole voice,
     * -48, at 5 to 1, with the makeup that leaves -24 where it is:
     * (-24 + 48) * (1 - 1/5) = 19.2. -40 comes out at about -27, -18 at
     * -23. The treble the same 10 dB lower, -58, whose makeup so works
     * only on a treble already over its threshold: one that is shrill
     * comes down. The gate moves under it all, at -60 and -70.
     */
    private const val SPLIT_HZ = 2000f

    /** nearly all at one level; the room between words comes up with it */
    private val strength = Strength(-48f, 5f, 19.2f, -58f, 5f, 19.2f)

    private const val KNEE_DB = 10f
    /*
     * How fast it follows the voice. Android's engine works on blocks of
     * about 10 ms, one every 5, and keeps the times it is given.
     *
     * It used to let go in 250 ms, and the gain then rose some 28 dB a
     * second as soon as the voice paused: in half a second's pause the
     * room over there came up 8 to 13 dB, to fall again at the next
     * syllable, and the voice's own accents were squashed to a third -
     * a voice that pumped (Paolo, 1 December). Letting go in a second,
     * the room comes up a dB or two in such a pause, and only in a long
     * silence, slowly, as far as before; three quarters of the accents
     * are left, and a voice at a steady level comes out where it did.
     * The price: after a loud laugh the voice stays lower for a second
     * and more instead of a third.
     *
     * It still grips at once: at 30 ms the first syllable after a
     * silence came out 5 dB over the others. All measured on the
     * computer with Android's own code.
     */
    private const val ATTACK_MS = 2f
    private const val RELEASE_MS = 1000f
    /** under this the room between words, taken down rather than lifted */
    private const val GATE_DB = -60f
    private const val EXPANDER_RATIO = 2f
    /**
     * The ceiling: about 8 dB over where a voice comes out (-22 to -24
     * dB, see strength), before the level the keys choose. At -2 dB it
     * held only what would have broken the sound, and the loud went
     * through; with the level's +12 dB on top it is at -2 again.
     */
    private const val LIMIT_DB = -14f
    /**
     * The ceiling of the limiter alone, AFTER the level (see `above`):
     * where the leveller's own comes out at its loudest, LIMIT_DB with
     * the keys' +12 dB on top.
     */
    private const val CEILING_DB = -2f

    /** What the effect hung on the voice does. */
    private enum class Mode {
        /** the whole leveller: compressor, gate, ceiling */
        LEVEL,
        /** the ceiling alone, for the level over the maximum: see `above` */
        LIMIT,
    }

    /** asked for, in the settings of the connection in use */
    @Volatile private var wanted = false
    /**
     * The level chosen is over the maximum.
     *
     * With the leveller off, the level goes on the track, and over 1 the
     * track's volume is WebRTC's gain on the voice that arrives: WebRTC
     * multiplies it and cuts whatever then goes past full scale, with
     * nothing to hold it. The Edge at +10 dB, the leveller off, came out
     * torn on the POCO (13 November). So over the maximum the effect
     * hangs on all the same with its limiter alone - the compressor and
     * the gate set to do nothing - and the level after it as its gain,
     * as the leveller has it: what goes past the ceiling is brought down
     * instead of cut. At the maximum or under nothing changes: there the
     * track only lowers, and cuts nothing.
     */
    @Volatile private var above = false
    /** the level chosen, as a gain: 1 = as it arrives */
    @Volatile private var gain = 1f
    private var session = 0
    private var channels = 1
    private var dp: DynamicsProcessing? = null
    /** what the effect hung now does */
    private var mode = Mode.LEVEL

    /**
     * "on:frequency:<who wrote it>", "limit:frequency:<who wrote it>"
     * (the limiter alone), "off", "waiting" (no voice playing yet),
     * "failed:why", "limit-failed:why"
     */
    @Volatile var state = "off"
        private set

    /** told every change of state: the module passes it to JavaScript */
    @Volatile var listener: ((String) -> Unit)? = null

    @Synchronized
    fun setWanted(on: Boolean) {
        wanted = on
        apply()
    }

    /** See `above`: JavaScript says it whenever the level changes. */
    @Synchronized
    fun setAbove(on: Boolean) {
        if (on == above) return
        above = on
        apply()
    }

    @Synchronized
    fun setGain(g: Float) {
        gain = g
        retune()
    }

    private fun retune() {
        val d = dp ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return
        try {
            d.setMbcBandAllChannelsTo(0, band(mode))
            d.setMbcBandAllChannelsTo(1, highBand(mode))
            d.setLimiterAllChannelsTo(limiter(mode, gain))
        } catch (e: Exception) {
            Log.w(TAG, "leveller gain: ${e.message}")
        }
    }

    /** WebRTC's AudioTrack has started: see LevelledAudio. */
    @Synchronized
    fun trackStarted(sessionId: Int, channelCount: Int) {
        if (sessionId != session) release()
        session = sessionId
        channels = max(1, channelCount)
        apply()
    }

    /** It started, but could not be reached. */
    @Synchronized
    fun trackUnreachable(why: String) {
        release()
        session = 0
        say(if (wanted) "failed:$why" else "off")
    }

    @Synchronized
    fun trackStopped() {
        release()
        session = 0
        apply()
    }

    /** The leveller if asked; the limiter alone over the maximum; else nothing. */
    private fun wantedMode(): Mode? = when {
        wanted -> Mode.LEVEL
        // where the engine is known to be missing, not even tried
        above && !available.startsWith("no") -> Mode.LIMIT
        else -> null
    }

    private fun apply() {
        val m = wantedMode()
        if (m == null) { release(); say("off"); return }
        // Nobody asks for the limiter alone: where it cannot be, the
        // voice plays as before, and the leveller's states are not used.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            say(if (m == Mode.LEVEL) "failed:android-too-old" else "off")
            return
        }
        if (session == 0) { say(if (m == Mode.LEVEL) "waiting" else "off"); return }
        val d = dp
        if (d != null) {
            // From one to the other the level stays on the effect, where
            // it is: only what works before it changes.
            if (m != mode) { mode = m; retune(); say(working(d)) }
            return
        }
        // Born neutral: until JavaScript hears "on" or "limit" the track
        // still carries the level, and the two would multiply.
        gain = 1f
        mode = m
        create()
    }

    /**
     * The engine that works by frequencies, on blocks of about ten
     * milliseconds: the only one Android has. The other, that follows
     * the voice closer in time, is asked for as a variant, but nowhere
     * made: the moto on Android 13 refused it ("bad parameter value",
     * 25 October), and the POCO on Android 16 took it without making
     * the engine - "FAVOR_TIME_RESOLUTION not available now" in its
     * log, and the voice through untouched, the level too (1 November;
     * see setEngineArchitecture in AOSP's DynamicsProcessingContext).
     * Taken as it was, it explained a leveller that nobody could hear.
     */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun create() {
        try {
            val d = DynamicsProcessing(0, session, config(channels, mode, gain))
            d.enabled = true
            val missing = engineMissing(d, limiter(mode, gain).threshold)
            if (missing != null) {
                try { d.release() } catch (_: Exception) { /* noop */ }
                tellAvailable("no:$missing")
                say(failed(missing))
                return
            }
            dp = d
            say(working(d))
        } catch (e: Exception) {
            Log.w(TAG, "leveller: ${e.message}")
            release()
            say(failed("${e.javaClass.simpleName}(${e.message.orEmpty().take(60)})"))
        }
    }

    /** The state while the effect works: "on" the leveller, "limit" its limiter alone. */
    private fun working(d: DynamicsProcessing) =
        "${if (mode == Mode.LEVEL) "on" else "limit"}:frequency:${maker(d)}"

    private fun failed(why: String) =
        "${if (mode == Mode.LEVEL) "failed" else "limit-failed"}:$why"

    @RequiresApi(Build.VERSION_CODES.P)
    private fun config(channelCount: Int, m: Mode, g: Float): DynamicsProcessing.Config {
        val cfg = DynamicsProcessing.Config.Builder(
            DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
            channelCount, false, 0, true, 2, false, 0, true,
        ).build()
        cfg.setMbcBandAllChannelsTo(0, band(m))
        cfg.setMbcBandAllChannelsTo(1, highBand(m))
        cfg.setLimiterAllChannelsTo(limiter(m, g))
        return cfg
    }

    /*
     * Whether this phone can level at all, known before anybody asks:
     * where it cannot, its choices are not shown (Paolo, 1 November).
     * Tried once per version of the app and of Android, at the start,
     * on a session of its own with nothing playing, and kept. A refusal
     * by an exception may be of the moment, and is tried again at the
     * next start; an engine missing, or an Android too old, is kept.
     */
    /** "" not known yet, "yes", or "no:why" */
    @Volatile var available = ""
        private set
    @Volatile var availableListener: ((String) -> Unit)? = null

    private fun tellAvailable(s: String) {
        if (s.isEmpty() || s == available) return
        available = s
        availableListener?.invoke(s)
    }

    fun probe(context: Context) {
        val ctx = context.applicationContext
        Thread({ probeNow(ctx) }, "duetto-leveller-probe").start()
    }

    private fun probeNow(ctx: Context) {
        try {
            val prefs = ctx.getSharedPreferences("duetto_leveller", Context.MODE_PRIVATE)
            val key = "${Build.FINGERPRINT}|${appVersion(ctx)}="
            val saved = prefs.getString("probe", null)
            if (saved != null && saved.startsWith(key)) {
                tellAvailable(saved.removePrefix(key))
                return
            }
            val result = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) "no:android-too-old"
                else tryOnce(ctx)
            if (result == "yes" || result.startsWith("no:no-engine") || result == "no:android-too-old") {
                prefs.edit().putString("probe", key + result).apply()
            }
            tellAvailable(result)
        } catch (e: Exception) {
            Log.w(TAG, "leveller probe: ${e.message}")
        }
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun tryOnce(ctx: Context): String {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val sid = am.generateAudioSessionId()
        if (sid <= 0) return ""
        var d: DynamicsProcessing? = null
        return try {
            d = DynamicsProcessing(0, sid, config(1, Mode.LEVEL, 1f))
            engineMissing(d, LIMIT_DB)?.let { "no:$it" } ?: "yes"
        } catch (e: Exception) {
            "no:${e.javaClass.simpleName}(${e.message.orEmpty().take(60)})"
        } finally {
            try { d?.release() } catch (_: Exception) { /* noop */ }
        }
    }

    private fun appVersion(ctx: Context): Long = try {
        val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode
        else @Suppress("DEPRECATION") info.versionCode.toLong()
    } catch (_: Exception) { 0L }

    /**
     * Whether the effect really has an engine behind it: the ceiling set
     * is read back. Where Android takes the effect without making the
     * engine - the POCO with the time variant - the reading comes back
     * empty, and the voice would go through untouched with the level
     * lost; then the effect goes and the track carries the level again.
     */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun engineMissing(d: DynamicsProcessing, threshold: Float): String? = try {
        val l = d.getLimiterByChannelIndex(0)
        if (kotlin.math.abs(l.threshold - threshold) > 0.5f) "no-engine" else null
    } catch (e: Exception) {
        "no-engine(${e.javaClass.simpleName})"
    }

    /**
     * Who wrote the effect, for the journal: "aosp" for Android's own,
     * the one measured on the computer; a maker's name otherwise.
     */
    private fun maker(d: DynamicsProcessing): String = try {
        val who = d.descriptor.implementor.orEmpty()
        if (who.contains("Android Open Source")) "aosp"
        else who.replace(Regex("[^A-Za-z0-9]+"), "-").take(24).ifEmpty { "?" }
    } catch (_: Exception) { "?" }

    /** The body of the voice, up to SPLIT_HZ. */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun band(m: Mode): DynamicsProcessing.MbcBand =
        if (m == Mode.LIMIT) still(SPLIT_HZ)
        else DynamicsProcessing.MbcBand(
            true, SPLIT_HZ, ATTACK_MS, RELEASE_MS, strength.ratio, strength.threshold, KNEE_DB,
            GATE_DB, EXPANDER_RATIO, 0f, strength.makeup,
        )

    /** Over SPLIT_HZ, where a shrill voice has its edge: held harder. */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun highBand(m: Mode): DynamicsProcessing.MbcBand =
        if (m == Mode.LIMIT) still(20_000f)
        else DynamicsProcessing.MbcBand(
            true, 20_000f, ATTACK_MS, RELEASE_MS, strength.hiRatio, strength.hiThreshold, KNEE_DB,
            GATE_DB - 10f, EXPANDER_RATIO, 0f, strength.hiMakeup,
        )

    /**
     * A band that leaves the voice as it is, for the limiter alone: 1 to
     * 1 above and below, no gain. Left on rather than turned off, so that
     * it does nothing whatever a phone makes of "off".
     */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun still(cutoff: Float): DynamicsProcessing.MbcBand =
        DynamicsProcessing.MbcBand(true, cutoff, ATTACK_MS, RELEASE_MS, 1f, 0f, 0f, -90f, 1f, 0f, 0f)

    /**
     * The ceiling, with the chosen level after it. The leveller has it
     * at LIMIT_DB before the level; the limiter alone at CEILING_DB after
     * it, wherever the level is: what the level would push past it is
     * brought down. Never over full scale, for a level under 1.
     */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun limiter(m: Mode, g: Float): DynamicsProcessing.Limiter {
        val levelDb = 20f * log10(max(g, 0.001f))
        val threshold = if (m == Mode.LEVEL) LIMIT_DB else min(0f, CEILING_DB - levelDb)
        return DynamicsProcessing.Limiter(true, true, 0, 1f, 60f, 10f, threshold, levelDb)
    }

    private fun release() {
        val d = dp ?: return
        dp = null
        try { d.release() } catch (_: Exception) { /* noop */ }
    }

    private fun say(s: String) {
        if (s == state) return
        state = s
        listener?.invoke(s)
    }
}
