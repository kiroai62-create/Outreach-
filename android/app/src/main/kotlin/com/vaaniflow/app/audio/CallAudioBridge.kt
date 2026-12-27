package com.vaaniflow.app.audio

import android.content.Context
import android.net.wifi.WifiManager
import android.os.PowerManager
import android.util.Log
import com.vaaniflow.app.config.GatewayConfigStore
import com.vaaniflow.app.shell.ShellClient
import com.vaaniflow.app.shell.ShellLauncher
import com.vaaniflow.protocol.MediaStream
import java.util.concurrent.Executors

/**
 * App side of call audio: tells the shell server which call to stream. Audio itself flows
 * directly between the shell server and the gateway; it never passes through this process.
 */
object CallAudioBridge {
    private const val TAG = "CallAudioBridge"
    private const val START_TRIES = 4

    enum class Status { SETUP_REQUIRED, STOPPED, READY }

    private val worker = Executors.newSingleThreadExecutor { Thread(it, "callaudio-bridge") }

    @Volatile
    private var appContext: Context? = null

    /** Calls whose audio streams now; the locks are held while there is at least one. */
    private val streaming = mutableSetOf<String>()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    fun initialize(context: Context) {
        appContext = context.applicationContext
        worker.execute { ShellLauncher.ensureRunning(context.applicationContext) }
    }

    /** Blocking (local socket); call off the main thread. */
    fun status(context: Context): Status {
        val running = ShellClient(context).isRunning()
        if (ShellLauncher.isPaired(context)) ShellLauncher.lastKnownRunning = running
        return when {
            running -> Status.READY
            !ShellLauncher.isPaired(context) -> Status.SETUP_REQUIRED
            else -> Status.STOPPED
        }
    }

    fun restart(context: Context, onResult: (ShellLauncher.Result) -> Unit) {
        worker.execute {
            ShellClient(context).exit()
            Thread.sleep(300)
            onResult(ShellLauncher.ensureRunning(context.applicationContext, tryOffline = true))
        }
    }

    /**
     * Call became ACTIVE: stream its audio. [foreground] is true when the call stayed an ordinary
     * call (no background audio processing), so the helper keeps the handset silent too.
     * Calling it again for the same call only updates [foreground].
     */
    fun onCallActive(callId: String, foreground: Boolean = false) {
        val context = appContext ?: return
        worker.execute {
            val config = GatewayConfigStore(context).load()
            if (config.wsUrl.isBlank() || config.deviceToken.isBlank()) return@execute
            hold(context, callId)
            // A helper restarting, or a busy control socket, must not leave the caller in silence.
            for (attempt in 1..START_TRIES) {
                val launch = ShellLauncher.ensureRunning(context, waitMs = 20_000)
                if (launch != ShellLauncher.Result.Running) {
                    Log.w(TAG, "call audio unavailable for $callId (try $attempt): $launch")
                } else {
                    val reply = ShellClient(context).start(
                        callId = callId,
                        mediaUrl = MediaStream.deviceMediaUrl(config.wsUrl, callId),
                        deviceId = config.deviceId,
                        deviceToken = config.deviceToken,
                        foreground = foreground,
                    )
                    Log.i(TAG, "start $callId (foreground=$foreground, try $attempt) -> $reply")
                    if (reply?.optBoolean("ok") == true) return@execute
                }
                // onCallEnded runs on this same worker, so ask Telecom whether the call still exists.
                if (com.vaaniflow.app.telecom.CallRegistry.get(callId) == null) return@execute
                Thread.sleep(1_000L * attempt)
            }
        }
    }

    fun onCallEnded(callId: String) {
        val context = appContext ?: return
        worker.execute {
            ShellClient(context).stop(callId)
            release(callId)
        }
    }

    /** Stops any call audio the helper still runs (no call is left on the phone). */
    fun stopAll() {
        val context = appContext ?: return
        // Same worker as onCallActive: a call that starts later is started after this stop.
        worker.execute { ShellClient(context).stop("") }
    }

    /** Keeps the CPU and Wi-Fi awake while the AI talks: a sleeping radio drops the call audio. */
    private fun hold(context: Context, callId: String) {
        synchronized(streaming) {
            streaming += callId
            runCatching {
                val wake = wakeLock ?: context.getSystemService(PowerManager::class.java)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VaaniFlow:ai-call")
                    .apply { setReferenceCounted(false) }
                    .also { wakeLock = it }
                if (!wake.isHeld) wake.acquire(60 * 60_000L)
            }.onFailure { Log.w(TAG, "wake lock unavailable", it) }
            runCatching {
                @Suppress("DEPRECATION")
                val wifi = wifiLock ?: context.getSystemService(WifiManager::class.java)
                    .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "VaaniFlow:ai-call")
                    .apply { setReferenceCounted(false) }
                    .also { wifiLock = it }
                if (!wifi.isHeld) wifi.acquire()
            }.onFailure { Log.w(TAG, "wifi lock unavailable", it) }
        }
    }

    private fun release(callId: String) {
        synchronized(streaming) {
            streaming -= callId
            if (streaming.isNotEmpty()) return
            runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
            runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
        }
    }
}
