package com.vaaniflow.app.config

import android.content.Context
import android.net.Uri
import android.os.Build
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * QR pairing: the admin console shows `vaaniflow://pair?url=<server>&code=<one-time code>`.
 * The app exchanges the code for device credentials and derives the WebSocket endpoint from the
 * server URL (https -> wss). Without a camera scanner the address and code can be typed instead.
 */
object GatewayPairing {
    data class Invite(val serverUrl: String, val code: String, val license: String? = null)

    private val client = OkHttpClient.Builder().callTimeout(20, TimeUnit.SECONDS).build()

    fun parse(text: String): Invite? {
        val uri = runCatching { Uri.parse(text.trim()) }.getOrNull() ?: return null
        if ((uri.scheme != "vaaniflow" && uri.scheme != "httpgateway") || uri.host != "pair") return null
        val server = uri.getQueryParameter("url")?.trimEnd('/') ?: return null
        val code = uri.getQueryParameter("code") ?: return null
        if (!server.startsWith("http://") && !server.startsWith("https://")) return null
        return Invite(server, code, uri.getQueryParameter("lic")?.takeIf { it.isNotBlank() })
    }

    /**
     * What the user types: "outreach.example.com", "https://host:8080/", "192.168.1.5:8787"...
     * A bare host gets https, an IP address or "host:port" gets http.
     */
    fun normalizeServer(raw: String): String? {
        var text = raw.trim().trimEnd('/')
        if (text.isEmpty() || text.contains(' ')) return null
        if (!text.startsWith("http://", true) && !text.startsWith("https://", true)) {
            val host = text.substringBefore('/').substringBefore(':')
            val ip = Regex("""^\d{1,3}(\.\d{1,3}){3}$""").matches(host)
            text = (if (ip || text.substringBefore('/').contains(':') || host == "localhost") "http://" else "https://") + text
        }
        val uri = runCatching { Uri.parse(text) }.getOrNull() ?: return null
        if (uri.host.isNullOrBlank()) return null
        // The dashboard page itself may be pasted: keep only the server part.
        return "${uri.scheme!!.lowercase()}://${uri.encodedAuthority}"
    }

    /** The code as shown on the dashboard ("ABCD 2345"), with spaces and dashes removed. */
    fun normalizeCode(raw: String): String? =
        raw.uppercase().filter { it.isLetterOrDigit() }.takeIf { it.length in 6..12 }

    fun manual(server: String, code: String): Invite? {
        val url = normalizeServer(server) ?: return null
        val c = normalizeCode(code) ?: return null
        return Invite(url, c)
    }

    /** "wss://host/v1/device-channel" -> "https://host", to prefill the address. */
    fun serverFromWsUrl(wsUrl: String): String? {
        if (wsUrl.isBlank() || wsUrl.contains("10.0.2.2")) return null
        return normalizeServer(wsUrl.replaceFirst(Regex("^ws"), "http").substringBefore("/v1/"))
    }

    /** Blocking network call; returns the saved config or throws with a user-readable message. */
    fun pair(context: Context, invite: Invite): GatewayConfig {
        val body = JSONObject()
            .put("code", invite.code)
            .put("name", "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}")
            .toString()
            .toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("${invite.serverUrl}/v1/pair").post(body).build()
        val json = runCatching { client.newCall(request).execute() }
            .getOrElse { throw IllegalStateException("can't reach ${Uri.parse(invite.serverUrl).host}. Check the address and the internet (${it.message})") }
            .use { response ->
            val text = response.body?.string().orEmpty()
            val parsed = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
            if (!response.isSuccessful) {
                val message = parsed.optJSONObject("error")?.optString("message")
                throw IllegalStateException(message?.takeIf { it.isNotBlank() } ?: "server answered HTTP ${response.code}")
            }
            parsed
        }
        val config = GatewayConfig(
            wsUrl = invite.serverUrl.replaceFirst(Regex("^http"), "ws") +
                json.optString("deviceChannelPath", "/v1/device-channel"),
            deviceId = json.getJSONObject("device").getString("id"),
            deviceToken = json.getString("deviceToken"),
        )
        GatewayConfigStore(context).save(config)
        invite.license?.let { com.vaaniflow.app.license.LicenseManager.saveKey(context, it) }
        return config
    }
}
