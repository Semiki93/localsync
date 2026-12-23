package app.localsync

import android.content.ContentProviderOperation
import android.content.Context
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.RawContacts
import android.util.Base64

class Restored(val added: Int, val present: Int, val failed: Int)

/** Adds the contacts of a vCard backup to this phone. Running it twice does not create doubles. */
class ContactRestore(private val context: Context) {
    private class Field(val name: String, val types: Set<String>, val value: String)

    private class Entry(val fields: List<Field>) {
        fun all(name: String) = fields.filter { it.name == name && it.value.isNotBlank() }
        val fullName = all("FN").firstOrNull()?.let { plain(it.value) }.orEmpty()

        /** What tells two people with the same name apart. */
        val marks: Set<String> = (all("TEL").map { f -> f.value.filter(Char::isDigit).takeLast(9).ifEmpty { f.value } } + all("EMAIL").map { plain(it.value).lowercase() })
            .ifEmpty { fields.filter { it.name !in NAMING }.map { it.name + it.value } }
            .toSet()
    }

    fun run(vcf: String, stopped: () -> Boolean, step: (done: Int, total: Int) -> Unit): Restored {
        val known = HashMap<String, ArrayList<Set<String>>>()
        for (card in Library(context).contacts()) {
            for (entry in parse(card.data.decodeToString())) known.getOrPut(entry.fullName.lowercase()) { ArrayList() } += entry.marks
        }
        val entries = parse(vcf)
        val missing = entries.filter { e -> known[e.fullName.lowercase()]?.any { it.containsAll(e.marks) } != true }
        var added = 0
        var failed = 0
        val batch = ArrayList<Entry>()
        val operations = ArrayList<ContentProviderOperation>()
        var photos = 0

        fun flush() {
            if (batch.isEmpty()) return
            try {
                context.contentResolver.applyBatch(ContactsContract.AUTHORITY, operations)
                added += batch.size
            } catch (_: Exception) {
                // A batch is saved whole or not at all, so one bad contact is found by trying each alone.
                for (entry in batch) {
                    try {
                        context.contentResolver.applyBatch(ContactsContract.AUTHORITY, build(entry, 0))
                        added++
                    } catch (_: Exception) {
                        failed++
                    }
                }
            }
            batch.clear()
            operations.clear()
            photos = 0
            step(added + failed, missing.size)
        }

        step(0, missing.size)
        for (entry in missing) {
            if (stopped()) break
            val size = entry.all("PHOTO").sumOf { it.value.length }
            // Android refuses batches with too many steps or more than about 1 MB.
            if (operations.size + entry.fields.size + 2 > 400 || photos + size > 400_000) flush()
            operations += build(entry, operations.size)
            batch += entry
            photos += size
        }
        flush()
        return Restored(added, entries.size - missing.size, failed)
    }

    private fun build(entry: Entry, base: Int): ArrayList<ContentProviderOperation> {
        val list = ArrayList<ContentProviderOperation>()
        // Without an account, Android saves to the place the user chose for new contacts.
        list += ContentProviderOperation.newInsert(RawContacts.CONTENT_URI)
            .withValue(RawContacts.AGGREGATION_MODE, RawContacts.AGGREGATION_MODE_DEFAULT).build()

        fun row(type: String, vararg values: Pair<String, Any?>) {
            val insert = ContentProviderOperation.newInsert(Data.CONTENT_URI)
                .withValueBackReference(Data.RAW_CONTACT_ID, base).withValue(Data.MIMETYPE, type)
            for ((column, value) in values) if (value != null && value != "") insert.withValue(column, value)
            list += insert.build()
        }

        fun kind(field: Field, other: Int, vararg names: String) = names.indexOfFirst { it in field.types }.let { if (it < 0) other else it + 1 }

        val parts = entry.all("N").map { split(it.value) }.firstOrNull { p -> p.any(String::isNotBlank) }
        val phones = entry.all("TEL")
        val emails = entry.all("EMAIL")
        val organization = entry.all("ORG").firstOrNull()?.let { split(it.value) }
        // Android shows a number, address or company as the name when there is none.
        val borrowed = entry.fullName == "No name" || (phones + emails).any { plain(it.value) == entry.fullName } || organization?.first() == entry.fullName
        if (parts != null || (!borrowed && entry.fullName.isNotEmpty())) {
            row(
                CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE,
                "data1" to entry.fullName, "data3" to parts?.getOrNull(0), "data2" to parts?.getOrNull(1),
                "data5" to parts?.getOrNull(2), "data4" to parts?.getOrNull(3), "data6" to parts?.getOrNull(4),
            )
        }
        for (f in phones) row(CommonDataKinds.Phone.CONTENT_ITEM_TYPE, "data1" to plain(f.value), "data2" to kind(f, 7, "home", "cell", "work"))
        for (f in emails) row(CommonDataKinds.Email.CONTENT_ITEM_TYPE, "data1" to plain(f.value), "data2" to kind(f, 3, "home", "work"))
        for (f in entry.all("ADR")) {
            val a = split(f.value)
            if (a.all(String::isBlank)) continue
            row(
                CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE, "data2" to kind(f, 3, "home", "work"),
                "data5" to a.getOrNull(0), "data6" to a.getOrNull(1), "data4" to a.getOrNull(2), "data7" to a.getOrNull(3),
                "data8" to a.getOrNull(4), "data9" to a.getOrNull(5), "data10" to a.getOrNull(6),
            )
        }
        val title = entry.all("TITLE").firstOrNull()?.let { plain(it.value) }
        if (organization != null || title != null) {
            row(
                CommonDataKinds.Organization.CONTENT_ITEM_TYPE, "data2" to CommonDataKinds.Organization.TYPE_WORK,
                "data1" to organization?.getOrNull(0), "data5" to organization?.getOrNull(1), "data4" to title,
            )
        }
        for (f in entry.all("NICKNAME")) row(CommonDataKinds.Nickname.CONTENT_ITEM_TYPE, "data1" to plain(f.value))
        for (f in entry.all("URL")) row(CommonDataKinds.Website.CONTENT_ITEM_TYPE, "data1" to plain(f.value), "data2" to CommonDataKinds.Website.TYPE_OTHER)
        for (f in entry.all("NOTE")) row(CommonDataKinds.Note.CONTENT_ITEM_TYPE, "data1" to plain(f.value))
        entry.all("BDAY").firstNotNullOfOrNull { birthday(it.value) }?.let {
            row(CommonDataKinds.Event.CONTENT_ITEM_TYPE, "data1" to it, "data2" to CommonDataKinds.Event.TYPE_BIRTHDAY)
        }
        entry.all("PHOTO").firstOrNull { it.value.length < 600_000 }?.let { photo(it.value) }?.let {
            row(CommonDataKinds.Photo.CONTENT_ITEM_TYPE, "data15" to it)
        }
        return list
    }

    private fun photo(value: String): ByteArray? = try {
        if (value.startsWith("data:")) Base64.decode(value.substringAfter("base64,", ""), Base64.DEFAULT).takeIf { it.isNotEmpty() } else null
    } catch (_: IllegalArgumentException) {
        null
    }

    private fun birthday(value: String): String? {
        val digits = value.substringBefore('T').filter(Char::isDigit)
        return when {
            value.startsWith("--") && digits.length == 4 -> "--${digits.take(2)}-${digits.drop(2)}"
            digits.length == 8 -> "${digits.take(4)}-${digits.substring(4, 6)}-${digits.drop(6)}"
            else -> null
        }
    }

    private companion object {
        val NAMING = setOf("FN", "N", "PHOTO", "VERSION")

        fun parse(text: String): List<Entry> {
            val entries = ArrayList<Entry>()
            var fields: ArrayList<Field>? = null
            for (line in text.replace("\r\n", "\n").replace("\n ", "").replace("\n\t", "").lineSequence()) {
                when {
                    line.equals("BEGIN:VCARD", true) -> fields = ArrayList()
                    line.equals("END:VCARD", true) -> {
                        fields?.let { entries += Entry(it) }
                        fields = null
                    }
                    else -> field(line)?.let { fields?.add(it) }
                }
            }
            return entries
        }

        fun field(line: String): Field? {
            var quoted = false
            val colon = line.indexOfFirst {
                if (it == '"') quoted = !quoted
                it == ':' && !quoted
            }
            if (colon < 1) return null
            val head = line.substring(0, colon).split(';')
            val types = head.drop(1).filter { it.startsWith("TYPE=", true) }
                .flatMap { it.drop(5).replace("\"", "").lowercase().split(',') }
            return Field(head[0].substringAfterLast('.').uppercase(), types.toSet(), line.substring(colon + 1))
        }

        /** Splits at semicolons that are not escaped, and removes the escaping. */
        fun split(value: String): List<String> {
            val parts = arrayListOf(StringBuilder())
            var i = 0
            while (i < value.length) {
                val c = value[i++]
                when {
                    c == '\\' && i < value.length -> value[i++].let { parts.last().append(if (it == 'n' || it == 'N') '\n' else it) }
                    c == ';' -> parts += StringBuilder()
                    else -> parts.last().append(c)
                }
            }
            return parts.map { it.toString().trim() }
        }

        fun plain(value: String) = split(value).joinToString(";")
    }
}
