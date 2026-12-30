package app.localsync

import android.content.Context
import android.net.ConnectivityManager
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.nio.channels.SelectionKey
import java.nio.channels.Selector
import java.nio.channels.SocketChannel

/**
 * Finds receivers by trying the LocalSync port on every address of the local /24 network.
 * One thread and one selector, and unlike mDNS it also works on routers that filter multicast.
 */
object Discovery {
    private const val WAIT_MS = 1500L
    private val USB = Regex("(rndis|usb|ncm)\\d*")

    /** Addresses of USB tethering. Android does not list it with the networks it is connected to. */
    private fun cableAddresses(): List<Inet4Address> = try {
        NetworkInterface.getNetworkInterfaces().asSequence()
            .filter { USB.matches(it.name) && it.isUp }
            .flatMap { it.inetAddresses.asSequence() }
            .filterIsInstance<Inet4Address>()
            .filter { it.isSiteLocalAddress }
            .toList()
    } catch (_: Exception) {
        emptyList()
    }

    /** True when the PC at this address is reached through the USB cable. */
    fun isCable(host: String) = cableAddresses().any { host.startsWith(it.hostAddress!!.substringBeforeLast('.') + ".") }

    fun cableHosts() = openHosts(cableAddresses())

    private fun ownAddresses(context: Context): List<Inet4Address> {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        @Suppress("DEPRECATION")
        val networks = manager.allNetworks
            .flatMap { manager.getLinkProperties(it)?.linkAddresses.orEmpty() }
            .mapNotNull { it.address as? Inet4Address }
            .filter { it.isSiteLocalAddress }
        return (cableAddresses() + networks)
            // Wi-Fi and Ethernet can share one network.
            .distinctBy { it.address.take(3) }
    }

    fun openHosts(context: Context) = openHosts(ownAddresses(context))

    private fun openHosts(from: List<Inet4Address>): List<String> {
        val found = ArrayList<String>()
        for (own in from) {
            val base = own.address
            Selector.open().use { selector ->
                for (last in 1..254) {
                    if (last == (base[3].toInt() and 0xff)) continue
                    val address = Inet4Address.getByAddress(byteArrayOf(base[0], base[1], base[2], last.toByte()))
                    val channel = SocketChannel.open()
                    try {
                        channel.configureBlocking(false)
                        channel.connect(InetSocketAddress(address, PORT))
                        channel.register(selector, SelectionKey.OP_CONNECT, address.hostAddress)
                    } catch (_: Exception) {
                        channel.close()
                    }
                }
                val end = System.nanoTime() + WAIT_MS * 1_000_000
                while (selector.keys().isNotEmpty()) {
                    val left = (end - System.nanoTime()) / 1_000_000
                    if (left <= 0) break
                    selector.select(left)
                    for (key in selector.selectedKeys()) {
                        val channel = key.channel() as SocketChannel
                        try {
                            if (channel.finishConnect()) found += key.attachment() as String
                        } catch (_: Exception) {
                            // Nothing listens here.
                        }
                        key.cancel()
                        channel.close()
                    }
                    selector.selectedKeys().clear()
                    selector.selectNow()
                }
                for (key in selector.keys()) key.channel().close()
            }
        }
        return found
    }

    private fun reachAt(hosts: List<String>, trust: Trust, store: Store): Pair<Api, Pc>? {
        for (host in hosts) {
            if (host == trust.host) continue
            try {
                val api = Api(host, trust, 1500)
                val status = api.status()
                store.trust = trust.copy(host = host)
                return api to status
            } catch (_: Exception) {
                // Another PC.
            }
        }
        return null
    }

    /**
     * Prefers a USB cable, then the last address. If the PC moved, its pinned key identifies it anywhere on the network.
     */
    fun reach(context: Context, trust: Trust): Pair<Api, Pc> {
        val store = Store.of(context)
        if (!isCable(trust.host)) reachAt(cableHosts(), trust, store)?.let { return it }
        try {
            val api = Api(trust.host, trust)
            return api to api.status()
        } catch (e: ApiError) {
            throw e
        } catch (e: Exception) {
            return reachAt(openHosts(context), trust, store) ?: throw e
        }
    }

    /** Address and name of every receiver that answers. */
    fun find(context: Context): List<Pair<String, String>> = openHosts(context).mapNotNull { host ->
        try {
            host to Api(host, connectTimeout = 1500).hello()
        } catch (_: Exception) {
            null
        }
    }
}
