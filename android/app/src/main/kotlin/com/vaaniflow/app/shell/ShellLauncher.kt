package com.vaaniflow.app.shell

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.vaaniflow.app.BuildConfig
import org.lsposed.hiddenapibypass.HiddenApiBypass

/**
 * Starts the shell-UID audio server through this phone's own adbd, the way Shizuku does, so a
 * single APK needs no Shizuku app, root or PC. Blocking; call off the main thread.
 *
 * Wireless debugging normally only runs on Wi-Fi. So each start also switches adbd to its classic
 * TCP mode on [TCP_PORT]; until the next reboot the app then reaches adbd on 127.0.0.1 without
 * Wi-Fi, e.g. after an app update on mobile data. adbd still accepts only authorized keys. After a
 * reboot without Wi-Fi, [OfflineWirelessDebugging] tries to bring Wireless debugging up anyway.
 *
 * Why Wi-Fi going off used to stop call audio: Android switches Wireless debugging off when Wi-Fi
 * disconnects, and when USB debugging is off too it stops adbd completely. That ends the TCP mode
 * and every process adbd started, including the audio helper. So once connected the app also
 * keeps USB debugging on ([keepAdbAlive]); adbd then keeps running on mobile data, and the helper
 * and the TCP mode survive Wi-Fi switching off. It also turns off the 7-day authorization timeout,
 * after which Android would otherwise forget the pairing.
 */
object ShellLauncher {
    private const val TAG = "ShellLauncher"
    private const val CONNECT_TIMEOUT_MS = 10_000L
    private const val PROCESS_NAME = "vaaniflow_shell"
    private const val TCP_PORT = 5555
    private const val TMP_APK = "/data/local/tmp/vaaniflow_shell.apk"
    private const val HELPER_START_MS = 30_000L
    private const val HELPER_LOG = "/data/local/tmp/vaaniflow_shell.log"
    private const val LOOPBACK_TIMEOUT_MS = 4_000L
    /** mDNS finding Wireless debugging is slow on some phones: a few tries before giving up. */
    private const val CONNECT_ATTEMPTS = 3
    private const val MDNS_TIMEOUT_MS = 8_000L
    private const val PROBE_TIMEOUT_MS = 3_000L
    /** Linux's default ephemeral range, where adbd's Wireless debugging port comes from. */
    private const val SCAN_FROM = 32_768
    private const val SCAN_TO = 60_999
    /** Longest one start attempt may take, on Wi-Fi and in the no-Wi-Fi mode (local hotspot). */
    private const val ONLINE_LIMIT_MS = 200_000L
    private const val OFFLINE_LIMIT_MS = 250_000L

    sealed interface Result {
        data object Running : Result
        data object PairingRequired : Result
        /** Not running, and starting it needs Wi-Fi (no reachable adbd without it). */
        data object NeedsWifi : Result
        data class Failed(val reason: String) : Result
    }

    fun isPaired(context: Context): Boolean = prefs(context).getBoolean(KEY_PAIRED, false)

    /** One-time pairing with the 6-digit code from "Pair device with pairing code". */
    fun pair(context: Context, port: Int, code: String) {
        cancel(context) // a stuck or long start must not block the start after pairing
        prepare()
        check(GatewayAdbManager.get(context).pair("127.0.0.1", port, code.trim())) { "pairing rejected" }
        prefs(context).edit().putBoolean(KEY_PAIRED, true).apply()
    }

    /**
     * The result of the last start attempt: false while the helper is known to be down, so incoming
     * calls ring for the owner instead of being answered by an AI that can't hear the caller.
     */
    @Volatile
    var lastKnownRunning: Boolean? = null
        internal set

    /** The last start attempt's result, so problem alerts can say why call audio is down. */
    @Volatile
    var lastResult: Result? = null
        private set

    /** What the last start attempt did, step by step (shown in the app and on the dashboard). */
    @Volatile
    var lastLog: List<String> = emptyList()
        private set
    private val log = mutableListOf<String>()

    private fun step(text: String) {
        Log.i(TAG, text)
        val time = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US).format(java.util.Date())
        synchronized(log) { log += "$time $text" }
    }

    /** Short reason why call audio is down, or null. */
    fun lastReason(): String? = (lastResult as? Result.Failed)?.reason

    /** One start at a time (concurrent launches would kill each other's server and race for the port). */
    private val lock = java.util.concurrent.locks.ReentrantLock()

    /** A start is in progress; the app shows "Starting…" with [currentStep] instead of waiting. */
    val isStarting: Boolean get() = lock.isLocked

    /** The step the current (or last) start is at, for the app. */
    fun currentStep(): String? = synchronized(log) { log.lastOrNull() }?.substringAfter(' ')

    /** Bumped by [cancel]: a start that was cancelled stops at its next step. */
    @Volatile
    private var generation = 0

    /**
     * Stops a start that is in progress (it may be stuck on a dead adb connection or in the
     * two-minute no-Wi-Fi attempt), so a new one can begin at once, e.g. right after pairing.
     */
    fun cancel(context: Context) {
        generation++
        runCatching { GatewayAdbManager.get(context).disconnect() }
    }

    /**
     * Ensures the shell server is running (re-enabling Wireless debugging if allowed).
     * [tryOffline]: without Wi-Fi, spend up to two minutes starting Wireless debugging anyway
     * (after a reboot, or when the owner opens the app). Calls in progress don't wait for that.
     *
     * Never blocks for long: when the helper already runs it returns at once, when another start
     * is in progress it waits at most [waitMs] and then reports that, and each attempt is cut off
     * after a time limit (a stuck adb read used to keep the app on "Checking…" forever).
     */
    fun ensureRunning(context: Context, tryOffline: Boolean = false, waitMs: Long = 2_000): Result {
        if (ShellClient(context).isRunning()) {
            lastKnownRunning = true
            lastResult = Result.Running
            return Result.Running
        }
        if (!lock.tryLock(waitMs, java.util.concurrent.TimeUnit.MILLISECONDS)) {
            return Result.Failed("a start is already in progress (${currentStep() ?: "starting"})")
        }
        try {
            synchronized(log) { log.clear() }
            val gen = generation
            var result = timed(context, tryOffline, gen)
            // A failure right after setup is often adbd restarting (USB debugging just switched on):
            // one more try a few seconds later, on the new adbd.
            if (result is Result.Failed && gen == generation) {
                step("retrying in 4 s after: ${result.reason}")
                Thread.sleep(4_000)
                result = timed(context, tryOffline, gen)
            }
            lastLog = synchronized(log) { log.toList() }
            if (result != Result.Running) Log.w(TAG, "shell server not running: $result")
            lastKnownRunning = result == Result.Running
            // "Needs Wi-Fi" from a quick check is expected while a fuller attempt may follow.
            if (result != Result.NeedsWifi || tryOffline || lastResult == null) lastResult = result
            return result
        } finally {
            lock.unlock()
            com.vaaniflow.app.health.HealthMonitor.checkSoon(context)
        }
    }

    /** One attempt with a time limit; on timeout the adb connection is closed so it can't hang. */
    private fun timed(context: Context, tryOffline: Boolean, gen: Int): Result {
        val limitMs = if (tryOffline && !wifiConnected(context)) OFFLINE_LIMIT_MS else ONLINE_LIMIT_MS
        val task = java.util.concurrent.FutureTask<Result>(java.util.concurrent.Callable { launch(context, tryOffline) })
        Thread(task, "shell-launch").apply { isDaemon = true }.start()
        val deadline = System.currentTimeMillis() + limitMs
        while (true) {
            try {
                return task.get(500, java.util.concurrent.TimeUnit.MILLISECONDS)
            } catch (e: java.util.concurrent.TimeoutException) {
                val cancelled = gen != generation
                if (cancelled || System.currentTimeMillis() > deadline) {
                    val at = currentStep() ?: "connecting"
                    step(if (cancelled) "cancelled" else "timed out after ${limitMs / 1000} s")
                    runCatching { GatewayAdbManager.get(context).disconnect() } // unblocks stuck reads
                    task.cancel(true)
                    return Result.Failed(if (cancelled) "cancelled" else "timed out at: $at")
                }
            } catch (e: java.util.concurrent.ExecutionException) {
                return Result.Failed(e.cause?.message ?: e.toString())
            }
        }
    }

    private fun launch(context: Context, tryOffline: Boolean): Result {
        val client = ShellClient(context)
        // One missed ping (a busy phone, the helper starting a call) must not kill a helper that
        // is streaming a call: the relaunch below stops the running one first.
        for (attempt in 0 until 3) {
            if (client.isRunning()) return Result.Running
            if (attempt < 2) Thread.sleep(400)
        }
        if (!isPaired(context)) return Result.PairingRequired

        val adb = GatewayAdbManager.get(context)
        return try {
            prepare()
            if (!adb.isConnected && !connectLoopback(adb)) {
                step(if (wifiConnected(context)) "no adbd on 127.0.0.1:$TCP_PORT; using Wireless debugging (Wi-Fi connected)" else "no adbd on 127.0.0.1:$TCP_PORT and no Wi-Fi")
                if (wifiConnected(context)) {
                    if (!connectWireless(context, adb)) {
                        return Result.Failed("Wireless debugging not reachable. In Developer options turn Wireless debugging off and on again" +
                            (if (isColorOs()) ", and turn on \"Disable permission monitoring\"" else "") + ".")
                    }
                } else if (!tryOffline || !OfflineWirelessDebugging.connect(context, adb)) {
                    return Result.NeedsWifi
                }
                switchToTcpMode(context, adb)
            }
            keepAdbAlive(context, adb)
            step("connected to adbd")
            grantSelfPermissions(context, adb)
            client.exit() // a stale server from an older install still holds the port
            // First from the installed APK; some phones (Oppo/ColorOS among them) don't let the
            // shell run code from the app's folder, so then from a copy in /data/local/tmp,
            // which the shell owns (Shizuku starts the same way).
            val apk = context.applicationInfo.sourceDir
            // Three ways to start it: from the app folder, from a copy the shell owns, and the
            // copy again detached another way (some phones end setsid'd children with adb).
            val ways = listOf(apk to false, TMP_APK to false, TMP_APK to true)
            var copied = false
            for ((n, way) in ways.withIndex()) {
                val (path, plainNohup) = way
                if (path == TMP_APK && !copied) {
                    val copy = shell(adb, "cp '$apk' $TMP_APK && chmod 644 $TMP_APK && echo copied")
                    copied = copy.contains("copied")
                    step(if (copied) "copied the app to $TMP_APK" else "could not copy the app: ${copy.trim().take(150)}")
                    if (!copied) continue
                }
                val out = shell(adb, launchCommand(path, client, plainNohup))
                if (out.isNotBlank()) step("launch output: ${out.trim().take(200)}")
                when (waitForHelper(client, adb)) {
                    true -> {
                        step("audio helper running (way ${n + 1})")
                        return Result.Running
                    }
                    false -> {
                        step("audio helper stopped right after starting")
                        runCatching { adb.disconnect() }
                        return Result.Failed("audio helper stopped right after starting (adbd restarted)")
                    }
                    null -> step("audio helper did not start (way ${n + 1}): ${helperDiagnosis(adb)}")
                }
            }
            // Run the helper in the foreground once: whatever stops it is printed straight back.
            val check = runCatching {
                shell(adb, "T=$(command -v timeout); CLASSPATH='${if (copied) TMP_APK else apk}' ${'$'}T ${'$'}{T:+40} app_process /system/bin ${ShellServerMain::class.java.name} --check 2>&1 | tail -c 900; echo \"exit=$?\"")
            }.getOrElse { "self-test could not run: ${it.message}" }.replace(Regex("\\s+"), " ").trim()
            step("self-test: ${check.take(400)}")
            Result.Failed("audio helper did not start. Self-test: ${check.take(500)} | ${helperDiagnosis(adb)}")
        } catch (e: io.github.muntashirakon.adb.AdbPairingRequiredException) {
            step("adbd says this phone must be paired again")
            prefs(context).edit().putBoolean(KEY_PAIRED, false).apply()
            Result.PairingRequired
        } catch (e: Exception) {
            Log.e(TAG, "launch failed", e)
            step("failed: ${e.message ?: e}")
            runCatching { adb.disconnect() } // a dead connection (network switched) would be reused otherwise
            Result.Failed(e.message ?: e.toString())
        }
    }

    /**
     * true: running (and still running a few seconds later), false: came up then died (adbd
     * restarted), null: never answered. Loading the app's code without a precompiled copy takes
     * several seconds on slower phones, so this waits up to 20 s.
     */
    private fun waitForHelper(client: ShellClient, adb: GatewayAdbManager): Boolean? {
        // A fresh install has no precompiled code for the helper: the first start can take
        // half a minute on slower phones. Keep waiting while its process exists.
        val started = System.currentTimeMillis()
        while (System.currentTimeMillis() - started < HELPER_START_MS) {
            if (client.isRunning()) {
                // Some phones restart adbd a moment later (USB setting applied late), which
                // ends the helper: make sure it is still up before saying it runs.
                Thread.sleep(4_000)
                return client.isRunning()
            }
            Thread.sleep(300)
            val elapsed = System.currentTimeMillis() - started
            if (elapsed > 8_000 && elapsed % 4_000 < 300 && !helperProcessExists(adb)) {
                step("helper process ended after ${elapsed / 1000} s")
                return null
            }
        }
        return null
    }

    private fun helperProcessExists(adb: GatewayAdbManager): Boolean = runCatching {
        shell(adb, "ps -A -o ARGS 2>/dev/null | grep -c '^$PROCESS_NAME' || ps -A | grep -c '$PROCESS_NAME'").trim()
            .lineSequence().firstOrNull()?.trim()?.toIntOrNull()?.let { it > 0 } ?: true
    }.getOrDefault(true)

    /** The helper's own last words (its log file) and whether its process exists. */
    private fun helperDiagnosis(adb: GatewayAdbManager): String {
        val out = runCatching {
            shell(
                adb,
                "echo \"running=$(ps -A 2>/dev/null | grep -c $PROCESS_NAME)\"; echo \"log: $(tail -c 500 $HELPER_LOG 2>/dev/null)\"; " +
                    "echo \"system: $(logcat -d -t 3000 2>/dev/null | grep -v -E 'adbd|ShellLauncher|CallDiagnostics' | grep -E 'VaaniFlowShell|AndroidRuntime|app_process|$PROCESS_NAME|ShellServerMain' | tail -6)\"",
            )
        }.getOrDefault("")
        return out.replace(Regex("\\s+"), " ").trim().take(900).ifBlank { "no output" }
    }

    private fun launchCommand(apk: String, client: ShellClient, plainNohup: Boolean = false): String {
        val main = ShellServerMain::class.java.name
        // Process names are truncated to 15 chars (`pkill -x` never matches); match the cmdline
        // instead, anchored so the launching shell's own command line can't match. Output goes
        // to a log file so a start that fails can say why. nohup where setsid is missing.
        val start = "CLASSPATH='$apk' app_process /system/bin --nice-name=$PROCESS_NAME $main " +
            "${client.port} '${client.token}' ${client.version}"
        val kill = "pkill -f '^$PROCESS_NAME'; sleep 0.3; "
        return if (plainNohup) {
            "$kill(nohup sh -c \"$start\" </dev/null >$HELPER_LOG 2>&1 &) ; sleep 0.5"
        } else {
            val detach = "$(command -v setsid || command -v nohup)"
            "$kill$detach $start </dev/null >$HELPER_LOG 2>&1 &"
        }
    }

    /** adbd in classic TCP mode, reachable over loopback on any network. */
    private fun connectLoopback(adb: GatewayAdbManager): Boolean =
        runCatching {
            adb.setTimeout(LOOPBACK_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
            adb.connect("127.0.0.1", TCP_PORT)
        }.onFailure { Log.i(TAG, "no adbd on 127.0.0.1:$TCP_PORT (${it.message})") }
            .getOrDefault(false)
            .also { adb.setTimeout(CONNECT_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS) }

    /**
     * Like `adb tcpip 5555`: adbd restarts listening on TCP as well. Must happen before the server
     * starts, since restarting adbd ends the processes it launched. If this phone refuses (or the
     * loopback connection fails), reconnect over Wireless debugging and carry on as before.
     */
    private fun switchToTcpMode(context: Context, adb: GatewayAdbManager) {
        runCatching { shell(adb, "", service = "tcpip:$TCP_PORT") }
            .onFailure { Log.w(TAG, "tcpip request failed", it) }
        runCatching { adb.disconnect() }
        repeat(10) {
            Thread.sleep(700)
            if (connectLoopback(adb)) {
                step("adbd in TCP mode on 127.0.0.1:$TCP_PORT")
                return
            }
        }
        step("this phone refused TCP mode; staying on Wireless debugging (needs Wi-Fi)")
        enableWirelessDebugging(context)
        check(adb.isConnected || adb.autoConnect(context, CONNECT_TIMEOUT_MS)) { "Wireless debugging dropped" }
    }

    /** Wireless debugging over mDNS, with a few tries (it is slow to show up on some phones). */
    private fun connectWireless(context: Context, adb: GatewayAdbManager): Boolean {
        var scanned = false
        repeat(CONNECT_ATTEMPTS) { attempt ->
            enableWirelessDebugging(context)
            // 1. The port that worked last time, and the one Android publishes (where apps may read it).
            val known = listOfNotNull(
                prefs(context).getInt(KEY_TLS_PORT, 0).takeIf { it > 0 },
                systemProperty("service.adb.tls.port")?.toIntOrNull()?.takeIf { it > 0 },
            ).distinct()
            for (port in known) if (tryTlsPort(context, adb, port, "saved")) return true
            // 2. mDNS, the normal way. Oppo/Realme/OnePlus (ColorOS) and some others don't answer it
            //    reliably, especially while mobile data is on next to Wi-Fi.
            val ok = runCatching { adb.autoConnect(context, MDNS_TIMEOUT_MS) }
                .onFailure {
                    if (it is io.github.muntashirakon.adb.AdbPairingRequiredException) throw it
                    step("mDNS didn't find Wireless debugging (try ${attempt + 1}): ${it.message}")
                }
                .getOrDefault(false)
            if (ok && adb.isConnected) {
                step("connected to Wireless debugging (mDNS)")
                return true
            }
            runCatching { adb.disconnect() }
            // 3. Without mDNS: Wireless debugging also listens on 127.0.0.1, on a port from the
            //    phone's ephemeral range. Find the open ports there and try each one.
            if (!scanned) {
                scanned = true
                if (scanLoopback(context, adb)) return true
            }
            Thread.sleep(1_500)
        }
        return false
    }

    private fun tryTlsPort(context: Context, adb: GatewayAdbManager, port: Int, how: String): Boolean {
        val ok = runCatching {
            adb.setTimeout(PROBE_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
            adb.connect("127.0.0.1", port)
        }.onFailure { if (it is io.github.muntashirakon.adb.AdbPairingRequiredException) throw it }
            .getOrDefault(false)
            .also { adb.setTimeout(CONNECT_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS) }
        if (ok && adb.isConnected) {
            prefs(context).edit().putInt(KEY_TLS_PORT, port).apply()
            step("connected to Wireless debugging on port $port ($how)")
            return true
        }
        runCatching { adb.disconnect() }
        return false
    }

    /** Open TCP ports on 127.0.0.1 in the ephemeral range, then an adb handshake on each. */
    private fun scanLoopback(context: Context, adb: GatewayAdbManager): Boolean {
        val started = System.currentTimeMillis()
        val open = java.util.concurrent.ConcurrentSkipListSet<Int>()
        val pool = java.util.concurrent.Executors.newFixedThreadPool(64)
        try {
            for (port in SCAN_FROM..SCAN_TO) {
                pool.execute {
                    runCatching {
                        java.net.Socket().use { it.connect(java.net.InetSocketAddress("127.0.0.1", port), 250) }
                        open += port
                    }
                }
            }
            pool.shutdown()
            pool.awaitTermination(30, java.util.concurrent.TimeUnit.SECONDS)
        } finally {
            pool.shutdownNow()
        }
        val candidates = open.filter { it != ShellClient.DEFAULT_PORT }.take(20)
        step("port scan: ${candidates.size} open port(s) in ${(System.currentTimeMillis() - started) / 1000} s ${candidates.take(8)}")
        for (port in candidates) if (tryTlsPort(context, adb, port, "port scan")) return true
        return false
    }

    /**
     * Keeps adbd running when Wi-Fi goes away: with USB debugging off, Android stops adbd (and the
     * audio helper with it) as soon as Wireless debugging switches off on Wi-Fi loss. Also stops
     * Android from forgetting the pairing after 7 days. Best effort; restores the loopback
     * connection if the phone restarts adbd while applying it.
     */
    private fun keepAdbAlive(context: Context, adb: GatewayAdbManager) {
        val cr = context.contentResolver
        val usbOn = runCatching { Settings.Global.getInt(cr, Settings.Global.ADB_ENABLED, 0) == 1 }.getOrDefault(false)
        val noTimeout = runCatching { Settings.Global.getLong(cr, ADB_ALLOWED_CONNECTION_TIME, -1L) == 0L }.getOrDefault(false)
        if (usbOn && noTimeout) return
        val commands = buildList {
            if (!usbOn) add("settings put global ${Settings.Global.ADB_ENABLED} 1")
            if (!noTimeout) add("settings put global $ADB_ALLOWED_CONNECTION_TIME 0")
        }
        runCatching { shell(adb, commands.joinToString("; ")) }
            .onSuccess { step("USB debugging on, authorization timeout off (keeps audio running without Wi-Fi)") }
            .onFailure { step("could not switch on USB debugging: ${it.message}") }
        // Turning on USB debugging makes some phones restart adbd a few seconds later. Wait for
        // that, then connect again (TCP mode survives an adbd restart until reboot).
        runCatching { adb.disconnect() }
        repeat(6) { i ->
            Thread.sleep(if (i == 0) 4_000 else 2_000)
            if (connectLoopback(adb) || (wifiConnected(context) && connectWireless(context, adb))) return
        }
        error("adbd restarted and could not be reached again")
    }

    /**
     * Any Wi-Fi network is connected, even one without internet (a hotspot, or Wi-Fi while mobile
     * data is the default network). Wireless debugging only needs the Wi-Fi link, not internet.
     */
    fun wifiConnected(context: Context): Boolean {
        val connectivity = context.getSystemService(ConnectivityManager::class.java) ?: return false
        @Suppress("DEPRECATION")
        return runCatching {
            connectivity.allNetworks.any { network ->
                connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            }
        }.getOrDefault(false)
    }

    /**
     * Once paired, the app has adb (shell) powers, so it grants its own runtime permissions, lets
     * Telecom show it the phone's calls (MANAGE_ONGOING_CALLS) while the phone's own dialer stays
     * the default phone app, allows the floating "Give to AI" button and whitelists itself from
     * battery optimisation. This is why the user only pairs once and never taps through permission
     * popups. Each command is best-effort: a phone that refuses one still works.
     */
    private fun grantSelfPermissions(context: Context, adb: GatewayAdbManager) {
        val pkg = BuildConfig.APPLICATION_ID
        // WRITE_SECURE_SETTINGS lets the app turn Wireless debugging back on after a reboot.
        val runtime = listOf(
            Manifest.permission.WRITE_SECURE_SETTINGS,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.CALL_PHONE,
            Manifest.permission.ANSWER_PHONE_CALLS,
            Manifest.permission.POST_NOTIFICATIONS,
            "android.permission.WRITE_CALL_LOG",
            "android.permission.READ_PHONE_NUMBERS",
            // The local-only hotspot used to restart without Wi-Fi.
            if (Build.VERSION.SDK_INT >= 33) "android.permission.NEARBY_WIFI_DEVICES" else Manifest.permission.ACCESS_FINE_LOCATION,
        )
        for (p in runtime) runCatching { shell(adb, "pm grant $pkg $p") }
        if (context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) != PackageManager.PERMISSION_GRANTED) {
            step(
                "phone refused the settings permission" + when {
                    isColorOs() -> ": turn on Developer options → Disable permission monitoring, then tap Start"
                    Build.MANUFACTURER.equals("xiaomi", true) || Build.MANUFACTURER.equals("redmi", true) || Build.MANUFACTURER.equals("poco", true) ->
                        ": turn on Developer options → USB debugging (Security settings), then tap Start"
                    else -> ""
                },
            )
        } else step("permissions granted")
        // Telecom binds our non-UI InCallService next to the phone's own dialer (Android 12+).
        runCatching { shell(adb, "appops set $pkg MANAGE_ONGOING_CALLS allow") }
        // Older VaaniFlow versions made themselves the default phone app: give it back.
        giveBackDefaultDialer(context, adb, pkg)
        // The floating "Give to AI" button over the dialer's call screen.
        runCatching { shell(adb, "appops set $pkg SYSTEM_ALERT_WINDOW allow") }
        // Keep running in the background so the phone stays online for AI calls.
        runCatching { shell(adb, "dumpsys deviceidle whitelist +$pkg") }
        runCatching { shell(adb, "cmd appops set $pkg RUN_IN_BACKGROUND allow") }
        runCatching { shell(adb, "cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow") }
    }

    private fun giveBackDefaultDialer(context: Context, adb: GatewayAdbManager, pkg: String) {
        val roles = context.getSystemService(android.app.role.RoleManager::class.java) ?: return
        if (!runCatching { roles.isRoleHeld(android.app.role.RoleManager.ROLE_DIALER) }.getOrDefault(false)) return
        val system = context.getSystemService(android.telecom.TelecomManager::class.java)?.systemDialerPackage
        if (system.isNullOrBlank() || system == pkg) return
        runCatching { shell(adb, "cmd role add-role-holder android.app.role.DIALER $system") }
            .onSuccess { Log.i(TAG, "default phone app given back to $system") }
    }

    private fun enableWirelessDebugging(context: Context) {
        val granted = context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) return
        runCatching {
            if (Settings.Global.getInt(context.contentResolver, ADB_WIFI_ENABLED, 0) != 1) {
                Settings.Global.putInt(context.contentResolver, ADB_WIFI_ENABLED, 1)
                Thread.sleep(1_500) // let adbd start the TLS listener
            }
        }.onFailure { Log.w(TAG, "could not enable wireless debugging", it) }
    }

    /** Runs a command and returns its output; libadb reports normal end-of-output as "Stream closed". */
    private fun shell(adb: GatewayAdbManager, command: String, service: String = "shell:$command"): String {
        val output = StringBuilder()
        val stream = adb.openStream(service)
        try {
            val buffer = ByteArray(4096)
            val input = stream.openInputStream()
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                output.append(String(buffer, 0, n))
            }
        } catch (e: java.io.IOException) {
            if (!stream.isClosed && e.message?.contains("closed", ignoreCase = true) != true) throw e
        } finally {
            runCatching { stream.close() }
        }
        if (output.isNotBlank()) Log.i(TAG, "shell output: ${output.trim()}")
        return output.toString()
    }

    /** Oppo, Realme and OnePlus (ColorOS / RealmeUI / OxygenOS 12+). */
    fun isColorOs(): Boolean = Build.MANUFACTURER.lowercase() in setOf("oppo", "realme", "oneplus")

    private fun systemProperty(name: String): String? = runCatching {
        Class.forName("android.os.SystemProperties").getMethod("get", String::class.java).invoke(null, name) as String
    }.getOrNull()?.takeIf { it.isNotBlank() }

    /** libadb reaches the platform Conscrypt through hidden APIs. */
    private fun prepare() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) HiddenApiBypass.addHiddenApiExemptions("L")
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences("shell_server", Context.MODE_PRIVATE)

    private const val KEY_PAIRED = "paired"
    private const val KEY_TLS_PORT = "tls_port"
    private const val ADB_WIFI_ENABLED = "adb_wifi_enabled"
    /** "Disable adb authorization timeout" in Developer options when 0. */
    private const val ADB_ALLOWED_CONNECTION_TIME = "adb_allowed_connection_time"
}
