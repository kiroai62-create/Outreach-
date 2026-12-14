package com.vaaniflow.app.shell

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.HandlerThread
import android.provider.Settings
import android.util.Log
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Starts Wireless debugging without a Wi-Fi network, so the call-audio helper comes back after a
 * reboot on mobile data. Best effort: some phones refuse, and then the app asks for Wi-Fi once.
 *
 * Android turns Wireless debugging off again right after `adb_wifi_enabled` is set while no Wi-Fi
 * network is connected, but there is a short window before it does. Writing the setting every
 * 20 ms lands writes in that window until adbd stays up long enough to be found and connected.
 * mDNS discovery needs a network interface, so a local-only hotspot (no internet, no data) is held
 * for the attempt. Once connected, [ShellLauncher] switches adbd to its classic TCP mode, which
 * stays until the next reboot whatever the network.
 *
 * The approach (cadence, burst, two-minute window, local-only hotspot) follows Shizuku-Next's
 * "start without Wi-Fi" (github.com/rushiranpise/Shizuku-Next, ForcedWirelessDebugging.kt,
 * Apache-2.0), which documents it as a known platform behaviour rather than an API.
 */
internal object OfflineWirelessDebugging {
    private const val TAG = "OfflineWirelessDebug"
    private const val KEY = "adb_wifi_enabled"
    private const val BURST_COUNT = 80
    private const val INTERVAL_MS = 20L
    private const val WINDOW_MS = 120_000L
    private const val DISCOVERY_TIMEOUT_MS = 8_000L
    private const val HOTSPOT_TIMEOUT_MS = 12_000L

    /** Blocking, up to about two minutes. True when [adb] ends up connected. */
    fun connect(context: Context, adb: GatewayAdbManager): Boolean {
        if (context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) != PackageManager.PERMISSION_GRANTED) {
            Log.i(TAG, "no WRITE_SECURE_SETTINGS yet (pair once on Wi-Fi)")
            return false
        }
        val callbacks = HandlerThread("offline-adb").apply { start() }
        val hotspot = startHotspot(context, Handler(callbacks.looper))
        val stop = AtomicBoolean(false)
        val nudger = Thread({ nudge(context, stop) }, "offline-adb-nudge").apply { start() }
        try {
            val deadline = System.currentTimeMillis() + WINDOW_MS
            while (System.currentTimeMillis() < deadline) {
                val connected = runCatching { adb.autoConnect(context, DISCOVERY_TIMEOUT_MS) }
                    .onFailure { Log.d(TAG, "not found yet: ${it.message}") }
                    .getOrDefault(false)
                if (connected && adb.isConnected) {
                    Log.i(TAG, "connected to Wireless debugging without Wi-Fi")
                    return true
                }
                runCatching { adb.disconnect() }
            }
            Log.w(TAG, "Wireless debugging did not stay up without Wi-Fi")
            return false
        } finally {
            stop.set(true)
            runCatching { nudger.join(1_000) }
            runCatching { hotspot?.close() }
            callbacks.quitSafely()
        }
    }

    /** Asks for Wireless debugging whenever Android has switched it back off. */
    private fun nudge(context: Context, stop: AtomicBoolean) {
        val cr = context.contentResolver
        var writes = 0
        var passes = 0
        while (!stop.get()) {
            passes++
            val on = runCatching { Settings.Global.getInt(cr, KEY, 0) == 1 }.getOrDefault(false)
            if (!on) {
                if (runCatching { Settings.Global.putInt(cr, KEY, 1) }.isFailure) return
                writes++
            }
            // The first [BURST_COUNT] passes are the measured burst; then the same cadence continues.
            Thread.sleep(INTERVAL_MS)
            if (passes == BURST_COUNT) Log.i(TAG, "burst done: $writes writes")
        }
        Log.i(TAG, "asked for Wireless debugging $writes times in $passes passes")
    }

    /** A local-only hotspot gives mDNS an interface; null when the phone refuses (we still try). */
    private fun startHotspot(context: Context, handler: Handler): WifiManager.LocalOnlyHotspotReservation? {
        val wifi = context.applicationContext.getSystemService(WifiManager::class.java) ?: return null
        var reservation: WifiManager.LocalOnlyHotspotReservation? = null
        val latch = CountDownLatch(1)
        val gaveUp = AtomicBoolean(false)
        runCatching {
            wifi.startLocalOnlyHotspot(object : WifiManager.LocalOnlyHotspotCallback() {
                override fun onStarted(res: WifiManager.LocalOnlyHotspotReservation) {
                    // Too late: the attempt went on without it, so don't leave a hotspot running.
                    if (gaveUp.get()) return res.close()
                    reservation = res
                    latch.countDown()
                }

                override fun onStopped() = latch.countDown()

                override fun onFailed(reason: Int) {
                    Log.w(TAG, "local-only hotspot refused ($reason)")
                    latch.countDown()
                }
            }, handler)
        }.onFailure {
            Log.w(TAG, "local-only hotspot unavailable: ${it.message}")
            return null
        }
        if (!latch.await(HOTSPOT_TIMEOUT_MS, TimeUnit.MILLISECONDS)) gaveUp.set(true)
        if (reservation != null) Log.i(TAG, "local-only hotspot up")
        return reservation
    }
}
