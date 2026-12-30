package app.localsync

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.net.Network
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Size
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.FileInputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

enum class Phase(val title: String, val running: Boolean) {
    PREPARING("Preparing the request", true),
    WAITING("Accept the sync on your PC", true),
    COPYING("Copying to your PC", true),
    VERIFYING("Verifying checksums", true),
    COMPLETED("Backup complete", false),
    DECLINED("Declined on the PC", false),
    CANCELLED("Sync cancelled", false),
    INTERRUPTED("Sync interrupted", false),
}

/** Written by the sync thread and read by the screen, which looks a few times per second while visible. */
class Progress(val pcName: String) {
    @Volatile var phase = Phase.PREPARING
    @Volatile var prepared = 0
    @Volatile var categories: Array<Category> = emptyArray()
    /** Finished files. A few are sent at once, but they start in order. */
    @Volatile var position = 0
    @Volatile var verified = 0
    @Volatile var bytesDone = 0L
    @Volatile var bytesTotal = 0L
    @Volatile var speed = 0L
    @Volatile var current = ""
    @Volatile var reconnecting = false
    @Volatile var message = ""
    val failed = ArrayList<String>()
    /** Originals that the PC received and checked in this sync. */
    val copied = ArrayList<Uri>()
    /** Originals that were on the PC before. Their copies are not checked in a sync. */
    val present = ArrayList<Uri>()
    /** The question about deleting originals opens by itself only once. */
    var offered = false
}

private class Stopped(val phase: Phase, message: String = "") : Exception(message)
private class Unreadable : Exception()

/** Comes from [media], [document] or [data], for a contact. */
private class Outgoing(
    val fp: String,
    val category: Category,
    val name: String,
    val path: String,
    val size: Long,
    val capturedAt: Long,
    val media: Media? = null,
    val data: ByteArray? = null,
    val document: Document? = null,
) {
    /** Documents with the same fingerprint as this file. One request can hold a fingerprint only once. */
    val twins = ArrayList<Document>()
}

/** One of the files that are sent at the same time, with its own reusable buffer. */
private class Lane(size: Int) {
    val buffer = ByteArray(size)
    @Volatile var bytes = 0L
}

/** A backup and a restore share the disk, the network and the PC, so only one of them runs at a time. */
object Work {
    private val busy = AtomicBoolean()
    val running get() = busy.get()
    fun take() = busy.compareAndSet(false, true)
    fun done() = busy.set(false)
}

/** Keeps the processor and Wi-Fi at work while the screen is off. */
class Awake(context: Context) : Closeable {
    private val cpu = context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "localsync:copy")
    @Suppress("DEPRECATION")
    private val wifi = context.applicationContext.getSystemService(WifiManager::class.java).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "localsync")

    init {
        cpu.acquire(6 * 3_600_000L)
        wifi.acquire()
    }

    override fun close() {
        if (wifi.isHeld) wifi.release()
        if (cpu.isHeld) cpu.release()
    }
}

/** Shows a sync that someone started by hand. */
class SyncService : Service() {
    companion object {
        private const val CHANNEL = "sync"
        private const val CANCEL = "cancel"

        @Volatile
        var progress: Progress? = null

        /** The running sync, which can also be an automatic one. Empty again as soon as it ends. */
        @SuppressLint("StaticFieldLeak")
        @Volatile
        var engine: SyncEngine? = null

        /** The activity sets this, so the result is only notified when nobody is looking. */
        @Volatile
        var watched = false

        fun start(context: Context) {
            if (progress?.phase?.running == true || Work.running) return
            progress = Progress(Store.of(context).trust?.pcName.orEmpty())
            context.startForegroundService(Intent(context, SyncService::class.java))
        }

        fun cancel(context: Context) {
            context.startService(Intent(context, SyncService::class.java).setAction(CANCEL))
        }
    }

    private lateinit var notifications: NotificationManager
    private var worker: Thread? = null
    private var own: SyncEngine? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == CANCEL) {
            (own ?: engine)?.halt(Phase.CANCELLED)
            if (worker == null) stopSelf()
            return START_NOT_STICKY
        }
        val p = progress ?: Progress(Store.of(this).trust?.pcName.orEmpty()).also { progress = it }
        notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Backups", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, notice(p), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (worker != null) return START_NOT_STICKY
        val sync = SyncEngine(this, p) { notifications.notify(1, notice(p)) }
        own = sync
        worker = Thread({
            sync.run()
            stopForeground(STOP_FOREGROUND_REMOVE)
            if (!watched) notifications.notify(2, notice(p))
            stopSelf()
        }, "sync").apply { start() }
        return START_NOT_STICKY
    }

    /** Android 15 and later limit how long a copy may run in the background per day. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        own?.halt(Phase.INTERRUPTED)
    }

    override fun onDestroy() {
        if (worker?.isAlive == true) own?.halt(Phase.INTERRUPTED)
    }

    private fun notice(p: Progress): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val builder = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_upload)
            .setColor(getColor(R.color.primary))
            .setContentTitle(if (p.reconnecting) "Reconnecting to your PC" else p.phase.title)
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
        if (!p.phase.running) {
            return builder.setAutoCancel(true).setContentText(if (p.phase == Phase.COMPLETED) "${plural(p.verified, "file")} verified on ${p.pcName}" else p.message).build()
        }
        val stop = PendingIntent.getService(this, 1, Intent(this, SyncService::class.java).setAction(CANCEL), PendingIntent.FLAG_IMMUTABLE)
        builder.setOngoing(true).addAction(Notification.Action.Builder(null, "Cancel sync", stop).build())
        if (p.phase == Phase.COPYING && p.bytesTotal > 0) {
            builder.setProgress(100, (p.bytesDone * 100 / p.bytesTotal).toInt(), false).setContentText("${p.position} of ${p.categories.size} files")
        }
        return builder.build()
    }
}

/** The sync itself: finds what is new, asks the PC and copies. It works in a service and in a background job. */
class SyncEngine(
    private val context: Context,
    private val p: Progress,
    /** Nobody asked for this one, so it must not make the PC ask anybody either. */
    private val automatic: Boolean = false,
    private val changed: () -> Unit = {},
) {
    private companion object {
        const val CHUNK = 4 * 1024 * 1024
        const val PRIORITY = android.os.Process.THREAD_PRIORITY_BACKGROUND + android.os.Process.THREAD_PRIORITY_MORE_FAVORABLE
        const val RETRY_MS = 120_000L
    }

    private lateinit var api: Api
    private val store = Store.of(context)
    private val library = Library(context)
    private val contentResolver = context.contentResolver
    private var sessionId = ""
    private var lastNotice = 0L
    private var host = ""

    @Volatile
    private var network: Network? = null

    @Volatile
    private var worker: Thread? = null

    @Volatile
    private var stop: Phase? = null

    /** One lane hit a problem, so the others end too. */
    @Volatile
    private var broken = false

    @Volatile
    private var threads: List<Thread> = emptyList()
    private var lanes: List<Lane> = emptyList()
    private var finishedBytes = 0L

    /** Ends the sync soon, from any thread. */
    fun halt(phase: Phase) {
        if (stop != null) return
        stop = phase
        worker?.interrupt()
        for (thread in threads) thread.interrupt()
        // Closing the socket ends a running upload. This may touch the network, so not on the main thread.
        Thread { if (::api.isInitialized) api.abort() }.start()
    }

    private fun check() {
        stop?.let { throw Stopped(it, if (it == Phase.INTERRUPTED) "Android stopped the copy. Finished files are safe." else "") }
        if (broken) throw Stopped(Phase.INTERRUPTED)
    }

    private fun pause(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
            check()
        }
    }

    /** Returns when the sync has ended. [Progress.phase] tells how. */
    fun run() {
        android.os.Process.setThreadPriority(PRIORITY)
        worker = Thread.currentThread()
        if (!Work.take()) {
            p.message = "Another backup or restore is still running."
            p.phase = Phase.INTERRUPTED
            return
        }
        SyncService.engine = this
        try {
            val phase = Awake(context).use { attempt() }
            Thread.interrupted()
            if (phase == Phase.CANCELLED) giveUp()
            record(phase)
            p.phase = phase
        } finally {
            SyncService.engine = null
            Work.done()
        }
    }

    private fun attempt(): Phase {
        try {
            val trust = store.trust ?: throw Stopped(Phase.INTERRUPTED, "This phone is not paired.")
            host = trust.host
            network = HomeWifi.network(context)
            HomeWifi.problem(context, host)?.let { throw Stopped(Phase.INTERRUPTED, it) }
            check()
            api = Api(host, trust)
            sync(p)
            return Phase.COMPLETED
        } catch (e: Stopped) {
            p.message = e.message.orEmpty()
            return e.phase
        } catch (e: ApiError) {
            val cancelled = e.code == "not_active" && e.body.optString("status") == "cancelled"
            p.message = if (cancelled) "The sync was stopped on the PC." else e.message.orEmpty()
            return if (cancelled) Phase.CANCELLED else Phase.INTERRUPTED
        } catch (e: Exception) {
            p.message = if (e is IOException) "The PC could not be reached." else "Something went wrong on this phone."
            return stop ?: Phase.INTERRUPTED
        }
    }

    private fun giveUp() {
        if (sessionId.isEmpty()) return
        try {
            api.send("/sync/cancel", JSONObject().put("sessionId", sessionId))
        } catch (_: Exception) {
            // The PC ends idle sessions by itself.
        }
    }

    /** Android stops long background work and lets it go on later. The history only lists such a part when it copied something. */
    private fun record(phase: Phase) {
        if (automatic && p.verified == 0) return
        val status = if (automatic && phase == Phase.INTERRUPTED) "PAUSED" else phase.name
        store.addHistory(PastSync(System.currentTimeMillis(), status, p.verified, p.bytesDone, p.failed.size, p.pcName))
    }

    /** A copy that began on a trusted network must not go on when the phone joined another one. */
    private fun checkWifi() {
        val now = HomeWifi.network(context) ?: return
        if (now == network) return
        HomeWifi.problem(context, host)?.let { throw Stopped(Phase.INTERRUPTED, it) }
        network = now
    }

    /** Older receivers refuse a whole request when it has a category they do not know. */
    private fun gather(p: Progress, features: Set<String>): List<Outgoing> {
        fun wanted(category: Category) = store.includes(category) && (!category.later || category.key in features)
        val list = LinkedHashMap<String, Outgoing>()
        for (category in Category.MEDIA) {
            if (!wanted(category)) continue
            val fresh = ArrayList<Media>()
            library.eachMedia(category) { item, synced -> if (!synced) fresh += item }
            for (item in fresh) {
                check()
                try {
                    val fp = library.fingerprint(item)
                    list.getOrPut(fp) { Outgoing(fp, category, item.name, item.path, item.size, item.capturedAt, media = item) }
                } catch (_: Exception) {
                    check()
                    p.failed += item.name
                }
                p.prepared++
            }
        }
        if (wanted(Category.CONTACT)) {
            val cards = library.contacts()
            val synced = store.syncedContacts()
            // The PC also writes a dated file with everyone, so it needs the full list.
            if (cards.any { it.fp !in synced }) {
                val now = System.currentTimeMillis()
                for (card in cards) {
                    val name = "${card.name.take(80)}.vcf"
                    list[card.fp] = Outgoing(card.fp, Category.CONTACT, name, "Contacts/$name", card.data.size.toLong(), now, data = card.data)
                }
            }
        }
        if (wanted(Category.DOCUMENT)) {
            val fresh = ArrayList<Document>()
            library.eachDocument({ p.failed += "${it.ifEmpty { "Storage" }} (Android closed this folder)" }) { item, synced -> if (!synced) fresh += item }
            for (item in fresh) {
                check()
                try {
                    val fp = library.fingerprint(item)
                    // A large file can change where the fingerprint does not look, so the PC also gets the full checksum.
                    if (item.size > Library.WHOLE) library.contentHash(item, ::check)
                    val same = list[fp]
                    if (same != null) same.twins += item
                    else list[fp] = Outgoing(fp, Category.DOCUMENT, item.name, item.path, item.size, item.modified, document = item)
                } catch (_: Exception) {
                    check()
                    p.failed += item.name
                }
                p.prepared++
            }
        }
        return list.values.toList()
    }

    private fun previews(items: List<Outgoing>): JSONArray {
        val result = JSONArray()
        for (item in items.asSequence().filter { it.category == Category.PHOTO }.take(18)) {
            check()
            try {
                val image = contentResolver.loadThumbnail(item.media!!.uri, Size(192, 192), null)
                val side = minOf(image.width, image.height)
                val square = Bitmap.createBitmap(image, (image.width - side) / 2, (image.height - side) / 2, side, side)
                val bytes = ByteArrayOutputStream()
                Bitmap.createScaledBitmap(square, 128, 128, true).compress(Bitmap.CompressFormat.JPEG, 70, bytes)
                result.put(JSONObject().put("id", item.fp).put("image", "data:image/jpeg;base64," + base64(bytes.toByteArray())))
            } catch (_: Exception) {
                // Listed by name only.
            }
        }
        return result
    }

    private fun sync(p: Progress) {
        val later = Category.entries.any { it.later && store.includes(it) }
        val items = gather(p, if (later) api.status().features else emptySet())
        if (items.isEmpty()) throw Stopped(Phase.INTERRUPTED, "There is nothing new that can be read.")
        val list = JSONArray()
        for (i in items) {
            // Leaves the field out when there is no checksum.
            list.put(
                JSONObject().put("id", i.fp).put("name", i.name).put("path", i.path).put("size", i.size)
                    .put("category", i.category.key).put("capturedAt", i.capturedAt).putOpt("sha256", i.document?.let(store::contentHash)),
            )
        }
        val request = JSONObject().put("items", list).put("previews", previews(items))
        check()
        sessionId = api.send("/sync/request", request).getString("requestId")
        p.phase = Phase.WAITING
        show()

        var token = ""
        while (token.isEmpty()) {
            pause(1000)
            check()
            val poll = steady(p) { api.get("/sync/request/$sessionId") }
            val status = poll.getString("status")
            if (automatic && status == "waiting") {
                giveUp()
                throw Stopped(Phase.INTERRUPTED, "The PC wanted to ask someone first.")
            }
            when (status) {
                "waiting", "accepted" -> if (!poll.isNull("acceptToken")) token = poll.getString("acceptToken")
                "declined" -> throw Stopped(Phase.DECLINED)
                "cancelled" -> throw Stopped(Phase.CANCELLED, "The sync was stopped on the PC.")
                else -> throw Stopped(Phase.INTERRUPTED, "Nobody answered on the PC in time.")
            }
        }

        val digest = sha256(items.joinToString("\n") { "${it.fp}:${it.size}:${it.category.key}" }.toByteArray())
        val plan = api.send("/sync/manifest", JSONObject().put("sessionId", sessionId).put("acceptToken", token).put("digest", digest))
        val byId = items.associateBy { it.fp }
        val already = plan.getJSONArray("already")
        for (i in 0 until already.length()) {
            val receipt = already.getJSONObject(i)
            val item = byId[receipt.getString("id")] ?: continue
            if (api.receiptIsValid(receipt, item.fp, null)) {
                val sha = receipt.getString("sha256")
                if (item.document != null) confirm(p, item.document, sha, "the PC keeps an older version") else store.markSynced(item.fp, item.category == Category.CONTACT)
                for (twin in item.twins) confirm(p, twin, sha, "comes along next time")
                item.media?.let { synchronized(p.copied) { p.present += it.uri } }
            }
        }
        val missing = plan.getJSONArray("missing")
        val wanted = HashSet<String>().apply { for (i in 0 until missing.length()) add(missing.getString(i)) }
        val resume = plan.getJSONObject("resume")
        val queue = items.filter { it.fp in wanted }
        p.categories = Array(queue.size) { queue[it].category }
        p.bytesTotal = queue.sumOf { it.size }
        p.phase = Phase.COPYING

        // Older receivers do not name a number and take one file at a time.
        copy(p, queue, resume, plan.optInt("lanes", 1).coerceIn(1, 4))
        p.phase = Phase.VERIFYING
        p.current = ""
        steady(p) { api.send("/sync/complete", JSONObject().put("sessionId", sessionId)) }
        val now = System.currentTimeMillis()
        for (category in items.map { it.category }.distinct()) store.setTime("last_${category.key}", now)
    }

    /**
     * For a document that was not sent itself. It only counts as backed up when the copy with checksum [sha] has the same content.
     * Otherwise it stays new, and [reason] tells the user.
     */
    private fun confirm(p: Progress, item: Document, sha: String, reason: String) {
        if (item.size <= Library.WHOLE || store.contentHash(item) == sha) store.markSynced(item)
        else synchronized(p) { p.failed += "${item.name} ($reason)" }
    }

    /** Sends several files at once. Returns when every lane has ended. */
    private fun copy(p: Progress, queue: List<Outgoing>, resume: JSONObject, count: Int) {
        val next = AtomicInteger()
        val problem = AtomicReference<Throwable?>()
        val largest = queue.maxOfOrNull { it.size } ?: return
        lanes = List(minOf(count, queue.size)) { Lane(minOf(CHUNK.toLong(), largest).toInt()) }
        threads = lanes.mapIndexed { number, lane ->
            Thread({
                android.os.Process.setThreadPriority(PRIORITY)
                try {
                    while (true) {
                        check()
                        val item = queue.getOrNull(next.getAndIncrement()) ?: break
                        copyOne(p, item, resume.optLong(item.fp), lane)
                    }
                } catch (e: Throwable) {
                    if (problem.compareAndSet(null, e)) {
                        broken = true
                        for (other in threads) if (other !== Thread.currentThread()) other.interrupt()
                        api.abort()
                    }
                }
            }, "copy-$number")
        }
        for (thread in threads) thread.start()
        for (thread in threads) {
            while (thread.isAlive) {
                try {
                    thread.join()
                } catch (_: InterruptedException) {
                    // Stopping interrupts the lanes as well, so they end soon.
                }
            }
        }
        threads = emptyList()
        problem.get()?.let { throw it }
    }

    private fun copyOne(p: Progress, item: Outgoing, from: Long, lane: Lane) {
        p.current = item.name
        var receipt: JSONObject? = null
        for (attempt in 0..1) {
            try {
                receipt = upload(p, item, if (attempt == 0) from else 0, lane)
                break
            } catch (_: Unreadable) {
                break
            } catch (e: ApiError) {
                if (e.code != "checksum") throw e
            }
        }
        if (receipt != null) {
            // The receipt has the checksum of exactly the bytes that were read from this phone.
            if (item.document != null) store.markSynced(item.document) else store.markSynced(item.fp, item.category == Category.CONTACT)
            for (twin in item.twins) confirm(p, twin, receipt.getString("sha256"), "comes along next time")
        }
        synchronized(p) {
            lane.bytes = 0
            if (receipt != null) {
                p.verified++
                finishedBytes += item.size
                item.media?.let { synchronized(p.copied) { p.copied += it.uri } }
            } else {
                p.failed += item.name
                p.bytesTotal -= item.size
            }
            p.position++
            p.bytesDone = finishedBytes + lanes.sumOf { it.bytes }
        }
    }

    /** Repeats a step while the connection is down. Refusals from the PC pass straight through. */
    private fun <T> steady(p: Progress, step: () -> T): T {
        val started = SystemClock.elapsedRealtime()
        var wait = 1000L
        while (true) {
            check()
            try {
                return step().also { p.reconnecting = false }
            } catch (e: Exception) {
                check()
                val offline = e is IOException || e is ApiError && (e.code == "short_chunk" || e.code == "busy")
                if (!offline) throw e
                if (SystemClock.elapsedRealtime() - started > RETRY_MS) {
                    throw Stopped(Phase.INTERRUPTED, "The PC stayed out of reach. Finished files are safe.")
                }
                checkWifi()
                p.reconnecting = true
                p.speed = 0
                show()
                pause(wait)
                wait = minOf(wait * 2, 8000)
            }
        }
    }

    private class Source(val read: (from: Long, length: Int, into: ByteArray) -> Unit, private val closer: Closeable?) : Closeable {
        override fun close() = closer?.close() ?: Unit
    }

    private fun source(item: Outgoing): Source {
        if (item.data != null) return Source({ from, length, into -> item.data.copyInto(into, 0, from.toInt(), from.toInt() + length) }, null)
        val file = try {
            if (item.document != null) library.open(item.document) else library.open(item.media!!)
        } catch (_: Exception) {
            throw Unreadable()
        }
        val channel = FileInputStream(file.fileDescriptor).channel
        return Source(
            { from, length, into ->
                try {
                    Library.readFully(channel, from, length, into)
                } catch (_: IOException) {
                    check()
                    throw Unreadable()
                }
            },
            file,
        )
    }

    private fun upload(p: Progress, item: Outgoing, from: Long, lane: Lane): JSONObject = source(item).use { source ->
        val buffer = lane.buffer
        val digest = MessageDigest.getInstance("SHA-256")
        var hashed = 0L
        var offset = from
        var sha = ""
        var uncertain = false

        /** Loads a part and adds the bytes that were not hashed yet. */
        fun load(start: Long, length: Int) {
            source.read(start, length, buffer)
            val end = start + length
            if (end > hashed) {
                digest.update(buffer, (hashed - start).toInt(), (end - hashed).toInt())
                hashed = end
            }
            if (hashed == item.size && sha.isEmpty()) sha = hex(digest.digest())
        }

        fun catchUp(end: Long) {
            while (hashed < end) {
                check()
                load(hashed, minOf(CHUNK.toLong(), end - hashed).toInt())
            }
        }

        while (true) {
            val reply = steady(p) {
                val session = mapOf("X-Session" to sessionId)
                if (uncertain) {
                    // After a dropped connection only the PC knows how much it kept.
                    val known = api.get("/sync/blob/${item.fp}", session)
                    uncertain = false
                    offset = known.getLong("offset")
                    if (known.has("receipt")) {
                        catchUp(item.size)
                        return@steady known
                    }
                }
                catchUp(offset)
                val length = minOf(CHUNK.toLong(), item.size - offset).toInt()
                load(offset, length)
                val final = offset + length == item.size
                val headers = session + mapOf("X-Chunk-Offset" to "$offset", "X-Content-SHA256" to if (final) sha else "")
                try {
                    api.authed { auth ->
                        api.call("PUT", "/sync/blob/${item.fp}", length.toLong(), auth + headers) { out ->
                            var sent = 0
                            while (sent < length) {
                                check()
                                val n = minOf(128 * 1024, length - sent)
                                out.write(buffer, sent, n)
                                sent += n
                                lane.bytes = offset + sent
                                measure(p, n)
                            }
                        }
                    }
                } catch (e: ApiError) {
                    if (e.code == "wrong_offset") return@steady e.body
                    uncertain = e.code == "short_chunk" || e.code == "busy"
                    throw e
                } catch (e: IOException) {
                    uncertain = true
                    throw e
                }
            }
            offset = reply.getLong("offset")
            reply.optJSONObject("receipt")?.let {
                if (!api.receiptIsValid(it, item.fp, sha)) throw Stopped(Phase.INTERRUPTED, "The PC sent a receipt that could not be confirmed.")
                return it
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("unreachable")
    }

    private var windowStart = 0L
    private var windowBytes = 0L

    private fun measure(p: Progress, bytes: Int) = synchronized(p) {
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
