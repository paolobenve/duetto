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

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Display
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * The consumption journal: a line now and then, to understand later.
 *
 * WHY IT DOES NOT MEASURE THE OTHER APPS
 * An app cannot know how much battery the others use: Android keeps that
 * account and shows it only in its own "Battery" screen, or through
 * `adb shell dumpsys batterystats`. What gets recorded here is what can
 * really be known:
 *
 *  - how far the phone's battery goes down (everybody's, not just ours);
 *  - which state Duetto was in at that moment;
 *  - how much Duetto used of its own: CPU time and bytes exchanged.
 *
 * Lined up, those three answer the question that matters: whether the
 * phone drains faster while Duetto is in the channel, and by how much.
 * The screen being on is noted because it uses more than all the rest:
 * without that column the numbers would tell a lie.
 *
 * The file sits in a folder that can be read over adb without any
 * special permission:
 *   /sdcard/Android/data/com.duetto/files/journal/mine.log
 */
object Journal {

    private const val TAG = "Duetto"
    const val FOLDER = "journal"
    private const val SENT_FILE = "journal_sent_file"
    private const val SENT_LINES = "journal_sent_lines"

    /**
     * One file a day, tab-separated, the first row the names of the
     * columns. The day turns at three in the morning: a row written at
     * two belongs to the evening before. Nothing rotates: the file of
     * the day is made when its first row comes, header included.
     */
    private const val DAY_TURNS_AT_MS = 3L * 3600L * 1000L
    private val dayFormat = SimpleDateFormat("yyyy-MM-dd", Locale.US)
    val COLUMNS = listOf(
        "time", "pair", "why", "state", "batt", "charge", "dcharge", "current", "charging",
        "screen", "screenOn", "system", "audio", "volVoice", "level", "volMedia", "speaker",
        "voiceKeys", "mic", "peerMic", "peerVideo", "net", "min", "cpu", "rx", "tx",
        "phone", "android", "battery",
        "cause", "was", "status", "pss", "rss", "description",
        // what the road loses: see road()
        "loss", "peerLoss", "jitter", "rtt", "vLoss", "vPeerLoss",
        // how loud the voice is, going out and coming in: see voice()
        "micLevel", "rxLevel",
        // the picture, going out and coming in, and what holds it: see video()
        "vOut", "vIn", "bwe", "vLimit", "vCap",
        // the voice's bitrate, out (sent/aimed at) and in: see voice().
        // Last, so that a day's file begun by an older build keeps its
        // columns where its header says.
        "aOut", "aIn",
        // the voice's packets a second, out and in: see voice(). Last
        // for the same reason.
        "aPktOut", "aPktIn",
    )
    val HEADER = COLUMNS.joinToString("\t")
    fun day(now: Long): String = dayFormat.format(Date(now - DAY_TURNS_AT_MS))
    /** a value on one row: no tab and no newline, whatever it was */
    private fun cell(v: Any?): String =
        v?.toString()?.replace('\t', ' ')?.replace('\n', ' ')?.replace('\r', ' ') ?: ""
    private fun row(values: Map<String, Any?>): String =
        COLUMNS.joinToString("\t") { cell(values[it]) } + "\n"
    /** appends a row, writing the header first when the file is new */
    private fun appendRow(file: File, line: String) {
        if (!file.exists() || file.length() == 0L) {
            file.writeText(HEADER + "\n")
            // A day begun: the days past the keeping go, once a day.
            file.parentFile?.let { prune(it) }
        }
        file.appendText(line)
    }

    /**
     * How many days the journal keeps.
     *
     * It says when the two talked, from where, on which network - the
     * other side's too - and nothing stopped it growing for ever. A
     * month is as far back as a question about a fault goes; a report
     * sends three days.
     */
    const val KEEP_DAYS = 30
    private const val DAY_MS = 86_400_000L
    private val datedName = Regex("-(\\d{4}-\\d{2}-\\d{2})\\.(csv|log)$")

    /** The files of the days past [KEEP_DAYS], ours and the other side's, gone. */
    private fun prune(dir: File) {
        try {
            val now = System.currentTimeMillis()
            val oldest = day(now - KEEP_DAYS * DAY_MS)
            for (f in dir.listFiles() ?: return) {
                val d = datedName.find(f.name)?.groupValues?.get(1)
                // One with no day in its name, from an older build: by its age.
                val old = if (d != null) d < oldest else now - f.lastModified() > KEEP_DAYS * DAY_MS
                if (old) f.delete()
            }
        } catch (e: Exception) {
            Log.w(TAG, "journal: old days not cleared: ${e.message}")
        }
    }

    /**
     * The journal emptied: every file of it, ours and the other side's,
     * where it lives and where it lived before, and where its sending to
     * the other phone had got to. What the old phone does at the end of
     * a hand-over (device.ts, emptyThisPhone): the journal says when the
     * two talked and from where, and that phone is on its way to
     * somebody else.
     */
    @Synchronized
    fun forget(ctx: Context) {
        val places = listOfNotNull(
            File(ctx.filesDir, FOLDER),
            ctx.getExternalFilesDir(null)?.let { File(it, FOLDER) },
        )
        for (dir in places) {
            try {
                dir.listFiles()?.forEach { it.delete() }
            } catch (e: Exception) {
                Log.w(TAG, "journal: not all of it emptied: ${e.message}")
            }
        }
        ctx.getSharedPreferences(BootReceiver.PREFS, Context.MODE_PRIVATE).edit()
            .remove(SENT_FILE).remove(SENT_LINES).apply()
    }

    /** The last death already written down: the others are old news. */
    const val LAST_DEATH = "last_recorded_death"

    private val format = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)

    /**
     * Whether the five-minute sampling is wanted.
     *
     * It is the periodic line - battery counters, CPU, bytes - and it
     * belongs to diagnostics: it is written to be read afterwards, by
     * somebody looking for a reason. With diagnostics off it does not
     * get written, and the journal keeps only the lines that tell a
     * story: a death, a coming or going, a change of network. Those cost
     * nothing and are what a report is worth reading with.
     *
     * JS says so as soon as it has read the settings; before that we do
     * not sample, which is the quiet choice.
     */
    @Volatile
    var sampling = false

    /** The state JS tells us about: waiting, channel, video. */
    @Volatile private var state: String = "start"

    /**
     * Whether the volume keys have been pointed at the voice stream.
     *
     * On some phones those keys have no effect on the other voice, and
     * that was found out once, looking at the phone in hand. With the
     * phone far away there is no way to look: either the journal tells
     * the story, or it is the word of whoever uses it against the guess
     * of whoever reads the code.
     */
    @Volatile private var voiceKeys = false
    /** the connection in use, on every row: a piece of its id, as its files say it */
    @Volatile private var pair: String = ""
    fun pair(name: String) { pair = name }

    /**
     * The level really heard, in percent: the product of the system's
     * call volume and the app's own gain. The line already carried the
     * system half (volVoice) - and a journal read the morning after
     * showed 12/12 while the person had been listening at 46%, with
     * nobody able to say from the file alone how loud it really was.
     * 0 with the listening off, as the other side is told.
     * -1 = the app has not said yet, and nothing is written.
     */
    @Volatile private var heardLevel = -1

    fun level(percent: Int) { heardLevel = percent }

    fun voiceKeys(active: Boolean) {
        voiceKeys = active
    }

    /**
     * How much of the last interval went by with the screen on.
     *
     * It is the most important thing to know in order to read the rest:
     * the screen uses more than anything else, and five minutes with the
     * screen on cost by themselves far more than Duetto can cost in an
     * hour. Without this number one would end up charging the app with
     * what was used by whoever was looking at the phone.
     *
     * Looking at the screen at the instant of the sample is not enough:
     * in five minutes it may have gone on and off. Here it adds up.
     */
    private var msScreenOn = 0L
    private var screenOnSince = 0L

    /** The counters of the last line, to write the differences. */
    private var lastCpuMs = 0L
    private var lastRx = 0L
    private var lastTx = 0L
    private var lastCharge = 0
    private var lastMoment = 0L

    fun state(newState: String) {
        state = newState
    }

    /**
     * Who has the microphone open and who the camera, on both phones.
     *
     * The journal used to write only the changes, and a microphone left
     * open from the moment one entered left no line at all: reading a
     * day afterwards, its band was empty where it should have been full.
     * These four go on every line, so any stretch can be measured.
     */
    @Volatile private var mic = ""
    @Volatile private var peerMic = ""
    @Volatile private var peerVideo = ""
    fun using(micOn: Boolean, peerMicOn: Boolean, peerVideoOn: Boolean) {
        mic = if (micOn) "on" else "off"
        peerMic = if (peerMicOn) "on" else "off"
        peerVideo = if (peerVideoOn) "on" else "off"
    }

    /**
     * What the road loses, as the last measurement had it.
     *
     * Packets lost coming in, as this phone counts them, in per cent
     * over the last interval; lost going out, as the other side reports
     * them; the jitter of what arrives and the round trip of the media,
     * in milliseconds; audio first, then the video's two losses. Six
     * columns, on every line, empty while nothing flows: numbers in
     * cells, not words in the "why" column, so that a day can be drawn.
     */
    @Volatile private var loss = ""
    @Volatile private var peerLoss = ""
    @Volatile private var jitter = ""
    @Volatile private var rtt = ""
    @Volatile private var vLoss = ""
    @Volatile private var vPeerLoss = ""
    @Volatile private var micLevel = ""
    @Volatile private var rxLevel = ""
    @Volatile private var aOut = ""
    @Volatile private var aIn = ""
    @Volatile private var aPktOut = ""
    @Volatile private var aPktIn = ""
    @Volatile private var vOut = ""
    @Volatile private var vIn = ""
    @Volatile private var bwe = ""
    @Volatile private var vLimit = ""
    @Volatile private var vCap = ""

    /**
     * How loud the voice is, in dBFS averaged over the last stretch: our
     * microphone's, going out, and the other's, coming in. Asked for when
     * one side heard the other too low: from these two, a voice sent low
     * is told from a voice played low.
     *
     * With them, the voice's bitrate in kbit/s, the payload alone: going
     * out, beside what the encoder aims at ("23k/64k"), and coming in.
     * Asked for when a tester heard the voice too compressed: the
     * ceiling of "Richer voice" is a limit, and only these say what Opus
     * really sends.
     *
     * And the packets a second, out and in: seventeen is sixty
     * milliseconds of voice each, fifty is twenty. The bitrate is the
     * same either way, and short packets asked for during a call once
     * changed nothing without anyone seeing it.
     */
    fun voice(mic: String, rx: String, out: String, inn: String, pktOut: String, pktIn: String) {
        micLevel = mic; rxLevel = rx; aOut = out; aIn = inn; aPktOut = pktOut; aPktIn = pktIn
    }

    /**
     * The picture: what goes out (size, frames, kbit/s), what comes in,
     * the bandwidth WebRTC thinks there is towards the other phone, what
     * holds the encoder back, and our balancing ceiling, if any. Asked
     * for when, after a change of network, the Edge went on sending a
     * stamp over a clean wifi until the channel was entered again.
     */
    fun video(out: String, inn: String, bwe: String, limit: String, cap: String) {
        vOut = out; vIn = inn; this.bwe = bwe; vLimit = limit; vCap = cap
    }

    fun road(loss: String, peerLoss: String, jitter: String, rtt: String,
             vLoss: String, vPeerLoss: String) {
        this.loss = loss; this.peerLoss = peerLoss; this.jitter = jitter; this.rtt = rtt
        this.vLoss = vLoss; this.vPeerLoss = vPeerLoss
    }

    /**
     * Who keeps the time between one line and the next.
     *
     * The lines do not come only from the periodic wait: a change of
     * state or the charger being plugged in makes one get written at
     * once. If the wait went on by itself, the next line could fall a
     * few seconds later, and a window of a few seconds on the battery
     * counter measures nothing: it only says noise.
     *
     * So every line written - wherever it comes from - starts the wait
     * over again. The one who keeps it is the service, the only one
     * living long enough to be able to.
     */
    @Volatile private var reschedule: (() -> Unit)? = null

    /**
     * When the last periodic line was written.
     *
     * Every line used to push the wait five minutes further, and in an
     * hour of lines written one a second - a phone bouncing in and out
     * of a room - not one periodic line was written: the battery, the
     * traffic and the network went unrecorded exactly when they were
     * worth recording. Now an event line puts the wait back only as far
     * as five minutes from the last periodic one.
     */
    @Volatile private var lastPeriodic = 0L

    /** How long until the next periodic line is due. */
    fun msToNextPeriodic(interval: Long): Long {
        if (lastPeriodic == 0L) return interval
        val left = lastPeriodic + interval - System.currentTimeMillis()
        return if (left < 0) 0 else left
    }

    fun onWrite(f: (() -> Unit)?) {
        reschedule = f
    }

    /** To be called when the screen goes on or off. */
    @Synchronized
    fun screenChanged(on: Boolean) {
        val now = System.currentTimeMillis()
        if (on) {
            if (screenOnSince == 0L) screenOnSince = now
        } else if (screenOnSince != 0L) {
            msScreenOn += now - screenOnSince
            screenOnSince = 0L
        }
    }

    /**
     * Where the journal lives.
     *
     * From Android 11 in the app's folder on the shared storage,
     * Android/data/com.duetto: no other app may read it there, and adb
     * reaches it - how the journal of a phone at hand is read. Before 11
     * any app with the storage permission reads that folder, and the
     * journal says when the two talked, and from where: there it lives
     * among the app's private files, and what was written outside before
     * is moved in, once.
     */
    private fun folder(ctx: Context): File? {
        val inside = File(ctx.filesDir, FOLDER)
        val dir = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ctx.getExternalFilesDir(null)?.let { File(it, FOLDER) } ?: inside
        } else {
            moveInside(ctx, inside)
            inside
        }
        return if (dir.exists() || dir.mkdirs()) dir else null
    }

    @Volatile private var movedInside = false

    /** The files written outside before, moved among the private ones: see folder. */
    private fun moveInside(ctx: Context, inside: File) {
        if (movedInside) return
        movedInside = true
        try {
            val outside = ctx.getExternalFilesDir(null)?.let { File(it, FOLDER) } ?: return
            val files = outside.listFiles() ?: return
            if (files.isNotEmpty() && !inside.exists()) inside.mkdirs()
            for (f in files) {
                val to = File(inside, f.name)
                if (!to.exists()) {
                    f.copyTo(to)
                } else {
                    // The same day on both sides: its rows after ours,
                    // the column names only once.
                    to.appendText(f.readLines().drop(1).joinToString("") { it + "\n" })
                }
                f.delete()
            }
            outside.delete()
        } catch (_: Exception) {
            // What could not be moved stays where it was, and is tried
            // again at the next start.
        }
    }

    /** today's file of our own rows */
    fun myFile(ctx: Context, now: Long = System.currentTimeMillis()): File? =
        folder(ctx)?.let { File(it, "mine-${day(now)}.csv") }
    /**
     * The journal's files of the last `days` days - ours and the other
     * side's, dated ones only - newest first. What is handed out or
     * attached to a report.
     */
    fun recentFiles(ctx: Context, days: Int): List<File> {
        val dir = folder(ctx) ?: return emptyList()
        val since = day(System.currentTimeMillis() - days.coerceAtLeast(1) * 86400000L)
        val dated = Regex("^(mine|other.*)-(\\d{4}-\\d{2}-\\d{2})\\.(csv|log)$")
        return dir.listFiles()?.filter { f ->
            val m = dated.find(f.name) ?: return@filter false
            m.groupValues[2] >= since && f.length() > 0
        }?.sortedByDescending { it.name } ?: emptyList()
    }
    /** our files, oldest first */
    fun myFiles(ctx: Context): List<File> =
        folder(ctx)?.listFiles { f -> f.name.startsWith("mine-") && f.name.endsWith(".csv") }
            ?.sortedBy { it.name } ?: emptyList()

    /**
     * The journal that arrives from the other side, one per connection.
     *
     * With more than one connection set up, putting everything in a
     * single file would mean mixing the consumption of different phones
     * into one column of lines that all look alike: unreadable, and with
     * no way of telling them apart afterwards, because the lines do not
     * say whose they are.
     *
     * The name carries the connection's label and a piece of its
     * fingerprint: readable by whoever downloads the files, and different
     * for every pair even when the labels look alike.
     */
    /**
     * Today's file of the other side's rows. `who` is the pair's id,
     * never its name: a connection renamed must not start a new file.
     * Rows from an older app come without tabs and go to a .log file
     * of their own, the old shape kept apart from the new.
     */
    fun otherFile(ctx: Context, who: String = "", csv: Boolean = true): File? {
        val folder = folder(ctx) ?: return null
        val clean = who.lowercase()
            .map { if (it.isLetterOrDigit() || it == '-') it else '-' }
            .joinToString("")
            .trim('-')
            .take(40)
        val stem = if (clean.isEmpty()) "other" else "other-$clean"
        return File(folder, "$stem-${day(System.currentTimeMillis())}." + (if (csv) "csv" else "log"))
    }

    /** Percentage, charge left in microamp-hours, current right now. */
    private fun battery(ctx: Context): Triple<Int, Int, Int> {
        val bm = ctx.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val percent = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        val charge = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER) ?: -1
        // The sign is not the same across makers: we look at the absolute
        // value and say separately whether it is charging.
        val current = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW) ?: 0
        return Triple(percent, charge, current)
    }

    private fun charging(ctx: Context): Boolean {
        val status = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            ?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        return status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
    }

    private fun network(ctx: Context): String {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return "?"
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return "none"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
            else -> "other"
        }
    }

    /**
     * The screen is really ON.
     *
     * PowerManager.isInteractive is not asked, because here it lied: the
     * documentation itself warns that the name talks about the screen
     * "for historical reasons" but describes the phone's interactive
     * state. During a conversation the proximity sensor turns the display
     * off while leaving the phone interactive, and so the other side's
     * journal told a whole night of "screen on" while drawing 18 mA - a
     * tenth of what a real display drinks. And on the wrong line one then
     * builds the wrong guesses: "somebody touched the screen".
     *
     * The display is asked of the DisplayManager, which tells on, off and
     * dozing (the always-on clock) apart. If it does not answer we fall
     * back on the old indicator, which is better than nothing.
     */
    private fun screenOn(ctx: Context): Boolean {
        try {
            val dm = ctx.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
            val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
            if (display != null) return display.state == Display.STATE_ON
        } catch (_: Exception) { /* fall back */ }
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isInteractive
    }

    /**
     * The phone was dozing, or in battery saver.
     *
     * These are the two states in which Android cuts everybody's
     * background work: an interval spent dozing is not comparable with
     * one spent awake, and without knowing it one would end up charging
     * the app with a difference that belongs to the system.
     */
    private fun dozing(ctx: Context): String {
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return "?"
        val idle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) pm.isDeviceIdleMode else false
        val saver = pm.isPowerSaveMode
        return when {
            idle && saver -> "doze+saver"
            idle -> "doze"
            saver -> "saver"
            else -> "no"
        }
    }

    /**
     * Closes the screen's account and gives it back in seconds.
     *
     * It has to be called while the line is being written: what has piled
     * up belongs to the interval ending now, and the next one starts from
     * zero.
     */
    private fun screenSeconds(ctx: Context): Long {
        val now = System.currentTimeMillis()
        // If the screen is on now, the piece under way counts for this
        // interval and the next one starts from this moment.
        if (screenOn(ctx)) {
            if (screenOnSince == 0L) screenOnSince = now
            msScreenOn += now - screenOnSince
            screenOnSince = now
        }
        val seconds = msScreenOn / 1000
        msScreenOn = 0
        return seconds
    }

    /**
     * Writes one line.
     *
     * Our own counters (CPU, bytes) are totals since the process started:
     * what matters is how much they have grown since the last line, so
     * the differences get written. On the first line, or after the
     * process restarts, there is no difference to show and a dash is put
     * down instead of an invented number.
     */
    @Synchronized
    fun sample(ctx: Context, why: String = "periodic") {
        try {
            val now = System.currentTimeMillis()
            val file = myFile(ctx, now) ?: return
            val (percent, charge, current) = battery(ctx)
            val cpuMs = Process.getElapsedCpuTime()
            val uid = Process.myUid()
            val rx = TrafficStats.getUidRxBytes(uid).coerceAtLeast(0)
            val tx = TrafficStats.getUidTxBytes(uid).coerceAtLeast(0)

            val minutes = if (lastMoment == 0L) -1.0
                else (now - lastMoment) / 60000.0
            val dCharge = if (lastCharge == 0 || charge <= 0) Int.MIN_VALUE
                else charge - lastCharge
            val dCpu = if (lastCpuMs == 0L || cpuMs < lastCpuMs) -1L else cpuMs - lastCpuMs
            val dRx = if (lastRx == 0L || rx < lastRx) -1L else rx - lastRx
            val dTx = if (lastTx == 0L || tx < lastTx) -1L else tx - lastTx

            val values = HashMap<String, Any?>()
            values["time"] = format.format(Date(now))
            values["pair"] = pair
            values["why"] = why
            // Which phone this is, on the start row only: the first
            // question over somebody else's journal is "which phone",
            // and repeating it on every row would be the same word a
            // hundred times.
            if (why == "start") {
                values["phone"] = phoneName()
                values["android"] = Build.VERSION.RELEASE
                // Whether the phone has promised not to get in the way:
                // the only restriction that can be read from code.
                values["battery"] =
                    if (StartupHelper.isIgnoringBatteryOptimizations(ctx)) "unrestricted"
                    else "optimised"
            }
            values["state"] = state
            values["batt"] = percent
            values["charge"] = charge
            if (dCharge != Int.MIN_VALUE) values["dcharge"] = dCharge
            values["current"] = current / 1000
            values["charging"] = if (charging(ctx)) "yes" else "no"
            values["screen"] = if (screenOn(ctx)) "on" else "off"
            // Seconds of the interval just closed spent with the screen
            // on: the key to telling what is ours from what belongs to
            // whoever was using the phone.
            values["screenOn"] = screenSeconds(ctx)
            values["system"] = dozing(ctx)
            // The sound: mode, voice volume, whether the keys command it.
            values["audio"] = audioMode(ctx)
            values["volVoice"] = voiceVolume(ctx)
            if (heardLevel >= 0) values["level"] = heardLevel
            values["volMedia"] = mediaVolume(ctx)
            values["speaker"] = if (speakerphone(ctx)) "yes" else "no"
            values["voiceKeys"] = if (voiceKeys) "yes" else "no"
            values["mic"] = mic
            values["peerMic"] = peerMic
            values["peerVideo"] = peerVideo
            values["loss"] = loss
            values["peerLoss"] = peerLoss
            values["jitter"] = jitter
            values["rtt"] = rtt
            values["vLoss"] = vLoss
            values["vPeerLoss"] = vPeerLoss
            values["micLevel"] = micLevel
            values["rxLevel"] = rxLevel
            values["aOut"] = aOut
            values["aIn"] = aIn
            values["aPktOut"] = aPktOut
            values["aPktIn"] = aPktIn
            values["vOut"] = vOut
            values["vIn"] = vIn
            values["bwe"] = bwe
            values["vLimit"] = vLimit
            values["vCap"] = vCap
            values["net"] = network(ctx)
            if (minutes >= 0) values["min"] = String.format(Locale.US, "%.1f", minutes)
            if (dCpu >= 0) values["cpu"] = dCpu / 1000
            if (dRx >= 0) values["rx"] = dRx / 1024
            if (dTx >= 0) values["tx"] = dTx / 1024
            appendRow(file, row(values))

            if (why == "periodic" || why == "start" || why == "sampling-on") lastPeriodic = now
            lastMoment = now
            lastCharge = charge
            lastCpuMs = cpuMs
            lastRx = rx
            lastTx = tx

            // The next periodic line starts from now, not from when it
            // had been scheduled.
            reschedule?.invoke()
        } catch (e: Exception) {
            Log.w(TAG, "journal: could not write: ${e.message}")
        }
    }

    /**
     * The phone switched on: when, and why, as Android tells it.
     *
     * On 10 October the edge went silent at 10:57 and Duetto came back by
     * itself at 11:00, with no death of its own to tell: the phone had
     * restarted on its own, and the journal could say neither when nor
     * why. Once per switch-on, at the service's start: the moment from
     * the phone's uptime, and the reason from Android's own properties
     * where an app may read them - a panic, a watchdog, the heat, a
     * restart asked for - "?" where it may not.
     */
    fun recordBoot(ctx: Context) {
        try {
            val up = SystemClock.elapsedRealtime()
            val bootAt = System.currentTimeMillis() - up
            val prefs = ctx.getSharedPreferences(BOOT_PREFS, Context.MODE_PRIVATE)
            // The same switch-on reads a few milliseconds apart each time.
            if (Math.abs(prefs.getLong(KEY_BOOT_AT, 0L) - bootAt) < 60_000L) return
            prefs.edit().putLong(KEY_BOOT_AT, bootAt).apply()
            val at = SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(Date(bootAt))
            val why = bootReason().replace(Regex("[\\t\\r\\n]+"), " ").take(80).ifEmpty { "?" }
            sample(ctx, "phone-booted:$at:$why:up-${up / 1000}s")
        } catch (e: Exception) {
            Log.w(TAG, "journal: cannot tell the switch-on: ${e.message}")
        }
    }

    private fun bootReason(): String {
        for (key in listOf("sys.boot.reason", "ro.boot.bootreason", "persist.sys.boot.reason")) {
            val v = property(key)
            if (v.isNotEmpty()) return v
        }
        return ""
    }

    /** One of Android's properties, if an app is let read it; empty if not. */
    private fun property(key: String): String {
        try {
            val c = Class.forName("android.os.SystemProperties")
            val v = c.getMethod("get", String::class.java).invoke(null, key) as? String
            if (!v.isNullOrBlank()) return v.trim()
        } catch (_: Throwable) { /* not let */ }
        return try {
            val p = Runtime.getRuntime().exec(arrayOf("getprop", key))
            val out = p.inputStream.bufferedReader().use { it.readText() }.trim()
            p.waitFor()
            out
        } catch (_: Throwable) {
            ""
        }
    }

    private const val BOOT_PREFS = "duetto_boot"
    private const val KEY_BOOT_AT = "boot_at"

    /**
     * What Android grants Duetto, against the last time: a row for each
     * change.
     *
     * Android closes an app it takes a permission from, and the journal
     * said only "permissions-changed": on 21 October the edge was put out
     * of the channel that way, and nobody could tell which permission,
     * nor whether a person or the phone itself had taken it. A
     * revocation kills the process, so the next start of a service is
     * where it shows. The first time the list is only kept; a
     * permission the app no longer asks for is let go in silence.
     */
    fun recordPermissions(ctx: Context) {
        try {
            val now = permissions(ctx)
            val joined = now.entries.joinToString(",") { "${it.key}=${if (it.value) 1 else 0}" }
            val prefs = ctx.getSharedPreferences(PERM_PREFS, Context.MODE_PRIVATE)
            val before = prefs.getString(KEY_PERMS, null)
            if (before == joined) return
            prefs.edit().putString(KEY_PERMS, joined).apply()
            if (before == null) return
            val was = before.split(',').mapNotNull { p ->
                val kv = p.split('=')
                if (kv.size == 2) kv[0] to (kv[1] == "1") else null
            }.toMap()
            for ((name, on) in now) {
                val old = was[name]
                if (old == on) continue
                val from = when (old) { null -> "new"; true -> "granted"; false -> "denied" }
                sample(ctx, "perm-changed:$name:$from>${if (on) "granted" else "denied"}")
            }
        } catch (e: Exception) {
            Log.w(TAG, "journal: cannot compare the permissions: ${e.message}")
        }
    }

    /**
     * The permissions the app asks for, without "android.permission.",
     * and beside them the grants that are switches in the settings rather
     * than permissions: the battery, the notifications, the notification
     * access, the removal of permissions from apps left unused, the
     * background.
     */
    private fun permissions(ctx: Context): Map<String, Boolean> {
        val out = sortedMapOf<String, Boolean>()
        val pm = ctx.packageManager
        @Suppress("DEPRECATION")
        val info = pm.getPackageInfo(ctx.packageName, PackageManager.GET_PERMISSIONS)
        val names = info.requestedPermissions ?: emptyArray()
        val flags = info.requestedPermissionsFlags ?: IntArray(0)
        for (i in names.indices) {
            val granted = (flags.getOrElse(i) { 0 } and PackageInfo.REQUESTED_PERMISSION_GRANTED) != 0
            out[names[i].removePrefix("android.permission.")] = granted
        }
        ctx.getSystemService(PowerManager::class.java)?.let {
            out["battery-unrestricted"] = it.isIgnoringBatteryOptimizations(ctx.packageName)
        }
        out["notifications"] = NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        out["notification-access"] = OtherSounds.allowed(ctx)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            out["kept-if-unused"] = pm.isAutoRevokeWhitelisted
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            ctx.getSystemService(ActivityManager::class.java)?.let {
                out["background-unrestricted"] = !it.isBackgroundRestricted
            }
        }
        return out
    }

    private const val PERM_PREFS = "duetto_permissions"
    private const val KEY_PERMS = "granted"

    /**
     * Why the process died, last time.
     *
     * It is the question no log could answer: the app "is gone" and
     * nobody knows whether the owner of the phone closed it, whether
     * memory ran out, whether it crashed or whether it was the maker's
     * battery manager. Android has the answer - `getHistoricalProcess
     * ExitReasons`, from Android 11 - and tells nobody until it is
     * asked.
     *
     * It is asked at start-up, when the deaths to tell about are the ones
     * from before, and it ends up in the journal: which means it ends up
     * on the OTHER phone too, since the journals get exchanged. An app
     * that disappears from somebody else's phone, with no cable and with
     * nothing one can ask them, otherwise stays a mystery.
     *
     * `description` is the most precious field: that is where makers
     * write things like "stop com.duetto due to ...", and it is the only
     * way to tell a death by memory apart from a decision of the battery
     * manager, which to Android looks like "other".
     */
    fun recordExits(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        try {
            val am = ctx.getSystemService(ActivityManager::class.java) ?: return
            val exits = am.getHistoricalProcessExitReasons(ctx.packageName, 0, 10)
            if (exits.isEmpty()) return

            val prefs = ctx.getSharedPreferences(BootReceiver.PREFS, Context.MODE_PRIVATE)
            recordCrashTraces(ctx, exits)
            val already = prefs.getLong(LAST_DEATH, 0L)
            // From the oldest to the most recent, so that in the journal
            // they stay in order of time like everything else.
            val fresh = exits.filter { it.timestamp > already }.sortedBy { it.timestamp }
            if (fresh.isEmpty()) return

            for (u in fresh) {
                // A death goes on the row of the day it happened.
                val file = myFile(ctx, u.timestamp) ?: continue
                val values = HashMap<String, Any?>()
                values["time"] = format.format(Date(u.timestamp))
                values["pair"] = pair
                values["why"] = "death"
                values["cause"] = cause(u.reason)
                values["was"] = importance(u.importance)
                if (u.status != 0) values["status"] = u.status
                if (u.pss > 0) values["pss"] = u.pss
                if (u.rss > 0) values["rss"] = u.rss
                u.description?.let { values["description"] = it }
                appendRow(file, row(values))
            }
            prefs.edit().putLong(LAST_DEATH, fresh.last().timestamp).apply()
        } catch (e: Exception) {
            Log.w(TAG, "journal: could not read the exits: ${e.message}")
        }
    }

    /** The last native crash whose report is already in the journal. */
    private const val LAST_TRACE = "last_recorded_crash_trace"

    /**
     * Where each native crash happened, from Android's report: see
     * CrashTrace. Its own mark, apart from the deaths': the crashes from
     * before this was written, still in Android's list, are told once
     * too. On today's row, now, with the time of the death in front: the
     * journal goes to the other phone a row at a time from the last one
     * sent, and a row slipped into an older day would never leave.
     */
    private fun recordCrashTraces(ctx: Context, exits: List<ApplicationExitInfo>) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val prefs = ctx.getSharedPreferences(BootReceiver.PREFS, Context.MODE_PRIVATE)
        val already = prefs.getLong(LAST_TRACE, 0L)
        val crashes = exits
            .filter { it.reason == ApplicationExitInfo.REASON_CRASH_NATIVE && it.timestamp > already }
            .sortedBy { it.timestamp }
        if (crashes.isEmpty()) return
        val file = myFile(ctx) ?: return
        for (u in crashes) {
            val trace = CrashTrace.describe(u) ?: "no report"
            val values = HashMap<String, Any?>()
            values["time"] = format.format(Date())
            values["pair"] = pair
            values["why"] = "crash-trace:" + format.format(Date(u.timestamp))
            values["cause"] = cause(u.reason)
            values["description"] = trace.take(1500)
            appendRow(file, row(values))
        }
        prefs.edit().putLong(LAST_TRACE, crashes.last().timestamp).apply()
    }

    /**
     * The process's last death, to tell the other phone about it.
     *
     * The journal writes it down for whoever will read it one day; this
     * one is needed right away, to tell whoever was waiting on the other
     * side and saw a person disappear without knowing why.
     */
    fun lastDeath(ctx: Context): ApplicationExitInfo? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        return try {
            ctx.getSystemService(ActivityManager::class.java)
                ?.getHistoricalProcessExitReasons(ctx.packageName, 0, 1)
                ?.firstOrNull()
        } catch (e: Exception) {
            Log.w(TAG, "journal: cannot read the last exit: ${e.message}")
            null
        }
    }

    /**
     * Make and model, without saying the make twice.
     *
     * Quite a few makers already put it inside the model - Motorola
     * writes "motorola edge 50 fusion" - and sticking the make in front
     * gave "motorola motorola edge 50 fusion".
     */
    fun phoneName(): String {
        val make = Build.MANUFACTURER ?: ""
        val model = Build.MODEL ?: ""
        return if (model.startsWith(make, ignoreCase = true)) model
        else "$make $model".trim()
    }

    /** Which mode the phone's audio is in: it is the one making the rules. */
    internal fun audioMode(ctx: Context): String {
        val am = ctx.getSystemService(android.media.AudioManager::class.java) ?: return "?"
        return when (am.mode) {
            android.media.AudioManager.MODE_NORMAL -> "normal"
            android.media.AudioManager.MODE_RINGTONE -> "ringtone"
            android.media.AudioManager.MODE_IN_CALL -> "call"
            android.media.AudioManager.MODE_IN_COMMUNICATION -> "communication"
            else -> "other(${am.mode})"
        }
    }

    /**
     * The media volume, next to the voice one.
     *
     * It tells apart the case where the volume keys end up on the wrong
     * stream: if pressing them moves this one and not the other, they are
     * not commanding the voice.
     */
    private fun mediaVolume(ctx: Context): String {
        val am = ctx.getSystemService(android.media.AudioManager::class.java) ?: return "?"
        return try {
            val v = am.getStreamVolume(android.media.AudioManager.STREAM_MUSIC)
            val max = am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC)
            "$v/$max"
        } catch (e: Exception) {
            "?"
        }
    }

    /** Whether the sound comes out of the speaker: it changes which volume rules. */
    @Suppress("DEPRECATION")
    private fun speakerphone(ctx: Context): Boolean {
        val am = ctx.getSystemService(android.media.AudioManager::class.java) ?: return false
        return try { am.isSpeakerphoneOn } catch (e: Exception) { false }
    }

    /** Where the voice volume stands, against its maximum. */
    private fun voiceVolume(ctx: Context): String {
        val am = ctx.getSystemService(android.media.AudioManager::class.java) ?: return "?"
        return try {
            val v = am.getStreamVolume(android.media.AudioManager.STREAM_VOICE_CALL)
            val max = am.getStreamMaxVolume(android.media.AudioManager.STREAM_VOICE_CALL)
            "$v/$max"
        } catch (e: Exception) {
            "?"
        }
    }

    internal fun cause(reason: Int): String = when (reason) {
        ApplicationExitInfo.REASON_EXIT_SELF -> "self-exit"
        ApplicationExitInfo.REASON_SIGNALED -> "signal"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "out-of-memory"
        ApplicationExitInfo.REASON_CRASH -> "crash"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "native-crash"
        ApplicationExitInfo.REASON_ANR -> "frozen"
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "start-failed"
        ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "permissions-changed"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "too-many-resources"
        ApplicationExitInfo.REASON_USER_REQUESTED -> "closed-by-user"
        // An Android user stopped (a work profile paused, a private space
        // locked), not a person stopping the app: the name is kept, as
        // the other phones know the cause by it.
        ApplicationExitInfo.REASON_USER_STOPPED -> "force-stopped"
        ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "dependency-died"
        ApplicationExitInfo.REASON_OTHER -> "other"
        else -> "unknown($reason)"
    }

    /**
     * How much the process counted in Android's eyes when it died.
     *
     * It is the field that tells the stories apart: a process killed
     * while holding a foreground service is a phone that wanted to be rid
     * of it anyway; one killed "cached" is an app that was of no use to
     * anybody any more, which means the service was already gone.
     *
     * Mind "foreground-screen-off" (IMPORTANCE_TOP_SLEEPING): that is the
     * app which was in the foreground when the screen went off by itself.
     * It is not foreground - the activity is stopped - but it is not
     * cached either, and it is exactly the state of somebody who was
     * looking at the app a minute ago and has touched nothing. It used to
     * get mixed up with cached, and it would have told the wrong story in
     * precisely the case that matters.
     */
    internal fun importance(v: Int): String = when {
        v <= 100 -> "foreground"              // IMPORTANCE_FOREGROUND
        v <= 125 -> "foreground-service"      // FOREGROUND_SERVICE
        v <= 200 -> "visible"                 // VISIBLE
        v <= 230 -> "perceptible"             // PERCEPTIBLE
        v <= 300 -> "service"                 // SERVICE
        v <= 325 -> "foreground-screen-off"   // TOP_SLEEPING
        v <= 350 -> "cant-save-state"         // CANT_SAVE_STATE
        v <= 400 -> "cached"                  // CACHED
        else -> "gone($v)"                    // GONE
    }

    /**
     * The rows not yet handed to the other side, across the files:
     * the tail of the file the last sending stopped in, and every
     * later file whole, headers left out. The cursor names the file and
     * the row count reached; it is written down only when the sending
     * is confirmed, by [markSent].
     */
    @Synchronized
    fun unsent(ctx: Context): Pair<String, String> {
        val files = myFiles(ctx)
        if (files.isEmpty()) return Pair("", "")
        val prefs = ctx.getSharedPreferences(BootReceiver.PREFS, Context.MODE_PRIVATE)
        val sentFile = prefs.getString(SENT_FILE, "") ?: ""
        val sentLines = prefs.getInt(SENT_LINES, 0)
        val out = StringBuilder()
        var cursor = ""
        for (f in files) {
            if (f.name < sentFile) continue
            val lines = f.readLines()
            val from = if (f.name == sentFile) sentLines.coerceIn(0, lines.size) else 0
            for (i in from until lines.size) {
                val l = lines[i]
                if (l.isEmpty() || l.startsWith("time\t")) continue
                out.append(l).append('\n')
            }
            cursor = "${f.name}|${lines.size}"
        }
        return Pair(out.toString(), cursor)
    }

    fun markSent(ctx: Context, cursor: String) {
        val bar = cursor.lastIndexOf('|')
        if (bar <= 0) return
        ctx.getSharedPreferences(BootReceiver.PREFS, Context.MODE_PRIVATE).edit()
            .putString(SENT_FILE, cursor.substring(0, bar))
            .putInt(SENT_LINES, cursor.substring(bar + 1).toIntOrNull() ?: 0)
            .apply()
    }

    /** The other side's rows, into today's file of theirs. */
    @Synchronized
    fun appendOther(ctx: Context, text: String, who: String = "") {
        try {
            val csv = text.contains('\t')
            val file = otherFile(ctx, who, csv) ?: return
            if (!csv) {
                file.appendText(if (text.endsWith("\n")) text else text + "\n")
                return
            }
            // A row already here came twice: sent again by a phone whose
            // first sending was never marked as gone (an app before
            // build 557 could send the same rows twice in one second).
            val here = if (file.exists()) file.readLines().toHashSet() else emptySet()
            val body = text.split('\n').filter { it.isNotEmpty() && !it.startsWith("time\t") && it !in here }
            if (body.isEmpty()) return
            appendRow(file, body.joinToString("\n") + "\n")
        } catch (e: Exception) {
            Log.w(TAG, "journal: could not write the other side's: ${e.message}")
        }
    }
}
