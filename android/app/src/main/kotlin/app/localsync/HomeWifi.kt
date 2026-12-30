package app.localsync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.Build
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Knows whether this phone is on a Wi-Fi network that its owner trusts.
 * Names stay on the phone. A name that cannot be read counts as not trusted.
 */
object HomeWifi {
    /** Why the name of the network is not known, in words for the user. */
    enum class Gap(val reason: String) {
        NO_WIFI("This phone is not on Wi-Fi, so it is not on a trusted network."),
        PERMISSION("Android hides the Wi-Fi name until LocalSync may use your precise location. Until then no network is trusted."),
        BACKGROUND("Android hides the Wi-Fi name while LocalSync is closed. Allow location all the time for automatic backups."),
        LOCATION_OFF("Android hides the Wi-Fi name while location is turned off. Until then no network is trusted."),
        UNKNOWN("Android did not tell the name of this Wi-Fi network, so it is not trusted."),
    }

    /** Either the [name], in the form Android uses, or the [gap]. */
    class Reading(val name: String?, val gap: Gap?)

    private fun granted(context: Context, permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    fun allowed(context: Context) = granted(context, Manifest.permission.ACCESS_FINE_LOCATION)
    fun allowedAlways(context: Context) = allowed(context) && granted(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    fun locationOn(context: Context) = context.getSystemService(LocationManager::class.java).isLocationEnabled

    /** The Wi-Fi connection, which is another one after every reconnect. */
    fun network(context: Context): Network? {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        @Suppress("DEPRECATION")
        return manager.allNetworks.firstOrNull { manager.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true }
    }

    /** Can take a moment, so not for the main thread. */
    fun read(context: Context): Reading {
        if (network(context) == null) return Reading(null, Gap.NO_WIFI)
        if (!allowed(context)) return Reading(null, Gap.PERMISSION)
        if (!locationOn(context)) return Reading(null, Gap.LOCATION_OFF)
        val name = if (Build.VERSION.SDK_INT >= 31) askNetwork(context) else {
            @Suppress("DEPRECATION")
            context.applicationContext.getSystemService(WifiManager::class.java).connectionInfo?.ssid
        }
        @Suppress("DEPRECATION")
        if (!name.isNullOrEmpty() && name != WifiManager.UNKNOWN_SSID) return Reading(name, null)
        return Reading(null, if (SyncService.watched || allowedAlways(context)) Gap.UNKNOWN else Gap.BACKGROUND)
    }

    /** Since Android 12 the name only comes with a callback that asks for it. */
    private fun askNetwork(context: Context): String? {
        if (Build.VERSION.SDK_INT < 31) return null
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val answers = ArrayBlockingQueue<String>(1)
        val callback = object : ConnectivityManager.NetworkCallback(FLAG_INCLUDE_LOCATION_INFO) {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                answers.offer((capabilities.transportInfo as? WifiInfo)?.ssid.orEmpty())
            }
        }
        // Networks without internet count too, the PC is right here.
        val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_TRUSTED).build()
        return try {
            manager.registerNetworkCallback(request, callback)
            try {
                answers.poll(3, TimeUnit.SECONDS)
            } finally {
                manager.unregisterNetworkCallback(callback)
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            null
        } catch (_: RuntimeException) {
            null
        }
    }

    fun shown(name: String) = name.removeSurrounding("\"")

    fun reason(store: Store, reading: Reading): String? = when {
        !store.flag(Flag.TRUSTED_WIFI, false) || reading.name in store.trustedWifi -> null
        reading.name != null -> "\"${shown(reading.name)}\" is not one of your trusted Wi-Fi networks"
        else -> checkNotNull(reading.gap).reason
    }

    /** Null when a sync with the PC at [host] may use this connection, otherwise the reason why not. */
    fun problem(context: Context, host: String): String? {
        val store = Store.of(context)
        if (!store.flag(Flag.TRUSTED_WIFI, false) || Discovery.isCable(host)) return null
        return reason(store, read(context))
    }
}
