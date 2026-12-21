package com.vaaniflow.app.health

/** Everything that can stop the AI from taking calls, most serious first. */
enum class IssueKind(val notificationId: Int) {
    UNSUPPORTED(7301),
    NOTIFICATIONS_OFF(7302),
    NOT_CONNECTED(7303),
    LICENCE(7304),
    OFFLINE(7305),
    PERMISSIONS(7306),
    AUDIO_SETUP(7307),
    AUDIO_NEEDS_WIFI(7308),
    AUDIO_STOPPED(7309),
    CALLS_ACCESS(7310),
    BATTERY(7311),
    OVERLAY(7312),
}

/** One problem, with plain steps to fix it and the button that takes the user to the fix. */
data class Issue(
    val kind: IssueKind,
    val title: String,
    val summary: String,
    val steps: List<String>,
    val fixLabel: String,
)

/** The texts for each problem, shown in the notification and in the AI tab. */
internal object Issues {
    val unsupported = Issue(
        IssueKind.UNSUPPORTED, "This phone can't run VaaniFlow AI", "Android 12 or newer is needed for the AI to take calls.",
        listOf("Put the business SIM in a phone with Android 12 or newer.", "Install VaaniFlow there and scan the QR again."),
        "OK",
    )
    val notificationsOff = Issue(
        IssueKind.NOTIFICATIONS_OFF, "Turn on VaaniFlow notifications", "Needed for the setup code, Give to AI and problem alerts.",
        listOf("Tap Open settings.", "Switch on notifications for VaaniFlow.", "Come back to VaaniFlow."),
        "Open settings",
    )
    val notConnected = Issue(
        IssueKind.NOT_CONNECTED, "Connect VaaniFlow to your workspace", "The AI can't answer calls until this phone is connected.",
        listOf(
            "On a computer, open your VaaniFlow dashboard, then Phones, then Show pairing code.",
            "Tap Connect, then scan the QR or type the code from the dashboard.",
            "Wait until the AI tab says Connected.",
        ),
        "Connect",
    )
    fun licence(message: String?) = Issue(
        IssueKind.LICENCE, "Licence inactive", message ?: "The AI doesn't answer calls on this licence.",
        listOf("Open your dashboard, then Plan & billing, and renew. Or contact your VaaniFlow provider.", "After renewing, tap Check again."),
        "Check again",
    )
    val offline = Issue(
        IssueKind.OFFLINE, "VaaniFlow can't reach the server", "Calls ring normally until it reconnects.",
        listOf(
            "Check that mobile data or Wi-Fi is on and the internet works (open any website).",
            "Tap Reconnect.",
            "Still offline after a minute? Make sure the server is running, or rescan the QR from the dashboard's Phones page.",
        ),
        "Reconnect",
    )
    val permissions = Issue(
        IssueKind.PERMISSIONS, "Allow VaaniFlow's permissions", "Needed to see calls and recognise saved contacts.",
        listOf(
            "Tap Allow.",
            "Choose Allow for phone, contacts, call history and notifications.",
            "If Android doesn't ask: Settings, Apps, VaaniFlow, Permissions, and allow each one.",
        ),
        "Allow",
    )
    val audioSetup = Issue(
        IssueKind.AUDIO_SETUP, "Finish AI call audio setup", "A one-time step on Wi-Fi so the AI can talk on calls.",
        listOf(
            "Connect the phone to Wi-Fi.",
            "Tap Set up. Turn on Wireless debugging, then tap Pair device with pairing code.",
            "Type the 6-digit code into the VaaniFlow notification that drops down from the top.",
        ),
        "Set up",
    )
    val audioNeedsWifi = Issue(
        IssueKind.AUDIO_NEEDS_WIFI, "VaaniFlow AI is paused: join Wi-Fi once",
        "Call audio stopped (usually after a restart) and couldn't start without Wi-Fi. Calls ring normally. VaaniFlow keeps trying by itself.",
        listOf(
            "Connect to any Wi-Fi for a moment (another phone's hotspot works too, internet not needed).",
            "VaaniFlow starts by itself. This alert goes away within a minute.",
            "After that you can turn Wi-Fi off. Call audio keeps working on mobile data until the next restart.",
        ),
        "Open Wi-Fi",
    )
    fun audioStopped(reason: String?) = Issue(
        IssueKind.AUDIO_STOPPED, "AI call audio stopped", reason?.let { "Calls ring normally. Reason: $it" } ?: "Calls ring normally until it runs again.",
        listOf(
            "Tap Restart.",
            "If it fails: Settings, Developer options, turn Wireless debugging on, then tap Restart again.",
            "Still failing: open the AI tab, tap Set up and pair again.",
        ),
        "Restart",
    )
    val callsAccess = Issue(
        IssueKind.CALLS_ACCESS, "VaaniFlow can't see calls", "Android hasn't given VaaniFlow access to calls, so the AI can't answer.",
        listOf(
            "Tap Repair. VaaniFlow gives itself the access through Wireless debugging.",
            "Keep Wi-Fi on while it repairs.",
            "Still here after a minute: open the AI tab, tap Set up and pair again.",
        ),
        "Repair",
    )
    val battery = Issue(
        IssueKind.BATTERY, "Let VaaniFlow run in the background", "Otherwise Android stops it and the AI misses calls.",
        listOf("Tap Allow and choose Allow or Unrestricted.", "On Vivo, Oppo or Xiaomi also turn on Autostart or Background running for VaaniFlow."),
        "Allow",
    )
    val overlay = Issue(
        IssueKind.OVERLAY, "Turn on the Give to AI button", "The floating button over the call screen needs \"Display over other apps\".",
        listOf("Tap Allow.", "Find VaaniFlow and switch on Allow display over other apps.", "Until then, use Give to AI in the call notification."),
        "Allow",
    )
}
