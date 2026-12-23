package app.localsync

import android.Manifest
import android.app.Activity
import android.content.Intent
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
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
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
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private enum class Tab(val label: String, val icon: Int) {
        BACKUP("Backup", R.drawable.ic_upload),
        HISTORY("History", R.drawable.ic_history),
        SETTINGS("Settings", R.drawable.ic_settings),
    }

    private enum class Link { CONNECTING, ONLINE, OFFLINE, UNPAIRED }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var store: Store
    private lateinit var library: Library
    private lateinit var root: FrameLayout

    private var tab = Tab.BACKUP
    private var link = Link.CONNECTING
    private var pc: Pc? = null
    private var counts: Map<Category, Count> = emptyMap()
    private var checkedLedger = false
    private var visible = false

    // Pairing screen
    private var found: List<Pair<String, String>>? = null
    private var code = ""
    private var pairError = ""
    private var pairAttempt = 0

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        store = Store.of(this)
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
        if (SyncService.progress != null) render()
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
        io.shutdownNow()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val p = SyncService.progress
        when {
            p != null && !p.phase.running -> closeSync()
            code.isNotEmpty() -> stopPairing()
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
        recount()
        connect()
    }

    private fun recount() = background({ Category.entries.associateWith { library.count(it) } }) {
        it.onSuccess { result ->
            counts = result
            if (tab == Tab.BACKUP) render()
        }
    }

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

    /** Tries the last address first. If the PC moved, its pinned key identifies it anywhere on the network. */
    private fun reach(trust: Trust): Pair<Api, Pc> {
        try {
            val api = Api(trust.host, trust)
            return api to api.status()
        } catch (e: ApiError) {
            throw e
        } catch (e: Exception) {
            for (host in Discovery.openHosts(this)) {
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
            throw e
        }
    }

    /** Once per launch, notice files that were deleted on the PC. */
    private fun checkLedger(api: Api) {
        if (checkedLedger || SyncService.progress?.phase?.running == true) return
        checkedLedger = true
        background({
            val known = store.syncedFingerprints()
            if (known.isEmpty()) return@background false
            val verified = api.verified(known)
            val missing = known.filter { it !in verified }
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

    override fun onRequestPermissionsResult(request: Int, permissions: Array<String>, results: IntArray) {
        if (request == 2) return SyncService.start(this).also { showSync() }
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

    private var updateSync: ((Progress) -> Unit)? = null

    /** Only runs while the sync screen is visible. */
    private fun tick() {
        main.removeCallbacksAndMessages(null)
        val p = SyncService.progress ?: return
        updateSync?.invoke(p)
        if (visible && p.phase.running) main.postDelayed(::tick, 300)
    }

    private fun offerDelete(p: Progress) {
        if (Build.VERSION.SDK_INT < 30) return
        val uris = synchronized(p.copied) { p.copied.take(2000) }
        // Android shows its own confirmation with previews before anything is deleted.
        startIntentSenderForResult(MediaStore.createDeleteRequest(contentResolver, uris).intentSender, 3, null, 0, 0, 0)
    }

    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        if (request == 3 && result == RESULT_OK) closeSync()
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
        root.removeAllViews()
        val key: Any
        val screen = when {
            SyncService.progress != null -> syncScreen(SyncService.progress!!).also { key = "sync" }
            link == Link.UNPAIRED -> pairScreen().also { key = "pair" }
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

    private fun tabScreen() = column(0) {
        addView(
            ScrollView(context).apply {
                isFillViewport = true
                isVerticalScrollBarEnabled = false
                addView(column(16) {
                    when (tab) {
                        Tab.BACKUP -> backup()
                        Tab.HISTORY -> history()
                        Tab.SETTINGS -> settings()
                    }
                })
            },
            LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f),
        )
        if (tab == Tab.BACKUP) addView(callToAction())
        addView(navigation())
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
                    status != null -> "${store.trust?.host} · ${platform(status.platform)} · ${status.latency} ms"
                    link == Link.CONNECTING -> "Connecting"
                    else -> "Out of reach. Check that LocalSync is running and both devices use the same Wi-Fi."
                },
                15, R.color.on_shell_soft,
            )
            if (status != null) text("${size(status.freeBytes)} free for backups", 15, R.color.on_shell, top = 12)
            if (link == Link.OFFLINE) button("Try again", top = 14) {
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

        if (library.onlySelected) {
            text("Android only shares the photos and videos you selected. Allow all of them for a full backup.", 15, R.color.ink_soft, top = 16)
            button("Change access", top = 8) { askForMedia() }
        }
    }

    private fun categoryRow(category: Category): View {
        val allowed = if (category == Category.CONTACT) library.canReadContacts else library.canReadMedia
        val on = store.flag(category.key, true)
        val count = counts[category]
        val color = category.color(this)
        return LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(84)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            addView(ImageView(context).apply {
                setImageResource(category.icon)
                val active = on && allowed
                imageTintList = ColorStateList.valueOf(if (active) getColor(if (resources.getBoolean(R.bool.light)) R.color.surface else R.color.ground) else color)
                background = rounded(if (active) color else Color.argb(40, Color.red(color), Color.green(color), Color.blue(color)), 14)
                setPadding(dp(12), dp(12), dp(12), dp(12))
            }, LinearLayout.LayoutParams(dp(48), dp(48)))
            addView(column(0) {
                text(category.label, 17, R.color.ink, bold = true)
                text(
                    when {
                        !allowed -> "Needs your permission"
                        count == null -> "Counting"
                        count.total == 0 -> "None on this phone"
                        count.fresh == 0 -> "All backed up"
                        else -> "%,d new · %s".format(count.fresh, size(count.bytes))
                    },
                    15, R.color.ink,
                )
                if (allowed && count != null && count.total > 0) {
                    val last = store.time("last_${category.key}")
                    text("%,d on this phone".format(count.total) + if (last > 0) " · synced ${ago(last)}" else "", 13, R.color.ink_soft)
                }
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginStart = dp(14); marginEnd = dp(8) })
            if (allowed) {
                withToggle(toggle(on, "Include ${category.label.lowercase()}") {
                    store.setFlag(category.key, it)
                    render()
                })
            } else {
                addView(makeButton("Allow", false) { if (category == Category.CONTACT) ask(Manifest.permission.READ_CONTACTS) else askForMedia() })
            }
        }
    }

    private fun callToAction() = column(16) {
        setBackgroundColor(getColor(R.color.surface))
        setPadding(dp(16), dp(12), dp(16), dp(4))
        val chosen = Category.entries.filter { store.flag(it.key, true) }.mapNotNull { c -> counts[c]?.takeIf { it.fresh > 0 }?.let { c to it } }
        val charging = getSystemService(BatteryManager::class.java).isCharging
        val blocked = when {
            link != Link.ONLINE -> "Connect to the same network as your PC"
            counts.isEmpty() -> "Reading your library"
            store.flag(Flag.CHARGING, false) && !charging -> "Plug in your phone, or turn off \"Only while charging\""
            chosen.isEmpty() -> "Nothing new in the selected categories"
            else -> null
        }
        addView(makeButton("Request sync on PC", true) { startSync() }.apply { isEnabled = blocked == null }, spaced(0))
        text(
            blocked ?: (list(chosen.map { (c, n) -> plural(n.fresh, c.one) }) + ", " + size(chosen.sumOf { it.second.bytes })),
            14, R.color.ink_soft, top = 6,
        ).gravity = Gravity.CENTER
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
                    "COMPLETED" -> R.color.primary
                    "DECLINED" -> R.color.bad
                    "INTERRUPTED" -> R.color.warn
                    else -> R.color.ink_soft
                }
                addView(label(h.status.lowercase().replaceFirstChar(Char::uppercase), 14, color, true))
            })
        }
    }

    private fun LinearLayout.settings() {
        text("Settings", 26, R.color.ink, bold = true, top = 8)
        group {
            setting("Screenshots and WhatsApp folders", "Include them in photos and videos.", Flag.EXTRAS)
            divider()
            setting("Only while charging", "Sync requests wait until the phone is plugged in.", Flag.CHARGING)
            if (Build.VERSION.SDK_INT >= 30) {
                divider()
                setting("Offer to delete originals", "After a backup you can free up space. Android asks you to confirm first.", Flag.OFFER_DELETE)
            }
        }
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

    private fun LinearLayout.setting(title: String, hint: String, flag: String) {
        addView(LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(14), 0, dp(14))
            addView(column(0) {
                text(title, 16, R.color.ink, bold = true)
                text(hint, 14, R.color.ink_soft, top = 2)
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(12) })
            withToggle(toggle(store.flag(flag, false), title) {
                store.setFlag(flag, it)
                if (flag == Flag.EXTRAS) recount()
            })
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
            val removable = if (p.phase == Phase.COMPLETED && Build.VERSION.SDK_INT >= 30 && store.flag(Flag.OFFER_DELETE, false)) p.copied.size.coerceAtMost(2000) else 0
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
