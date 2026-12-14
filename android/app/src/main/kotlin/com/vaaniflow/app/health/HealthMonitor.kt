package com.vaaniflow.app.health

import android.Manifest
import android.app.AppOpsManager
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.util.Log
import com.vaaniflow.app.ai.AiSettings
import com.vaaniflow.app.audio.CallAudioBridge
import com.vaaniflow.app.config.GatewayConfigStore
import com.vaaniflow.app.license.LicenseManager
import com.vaaniflow.app.shell.ShellLauncher
import com.vaaniflow.app.telecom.CallRegistry
import com.vaaniflow.app.transport.GatewayRuntime
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Checks everything the AI needs to take calls, keeps a notification up for each problem until it
 * is fixed ([HealthNotifier]), and repairs what it can by itself (restarts call audio on Wi-Fi,
 * re-grants call access). Runs every minute from the background service, when the app opens and
 * after every call-audio start.
 */
object HealthMonitor {
    private const val TAG = "HealthMonitor"
    /** Short blips (network switch, reconnect, a start in progress) don't count as problems. */
    private const val OFFLINE_GRACE_MS = 2 * 60_000L
    private const val AUDIO_GRACE_MS = 150_000L
    private const val AUTO_START_EVERY_MS = 2 * 60_000L
    private const val AUTO_REPAIR_EVERY_MS = 10 * 60_000L
    /** Without Wi-Fi a full start takes up to two minutes (local hotspot): not too often. */
    private const val OFFLINE_START_EVERY_MS = 20 * 60_000L
    private const val ONGOING_CALLS = "android.permission.MANAGE_ONGOING_CALLS"

    private val worker = Executors.newSingleThreadExecutor { Thread(it, "health-check") }
    private val healer = Executors.newSingleThreadExecutor { Thread(it, "health-repair") }
    private val pending = AtomicBoolean(false)
    private val listeners = CopyOnWriteArraySet<() -> Unit>()

    @Volatile
    var issues: List<Issue> = emptyList()
        private set

    private var offlineSince: Long? = null
    private var audioDownSince: Long? = null
    private var lastAutoStart = 0L
    private var lastAutoRepair = 0L
    private var lastOfflineStart = 0L

    fun addListener(listener: () -> Unit) = listeners.add(listener)
    fun removeListener(listener: () -> Unit) = listeners.remove(listener)

    /** Checks off the calling thread; extra requests while one is queued are merged. */
    fun checkSoon(context: Context) {
        val app = context.applicationContext
        if (!pending.compareAndSet(false, true)) return
        worker.execute {
            pending.set(false)
            runCatching { check(app) }.onFailure { Log.w(TAG, "health check failed", it) }
        }
    }

    /** Blocking (local socket, content queries). */
    @Synchronized
    fun check(context: Context): List<Issue> {
        val found = detect(context)
        issues = found
        HealthNotifier.sync(context, found)
        listeners.forEach { it() }
        selfHeal(context, found)
        return found
    }

    private fun detect(context: Context): List<Issue> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return listOf(Issues.unsupported)
        val now = System.currentTimeMillis()
        val out = mutableListOf<Issue>()
        if (!context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) out += Issues.notificationsOff

        val paired = GatewayConfigStore(context).load().deviceToken.isNotBlank()
        if (!paired) {
            out += Issues.notConnected
            offlineSince = null
        } else {
            if (GatewayRuntime.isConnected()) {
                offlineSince = null
            } else {
                val since = offlineSince ?: now.also { offlineSince = it }
                if (now - since > OFFLINE_GRACE_MS) out += Issues.offline
            }
            val lic = LicenseManager.cached(context)
            if (LicenseManager.hasKey(context) && lic != null && !lic.valid) out += Issues.licence(lic.message)
        }

        val runtime = buildList {
            add(Manifest.permission.READ_PHONE_STATE)
            add(Manifest.permission.CALL_PHONE)
            add(Manifest.permission.READ_CONTACTS)
            add(Manifest.permission.READ_CALL_LOG)
        }
        if (runtime.any { context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }) out += Issues.permissions

        val adbPaired = ShellLauncher.isPaired(context)
        if (!adbPaired) {
            out += Issues.audioSetup
            audioDownSince = null
        } else {
            val running = CallAudioBridge.status(context) == CallAudioBridge.Status.READY
            if (running) {
                audioDownSince = null
            } else {
                val since = audioDownSince ?: now.also { audioDownSince = it }
                if (now - since > AUDIO_GRACE_MS) {
                    out += when (val last = ShellLauncher.lastResult) {
                        is ShellLauncher.Result.Failed -> Issues.audioStopped(last.reason)
                        else -> if (ShellLauncher.wifiConnected(context)) Issues.audioStopped(null) else Issues.audioNeedsWifi
                    }
                }
            }
            if (!ongoingCallsAllowed(context)) out += Issues.callsAccess
            if (!Settings.canDrawOverlays(context)) out += Issues.overlay
        }
        if (!context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)) out += Issues.battery
        return out.sortedBy { it.kind.ordinal }
    }

    /** Telecom shows us the calls only with this app-op (same check as Telecom's own). */
    fun ongoingCallsAllowed(context: Context): Boolean {
        val op = runCatching { AppOpsManager.permissionToOp(ONGOING_CALLS) }.getOrNull() ?: "android:manage_ongoing_calls"
        val mode = runCatching {
            context.getSystemService(AppOpsManager::class.java).unsafeCheckOpNoThrow(op, Process.myUid(), context.packageName)
        }.getOrElse { return true }
        return mode == AppOpsManager.MODE_ALLOWED ||
            (mode == AppOpsManager.MODE_DEFAULT && context.checkSelfPermission(ONGOING_CALLS) == PackageManager.PERMISSION_GRANTED)
    }

    /**
     * What the app fixes without the owner: restarts call audio (on mobile data too: adbd stays
     * reachable on 127.0.0.1 once set up, and every 20 minutes it tries the full start without
     * Wi-Fi), and re-grants call access.
     */
    private fun selfHeal(context: Context, found: List<Issue>) {
        if (AiSettings.load(context).mode == AiSettings.Mode.OFF || !ShellLauncher.isPaired(context)) return
        val now = System.currentTimeMillis()
        val idle = CallRegistry.snapshot().isEmpty()
        val audioDown = audioDownSince != null
        if (audioDown && now - lastAutoStart > AUTO_START_EVERY_MS) {
            lastAutoStart = now
            val offline = idle && !ShellLauncher.wifiConnected(context) && now - lastOfflineStart > OFFLINE_START_EVERY_MS
            if (offline) lastOfflineStart = now
            healer.execute { Log.i(TAG, "auto start call audio (offline=$offline): ${ShellLauncher.ensureRunning(context, tryOffline = offline)}") }
        } else if (found.any { it.kind == IssueKind.CALLS_ACCESS } && idle && now - lastAutoRepair > AUTO_REPAIR_EVERY_MS) {
            // A fresh start of the helper re-runs the grants (needs a reachable adbd).
            lastAutoRepair = now
            CallAudioBridge.restart(context) { Log.i(TAG, "auto repair call access: $it") }
        }
    }
}
