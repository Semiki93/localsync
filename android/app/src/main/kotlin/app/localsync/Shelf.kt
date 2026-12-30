package app.localsync

import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.MediaStore.Files.FileColumns
import android.provider.MediaStore.MediaColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.security.MessageDigest

/** One file that the PC sends back. */
class Returned(val id: Long, val name: String, val path: String, val size: Long, val category: Category, val capturedAt: Long, val sha256: String)

/**
 * Puts restored files into the shared storage of this phone.
 * It only ever adds: Android picks a free name, and a file stays hidden from other apps until it is complete.
 */
class Shelf(private val context: Context) {
    companion object {
        private const val PENDING = "restorePending"
        private const val OTHER = "application/octet-stream"
        private const val STORAGE = "com.android.externalstorage.documents"

        /** Room that a restore leaves free, so that the phone keeps working. */
        const val RESERVE = 256L * 1024 * 1024

        fun freeBytes() = StatFs(Environment.getExternalStorageDirectory().path).availableBytes

        /** Removes the unfinished files of a restore that ended with a crash or an empty battery. */
        fun tidy(context: Context) {
            val store = Store.of(context)
            if (!store.flag(PENDING, false) || !Work.take()) return
            try {
                Shelf(context).clean()
            } finally {
                Work.done()
            }
        }

        /** The names come from another phone, so nothing in them may lead out of the folder. */
        fun safeName(name: String, fallback: String): String {
            val clean = StringBuilder()
            for (c in name) clean.append(if (c < ' ' || c == '\u007f' || c in "/\\:*?\"<>|") '_' else c)
            val text = clean.toString().trim().trimStart('.').trimEnd('.', ' ')
            if (text.isEmpty()) return fallback
            // File systems count bytes, and Android adds a few of its own.
            val dot = text.lastIndexOf('.').takeIf { it > 0 && text.length - it <= 12 } ?: text.length
            var stem = text.substring(0, dot)
            val end = text.substring(dot)
            while ((stem + end).toByteArray().size > 200) stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
            return stem.trimEnd() + end
        }

        fun safeFolders(path: String) = path.split('/', '\\').filter { it.isNotBlank() && it.trim() != "." && it.trim() != ".." }
            .map { safeName(it, "_") }.take(12)
    }

    private val resolver = context.contentResolver
    private val store = Store.of(context)
    private val library = Library(context)

    /** A file on this phone that may be the same as one from the PC. */
    inner class Local(val uri: Uri, private val media: Media? = null, val document: Document? = null) {
        private var known: String? = null

        @Synchronized
        fun sha(check: () -> Unit): String {
            known?.let { return it }
            val file = when {
                media != null -> library.open(media)
                document != null -> library.open(document)
                else -> resolver.openFileDescriptor(uri, "r") ?: throw IOException("The file is gone")
            }
            val digest = MessageDigest.getInstance("SHA-256")
            file.use {
                val input = FileInputStream(it.fileDescriptor)
                val buffer = ByteArray(512 * 1024)
                while (true) {
                    check()
                    val n = input.read(buffer)
                    if (n < 0) break
                    digest.update(buffer, 0, n)
                }
            }
            return hex(digest.digest()).also { known = it }
        }
    }

    private val files: Uri = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
    private val index = HashMap<Long, ArrayList<Local>>()

    /** Lists the files on this phone that have one of these sizes. Nothing is opened yet. */
    fun look(sizes: Set<Long>, check: () -> Unit) {
        fun add(size: Long, local: Local) {
            index.getOrPut(size) { ArrayList(1) } += local
        }
        val columns = arrayOf(MediaColumns._ID, MediaColumns.SIZE, FileColumns.MEDIA_TYPE, MediaColumns.DATE_MODIFIED)
        resolver.query(MediaStore.Files.getContentUri("external"), columns, "${MediaColumns.SIZE} > 0", null, null)?.use { c ->
            while (c.moveToNext()) {
                val size = c.getLong(1)
                if (size !in sizes) continue
                check()
                val id = c.getLong(0)
                val category = when (c.getInt(2)) {
                    FileColumns.MEDIA_TYPE_IMAGE -> Category.PHOTO
                    FileColumns.MEDIA_TYPE_VIDEO -> Category.VIDEO
                    FileColumns.MEDIA_TYPE_AUDIO -> Category.AUDIO
                    else -> null
                }
                val media = category?.let { Media(id, it, "", "", size, c.getLong(3), 0) }
                add(size, Local(ContentUris.withAppendedId(MediaStore.Files.getContentUri("external"), id), media))
            }
        }
        library.eachDocument { item, _ -> if (item.size in sizes) add(item.size, Local(item.uri, document = item)) }
    }

    fun mayHave(size: Long) = synchronized(index) { index.containsKey(size) }

    /** Looks for the same bytes on this phone. */
    fun find(file: Returned, check: () -> Unit): Local? {
        val same = synchronized(index) { index[file.size]?.toList() } ?: return null
        for (local in same) {
            try {
                if (local.sha(check) == file.sha256) return local
            } catch (_: IOException) {
                check()
            } catch (_: SecurityException) {
                // Files that cannot be read do not count as present.
            }
        }
        return null
    }

    private fun mime(name: String) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: OTHER

    private class Place(val table: Uri, val folder: String)

    /** The original folder where Android allows it, otherwise the one that fits best. */
    private fun place(file: Returned, type: String): Place {
        val folders = safeFolders(file.path.replace('\\', '/').substringBeforeLast('/', ""))
        fun within(table: Uri, home: String, vararg allowed: String): Place {
            val top = folders.firstOrNull()?.let { first -> (listOf(home) + allowed).find { it.equals(first, true) } }
            val path = if (top != null) listOf(top) + folders.drop(1) else listOf(home, folders.lastOrNull() ?: "LocalSync")
            return Place(table, path.joinToString("/") + "/")
        }
        val volume = MediaStore.VOLUME_EXTERNAL_PRIMARY
        val anyType = folders.firstOrNull()?.let { it.equals(Environment.DIRECTORY_DOWNLOADS, true) || it.equals(Environment.DIRECTORY_DOCUMENTS, true) } == true
        return when {
            anyType -> within(files, Environment.DIRECTORY_DOCUMENTS, Environment.DIRECTORY_DOWNLOADS)
            file.category == Category.PHOTO && type.startsWith("image/") ->
                within(MediaStore.Images.Media.getContentUri(volume), Environment.DIRECTORY_PICTURES, Environment.DIRECTORY_DCIM)
            file.category == Category.VIDEO && type.startsWith("video/") ->
                within(MediaStore.Video.Media.getContentUri(volume), Environment.DIRECTORY_MOVIES, Environment.DIRECTORY_DCIM, Environment.DIRECTORY_PICTURES)
            file.category == Category.AUDIO && type.startsWith("audio/") -> within(
                MediaStore.Audio.Media.getContentUri(volume), Environment.DIRECTORY_MUSIC, Environment.DIRECTORY_RINGTONES,
                Environment.DIRECTORY_ALARMS, Environment.DIRECTORY_NOTIFICATIONS, Environment.DIRECTORY_PODCASTS, Environment.DIRECTORY_AUDIOBOOKS,
                *(if (Build.VERSION.SDK_INT >= 31) arrayOf(Environment.DIRECTORY_RECORDINGS) else emptyArray()),
            )
            else -> within(files, Environment.DIRECTORY_DOCUMENTS, Environment.DIRECTORY_DOWNLOADS)
        }
    }

    private fun insert(table: Uri, folder: String, name: String, type: String, takenAt: Long): Uri? = try {
        resolver.insert(table, ContentValues().apply {
            put(MediaColumns.DISPLAY_NAME, name)
            put(MediaColumns.RELATIVE_PATH, folder)
            put(MediaColumns.MIME_TYPE, type)
            put(MediaColumns.IS_PENDING, 1)
            if (takenAt > 0 && (type.startsWith("image/") || type.startsWith("video/"))) put(MediaColumns.DATE_TAKEN, takenAt)
        })
    } catch (_: IllegalArgumentException) {
        // This folder or type is not allowed here.
        null
    } catch (_: IllegalStateException) {
        // Too many files with this name.
        null
    }

    private fun taken(file: Returned) = file.capturedAt.takeIf { it in 1..System.currentTimeMillis() + 86_400_000 } ?: 0

    /** A new, hidden and empty file. */
    fun create(file: Returned): Uri {
        store.setFlag(PENDING, true)
        val name = safeName(file.name.substringAfterLast('/'), "file-${file.id}")
        val type = mime(name)
        val place = place(file, type)
        val stem = name.substringBeforeLast('.')
        val other = "$stem-${file.id}" + name.removePrefix(stem)
        return insert(place.table, place.folder, name, type, taken(file))
            ?: insert(place.table, place.folder, other, type, taken(file))
            ?: insert(files, "${Environment.DIRECTORY_DOWNLOADS}/LocalSync/", other, type, taken(file))
            ?: throw IOException("Android did not accept this file")
    }

    fun open(uri: Uri): ParcelFileDescriptor = resolver.openFileDescriptor(uri, "rw") ?: throw IOException("Android did not open the new file")

    /** Only for files from [create] that are not published yet. */
    fun discard(uri: Uri) {
        try {
            resolver.delete(uri, "${MediaColumns.IS_PENDING} = 1", null)
        } catch (_: Exception) {
            // Cleaned up before the next restore.
        }
    }

    private fun pathOf(uri: Uri): String? {
        @Suppress("DEPRECATION")
        val column = MediaColumns.DATA
        return resolver.query(uri, arrayOf(column), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
    }

    /** Makes a complete file visible. The gallery sorts files without a capture time by the time of the file. */
    fun publish(uri: Uri, file: Returned): Local {
        val time = taken(file)
        if (time > 0) pathOf(uri)?.let { path -> runCatching { File(path).setLastModified(time) } }
        val changed = try {
            resolver.update(uri, ContentValues().apply { put(MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: RuntimeException) {
            throw IOException(e)
        }
        if (changed != 1) throw IOException("Android did not keep the new file")
        val local = Local(uri)
        // Another file from the PC can have the same bytes.
        synchronized(index) { index.getOrPut(file.size) { ArrayList(1) } += local }
        return local
    }

    /** Remembers that the PC has this file, so that a restored file is not offered for backup. */
    fun remember(local: Local, fingerprint: String, sha256: String) {
        local.document?.let { return keep(it, fingerprint, sha256) }
        @Suppress("DEPRECATION")
        val columns = arrayOf(MediaColumns._ID, MediaColumns.SIZE, MediaColumns.DATE_MODIFIED, MediaColumns.DATA, MediaColumns.MIME_TYPE)
        resolver.query(local.uri, columns, null, null, null)?.use { c ->
            if (!c.moveToFirst()) return
            val type = c.getString(4).orEmpty()
            val category = when (type.substringBefore('/')) {
                "image" -> Category.PHOTO
                "video" -> Category.VIDEO
                "audio" -> Category.AUDIO
                else -> null
            }
            if (category != null) store.saveSynced(Media(c.getLong(0), category, "", "", c.getLong(1), c.getLong(2), 0), fingerprint)
            // The same file as Android's folder picker names it, for when its folder is picked later.
            val path = c.getString(3) ?: return
            val root = Environment.getExternalStorageDirectory().path + "/"
            val relative = path.removePrefix(root)
            if (relative == path || category != null && !relative.startsWith(Environment.DIRECTORY_DOCUMENTS) && !relative.startsWith(Environment.DIRECTORY_DOWNLOADS)) return
            val modified = File(path).lastModified()
            val key = DocumentsContract.buildDocumentUri(STORAGE, "primary:$relative")
            if (modified > 0) keep(Document(key.toString(), key, "", "", c.getLong(1), modified), fingerprint, sha256)
        }
    }

    private fun keep(item: Document, fingerprint: String, sha256: String) {
        store.saveFingerprint(item, fingerprint)
        store.saveContentHash(item, sha256)
        store.markSynced(item)
    }

    /** Deletes hidden files that a restore of this app left behind. Finished files are never touched. */
    fun clean() {
        val own = "${MediaColumns.OWNER_PACKAGE_NAME} = ? AND ${MediaColumns.IS_PENDING} = 1"
        val name = arrayOf(context.packageName)
        val column = arrayOf(MediaColumns._ID)
        val cursor = if (Build.VERSION.SDK_INT >= 30) {
            resolver.query(files, column, Bundle().apply {
                putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_ONLY)
                putString(ContentResolver.QUERY_ARG_SQL_SELECTION, own)
                putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, name)
            }, null)
        } else {
            @Suppress("DEPRECATION")
            resolver.query(MediaStore.setIncludePending(files), column, own, name, null)
        }
        val ids = cursor?.use { c -> ArrayList<Long>().apply { while (c.moveToNext()) add(c.getLong(0)) } } ?: return
        for (id in ids) discard(ContentUris.withAppendedId(files, id))
        store.setFlag(PENDING, false)
    }
}
