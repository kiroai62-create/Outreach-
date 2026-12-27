package com.vaaniflow.app.telecom

import android.content.Context
import android.os.Build

/**
 * Whether background audio processing really carries the call audio on this phone.
 *
 * Telecom accepts `enterBackgroundAudioProcessing()` on many phones, but on some (Motorola among
 * them) the call then has no audio path at all: the helper captures exact digital silence and the
 * AI's voice never reaches the caller, so the AI keeps asking "can you hear me?". When that is
 * seen, the call is moved back to an ordinary call (the helper keeps the handset silent) and this
 * phone uses ordinary calls for AI calls from then on. Answering still goes through background
 * processing where that is the only way the app can pick up; the call leaves it at once.
 *
 * Remembered per Android build: a system update checks again.
 */
object BackgroundAudio {
    private const val PREFS = "call_audio"
    private const val KEY_BROKEN_ON = "background_broken_on_build"
    /** Written by app 1.2.6 (per app version); still means "broken on this phone". */
    private const val KEY_OLD = "background_broken_in_version"

    fun broken(context: Context): Boolean {
        val prefs = prefs(context)
        if (prefs.contains(KEY_OLD)) {
            prefs.edit().remove(KEY_OLD).putString(KEY_BROKEN_ON, Build.FINGERPRINT).apply()
            return true
        }
        return prefs.getString(KEY_BROKEN_ON, null) == Build.FINGERPRINT
    }

    fun markBroken(context: Context) {
        prefs(context).edit().putString(KEY_BROKEN_ON, Build.FINGERPRINT).apply()
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
