package com.vaaniflow.app.shell

import android.os.Process
import android.util.Log
import com.vaaniflow.app.audio.CallAudioEngine
import org.json.JSONObject
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.system.exitProcess

/**
 * Entry point of the shell-UID server, launched by [ShellLauncher] through wireless ADB:
 *   app_process /system/bin --nice-name=vaaniflow_shell ...ShellServerMain <port> <token> <version>
 *
 * Control protocol: one JSON object per line on 127.0.0.1:<port>, each carrying the token.
 *   {"op":"ping"} -> {"ok":true,"uid":2000,"version":N,"callId":...}
 *   {"op":"start","callId","mediaUrl","deviceId","deviceToken","foreground"} / {"op":"stop","callId"} / {"op":"exit"}
 */
object ShellServerMain {
    private const val TAG = "VaaniFlowShell"

    @JvmStatic
    fun main(args: Array<String>) {
        // stdout/stderr go to the helper's log file: the app reads it when a start fails, so
        // every step and any crash must be written there (Log.* only reaches logcat).
        say("starting: uid=${Process.myUid()} sdk=${android.os.Build.VERSION.SDK_INT} ${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            say("crash in ${thread.name}: ${error.stackTraceToString().take(1500)}")
            if (thread.name == "main") exitProcess(2)
        }
        try {
            if (args.firstOrNull() == "--check") check() else run(args)
        } catch (error: Throwable) {
            say("failed: ${error.stackTraceToString().take(1500)}")
            exitProcess(3)
        }
    }

    private fun run(args: Array<String>) {
        val port = args.getOrNull(0)?.toIntOrNull() ?: exitWith("missing port")
        val token = args.getOrNull(1) ?: exitWith("missing token")
        val version = args.getOrNull(2)?.toLongOrNull() ?: 0L

        val context = try {
            ShellRuntime.install()
        } catch (error: Throwable) {
            say("shell context unavailable (audio may still work): $error")
            null
        }
        // A helper killed mid-call may have left the call volume down.
        try {
            com.vaaniflow.app.audio.HandsetSilencer.restoreLeftover(context)
        } catch (error: Throwable) {
            say("restoring the call volume failed: $error")
        }
        // The control channel must come up even if the audio engine can't be built: the app
        // then sees the reason instead of a helper that silently isn't there.
        val engine: CallAudioEngine? = try {
            CallAudioEngine(context)
        } catch (error: Throwable) {
            say("audio engine unavailable: ${error.stackTraceToString().take(800)}")
            null
        }
        val server = try {
            ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"))
        } catch (e: Exception) {
            exitWith("cannot bind 127.0.0.1:$port: $e")
        }
        say("listening on 127.0.0.1:$port version=$version engine=${engine != null}")

        while (true) {
            val socket = try {
                server.accept()
            } catch (error: Exception) {
                say("accept failed: $error")
                Thread.sleep(200)
                continue
            }
            Thread({ serve(socket, token, version, engine) }, "shell-control").start()
        }
    }

    /**
     * Foreground self-test, run by the app when the helper won't stay up: loads the same code and
     * builds the same objects, prints each result and exits. Its output reaches the app directly.
     */
    private fun check() {
        val context = try {
            ShellRuntime.install().also { say("check: shell context ok") }
        } catch (error: Throwable) {
            say("check: shell context failed: $error")
            null
        }
        try {
            CallAudioEngine(context)
            say("check: audio engine ok")
        } catch (error: Throwable) {
            say("check: audio engine failed: ${error.stackTraceToString().take(600)}")
        }
        try {
            ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).close()
            say("check: local socket ok")
        } catch (error: Throwable) {
            say("check: local socket failed: $error")
        }
        say("helper-check done")
        exitProcess(0)
    }

    private fun say(text: String) {
        Log.i(TAG, text)
        println(text)
        System.out.flush()
    }

    private fun serve(socket: Socket, token: String, version: Long, engine: CallAudioEngine?) {
        socket.use {
            socket.soTimeout = 10_000
            val reader = socket.getInputStream().bufferedReader()
            val writer = socket.getOutputStream().bufferedWriter()
            val reply = runCatching {
                val request = JSONObject(reader.readLine() ?: return)
                if (request.optString("token") != token) return
                handle(request, version, engine)
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: it.toString()) }
            writer.write(reply.toString())
            writer.newLine()
            writer.flush()
        }
    }

    private fun handle(request: JSONObject, version: Long, engine: CallAudioEngine?): JSONObject {
        val ok = JSONObject().put("ok", true)
        when (request.getString("op")) {
            "ping" -> ok.put("uid", Process.myUid()).put("version", version).put("callId", engine?.activeCallId())
                .put("engine", engine != null)
                .put("events", org.json.JSONArray(com.vaaniflow.app.audio.HelperLog.recent()))
                .put("audio", engine?.report())
            "callkey" -> {
                val code = Runtime.getRuntime().exec(arrayOf("input", "keyevent", "KEYCODE_CALL")).waitFor()
                com.vaaniflow.app.audio.HelperLog.note("pressed the call key (exit $code)")
                if (code != 0) return JSONObject().put("ok", false).put("error", "input exited $code")
            }
            "start" -> (engine ?: return JSONObject().put("ok", false).put("error", "audio engine unavailable on this phone (see the helper log)")).start(
                CallAudioEngine.Target(
                    callId = request.getString("callId"),
                    mediaUrl = request.getString("mediaUrl"),
                    deviceId = request.getString("deviceId"),
                    deviceToken = request.getString("deviceToken"),
                    foreground = request.optBoolean("foreground", false),
                ),
            )
            "stop" -> engine?.stop(request.optString("callId").takeIf { it.isNotEmpty() })
            "exit" -> Thread {
                engine?.stop()
                Thread.sleep(200)
                exitProcess(0)
            }.start()
            else -> return JSONObject().put("ok", false).put("error", "unknown op")
        }
        return ok
    }

    private fun exitWith(message: String): Nothing {
        Log.e(TAG, message)
        System.err.println(message)
        exitProcess(1)
    }
}
