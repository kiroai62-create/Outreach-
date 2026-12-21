package com.vaaniflow.app

import android.Manifest
import android.app.AlertDialog
import android.app.TimePickerDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import com.vaaniflow.app.ai.AiSettings
import com.vaaniflow.app.audio.CallAudioBridge
import com.vaaniflow.app.config.GatewayConfig
import com.vaaniflow.app.config.GatewayConfigStore
import com.vaaniflow.app.config.GatewayPairing
import com.vaaniflow.app.data.PhoneData
import com.vaaniflow.app.health.HealthMonitor
import com.vaaniflow.app.health.IssueKind
import com.vaaniflow.app.license.LicenseManager
import com.vaaniflow.app.shell.PairingService
import com.vaaniflow.app.shell.ShellLauncher
import com.vaaniflow.app.telecom.CallCommandController
import com.vaaniflow.app.transport.GatewayConnectionService
import com.vaaniflow.app.transport.GatewayRuntime
import com.vaaniflow.app.ui.HomeActions
import com.vaaniflow.app.ui.HomeScreen
import com.vaaniflow.app.ui.HomeState
import com.vaaniflow.app.ui.HomeTab
import com.vaaniflow.app.ui.SetupActions
import com.vaaniflow.app.ui.SetupState
import com.vaaniflow.app.ui.VaaniTheme
import com.vaaniflow.protocol.CommandAction
import com.vaaniflow.protocol.GatewayCommand
import java.util.UUID
import java.util.concurrent.Executors

/**
 * The VaaniFlow app: the AI tab (when the AI answers, personal-call rules and the one-time setup),
 * plus favourites, recents, contacts and a keypad. The phone's own dialer stays the phone app.
 */
class DialerActivity : ComponentActivity() {
    companion object {
        const val EXTRA_TAB = "tab"
        /** A problem notification was tapped: go straight to its fix (an [IssueKind] name). */
        const val EXTRA_FIX = "fix"
        private const val REQUEST_PERMISSIONS = 1002
        private const val REQUEST_NOTIFICATIONS = 1003
        private const val EXTRA_DEBUG_WS_URL = "debug_gateway_ws_url"
        private const val EXTRA_DEBUG_DEVICE_ID = "debug_gateway_device_id"
        private const val EXTRA_DEBUG_DEVICE_TOKEN = "debug_gateway_device_token"
        /** Background / autostart screens of phone makers' own power managers (first one found is opened). */
        private val OEM_BACKGROUND_SCREENS = listOf(
            "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
            "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
            "com.oplus.battery" to "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity",
            "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            "com.samsung.android.lool" to "com.samsung.android.sm.battery.ui.BatteryActivity",
        )
        private val PHONE_PERMISSIONS = buildList {
            add(Manifest.permission.CALL_PHONE)
            add(Manifest.permission.READ_CONTACTS)
            add(Manifest.permission.READ_CALL_LOG)
            add(Manifest.permission.READ_PHONE_STATE)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private lateinit var configStore: GatewayConfigStore
    private lateinit var controller: CallCommandController
    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private val audioCheck = Executors.newSingleThreadExecutor()

    private var home by mutableStateOf(HomeState())
    private var dialNumber by mutableStateOf<String?>(null)
    private var initialTab = HomeTab.ASSISTANT
    private var pairingMessage: String? = null
    private var audioStatus: CallAudioBridge.Status? = null
    private var needsWifi = false
    private var wifiDialog: AlertDialog? = null
    private var wifiPromptShown = false
    /** Opening the app off Wi-Fi first tries to start call audio without Wi-Fi, once per visit. */
    private var offlineTried = false
    private var pendingDial: String? = null

    private val ticker = object : Runnable {
        override fun run() {
            refreshSetup()
            HealthMonitor.checkSoon(this@DialerActivity)
            // A start running elsewhere (boot, health check, pairing) ends: show its result.
            if (audioStatus != CallAudioBridge.Status.READY) audioCheck.execute {
                val status = CallAudioBridge.status(this@DialerActivity)
                runOnUiThread { if (status != audioStatus) { audioStatus = status; refreshSetup() } }
            }
            handler.postDelayed(this, 3_000)
        }
    }

    private val healthListener: () -> Unit = { runOnUiThread { home = home.copy(issues = HealthMonitor.issues) } }

    private val dataObserver = object : ContentObserver(handler) {
        override fun onChange(selfChange: Boolean) = loadPhoneData()
    }

    private val wifiCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            runOnUiThread {
                wifiDialog?.dismiss()
                if (audioStatus == CallAudioBridge.Status.STOPPED) refreshAudioStatus() else refreshSetup()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        configStore = GatewayConfigStore(this)
        controller = CallCommandController(this)
        applyDebugGatewayConfig(intent)
        initialTab = when (intent.getStringExtra(EXTRA_TAB)) {
            "assistant" -> HomeTab.ASSISTANT
            "contacts" -> HomeTab.CONTACTS
            "favourites" -> HomeTab.FAVOURITES
            "recents" -> HomeTab.RECENTS
            else -> HomeTab.ASSISTANT
        }
        applyPairingIntent(intent)
        home = home.copy(issues = HealthMonitor.issues)
        setContent {
            VaaniTheme {
                HomeScreen(home, homeActions(), initialTab, dialNumber) { dialNumber = null }
            }
        }
        // A fix opened from a notification asks for what it needs itself.
        if (!applyFixIntent(intent) && PHONE_PERMISSIONS.any { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }) {
            requestPermissions(PHONE_PERMISSIONS.toTypedArray(), REQUEST_PERMISSIONS)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyDebugGatewayConfig(intent)
        applyPairingIntent(intent)
        applyFixIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        wifiPromptShown = false
        loadPhoneData()
        refreshSetup()
        refreshAudioStatus()
        if (LicenseManager.hasKey(this)) io.execute { LicenseManager.refresh(this); runOnUiThread(::refreshSetup) }
        handler.post(ticker)
        HealthMonitor.addListener(healthListener)
        runCatching {
            contentResolver.registerContentObserver(CallLog.Calls.CONTENT_URI, true, dataObserver)
            contentResolver.registerContentObserver(ContactsContract.Contacts.CONTENT_URI, true, dataObserver)
        }
        runCatching {
            getSystemService(ConnectivityManager::class.java).registerNetworkCallback(
                NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), wifiCallback,
            )
        }
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        HealthMonitor.removeListener(healthListener)
        runCatching { contentResolver.unregisterContentObserver(dataObserver) }
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(wifiCallback) }
        wifiDialog?.dismiss()
        super.onPause()
    }

    private fun homeActions() = HomeActions(
        call = ::requestOrDial,
        message = { n -> runCatching { startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:${Uri.encode(n)}"))) } },
        addContact = { n ->
            runCatching {
                startActivity(Intent(ContactsContract.Intents.Insert.ACTION).setType(ContactsContract.RawContacts.CONTENT_TYPE).apply { if (n.isNotBlank()) putExtra(ContactsContract.Intents.Insert.PHONE, n) })
            }.onFailure { toast("No contacts app found") }
        },
        openContact = { c -> runCatching { startActivity(Intent(Intent.ACTION_VIEW, PhoneData.contactUri(c))) }.onFailure { requestOrDial(c.numbers.first().number) } },
        requestPermissions = { requestPermissions(PHONE_PERMISSIONS.toTypedArray(), REQUEST_PERMISSIONS) },
        setup = SetupActions(
            scanQr = ::scanPairingQr,
            audio = { if (audioStatus == CallAudioBridge.Status.STOPPED) restartAudio() else startAudioSetup() },
            battery = ::requestBackgroundRunning,
            saveAdvanced = { ws, id, token ->
                configStore.save(GatewayConfig(wsUrl = ws, deviceId = id, deviceToken = token))
                GatewayRuntime.reconfigure()
                toast("Saved. Reconnecting.")
            },
            restartAudio = ::restartAudio,
            pickTime = { minute, done -> TimePickerDialog(this, { _, h, m -> done(h * 60 + m) }, minute / 60, minute % 60, false).show() },
        ),
        saveAi = { AiSettings.save(this, it); home = home.copy(ai = it); GatewayConnectionService.start(this) },
        star = { contact, starred ->
            io.execute {
                runCatching {
                    val values = android.content.ContentValues().apply { put(ContactsContract.Contacts.STARRED, if (starred) 1 else 0) }
                    contentResolver.update(ContactsContract.Contacts.CONTENT_URI, values, "${ContactsContract.Contacts._ID} = ?", arrayOf(contact.id.toString()))
                }
                loadPhoneData()
            }
        },
        isBlocked = { number -> com.vaaniflow.app.data.Blocking.isBlocked(this, number) },
        setBlocked = { number, blocked ->
            // Android lets only the default phone app write the blocked list, which stays the phone's dialer.
            if (!com.vaaniflow.app.data.Blocking.canUse(this)) {
                toast("Block numbers in your phone app")
            } else {
                io.execute {
                    if (blocked) com.vaaniflow.app.data.Blocking.block(this, number) else com.vaaniflow.app.data.Blocking.unblock(this, number)
                    runOnUiThread { toast(if (blocked) "Number blocked" else "Number unblocked") }
                }
            }
        },
        blockedNumbers = { com.vaaniflow.app.data.Blocking.list(this) },
        fix = ::fix,
        checkHealth = { HealthMonitor.checkSoon(this); toast("Checking…") },
    )

    // ---- problems -------------------------------------------------------------------------

    private fun applyFixIntent(intent: Intent): Boolean {
        val kind = intent.getStringExtra(EXTRA_FIX)?.let { runCatching { IssueKind.valueOf(it) }.getOrNull() } ?: return false
        intent.removeExtra(EXTRA_FIX)
        handler.post { fix(kind) }
        return true
    }

    /** Takes the user straight to the place that fixes [kind], or fixes it right away. */
    private fun fix(kind: IssueKind) {
        when (kind) {
            IssueKind.UNSUPPORTED -> toast("Use a phone with Android 12 or newer for the business SIM")
            IssueKind.NOTIFICATIONS_OFF -> openNotificationSettings()
            IssueKind.NOT_CONNECTED -> scanPairingQr()
            IssueKind.LICENCE -> {
                toast("Checking the licence…")
                io.execute { LicenseManager.refresh(this); HealthMonitor.check(this); runOnUiThread(::refreshSetup) }
            }
            IssueKind.OFFLINE -> {
                GatewayRuntime.reconfigure()
                toast("Reconnecting…")
                runCatching { startActivity(Intent(Settings.Panel.ACTION_INTERNET_CONNECTIVITY)) }
            }
            IssueKind.PERMISSIONS -> requestPermissions(PHONE_PERMISSIONS.toTypedArray(), REQUEST_PERMISSIONS)
            IssueKind.AUDIO_SETUP -> startAudioSetup()
            IssueKind.AUDIO_NEEDS_WIFI -> openWifiSettings()
            IssueKind.AUDIO_STOPPED -> restartAudio()
            IssueKind.CALLS_ACCESS -> {
                if (!com.vaaniflow.app.shell.ShellLauncher.wifiConnected(this)) toast("Repairing. If it doesn't work, connect to Wi-Fi and tap Repair again.") else toast("Repairing call access…")
                restartAudio()
            }
            IssueKind.BATTERY -> requestBackgroundRunning()
            IssueKind.OVERLAY -> runCatching { startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))) }
                .onFailure { toast("Open Settings, then Apps, then VaaniFlow, then Display over other apps") }
        }
    }

    private fun openNotificationSettings() {
        runCatching { startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)) }
            .onFailure { toast("Open Settings, then Apps, then VaaniFlow, then Notifications") }
    }

    // ---- data -----------------------------------------------------------------------------

    private fun loadPhoneData() {
        io.execute {
            val contacts = PhoneData.contacts(this)
            val recents = PhoneData.recents(this)
            val accounts = PhoneData.callAccounts(this).map { it.first.id to it.second }
            val missing = listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.READ_CALL_LOG).any { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            runOnUiThread { home = home.copy(contacts = contacts, recents = recents, accounts = accounts, missingPermissions = missing, ai = AiSettings.load(this)) }
        }
    }

    private fun refreshSetup() {
        val config = configStore.load()
        val host = runCatching { Uri.parse(config.wsUrl).host }.getOrNull() ?: config.wsUrl
        val lic = LicenseManager.cached(this)
        val licText = when {
            !LicenseManager.hasKey(this) || lic == null -> null
            lic.valid -> "Licensed to ${lic.customerName ?: "customer"}${lic.plan?.let { " · $it" } ?: ""}"
            else -> "Licence inactive: ${lic.message ?: "contact your provider"}"
        }
        val exempt = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        val (audioDone, audioText, audioAction) = when {
            // Seeing calls next to the phone's own dialer (MANAGE_ONGOING_CALLS) needs Android 12.
            Build.VERSION.SDK_INT < Build.VERSION_CODES.S -> Triple(false, "AI calls need Android 12 or newer on this phone.", null)
            else -> when (audioStatus) {
                null -> Triple(false, "Checking…", null)
                CallAudioBridge.Status.READY -> Triple(true, "Ready. AI calls stream silently to VaaniFlow.", null)
                CallAudioBridge.Status.STOPPED -> if (ShellLauncher.isStarting) Triple(false, "Starting… ${ShellLauncher.currentStep() ?: ""}".trim(), null) else if (needsWifi && !com.vaaniflow.app.shell.ShellLauncher.wifiConnected(this)) Triple(false, "Stopped. Tap Start to try without Wi-Fi (up to 2 minutes), or join any Wi-Fi once.", "Start") else Triple(false, ShellLauncher.lastReason()?.let { "Set up, but stopped: $it. Tap Start to try again." } ?: "Set up, but stopped. Tap Start.", "Start")
                CallAudioBridge.Status.SETUP_REQUIRED -> Triple(false, "One-time setup on Wi-Fi so the AI can talk on calls. We guide you step by step.", "Set up")
            }
        }
        home = home.copy(
            setup = SetupState(
                paired = config.deviceToken.isNotBlank(),
                connected = GatewayRuntime.isConnected(),
                host = host,
                pairingMessage = pairingMessage,
                licence = licText,
                licenceValid = lic?.valid ?: true,
                audioDone = audioDone, audioText = audioText, audioAction = audioAction,
                batteryDone = exempt,
                batteryText = if (exempt) "Allowed. On Vivo, Oppo or Xiaomi also turn on background running." else "Without this the phone goes offline after a few minutes.",
                batteryAction = if (exempt) "Background" else "Allow",
                wsUrl = config.wsUrl, deviceId = config.deviceId, deviceToken = config.deviceToken,
            ),
        )
    }

    // ---- calling --------------------------------------------------------------------------

    private fun requestOrDial(number: String) {
        if (number.isBlank()) return
        if (checkSelfPermission(Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            pendingDial = number
            requestPermissions(arrayOf(Manifest.permission.CALL_PHONE), REQUEST_PERMISSIONS)
            return
        }
        // A personal call: the owner talks on the phone. Telecom asks which SIM when needed.
        val command = GatewayCommand(commandId = "local_${UUID.randomUUID()}", callId = "call_${UUID.randomUUID()}", action = CommandAction.DIAL, to = number)
        controller.handle(command) { result -> if (!result.ok) runOnUiThread { toast(result.error?.replace('_', ' ') ?: "Call failed") } }
    }

    @Deprecated("Deprecated in Android API; kept for the simple permission flow.")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        loadPhoneData()
        if (requestCode == REQUEST_PERMISSIONS && checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED) pendingDial?.let(::requestOrDial)
        pendingDial = null
        if (requestCode == REQUEST_NOTIFICATIONS) {
            if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) startAudioSetup() else openNotificationSettings()
        }
        HealthMonitor.checkSoon(this)
    }

    // ---- setup (ported from the original VaaniFlow setup screen) ---------------------------

    private fun requestBackgroundRunning() {
        val exempt = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        if (!exempt) {
            @Suppress("BatteryLife")
            val ask = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            if (runCatching { startActivity(ask) }.isSuccess) return
            // Some phones hide the direct prompt: fall back to the battery optimisation list.
            if (runCatching { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }.isSuccess) {
                return toast("Find VaaniFlow, then choose Don't optimise / Unrestricted")
            }
        }
        // Vivo, Oppo, Xiaomi and others also stop background apps in their own power manager.
        for (component in OEM_BACKGROUND_SCREENS) {
            val intent = Intent().setComponent(android.content.ComponentName(component.first, component.second)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (intent.resolveActivity(packageManager) != null && runCatching { startActivity(intent) }.isSuccess) {
                return toast("Turn on VaaniFlow here so it keeps running in the background")
            }
        }
        runCatching { startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
            .onSuccess { toast("Open Battery and choose Unrestricted") }
            .onFailure { toast("Open Settings, then Apps, then VaaniFlow, then Battery") }
    }

    /** Opening the app also (re)starts a stopped audio server. It starts through Wireless debugging, which needs Wi-Fi. */
    private fun refreshAudioStatus() {
        // The quick check goes first so the row never stays on "Checking…"; starting the helper
        // runs on its own thread (it can take a minute) and must not hold up the app's other work.
        audioCheck.execute {
            var status = CallAudioBridge.status(this)
            runOnUiThread { audioStatus = status; refreshSetup() }
            var result: ShellLauncher.Result? = null
            if (status == CallAudioBridge.Status.STOPPED && !ShellLauncher.isStarting) {
                runOnUiThread(::refreshSetup)
                result = ShellLauncher.ensureRunning(applicationContext)
                status = CallAudioBridge.status(this)
            }
            GatewayRuntime.reportHealthSoon()
            runOnUiThread {
                audioStatus = status
                needsWifi = result == ShellLauncher.Result.NeedsWifi
                refreshSetup()
                if (needsWifi && configStore.load().deviceToken.isNotBlank()) {
                    if (!offlineTried) {
                        offlineTried = true
                        restartAudio() // tries without Wi-Fi first; asks for Wi-Fi only if that fails
                    } else if (!wifiPromptShown) showWifiRequired()
                }
            }
        }
    }

    private fun showWifiRequired() {
        if (isFinishing || wifiDialog?.isShowing == true) return
        wifiPromptShown = true
        val wifiOn = runCatching { getSystemService(WifiManager::class.java).isWifiEnabled }.getOrDefault(false)
        wifiDialog = AlertDialog.Builder(this)
            .setTitle("Connect to a Wi-Fi network")
            .setMessage(
                (if (wifiOn) "Wi-Fi is on, but the phone isn't connected to a network yet. " else "") +
                    "VaaniFlow starts its AI call-audio helper through Android's Wireless debugging, which normally runs only on Wi-Fi. " +
                    "Join any network for a moment (a hotspot works too). After that, AI calls work on mobile data. " +
                    "After a restart the app also tries to start it without Wi-Fi by itself.",
            )
            .setPositiveButton("Open Wi-Fi") { _, _ -> openWifiSettings() }
            .setNegativeButton("Not now", null)
            .show()
    }

    /** What the start attempt did, so the owner can send it to support (also on the dashboard). */
    private fun showStartLog(reason: String) {
        if (isFinishing) return
        val steps = ShellLauncher.lastLog.joinToString("\n")
        val text = "Reason: $reason\n\n$steps\n\nApp ${BuildConfig.VERSION_NAME} · Android ${Build.VERSION.RELEASE} · ${Build.MANUFACTURER} ${Build.MODEL}"
        AlertDialog.Builder(this)
            .setTitle("AI call audio didn't start")
            .setMessage(
                text + "\n\nTry: Developer options → turn Wireless debugging off and on, tap Start again." +
                    (if (ShellLauncher.isColorOs()) " On Oppo, Realme and OnePlus also turn on \"Disable permission monitoring\" in Developer options." else "") +
                    " Still failing: tap Set up and pair again.",
            )
            .setPositiveButton("Copy details") { _, _ ->
                getSystemService(android.content.ClipboardManager::class.java)
                    .setPrimaryClip(android.content.ClipData.newPlainText("VaaniFlow call audio", text))
                toast("Copied. Paste it in WhatsApp to send it.")
            }
            .setNegativeButton("Close", null)
            .show()
    }

    private fun openWifiSettings() {
        runCatching { startActivity(Intent(Settings.Panel.ACTION_WIFI)) }
            .recoverCatching { startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
            .onFailure { toast("Open Settings and turn on Wi-Fi") }
    }

    private fun restartAudio() {
        if (ShellLauncher.isStarting) return toast("Already starting: ${ShellLauncher.currentStep() ?: "please wait"}")
        wifiPromptShown = false
        toast(if (!ShellLauncher.wifiConnected(this)) "Starting AI call audio without Wi-Fi. This can take up to 2 minutes." else "Starting AI call audio…")
        CallAudioBridge.restart(this) { result ->
            runOnUiThread {
                if (result is ShellLauncher.Result.Failed) showStartLog(result.reason)
                if (result == ShellLauncher.Result.NeedsWifi) {
                    needsWifi = true
                    audioStatus = CallAudioBridge.Status.STOPPED
                    refreshSetup()
                    showWifiRequired()
                } else refreshAudioStatus()
            }
        }
    }

    private fun startAudioSetup() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return toast("AI calls need Android 12 or newer on this phone")
        if (!com.vaaniflow.app.shell.ShellLauncher.wifiConnected(this)) return showWifiRequired()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
            return
        }
        // The 6-digit code is typed into a notification: without notifications setup can't finish.
        if (!getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled()) {
            AlertDialog.Builder(this)
                .setTitle("Turn on notifications first")
                .setMessage("During setup you type a 6-digit code into a VaaniFlow notification. Switch on notifications for VaaniFlow, then tap Set up again.")
                .setPositiveButton("Open settings") { _, _ -> openNotificationSettings() }
                .setNegativeButton("Later", null)
                .show()
            return
        }
        // If the app was paired before (so it holds WRITE_SECURE_SETTINGS), turn on the hidden
        // Developer options itself, so the user never has to find and tap "Build number 7 times".
        enableDeveloperOptionsIfAllowed()
        showAudioSetupGuide()
    }

    private fun developerOptionsOn(): Boolean =
        runCatching { Settings.Global.getInt(contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1 }.getOrDefault(false)

    private fun enableDeveloperOptionsIfAllowed() {
        if (developerOptionsOn()) return
        if (checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) != PackageManager.PERMISSION_GRANTED) return
        runCatching { Settings.Global.putInt(contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 1) }
    }

    /**
     * One plain-language dialog that sends the user straight to the right screen. A non-technical
     * user only has to tap one button and then type the 6-digit code into the VaaniFlow bar that
     * slides down from the top. We start the pairing listener first, so that bar is ready at once.
     */
    private fun showAudioSetupGuide() {
        if (isFinishing) return
        PairingService.start(this)
        val devOn = developerOptionsOn()
        val steps = if (devOn) {
            "1.  Turn ON \"Wireless debugging\".\n" +
                "2.  Tap \"Pair device with pairing code\". A 6-digit code appears.\n" +
                "3.  A VaaniFlow bar drops down from the top of the screen. Tap it and type that 6-digit code.\n\n" +
                "That's it — this is a one-time step. Nothing else changes on your phone."
        } else {
            "First we need to switch on a hidden menu, just once:\n\n" +
                "1.  On the next screen, scroll down and tap \"Build number\" 7 times (it says \"You are now a developer\").\n" +
                "2.  Go back, open \"Developer options\" → \"Wireless debugging\" and turn it ON.\n" +
                "3.  Tap \"Pair device with pairing code\", then type the 6-digit code into the VaaniFlow bar that drops down from the top.\n\n" +
                "We'll open the right screen for you now."
        }
        val button = if (devOn) "Open Wireless debugging" else "Open settings"
        AlertDialog.Builder(this)
            .setTitle("Set up AI call audio")
            .setMessage(steps)
            .setPositiveButton(button) { _, _ -> openAudioSetupScreen(devOn) }
            .setNegativeButton("Later", null)
            .show()
    }

    /** Opens the most specific screen the phone offers: wireless debugging, else dev options, else about-phone. */
    private fun openAudioSetupScreen(devOn: Boolean) {
        val targets = buildList {
            if (devOn) add(Intent("android.settings.WIRELESS_DEBUGGING_SETTINGS"))
            add(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS))
            if (!devOn) {
                add(Intent(Settings.ACTION_DEVICE_INFO_SETTINGS)) // "About phone", where Build number lives
                add(Intent(Settings.ACTION_SETTINGS))
            }
        }
        val target = targets.firstOrNull { it.resolveActivity(packageManager) != null } ?: targets.last()
        runCatching { startActivity(target.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            .onFailure { toast("Open phone Settings, then search for \"Wireless debugging\"") }
    }

    /** Connect to the dashboard: scan its QR, or type the address and the code shown under it. */
    private fun scanPairingQr() {
        AlertDialog.Builder(this)
            .setTitle("Connect to your dashboard")
            .setMessage("Open the dashboard's Phones page. Scan the QR code, or type the address and the 8-letter code shown under it.")
            .setPositiveButton("Type code") { _, _ -> enterPairingCode() }
            .setNeutralButton("Scan QR") { _, _ -> startQrScan() }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun startQrScan() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        runCatching {
            GmsBarcodeScanning.getClient(this, options).startScan()
                .addOnSuccessListener { barcode ->
                    val invite = barcode.rawValue?.let(GatewayPairing::parse)
                    if (invite == null) {
                        toast("That QR code isn't from the dashboard. Type the code instead.")
                        enterPairingCode()
                    } else pairWith(invite)
                }
                .addOnFailureListener {
                    // Phones without Google Play services, or with an outdated one, can't scan.
                    toast("Scanner not available on this phone. Type the code instead.")
                    enterPairingCode()
                }
        }.onFailure {
            toast("Scanner not available on this phone. Type the code instead.")
            enterPairingCode()
        }
    }

    /** Manual pairing: the dashboard address and the one-time code (or the whole pairing link pasted). */
    private fun enterPairingCode() {
        val prefs = getSharedPreferences("pairing", MODE_PRIVATE)
        val pad = (20 * resources.displayMetrics.density).toInt()
        val address = android.widget.EditText(this).apply {
            hint = "Dashboard address, e.g. https://outreach.example.com"
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            setText(prefs.getString("server", null) ?: GatewayPairing.serverFromWsUrl(configStore.load().wsUrl).orEmpty())
        }
        val code = android.widget.EditText(this).apply {
            hint = "Code, e.g. ABCD 2345"
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setSingleLine()
        }
        val box = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
            addView(android.widget.TextView(this@DialerActivity).apply { text = "Address (same as in the browser)" })
            addView(address)
            addView(android.widget.TextView(this@DialerActivity).apply { text = "Code from the Phones page"; setPadding(0, pad / 2, 0, 0) })
            addView(code)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("Connect with a code")
            .setView(box)
            .setPositiveButton("Connect", null)
            .setNegativeButton("Cancel", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                // A pasted pairing link works too.
                val pasted = GatewayPairing.parse(code.text.toString()) ?: GatewayPairing.parse(address.text.toString())
                val invite = pasted ?: GatewayPairing.manual(address.text.toString(), code.text.toString())
                when {
                    invite == null && GatewayPairing.normalizeServer(address.text.toString()) == null -> address.error = "Enter the address, for example https://outreach.example.com"
                    invite == null -> code.error = "Enter the 8-letter code from the Phones page"
                    else -> {
                        prefs.edit().putString("server", invite.serverUrl).apply()
                        dialog.dismiss()
                        pairWith(invite)
                    }
                }
            }
        }
        dialog.show()
    }

    /** Scanning the QR with the camera app opens vaaniflow://pair?... directly. */
    private fun applyPairingIntent(intent: Intent) {
        val data = intent.data ?: return
        if (data.scheme == "tel") return
        GatewayPairing.parse(data.toString())?.let(::pairWith)
        intent.data = null
    }

    private fun pairWith(invite: GatewayPairing.Invite) {
        pairingMessage = "Connecting to ${Uri.parse(invite.serverUrl).host}…"
        refreshSetup()
        io.execute {
            val result = runCatching { GatewayPairing.pair(this, invite) }
            runOnUiThread {
                pairingMessage = null
                result.onSuccess {
                    GatewayRuntime.reconfigure()
                    toast("Connected to your VaaniFlow workspace")
                    io.execute { LicenseManager.refresh(this); runOnUiThread(::refreshSetup) }
                }.onFailure { toast("Couldn't connect: ${it.message}") }
                refreshSetup()
            }
        }
    }

    private fun applyDebugGatewayConfig(intent: Intent) {
        if (!BuildConfig.DEBUG) return
        val wsUrl = intent.getStringExtra(EXTRA_DEBUG_WS_URL) ?: return
        val deviceId = intent.getStringExtra(EXTRA_DEBUG_DEVICE_ID) ?: return
        val deviceToken = intent.getStringExtra(EXTRA_DEBUG_DEVICE_TOKEN) ?: return
        if (wsUrl.isBlank() || deviceId.isBlank() || deviceToken.isBlank()) return
        configStore.save(GatewayConfig(wsUrl = wsUrl, deviceId = deviceId, deviceToken = deviceToken))
        GatewayRuntime.reconfigure()
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()
}
