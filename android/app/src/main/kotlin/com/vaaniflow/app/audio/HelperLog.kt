package com.vaaniflow.app.audio

import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * The audio helper's recent events (capture restarted, handset silenced, the caller not heard).
 * The app reads them with each ping and puts them in the phone's health report.
 */
object HelperLog {
    private const val MAX_LINES = 25
    private val lines = ArrayDeque<String>()
    private val time = SimpleDateFormat("HH:mm:ss", Locale.US)

    @Synchronized
    fun note(text: String) {
        Log.i("VaaniFlowShell", text)
        lines.addLast("${time.format(Date())} helper: $text")
        while (lines.size > MAX_LINES) lines.removeFirst()
    }

    @Synchronized
    fun recent(): List<String> = lines.toList()
}
