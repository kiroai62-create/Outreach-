package com.vaaniflow.app.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Restarts the shell server after a reboot or app update (pairing is remembered). Without Wi-Fi it
 * tries Wireless debugging anyway ([OfflineWirelessDebugging], up to two minutes), so the AI is
 * back on mobile data; if that fails, the owner is asked to join Wi-Fi once (problem notification).
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action !in HANDLED) return
        // The foreground service keeps the process alive for the (possibly long) start below,
        // so this receiver doesn't hold the broadcast open.
        com.vaaniflow.app.transport.GatewayConnectionService.start(context)
        if (!ShellLauncher.isPaired(context)) return
        val app = context.applicationContext
        Thread({
            Log.i("BootReceiver", "${intent.action}: ${ShellLauncher.ensureRunning(app, tryOffline = true)}")
        }, "boot-audio-start").start()
    }

    private companion object {
        val HANDLED = setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)
    }
}
