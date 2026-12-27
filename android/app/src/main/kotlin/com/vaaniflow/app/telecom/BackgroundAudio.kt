package com.vaaniflow.app.telecom

import android.content.Context
import com.vaaniflow.app.BuildConfig

/**
 * Whether background audio processing really carries the call audio on this phone.
 *
 * Telecom accepts `enterBackgroundAudioProcessing()` on many phones, but on some (Motorola among
 * them) the call then has no audio path at all: the helper captures exact digital silence and the
 * AI's voice never reaches the caller, so the AI keeps asking "can you hear me?". When that is
 * seen, the call is moved back to an ordinary call (the helper keeps the handset silent) and this
 * phone uses ordinary calls for AI calls from then on. An app update checks again.
 */
object BackgroundAudio {
    private const val PREFS = "call_audio"
    private const val KEY_BROKEN_VERSION = "background_broken_in_version"

    fun broken(context: Context): Boolean =
        prefs(context).getInt(KEY_BROKEN_VERSION, -1) == BuildConfig.VERSION_CODE

    fun markBroken(context: Context) {
        prefs(context).edit().putInt(KEY_BROKEN_VERSION, BuildConfig.VERSION_CODE).apply()
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
