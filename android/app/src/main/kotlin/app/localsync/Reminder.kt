package app.localsync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent

/** Once a week on Wi-Fi, says when new files are waiting. Nothing is copied. */
class Reminder : JobService() {
    companion object {
        private const val DAY = 86_400_000L
        private const val CHANNEL = "reminder"

        fun set(context: Context, on: Boolean) {
            val jobs = context.getSystemService(JobScheduler::class.java)
            if (!on) return jobs.cancel(1)
            jobs.schedule(
                JobInfo.Builder(1, ComponentName(context, Reminder::class.java))
                    .setPeriodic(7 * DAY, DAY)
                    .setPersisted(true)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
                    .setRequiresBatteryNotLow(true)
                    .build(),
            )
        }
    }

    override fun onStartJob(params: JobParameters): Boolean {
        Thread {
            runCatching(::look)
            jobFinished(params, false)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters) = false

    private fun look() {
        val store = Store.of(this)
        val library = Library(this)
        val chosen = Category.entries.filter(store::includes)
        val recent = chosen.any { System.currentTimeMillis() - store.time("last_${it.key}") < 3 * DAY }
        if (store.trust == null || recent || Work.running || SyncService.progress?.phase?.running == true) return
        val waiting = chosen.map { it to library.count(it).fresh }.filter { it.second > 0 }
        if (waiting.isEmpty()) return
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        manager.notify(
            3,
            Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_upload)
                .setColor(getColor(R.color.primary))
                .setContentTitle("New files to back up")
                .setContentText(waiting.joinToString { (category, n) -> plural(n, category.one) })
                .setContentIntent(open)
                .setAutoCancel(true)
                .build(),
        )
    }
}
