package com.vaaniflow.app.telecom

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.telecom.Call
import com.vaaniflow.app.DialerActivity
import com.vaaniflow.app.R
import com.vaaniflow.app.data.PhoneData

/**
 * The AI's controls for the current call, next to the phone's own call screen: "Give to AI" while
 * a call rings or the owner talks, "Take over" and "Hang up" while the AI talks. The phone's dialer
 * still shows the call itself, rings and posts missed calls.
 */
object CallNotifier {
    private const val CH_INCOMING = "calls_incoming"
    private const val CH_ONGOING = "calls_ongoing"
    private const val ID_CALL = 7101

    const val ACTION_HANGUP = "com.vaaniflow.app.HANGUP"
    const val ACTION_TAKE_OVER = "com.vaaniflow.app.TAKE_OVER"
    const val ACTION_GIVE_AI = "com.vaaniflow.app.GIVE_AI"
    const val EXTRA_CALL_ID = "callId"

    fun channels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_INCOMING, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "\"Give to AI\" while a call rings. The phone's own dialer rings."
            setSound(null, null)
            enableVibration(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
        nm.createNotificationChannel(NotificationChannel(CH_ONGOING, "Ongoing calls", NotificationManager.IMPORTANCE_DEFAULT).apply {
            setSound(null, null)
            enableVibration(false)
        })
    }

    /** Shows the controls for the call that matters most right now, or clears them. */
    fun update(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        val calls = CallRegistry.snapshot().filter { CallRegistry.androidState(it.call) !in setOf(Call.STATE_DISCONNECTED, Call.STATE_DISCONNECTING) }
        val ringing = calls.firstOrNull { CallRegistry.androidState(it.call) == Call.STATE_RINGING && !CallRegistry.isAiOwned(it.callId) }
        val primary = ringing ?: calls.firstOrNull { CallRegistry.isAiOwned(it.callId) } ?: calls.firstOrNull()
        if (primary == null) {
            nm.cancel(ID_CALL)
            return
        }
        val number = primary.call.details.handle?.schemeSpecificPart.orEmpty()
        val name = PhoneData.nameFor(context, number) ?: number.ifBlank { "Unknown caller" }
        val open = PendingIntent.getActivity(
            context, 1,
            Intent(context, DialerActivity::class.java).putExtra(DialerActivity.EXTRA_TAB, "assistant").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val ai = CallRegistry.isAiOwned(primary.callId)
        val b = Notification.Builder(context, if (ringing != null) CH_INCOMING else CH_ONGOING)
            .setSmallIcon(R.drawable.ic_stat_vaaniflow)
            .setContentTitle(name)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setColor(context.getColor(R.color.brand))
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        when {
            ringing != null -> {
                val decision = CallRegistry.decision(ringing.callId)
                b.setContentText(
                    when {
                        decision?.startsWith("after:") == true -> "Incoming call · AI answers in ${decision.substringAfter(':')} s if you don't"
                        decision == "now" -> "Incoming call · AI is answering"
                        else -> "Incoming call · ${CallRegistry.decisionReason(ringing.callId) ?: "rings for you"}"
                    },
                )
                b.addAction(action(context, "Give to AI", ACTION_GIVE_AI, ringing.callId))
            }
            ai -> {
                connectedSince(primary.call)?.let { b.setWhen(it).setUsesChronometer(true).setShowWhen(true) }
                b.setContentText("VaaniFlow AI is talking with the caller")
                b.addAction(action(context, "Take over", ACTION_TAKE_OVER, primary.callId))
                b.addAction(action(context, "Hang up", ACTION_HANGUP, primary.callId))
            }
            else -> {
                connectedSince(primary.call)?.let { b.setWhen(it).setUsesChronometer(true).setShowWhen(true) }
                b.setContentText("On call · tap Give to AI to hand it over")
                b.addAction(action(context, "Give to AI", ACTION_GIVE_AI, primary.callId))
            }
        }
        runCatching { nm.notify(ID_CALL, b.build()) }
    }

    private fun connectedSince(call: Call): Long? = call.details.connectTimeMillis.takeIf { it > 0 }

    private fun action(context: Context, label: String, action: String, callId: String): Notification.Action =
        Notification.Action.Builder(
            null as Icon?,
            label,
            PendingIntent.getBroadcast(
                context,
                (action + callId).hashCode(),
                Intent(context, CallActionReceiver::class.java).setAction(action).putExtra(EXTRA_CALL_ID, callId),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ),
        ).build()
}

class CallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val callId = intent.getStringExtra(CallNotifier.EXTRA_CALL_ID) ?: return
        when (intent.action) {
            CallNotifier.ACTION_HANGUP -> CallActions.hangup(callId)
            CallNotifier.ACTION_TAKE_OVER -> CallActions.takeOver(callId)
            CallNotifier.ACTION_GIVE_AI -> CallActions.handToAi(callId)
        }
    }
}
