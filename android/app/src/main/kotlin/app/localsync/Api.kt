package app.localsync

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.OutputStream
import java.math.BigInteger
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

const val PORT = 48200

/** The PC answered, but with a refusal. Network failures stay IOExceptions. */
class ApiError(val status: Int, val body: JSONObject) : Exception(body.optString("message", "The PC did not answer as expected.")) {
    val code: String = body.optString("code")
}

fun hex(data: ByteArray): String {
    val digits = "0123456789abcdef"
    val out = CharArray(data.size * 2)
    for (i in data.indices) {
        val b = data[i].toInt() and 0xff
        out[i * 2] = digits[b shr 4]
        out[i * 2 + 1] = digits[b and 15]
    }
    return String(out)
}

fun sha256(data: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(data))
fun base64(data: ByteArray): String = Base64.encodeToString(data, Base64.NO_WRAP)
fun randomHex() = hex(ByteArray(16).also { SecureRandom().nextBytes(it) })

/** This phone's signing key. The private half never leaves the Android Keystore. */
object DeviceKey {
    private const val ALIAS = "device"
    private val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    val publicKey: String by lazy {
        if (!store.containsAlias(ALIAS)) {
            KeyPairGenerator.getInstance("EC", "AndroidKeyStore").run {
                initialize(
                    KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                        .setDigests(KeyProperties.DIGEST_SHA256)
                        .build(),
                )
                generateKeyPair()
            }
        }
        base64(store.getCertificate(ALIAS).publicKey.encoded)
    }

    val deviceId: String by lazy { sha256(publicKey.toByteArray()).take(32) }

    fun sign(text: String): String {
        publicKey
        val der = Signature.getInstance("SHA256withECDSA").run {
            initSign(store.getKey(ALIAS, null) as PrivateKey)
            update(text.toByteArray())
            sign()
        }
        return base64(rawFromDer(der))
    }

    // The protocol uses the fixed 64-byte form (r, s). Android signs and verifies DER.
    private fun rawFromDer(der: ByteArray): ByteArray {
        val raw = ByteArray(64)
        var at = 2
        for (part in 0..1) {
            val length = der[at + 1].toInt()
            val number = BigInteger(der.copyOfRange(at + 2, at + 2 + length)).toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
            number.copyInto(raw, part * 32 + 32 - number.size)
            at += 2 + length
        }
        return raw
    }

    fun verify(publicKey: String, text: String, signature: String): Boolean = try {
        val raw = Base64.decode(signature, Base64.DEFAULT)
        require(raw.size == 64)
        val r = BigInteger(1, raw.copyOfRange(0, 32)).toByteArray()
        val s = BigInteger(1, raw.copyOfRange(32, 64)).toByteArray()
        val der = byteArrayOf(0x30, (r.size + s.size + 4).toByte(), 2, r.size.toByte()) + r + byteArrayOf(2, s.size.toByte()) + s
        val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.decode(publicKey, Base64.DEFAULT)))
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(key)
            update(text.toByteArray())
            verify(der)
        }
    } catch (_: Exception) {
        false
    }
}

data class Trust(val host: String, val pcName: String, val serverKey: String, val ca: String)

class Pc(
    val name: String,
    val platform: String,
    val freeBytes: Long,
    val latency: Long,
    /** Syncs from this phone start without asking on the PC. */
    val autoAccept: Boolean = false,
    /** False when the backup folder is on a drive that is not connected. */
    val driveReady: Boolean = true,
    /** What this PC can do beyond the first version, see [Feature]. */
    val features: Set<String> = emptySet(),
)

/** Names in the `features` list of a PC. */
object Feature {
    const val DEEP_VERIFY = "deep-verify"
    const val MEDIA_RESTORE = "media-restore"
}

/** The PC has [verified]. It cannot tell for [unavailable], because the drive with those copies is not connected. */
class LedgerCheck(val verified: Set<String>, val unavailable: Set<String>)

private fun JSONObject.strings(name: String): Set<String> {
    val list = optJSONArray(name) ?: return emptySet()
    return HashSet<String>(list.length()).apply { for (i in 0 until list.length()) add(list.getString(i)) }
}

/**
 * One PC. With [trust] only certificates issued by the pinned PC are accepted.
 * Without it, the first certificate seen is held until the pairing code confirms it.
 */
class Api(val host: String, private val trust: Trust? = null, private val connectTimeout: Int = 4000) {
    private var ca: X509Certificate? = trust?.let {
        CertificateFactory.getInstance("X.509").generateCertificate(Base64.decode(it.ca, Base64.DEFAULT).inputStream()) as X509Certificate
    }
    @Volatile
    private var token = ""
    private val signingIn = Any()
    private val open: MutableSet<HttpURLConnection> = ConcurrentHashMap.newKeySet()

    private val sockets = SSLContext.getInstance("TLS").apply {
        init(null, arrayOf(object : X509TrustManager {
            override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
            override fun checkClientTrusted(chain: Array<X509Certificate>, type: String) = throw CertificateException()
            override fun checkServerTrusted(chain: Array<X509Certificate>, type: String) {
                val issuer = ca ?: chain.last()
                try {
                    chain[0].checkValidity()
                    chain[0].verify(issuer.publicKey)
                } catch (e: Exception) {
                    throw CertificateException("Not the paired PC", e)
                }
                ca = issuer
            }
        }), null)
    }.socketFactory

    /** Ends all running calls from another thread. */
    fun abort() {
        for (connection in open) connection.disconnect()
    }

    private fun connect(method: String, path: String, headers: Map<String, String>): HttpsURLConnection {
        val address = if (host.contains(':')) host else "$host:$PORT"
        val connection = URL("https://$address/v1$path").openConnection() as HttpsURLConnection
        connection.sslSocketFactory = sockets
        // The PC is identified by its pinned key, so its address may change.
        connection.setHostnameVerifier { _, _ -> true }
        connection.connectTimeout = connectTimeout
        connection.readTimeout = 60_000
        connection.requestMethod = method
        connection.useCaches = false
        for ((key, value) in headers) connection.setRequestProperty(key, value)
        return connection
    }

    /** For answers that are too large to keep in memory. [read] gets the open connection. */
    fun <T> download(path: String, headers: Map<String, String> = emptyMap(), read: (HttpsURLConnection) -> T): T = authed { auth ->
        // Without this, Android asks for a compressed answer and hides its length.
        val connection = connect("GET", path, auth + headers + ("Accept-Encoding" to "identity"))
        connection.readTimeout = 30_000
        open += connection
        try {
            val status = connection.responseCode
            if (status >= 400) {
                val text = connection.errorStream?.use { it.readBytes().decodeToString() } ?: "{}"
                throw ApiError(status, runCatching { JSONObject(text) }.getOrDefault(JSONObject()))
            }
            // Closing a stream that was read to the end lets the next call reuse the connection.
            connection.inputStream.use { read(connection) }
        } catch (e: RuntimeException) {
            throw IOException(e)
        } finally {
            open -= connection
        }
    }

    fun call(
        method: String,
        path: String,
        length: Long = 0,
        headers: Map<String, String> = emptyMap(),
        type: String? = null,
        write: ((OutputStream) -> Unit)? = null,
    ): JSONObject {
        val connection = connect(method, path, headers)
        open += connection
        try {
            if (write != null) {
                connection.doOutput = true
                if (type != null) connection.setRequestProperty("Content-Type", type)
                connection.setFixedLengthStreamingMode(length)
                connection.outputStream.use(write)
            }
            val status = connection.responseCode
            val stream = if (status < 400) connection.inputStream else connection.errorStream
            // Reading to the end lets the next call reuse the connection.
            val text = stream?.use { it.readBytes().decodeToString() } ?: "{}"
            val body = try {
                JSONObject(text)
            } catch (_: Exception) {
                JSONObject()
            }
            if (status >= 400) throw ApiError(status, body)
            return body
        } catch (e: RuntimeException) {
            // Platform code can throw these when a connection is cut from another thread.
            throw IOException(e)
        } finally {
            open -= connection
        }
    }

    private fun post(path: String, body: JSONObject, headers: Map<String, String> = emptyMap()): JSONObject {
        val bytes = body.toString().toByteArray()
        return call("POST", path, bytes.size.toLong(), headers, "application/json") { it.write(bytes) }
    }

    fun hello() = call("GET", "/hello").getString("pcName")

    private fun signIn() {
        val trust = checkNotNull(trust)
        val clientNonce = randomHex()
        val challenge = post("/auth/challenge", JSONObject().put("deviceId", DeviceKey.deviceId).put("clientNonce", clientNonce))
        val nonce = challenge.getString("nonce")
        if (!DeviceKey.verify(trust.serverKey, "localsync-server|$clientNonce|$nonce", challenge.getString("signature"))) {
            throw IOException("This is not the paired PC")
        }
        token = post(
            "/auth/verify",
            JSONObject().put("deviceId", DeviceKey.deviceId).put("nonce", nonce).put("signature", DeviceKey.sign("localsync-device|$nonce")),
        ).getString("token")
    }

    fun <T> authed(work: (Map<String, String>) -> T): T {
        if (token.isEmpty()) synchronized(signingIn) { if (token.isEmpty()) signIn() }
        val used = token
        return try {
            work(mapOf("Authorization" to "Bearer $used"))
        } catch (e: ApiError) {
            if (e.status != 401) throw e
            synchronized(signingIn) { if (token == used) signIn() }
            work(mapOf("Authorization" to "Bearer $token"))
        }
    }

    fun get(path: String, headers: Map<String, String> = emptyMap()) = authed { call("GET", path, headers = it + headers) }
    fun send(path: String, body: JSONObject) = authed { post(path, body, it) }

    fun status(): Pc {
        get("/status")
        val started = System.nanoTime()
        val body = get("/status")
        return Pc(
            body.getString("pcName"), body.getString("platform"), body.getLong("freeBytes"), maxOf(1, (System.nanoTime() - started) / 1_000_000),
            body.optBoolean("autoAccept", false), body.optBoolean("driveReady", true), body.strings("features"),
        )
    }

    /** Asks which copies the PC still has, without reading them again. */
    fun check(ids: List<String>): LedgerCheck {
        val reply = send("/ledger/check", JSONObject().put("ids", JSONArray(ids)).put("partial", true))
        // Without this list the answer means nothing, and must not pass as "the PC has none of them".
        reply.getJSONArray("verified")
        return LedgerCheck(reply.strings("verified"), reply.strings("unavailable"))
    }

    /**
     * The PC reads every copy again and compares its checksum. Returns the ones that are fine, or null when [stopped].
     * Anything unclear is an error, because originals are deleted based on this answer.
     */
    fun verify(ids: List<String>, stopped: () -> Boolean, progress: (done: Int, total: Int) -> Unit): Set<String>? {
        val job = send("/ledger/verify", JSONObject().put("ids", JSONArray(ids))).getString("jobId")
        var misses = 0
        while (!stopped()) {
            Thread.sleep(500)
            val poll = try {
                get("/ledger/verify/$job").also { misses = 0 }
            } catch (e: IOException) {
                if (++misses > 5) throw e
                continue
            }
            progress(poll.getInt("done"), poll.getInt("total"))
            if (!poll.getBoolean("finished")) continue
            poll.getJSONArray("verified")
            return poll.strings("verified")
        }
        return null
    }

    fun receiptIsValid(r: JSONObject, id: String, sha: String?): Boolean {
        val hash = r.getString("sha256")
        if (r.getString("id") != id || (sha != null && sha != hash)) return false
        val text = "localsync-receipt|${DeviceKey.deviceId}|$id|$hash|${r.getLong("size")}|${r.getLong("syncedAt")}"
        return DeviceKey.verify(checkNotNull(trust).serverKey, text, r.getString("signature"))
    }

    inner class Pairing(val code: String, private val id: String, private val result: Trust) {
        /** Null while the PC has not answered yet. */
        fun poll(): Trust? = when (call("GET", "/pair/$id").getString("status")) {
            "approved" -> result
            "rejected" -> throw IOException("The PC rejected this phone.")
            else -> null
        }
    }

    fun pair(deviceName: String): Pairing {
        val pcName = hello()
        val start = post("/pair/start", JSONObject().put("name", deviceName).put("publicKey", DeviceKey.publicKey))
        val serverKey = start.getString("serverKey")
        val nonce = randomHex()
        val serverNonce = post("/pair/reveal", JSONObject().put("pairId", start.getString("pairId")).put("nonce", nonce)).getString("nonce")
        val ca = checkNotNull(ca).encoded
        // The code confirms the PC's signing key, and that key vouches for the certificate of this connection.
        val honest = sha256(serverNonce.toByteArray()) == start.getString("commitment") &&
            DeviceKey.verify(serverKey, "localsync-ca|${sha256(ca)}", start.getString("caProof"))
        if (!honest) throw IOException("The PC could not be confirmed. Do not continue on this network.")
        val digest = sha256("localsync-pair|${DeviceKey.publicKey}|$serverKey|$nonce|$serverNonce".toByteArray())
        val code = (digest.take(8).toLong(16) % 1_000_000).toString().padStart(6, '0')
        return Pairing(code, start.getString("pairId"), Trust(host, pcName, serverKey, base64(ca)))
    }
}
