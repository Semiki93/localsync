package app.localsync

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document as Entry
import android.provider.MediaStore
import java.io.FileInputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest

enum class Category(
    val key: String,
    val label: String,
    val one: String,
    /** Categories that came later stay off until the user wants them. Older receivers do not know them either. */
    val later: Boolean = false,
) {
    PHOTO("photo", "Photos", "photo"),
    VIDEO("video", "Videos", "video"),
    AUDIO("audio", "Audio", "audio file", true),
    DOCUMENT("document", "Documents", "document", true),
    CONTACT("contact", "Contacts", "contact");

    companion object {
        /** Listed by Android itself, with folders that can be switched on and off. */
        val MEDIA = listOf(PHOTO, VIDEO, AUDIO)
    }
}

class Media(val id: Long, val category: Category, val name: String, val path: String, val size: Long, val modified: Long, val capturedAt: Long) {
    val uri: Uri
        get() = ContentUris.withAppendedId(table(category), id)

    companion object {
        fun table(category: Category): Uri = when (category) {
            Category.PHOTO -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            Category.VIDEO -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            Category.AUDIO -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
            else -> throw IllegalArgumentException("Not in the media library")
        }
    }
}

/** A file in a folder that the user picked. [key] stays the same when the folder above it is picked later. */
class Document(val key: String, val uri: Uri, val name: String, val path: String, val size: Long, val modified: Long)

/** A picked folder. Not [readable] once the folder or the permission is gone. */
class DocumentFolder(val uri: Uri, val path: String, val readable: Boolean, val files: Int = 0, val bytes: Long = 0) {
    val name: String get() = path.substringAfterLast('/').ifEmpty { "Storage" }
}

class Card(val name: String, val data: ByteArray, val fp: String)

class Folder(val path: String, var files: Int = 0, var bytes: Long = 0) {
    val name: String get() = path.trimEnd('/').substringAfterLast('/').ifEmpty { "Main storage" }
}

class Count(val total: Int, val fresh: Int, val bytes: Long)

class Library(private val context: Context) {
    private val resolver = context.contentResolver
    private val store = Store.of(context)

    private fun granted(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    val canReadMedia: Boolean
        get() = if (Build.VERSION.SDK_INT >= 33) {
            granted(Manifest.permission.READ_MEDIA_IMAGES) || granted(Manifest.permission.READ_MEDIA_VIDEO) || onlySelected
        } else {
            granted(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

    /** Android 14 and later let the user share just a few items. */
    val onlySelected: Boolean
        get() = Build.VERSION.SDK_INT >= 34 && granted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) &&
            !granted(Manifest.permission.READ_MEDIA_IMAGES) && !granted(Manifest.permission.READ_MEDIA_VIDEO)

    /** Before Android 13 one permission covers all media. */
    val canReadAudio: Boolean
        get() = granted(if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE)

    fun canRead(category: Category) = when (category) {
        Category.PHOTO, Category.VIDEO -> canReadMedia
        Category.AUDIO -> canReadAudio
        Category.DOCUMENT -> store.documentFolders.isNotEmpty()
        Category.CONTACT -> canReadContacts
    }

    val canReadContacts: Boolean get() = granted(Manifest.permission.READ_CONTACTS)

    /** Streams media newest first. Nothing is kept in memory and no file is opened. */
    fun eachMedia(category: Category, visit: (item: Media, synced: Boolean) -> Unit) {
        if (!canRead(category)) return
        val rule = store.folderRule(category)
        var lastFolder: String? = null
        var included = false
        // Recordings rarely carry a capture time.
        val time = if (category == Category.AUDIO) MediaStore.MediaColumns.DATE_ADDED else MediaStore.MediaColumns.DATE_TAKEN
        val columns = arrayOf(
            MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_MODIFIED, time,
        )
        store.syncedMedia().use { known ->
            var more = known.moveToFirst()
            resolver.query(Media.table(category), columns, "${MediaStore.MediaColumns.SIZE} > 0", null, "${MediaStore.MediaColumns._ID} DESC")?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0)
                    val folder = c.getString(2).orEmpty()
                    while (more && known.getLong(0) > id) more = known.moveToNext()
                    if (folder != lastFolder) {
                        lastFolder = folder
                        included = rule.includes(folder)
                    }
                    if (!included) continue
                    val name = c.getString(1) ?: "$id"
                    val modified = c.getLong(4)
                    val taken = if (category == Category.AUDIO || c.isNull(5)) modified * 1000 else c.getLong(5)
                    val item = Media(id, category, name, folder + name, c.getLong(3), modified, taken)
                    visit(item, more && known.getLong(0) == id && known.getLong(1) == item.size && known.getLong(2) == modified)
                }
            }
        }
    }

    /** Unchanged files that the PC has confirmed. Documents are left out, because they are never deleted from the phone. */
    fun backedUp(): List<Media> = ArrayList<Media>().apply {
        for (category in Category.MEDIA) eachMedia(category) { item, synced -> if (synced) add(item) }
    }

    /** Every folder with files of this kind, largest first. */
    fun folders(category: Category): List<Folder> {
        if (!canRead(category)) return emptyList()
        val found = HashMap<String, Folder>()
        val columns = arrayOf(MediaStore.MediaColumns.RELATIVE_PATH, MediaStore.MediaColumns.SIZE)
        resolver.query(Media.table(category), columns, "${MediaStore.MediaColumns.SIZE} > 0", null, null)?.use { c ->
            while (c.moveToNext()) {
                val folder = found.getOrPut(c.getString(0).orEmpty()) { Folder(c.getString(0).orEmpty()) }
                folder.files++
                folder.bytes += c.getLong(1)
            }
        }
        return found.values.sortedWith(compareByDescending<Folder> { it.files }.thenBy { it.path })
    }

    // Documents

    /** Picked folders whose permission is still there. */
    private fun readableFolders(): List<Uri> {
        val allowed = resolver.persistedUriPermissions.filter { it.isReadPermission }.map { it.uri }.toSet()
        return store.documentFolders.map(Uri::parse).filter { it in allowed }
    }

    /** How many picked folders Android no longer lets this app read. */
    val lostFolders: Int get() = store.documentFolders.size - readableFolders().size

    /** Like `Documents/Work`. */
    private fun pathOf(folder: Uri): String {
        val id = DocumentsContract.getTreeDocumentId(folder)
        val path = id.substringAfter(':', id).trim('/')
        if (folder.authority == STORAGE) return if (id.startsWith("home:")) "Documents/$path".trimEnd('/') else path
        return try {
            resolver.query(DocumentsContract.buildDocumentUriUsingTree(folder, id), arrayOf(Entry.COLUMN_DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null }
        } catch (_: Exception) {
            null
        } ?: path
    }

    fun documentFolders(): List<DocumentFolder> {
        val readable = readableFolders().toSet()
        return store.documentFolders.map(Uri::parse).map { folder ->
            var files = 0
            var bytes = 0L
            val found = folder in readable && walk(folder, HashSet()) {
                files++
                bytes += it.size
            }
            DocumentFolder(folder, pathOf(folder), found, files, bytes)
        }.sortedBy { it.path.lowercase() }
    }

    /** False when a folder above it is already picked. Folders inside the new one are covered by it and removed. */
    fun addFolder(folder: Uri): Boolean {
        fun inside(child: Uri, parent: Uri): Boolean {
            if (child.authority != STORAGE || parent.authority != STORAGE) return false
            val above = DocumentsContract.getTreeDocumentId(parent)
            return DocumentsContract.getTreeDocumentId(child).startsWith(if (above.endsWith(':')) above else "$above/")
        }
        if (readableFolders().any { it != folder && inside(folder, it) }) return false
        resolver.takePersistableUriPermission(folder, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val covered = store.documentFolders.map(Uri::parse).filter { it != folder && inside(it, folder) }
        store.documentFolders += folder.toString()
        covered.forEach(::removeFolder)
        return true
    }

    fun removeFolder(folder: Uri) {
        store.documentFolders -= folder.toString()
        try {
            resolver.releasePersistableUriPermission(folder, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
            // The user already took it back in Android's settings.
        }
    }

    /**
     * Every document in the picked folders. Each folder takes one query, and no file is opened.
     * [lost] gets the picked folders that could not be read.
     */
    fun eachDocument(lost: (folder: String) -> Unit = {}, visit: (item: Document, synced: Boolean) -> Unit) {
        val chosen = store.documentFolders
        if (chosen.isEmpty()) return
        val known = store.documents()
        val readable = readableFolders().toSet()
        val seen = HashSet<String>()
        for (folder in chosen.map(Uri::parse)) {
            val found = folder in readable && walk(folder, seen) { item ->
                val old = known[item.key]
                visit(item, old != null && old.synced && old.size == item.size && old.modified == item.modified)
            }
            if (!found) lost(pathOf(folder))
        }
    }

    /** Without recursion, so deep folders are no problem. False when the picked folder itself cannot be read. */
    private fun walk(tree: Uri, seen: MutableSet<String>, visit: (Document) -> Unit): Boolean {
        val columns = arrayOf(
            Entry.COLUMN_DOCUMENT_ID, Entry.COLUMN_DISPLAY_NAME, Entry.COLUMN_MIME_TYPE,
            Entry.COLUMN_SIZE, Entry.COLUMN_LAST_MODIFIED, Entry.COLUMN_FLAGS,
        )
        val top = DocumentsContract.getTreeDocumentId(tree)
        val open = ArrayList<Pair<String, String>>()
        open += top to pathOf(tree)
        while (open.isNotEmpty()) {
            val (id, path) = open.removeAt(open.lastIndex)
            if (!seen.add("${tree.authority}/$id")) continue
            val cursor = try {
                resolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), columns, null, null, null)
            } catch (_: Exception) {
                // Some folders, like those of other apps, stay closed.
                null
            }
            if (cursor == null) {
                if (id == top) return false
                continue
            }
            cursor.use { c ->
                while (c.moveToNext()) {
                    val child = c.getString(0) ?: continue
                    val name = c.getString(1) ?: child.substringAfterLast('/')
                    // Android's own names for files in the trash, unfinished files and thumbnails.
                    if (name.startsWith(".trashed-") || name.startsWith(".pending-") || name == ".thumbnails") continue
                    val full = if (path.isEmpty()) name else "$path/$name"
                    if (c.getString(2) == Entry.MIME_TYPE_DIR) {
                        open += child to full
                        continue
                    }
                    val size = c.getLong(3)
                    if (size <= 0 || c.getInt(5) and Entry.FLAG_VIRTUAL_DOCUMENT != 0) continue
                    val key = DocumentsContract.buildDocumentUri(tree.authority, child).toString()
                    visit(Document(key, DocumentsContract.buildDocumentUriUsingTree(tree, child), name, full.takeLast(4000), size, c.getLong(4)))
                }
            }
        }
        return true
    }

    fun open(item: Document): ParcelFileDescriptor = resolver.openFileDescriptor(item.uri, "r") ?: throw IOException("The file is gone")

    fun fingerprint(item: Document): String {
        store.fingerprint(item)?.let { return it }
        val fp = open(item).use { sample(it, item.size) }
        store.saveFingerprint(item, fp)
        return fp
    }

    /** SHA-256 of the whole file. Needs the fingerprint first, and is kept with it until the document changes. */
    fun contentHash(item: Document, check: () -> Unit): String =
        store.contentHash(item) ?: readAll(item, check).also { store.saveContentHash(item, it) }

    private fun readAll(item: Document, check: () -> Unit): String = open(item).use { file ->
        val input = FileInputStream(file.fileDescriptor)
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(1024 * 1024)
        var total = 0L
        while (true) {
            check()
            val n = input.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
            total += n
        }
        if (total != item.size) throw IOException("The file changed")
        hex(digest.digest())
    }

    fun count(category: Category): Count {
        var total = 0
        var fresh = 0
        var bytes = 0L
        if (category == Category.CONTACT) {
            val synced = store.syncedContacts()
            for (card in contacts()) {
                total++
                if (card.fp !in synced) {
                    fresh++
                    bytes += card.data.size
                }
            }
        } else {
            fun add(size: Long, done: Boolean) {
                total++
                if (!done) {
                    fresh++
                    bytes += size
                }
            }
            if (category == Category.DOCUMENT) eachDocument { item, done -> add(item.size, done) }
            else eachMedia(category) { item, done -> add(item.size, done) }
        }
        return Count(total, fresh, bytes)
    }

    /** Opens the untouched original, including its location, when Android allows it. */
    fun open(item: Media): ParcelFileDescriptor {
        val original = if (item.category != Category.AUDIO && granted(Manifest.permission.ACCESS_MEDIA_LOCATION)) MediaStore.setRequireOriginal(item.uri) else item.uri
        val file = try {
            resolver.openFileDescriptor(original, "r")
        } catch (_: UnsupportedOperationException) {
            resolver.openFileDescriptor(item.uri, "r")
        }
        return file ?: throw IOException("The file is gone")
    }

    fun fingerprint(item: Media): String {
        store.fingerprint(item)?.let { return it }
        val fp = open(item).use { sample(it, item.size) }
        store.saveFingerprint(item, fp)
        return fp
    }

    private fun sample(file: ParcelFileDescriptor, size: Long) = FileInputStream(file.fileDescriptor).channel.use { channel ->
        if (channel.size() != size) throw IOException("The file changed")
        fingerprint(size) { start, end, buffer -> readFully(channel, start, (end - start).toInt(), buffer) }
    }

    companion object {
        private const val SAMPLE = 64 * 1024L
        private const val STORAGE = "com.android.externalstorage.documents"

        /** Up to this size a fingerprint covers every byte. Beyond it, equal fingerprints do not prove equal files. */
        const val WHOLE = SAMPLE * 3

        fun readFully(channel: FileChannel, from: Long, length: Int, into: ByteArray) {
            val buffer = ByteBuffer.wrap(into, 0, length)
            while (buffer.hasRemaining()) {
                if (channel.read(buffer, from + buffer.position()) < 0) throw IOException("The file changed")
            }
        }

        private fun fingerprint(size: Long, read: (Long, Long, ByteArray) -> Unit): String {
            val middle = size / 2 - SAMPLE / 2
            val ranges = if (size <= SAMPLE * 3) listOf(0L to size) else listOf(0L to SAMPLE, middle to middle + SAMPLE, size - SAMPLE to size)
            val digest = MessageDigest.getInstance("SHA-256")
            digest.update("$size\n".toByteArray())
            val buffer = ByteArray(minOf(size, SAMPLE * 3).toInt())
            for ((start, end) in ranges) {
                read(start, end, buffer)
                digest.update(buffer, 0, (end - start).toInt())
            }
            return hex(digest.digest())
        }

        fun fingerprint(data: ByteArray) = fingerprint(data.size.toLong()) { start, end, buffer -> data.copyInto(buffer, 0, start.toInt(), end.toInt()) }
    }

    /** Every contact as vCard 4.0, built from a single query. */
    fun contacts(): List<Card> {
        if (!canReadContacts) return emptyList()
        val cards = HashMap<String, Card>()
        val columns = arrayOf(
            ContactsContract.Data.CONTACT_ID, ContactsContract.Data.DISPLAY_NAME_PRIMARY, ContactsContract.Data.MIMETYPE,
            "data1", "data2", "data3", "data4", "data5", "data6", "data7", "data8", "data9", "data10", "data15",
        )
        var current = -1L
        var name = ""
        val lines = sortedSetOf<String>()
        fun finish() {
            if (current < 0) return
            lines += "FN:${escape(name)}"
            val text = StringBuilder("BEGIN:VCARD\r\nVERSION:4.0\r\n")
            for (line in lines) fold(line, text)
            val data = text.append("END:VCARD\r\n").toString().toByteArray()
            val card = Card(name, data, fingerprint(data))
            cards[card.fp] = card
            lines.clear()
        }
        resolver.query(ContactsContract.Data.CONTENT_URI, columns, null, null, ContactsContract.Data.CONTACT_ID)?.use { c ->
            while (c.moveToNext()) {
                if (c.getLong(0) != current) {
                    finish()
                    current = c.getLong(0)
                    name = c.getString(1)?.trim().orEmpty().ifEmpty { "No name" }
                }
                fun data(n: Int) = c.getString(2 + n)?.trim().orEmpty()
                fun parts(vararg n: Int) = n.joinToString(";") { escape(data(it)) }
                val first = if (c.getString(2) == CommonDataKinds.Photo.CONTENT_ITEM_TYPE) "" else data(1)
                when (c.getString(2)) {
                    CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE -> lines += "N:${parts(3, 2, 5, 4, 6)}"
                    CommonDataKinds.Phone.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) lines += "TEL${type(c.getInt(4), "home", "cell", "work")}:${escape(first)}"
                    CommonDataKinds.Email.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) lines += "EMAIL${type(c.getInt(4), "home", "work")}:${escape(first)}"
                    CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) {
                        val structured = parts(5, 6, 4, 7, 8, 9, 10)
                        lines += "ADR${type(c.getInt(4), "home", "work")}:" + if (structured.all { it == ';' }) ";;${escape(first)};;;;" else structured
                    }
                    CommonDataKinds.Organization.CONTENT_ITEM_TYPE -> {
                        if (first.isNotEmpty()) lines += "ORG:${parts(1, 5)}"
                        if (data(4).isNotEmpty()) lines += "TITLE:${escape(data(4))}"
                    }
                    CommonDataKinds.Nickname.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) lines += "NICKNAME:${escape(first)}"
                    CommonDataKinds.Website.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) lines += "URL:${first.replace("\n", "")}"
                    CommonDataKinds.Note.CONTENT_ITEM_TYPE -> if (first.isNotEmpty()) lines += "NOTE:${escape(first)}"
                    CommonDataKinds.Event.CONTENT_ITEM_TYPE ->
                        if (c.getInt(4) == CommonDataKinds.Event.TYPE_BIRTHDAY && Regex("(\\d{4}|-)-\\d{2}-\\d{2}").matches(first)) {
                            lines += "BDAY:" + if (first.startsWith("--")) "--" + first.drop(2).replace("-", "") else first.replace("-", "")
                        }
                    CommonDataKinds.Photo.CONTENT_ITEM_TYPE -> c.getBlob(13)?.let { lines += "PHOTO:data:image/jpeg;base64,${base64(it)}" }
                }
            }
        }
        finish()
        return cards.values.sortedWith(compareBy({ it.name }, { it.fp }))
    }

    private fun type(value: Int, vararg names: String) = names.getOrNull(value - 1)?.let { ";TYPE=$it" }.orEmpty()

    private fun escape(text: String) =
        text.replace("\\", "\\\\").replace("\r\n", "\\n").replace("\n", "\\n").replace(",", "\\,").replace(";", "\\;")

    /** Lines hold at most 75 bytes, and a character is never split. */
    private fun fold(line: String, out: StringBuilder) {
        var width = 0
        var at = 0
        while (at < line.length) {
            val code = line.codePointAt(at)
            val size = if (code < 0x80) 1 else if (code < 0x800) 2 else if (code < 0x10000) 3 else 4
            if (width + size > 75) {
                out.append("\r\n ")
                width = 1
            }
            out.appendCodePoint(code)
            width += size
            at += Character.charCount(code)
        }
        out.append("\r\n")
    }
}
