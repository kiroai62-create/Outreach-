package com.vaaniflow.app.audio

import android.content.Context
import android.media.AudioManager
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * Keeps the handset silent on an AI call that Telecom left as an ordinary call.
 *
 * Normally an AI call moves into background audio processing and the phone plays nothing. Some
 * phones (Xiaomi/Poco HyperOS among them) refuse or ignore that request; the call then stays a
 * normal call and the phone's earpiece or loudspeaker plays the caller, so anyone near the
 * phone hears them. On such calls this mutes the voice-call output while the AI handles it.
 *
 * Runs in the shell-UID helper, which holds MODIFY_PHONE_STATE: Android only lets callers with
 * that permission mute the voice-call stream. The capture (VOICE_DOWNLINK) and the injection
 * (TELEPHONY output) are taken from the modem path, not from the speaker, so the AI still hears
 * and is heard. If a phone does feed capture after the volume, the engine sees the caller turn
 * into digital silence and calls [giveUp]; that phone is then never muted again.
 *
 * The previous volume is saved to a file before muting, so a helper killed mid-call still gives
 * the owner their volume back the next time it starts ([restoreLeftover]).
 */
class HandsetMuter(context: Context?) {
    private val audio = context?.getSystemService(AudioManager::class.java)

    @Volatile
    var active = false
        private set

    /** Mutes the voice-call output. True when the phone now plays nothing. */
    @Synchronized
    fun mute(): Boolean {
        val am = audio ?: return false
        if (disabled()) {
            Log.w(TAG, "not muting: this phone needs the call volume to hear the caller")
            return false
        }
        if (!active) {
            val saved = runCatching {
                JSONObject()
                    .put("volume", am.getStreamVolume(AudioManager.STREAM_VOICE_CALL))
                    .put("muted", am.isStreamMute(AudioManager.STREAM_VOICE_CALL))
                    .put("speaker", am.isSpeakerphoneOn)
            }.getOrNull() ?: return false
            runCatching { STATE.writeText(saved.toString()) }
            active = true
        }
        apply(am)
        val muted = runCatching { am.isStreamMute(AudioManager.STREAM_VOICE_CALL) || am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) == 0 }.getOrDefault(false)
        Log.i(TAG, "handset muted=$muted volume=${runCatching { am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) }.getOrNull()}")
        return muted
    }

    /** The dialer or the user may turn the volume back up during the call: mute again. */
    @Synchronized
    fun keep() {
        val am = audio ?: return
        if (!active) return
        val loud = runCatching { !am.isStreamMute(AudioManager.STREAM_VOICE_CALL) && am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) > 0 }.getOrDefault(false)
        if (loud) apply(am)
    }

    /** Gives the owner their call volume back (end of the AI call, or the owner took over). */
    @Synchronized
    fun restore() {
        if (!active) return
        active = false
        audio?.let(::restoreFromFile)
    }

    /** Muting made the caller inaudible to the AI on this phone: undo it and never mute here again. */
    @Synchronized
    fun giveUp() {
        Log.w(TAG, "caller went silent after muting; restoring the call volume and not muting on this phone again")
        runCatching { DISABLED.writeText("capture follows the call volume on this phone\n") }
        restore()
    }

    private fun apply(am: AudioManager) {
        runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_MUTE, 0) }
            .onFailure { Log.w(TAG, "mute refused", it) }
        // Some phones keep a minimum of 1 for calls unless the caller may modify the phone state.
        runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, 0, 0) }
            .onFailure { Log.w(TAG, "volume 0 refused", it) }
        if (runCatching { am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) }.getOrDefault(0) > 0) {
            runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, am.getStreamMinVolume(AudioManager.STREAM_VOICE_CALL), 0) }
        }
    }

    companion object {
        private const val TAG = "HandsetMuter"
        private val STATE = File("/data/local/tmp/vaaniflow_call_volume.json")
        private val DISABLED = File("/data/local/tmp/vaaniflow_no_mute")

        fun disabled(): Boolean = DISABLED.exists()

        /** A helper that died mid-call left the call volume muted: put it back. */
        fun restoreLeftover(context: Context?) {
            val am = context?.getSystemService(AudioManager::class.java) ?: return
            if (STATE.exists()) {
                Log.i(TAG, "restoring the call volume left muted by an earlier run")
                restoreFromFile(am)
            }
        }

        private fun restoreFromFile(am: AudioManager) {
            val saved = runCatching { JSONObject(STATE.readText()) }.getOrNull()
            runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_UNMUTE, 0) }
            if (saved != null) {
                val max = runCatching { am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL) }.getOrDefault(5)
                val volume = saved.optInt("volume", max / 2).coerceIn(1, max)
                runCatching { am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, volume, 0) }
                if (saved.optBoolean("muted")) runCatching { am.adjustStreamVolume(AudioManager.STREAM_VOICE_CALL, AudioManager.ADJUST_MUTE, 0) }
            }
            runCatching { STATE.delete() }
        }
    }
}
