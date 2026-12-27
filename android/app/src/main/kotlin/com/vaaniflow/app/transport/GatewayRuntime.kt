package com.vaaniflow.app.transport

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.telecom.Call
import android.telecom.DisconnectCause
import com.vaaniflow.app.config.GatewayConfig
import com.vaaniflow.app.config.GatewayConfigStore
import com.vaaniflow.app.telecom.CallCommandController
import com.vaaniflow.app.telecom.CallRegistry
import com.vaaniflow.protocol.CommandAction
import com.vaaniflow.protocol.CommandParseResult
import com.vaaniflow.protocol.GatewayCommand
import com.vaaniflow.protocol.GatewayCommandParser
import com.vaaniflow.protocol.GatewayEvent
import com.vaaniflow.protocol.GatewayProtocol
import java.time.Instant
import java.util.ArrayDeque
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.min

object GatewayRuntime {
    private const val MAX_QUEUED_EVENTS = 100
    // Health also goes out on connect and on every network change, so a slow timer is enough.
    private const val HEALTH_INTERVAL_SECONDS = 300L
    /**
     * The server acknowledges every event within a fraction of a second. An event still without
     * an acknowledgement after this long means the socket is dead even though it looks open
     * (after a long idle the network or a proxy drops it silently): reconnect and send it again.
     */
    private const val ACK_TIMEOUT_MS = 3_000L
    private const val ACK_CHECK_MS = 1_000L
    /** Events this old are not sent again (the call is long over). */
    private const val RESEND_LIMIT_MS = 10 * 60_000L
    private const val MAX_SENDS = 3
    private const val PREFS = "gateway_runtime"
    private const val KEY_ACKS = "server_acks_events"

    private val lock = Any()
    private val pendingEvents = ArrayDeque<String>()
    /** Sent but not yet acknowledged by the server, oldest first: event id -> (event, first sent at, last sent at). */
    private val unacked = LinkedHashMap<String, Unacked>()
    private class Unacked(val encoded: String, val createdAt: Long, var sentAt: Long, var sends: Int = 1)
    /** This server acknowledges events (all current servers do); only then is a missing ack a dead socket. */
    @Volatile private var serverAcks = false
    private val reconnectHandler = Handler(Looper.getMainLooper())

    private var appContext: Context? = null
    private var configStore: GatewayConfigStore? = null
    private var controller: CallCommandController? = null
    private var transport: GatewayTransport? = null
    private var connected = false
    private var reconnectAttempt = 0
    private var intentionallyClosed = false
    private var connectStartedAt = 0L
    private var currentNetwork: Network? = null
    private val healthWorker = Executors.newSingleThreadScheduledExecutor { Thread(it, "gateway-health") }

    fun initialize(context: Context) {
        synchronized(lock) {
            if (appContext != null) return
            appContext = context.applicationContext
            configStore = GatewayConfigStore(context.applicationContext)
            controller = CallCommandController(context.applicationContext)
        }
        serverAcks = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ACKS, false)
        connectFromStoredConfig()
        watchNetwork(context.applicationContext)
        healthWorker.scheduleWithFixedDelay(::sendHealth, HEALTH_INTERVAL_SECONDS, HEALTH_INTERVAL_SECONDS, TimeUnit.SECONDS)
        healthWorker.scheduleWithFixedDelay(::checkAcks, ACK_CHECK_MS, ACK_CHECK_MS, TimeUnit.MILLISECONDS)
    }

    /** An event the server has not acknowledged in time: the socket is dead; reconnect, which sends it again. */
    private fun checkAcks() {
        val stale = synchronized(lock) {
            val now = System.currentTimeMillis()
            // An event the server keeps not acknowledging (it rejects it) must not reconnect forever.
            unacked.values.removeAll { now - it.createdAt > RESEND_LIMIT_MS || (it.sends >= MAX_SENDS && now - it.sentAt > ACK_TIMEOUT_MS) }
            serverAcks && connected && unacked.values.any { now - it.sentAt > ACK_TIMEOUT_MS }
        }
        if (!stale) return
        android.util.Log.w("GatewayRuntime", "server did not acknowledge an event in ${ACK_TIMEOUT_MS / 1000} s; reconnecting")
        reconnectHandler.post { reconnectNow(force = true) }
    }

    /** The server's reply to an event: {"type":"event.ack","eventId"} or an error naming the event. */
    private fun onAck(text: String): Boolean {
        if (!text.contains("eventId")) return false
        val json = runCatching { org.json.JSONObject(text) }.getOrNull() ?: return false
        val type = json.optString("type")
        if (type != "event.ack" && type != "error") return false
        val id = json.optString("eventId").takeIf { it.isNotEmpty() } ?: return type == "event.ack"
        synchronized(lock) { unacked.remove(id) }
        if (type == "event.ack" && !serverAcks) {
            serverAcks = true
            synchronized(lock) { appContext }?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.edit()?.putBoolean(KEY_ACKS, true)?.apply()
        }
        return true
    }

    /** Sends a health report now (off the calling thread). */
    fun reportHealthSoon() {
        healthWorker.execute(::sendHealth)
    }

    private fun sendHealth() {
        val context = synchronized(lock) { appContext.takeIf { connected } } ?: return
        val report = runCatching { DeviceHealth.collect(context) }.getOrNull() ?: return
        synchronized(lock) { if (connected) transport?.send(report) }
    }

    /**
     * Reconnects at once when the phone switches networks (Wi-Fi <-> mobile data) instead of waiting
     * for the old socket to time out, and when a network comes back while offline.
     */
    private fun watchNetwork(context: Context) {
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        runCatching {
            connectivity.registerDefaultNetworkCallback(
                object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        val switched = synchronized(lock) {
                            val previous = currentNetwork
                            currentNetwork = network
                            previous != null && previous != network
                        }
                        reconnectHandler.post { reconnectNow(force = switched) }
                        reportHealthSoon()
                    }

                    override fun onLost(network: Network) {
                        reportHealthSoon()
                    }
                },
                reconnectHandler,
            )
        }
    }

    private fun reconnectNow(force: Boolean) {
        synchronized(lock) {
            if (appContext == null || intentionallyClosed) return
            if (!force && (connected || System.currentTimeMillis() - connectStartedAt < 5_000)) return
            reconnectHandler.removeCallbacksAndMessages(null)
            reconnectAttempt = 0
            transport?.setListener(null)
            transport?.close()
            transport = null
            connected = false
        }
        connectFromStoredConfig()
    }

    fun isConnected(): Boolean = synchronized(lock) { connected }

    fun reconfigure() {
        synchronized(lock) {
            intentionallyClosed = true
            reconnectHandler.removeCallbacksAndMessages(null)
            transport?.setListener(null)
            transport?.close()
            transport = null
            connected = false
            reconnectAttempt = 0
            intentionallyClosed = false
        }
        connectFromStoredConfig()
    }

    fun emitCallAdded(callId: String, call: Call) {
        emit(
            callId = callId,
            event = "call.new",
            payload = callPayload(call),
        )
        emitCallState(callId, call)
    }

    fun emitCallState(callId: String, call: Call) {
        val state = CallRegistry.stateWireName(call)
        if (state == "unknown") return
        val declined = CallRegistry.wasRejected(callId) || call.details.disconnectCause?.code == DisconnectCause.REJECTED
        val event = if (state == "disconnected" && declined) {
            "call.rejected"
        } else {
            "call.$state"
        }
        emit(
            callId = callId,
            event = event,
            payload = callPayload(call),
        )
    }

    fun emitCallRemoved(callId: String, call: Call) {
        val disconnectCause = call.details.disconnectCause
        emit(
            callId = callId,
            event = if (
                CallRegistry.wasRejected(callId) ||
                disconnectCause.code == DisconnectCause.REJECTED
            ) {
                "call.rejected"
            } else {
                "call.disconnected"
            },
            payload = callPayload(call) + mapOf(
                "disconnectCause" to disconnectCause.code.toString(),
            ),
        )
    }

    /** The owner handed a call to the AI (ringing or active) or took it back. */
    fun emitAiRequest(callId: String, wanted: Boolean) {
        emit(callId = callId, event = if (wanted) "call.ai_requested" else "call.ai_released", payload = emptyMap())
    }

    private fun connectFromStoredConfig() {
        val config = synchronized(lock) { configStore?.load() } ?: return
        if (!config.isConnectable()) return

        val newTransport = OkHttpGatewayTransport(config)
        newTransport.setListener(
            object : GatewayTransport.Listener {
                override fun onOpen() {
                    synchronized(lock) {
                        connected = true
                        reconnectAttempt = 0
                    }
                    flushPendingEvents()
                    reportHealthSoon()
                }

                override fun onMessage(text: String) {
                    if (onAck(text)) return
                    when (val parsed = GatewayCommandParser.parse(text)) {
                        is CommandParseResult.Success -> execute(parsed.command)
                        is CommandParseResult.Error -> Unit
                    }
                }

                override fun onClosed() {
                    synchronized(lock) { connected = false }
                    scheduleReconnect()
                }

                override fun onFailure() {
                    synchronized(lock) { connected = false }
                    scheduleReconnect()
                }
            },
        )

        synchronized(lock) {
            transport = newTransport
            connectStartedAt = System.currentTimeMillis()
        }
        newTransport.connect()
    }

    private fun execute(command: GatewayCommand) {
        val commandController = synchronized(lock) { controller } ?: return
        // A call the server answers or places is handled by the AI (or an API client): its audio
        // goes to the server and the phone stays silent. Calls the owner handles stay normal calls.
        when (command.action) {
            CommandAction.ANSWER -> CallRegistry.markAiOwned(command.callId, true)
            CommandAction.DIAL -> CallRegistry.markAiOutgoing(command.callId)
            else -> Unit
        }
        commandController.handle(command) { result ->
            emit(
                callId = command.callId,
                event = if (result.ok) "command.completed" else "call.failed",
                payload = buildMap {
                    put("commandId", command.commandId)
                    put("action", command.action.wireName)
                    result.error?.let { put("reason", it) }
                },
            )
        }
    }

    private fun emit(callId: String, event: String, payload: Map<String, String>) {
        val eventId = "evt_${UUID.randomUUID()}"
        val encoded = GatewayProtocol.encodeEvent(
            GatewayEvent(
                eventId = eventId,
                callId = callId,
                event = event,
                timestamp = Instant.now().toString(),
                payload = payload,
            ),
        )

        synchronized(lock) {
            val now = System.currentTimeMillis()
            if (connected && transport?.send(encoded) == true) {
                track(eventId, encoded, now)
                return
            }
            while (pendingEvents.size >= MAX_QUEUED_EVENTS) pendingEvents.removeFirst()
            pendingEvents.addLast(encoded)
        }
    }

    /** Caller holds [lock]. */
    private fun track(eventId: String, encoded: String, now: Long) {
        while (unacked.size >= MAX_QUEUED_EVENTS) unacked.remove(unacked.keys.first())
        unacked[eventId] = Unacked(encoded, now, now)
    }

    /**
     * On a new connection: first the events sent on the old one that the server never
     * acknowledged (the server ignores any it already has), then the ones queued while offline.
     */
    private fun flushPendingEvents() {
        synchronized(lock) {
            val activeTransport = transport ?: return
            val now = System.currentTimeMillis()
            for (entry in unacked.values) {
                if (!activeTransport.send(entry.encoded)) return
                entry.sentAt = now
                entry.sends++
            }
            while (pendingEvents.isNotEmpty()) {
                val next = pendingEvents.first()
                if (!activeTransport.send(next)) return
                pendingEvents.removeFirst()
                eventIdOf(next)?.let { track(it, next, now) }
            }
        }
    }

    private fun eventIdOf(encoded: String): String? =
        runCatching { org.json.JSONObject(encoded).optString("eventId").takeIf { it.isNotEmpty() } }.getOrNull()

    private fun scheduleReconnect() {
        val delay = synchronized(lock) {
            if (intentionallyClosed || appContext == null) return
            reconnectAttempt += 1
            min(30_000L, 1_000L shl min(reconnectAttempt - 1, 5))
        }
        reconnectHandler.postDelayed({
            synchronized(lock) {
                transport?.setListener(null)
                transport?.close()
                transport = null
            }
            connectFromStoredConfig()
        }, delay)
    }

    private fun callPayload(call: Call): Map<String, String> {
        val details = call.details
        val direction = when (details.callDirection) {
            Call.Details.DIRECTION_INCOMING -> "incoming"
            Call.Details.DIRECTION_OUTGOING -> "outgoing"
            else -> "unknown"
        }
        return buildMap {
            details.handle?.schemeSpecificPart?.takeIf { it.isNotBlank() }?.let { put("number", it) }
            put("direction", direction)
            put("state", CallRegistry.stateWireName(call))
            put(
                "canHold",
                ((details.callCapabilities and Call.Details.CAPABILITY_HOLD) != 0).toString(),
            )
            CallRegistry.callIdFor(call)?.let { id -> CallRegistry.decision(id)?.let { put("ai", it) } }
            if (direction == "incoming") {
                synchronized(lock) { appContext }?.let { put("callback", com.vaaniflow.app.ai.AiSettings.load(it).callbackMissed.toString()) }
            }
        }
    }

    private fun GatewayConfig.isConnectable(): Boolean =
        wsUrl.isNotBlank() && deviceId.isNotBlank() && deviceToken.isNotBlank()
}
