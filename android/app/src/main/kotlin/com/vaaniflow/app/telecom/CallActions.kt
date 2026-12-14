package com.vaaniflow.app.telecom

import android.telecom.Call

/** What the owner can do with a call from VaaniFlow (the floating button and the notification). */
object CallActions {
    fun hangup(callId: String) = withCall(callId) { it.disconnect() }

    fun handToAi(callId: String) { GatewayInCallService.instance?.handToAi(callId) }

    fun takeOver(callId: String) { GatewayInCallService.instance?.takeOver(callId) }

    private inline fun withCall(callId: String, action: (Call) -> Unit) {
        val call = CallRegistry.get(callId) ?: return
        runCatching { action(call) }
    }
}
