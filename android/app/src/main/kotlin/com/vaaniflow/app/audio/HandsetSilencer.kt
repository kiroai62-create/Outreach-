package com.vaaniflow.app.audio

import android.content.Context
import android.media.AudioManager
import android.os.Build
import org.json.JSONObject
import java.io.File

/**
 * Keeps the phone silent on an AI call that Telecom left as an ordinary call.
 *
 * Normally an AI call moves into background audio processing and the phone plays nothing. Some
 * phones (Xiaomi/Poco HyperOS among them) ignore that request; the call stays a normal call and
 * the phone's earpiece or loudspeaker plays the caller. Three ways to silence it, tried in order:
 *
 *  1. REDIRECT (MODE_CALL_REDIRECT): no longer used, see [usable].
 *  2. MUTE: voice-call volume at zero. On some phones capture is taken after the volume, so the
 *     AI would not hear the caller either; then it failed.
 *  3. LOW: voice-call volume at its lowest step. The phone is nearly silent; the engine makes the
 *     captured caller louder again for the AI ([needsGain]).
 *
 * The engine checks that the AI still hears the caller after silencing and calls [failed] when it
 * does not: the way is undone, never used on this phone again, and the next one is tried. A way
 * that works is remembered ([preferred]) and used from the first second of the next calls.
 * If no way works the phone plays the call, so the AI can always hear the caller.
 */
class HandsetSilencer(context: Context?) {
    enum class Way { REDIRECT, MUTE, LOW }

    private val audio = context?.getSystemService(AudioManager::class.java)
    private var reverts = 0

    @Volatile
    var engaged: Way? = null
        private set

    /** Captured audio must be amplified for the AI while this way is on. */
    val needsGain: Boolean get() = engaged == Way.LOW

    /** Silences the phone with the first way that may work here. Null when none is left. */
    @Synchronized
    fun engage(skip: Set<Way> = emptySet()): Way? {
        val am = audio ?: return null
        if (engaged != null) return engaged
        val order = listOfNotNull(preferred()) + Way.values().filter { it != preferred() }
        for (way in order) {
            if (way in skip || !usable(way)) continue
            val ok = runCatching {
                when (way) {
                    Way.REDIRECT -> redirect(am)
                    Way.MUTE -> lowerVolume(am, toZero = true)
                    Way.LOW -> lowerVolume(am, toZero = false)
                }
            }
                .onFailure { HelperLog.note("silencing by ${way.name.lowercase()} refused: ${it.message ?: it}") }
                .getOrDefault(false)
            if (ok) {
                engaged = way
                reverts = 0
                HelperLog.note("handset silenced by ${way.name.lowercase()} (mode=${am.mode}, volume=${am.getStreamVolume(AudioManager.STREAM_VOICE_CALL)})")
                return way
            }
            HelperLog.note("silencing by ${way.name.lowercase()} did not take effect")
        }
        HelperLog.note("no way left to silence the handset on this phone; it plays the call")
        return null
    }

    /**
     * Keeps it in place: Telecom or the volume keys may undo it during the call. False when
     * Telecom keeps taking the audio mode back, so REDIRECT does not work on this phone.
     */
    @Synchronized
    fun keep(): Boolean {
        val am = audio ?: return true
        when (engaged) {
            Way.REDIRECT -> if (am.mode != MODE_CALL_REDIRECT) {
                reverts++
                if (reverts >= 2) return false
                runCatching { am.mode = MODE_CALL_REDIRECT }
            }
            Way.MUTE -> if (runCatching { am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) > 0 }.getOrDefault(false)) {
                runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, 0, 0) }
            }
            Way.LOW -> {
                val low = lowest(am)
                if (runCatching { am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) > low }.getOrDefault(false)) {
                    runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, low, 0) }
                }
            }
            null -> Unit
        }
        return true
    }

    /** The caller is heard and the AI's voice plays while silenced: use this way from the start of the next calls. */
    @Synchronized
    fun worked() {
        val way = engaged ?: return
        if (preferred() != way) runCatching { PREFERRED.writeText(way.name) }
        HelperLog.note("caller heard with the handset silenced by ${way.name.lowercase()}; using it on the next calls")
    }

    /** The AI stopped hearing the caller after silencing: undo this way and never use it here again. */
    @Synchronized
    fun failed(definite: Boolean = false): Way? {
        val way = engaged ?: return null
        // A caller who simply stays quiet looks the same, so a way is dropped only after failing on
        // two calls, unless the failure is certain (capture turned to exact digital silence).
        val strikes = if (definite) MAX_FAILURES else failures(way) + 1
        HelperLog.note("caller not heard after silencing by ${way.name.lowercase()}; undoing it (failure $strikes of $MAX_FAILURES)")
        runCatching { failedFile(way).writeText(strikes.toString()) }
        if (preferred() == way) runCatching { PREFERRED.delete() }
        release()
        return way
    }

    /** The phone plays the call again (end of the AI call, or the owner took over). */
    @Synchronized
    fun release() {
        val am = audio ?: return
        when (engaged ?: return) {
            Way.REDIRECT -> runCatching { am.mode = AudioManager.MODE_NORMAL } // hands the mode back to Telecom
            Way.MUTE, Way.LOW -> restoreVolume(am)
        }
        engaged = null
    }

    private fun usable(way: Way): Boolean = failures(way) < MAX_FAILURES && when (way) {
        // Not used any more: in MODE_CALL_REDIRECT the caller is still captured, but the AI's voice
        // from an ordinary AudioTrack no longer reaches the call (seen on a Poco Pad, 28 Dec:
        // the AI heard every word, the caller heard nothing after the greeting). The track keeps
        // moving, so the engine cannot notice; only the volume ways fail in a way it detects.
        Way.REDIRECT -> false
        Way.MUTE -> true
        Way.LOW -> true
    }

    private fun redirect(am: AudioManager): Boolean {
        am.mode = MODE_CALL_REDIRECT
        Thread.sleep(150)
        return am.mode == MODE_CALL_REDIRECT
    }

    private fun lowerVolume(am: AudioManager, toZero: Boolean): Boolean {
        if (!VOLUME_FILE.exists()) {
            val saved = JSONObject()
                .put("volume", am.getStreamVolume(AudioManager.STREAM_VOICE_CALL))
                .put("muted", am.isStreamMute(AudioManager.STREAM_VOICE_CALL))
            runCatching { VOLUME_FILE.writeText(saved.toString()) }
        }
        val target = if (toZero) 0 else lowest(am)
        if (toZero) runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_MUTE, 0) }
        else runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_UNMUTE, 0) }
        runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, target, 0) }
        val now = am.getStreamVolume(AudioManager.STREAM_VOICE_CALL)
        return if (toZero) now == 0 || am.isStreamMute(AudioManager.STREAM_VOICE_CALL) else now <= target
    }

    companion object {
        /** AudioManager.MODE_CALL_REDIRECT (Android 13). */
        private const val MODE_CALL_REDIRECT = 5
        private val VOLUME_FILE = File("/data/local/tmp/vaaniflow_call_volume.json")
        /**
         * "v3": older versions judged "the caller is heard" by any non-zero sample, which faint
         * noise on an unconnected call path also gives. Ways they saved or dropped are ignored.
         */
        private val PREFERRED = File("/data/local/tmp/vaaniflow_silence_way_v3")
        private const val MAX_FAILURES = 2

        private fun failedFile(way: Way) = File("/data/local/tmp/vaaniflow_silence_failed_v3_${way.name.lowercase()}")

        private fun failures(way: Way): Int =
            runCatching { failedFile(way).readText().trim().toInt() }.getOrDefault(if (failedFile(way).exists()) MAX_FAILURES else 0)

        /** The way that worked on this phone before, if any. */
        fun preferred(): Way? = runCatching { Way.valueOf(PREFERRED.readText().trim()) }.getOrNull()
            ?.takeIf { it != Way.REDIRECT && failures(it) == 0 }

        private fun lowest(am: AudioManager): Int =
            maxOf(1, runCatching { am.getStreamMinVolume(AudioManager.STREAM_VOICE_CALL) }.getOrDefault(1))

        /** A helper that died mid-call left the call volume down: put it back. (The mode returns by itself.) */
        fun restoreLeftover(context: Context?) {
            val am = context?.getSystemService(AudioManager::class.java) ?: return
            if (VOLUME_FILE.exists()) {
                HelperLog.note("restoring the call volume left down by an earlier run")
                restoreVolume(am)
            }
        }

        private fun restoreVolume(am: AudioManager) {
            val saved = runCatching { JSONObject(VOLUME_FILE.readText()) }.getOrNull()
            runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_UNMUTE, 0) }
            if (saved != null) {
                val max = runCatching { am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL) }.getOrDefault(5)
                val volume = saved.optInt("volume", max / 2).coerceIn(1, max)
                runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, volume, 0) }
                if (saved.optBoolean("muted")) runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_MUTE, 0) }
            }
            runCatching { VOLUME_FILE.delete() }
        }
    }
}
