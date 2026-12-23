package app.localsync

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds
import android.provider.MediaStore
import java.io.FileInputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest

enum class Category(val key: String, val label: String, val one: String) {
    PHOTO("photo", "Photos", "photo"),
    VIDEO("video", "Videos", "video"),
    CONTACT("contact", "Contacts", "contact"),
}

class Media(val id: Long, val category: Category, val name: String, val path: String, val size: Long, val modified: Long, val capturedAt: Long) {
    val uri: Uri
        get() = ContentUris.withAppendedId(
            if (category == Category.PHOTO) MediaStore.Images.Media.EXTERNAL_CONTENT_URI else MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
            id,
        )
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

    val canReadContacts: Boolean get() = granted(Manifest.permission.READ_CONTACTS)

    /** Streams media newest first. Nothing is kept in memory and no file is opened. */
    fun eachMedia(category: Category, visit: (item: Media, synced: Boolean) -> Unit) {
        if (!canReadMedia) return
        val rule = store.folderRule(category)
        var lastFolder: String? = null
        var included = false
        val table = table(category)
        val columns = arrayOf(
            MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.DATE_TAKEN,
        )
        store.syncedMedia().use { known ->
            var more = known.moveToFirst()
            resolver.query(table, columns, "${MediaStore.MediaColumns.SIZE} > 0", null, "${MediaStore.MediaColumns._ID} DESC")?.use { c ->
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
                    val taken = if (c.isNull(5)) modified * 1000 else c.getLong(5)
                    val item = Media(id, category, name, folder + name, c.getLong(3), modified, taken)
                    visit(item, more && known.getLong(0) == id && known.getLong(1) == item.size && known.getLong(2) == modified)
                }
            }
        }
    }

    /** Unchanged files that the PC has confirmed. */
    fun backedUp(): List<Media> = ArrayList<Media>().apply {
        for (category in listOf(Category.PHOTO, Category.VIDEO)) eachMedia(category) { item, synced -> if (synced) add(item) }
    }

    private fun table(category: Category) =
        if (category == Category.PHOTO) MediaStore.Images.Media.EXTERNAL_CONTENT_URI else MediaStore.Video.Media.EXTERNAL_CONTENT_URI

    /** Every folder with files of this kind, largest first. */
    fun folders(category: Category): List<Folder> {
        if (!canReadMedia) return emptyList()
        val found = HashMap<String, Folder>()
        val columns = arrayOf(MediaStore.MediaColumns.RELATIVE_PATH, MediaStore.MediaColumns.SIZE)
        resolver.query(table(category), columns, "${MediaStore.MediaColumns.SIZE} > 0", null, null)?.use { c ->
            while (c.moveToNext()) {
                val folder = found.getOrPut(c.getString(0).orEmpty()) { Folder(c.getString(0).orEmpty()) }
                folder.files++
                folder.bytes += c.getLong(1)
            }
        }
        return found.values.sortedWith(compareByDescending<Folder> { it.files }.thenBy { it.path })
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
            eachMedia(category) { item, done ->
                total++
                if (!done) {
                    fresh++
                    bytes += item.size
                }
            }
        }
        return Count(total, fresh, bytes)
    }

    /** Opens the untouched original, including its location, when Android allows it. */
    fun open(item: Media): ParcelFileDescriptor {
        val original = if (granted(Manifest.permission.ACCESS_MEDIA_LOCATION)) MediaStore.setRequireOriginal(item.uri) else item.uri
        val file = try {
            resolver.openFileDescriptor(original, "r")
        } catch (_: UnsupportedOperationException) {
            resolver.openFileDescriptor(item.uri, "r")
        }
        return file ?: throw IOException("The file is gone")
    }

    fun fingerprint(item: Media): String {
        store.fingerprint(item)?.let { return it }
        val fp = open(item).use { file ->
            FileInputStream(file.fileDescriptor).channel.use { channel ->
                if (channel.size() != item.size) throw IOException("The file changed")
                fingerprint(item.size) { start, end, buffer -> readFully(channel, start, (end - start).toInt(), buffer) }
            }
        }
        store.saveFingerprint(item, fp)
        return fp
    }

    companion object {
        private const val SAMPLE = 64 * 1024L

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
