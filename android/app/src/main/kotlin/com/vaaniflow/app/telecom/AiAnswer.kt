package com.vaaniflow.app.telecom

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.telecom.Call
import android.telecom.TelecomManager
import android.telecom.VideoProfile
import com.vaaniflow.app.shell.ShellClient
import com.vaaniflow.app.transport.GatewayRuntime
import java.util.concurrent.Executors

/**
 * Picks up a ringing call for the AI, trying one way after another until the call is answered.
 * Phone makers change how Telecom treats an app that is not the default phone app: on some
 * (Xiaomi/Poco HyperOS among them) a plain `Call.answer()` from it does nothing.
 *
 *  1. Answer straight into background audio processing: the phone never plays the call.
 *  2. `Call.answer()` from the in-call service.
 *  3. `TelecomManager.acceptRingingCall()` (the ANSWER_PHONE_CALLS permission).
 *  4. The headset "call" key, pressed by the shell helper.
 *
 * If none of them answers, the call is given back to the owner: it keeps ringing as an ordinary
 * call, and if the owner picks it up, it is their call, not the AI's.
 */
object AiAnswer {
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor { Thread(it, "ai-answer") }
    private const val STEP_MS = 1_600L

    fun answer(context: Context, callId: String, call: Call, service: GatewayInCallService?) {
        val app = context.applicationContext
        val background = "answer into background audio processing" to {
            // Picks up on phones that ignore Call.answer() from this app. Where background audio
            // has no sound, the call is made an ordinary call at once after pick-up
            // (GatewayInCallService.syncCallAudio).
            service?.enterBackgroundAudioProcessingFor(call) ?: error("call service not bound")
        }
        val ordinary = listOf<Pair<String, () -> Unit>>(
            "Call.answer()" to { call.answer(VideoProfile.STATE_AUDIO_ONLY) },
            "TelecomManager.acceptRingingCall()" to {
                check(app.checkSelfPermission(Manifest.permission.ANSWER_PHONE_CALLS) == PackageManager.PERMISSION_GRANTED) { "ANSWER_PHONE_CALLS not granted" }
                @Suppress("DEPRECATION")
                app.getSystemService(TelecomManager::class.java).acceptRingingCall(VideoProfile.STATE_AUDIO_ONLY)
            },
            "call key from the shell helper" to {
                io.execute {
                    val reply = ShellClient(app).pressCallKey()
                    CallDiagnostics.note(callId, "call key -> ${reply?.optBoolean("ok") ?: "helper not running"}")
                }
            },
        )
        // Where background audio has no sound, an ordinary pick-up first: the call then has its
        // normal audio path from the first second. Background processing stays the last resort.
        val steps = if (BackgroundAudio.broken(app)) ordinary + background else listOf(background) + ordinary
        fun run(index: Int) {
            val latest = CallRegistry.get(callId) ?: return
            if (CallRegistry.androidState(latest) != Call.STATE_RINGING) {
                if (index > 0) CallDiagnostics.note(callId, "picked up by: ${steps[index - 1].first}")
                return
            }
            if (!CallRegistry.isAiOwned(callId)) return // the owner took it meanwhile
            if (index >= steps.size) {
                CallDiagnostics.note(callId, "could not pick up on this phone; ringing for the owner")
                CallRegistry.markAiOwned(callId, false)
                CallRegistry.setDecision(callId, "never", "AI couldn't pick up: ringing for you")
                GatewayRuntime.emitAiRequest(callId, false)
                CallNotifier.update(app)
                CallRegistry.notifyChanged()
                return
            }
            val (name, step) = steps[index]
            val ok = runCatching(step)
                .onSuccess { CallDiagnostics.note(callId, "trying: $name") }
                .onFailure { CallDiagnostics.note(callId, "$name refused: ${it.message ?: it}") }
                .isSuccess
            // A way that was refused outright is skipped at once; one that was accepted gets time to work.
            if (ok) main.postDelayed({ run(index + 1) }, STEP_MS) else main.post { run(index + 1) }
        }
        main.post { run(0) }
    }
}
