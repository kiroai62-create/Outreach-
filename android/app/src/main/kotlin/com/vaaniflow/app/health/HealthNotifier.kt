package com.vaaniflow.app.health

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import com.vaaniflow.app.DialerActivity
import com.vaaniflow.app.R
import com.vaaniflow.app.ai.AiSettings

/**
 * One notification per problem, with the fix steps. It stays until the problem is gone: it is
 * ongoing, and if the user swipes it away anyway (Android 14+ allows that) it comes straight back.
 * Tapping it, or its button, opens the app right at the fix.
 */
object HealthNotifier {
    private const val CHANNEL_ID = "problems"
    private const val EXTRA_KIND = "kind"
    /** What is on screen now, so a check every few seconds doesn't re-post unchanged notifications. */
    private val posted = mutableMapOf<IssueKind, Issue>()
    /** Already alerted once with sound; later posts of the same problem are silent. */
    private val alerted = mutableSetOf<IssueKind>()

    @Synchronized
    fun sync(context: Context, issues: List<Issue>) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        // AI switched off on purpose: no nagging. The AI tab still lists the problems.
        val show = if (AiSettings.load(context).mode == AiSettings.Mode.OFF) emptyList() else issues
        for (kind in IssueKind.entries) {
            if (show.none { it.kind == kind } && posted.remove(kind) != null) {
                nm.cancel(kind.notificationId)
                alerted.remove(kind)
            }
        }
        if (show.isEmpty()) return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Problems to fix", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Shown until a problem that stops the AI from taking calls is fixed."
            },
        )
        for (issue in show) {
            if (posted[issue.kind] == issue) continue
            runCatching { nm.notify(issue.kind.notificationId, build(context, issue)) }
            posted[issue.kind] = issue
            alerted += issue.kind
        }
    }

    /** The user swiped one away: forget it, so the next check puts it back if still broken. */
    @Synchronized
    internal fun dismissed(kind: IssueKind) {
        posted.remove(kind)
    }

    private fun build(context: Context, issue: Issue): Notification {
        val steps = issue.steps.mapIndexed { i, s -> "${i + 1}. $s" }.joinToString("\n")
        val fix = PendingIntent.getActivity(
            context, issue.kind.notificationId,
            Intent(context, DialerActivity::class.java)
                .putExtra(DialerActivity.EXTRA_TAB, "assistant")
                .putExtra(DialerActivity.EXTRA_FIX, issue.kind.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val back = PendingIntent.getBroadcast(
            context, issue.kind.notificationId,
            Intent(context, ProblemDismissedReceiver::class.java).putExtra(EXTRA_KIND, issue.kind.name),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_vaaniflow)
            .setColor(context.getColor(R.color.brand))
            .setContentTitle(issue.title)
            .setContentText(issue.summary)
            .setStyle(Notification.BigTextStyle().bigText("${issue.summary}\n\nHow to fix:\n$steps"))
            .setContentIntent(fix)
            .setDeleteIntent(back)
            .addAction(Notification.Action.Builder(null as Icon?, issue.fixLabel, fix).build())
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_ERROR)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .apply {
                // Already alerted once: a re-posted alert (swiped away, text changed) comes back quietly.
                if (issue.kind in alerted) setGroup("problems-quiet").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            }
            .build()
    }

    class ProblemDismissedReceiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val kind = intent.getStringExtra(EXTRA_KIND)?.let { runCatching { IssueKind.valueOf(it) }.getOrNull() } ?: return
            dismissed(kind)
            HealthMonitor.checkSoon(context)
        }
    }
}
