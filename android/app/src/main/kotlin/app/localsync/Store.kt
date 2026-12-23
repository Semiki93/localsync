package app.localsync

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

class PastSync(val at: Long, val status: String, val files: Int, val bytes: Long, val failed: Int, val pc: String)

/** Remembers fingerprints and what the PC has confirmed, so unchanged files are never read twice. */
class Store private constructor(context: Context) : SQLiteOpenHelper(context, "localsync.db", null, 1) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    companion object {
        @Volatile
        private var instance: Store? = null
        fun of(context: Context) = instance ?: synchronized(this) { instance ?: Store(context.applicationContext).also { instance = it } }
    }

    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE media (id INTEGER PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL, fp TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0)")
        db.execSQL("CREATE INDEX media_fp ON media(fp)")
        db.execSQL("CREATE TABLE contacts (fp TEXT PRIMARY KEY) WITHOUT ROWID")
        db.execSQL("CREATE TABLE history (at INTEGER PRIMARY KEY, status TEXT NOT NULL, files INTEGER NOT NULL, bytes INTEGER NOT NULL, failed INTEGER NOT NULL, pc TEXT NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) = Unit

    /** Newest first, in the same order as the media scan, so both can be walked side by side. */
    fun syncedMedia(): Cursor = readableDatabase.rawQuery("SELECT id, size, modified FROM media WHERE synced = 1 ORDER BY id DESC", null)

    fun fingerprint(item: Media): String? =
        readableDatabase.rawQuery(
            "SELECT fp FROM media WHERE id = ? AND size = ? AND modified = ?",
            arrayOf(item.id.toString(), item.size.toString(), item.modified.toString()),
        ).use { if (it.moveToFirst()) it.getString(0) else null }

    fun saveFingerprint(item: Media, fp: String) {
        writableDatabase.execSQL("INSERT OR REPLACE INTO media (id, size, modified, fp) VALUES (?, ?, ?, ?)", arrayOf<Any>(item.id, item.size, item.modified, fp))
    }

    fun markSynced(fp: String, contact: Boolean) {
        if (contact) writableDatabase.execSQL("INSERT OR IGNORE INTO contacts VALUES (?)", arrayOf(fp))
        else writableDatabase.execSQL("UPDATE media SET synced = 1 WHERE fp = ?", arrayOf(fp))
    }

    private fun strings(sql: String) = readableDatabase.rawQuery(sql, null).use { c ->
        ArrayList<String>(c.count).apply { while (c.moveToNext()) add(c.getString(0)) }
    }

    fun syncedContacts(): Set<String> = strings("SELECT fp FROM contacts").toHashSet()
    fun syncedFingerprints(): List<String> = strings("SELECT DISTINCT fp FROM media WHERE synced = 1 UNION SELECT fp FROM contacts")

    /** Offers files again when their copy is gone from the PC. */
    fun forget(missing: List<String>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (fp in missing) {
                db.execSQL("UPDATE media SET synced = 0 WHERE fp = ?", arrayOf(fp))
                db.execSQL("DELETE FROM contacts WHERE fp = ?", arrayOf(fp))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun addHistory(h: PastSync) {
        writableDatabase.insertWithOnConflict(
            "history", null,
            ContentValues().apply {
                put("at", h.at)
                put("status", h.status)
                put("files", h.files)
                put("bytes", h.bytes)
                put("failed", h.failed)
                put("pc", h.pc)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
        writableDatabase.execSQL("DELETE FROM history WHERE at NOT IN (SELECT at FROM history ORDER BY at DESC LIMIT 100)")
    }

    fun history(): List<PastSync> = readableDatabase.rawQuery("SELECT at, status, files, bytes, failed, pc FROM history ORDER BY at DESC", null).use { c ->
        ArrayList<PastSync>(c.count).apply {
            while (c.moveToNext()) add(PastSync(c.getLong(0), c.getString(1), c.getInt(2), c.getLong(3), c.getInt(4), c.getString(5)))
        }
    }

    var trust: Trust?
        get() = prefs.getString("serverKey", null)?.let {
            Trust(prefs.getString("host", "")!!, prefs.getString("pcName", "")!!, it, prefs.getString("ca", "")!!)
        }
        set(value) {
            val changed = value?.serverKey != prefs.getString("serverKey", null)
            prefs.edit().apply {
                putString("host", value?.host)
                putString("pcName", value?.pcName)
                putString("serverKey", value?.serverKey)
                putString("ca", value?.ca)
            }.apply()
            if (changed) {
                writableDatabase.execSQL("UPDATE media SET synced = 0")
                writableDatabase.execSQL("DELETE FROM contacts")
            }
        }

    fun folderRule(category: Category) = FolderRule(
        prefs.getStringSet("foldersOn_${category.key}", null).orEmpty(),
        prefs.getStringSet("foldersOff_${category.key}", null).orEmpty(),
        flag("foldersNew_${category.key}", true),
        flag(Flag.EXTRAS, false),
    )

    fun setFolders(category: Category, on: Set<String>, off: Set<String>, includeNew: Boolean) = prefs.edit()
        .putStringSet("foldersOn_${category.key}", on)
        .putStringSet("foldersOff_${category.key}", off)
        .putBoolean("foldersNew_${category.key}", includeNew)
        .apply()

    var look: Look
        get() = Look.entries.find { it.name == prefs.getString("look", null) } ?: Look.EVERGREEN
        set(value) = prefs.edit().putString("look", value.name).apply()
    var mode: Mode
        get() = Mode.entries.find { it.name == prefs.getString("mode", null) } ?: Mode.SYSTEM
        set(value) = prefs.edit().putString("mode", value.name).apply()

    fun flag(name: String, default: Boolean) = prefs.getBoolean(name, default)
    fun setFlag(name: String, value: Boolean) = prefs.edit().putBoolean(name, value).apply()
    fun time(name: String) = prefs.getLong(name, 0)
    fun setTime(name: String, value: Long) = prefs.edit().putLong(name, value).apply()
}

/** Which folders are backed up. Folders without a choice follow [includeNew]. */
class FolderRule(val on: Set<String>, val off: Set<String>, val includeNew: Boolean, private val extras: Boolean) {
    fun includes(folder: String) = when (folder) {
        in on -> true
        in off -> false
        else -> includeNew && (extras || !(folder.contains("screenshot", true) || folder.contains("whatsapp", true)))
    }
}

/** Setting names. */
object Flag {
    /** Set by version 1.0, before folders could be chosen one by one. */
    const val EXTRAS = "extras"
    const val REMINDER = "reminder"
    const val CHARGING = "charging"
    const val OFFER_DELETE = "offerDelete"
}
