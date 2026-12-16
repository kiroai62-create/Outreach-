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
 * the phone's earpiece or loudspeaker plays the caller. Two ways to silence it, tried in order:
 *
 *  1. REDIRECT: the audio mode Android itself uses for background audio processing
 *     (MODE_CALL_REDIRECT, Android 13+). The call's audio goes to the telephony devices the AI
 *     uses, not to the speaker or the microphone. Android returns the mode when the helper ends.
 *  2. MUTE: the voice-call volume at zero. On some phones capture is taken after the volume,
 *     so the AI would not hear the caller either.
 *
 * The audio engine watches whether the caller can still be heard after silencing. If not, it
 * calls [failed]: the way is undone, counted against this phone, and the next one is tried. A way
 * that fails on two calls is not used on this phone again; one that works resets its count.
 * When no way works the phone plays the call as before, so the AI can always hear the caller.
 */
class HandsetSilencer(context: Context?) {
    enum class Way { REDIRECT, MUTE }

    private val audio = context?.getSystemService(AudioManager::class.java)

    @Volatile
    var engaged: Way? = null
        private set

    /** Silences the phone with the first way that may work here. Null when none is left. */
    @Synchronized
    fun engage(skip: Set<Way> = emptySet()): Way? {
        val am = audio ?: return null
        if (engaged != null) return engaged
        for (way in Way.values()) {
            if (way in skip || !usable(way)) continue
            val ok = runCatching { if (way == Way.REDIRECT) redirect(am) else mute(am) }
                .onFailure { HelperLog.note("silencing by ${way.name.lowercase()} refused: ${it.message ?: it}") }
                .getOrDefault(false)
            if (ok) {
                engaged = way
                HelperLog.note("handset silenced by ${way.name.lowercase()} (mode=${am.mode}, volume=${am.getStreamVolume(AudioManager.STREAM_VOICE_CALL)})")
                return way
            }
        }
        HelperLog.note("no way to silence the handset on this phone; it plays the call")
        return null
    }

    /** Telecom or the user may undo it during the call (a route change, the volume keys): redo it. */
    @Synchronized
    fun keep() {
        val am = audio ?: return
        when (engaged) {
            Way.REDIRECT -> if (am.mode != MODE_CALL_REDIRECT) {
                runCatching { am.mode = MODE_CALL_REDIRECT }
            }
            Way.MUTE -> {
                val loud = runCatching { !am.isStreamMute(AudioManager.STREAM_VOICE_CALL) && am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) > 0 }.getOrDefault(false)
                if (loud) applyMute(am)
            }
            null -> Unit
        }
    }

    /** The caller could be heard while silenced: this way works on this phone. */
    @Synchronized
    fun worked() {
        val way = engaged ?: return
        if (failures(way) > 0) counter(way).delete()
        HelperLog.note("caller heard with the handset silenced by ${way.name.lowercase()}")
    }

    /** The caller went silent for the AI after silencing: undo this way and remember it. */
    @Synchronized
    fun failed(): Way? {
        val way = engaged ?: return null
        HelperLog.note("caller not heard after silencing by ${way.name.lowercase()}; undoing it")
        runCatching { counter(way).writeText("${failures(way) + 1}") }
        release()
        return way
    }

    /** The phone plays the call again (end of the AI call, or the owner took over). */
    @Synchronized
    fun release() {
        val am = audio ?: return
        when (engaged ?: return) {
            Way.REDIRECT -> runCatching { am.mode = AudioManager.MODE_NORMAL } // gives the mode back to Telecom
            Way.MUTE -> restoreVolume(am)
        }
        engaged = null
    }

    private fun usable(way: Way): Boolean = when (way) {
        Way.REDIRECT -> Build.VERSION.SDK_INT >= 33 && failures(way) < GIVE_UP_AFTER
        Way.MUTE -> failures(way) < GIVE_UP_AFTER && !LEGACY_NO_MUTE.exists()
    }

    private fun redirect(am: AudioManager): Boolean {
        am.mode = MODE_CALL_REDIRECT
        return am.mode == MODE_CALL_REDIRECT
    }

    private fun mute(am: AudioManager): Boolean {
        val saved = JSONObject()
            .put("volume", am.getStreamVolume(AudioManager.STREAM_VOICE_CALL))
            .put("muted", am.isStreamMute(AudioManager.STREAM_VOICE_CALL))
        runCatching { VOLUME_FILE.writeText(saved.toString()) }
        applyMute(am)
        return am.isStreamMute(AudioManager.STREAM_VOICE_CALL) || am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) == 0
    }

    companion object {
        /** AudioManager.MODE_CALL_REDIRECT (Android 13). */
        private const val MODE_CALL_REDIRECT = 5
        private const val GIVE_UP_AFTER = 2
        private val VOLUME_FILE = File("/data/local/tmp/vaaniflow_call_volume.json")
        /** Written by version 1.2.0 when muting silenced the caller on this phone. */
        private val LEGACY_NO_MUTE = File("/data/local/tmp/vaaniflow_no_mute")

        private fun counter(way: Way) = File("/data/local/tmp/vaaniflow_silence_${way.name.lowercase()}")
        private fun failures(way: Way): Int = runCatching { counter(way).readText().trim().toInt() }.getOrDefault(0)

        /** A helper that died mid-call left the call volume muted: put it back. (The mode returns by itself.) */
        fun restoreLeftover(context: Context?) {
            val am = context?.getSystemService(AudioManager::class.java) ?: return
            if (VOLUME_FILE.exists()) {
                HelperLog.note("restoring the call volume left muted by an earlier run")
                restoreVolume(am)
            }
        }

        private fun applyMute(am: AudioManager) {
            runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_MUTE, 0) }
            runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, 0, 0) }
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
