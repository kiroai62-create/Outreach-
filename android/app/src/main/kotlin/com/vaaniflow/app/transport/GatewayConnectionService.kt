package com.vaaniflow.app.transport

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import com.vaaniflow.app.DialerActivity
import com.vaaniflow.app.R

/**
 * Keeps the app process running so the gateway WebSocket survives in the background. Without it
 * Android (and Vivo's power manager in particular) freezes the app within minutes and the phone
 * drops off the gateway.
 */
class GatewayConnectionService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        GatewayRuntime.initialize(applicationContext)
        return START_STICKY
    }

    private val aiListener: () -> Unit = {
        refreshNotification(this)
        com.vaaniflow.app.health.HealthMonitor.checkSoon(this) // AI on/off shows or hides the problem alerts
    }

    /** The audio helper couldn't start without Wi-Fi: start it as soon as the phone joins any Wi-Fi. */
    private val wifiCallback = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: android.net.Network) {
            if (com.vaaniflow.app.shell.ShellLauncher.lastKnownRunning == true) return
            if (!com.vaaniflow.app.shell.ShellLauncher.isPaired(applicationContext)) return
            Thread({
                Thread.sleep(3_000) // let Wi-Fi become the default network first
                com.vaaniflow.app.shell.ShellLauncher.ensureRunning(applicationContext)
            }, "wifi-audio-start").start()
        }
    }

    /** Checks for problems every minute while the app runs (see HealthMonitor). */
    private val healthTimer = java.util.concurrent.Executors.newSingleThreadScheduledExecutor { Thread(it, "health-timer") }

    override fun onCreate() {
        super.onCreate()
        com.vaaniflow.app.ai.AiSettings.addListener(aiListener)
        healthTimer.scheduleWithFixedDelay(
            { com.vaaniflow.app.health.HealthMonitor.checkSoon(applicationContext) }, 20, 60, java.util.concurrent.TimeUnit.SECONDS,
        )
        runCatching {
            getSystemService(android.net.ConnectivityManager::class.java).registerNetworkCallback(
                android.net.NetworkRequest.Builder().addTransportType(android.net.NetworkCapabilities.TRANSPORT_WIFI).build(),
                wifiCallback,
            )
        }
    }

    override fun onDestroy() {
        healthTimer.shutdownNow()
        runCatching { getSystemService(android.net.ConnectivityManager::class.java).unregisterNetworkCallback(wifiCallback) }
        com.vaaniflow.app.ai.AiSettings.removeListener(aiListener)
        super.onDestroy()
    }

    internal fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "VaaniFlow AI status", NotificationManager.IMPORTANCE_MIN).apply {
                description = "Shown while the phone stays connected to VaaniFlow, with a quick AI on/off switch."
                setShowBadge(false)
            },
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, DialerActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val ai = com.vaaniflow.app.ai.AiSettings.load(this)
        val aiOn = ai.mode != com.vaaniflow.app.ai.AiSettings.Mode.OFF
        val toggle = PendingIntent.getBroadcast(
            this, 3, Intent(this, AiToggleReceiver::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_vaaniflow)
            .setColor(getColor(R.color.brand))
            .setContentTitle(if (aiOn) "VaaniFlow AI is on" else "VaaniFlow AI is off")
            .setContentText(if (aiOn) ai.mode.label + (if (ai.skipContacts) " · contacts ring normally" else "") else "Every call rings on this phone.")
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?, if (aiOn) "Turn AI off" else "Turn AI on", toggle).build())
            .build()
    }

    companion object {
        /** Redraws the status notification (AI switched on or off). */
        fun refreshNotification(context: Context) {
            val service = context as? GatewayConnectionService
            if (service != null) {
                context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, service.buildNotification())
            } else {
                start(context)
            }
        }

        private const val CHANNEL_ID = "connection"
        private const val NOTIFICATION_ID = 7002

        /** Safe to call from anywhere; background start restrictions are logged, not thrown. */
        fun start(context: Context) {
            runCatching { context.startForegroundService(Intent(context, GatewayConnectionService::class.java)) }
                .onFailure { Log.w("GatewayConnection", "could not start foreground service", it) }
        }
    }
}

/** "Turn AI on/off" in the status notification. */
class AiToggleReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        com.vaaniflow.app.ai.AiSettings.toggle(context)
        GatewayConnectionService.start(context) // onStartCommand redraws the notification
    }
}
