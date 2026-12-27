package com.vaaniflow.app.audio

import android.content.Context
import android.telecom.TelecomManager
import android.telephony.TelephonyManager

/**
 * Whether the phone has a call at all, asked from the shell helper (uid 2000 holds
 * READ_PHONE_STATE). True, false, or null when the phone does not say; callers treat null as "in a
 * call", so audio is never stopped on a guess.
 */
internal class CallPresence(private val context: Context?) {
    fun inCall(): Boolean? {
        val telecom = runCatching { context?.getSystemService(TelecomManager::class.java)?.isInCall }.getOrNull()
        @Suppress("DEPRECATION")
        val telephony = runCatching { context?.getSystemService(TelephonyManager::class.java)?.callState }.getOrNull()
            ?.let { it != TelephonyManager.CALL_STATE_IDLE }
        if (telecom == true || telephony == true) return true
        if (telecom == false || telephony == false) return false
        return fromDumpsys()
    }

    /** No usable context in this process: read the telephony registry the way `adb shell` does. */
    private fun fromDumpsys(): Boolean? = runCatching {
        val process = Runtime.getRuntime().exec(arrayOf("dumpsys", "telephony.registry"))
        val states = process.inputStream.bufferedReader().useLines { lines ->
            lines.mapNotNull { Regex("mCallState=(\\d)").find(it)?.groupValues?.get(1)?.toInt() }.toList()
        }
        process.waitFor()
        if (states.isEmpty()) null else states.any { it != 0 }
    }.getOrNull()
}
