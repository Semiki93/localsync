package app.localsync

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.text.InputType
import android.text.TextUtils
import android.text.format.DateUtils
import android.text.format.Formatter
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Space
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

private const val DELETE_BATCH = 1000

class MainActivity : Activity() {
    private enum class Tab(val label: String, val icon: Int) {
        BACKUP("Backup", R.drawable.ic_upload),
        HISTORY("History", R.drawable.ic_history),
        SETTINGS("Settings", R.drawable.ic_settings),
    }

    private enum class Link { CONNECTING, ONLINE, OFFLINE, UNPAIRED }

    /** Screens that cover the tabs until they are closed. */
    private enum class Page { FOLDERS, RESTORE }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var store: Store
    private lateinit var library: Library
    private lateinit var root: FrameLayout

    private var tab = Tab.BACKUP
    private var link = Link.CONNECTING
    private var pc: Pc? = null
    private var counts: Map<Category, Count> = emptyMap()
    private var countingDocuments = false
    private var countAgain = false
    private var checkedLedger = false
    private var visible = false

    // Pairing screen
    private var found: List<Pair<String, String>>? = null
    private var code = ""
    private var pairError = ""
    private var pairAttempt = 0

    private var page: Page? = null
    private var folders: Map<Category, List<Folder>>? = null
    private var picked: List<DocumentFolder>? = null
    /** The folder screen shows just this category, or all of them. */
    private var onlyFolders: Category? = null
    private var foldersAttempt = 0

    // Checking copies on the PC before originals are deleted
    private var checkAttempt = 0
    private var checking: AlertDialog? = null

    // Restore screen
    private var restoreAttempt = 0
    private var restoreShape = JointView.Shape.ASKING
    private var restoreTitle = ""
    private var restoreText = ""
    private var updateRestore: (() -> Unit)? = null
    private var updateFiles: ((RestoreProgress) -> Unit)? = null

    /** The Wi-Fi network, only read while "Only on trusted Wi-Fi" is on. */
    private var wifi: HomeWifi.Reading? = null
    private var wifiAttempt = 0

    override fun attachBaseContext(base: Context) {
        super.attachBaseContext(base)
        // From Android 12 on, the system keeps the choice and applies it itself.
        val mode = Store.of(base).mode
        if (Build.VERSION.SDK_INT < 31 && mode != Mode.SYSTEM) {
            applyOverrideConfiguration(Configuration().apply {
                fontScale = 0f
                uiMode = mode.night
            })
        }
    }

    override fun onSaveInstanceState(state: Bundle) {
        super.onSaveInstanceState(state)
        state.putString("tab", tab.name)
    }

    override fun onCreate(state: Bundle?) {
        store = Store.of(this)
        setTheme(store.look.style)
        super.onCreate(state)
        state?.getString("tab")?.let { tab = Tab.valueOf(it) }
        library = Library(this)
        root = FrameLayout(this)
        root.setBackgroundColor(getColor(R.color.ground))
        root.setOnApplyWindowInsetsListener { view, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                WindowInsets.CONSUMED
            } else {
                @Suppress("DEPRECATION")
                view.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
                @Suppress("DEPRECATION")
                insets.consumeSystemWindowInsets()
            }
        }
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        setContentView(root)
        if (store.trust == null) link = Link.UNPAIRED
        AutoBackup.ensure(this)
        val app = applicationContext
        Thread { runCatching { Shelf.tidy(app) } }.start()
        render()
        openLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    /** The setup page on the PC links here with its own address. */
    private fun openLink(intent: Intent?) {
        val host = intent?.data?.takeIf { it.scheme == "localsync" }?.getQueryParameter("host") ?: return
        intent.data = null
        if (store.trust == null && validHost(host)) pair(host)
    }

    private fun validHost(host: String) = Regex("[A-Za-z0-9.-]{1,100}(:\\d{1,5})?").matches(host)

    override fun onConfigurationChanged(config: Configuration) {
        super.onConfigurationChanged(config)
        render()
    }

    override fun onStart() {
        super.onStart()
        visible = true
        SyncService.watched = true
        if (SyncService.progress != null || RestoreService.progress != null) render()
        if (link == Link.UNPAIRED) search() else refresh()
        tick()
    }

    override fun onStop() {
        visible = false
        SyncService.watched = false
        main.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onDestroy() {
        pairAttempt++
        restoreAttempt++
        checkAttempt++
        checking?.dismiss()
        io.shutdownNow()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val p = SyncService.progress
        val files = RestoreService.progress
        when {
            p != null && !p.phase.running -> closeSync()
            p == null && files != null && !files.step.running -> closeFiles()
            p == null && files != null -> @Suppress("DEPRECATION") super.onBackPressed()
            code.isNotEmpty() -> stopPairing()
            p == null && page != null -> closePage()
            p == null && tab != Tab.BACKUP -> select(Tab.BACKUP)
            else -> @Suppress("DEPRECATION") super.onBackPressed()
        }
    }

    private fun <T> background(work: () -> T, done: (Result<T>) -> Unit) {
        if (io.isShutdown) return
        io.execute {
            val result = runCatching(work)
            runOnUiThread { if (!isDestroyed) done(result) }
        }
    }

    // Data

    private fun refresh() {
        readWifi()
        recount()
        connect()
    }

    private fun recount() {
        background({ (Category.entries - Category.DOCUMENT).associateWith { library.count(it) } }) {
            it.onSuccess { result ->
                counts = counts + result
                if (tab == Tab.BACKUP) render()
            }
        }
        countDocuments()
    }

    /** Large folders take a while to list, so this does not hold up the connection to the PC. */
    private fun countDocuments() {
        if (countingDocuments) {
            countAgain = true
            return
        }
        if (!library.canRead(Category.DOCUMENT)) {
            counts = counts - Category.DOCUMENT
            return
        }
        countingDocuments = true
        Thread {
            val result = runCatching { library.count(Category.DOCUMENT) }.getOrNull()
            runOnUiThread {
                countingDocuments = false
                if (isDestroyed) return@runOnUiThread
                if (result != null) counts = counts + (Category.DOCUMENT to result)
                if (countAgain) {
                    countAgain = false
                    countDocuments()
                }
                if (tab == Tab.BACKUP && page == null) render()
            }
        }.start()
    }

    /** Older receivers only know photos, videos and contacts. */
    private fun supported(category: Category) = !category.later || pc?.let { category.key in it.features } ?: true

    private fun connect() {
        val trust = store.trust ?: return
        background({ reach(trust) }) { result ->
            if (store.trust == null) return@background
            result.onSuccess { (api, status) ->
                link = Link.ONLINE
                pc = status
                checkLedger(api)
            }.onFailure {
                pc = null
                link = Link.OFFLINE
                if (it is ApiError && it.code == "not_paired") {
                    store.trust = null
                    link = Link.UNPAIRED
                    pairError = "The PC no longer trusts this phone. Pair again to continue."
                    search()
                }
            }
            render()
        }
    }

    private fun reach(trust: Trust) = Discovery.reach(this, trust)

    /** Once per launch, notice files that were deleted on the PC. */
    private fun checkLedger(api: Api) {
        if (checkedLedger || SyncService.progress?.phase?.running == true) return
        checkedLedger = true
        background({
            val known = store.syncedFingerprints()
            if (known.isEmpty()) return@background false
            val answer = api.check(known)
            val missing = known.filter { it !in answer.verified && it !in answer.unavailable }
            if (missing.isNotEmpty()) store.forget(missing)
            missing.isNotEmpty()
        }) { if (it.getOrDefault(false)) recount() }
    }

    private fun search() {
        found = null
        render()
        background({ Discovery.find(this) }) {
            found = it.getOrDefault(emptyList())
            if (link == Link.UNPAIRED && code.isEmpty()) render()
        }
    }

    private fun pair(host: String) {
        val attempt = ++pairAttempt
        pairError = ""
        val name = Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL
        Thread {
            val result = runCatching {
                val pairing = Api(host).pair(name)
                runOnUiThread {
                    if (attempt == pairAttempt) {
                        code = pairing.code
                        render()
                    }
                }
                var trust: Trust? = null
                while (trust == null && attempt == pairAttempt) {
                    Thread.sleep(1000)
                    trust = pairing.poll()
                }
                trust
            }
            runOnUiThread {
                if (attempt != pairAttempt || isDestroyed) return@runOnUiThread
                code = ""
                result.onSuccess {
                    store.trust = it
                    link = Link.CONNECTING
                    checkedLedger = false
                    refresh()
                }.onFailure {
                    pairError = if (it is ApiError || it.message?.startsWith("The PC") == true) it.message.orEmpty() else "No answer from $host. Check that LocalSync is running on the PC."
                }
                render()
            }
        }.start()
    }

    private fun stopPairing() {
        pairAttempt++
        code = ""
        render()
    }

    // Folders and restoring

    private fun closePage() {
        restoreAttempt++
        page = null
        render()
        recount()
    }

    private fun openFolders(only: Category? = null) {
        page = Page.FOLDERS
        onlyFolders = only
        folders = null
        picked = null
        render()
        loadFolders()
    }

    private fun loadFolders() {
        val attempt = ++foldersAttempt
        fun show(change: () -> Unit) = runOnUiThread {
            if (attempt != foldersAttempt || isDestroyed) return@runOnUiThread
            change()
            if (page == Page.FOLDERS) render()
        }
        val shown = Category.MEDIA.filter { library.canRead(it) && (onlyFolders ?: it) == it }
        Thread {
            val media = runCatching { shown.associateWith(library::folders) }.getOrDefault(emptyMap())
            show { folders = media }
            val documents = runCatching { library.documentFolders() }.getOrDefault(emptyList())
            show { picked = documents }
        }.start()
    }

    private fun pickFolder() = try {
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).putExtra(Intent.EXTRA_LOCAL_ONLY, true).addFlags(flags), 22)
    } catch (_: Exception) {
        toast("This phone has no app to pick folders with.")
    }

    private fun addFolder(folder: Uri) {
        val added = try {
            library.addFolder(folder)
        } catch (_: Exception) {
            return toast("Android did not give access to this folder.")
        }
        if (!added) return toast("This folder is already part of one you chose.")
        store.setFlag(Category.DOCUMENT.key, true)
        counts = counts - Category.DOCUMENT
        if (page == Page.FOLDERS) {
            picked = null
            loadFolders()
        }
        render()
        countDocuments()
    }

    private fun startRestore() {
        val trust = store.trust ?: return
        val needed = arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
        if (needed.any { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }) return requestPermissions(needed, 4)
        val attempt = ++restoreAttempt
        val stopped = { attempt != restoreAttempt }
        fun show(shape: JointView.Shape, title: String, text: String) = runOnUiThread {
            if (stopped()) return@runOnUiThread
            restoreShape = shape
            restoreTitle = title
            restoreText = text
            updateRestore?.invoke()
        }
        page = Page.RESTORE
        show(JointView.Shape.ASKING, "Asking your PC", "")
        render()
        Thread {
            try {
                val api = reach(trust).first
                val id = api.send("/contacts/restore", JSONObject()).getString("restoreId")
                show(JointView.Shape.ASKING, "Choose a backup on your PC", "Pick the contacts to restore there, then choose Send contacts. Keep this screen open.")
                val vcf = awaitContacts(api, id, stopped) ?: return@Thread
                show(JointView.Shape.JOINED, "Adding contacts", "Comparing with the contacts on this phone")
                val result = ContactRestore(applicationContext).run(vcf, stopped) { done, total ->
                    show(JointView.Shape.JOINED, "Adding contacts", "%,d of %,d added".format(done, total))
                }
                val notes = listOfNotNull(
                    if (result.present > 0) "${plural(result.present, "contact")} already on this phone." else null,
                    if (result.failed > 0) "${plural(result.failed, "contact")} could not be added." else null,
                )
                show(JointView.Shape.JOINED, if (result.added > 0) "${plural(result.added, "contact")} restored" else "No contacts added", notes.joinToString("\n"))
            } catch (e: Exception) {
                val reason = when (e) {
                    is ApiError -> e.message.orEmpty()
                    is IOException -> "The PC could not be reached. Check that both devices use the same Wi-Fi."
                    else -> "Something went wrong on this phone. Contacts that were already added stay, and trying again skips them."
                }
                show(JointView.Shape.BROKEN, "Contacts not restored", reason)
            }
            runOnUiThread { if (!stopped()) restoreAttempt++ }
        }.start()
    }

    /** Null when the user closed the screen. */
    private fun awaitContacts(api: Api, id: String, stopped: () -> Boolean): String? {
        var misses = 0
        while (!stopped()) {
            Thread.sleep(1000)
            val poll = try {
                api.get("/contacts/restore/$id").also { misses = 0 }
            } catch (e: IOException) {
                if (++misses > 5) throw e
                continue
            }
            when (poll.getString("status")) {
                "approved" -> return poll.getString("contacts")
                "declined" -> throw ApiError(409, JSONObject().put("message", "The request was declined on the PC."))
            }
        }
        return null
    }

    // Photos and files from the PC

    private var askedForFiles = false

    private fun restoreFiles() {
        if (pc?.features?.contains(Feature.MEDIA_RESTORE) == false) return toast("Update LocalSync on your PC to restore photos and files.")
        if (Work.running) return toast("Wait until the backup is done.")
        val needed = when {
            Build.VERSION.SDK_INT >= 33 -> listOf(
                Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.ACCESS_MEDIA_LOCATION,
                Manifest.permission.READ_MEDIA_AUDIO, Manifest.permission.POST_NOTIFICATIONS,
            )
            else -> listOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION)
        }
        val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty() || askedForFiles) return beginFiles()
        AlertDialog.Builder(this)
            .setTitle("Restore photos and files")
            .setMessage("LocalSync compares the files from your PC with the ones on this phone, so that nothing appears twice. Android asks for your permission to look at them.")
            .setPositiveButton("Continue") { _, _ ->
                askedForFiles = true
                requestPermissions(missing.toTypedArray(), 33)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun beginFiles() {
        fun begin() {
            RestoreService.start(this)
            render()
            tick()
        }
        if (library.canReadMedia && !library.onlySelected) return begin()
        AlertDialog.Builder(this)
            .setTitle("Restore without access?")
            .setMessage("Android does not show LocalSync all photos and videos on this phone. Files that are already here can appear twice.")
            .setPositiveButton("Restore anyway") { _, _ -> begin() }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun closeFiles() {
        RestoreService.progress = null
        render()
        refresh()
    }

    // Trusted Wi-Fi

    private fun readWifi() {
        val attempt = ++wifiAttempt
        if (!store.flag(Flag.TRUSTED_WIFI, false)) return
        Thread {
            val reading = runCatching { HomeWifi.read(applicationContext) }.getOrNull() ?: HomeWifi.Reading(null, HomeWifi.Gap.UNKNOWN)
            runOnUiThread {
                if (attempt != wifiAttempt || isDestroyed) return@runOnUiThread
                val before = wifi
                wifi = reading
                if (before?.name != reading.name || before?.gap != reading.gap) render()
            }
        }.start()
    }

    /** Why a sync has to wait for another network, or null. */
    private fun wifiProblem(): String? {
        if (!store.flag(Flag.TRUSTED_WIFI, false) || Discovery.isCable(store.trust?.host.orEmpty())) return null
        return HomeWifi.reason(store, wifi ?: return "Checking the Wi-Fi network")
    }

    /** What helps against [wifiProblem], as a button. */
    private fun wifiFix(): Pair<String, () -> Unit>? {
        val reading = wifi ?: return null
        val name = reading.name
        if (name != null) return if (name in store.trustedWifi) null else "Trust \"${HomeWifi.shown(name)}\"" to {
            store.trustedWifi += name
            render()
        }
        return when (checkNotNull(reading.gap)) {
            HomeWifi.Gap.PERMISSION -> "Allow location" to ::askForLocation
            HomeWifi.Gap.LOCATION_OFF -> "Turn on location" to { startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)) }
            HomeWifi.Gap.NO_WIFI -> "Open Wi-Fi settings" to { startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
            HomeWifi.Gap.BACKGROUND, HomeWifi.Gap.UNKNOWN -> "Check again" to {
                wifi = null
                render()
                readWifi()
            }
        }
    }

    /** Android only offers the precise location together with the approximate one. */
    private fun askForLocation() = requestPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION), 31)

    private fun trustOnly(on: Boolean) {
        if (!on || HomeWifi.allowed(this)) {
            store.setFlag(Flag.TRUSTED_WIFI, on)
            wifi = null
            render()
            readWifi()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Android will ask for your location")
            .setMessage("The name of a Wi-Fi network can reveal where you are, so Android only shows it to apps that may use your precise location. LocalSync uses it to compare the name with your list. The name stays on this phone, and your location is not used.")
            .setPositiveButton("Continue") { _, _ -> askForLocation() }
            .setNegativeButton("Not now") { _, _ -> render() }
            .setOnCancelListener { render() }
            .show()
    }

    private fun openAppSettings() = startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))

    private fun locationAnswered(permissions: Array<String>) {
        // An empty answer means that the question was interrupted.
        if (permissions.isEmpty()) return render()
        if (HomeWifi.allowed(this)) return trustOnly(true)
        if (store.flag(Flag.TRUSTED_WIFI, false)) {
            if (!shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_FINE_LOCATION)) openAppSettings()
        } else toast("Without your precise location Android hides the Wi-Fi name, so this stays off.")
        render()
    }

    private fun openTethering() = try {
        startActivity(Intent("android.settings.TETHER_SETTINGS"))
    } catch (_: Exception) {
        // Not every phone has a direct link to this page.
        startActivity(Intent(Settings.ACTION_WIRELESS_SETTINGS))
    }

    // Permissions

    private fun ask(vararg permissions: String) = requestPermissions(permissions, 1)

    private fun askForMedia() {
        val list = when {
            Build.VERSION.SDK_INT >= 34 -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED, Manifest.permission.ACCESS_MEDIA_LOCATION,
            )
            Build.VERSION.SDK_INT >= 33 -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.ACCESS_MEDIA_LOCATION,
            )
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION)
        }
        ask(*list)
    }

    private fun askForAudio() =
        requestPermissions(arrayOf(if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE), 21)

    override fun onRequestPermissionsResult(request: Int, permissions: Array<String>, results: IntArray) {
        when (request) {
            31 -> return locationAnswered(permissions)
            // Automatic backups also work without notifications.
            34 -> return
            32 -> {
                val refused = permissions.isNotEmpty() && !HomeWifi.allowedAlways(this) && !shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                if (refused) openAppSettings()
                return render()
            }
            33 -> {
                if (permissions.isNotEmpty()) beginFiles()
                return recount()
            }
        }
        if (request == 2) return SyncService.start(this).also { showSync() }
        if (request == 21 && results.isNotEmpty() && results.all { it == 0 }) store.setFlag(Category.AUDIO.key, true)
        if (request == 4 && results.isNotEmpty() && results.all { it == 0 }) return startRestore()
        // After two refusals Android stops asking, so the only way left is the settings page.
        val refused = permissions.isNotEmpty() && results.all { it != 0 } && permissions.none { shouldShowRequestPermissionRationale(it) }
        if (refused) startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        recount()
    }

    // Sync

    private fun startSync() {
        if (Build.VERSION.SDK_INT >= 33 && !store.flag("askedNotify", false)) {
            store.setFlag("askedNotify", true)
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2)
        } else {
            SyncService.start(this)
            showSync()
        }
    }

    private fun showSync() {
        render()
        tick()
    }

    private fun closeSync() {
        SyncService.progress = null
        render()
        refresh()
    }

    private var toDelete: List<Uri> = emptyList()

    private var updateSync: ((Progress) -> Unit)? = null

    /** Only runs while the sync screen is visible. */
    private fun tick() {
        main.removeCallbacksAndMessages(null)
        RestoreService.progress?.let { files ->
            updateFiles?.invoke(files)
            if (visible && files.step.running) main.postDelayed(::tick, 300)
        }
        val p = SyncService.progress ?: return
        updateSync?.invoke(p)
        if (visible && p.phase.running) main.postDelayed(::tick, 300)
        if (visible && p.phase == Phase.COMPLETED && !p.offered && p.copied.size + p.present.size > 0 && store.flag(Flag.OFFER_DELETE, false)) {
            p.offered = true
            offerDelete(p)
        }
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()

    /** Leaves out files that changed after they were copied. Copies from earlier backups are checked first. */
    private fun offerDelete(p: Progress) {
        val copied = synchronized(p.copied) { p.copied.toSet() }
        val present = p.present.toSet() - copied
        fun ask(older: List<Media>, deep: Boolean) = background({ library.backedUp().filter { it.uri in copied } }) { result ->
            val items = result.getOrDefault(emptyList()) + older
            when {
                items.isEmpty() -> toast("These files changed, or your PC could not confirm its copies.")
                deep -> delete(items)
                else -> confirmDelete(items, 0, false)
            }
        }
        if (present.isEmpty()) ask(emptyList(), true)
        else checkCopies({ library.backedUp().filter { it.uri in present } }) { safe, _, deep -> ask(safe, deep || safe.isEmpty()) }
    }

    /**
     * Asks the PC about the originals that [choose] finds. [done] gets the ones with a good copy, how many others there were,
     * and whether the PC has read the copies again. After any problem nothing is deleted.
     */
    private fun checkCopies(choose: () -> List<Media>, done: (safe: List<Media>, others: Int, deep: Boolean) -> Unit) {
        val trust = store.trust ?: return
        val attempt = ++checkAttempt
        val stopped = { attempt != checkAttempt }
        checking?.dismiss()
        val dialog = AlertDialog.Builder(this)
            .setTitle("Checking the copies on your PC")
            .setMessage("Looking for files that are backed up")
            .setNegativeButton("Cancel", null)
            .setOnDismissListener { if (!stopped()) checkAttempt++ }
            .create()
        dialog.setCanceledOnTouchOutside(false)
        // Android would cut the connection soon after the screen turns off.
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        dialog.show()
        checking = dialog
        Thread {
            var others = 0
            var deep = false
            val result = runCatching {
                val (api, status) = reach(trust)
                if (!status.driveReady) throw ApiError(409, JSONObject().put("message", "The backup drive is not connected to your PC."))
                fun known() = choose().mapNotNull { item -> store.fingerprint(item)?.let { item to it } }
                val items = known()
                val ids = items.map { it.second }.distinct()
                deep = Feature.DEEP_VERIFY in status.features
                val good = when {
                    ids.isEmpty() -> emptySet()
                    deep -> api.verify(ids, stopped) { done, total ->
                        runOnUiThread { if (!stopped()) dialog.setMessage("%,d of %,d files checked. The PC reads every copy again, so this can take a while.".format(done, total)) }
                    }.orEmpty()
                    else -> api.check(ids).verified
                }
                // Checking takes time. Files that changed meanwhile stay.
                val now = known().associate { it.first.uri to it.second }
                val safe = items.filter { (item, fp) -> fp in good && now[item.uri] == fp }.map { it.first }
                others = items.size - safe.size
                safe
            }
            runOnUiThread {
                if (stopped()) return@runOnUiThread
                checkAttempt++
                dialog.dismiss()
                result.onSuccess { done(it, others, deep) }.onFailure {
                    val reason = when (it) {
                        is ApiError -> it.message
                        is IOException -> "The PC could not be reached."
                        else -> "Something went wrong on this phone."
                    }
                    toast("$reason Nothing was deleted.")
                }
            }
        }.start()
    }

    private fun delete(items: List<Media>) {
        toDelete = items.map { it.uri }
        deleteNext()
    }

    private fun confirmDelete(items: List<Media>, others: Int, deep: Boolean) {
        val proof = if (deep) "Your PC has a verified copy of each one. It has just read them all again."
        else "Your PC has a copy of each one. It did not read them again, because that needs a newer LocalSync on the PC."
        val rest = if (others > 0) " ${plural(others, "other file")} will stay, because your PC could not confirm the copy." else ""
        AlertDialog.Builder(this)
            .setTitle("Delete ${plural(items.size, "original")}?")
            .setMessage("$proof This frees ${size(items.sumOf { it.size })} on this phone. After that, the only copy is on your PC.$rest")
            .setPositiveButton("Continue") { _, _ -> delete(items) }
            .setNegativeButton("Keep them", null)
            .show()
    }

    /** Android shows its own confirmation with previews, and limits how many files one question may cover. */
    private fun deleteNext() {
        if (Build.VERSION.SDK_INT < 30) return
        try {
            val question = MediaStore.createDeleteRequest(contentResolver, toDelete.take(DELETE_BATCH)).intentSender
            startIntentSenderForResult(question, 3, null, 0, 0, 0)
        } catch (_: Exception) {
            toDelete = emptyList()
            toast("Android did not allow deleting these files.")
        }
    }

    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        if (request == 22 && result == RESULT_OK) data?.data?.let(::addFolder)
        if (request != 3) return
        if (result != RESULT_OK) {
            toDelete = emptyList()
            return
        }
        val deleted = toDelete.take(DELETE_BATCH).toSet()
        toDelete = toDelete.drop(DELETE_BATCH)
        SyncService.progress?.let { p -> synchronized(p.copied) { p.copied.removeAll(deleted); p.present.removeAll(deleted) } }
        when {
            toDelete.isNotEmpty() -> deleteNext()
            SyncService.progress?.phase?.running == false -> closeSync()
            else -> recount()
        }
    }

    /** Finds everything that is backed up, and lets the PC check its copy of each file. */
    private fun freeUpSpace() = checkCopies(library::backedUp) { items, others, deep ->
        when {
            items.isNotEmpty() -> confirmDelete(items, others, deep)
            others > 0 -> toast("Your PC could not confirm its copies of ${plural(others, "file")}. Nothing was deleted.")
            else -> toast("There are no backed up files to delete in your chosen folders.")
        }
    }

    // Screens

    private fun select(next: Tab) {
        tab = next
        render()
    }

    private fun render() {
        val scroll = (root.getChildAt(0) as? ViewGroup)?.let { group -> (0 until group.childCount).map(group::getChildAt).firstOrNull { it is ScrollView } }?.scrollY ?: 0
        val previous = root.tag
        updateSync = null
        updateRestore = null
        updateFiles = null
        root.removeAllViews()
        val key: Any
        val screen = when {
            SyncService.progress != null -> syncScreen(SyncService.progress!!).also { key = "sync" }
            link == Link.UNPAIRED -> pairScreen().also { key = "pair" }
            RestoreService.progress != null -> filesScreen(RestoreService.progress!!).also { key = "files" }
            page == Page.FOLDERS -> foldersScreen().also { key = Page.FOLDERS }
            page == Page.RESTORE -> restoreScreen().also { key = Page.RESTORE }
            else -> tabScreen().also { key = tab }
        }
        root.tag = key
        val width = minOf(resources.displayMetrics.widthPixels, dp(600))
        root.addView(screen, FrameLayout.LayoutParams(width, MATCH_PARENT, Gravity.CENTER_HORIZONTAL))
        if (previous == key) (screen as? ViewGroup)?.getChildAt(0)?.let { v -> if (v is ScrollView) v.post { v.scrollTo(0, scroll) } }
        else if (previous != null) {
            screen.alpha = 0f
            screen.animate().alpha(1f).setDuration(160).start()
        }
        SyncService.progress?.let { updateSync?.invoke(it) }
    }

    private fun LinearLayout.scrolling(build: LinearLayout.() -> Unit) = addView(
        ScrollView(context).apply {
            isFillViewport = true
            isVerticalScrollBarEnabled = false
            addView(column(16, build))
        },
        LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f),
    )

    private fun tabScreen() = column(0) {
        scrolling {
            when (tab) {
                Tab.BACKUP -> backup()
                Tab.HISTORY -> history()
                Tab.SETTINGS -> settings()
            }
        }
        if (tab == Tab.BACKUP) addView(callToAction())
        addView(navigation())
    }

    private fun foldersScreen() = column(0) {
        scrolling {
            text("Choose folders", 26, R.color.ink, bold = true, top = 8)
            text("Only the folders you turn on are backed up. Files that are already on your PC stay there.", 16, R.color.ink_soft, top = 8)
            val all = folders
            if (all == null) text("Reading your folders", 16, R.color.ink_soft, top = 20)
            else for ((category, list) in all) folderList(category, list)
            if ((onlyFolders ?: Category.DOCUMENT) == Category.DOCUMENT) documentFolders()
        }
        addView(column(16) {
            setBackgroundColor(getColor(R.color.surface))
            addView(makeButton("Done", true) { closePage() }, spaced(0))
        })
    }

    private fun LinearLayout.documentFolders() {
        text(Category.DOCUMENT.label, 20, R.color.ink, bold = true, top = 24)
        text(
            "Every file inside the folders you add is backed up. Android does not allow the Download folder itself or the whole storage, but folders inside Download work. " +
                "Documents are never deleted from this phone.",
            15, R.color.ink_soft, top = 4,
        )
        val list = picked
        if (list == null) {
            if (store.documentFolders.isNotEmpty()) text("Reading your folders", 16, R.color.ink_soft, top = 12)
        } else if (list.isNotEmpty()) group {
            for ((i, folder) in list.withIndex()) {
                if (i > 0) divider()
                addView(LinearLayout(context).apply {
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, dp(14), 0, dp(14))
                    addView(column(0) {
                        text(folder.name, 16, R.color.ink, bold = true)
                        if (folder.readable) text("${folder.path}\n${plural(folder.files, Category.DOCUMENT.one)}, ${size(folder.bytes)}", 14, R.color.ink_soft, top = 2)
                        else text("${folder.path}\nThis folder is gone, or Android took the access back. Add it again or remove it.", 14, R.color.warn, top = 2)
                    }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(12) })
                    addView(makeButton("Remove", false) {
                        library.removeFolder(folder.uri)
                        picked = list - folder
                        counts = counts - Category.DOCUMENT
                        render()
                    }.apply { contentDescription = "Remove ${folder.name}" })
                })
            }
        }
        button("Add a folder", top = 12) { pickFolder() }
    }

    private fun LinearLayout.folderList(category: Category, list: List<Folder>) {
        text(category.label, 20, R.color.ink, bold = true, top = 24)
        if (list.isEmpty()) {
            text("None on this phone", 16, R.color.ink_soft, top = 4)
            return
        }
        val paths = list.map { it.path }.toSet()
        addView(LinearLayout(context).apply {
            fun every(name: String, on: Boolean) = addView(makeButton(name, false) {
                val rule = store.folderRule(category)
                val known = rule.on + rule.off + paths
                store.setFolders(category, if (on) known else emptySet(), if (on) emptySet() else known, on)
                render()
            }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = dp(8) })
            every("Select all", true)
            every("Select none", false)
        }, spaced(8))
        val rule = store.folderRule(category)
        group {
            for (folder in list) {
                switchRow(folder.name, "${folder.path.trimEnd('/')}\n${plural(folder.files, category.one)}, ${size(folder.bytes)}", rule.includes(folder.path)) { on ->
                    val now = store.folderRule(category)
                    store.setFolders(
                        category,
                        if (on) now.on + folder.path else now.on - folder.path,
                        if (on) now.off - folder.path else now.off + folder.path,
                        now.includeNew,
                    )
                }
                divider()
            }
            val hint = if (category == Category.AUDIO) "Include recording folders that appear later. Music and WhatsApp stay off until you turn them on."
            else "Include folders that appear later. Screenshots and WhatsApp stay off until you turn them on."
            switchRow("New folders", hint, rule.includeNew) { on ->
                // Folders listed here keep the state they show now.
                val now = store.folderRule(category)
                val (included, excluded) = paths.partition(now::includes)
                store.setFolders(category, now.on + included, now.off + excluded, on)
            }
        }
    }

    private fun restoreScreen() = column(24) {
        gravity = Gravity.CENTER_HORIZONTAL
        keepScreenOn = true
        val joint = JointView(context)
        addView(joint, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(28) })
        val title = text("", 26, R.color.ink, bold = true, top = 20).apply {
            gravity = Gravity.CENTER
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val detail = text("", 16, R.color.ink_soft, top = 10).apply { gravity = Gravity.CENTER }
        addView(Space(context), LinearLayout.LayoutParams(0, 0, 1f))
        addView(makeButton("Close", false) { closePage() }, spaced(8))
        updateRestore = {
            joint.shape = restoreShape
            title.set(restoreTitle)
            detail.set(restoreText)
        }
        updateRestore?.invoke()
    }

    private fun filesScreen(first: RestoreProgress) = column(0) {
        val joint = JointView(context)
        val mosaic = MosaicView(context)
        lateinit var title: TextView
        lateinit var percent: TextView
        lateinit var file: TextView
        lateinit var detail: TextView
        scrolling {
            gravity = Gravity.CENTER_HORIZONTAL
            addView(joint, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(36) })
            title = text("", 26, R.color.ink, bold = true, top = 20).apply {
                gravity = Gravity.CENTER
                accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            }
            percent = text("", 60, R.color.ink, bold = true, top = 4).apply { gravity = Gravity.CENTER }
            addView(mosaic, spaced(12))
            file = text("", 16, R.color.ink, top = 14).apply {
                gravity = Gravity.CENTER
                isSingleLine = true
                ellipsize = TextUtils.TruncateAt.MIDDLE
            }
            detail = text("", 16, R.color.ink_soft, top = 8).apply { gravity = Gravity.CENTER }
        }
        lateinit var cancel: View
        lateinit var done: View
        addView(column(16) {
            cancel = makeButton("Cancel restore", false) {
                it.isEnabled = false
                RestoreService.cancel(context)
            }
            addView(cancel, spaced(0))
            done = makeButton("Done", true) { closeFiles() }
            addView(done, spaced(0))
        })

        updateFiles = { p ->
            val moving = p.step == Step.COPYING
            joint.shape = when (p.step) {
                Step.ASKING, Step.WAITING -> JointView.Shape.ASKING
                Step.LOOKING, Step.COPYING, Step.COMPLETED -> JointView.Shape.JOINED
                else -> JointView.Shape.BROKEN
            }
            title.set(if (p.step.running && p.reconnecting) "Reconnecting to your PC" else p.step.title)
            percent.show(moving)
            mosaic.show(moving)
            file.show(moving)
            if (moving) {
                percent.set("${if (p.bytesTotal > 0) p.bytesDone * 100 / p.bytesTotal else 100}%")
                mosaic.set(p.categories, p.position)
                mosaic.contentDescription = "%,d of %,d files done".format(p.position, p.categories.size)
                file.set(p.current.ifEmpty { "Finishing up" })
            }
            val failed = synchronized(p.failed) { p.failed.take(3) to p.failed.size }
            val result = listOfNotNull(
                "${plural(p.restored, "file")} restored",
                if (p.present > 0) "${plural(p.present, "file")} already on this phone" else null,
                if (failed.second > 0) "${plural(failed.second, "file")} could not be restored: ${failed.first.joinToString()}${if (failed.second > 3) " and more" else ""}" else null,
            ).joinToString("\n")
            detail.set(
                when (p.step) {
                    Step.ASKING -> ""
                    Step.WAITING -> "Pick the phone and the files there. Nothing is copied before that."
                    Step.LOOKING -> "Comparing with the files that are already here"
                    Step.COPYING -> {
                        val speed = if (p.speed > 0) " · %.1f MB/s".format(p.speed / 1e6) else ""
                        val left = if (p.speed > 0) "\n" + timeLeft((p.bytesTotal - p.bytesDone) / p.speed) else ""
                        "${size(p.bytesDone)} of ${size(p.bytesTotal)}$speed\n%,d of %,d files$left\n\nYou can use other apps or turn off the screen.".format(p.position, p.categories.size)
                    }
                    Step.COMPLETED -> result
                    Step.DECLINED -> "Nothing was copied. You can ask again when someone is at the PC."
                    else -> listOfNotNull(p.message.ifEmpty { null }, if (p.position > 0) result else null).joinToString("\n\n")
                },
            )
            cancel.show(p.step.running)
            done.show(!p.step.running)
        }
        updateFiles?.invoke(first)
    }

    private fun LinearLayout.backup() {
        val online = link == Link.ONLINE
        val shell = getColor(if (online || link == Link.CONNECTING) R.color.shell else R.color.shell_off)
        addView(column(20) {
            background = rounded(shell, 24)
            val status = pc
            text(store.trust?.pcName.orEmpty(), 24, R.color.on_shell, bold = true)
            text(
                when {
                    status != null -> "${if (Discovery.isCable(store.trust?.host.orEmpty())) "USB cable" else store.trust?.host} · ${platform(status.platform)} · ${status.latency} ms"
                    link == Link.CONNECTING -> "Connecting"
                    else -> "Out of reach. Check that LocalSync is running and both devices use the same Wi-Fi."
                },
                15, R.color.on_shell_soft,
            )
            if (status?.driveReady == true) text("${size(status.freeBytes)} free for backups", 15, R.color.on_shell, top = 12)
            if (status?.driveReady == false) text("The backup drive is not connected. Connect it to the PC, then try again.", 15, R.color.on_shell, bold = true, top = 12)
            if (link == Link.OFFLINE || status?.driveReady == false) button("Try again", top = 14) {
                link = Link.CONNECTING
                render()
                refresh()
            }
        })

        addView(column(0) {
            background = rounded(getColor(R.color.surface), 24)
            clipToOutline = true
            for ((i, category) in Category.entries.withIndex()) {
                if (i > 0) divider()
                addView(categoryRow(category))
            }
        }, spaced(16))
        if (canChooseFolders) button("Choose folders", top = 12) { openFolders() }
        if (online && library.canReadContacts && counts[Category.CONTACT]?.total == 0) {
            text("New phone? Your PC can send back the contacts you backed up.", 15, R.color.ink_soft, top = 16)
            button("Restore contacts", top = 8) { startRestore() }
        }
        val empty = listOf(Category.PHOTO, Category.VIDEO).all { counts[it]?.total == 0 }
        if (online && library.canReadMedia && !library.onlySelected && empty && pc?.features?.contains(Feature.MEDIA_RESTORE) == true) {
            text("Your PC can also send back photos, videos and other files.", 15, R.color.ink_soft, top = 16)
            button("Restore photos and files", top = 8) { restoreFiles() }
        }

        if (library.onlySelected) {
            text("Android only shares the photos and videos you selected. Allow all of them for a full backup.", 15, R.color.ink_soft, top = 16)
            button("Change access", top = 8) { askForMedia() }
        }
    }

    private val canChooseFolders get() = Category.entries.any { it != Category.CONTACT && library.canRead(it) }

    private fun categoryRow(category: Category): View {
        val allowed = library.canRead(category)
        val known = supported(category)
        val on = store.includes(category)
        val count = counts[category]
        val color = category.color(this)
        return LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(84)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            addView(ImageView(context).apply {
                setImageResource(category.icon)
                val active = on && allowed && known
                imageTintList = ColorStateList.valueOf(if (active) getColor(if (resources.getBoolean(R.bool.light)) R.color.surface else R.color.ground) else color)
                background = rounded(if (active) color else Color.argb(40, Color.red(color), Color.green(color), Color.blue(color)), 14)
                setPadding(dp(12), dp(12), dp(12), dp(12))
            }, LinearLayout.LayoutParams(dp(48), dp(48)))
            addView(column(0) {
                text(category.label, 17, R.color.ink, bold = true)
                text(
                    when {
                        !known -> "Needs a newer LocalSync on the PC"
                        !allowed && category == Category.AUDIO -> "Recordings and music"
                        !allowed && category == Category.DOCUMENT -> "From folders you choose"
                        !allowed -> "Needs your permission"
                        count == null -> "Counting"
                        count.total == 0 && category.later -> "None in the chosen folders"
                        count.total == 0 -> "None on this phone"
                        count.fresh == 0 -> "All backed up"
                        else -> "%,d new · %s".format(count.fresh, size(count.bytes))
                    },
                    15, R.color.ink,
                )
                if (allowed && count != null && count.total > 0) {
                    val last = store.time("last_${category.key}")
                    val place = if (category.later) "in your folders" else "on this phone"
                    text("%,d $place".format(count.total) + if (last > 0) " · synced ${ago(last)}" else "", 13, R.color.ink_soft)
                }
                val lost = if (category == Category.DOCUMENT && on) library.lostFolders else 0
                if (lost > 0) text("${plural(lost, "folder")} can no longer be read. Open Choose folders.", 13, R.color.warn)
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginStart = dp(14); marginEnd = dp(8) })
            if (allowed) {
                withToggle(toggle(on, "Include ${category.label.lowercase()}") {
                    store.setFlag(category.key, it)
                    render()
                })
            } else if (known) {
                val verb = if (category == Category.DOCUMENT) "Choose" else "Allow"
                addView(makeButton(verb, false) {
                    when (category) {
                        Category.CONTACT -> ask(Manifest.permission.READ_CONTACTS)
                        Category.AUDIO -> askForAudio()
                        Category.DOCUMENT -> openFolders(Category.DOCUMENT)
                        else -> askForMedia()
                    }
                }.apply { contentDescription = "$verb ${category.label.lowercase()}" })
            }
        }
    }

    private fun callToAction() = column(16) {
        setBackgroundColor(getColor(R.color.surface))
        setPadding(dp(16), dp(12), dp(16), dp(4))
        val chosen = Category.entries.filter { store.includes(it) && supported(it) }.mapNotNull { c -> counts[c]?.takeIf { it.fresh > 0 }?.let { c to it } }
        val charging = getSystemService(BatteryManager::class.java).isCharging
        val network = wifiProblem()
        val blocked = when {
            link != Link.ONLINE -> "Connect to the same network as your PC"
            pc?.driveReady == false -> "The backup drive is not connected to your PC"
            counts.isEmpty() -> "Reading your library"
            store.flag(Flag.CHARGING, false) && !charging -> "Plug in your phone, or turn off \"Only while charging\""
            network != null -> network
            chosen.isEmpty() && countingDocuments && store.includes(Category.DOCUMENT) -> "Reading your folders"
            chosen.isEmpty() -> "Nothing new in the selected categories"
            else -> null
        }
        addView(makeButton("Request sync on PC", true) { startSync() }.apply { isEnabled = blocked == null }, spaced(0))
        text(
            blocked ?: (list(chosen.map { (c, n) -> plural(n.fresh, c.one) }) + ", " + size(chosen.sumOf { it.second.bytes })),
            14, R.color.ink_soft, top = 6,
        ).gravity = Gravity.CENTER
        if (network != null && blocked == network) wifiFix()?.let { (name, fix) -> addView(makeButton(name, false) { fix() }, spaced(8)) }
    }

    private fun navigation() = LinearLayout(this).apply {
        setBackgroundColor(getColor(R.color.surface))
        for (item in Tab.entries) {
            val selected = item == tab
            addView(column(0) {
                gravity = Gravity.CENTER_HORIZONTAL
                setPadding(0, dp(8), 0, dp(10))
                isClickable = true
                isFocusable = true
                isSelected = selected
                contentDescription = item.label
                accessibilityDelegate = object : View.AccessibilityDelegate() {
                    override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                        super.onInitializeAccessibilityNodeInfo(host, info)
                        info.className = "android.widget.TabWidget"
                        info.isSelected = selected
                    }
                }
                foreground = ripple(null, 0)
                setOnClickListener { if (!selected) select(item) }
                addView(ImageView(context).apply {
                    setImageResource(item.icon)
                    imageTintList = ColorStateList.valueOf(getColor(if (selected) R.color.on_primary else R.color.ink_soft))
                    if (selected) background = rounded(getColor(R.color.primary), 16)
                    setPadding(dp(20), dp(4), dp(20), dp(4))
                }, LinearLayout.LayoutParams(dp(64), dp(32)))
                text(item.label, 13, if (selected) R.color.ink else R.color.ink_soft, bold = selected, top = 4).gravity = Gravity.CENTER
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        }
    }

    private fun LinearLayout.history() {
        text("History", 26, R.color.ink, bold = true, top = 8)
        val past = store.history()
        if (past.isEmpty()) text("Your syncs will be listed here, including declined and interrupted ones.", 16, R.color.ink_soft, top = 12)
        for ((i, h) in past.withIndex()) {
            if (i > 0) divider()
            addView(LinearLayout(context).apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, dp(14), 0, dp(14))
                addView(column(0) {
                    text(if (h.files > 0) "${plural(h.files, "file")}, ${size(h.bytes)}" else "No files copied", 16, R.color.ink, bold = true)
                    val when_ = DateUtils.formatDateTime(context, h.at, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_ABBREV_ALL)
                    text("$when_ · ${h.pc}" + if (h.failed > 0) " · ${h.failed} failed" else "", 14, R.color.ink_soft)
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                val color = when (h.status) {
                    "COMPLETED" -> R.color.good
                    "DECLINED" -> R.color.bad
                    "INTERRUPTED" -> R.color.warn
                    else -> R.color.ink_soft
                }
                addView(label(h.status.lowercase().replaceFirstChar(Char::uppercase), 14, color, true))
            })
        }
    }

    private fun choose(mode: Mode) {
        store.mode = mode
        if (Build.VERSION.SDK_INT >= 31) {
            getSystemService(UiModeManager::class.java).setApplicationNightMode(mode.manager)
            render()
        } else recreate()
    }

    /** Screen readers announce these as one choice out of several. */
    private fun View.asChoice(chosen: Boolean) {
        accessibilityDelegate = object : View.AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                info.className = "android.widget.RadioButton"
                info.isCheckable = true
                @Suppress("DEPRECATION")
                info.isChecked = chosen
            }
        }
    }

    private fun swatch(look: Look): View {
        val chosen = store.look == look
        val themed = ContextThemeWrapper(this, look.style)
        return column(6) {
            gravity = Gravity.CENTER_HORIZONTAL
            background = GradientDrawable().apply {
                setColor(themed.getColor(R.color.ground))
                cornerRadius = dp(16).toFloat()
                setStroke(dp(if (chosen) 3 else 1), themed.getColor(if (chosen) R.color.primary else R.color.line))
            }
            foreground = ripple(null, 16)
            isFocusable = true
            contentDescription = look.label
            asChoice(chosen)
            setOnClickListener {
                if (chosen) return@setOnClickListener
                store.look = look
                recreate()
            }
            addView(FrameLayout(context).apply {
                background = rounded(themed.getColor(R.color.shell), 11)
                addView(JointView(themed).apply { shape = JointView.Shape.JOINED }, FrameLayout.LayoutParams(dp(72), dp(36), Gravity.CENTER))
            }, LinearLayout.LayoutParams(MATCH_PARENT, dp(54)))
            text(look.label, 14, R.color.ink, bold = chosen, top = 6).apply {
                gravity = Gravity.CENTER
                setTextColor(themed.getColor(R.color.ink))
            }
        }
    }

    private fun LinearLayout.appearance() = group {
        text("Appearance", 17, R.color.ink, bold = true, top = 14)
        fun row(top: Int, views: List<View>) = addView(LinearLayout(context).apply {
            for ((i, view) in views.withIndex()) {
                addView(view, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { if (i > 0) marginStart = dp(8) })
            }
        }, spaced(top))
        row(10, Mode.entries.map { mode ->
            val chosen = store.mode == mode
            makeButton(mode.label, chosen) { if (!chosen) choose(mode) }.apply {
                minimumHeight = dp(48)
                (this as Button).minHeight = dp(48)
                setPadding(dp(4), dp(8), dp(4), dp(8))
                asChoice(chosen)
            }
        })
        for (looks in Look.entries.chunked(3)) row(8, looks.map(::swatch))
        addView(Space(context), LinearLayout.LayoutParams(0, dp(16)))
    }

    private fun LinearLayout.settings() {
        text("Settings", 26, R.color.ink, bold = true, top = 8)
        appearance()
        group {
            if (canChooseFolders) {
                linkRow("Choose folders", "Pick which folders to include for each category.") { openFolders() }
                divider()
            }
            linkRow("Restore contacts", "Copy a contact backup from your PC to this phone.") { startRestore() }
            divider()
            val outdated = pc?.features?.contains(Feature.MEDIA_RESTORE) == false
            linkRow(
                "Restore photos and files",
                if (outdated) "Update LocalSync on your PC to use this." else "Copy photos, videos, audio and documents from your PC to this phone.",
            ) { restoreFiles() }
            divider()
            linkRow("Use a USB cable", "Connect the phone to the PC, then turn on USB tethering here. Keep Wi-Fi on, or the PC may use your mobile data.") { openTethering() }
        }
        group {
            setting("Only while charging", "Sync requests wait until the phone is plugged in.", Flag.CHARGING)
            divider()
            automatic()
            divider()
            switchRow("Weekly reminder", "Get a notification when new files are waiting.", store.flag(Flag.REMINDER, false)) {
                store.setFlag(Flag.REMINDER, it)
                Reminder.set(this@MainActivity, it)
                if (it && Build.VERSION.SDK_INT >= 33) ask(Manifest.permission.POST_NOTIFICATIONS)
            }
            if (Build.VERSION.SDK_INT >= 30) {
                divider()
                setting("Offer to delete originals", "After each backup, Android asks whether to delete the copied files from this phone.", Flag.OFFER_DELETE)
                divider()
                linkRow("Free up space", "Delete photos, videos and audio that are already on your PC, including from earlier backups. Documents always stay on the phone.") { freeUpSpace() }
            }
        }
        group { trustedNetworks() }
        group {
            val trust = store.trust ?: return@group
            text(trust.pcName, 17, R.color.ink, bold = true, top = 14)
            text("Only this PC can receive your files. Its key is checked on every connection.", 14, R.color.ink_soft, top = 2)
            var sure = false
            addView(makeButton("Unpair this PC", false) { view ->
                if (sure) {
                    store.trust = null
                    pc = null
                    link = Link.UNPAIRED
                    tab = Tab.BACKUP
                    search()
                } else {
                    sure = true
                    (view as Button).text = "Tap again to unpair"
                }
            }, spaced(12).apply { width = WRAP_CONTENT; bottomMargin = dp(16) })
        }
        text("Unpairing keeps every backup on the PC.", 14, R.color.ink_soft, top = 12)
    }

    private fun LinearLayout.automatic() {
        val on = store.flag(Flag.AUTO, false)
        switchRow("Back up automatically", "About once a day, while the phone charges on Wi-Fi. Originals always stay on the phone.", on) {
            store.setFlag(Flag.AUTO, it)
            AutoBackup.set(this@MainActivity, it)
            render()
            if (it && Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 34)
        }
        if (!on) return
        val ready = pc?.autoAccept
        when (ready) {
            true -> text("Your PC accepts syncs from this phone automatically.", 14, R.color.good)
            false -> text("One more step: ${AutoBackup.NEEDS_ACCEPT.replaceFirstChar(Char::lowercase)} Until then nothing is copied automatically.", 14, R.color.warn, bold = true)
            null -> text("This only works when \"Accept syncs automatically\" is on for this phone in LocalSync on the PC. The PC cannot be reached now, so this could not be checked.", 14, R.color.ink_soft)
        }
        val last = AutoBackup.lastDone(store)
        if (last > 0) text("Last checked ${ago(last)}", 14, R.color.ink_soft, top = 4)
        val problem = AutoBackup.problem(store)
        if (problem.isNotEmpty() && problem != AutoBackup.NEEDS_ACCEPT) text("Last try: $problem", 14, R.color.warn, top = 4)
        addView(Space(context), LinearLayout.LayoutParams(0, dp(14)))
    }

    private fun LinearLayout.trustedNetworks() {
        val on = store.flag(Flag.TRUSTED_WIFI, false)
        switchRow("Only on trusted Wi-Fi", "Syncs wait until this phone is on a network from your list. A USB cable always works.", on, ::trustOnly)
        if (!on) return
        val reading = wifi
        val trusted = store.trustedWifi.sortedBy(String::lowercase)
        if (reading == null) text("Checking the Wi-Fi network", 14, R.color.ink_soft)
        else {
            val reason = HomeWifi.reason(store, reading)
            if (reason == null) text("Connected to \"${HomeWifi.shown(reading.name.orEmpty())}\"", 14, R.color.good)
            else text(reason, 14, R.color.warn)
            wifiFix()?.let { (name, fix) -> button(name, top = 10) { fix() } }
        }
        if (store.flag(Flag.AUTO, false) && HomeWifi.allowed(this@MainActivity) && !HomeWifi.allowedAlways(this@MainActivity)) {
            text("Automatic backups run while LocalSync is closed. Android then only shows the Wi-Fi name if you allow location all the time. Without it they are skipped.", 14, R.color.warn, top = 12)
            button("Allow all the time", top = 10) { requestPermissions(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION), 32) }
        }
        text(if (trusted.isEmpty()) "No trusted networks yet" else "Trusted networks", 14, R.color.ink, bold = true, top = 14)
        for (name in trusted) addView(LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(label(HomeWifi.shown(name), 16, R.color.ink, false), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(12) })
            addView(makeButton("Remove", false) {
                store.trustedWifi -= name
                render()
            }.apply { contentDescription = "Remove ${HomeWifi.shown(name)}" })
        }, spaced(8))
        addView(Space(context), LinearLayout.LayoutParams(0, dp(14)))
    }

    private fun LinearLayout.linkRow(title: String, hint: String, click: () -> Unit) = addView(column(0) {
        setPadding(0, dp(14), 0, dp(14))
        text(title, 16, R.color.ink, bold = true)
        text(hint, 14, R.color.ink_soft, top = 2)
        foreground = ripple(null, 0)
        isFocusable = true
        setOnClickListener { click() }
    })

    private fun LinearLayout.setting(title: String, hint: String, flag: String) =
        switchRow(title, hint, store.flag(flag, false)) { store.setFlag(flag, it) }

    private fun LinearLayout.switchRow(title: String, hint: String, on: Boolean, change: (Boolean) -> Unit) {
        addView(LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(14), 0, dp(14))
            addView(column(0) {
                text(title, 16, R.color.ink, bold = true)
                text(hint, 14, R.color.ink_soft, top = 2)
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(12) })
            withToggle(toggle(on, title, change))
        })
    }

    private fun pairScreen() = ScrollView(this).apply {
        isFillViewport = true
        addView(column(24) {
            text("LocalSync", 20, R.color.ink, bold = true)
            addView(FrameLayout(context).apply {
                background = rounded(getColor(R.color.shell), 24)
                addView(JointView(context).apply { shape = if (code.isEmpty()) JointView.Shape.APART else JointView.Shape.ASKING }, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
            }, LinearLayout.LayoutParams(MATCH_PARENT, dp(200)).apply { topMargin = dp(20); bottomMargin = dp(24) })
            if (code.isNotEmpty()) {
                text("Compare this code with your PC", 26, R.color.ink, bold = true)
                text("${code.take(3)} ${code.drop(3)}", 48, R.color.ink, bold = true, top = 12).contentDescription = code.toList().joinToString(" ")
                text("If both screens show the same code, choose Codes match on the PC. If not, choose Reject.", 16, R.color.ink, top = 12)
                button("Cancel", top = 24) { stopPairing() }
                return@column
            }
            text("Pair with your PC", 26, R.color.ink, bold = true)
            if (pairError.isNotEmpty()) text(pairError, 16, R.color.bad, top = 10)
            val pcs = found
            when {
                pcs == null -> text("Looking for LocalSync on this network", 16, R.color.ink_soft, top = 10)
                pcs.isEmpty() -> {
                    text("No PC found. Start LocalSync on the PC and join the same Wi-Fi.", 16, R.color.ink_soft, top = 10)
                    button("Search again", top = 14) {
                        pairError = ""
                        search()
                    }
                }
                else -> {
                    text("Choose the PC that should keep your backups.", 16, R.color.ink_soft, top = 10)
                    for ((host, name) in pcs) addView(makeButton("$name ($host)", true) { pair(host) }, spaced(12))
                }
            }
            text("Or enter the address shown on the PC", 15, R.color.ink, bold = true, top = 32)
            val input = EditText(context).apply {
                hint = "192.168.1.20"
                contentDescription = "PC address"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
                imeOptions = EditorInfo.IME_ACTION_GO
                minHeight = dp(52)
                setTextColor(getColor(R.color.ink))
                setHintTextColor(getColor(R.color.ink_soft))
                background = rounded(getColor(R.color.surface), 14, getColor(R.color.control))
                setPadding(dp(14), 0, dp(14), 0)
            }
            val connect = {
                val host = input.text.toString().trim().removePrefix("http://").removePrefix("https://").trimEnd('/')
                if (validHost(host)) pair(host) else input.error = "Enter an address like 192.168.1.20"
            }
            input.setOnEditorActionListener { _, _, _ ->
                connect()
                true
            }
            addView(input, spaced(8))
            button("Connect to this address", top = 10) { connect() }
        })
    }

    private fun syncScreen(first: Progress) = column(24) {
        gravity = Gravity.CENTER_HORIZONTAL
        val joint = JointView(context)
        addView(joint, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(28) })
        val title = text("", 26, R.color.ink, bold = true, top = 20).apply {
            gravity = Gravity.CENTER
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val percent = text("", 60, R.color.ink, bold = true, top = 4).apply { gravity = Gravity.CENTER }
        val mosaic = MosaicView(context)
        addView(mosaic, spaced(12))
        val file = text("", 16, R.color.ink, top = 14).apply {
            gravity = Gravity.CENTER
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.MIDDLE
        }
        val detail = text("", 16, R.color.ink_soft, top = 8).apply { gravity = Gravity.CENTER }
        addView(Space(context), LinearLayout.LayoutParams(0, 0, 1f))
        val delete = makeButton("", false) { SyncService.progress?.let(::offerDelete) }
        addView(delete, spaced(8))
        val cancel = makeButton("Cancel sync", false) {
            it.isEnabled = false
            SyncService.cancel(context)
        }
        addView(cancel, spaced(8))
        val done = makeButton("Done", true) { closeSync() }
        addView(done, spaced(8))

        updateSync = { p ->
            val moving = p.phase == Phase.COPYING || p.phase == Phase.VERIFYING
            joint.shape = when (p.phase) {
                Phase.PREPARING, Phase.WAITING -> JointView.Shape.ASKING
                Phase.COPYING, Phase.VERIFYING, Phase.COMPLETED -> JointView.Shape.JOINED
                else -> JointView.Shape.BROKEN
            }
            title.set(if (p.reconnecting) "Reconnecting to your PC" else p.phase.title)
            percent.show(moving)
            mosaic.show(moving)
            file.show(moving)
            if (moving) {
                percent.set("${if (p.bytesTotal > 0) p.bytesDone * 100 / p.bytesTotal else 100}%")
                mosaic.set(p.categories, p.position)
                mosaic.contentDescription = "${p.verified} of ${p.categories.size} files verified"
                file.set(p.current.ifEmpty { "Finishing up" })
            }
            detail.set(
                when (p.phase) {
                    Phase.PREPARING -> if (p.prepared > 0) "%,d files checked".format(p.prepared) else "Looking for new files"
                    Phase.WAITING -> "Nothing is copied until someone at the PC accepts."
                    Phase.COPYING, Phase.VERIFYING -> {
                        val speed = if (p.speed > 0) " · %.1f MB/s".format(p.speed / 1e6) else ""
                        val left = if (p.speed > 0) "\n" + timeLeft((p.bytesTotal - p.bytesDone) / p.speed) else ""
                        "${size(p.bytesDone)} of ${size(p.bytesTotal)}$speed\n%,d of %,d verified$left".format(p.verified, p.categories.size)
                    }
                    Phase.COMPLETED -> if (p.verified > 0) "${p.pcName} confirmed ${plural(p.verified, "file")}, ${size(p.bytesDone)}." else "Your PC already had everything."
                    Phase.DECLINED -> "No files were copied. You can ask again when someone is at the PC."
                    else -> p.message.ifEmpty { "Files that were already verified stay on the PC." }
                } + if (!p.phase.running && p.failed.isNotEmpty()) {
                    "\n\n${plural(p.failed.size, "file")} could not be copied: ${p.failed.take(3).joinToString()}${if (p.failed.size > 3) " and more" else ""}."
                } else "",
            )
            cancel.show(p.phase.running)
            done.show(!p.phase.running)
            val removable = if (p.phase == Phase.COMPLETED && Build.VERSION.SDK_INT >= 30 && store.flag(Flag.OFFER_DELETE, false)) p.copied.size + p.present.size else 0
            delete.show(removable > 0)
            if (removable > 0) (delete as Button).text = "Delete ${plural(removable, "original")} from phone"
        }
        updateSync?.invoke(first)
    }

    // Building blocks

    private fun column(padding: Int, build: LinearLayout.() -> Unit) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(padding), dp(padding), dp(padding), dp(padding))
        build()
    }

    private fun LinearLayout.group(build: LinearLayout.() -> Unit) = addView(column(0) {
        background = rounded(getColor(R.color.surface), 20)
        setPadding(dp(18), dp(2), dp(18), dp(2))
        build()
    }, spaced(16))

    private fun spaced(top: Int) = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) }

    private fun label(value: String, size: Int, color: Int, bold: Boolean) = TextView(this).apply {
        text = value
        textSize = size.toFloat()
        setTextColor(getColor(color))
        fontFeatureSettings = "tnum"
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }

    private fun LinearLayout.text(value: String, size: Int, color: Int, bold: Boolean = false, top: Int = 0): TextView =
        label(value, size, color, bold).also { addView(it, spaced(top)) }

    private fun LinearLayout.divider() = addView(View(context).apply { setBackgroundColor(getColor(R.color.line)) }, LinearLayout.LayoutParams(MATCH_PARENT, dp(1)))

    private fun LinearLayout.button(value: String, top: Int, click: () -> Unit) =
        addView(makeButton(value, false) { click() }, spaced(top).apply { width = WRAP_CONTENT })

    private fun makeButton(value: String, primary: Boolean, click: (View) -> Unit): View = Button(this).apply {
        text = value
        isAllCaps = false
        textSize = 16f
        letterSpacing = 0f
        stateListAnimator = null
        minHeight = dp(if (primary) 56 else 48)
        minimumHeight = minHeight
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(18), dp(8), dp(18), dp(8))
        val states = arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf())
        setTextColor(ColorStateList(states, intArrayOf(getColor(R.color.ink_soft), getColor(if (primary) R.color.on_primary else R.color.ink))))
        val shape = rounded(getColor(if (primary) R.color.primary else R.color.surface), 16, if (primary) null else getColor(R.color.line))
        shape.color = ColorStateList(states, intArrayOf(getColor(R.color.sunken), getColor(if (primary) R.color.primary else R.color.surface)))
        background = ripple(shape, 16)
        setOnClickListener(click)
    }

    @Suppress("UseSwitchCompatOrMaterialCode")
    private fun toggle(on: Boolean, description: String, change: (Boolean) -> Unit) = Switch(this).apply {
        isChecked = on
        contentDescription = description
        minHeight = dp(48)
        minWidth = dp(56)
        setOnCheckedChangeListener { _, value -> change(value) }
    }

    /** The whole row reacts to a tap. Screen readers still find a single switch. */
    private fun LinearLayout.withToggle(switch: Switch) {
        addView(switch)
        foreground = ripple(null, 0)
        setOnClickListener { switch.toggle() }
        isFocusable = false
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    private fun rounded(color: Int, radius: Int, border: Int? = null) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
        if (border != null) setStroke(dp(1), border)
    }

    private fun ripple(content: Drawable?, radius: Int) =
        RippleDrawable(ColorStateList.valueOf(getColor(R.color.control) and 0x00ffffff or 0x40000000), content, rounded(Color.WHITE, radius))

    private fun TextView.set(value: String) {
        if (text.toString() != value) text = value
    }

    private fun View.show(value: Boolean) {
        visibility = if (value) View.VISIBLE else View.GONE
    }

    private fun size(bytes: Long): String = Formatter.formatShortFileSize(this, bytes)

    private fun ago(time: Long): CharSequence =
        if (System.currentTimeMillis() - time < DateUtils.MINUTE_IN_MILLIS) "just now"
        else DateUtils.getRelativeTimeSpanString(time, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS)

    private fun timeLeft(seconds: Long) = when {
        seconds < 60 -> "Less than a minute left"
        seconds < 3600 -> "About ${plural((seconds / 60).toInt(), "minute")} left"
        else -> "About ${plural((seconds / 3600).toInt(), "hour")} left"
    }

    private fun list(parts: List<String>) = if (parts.size < 2) parts.joinToString() else parts.dropLast(1).joinToString() + " and " + parts.last()

    private fun platform(name: String) = when (name) {
        "win32" -> "Windows"
        "linux" -> "Linux"
        else -> name
    }
}
