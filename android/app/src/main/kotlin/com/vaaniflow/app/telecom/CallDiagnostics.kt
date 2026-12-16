package com.vaaniflow.app.telecom

import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * What happened on the last AI calls, in plain words: how the call was picked up, whether the
 * phone stayed silent, whether the caller could be heard. Sent with the phone's health report and
 * shown on the dashboard's Phones page, so a problem on a phone can be seen without a cable.
 */
object CallDiagnostics {
    private const val TAG = "CallDiagnostics"
    private const val MAX_LINES = 30
    private val lines = ArrayDeque<String>()
    private val time = SimpleDateFormat("HH:mm:ss", Locale.US)

    @Synchronized
    fun note(callId: String?, text: String) {
        val line = "${time.format(Date())} ${callId?.takeLast(6)?.let { "[$it] " } ?: ""}$text"
        Log.i(TAG, line)
        lines.addLast(line)
        while (lines.size > MAX_LINES) lines.removeFirst()
    }

    @Synchronized
    fun recent(): List<String> = lines.toList()
}
