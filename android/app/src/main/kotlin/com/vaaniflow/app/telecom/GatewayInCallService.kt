package com.vaaniflow.app.telecom

import android.os.Build
import android.telecom.Call
import android.telecom.InCallService
import android.util.Log
import com.vaaniflow.app.ai.AiSettings
import com.vaaniflow.app.audio.CallAudioBridge
import com.vaaniflow.app.transport.GatewayRuntime
import org.lsposed.hiddenapibypass.HiddenApiBypass

/**
 * Sees every call next to the phone's own dialer, which stays the default phone app: it shows the
 * call screen and rings. Telecom binds this non-UI service because the app holds the
 * MANAGE_ONGOING_CALLS app-op (Android 12+, granted over adb after the one-time pairing).
 *
 *  - Personal calls (the owner answers or dials them) are ordinary calls in the phone's dialer.
 *  - AI calls (answered or placed by the server, or handed over by the owner with "Give to AI")
 *    move into background audio processing, so the phone stays silent and the audio streams to
 *    the server's AI.
 *
 * Whether the AI may answer an incoming call is decided on the phone (see [AiSettings]) and sent
 * to the server with the call's events.
 */
class GatewayInCallService : InCallService() {
    companion object {
        private const val TAG = "GatewayInCallService"
        /** Background processing with no speech from the caller this long is taken as not working. */
        private const val SILENT_LIMIT_MS = 8_000L
        /** Leaving background processing: look again this often, this many times. */
        private const val EXIT_CHECK_MS = 1_200L
        private const val EXIT_TRIES = 3
        private const val CHECK_EVERY_MS = 1_000L
        /** Gives the helper up to about 30 s to start the call's audio. */
        private const val MAX_CHECKS = 30
        @Volatile var instance: GatewayInCallService? = null
            private set
    }

    private val callbacks = mutableMapOf<Call, Call.Callback>()

    override fun onCreate() {
        super.onCreate()
        instance = this
        CallNotifier.channels(this)
    }

    override fun onDestroy() {
        CallOverlay.hide()
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onCallAdded(call: Call) {
        super.onCallAdded(call)
        val entry = CallRegistry.register(call)
        if (call.details.callDirection == Call.Details.DIRECTION_INCOMING && CallRegistry.androidState(call) == Call.STATE_RINGING) {
            var decision = AiSettings.decide(this, call)
            // Nobody can answer for the owner while the phone is offline or unlicensed: just ring.
            if (decision.aiMayAnswer && (!GatewayRuntime.isConnected() || !com.vaaniflow.app.license.LicenseManager.allowsCalls(this))) {
                decision = AiSettings.Decision("never", "AI offline: ringing normally")
            }
            // The AI couldn't hear the caller (helper down after a reboot without Wi-Fi): just ring.
            if (decision.aiMayAnswer && com.vaaniflow.app.shell.ShellLauncher.lastKnownRunning == false) {
                decision = AiSettings.Decision("never", "AI call audio is off: ringing normally")
            }
            CallRegistry.setDecision(entry.callId, decision.wire, decision.reason)
            if (decision.aiMayAnswer) scheduleFallback(entry.callId, decision.wire)
        }
        val callback = object : Call.Callback() {
            override fun onStateChanged(call: Call, state: Int) {
                val now = CallRegistry.androidState(call)
                if (now == Call.STATE_ACTIVE || now == Call.STATE_AUDIO_PROCESSING) CallRegistry.markActive(entry.callId)
                GatewayRuntime.emitCallState(entry.callId, call)
                syncCallAudio(entry.callId, call)
                refresh()
            }

            override fun onDetailsChanged(call: Call, details: Call.Details) {
                GatewayRuntime.emitCallState(entry.callId, call)
                refresh()
            }
        }
        callbacks[call] = callback
        call.registerCallback(callback)

        GatewayRuntime.emitCallAdded(entry.callId, call)
        syncCallAudio(entry.callId, call)
        refresh()
    }

    override fun onCallRemoved(call: Call) {
        val callId = CallRegistry.callIdFor(call)
        callbacks.remove(call)?.let(call::unregisterCallback)
        if (callId != null) {
            CallAudioBridge.onCallEnded(callId)
            // The phone's dialer shows the missed-call notification; the server decides on a callback.
            GatewayRuntime.emitCallRemoved(callId, call)
            // The call's log (pick-up, silencing) goes to the dashboard a moment later.
            main.postDelayed({ GatewayRuntime.reportHealthSoon() }, 2_500)
        }
        CallRegistry.remove(call)
        super.onCallRemoved(call)
        // No call left: make sure the helper holds no audio open (a lost "stop" used to keep the
        // capture and the call-output playback alive, and a tablet's speaker then stayed silent).
        if (calls.isEmpty()) CallAudioBridge.stopAll()
        refresh()
    }

    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    /** Talks to the audio helper (a blocking local socket) off the main thread. */
    private val checker = java.util.concurrent.Executors.newSingleThreadExecutor { Thread(it, "call-audio-check") }
    private val watched: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())

    /** If the AI hasn't picked up a few seconds after it should have, leave the call to the owner. */
    private fun scheduleFallback(callId: String, wire: String) {
        val wait = (if (wire.startsWith("after:")) wire.substringAfter(':').toLongOrNull() ?: 12 else 1) + 7
        main.postDelayed({
            val call = CallRegistry.get(callId) ?: return@postDelayed
            if (CallRegistry.androidState(call) != Call.STATE_RINGING || CallRegistry.isAiOwned(callId)) return@postDelayed
            CallRegistry.setDecision(callId, "never", "AI didn't answer: ringing for you")
            refresh()
        }, wait * 1000)
    }

    /** The owner gives a ringing or active call to the AI. */
    fun handToAi(callId: String) {
        val call = CallRegistry.get(callId) ?: return
        CallRegistry.markAiOwned(callId, true)
        CallRegistry.setDecision(callId, "now", "Handed to AI")
        GatewayRuntime.emitAiRequest(callId, true)
        syncCallAudio(callId, call)
        refresh()
    }

    /** The owner takes a call back from the AI and talks on the phone. */
    fun takeOver(callId: String) {
        val call = CallRegistry.get(callId) ?: return
        CallRegistry.markAiOwned(callId, false)
        CallRegistry.setDecision(callId, "never", "You took over")
        GatewayRuntime.emitAiRequest(callId, false)
        CallAudioBridge.onCallEnded(callId)
        when (CallRegistry.androidState(call)) {
            Call.STATE_AUDIO_PROCESSING -> runCatching { exitBackgroundAudioProcessing(call) }
                .onFailure { Log.w(TAG, "could not bring $callId back to the phone", it) }
            Call.STATE_RINGING -> call.answer(android.telecom.VideoProfile.STATE_AUDIO_ONLY)
        }
        refresh()
    }

    private fun refresh() {
        CallNotifier.update(this)
        CallOverlay.update(this)
        CallRegistry.notifyChanged()
    }

    /**
     * AI calls: once active, move them into background audio processing, so Telecom neither plays
     * them on the phone nor uses the phone's mic; the audio server streams them to the gateway.
     * Personal calls are left alone.
     */
    private fun syncCallAudio(callId: String, call: Call) {
        val state = CallRegistry.androidState(call)
        if (state == Call.STATE_DISCONNECTING || state == Call.STATE_DISCONNECTED) {
            CallAudioBridge.onCallEnded(callId)
            return
        }
        if (!CallRegistry.isAiOwned(callId)) return
        when (state) {
            Call.STATE_ACTIVE -> {
                if (BackgroundAudio.broken(this)) {
                    // Background processing leaves this phone's call without audio: ordinary call.
                    CallDiagnostics.note(callId, "call active; ordinary call (background audio has no sound on this phone)")
                    quietRoute(callId)
                    CallAudioBridge.onCallActive(callId, foreground = true)
                    return
                }
                val routed = runCatching { enterBackgroundAudioProcessing(call) }
                    .onFailure { Log.w(TAG, "background audio processing refused for $callId", it) }
                    .isSuccess
                CallDiagnostics.note(callId, if (routed) "call active; asked for background audio processing" else "call active; background audio processing refused")
                if (!routed) {
                    quietRoute(callId)
                    // The phone plays an ordinary call: the helper keeps the handset silent while the AI talks.
                    CallAudioBridge.onCallActive(callId, foreground = true)
                    return
                }
                // Telecom can ignore the request without an error (a phone maker's change, another
                // call active). Ask once more, and meanwhile stream the call as it is (handset
                // muted) rather than leave the caller in silence. If the call does move into
                // background processing later, the helper switches over and unmutes.
                main.postDelayed({
                    val latest = CallRegistry.get(callId) ?: return@postDelayed
                    if (CallRegistry.isAiOwned(callId) && CallRegistry.androidState(latest) == Call.STATE_ACTIVE) {
                        Log.w(TAG, "$callId stayed active; asking again and streaming it with the handset silenced")
                        CallDiagnostics.note(callId, "phone ignored background audio processing; silencing the handset instead")
                        runCatching { enterBackgroundAudioProcessing(latest) }
                        quietRoute(callId)
                        CallAudioBridge.onCallActive(callId, foreground = true)
                    }
                }, 800)
            }
            Call.STATE_AUDIO_PROCESSING -> {
                if (BackgroundAudio.broken(this)) {
                    // Picked up into background processing (the only pick-up that works on some
                    // phones), but it has no sound here: make it an ordinary call right away.
                    CallDiagnostics.note(callId, "picked up; background audio has no sound on this phone, making it an ordinary call")
                    // Not from inside Telecom's state callback.
                    main.post { leaveBackgroundAudio(callId, 1) }
                    return
                }
                CallDiagnostics.note(callId, "call in background audio processing (phone silent)")
                CallAudioBridge.onCallActive(callId, foreground = false)
                watchBackgroundAudio(callId)
            }
        }
    }

    /**
     * Moves an AI call out of background processing into an ordinary call, and checks that it
     * really moved: Telecom can ignore the request without an error. The call becoming ACTIVE runs
     * [syncCallAudio], which streams it as an ordinary call with the handset silenced.
     */
    private fun leaveBackgroundAudio(callId: String, attempt: Int) {
        val call = CallRegistry.get(callId) ?: return
        if (!CallRegistry.isAiOwned(callId) || CallRegistry.androidState(call) != Call.STATE_AUDIO_PROCESSING) return
        if (attempt > EXIT_TRIES) {
            CallDiagnostics.note(callId, "phone kept the call in background audio processing; streaming it that way")
            CallAudioBridge.onCallActive(callId, foreground = false)
            return
        }
        runCatching { exitBackgroundAudioProcessing(call) }
            .onSuccess { CallDiagnostics.note(callId, "asked to leave background audio processing (try $attempt)") }
            .onFailure { CallDiagnostics.note(callId, "could not leave background audio processing (try $attempt): ${it.message ?: it}") }
        main.postDelayed({ leaveBackgroundAudio(callId, attempt + 1) }, EXIT_CHECK_MS)
    }

    /**
     * In background processing, checks with the helper that the caller is really heard. Exact
     * digital silence for [SILENT_LIMIT_MS] after the audio started means this phone gives the
     * call no audio path in that state: the call goes back to an ordinary call at once, and later
     * AI calls on this phone skip background processing ([BackgroundAudio]).
     */
    private fun watchBackgroundAudio(callId: String) {
        if (watched.add(callId)) scheduleAudioCheck(callId, 0)
    }

    private fun scheduleAudioCheck(callId: String, tries: Int) {
        if (tries >= MAX_CHECKS) {
            watched.remove(callId)
            return
        }
        main.postDelayed({ checker.execute { checkBackgroundAudio(callId, tries + 1) } }, CHECK_EVERY_MS)
    }

    /** Runs on [checker]. */
    private fun checkBackgroundAudio(callId: String, tries: Int) {
        val call = CallRegistry.get(callId)
        if (call == null || !CallRegistry.isAiOwned(callId) || CallRegistry.androidState(call) != Call.STATE_AUDIO_PROCESSING) {
            watched.remove(callId)
            return
        }
        val audio = com.vaaniflow.app.shell.ShellClient(this).ping()?.optJSONObject("audio")
        // The helper is still starting this call's audio: look again shortly.
        if (audio == null || audio.optString("callId") != callId || audio.optBoolean("foreground")) {
            scheduleAudioCheck(callId, tries)
            return
        }
        if (audio.optBoolean("callerHeard")) {
            CallDiagnostics.note(callId, "caller heard in background audio processing")
            watched.remove(callId)
            return
        }
        if (audio.optLong("audioMs") < SILENT_LIMIT_MS) {
            scheduleAudioCheck(callId, tries)
            return
        }
        watched.remove(callId)
        BackgroundAudio.markBroken(this)
        CallDiagnostics.note(callId, "no speech from the caller in background audio processing for ${SILENT_LIMIT_MS / 1000} s (loudest ${audio.optInt("peak")}); switching to an ordinary call")
        main.post { leaveBackgroundAudio(callId, 1) }
    }

    /**
     * An AI call that stayed an ordinary call: never on the loudspeaker. A wired or Bluetooth
     * headset wins if one is connected, else the earpiece (phones). Tablets without an earpiece
     * keep their speaker; the helper then silences it.
     */
    private fun quietRoute(callId: String) {
        val state = callAudioState ?: return
        val mask = state.supportedRouteMask
        val route = when {
            mask and android.telecom.CallAudioState.ROUTE_WIRED_HEADSET != 0 -> android.telecom.CallAudioState.ROUTE_WIRED_HEADSET
            mask and android.telecom.CallAudioState.ROUTE_BLUETOOTH != 0 -> android.telecom.CallAudioState.ROUTE_BLUETOOTH
            mask and android.telecom.CallAudioState.ROUTE_EARPIECE != 0 -> android.telecom.CallAudioState.ROUTE_EARPIECE
            else -> null
        }
        if (route == null) {
            CallDiagnostics.note(callId, "no earpiece or headset; the speaker is silenced by the helper")
            return
        }
        if (state.route != route) {
            @Suppress("DEPRECATION")
            runCatching { setAudioRoute(route) }
                .onSuccess { CallDiagnostics.note(callId, "call audio moved off the loudspeaker (route $route)") }
                .onFailure { CallDiagnostics.note(callId, "could not change the call route: ${it.message}") }
        }
    }

    /** Used by [AiAnswer] to pick a ringing call up straight into background audio processing. */
    fun enterBackgroundAudioProcessingFor(call: Call) = enterBackgroundAudioProcessing(call)

    /**
     * `Call.enterBackgroundAudioProcessing()` is @SystemApi. Telecom (Android 12 to 16) accepts it
     * from any bound InCallService; the hidden-API exemption lets us call it.
     */
    private fun enterBackgroundAudioProcessing(call: Call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) HiddenApiBypass.addHiddenApiExemptions("Landroid/telecom/Call;")
        Call::class.java.getMethod("enterBackgroundAudioProcessing").invoke(call)
    }

    private fun exitBackgroundAudioProcessing(call: Call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) HiddenApiBypass.addHiddenApiExemptions("Landroid/telecom/Call;")
        Call::class.java.getMethod("exitBackgroundAudioProcessing", Boolean::class.javaPrimitiveType).invoke(call, false)
    }
}
