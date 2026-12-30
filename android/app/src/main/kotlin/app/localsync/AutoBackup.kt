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
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * About once a day, copies new files while the phone charges on Wi-Fi.
 *
 * The copy runs inside the job. Android does not let an app start a foreground service from the background,
 * and it ends a job after some minutes. That is fine: the sync stops cleanly, Android runs the job again a
 * little later, and the PC knows how far every file got.
 */
class AutoBackup : JobService() {
    companion object {
        private const val JOB = 2
        private const val HOUR = 3_600_000L
        private const val DAY = 24 * HOUR
        private const val CHANNEL = "auto"

        /** The PC keeps this much free. */
        private const val PC_RESERVE = 2L * 1024 * 1024 * 1024

        // Names in the settings store.
        private const val DONE = "autoDone"
        private const val SINCE = "autoSince"
        private const val WARNED = "autoWarned"
        private const val MISSES = "autoMisses"
        private const val COPIED = "autoCopied"
        private const val PROBLEM = "autoProblem"

        const val NEEDS_ACCEPT = "Turn on \"Accept syncs automatically\" for this phone in LocalSync on the PC."

        fun set(context: Context, on: Boolean) {
            val jobs = context.getSystemService(JobScheduler::class.java)
            val store = Store.of(context)
            store.setNote(PROBLEM, "")
            store.setTime(MISSES, 0)
            if (!on) return jobs.cancel(JOB)
            store.setTime(SINCE, System.currentTimeMillis())
            schedule(context, jobs)
        }

        /** Brings the job back when Android dropped it, for example after the app was stopped by force. */
        fun ensure(context: Context) {
            val jobs = context.getSystemService(JobScheduler::class.java)
            if (Store.of(context).flag(Flag.AUTO, false) && jobs.getPendingJob(JOB) == null) schedule(context, jobs)
        }

        private fun schedule(context: Context, jobs: JobScheduler) {
            // The PC is on this network, so it does not matter whether Wi-Fi has internet.
            val wifi = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build()
            jobs.schedule(
                // Looks more often than once a day, because the PC is not always on.
                JobInfo.Builder(JOB, ComponentName(context, AutoBackup::class.java))
                    .setPeriodic(4 * HOUR)
                    .setPersisted(true)
                    .setRequiresCharging(true)
                    .setRequiredNetwork(wifi)
                    .setBackoffCriteria(30_000, JobInfo.BACKOFF_POLICY_LINEAR)
                    .build(),
            )
        }

        fun lastDone(store: Store) = store.time(DONE)

        /** Why the last try did not work, or empty. */
        fun problem(store: Store) = store.note(PROBLEM)
    }

    private lateinit var store: Store

    @Volatile
    private var engine: SyncEngine? = null

    @Volatile
    private var stopped = false

    override fun onStartJob(params: JobParameters): Boolean {
        stopped = false
        store = Store.of(this)
        Thread({
            val again = try {
                work()
            } catch (_: Exception) {
                false
            }
            if (!stopped) jobFinished(params, again)
        }, "auto-backup").start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        stopped = true
        engine?.halt(Phase.INTERRUPTED)
        // Goes on as soon as Android allows it again.
        return store.flag(Flag.AUTO, false)
    }

    /** True to try again soon. */
    private fun work(): Boolean {
        val now = System.currentTimeMillis()
        val trust = store.trust
        // Twenty hours, so that a phone that charges every night does not skip one.
        if (trust == null || !store.flag(Flag.AUTO, false) || now - store.time(DONE) in 0 until 20 * HOUR) return false
        // Not while someone looks at the app, because a sync screen would appear out of nowhere.
        if (Work.running || SyncService.watched) return true
        val library = Library(this)
        val waiting = Category.entries.filter(store::includes).map { it to library.count(it) }.filter { it.second.fresh > 0 }
        if (waiting.isEmpty()) return done()

        // A cable is fine on any network.
        HomeWifi.problem(this, trust.host)?.let { if (Discovery.cableHosts().isEmpty()) return missed(it) }
        val pc = try {
            Discovery.reach(this, trust).second
        } catch (e: ApiError) {
            return missed(e.message.orEmpty())
        } catch (_: Exception) {
            return missed("The PC could not be reached.")
        }
        HomeWifi.problem(this, store.trust?.host.orEmpty())?.let { return missed(it) }
        if (stopped) return false
        // Without this the PC would open a window, although nobody asked for a backup.
        if (!pc.autoAccept) return missed(NEEDS_ACCEPT)
        if (!pc.driveReady) {
            store.setNote(PROBLEM, "The backup drive is not connected to the PC.")
            return false
        }
        // An older PC does not take every kind of file.
        val fresh = waiting.filter { (category) -> !category.later || category.key in pc.features }
        if (fresh.isEmpty()) return done()
        if (pc.freeBytes < fresh.sumOf { it.second.bytes } + PC_RESERVE) return missed("The PC does not have enough free space.")

        val p = Progress(pc.name).apply { offered = true }
        val sync = SyncEngine(this, p, automatic = true)
        engine = sync
        if (stopped || Work.running || SyncService.watched) return !stopped
        SyncService.progress = p
        sync.run()
        engine = null
        // The screen keeps the result only for someone who is looking at it.
        if (!SyncService.watched && SyncService.progress === p) SyncService.progress = null

        store.setTime(COPIED, store.time(COPIED) + p.verified)
        if (p.phase == Phase.COMPLETED) {
            val copied = store.time(COPIED).toInt()
            done()
            if (copied > 0) notify("Backed up automatically", "${plural(copied, "file")} verified on ${p.pcName}")
            return false
        }
        // Someone stopped it, here or on the PC. That counts for today.
        if (p.phase == Phase.CANCELLED || p.phase == Phase.DECLINED) return done()
        if (stopped) return false
        missed(p.message.ifEmpty { "The copy was interrupted." })
        return p.verified > 0
    }

    private fun done(): Boolean {
        store.setTime(DONE, System.currentTimeMillis())
        store.setTime(MISSES, 0)
        store.setTime(COPIED, 0)
        store.setNote(PROBLEM, "")
        return false
    }

    /** One bad day is normal. Only says something when new files have been waiting for days. */
    private fun missed(reason: String): Boolean {
        val now = System.currentTimeMillis()
        store.setNote(PROBLEM, reason)
        store.setTime(MISSES, store.time(MISSES) + 1)
        val waiting = now - maxOf(store.time(DONE), store.time(SINCE))
        if (store.time(MISSES) >= 3 && waiting > 3 * DAY && now - store.time(WARNED) > 7 * DAY) {
            store.setTime(WARNED, now)
            notify("No automatic backup for ${plural((waiting / DAY).toInt(), "day")}", reason)
        }
        return false
    }

    private fun notify(title: String, text: String) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Automatic backups", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        manager.notify(
            6,
            Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_upload)
                .setColor(getColor(R.color.primary))
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build(),
        )
    }
}
