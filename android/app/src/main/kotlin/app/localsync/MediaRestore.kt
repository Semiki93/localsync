package app.localsync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.text.format.Formatter
import android.util.JsonReader
import android.util.JsonToken
import org.json.JSONObject
import java.io.FileOutputStream
import java.io.IOException
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger

enum class Step(val title: String, val running: Boolean) {
    ASKING("Asking your PC", true),
    WAITING("Choose what to restore on your PC", true),
    LOOKING("Looking at this phone", true),
    COPYING("Restoring to this phone", true),
    COMPLETED("Restore complete", false),
    DECLINED("Declined on the PC", false),
    CANCELLED("Restore cancelled", false),
    INTERRUPTED("Restore stopped", false),
}

/** Written by the restore and read by the screen, like [Progress]. */
class RestoreProgress(val pcName: String) {
    @Volatile var step = Step.ASKING
    @Volatile var categories: Array<Category> = emptyArray()
    @Volatile var position = 0
    @Volatile var restored = 0
    @Volatile var present = 0
    @Volatile var bytesDone = 0L
    @Volatile var bytesTotal = 0L
    @Volatile var speed = 0L
    @Volatile var current = ""
    @Volatile var reconnecting = false
    @Volatile var message = ""
    val failed = ArrayList<String>()
}

/** Brings photos, videos and other files back from the PC, also while the screen is off. */
class RestoreService : Service() {
    companion object {
        private const val CHANNEL = "restore"
        private const val CANCEL = "cancel"

        @Volatile
        var progress: RestoreProgress? = null

        fun start(context: Context) {
            if (progress?.step?.running == true || Work.running) return
            progress = RestoreProgress(Store.of(context).trust?.pcName.orEmpty())
            context.startForegroundService(Intent(context, RestoreService::class.java))
        }

        fun cancel(context: Context) {
            context.startService(Intent(context, RestoreService::class.java).setAction(CANCEL))
        }
    }

    private lateinit var notifications: NotificationManager
    private var worker: Thread? = null
    private var restore: MediaRestore? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == CANCEL) {
            restore?.halt(Step.CANCELLED)
            if (worker == null) stopSelf()
            return START_NOT_STICKY
        }
        val p = progress ?: RestoreProgress(Store.of(this).trust?.pcName.orEmpty()).also { progress = it }
        notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Restores", NotificationManager.IMPORTANCE_LOW))
        startForeground(4, notice(p), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (worker != null) return START_NOT_STICKY
        val work = MediaRestore(this, p) { notifications.notify(4, notice(p)) }
        restore = work
        worker = Thread({
            work.run()
            stopForeground(STOP_FOREGROUND_REMOVE)
            if (!SyncService.watched) notifications.notify(5, notice(p))
            stopSelf()
        }, "restore").apply { start() }
        return START_NOT_STICKY
    }

    /** Android 15 and later limit how long a restore may run in the background per day. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        restore?.halt(Step.INTERRUPTED)
    }

    override fun onDestroy() {
        if (worker?.isAlive == true) restore?.halt(Step.INTERRUPTED)
    }

    private fun notice(p: RestoreProgress): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val builder = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_upload)
            .setColor(getColor(R.color.primary))
            .setContentTitle(if (p.reconnecting) "Reconnecting to your PC" else p.step.title)
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
        if (!p.step.running) {
            val failed = synchronized(p.failed) { p.failed.size }
            val result = listOfNotNull(
                "${plural(p.restored, "file")} restored",
                if (p.present > 0) "%,d already here".format(p.present) else null,
                if (failed > 0) "%,d failed".format(failed) else null,
            ).joinToString()
            return builder.setAutoCancel(true).setContentText(if (p.step == Step.COMPLETED) result else p.message).build()
        }
        val stop = PendingIntent.getService(this, 2, Intent(this, RestoreService::class.java).setAction(CANCEL), PendingIntent.FLAG_IMMUTABLE)
        builder.setOngoing(true).addAction(Notification.Action.Builder(null, "Cancel restore", stop).build())
        if (p.step == Step.COPYING && p.bytesTotal > 0) {
            builder.setProgress(100, (p.bytesDone * 100 / p.bytesTotal).toInt(), false).setContentText("%,d of %,d files".format(p.position, p.categories.size))
        }
        return builder.build()
    }
}

private class Ended(val step: Step, message: String = "") : Exception(message)
private class DiskTrouble(cause: Exception) : Exception(cause)
private class Damaged : Exception()

/** The restore itself. A file counts as restored once all of its bytes match the checksum of the copy on the PC. */
class MediaRestore(private val context: Context, private val p: RestoreProgress, private val changed: () -> Unit) {
    private companion object {
        const val PRIORITY = android.os.Process.THREAD_PRIORITY_BACKGROUND + android.os.Process.THREAD_PRIORITY_MORE_FAVORABLE
        const val RETRY_MS = 120_000L
        const val LANES = 3
        const val FULL = "This phone is full. Free up space and start the restore again. Files that are already here are skipped."
    }

    private class Lane {
        val buffer = ByteArray(256 * 1024)
        @Volatile var bytes = 0L
        /** The last time something arrived, so a long file on a shaky network is not given up. */
        @Volatile var alive = SystemClock.elapsedRealtime()
    }

    private val store = Store.of(context)
    private val shelf = Shelf(context)
    private lateinit var api: Api
    private var id = ""
    private var finishedBytes = 0L
    private var lastNotice = 0L

    @Volatile private var lanes: List<Lane> = emptyList()
    @Volatile private var threads: List<Thread> = emptyList()
    @Volatile private var worker: Thread? = null
    @Volatile private var stop: Ended? = null
    /** The last time the PC answered the [watch]. */
    @Volatile private var seen = 0L

    /** Ends the restore soon, from any thread. */
    fun halt(step: Step) = halt(Ended(step, if (step == Step.INTERRUPTED) "Android stopped the restore. Restored files stay, and starting again continues with the rest." else ""))

    private fun halt(reason: Ended) {
        synchronized(this) {
            if (stop != null) return
            stop = reason
        }
        val self = Thread.currentThread()
        for (thread in threads + listOfNotNull(worker)) if (thread !== self) thread.interrupt()
        // Closing the sockets ends running downloads. This may touch the network, so not on the main thread.
        Thread { if (::api.isInitialized) api.abort() }.start()
    }

    private fun check() {
        stop?.let { throw it }
    }

    private fun pause(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
            check()
        }
    }

    fun run() {
        android.os.Process.setThreadPriority(PRIORITY)
        worker = Thread.currentThread()
        if (!Work.take()) {
            p.message = "A backup is still running. Try again when it is done."
            p.step = Step.INTERRUPTED
            return
        }
        try {
            val step = Awake(context).use { attempt() }
            // From here on nothing may interrupt the goodbye.
            worker = null
            Thread.interrupted()
            try {
                shelf.clean()
            } catch (_: Exception) {
                // Tried again before the next restore.
            }
            goodbye(step)
            p.step = step
        } finally {
            Work.done()
        }
    }

    private fun goodbye(step: Step) {
        if (id.isEmpty()) return
        // The first try can fail, because a stop also closes connections. The PC ends silent restores by itself.
        for (attempt in 0..1) {
            try {
                api.send("/media/restore/$id/finish", JSONObject().put("cancelled", step != Step.COMPLETED))
                return
            } catch (_: IOException) {
                continue
            } catch (_: Exception) {
                return
            }
        }
    }

    private fun attempt(): Step {
        try {
            val trust = store.trust ?: throw Ended(Step.INTERRUPTED, "This phone is not paired.")
            val (found, pc) = Discovery.reach(context, trust)
            api = found
            check()
            if (Feature.MEDIA_RESTORE !in pc.features) throw Ended(Step.INTERRUPTED, "Update LocalSync on your PC to restore photos and files.")
            restore()
            return Step.COMPLETED
        } catch (e: Exception) {
            val reason = stop ?: e as? Ended
            p.message = when {
                reason != null -> reason.message.orEmpty()
                e is ApiError -> e.message.orEmpty()
                e is IOException -> "The PC could not be reached. Check that both devices use the same Wi-Fi."
                else -> "Something went wrong on this phone. Restored files stay, and starting again skips them."
            }
            return reason?.step ?: Step.INTERRUPTED
        }
    }

    private fun restore() {
        shelf.clean()
        id = api.send("/media/restore", JSONObject()).getString("restoreId")
        p.step = Step.WAITING
        show()
        val waiting = Lane()
        while (status(waiting) != "copying") pause(1000)
        val watch = Thread(::watch, "restore-watch").apply { start() }
        try {
            p.step = Step.LOOKING
            show()
            val files = steady(waiting) { api.download("/media/restore/$id") { parse(JsonReader(it.inputStream.reader())) } }
            shelf.look(files.mapTo(HashSet()) { it.size }, ::check)
            val needed = files.filter { !shelf.mayHave(it.size) }.sumOf { it.size }
            val free = Shelf.freeBytes() - Shelf.RESERVE
            if (needed > free) {
                fun size(bytes: Long) = Formatter.formatShortFileSize(context, maxOf(bytes, 0))
                throw Ended(Step.INTERRUPTED, "Not enough space on this phone. The files need ${size(needed)}, and ${size(free)} can be used. Free up space, or choose fewer files on the PC.")
            }
            p.categories = Array(files.size) { files[it].category }
            p.bytesTotal = files.sumOf { it.size }
            p.step = Step.COPYING
            copy(files)
            p.current = ""
        } finally {
            watch.interrupt()
        }
    }

    private fun status(lane: Lane): String {
        check()
        val status = steady(lane) { api.get("/media/restore/$id?brief=1") }.getString("status")
        ending(status)?.let { throw it }
        return status
    }

    private fun ending(status: String) = when (status) {
        "waiting", "copying" -> null
        "declined" -> Ended(Step.DECLINED)
        "cancelled" -> Ended(Step.CANCELLED, "The restore was stopped on the PC. Files that were already restored stay.")
        else -> Ended(Step.INTERRUPTED, "The PC ended this restore. Restored files stay, and starting again skips them.")
    }

    /** The whole restore has ended when the PC answers like this, not just one file. */
    private fun over(e: ApiError) = when (e.code) {
        "not_active" -> ending(e.body.optString("status")) ?: ending("interrupted")
        "no_restore" -> ending("interrupted")
        else -> null
    }

    /** Tells the PC that this phone is still there during long files, and notices when someone stops the restore there. */
    private fun watch() {
        try {
            while (stop == null) {
                Thread.sleep(5000)
                try {
                    val status = api.get("/media/restore/$id?brief=1").getString("status")
                    seen = SystemClock.elapsedRealtime()
                    ending(status)?.let(::halt)
                } catch (e: ApiError) {
                    over(e)?.let(::halt)
                } catch (_: IOException) {
                    // The lanes reconnect.
                }
            }
        } catch (_: InterruptedException) {
            // Done.
        } catch (_: RuntimeException) {
            // An answer that makes no sense. The lanes find out as well.
        }
    }

    /** Reads the list piece by piece, because it can name tens of thousands of files. */
    private fun parse(json: JsonReader): List<Returned> {
        val files = ArrayList<Returned>()
        json.beginObject()
        while (json.hasNext()) {
            if (json.nextName() != "files" || json.peek() != JsonToken.BEGIN_ARRAY) {
                json.skipValue()
                continue
            }
            json.beginArray()
            while (json.hasNext()) file(json)?.let { files += it }
            json.endArray()
        }
        json.endObject()
        return files
    }

    private fun file(json: JsonReader): Returned? {
        var id = -1L
        var name = ""
        var path = ""
        var size = -1L
        var category = ""
        var capturedAt = 0L
        var sha = ""
        json.beginObject()
        while (json.hasNext()) {
            val key = json.nextName()
            if (json.peek() == JsonToken.NULL) json.skipValue()
            else when (key) {
                "id" -> id = json.nextLong()
                "name" -> name = json.nextString()
                "path" -> path = json.nextString()
                "size" -> size = json.nextLong()
                "category" -> category = json.nextString()
                "capturedAt" -> capturedAt = json.nextDouble().toLong()
                "sha256" -> sha = json.nextString()
                else -> json.skipValue()
            }
        }
        json.endObject()
        val kind = Category.entries.find { it.key == category && it != Category.CONTACT }
        if (id < 0 || size < 0 || kind == null || sha.length != 64) return null
        return Returned(id, name, path, size, kind, capturedAt, sha.lowercase())
    }

    private fun copy(files: List<Returned>) {
        val next = AtomicInteger()
        lanes = List(minOf(LANES, files.size)) { Lane() }
        threads = lanes.mapIndexed { number, lane ->
            Thread({
                android.os.Process.setThreadPriority(PRIORITY)
                try {
                    while (true) {
                        check()
                        one(files.getOrNull(next.getAndIncrement()) ?: break, lane)
                    }
                } catch (e: Exception) {
                    halt(e as? Ended ?: Ended(Step.INTERRUPTED, when (e) {
                        is ApiError -> e.message.orEmpty()
                        is IOException -> "The PC could not be reached. Restored files stay, and starting again skips them."
                        else -> "Something went wrong on this phone. Restored files stay, and starting again skips them."
                    }))
                }
            }, "restore-$number")
        }
        for (thread in threads) thread.start()
        // Also after a stop, because the lanes remove their unfinished files.
        for (thread in threads) {
            while (thread.isAlive) {
                try {
                    thread.join()
                } catch (_: InterruptedException) {
                    // The lanes were interrupted too.
                }
            }
        }
        threads = emptyList()
        check()
    }

    private fun one(file: Returned, lane: Lane) {
        p.current = file.name
        lane.alive = SystemClock.elapsedRealtime()
        val present = shelf.find(file, ::check)
        val local = present ?: fetch(file, lane)
        val result = if (present != null) "skipped" else if (local != null) "saved" else "failed"
        lane.alive = SystemClock.elapsedRealtime()
        val answer = try {
            steady(lane, slow = true) { api.send("/media/restore/$id/report", JSONObject().put("fileId", file.id).put("result", result)) }
        } catch (e: ApiError) {
            over(e)?.let { throw it }
            JSONObject()
        }
        if (local != null && !answer.isNull("fingerprint")) {
            try {
                shelf.remember(local, answer.getString("fingerprint"), file.sha256)
            } catch (_: Exception) {
                // At worst the file is offered for backup, and the PC says that it already has it.
            }
        }
        synchronized(p) {
            lane.bytes = 0
            finishedBytes += file.size
            when (result) {
                "saved" -> p.restored++
                "skipped" -> p.present++
                else -> synchronized(p.failed) { p.failed += file.name }
            }
            p.position++
            measure(0)
        }
    }

    /** Null when this file cannot be restored. The others go on. */
    private fun fetch(file: Returned, lane: Lane): Shelf.Local? {
        if (Shelf.freeBytes() < file.size + Shelf.RESERVE) throw Ended(Step.INTERRUPTED, FULL)
        val uri = try {
            shelf.create(file)
        } catch (_: IOException) {
            return null
        } catch (_: RuntimeException) {
            return null
        }
        var kept = false
        try {
            shelf.open(uri).use { target ->
                val fd = target.fileDescriptor
                val out = FileOutputStream(fd)
                var good = false
                for (attempt in 0..1) {
                    val digest = MessageDigest.getInstance("SHA-256")
                    var written = 0L
                    fun restart() {
                        try {
                            Os.ftruncate(fd, 0)
                            Os.lseek(fd, 0, OsConstants.SEEK_SET)
                        } catch (e: ErrnoException) {
                            throw DiskTrouble(e)
                        }
                        digest.reset()
                        written = 0
                    }
                    restart()
                    try {
                        while (written < file.size) {
                            steady(lane) {
                                val range = if (written > 0) mapOf("Range" to "bytes=$written-") else emptyMap()
                                api.download("/media/restore/$id/files/${file.id}", range) { connection ->
                                    if (written > 0 && connection.responseCode != 206) restart()
                                    val input = connection.inputStream
                                    while (true) {
                                        check()
                                        val n = input.read(lane.buffer)
                                        if (n < 0) break
                                        if (written + n > file.size) throw Damaged()
                                        try {
                                            out.write(lane.buffer, 0, n)
                                        } catch (e: IOException) {
                                            throw DiskTrouble(e)
                                        }
                                        digest.update(lane.buffer, 0, n)
                                        written += n
                                        lane.bytes = written
                                        lane.alive = SystemClock.elapsedRealtime()
                                        p.reconnecting = false
                                        measure(n)
                                    }
                                }
                                if (written < file.size) throw IOException("The connection ended early")
                            }
                        }
                        good = hex(digest.digest()) == file.sha256
                    } catch (_: Damaged) {
                        good = false
                    }
                    if (good) break
                }
                if (!good) return null
                try {
                    fd.sync()
                } catch (e: IOException) {
                    throw DiskTrouble(e)
                }
                if (target.statSize != file.size) return null
            }
            check()
            return shelf.publish(uri, file).also { kept = true }
        } catch (e: ApiError) {
            over(e)?.let { throw it }
            return null
        } catch (_: DiskTrouble) {
            check()
            if (Shelf.freeBytes() < Shelf.RESERVE) throw Ended(Step.INTERRUPTED, FULL)
            return null
        } catch (e: IOException) {
            // Only from this phone's storage, because lost connections are retried or end the restore.
            check()
            return null
        } finally {
            if (!kept) shelf.discard(uri)
        }
    }

    /**
     * Repeats a step while the connection is down. Refusals from the PC pass straight through.
     * For a [slow] step the PC may read a large file again before it answers. Asking twice joins the same check.
     */
    private fun <T> steady(lane: Lane, slow: Boolean = false, step: () -> T): T {
        lane.alive = SystemClock.elapsedRealtime()
        var wait = 1000L
        while (true) {
            check()
            val before = lane.alive
            try {
                return step().also { p.reconnecting = false }
            } catch (e: IOException) {
                check()
                if (slow && e is SocketTimeoutException && SystemClock.elapsedRealtime() - seen < 60_000) {
                    lane.alive = SystemClock.elapsedRealtime()
                    continue
                }
                if (lane.alive != before) wait = 1000
                if (SystemClock.elapsedRealtime() - lane.alive > RETRY_MS) {
                    throw Ended(Step.INTERRUPTED, "The PC stayed out of reach. Restored files stay, and starting again skips them.")
                }
                p.reconnecting = true
                p.speed = 0
                show()
                pause(wait)
                wait = minOf(wait * 2, 8000)
            }
        }
    }

    private var windowStart = 0L
    private var windowBytes = 0L

    private fun measure(bytes: Int) = synchronized(p) {
        p.bytesDone = finishedBytes + lanes.sumOf { it.bytes }
        val now = SystemClock.elapsedRealtime()
        if (now - windowStart > 5000) {
            windowStart = now
            windowBytes = 0
        }
        windowBytes += bytes
        val span = now - windowStart
        if (span >= 1000) {
            val latest = windowBytes * 1000 / span
            p.speed = if (p.speed == 0L) latest else (p.speed * 3 + latest) / 4
            windowStart = now
            windowBytes = 0
        }
        if (now - lastNotice > 1500) show()
    }

    private fun show() {
        lastNotice = SystemClock.elapsedRealtime()
        changed()
    }
}
