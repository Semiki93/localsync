import { Check, FileText, FileUp, FolderPlus, History, Images, Laptop, Music, Settings as Cog, Trash2, Upload, Users, WifiOff } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CATEGORIES, buildMosaic, sumTotals, type Category, type PcStatus } from '../../shared/protocol.ts'
import {
  CATEGORY, Dialog, Joint, Logo, Mosaic, Notice, Status, Switch, describeTotals, formatAgo, formatBytes, formatCount, formatLeft,
  formatTime, platformName, plural, useTab, type JointState,
} from '../ui.tsx'
import { Appearance } from '../Appearance.tsx'
import { ApiError, authed, authedPost, forgetPc, loadTrust, startPairing } from './api.ts'
import {
  EXTRA_FOLDER, HASH_KEY, askAccess, canPickFolders, cardsToItems, hasAccess, isBackedUp, loadSources, pickFolder, saveSources, scan, toItem,
  type LocalItem, type Source,
} from './library.ts'
import { all, get, keys, put } from './storage.ts'
import { Transfer, type Phase, type Progress } from './transfer.ts'
import { fromPicker, parseVcf, type Card, type PickedContact } from './vcard.ts'

interface Prefs {
  extras: boolean
  charging: boolean
  off: Category[]
}

interface PastSync {
  at: number
  status: 'completed' | 'declined' | 'cancelled' | 'interrupted'
  files: number
  bytes: number
  failed: number
  pcName: string
}

type Link = { state: 'connecting' | 'offline' | 'unpaired' | 'wrong-pc' } | { state: 'online'; pc: PcStatus; latency: number }

const DOCUMENTS = '.pdf,.txt,.md,.rtf,.csv,.doc,.docx,.odt,.xls,.xlsx,.ods,.ppt,.pptx,.odp,.epub,.zip,application/pdf,text/plain'

const contactPicker = (navigator as any).contacts as { select(p: string[], o: { multiple: boolean }): Promise<PickedContact[]> } | undefined

function useLink() {
  const [link, setLink] = useState<Link>({ state: 'connecting' })
  const refresh = useCallback(async () => {
    try {
      await authed('/status')
      const started = performance.now()
      const pc = await authed<PcStatus>('/status')
      setLink({ state: 'online', pc, latency: Math.max(1, Math.round(performance.now() - started)) })
    } catch (error) {
      const code = error instanceof ApiError ? error.code : ''
      setLink({ state: code === 'not_paired' ? 'unpaired' : code === 'wrong_pc' ? 'wrong-pc' : 'offline' })
    }
  }, [])
  useEffect(() => {
    loadTrust().then(refresh)
    const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), 8000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [refresh])
  return { link, refresh }
}

function useCharging() {
  const [charging, setCharging] = useState<boolean | null>(null)
  useEffect(() => {
    ;(navigator as any).getBattery?.().then((battery: any) => {
      const update = () => setCharging(battery.charging)
      update()
      battery.addEventListener('chargingchange', update)
    })
  }, [])
  return charging
}

/** Chrome refuses service workers when the certificate is not trusted, which tells us whether setup is done. */
function useInstall() {
  const [trusted, setTrusted] = useState(true)
  const [prompt, setPrompt] = useState<any>(null)
  useEffect(() => {
    navigator.serviceWorker?.register('/sw.js').catch(() => setTrusted(false))
    const keep = (e: Event) => {
      e.preventDefault()
      setPrompt(e)
    }
    addEventListener('beforeinstallprompt', keep)
    return () => removeEventListener('beforeinstallprompt', keep)
  }, [])
  return { trusted, prompt }
}

/** Older receivers refuse a request with a type of file they do not know. */
const OPTIONAL: Category[] = ['audio', 'document']

const TABS = ['backup', 'history', 'settings'] as const

export default function PhoneApp() {
  const tab = useTab(TABS)
  const { link, refresh } = useLink()
  const install = useInstall()
  const charging = useCharging()
  const [prefs, setPrefs] = useState<Prefs>({ extras: false, charging: false, off: [] })
  const [sources, setSources] = useState<Source[]>([])
  const [locked, setLocked] = useState<Source[]>([])
  const [folderItems, setFolderItems] = useState<LocalItem[]>([])
  const [pickedItems, setPickedItems] = useState<LocalItem[]>([])
  const [contactItems, setContactItems] = useState<LocalItem[]>([])
  const [synced, setSynced] = useState<Set<string>>(new Set())
  const [lastSynced, setLastSynced] = useState<Partial<Record<Category, number>>>({})
  const [scanning, setScanning] = useState<number | null>(null)
  const [history, setHistory] = useState<PastSync[]>([])
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState('')
  const transfer = useRef<Transfer | null>(null)
  const scanner = useRef<AbortController | null>(null)

  const rescan = useCallback(async (list: Source[]) => {
    scanner.current?.abort()
    const controller = new AbortController()
    scanner.current = controller
    const access = await Promise.all(list.map(hasAccess))
    setLocked(list.filter((_, i) => !access[i]))
    const open = list.filter((_, i) => access[i])
    setScanning(0)
    try {
      const found = await scan(open, (n) => !controller.signal.aborted && setScanning(n), controller.signal)
      if (!controller.signal.aborted) setFolderItems(found)
    } catch {
      if (!controller.signal.aborted) setError('A folder could not be read. Add it again in Settings.')
    } finally {
      if (!controller.signal.aborted) setScanning(null)
    }
  }, [])

  useEffect(() => {
    ;(async () => {
      const [savedPrefs, savedSources, ids, past, times, contacts] = await Promise.all([
        get<Prefs>('kv', 'prefs'),
        loadSources(),
        keys('synced'),
        all<PastSync>('history'),
        get<Partial<Record<Category, number>>>('kv', 'lastSynced'),
        get<{ cards: Card[]; at: number }>('kv', 'contacts'),
      ])
      if (savedPrefs) setPrefs(savedPrefs)
      setSources(savedSources)
      setSynced(new Set(ids as string[]))
      setHistory(past.sort((a, b) => b.at - a.at))
      if (times) setLastSynced(times)
      if (contacts) setContactItems(await cardsToItems(contacts.cards, contacts.at))
      if (savedSources.length) await rescan(savedSources)
    })()
    navigator.storage?.persist?.()
  }, [rescan])

  const items = useMemo(() => {
    const media = [...folderItems, ...pickedItems].filter((i) => prefs.extras || !EXTRA_FOLDER.test(i.path))
    return [...new Map([...media, ...contactItems].map((i) => [i.id + (i.sha256 ?? ''), i])).values()]
  }, [folderItems, pickedItems, contactItems, prefs.extras])

  // The PC knows best what it still has, so ask whenever the list changes or the connection returns.
  const online = link.state === 'online'
  const [features, setFeatures] = useState<readonly string[]>([])
  useEffect(() => {
    if (link.state === 'online') setFeatures(link.pc.features ?? [])
  }, [link])
  const driveMissing = online && link.pc.driveReady === false
  useEffect(() => {
    if (!online || !items.length) return
    let current = true
    authedPost<{ verified: string[]; unavailable?: string[] }>('/ledger/check', { ids: items.map((i) => i.id), partial: true })
      .then(({ verified, unavailable }) => {
        // Copies on a drive that is not connected cannot be checked now, so what is known about them stays.
        if (current) {
          setSynced((old) => new Set([...verified, ...(unavailable ?? []).filter((id) => old.has(id)), ...[...old].filter((id) => id.startsWith(HASH_KEY))]))
        }
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [online, items])

  const savePrefs = (next: Prefs) => {
    setPrefs(next)
    put('kv', 'prefs', next)
  }

  const attempt = async (work: () => Promise<void>) => {
    setError('')
    try {
      await work()
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return
      setError(e instanceof Error ? e.message : 'That did not work. Try again.')
    }
  }

  const addFolder = () => attempt(async () => {
    const next = await pickFolder()
    setSources(next)
    await rescan(next)
  })
  const unlock = () => attempt(async () => {
    for (const s of locked) await askAccess(s)
    await rescan(sources)
  })
  const removeSource = async (source: Source) => {
    const next = sources.filter((s) => s !== source)
    await saveSources(next)
    setSources(next)
    if (!next.length) setFolderItems([])
    await rescan(next)
  }
  const addFiles = (files: File[], other: Category | null = null) => attempt(async () => {
    setScanning(0)
    try {
      const added: LocalItem[] = []
      for (const file of files) {
        const item = await toItem(file, file.webkitRelativePath || `${other ? 'Documents' : 'Picked'}/${file.name}`, other)
        if (item) added.push(item)
        if (added.length % 10 === 0) setScanning(added.length)
      }
      setPickedItems((old) => [...old, ...added])
    } finally {
      setScanning(null)
    }
  })
  const saveContacts = async (cards: Card[]) => {
    if (!cards.length) throw new Error('No contacts were found.')
    const at = Date.now()
    await put('kv', 'contacts', { cards, at })
    setContactItems(await cardsToItems(cards, at))
  }
  const pickContacts = () => attempt(async () => {
    const picked = await contactPicker!.select(['name', 'tel', 'email', 'address'], { multiple: true })
    if (picked.length) await saveContacts(fromPicker(picked))
  })
  const importContacts = (file: File) => attempt(async () => saveContacts(parseVcf(await file.text())))

  const canSend = (category: Category) => !OPTIONAL.includes(category) || features.includes(category)
  const stats = CATEGORIES.filter(canSend).map((category) => {
    const own = items.filter((i) => i.category === category)
    const fresh = own.filter((i) => !isBackedUp(i, synced))
    return { category, total: own.length, fresh, bytes: fresh.reduce((n, i) => n + i.size, 0), on: !prefs.off.includes(category) }
  })
  const chosen = stats.filter((s) => s.on && s.fresh.length)
  // Two versions of a document can share a fingerprint. The second one goes with the next sync.
  const batch = [...new Map(chosen.flatMap((s) => (s.category === 'contact' ? contactItems : s.fresh)).map((i) => [i.id, i])).values()]
  const needsPower = prefs.charging && charging === false
  const canSync = online && !driveMissing && batch.length > 0 && scanning === null && !needsPower

  const start = async () => {
    if (!canSync || transfer.current) return
    const pcName = link.pc.pcName
    const run = new Transfer(batch, setProgress, (id) => setSynced((old) => new Set(old).add(id)))
    transfer.current = run
    setProgress(run.progress)
    const end = await run.run()
    transfer.current = null
    const past: PastSync = {
      at: Date.now(),
      status: end.phase as PastSync['status'],
      files: end.done.size,
      bytes: end.items.filter((i) => end.done.has(i.id)).reduce((n, i) => n + i.size, 0),
      failed: end.failed.length,
      pcName,
    }
    await put('history', String(past.at), past)
    setHistory((old) => [past, ...old])
    if (end.phase === 'completed') {
      const times = { ...lastSynced, ...Object.fromEntries(chosen.map((s) => [s.category, past.at])) }
      setLastSynced(times)
      await put('kv', 'lastSynced', times)
    }
    refresh()
  }

  if (link.state === 'connecting') return <main className="phone" aria-busy="true" />
  if (link.state === 'unpaired' || link.state === 'wrong-pc') {
    return <Pairing wrongPc={link.state === 'wrong-pc'} onPaired={refresh} />
  }

  const blocked = !online
    ? 'Connect to the same network as your PC'
    : driveMissing
      ? 'Connect the backup drive to your PC first'
      : scanning !== null
        ? 'Reading your files'
        : needsPower
          ? 'Plug in your phone, or turn off "Only while charging"'
          : !items.length
            ? 'Add photos, videos or contacts first'
            : !batch.length
              ? 'Nothing new in the selected categories'
              : ''

  return (
    <div className="phone">
      <main>
        {tab === 'backup' && (
          <>
            <section className="pc-card" data-online={online}>
              <div className="pc-head">
                {online ? <Laptop aria-hidden="true" /> : <WifiOff aria-hidden="true" />}
                <div>
                  <h1>{online ? link.pc.pcName : 'PC out of reach'}</h1>
                  <p>
                    {online
                      ? `${location.hostname} · ${platformName(link.pc.platform)} · ${link.latency} ms`
                      : `Trying ${location.hostname}. Check that LocalSync is running and both devices use the same Wi-Fi.`}
                  </p>
                </div>
              </div>
              {online && (
                <p className="pc-space">
                  {driveMissing ? 'The backup drive is not connected to the PC. Your backups are not lost.' : `${formatBytes(link.pc.freeBytes)} free for backups`}
                </p>
              )}
              {!online && (
                <button className="button on-dark" onClick={refresh}>
                  Try again
                </button>
              )}
            </section>

            {error && <Notice tone="bad">{error}</Notice>}
            {locked.length > 0 && (
              <Notice>
                <span>Android needs your permission to read {new Intl.ListFormat('en').format(locked.map((s) => s.name))} again.</span>
                <button className="button" onClick={unlock}>
                  Allow access
                </button>
              </Notice>
            )}

            <ul className="categories">
              {stats.filter((s) => s.total > 0 || !OPTIONAL.includes(s.category)).map(({ category, total, fresh, bytes, on }) => {
                const { label, icon: Icon } = CATEGORY[category]
                const isContact = category === 'contact'
                return (
                  <li key={category} data-category={category} data-on={on && total > 0}>
                    <label>
                      <span className="tile">
                        <Icon aria-hidden="true" />
                      </span>
                      <span className="category-text">
                        <b>{label}</b>
                        <span>
                          {!total ? 'None added yet' : fresh.length ? `${formatCount(fresh.length)} new · ${formatBytes(bytes)}` : 'All backed up'}
                        </span>
                        {total > 0 && (
                          <small>
                            {formatCount(total)} on this phone
                            {lastSynced[category] ? ` · synced ${formatAgo(lastSynced[category]!)}` : ''}
                          </small>
                        )}
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        className="switch"
                        aria-label={`Include ${label.toLowerCase()}`}
                        checked={on}
                        onChange={() => savePrefs({ ...prefs, off: on ? [...prefs.off, category] : prefs.off.filter((c) => c !== category) })}
                      />
                    </label>
                    {isContact && (
                      <div className="row">
                        {contactPicker && (
                          <button className="button" onClick={pickContacts}>
                            <Users aria-hidden="true" /> Choose contacts
                          </button>
                        )}
                        <FileButton accept=".vcf,text/vcard,text/x-vcard" onFiles={(f) => importContacts(f[0])}>
                          <FileUp aria-hidden="true" /> Import .vcf
                        </FileButton>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>

            <section className="add">
              <h2>{items.length ? 'Add more' : 'Choose what to back up'}</h2>
              <p className="muted">
                {canPickFolders
                  ? 'Add your DCIM folder once. LocalSync finds new photos and videos there each time you open it.'
                  : 'This browser cannot remember folders, so pick the files you want each time.'}
              </p>
              <div className="row">
                {canPickFolders && (
                  <button className="button" onClick={addFolder}>
                    <FolderPlus aria-hidden="true" /> Add folder
                  </button>
                )}
                <FileButton accept="image/*,video/*" multiple onFiles={(files) => addFiles(files)}>
                  <Images aria-hidden="true" /> Pick files
                </FileButton>
                {features.includes('audio') && (
                  <FileButton accept="audio/*" multiple onFiles={(files) => addFiles(files)}>
                    <Music aria-hidden="true" /> Pick audio
                  </FileButton>
                )}
                {features.includes('document') && (
                  <FileButton accept={DOCUMENTS} multiple onFiles={(files) => addFiles(files, 'document')}>
                    <FileText aria-hidden="true" /> Pick documents
                  </FileButton>
                )}
              </div>
            </section>
          </>
        )}

        {tab === 'history' && (
          <>
            <h1>History</h1>
            {!history.length && <p className="empty">Your syncs will be listed here, including declined and interrupted ones.</p>}
            <ul className="list">
              {history.map((h) => (
                <li key={h.at}>
                  <div>
                    <b>{h.files ? `${plural(h.files, 'file')}, ${formatBytes(h.bytes)}` : 'No files copied'}</b>
                    <small>
                      {formatTime(h.at)} · {h.pcName}
                      {h.failed ? ` · ${plural(h.failed, 'file')} failed` : ''}
                    </small>
                  </div>
                  <Status status={h.status} />
                </li>
              ))}
            </ul>
          </>
        )}

        {tab === 'settings' && (
          <PhoneSettings
            prefs={prefs}
            savePrefs={savePrefs}
            sources={sources}
            removeSource={removeSource}
            chargingKnown={charging !== null}
            install={install}
            onForget={async () => {
              await forgetPc()
              setSynced(new Set())
              await refresh()
            }}
          />
        )}
      </main>

      <footer className="dock">
        {tab === 'backup' && (
          <div className="cta">
            <button className="button primary large" disabled={!canSync} onClick={start} aria-describedby="cta-note">
              <Upload aria-hidden="true" /> Request sync on PC
            </button>
            <p id="cta-note">
              {blocked || `${describeTotals(sumTotals(chosen.flatMap((s) => s.fresh)))}, ${formatBytes(chosen.reduce((n, s) => n + s.bytes, 0))}`}
              {scanning ? ` (${formatCount(scanning)} found)` : ''}
            </p>
          </div>
        )}
        <nav aria-label="Main">
          {([['backup', 'Backup', Upload], ['history', 'History', History], ['settings', 'Settings', Cog]] as const).map(([id, label, Icon]) => (
            <a key={id} href={`#${id}`} aria-current={tab === id ? 'page' : undefined}>
              <span className="nav-icon">
                <Icon aria-hidden="true" />
              </span>
              {label}
            </a>
          ))}
        </nav>
      </footer>

      <Dialog open={!!progress} className="sheet" label="Sync progress" onClose={() => !transfer.current && setProgress(null)}>
        {progress && <SyncSheet progress={progress} onCancel={() => transfer.current?.cancel()} onClose={() => setProgress(null)} />}
      </Dialog>
    </div>
  )
}

function FileButton({ accept, multiple, onFiles, children }: {
  accept: string
  multiple?: boolean
  onFiles: (files: File[]) => void
  children: React.ReactNode
}) {
  return (
    <label className="button">
      {children}
      <input
        type="file"
        className="visually-hidden"
        accept={accept}
        multiple={multiple}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    </label>
  )
}

const PHASES: Record<Phase, { title: string; joint: JointState }> = {
  asking: { title: 'Preparing the request', joint: 'asking' },
  waiting: { title: 'Accept the sync on your PC', joint: 'asking' },
  copying: { title: 'Copying to your PC', joint: 'joined' },
  verifying: { title: 'Verifying checksums', joint: 'joined' },
  completed: { title: 'Backup complete', joint: 'joined' },
  declined: { title: 'Declined on the PC', joint: 'broken' },
  cancelled: { title: 'Sync cancelled', joint: 'broken' },
  interrupted: { title: 'Sync interrupted', joint: 'broken' },
}

function SyncSheet({ progress: p, onCancel, onClose }: { progress: Progress; onCancel: () => void; onClose: () => void }) {
  const { title, joint } = PHASES[p.phase]
  const running = ['asking', 'waiting', 'copying', 'verifying'].includes(p.phase)
  const moving = p.phase === 'copying' || p.phase === 'verifying'
  const percent = p.bytesTotal ? Math.floor((p.bytesDone / p.bytesTotal) * 100) : 100
  const steps = ['Approval', 'Copying', 'Verifying', 'Complete']
  const at = { asking: 0, waiting: 0, copying: 1, verifying: 2, completed: 4 }[p.phase as string] ?? -1
  const cells = useMemo(() => buildMosaic(p.items, (id) => p.done.has(id), p.current?.id ?? null), [p.items, p.done, p.current])

  return (
    <div className="sync-sheet" data-phase={p.phase}>
      {at >= 0 && (
        <ol className="phases">
          {steps.map((s, i) => (
            <li key={s} data-state={i < at ? 'done' : i === at ? 'now' : 'next'} aria-current={i === at ? 'step' : undefined}>
              {s}
            </li>
          ))}
        </ol>
      )}
      <Joint state={joint} />
      <h1 aria-live="polite">{p.reconnecting ? 'Reconnecting to your PC' : title}</h1>

      {(p.phase === 'asking' || p.phase === 'waiting') && (
        <p className="muted">Nothing is copied until someone at the PC accepts. {plural(p.items.length, 'item')} in this request.</p>
      )}
      {moving && (
        <>
          <p className="percent">
            {percent}
            <small>%</small>
          </p>
          <Mosaic cells={cells} label={`${p.done.size} of ${p.items.length} files verified`} />
          <progress className="visually-hidden" max={100} value={percent} />
          <p className="current">{p.current?.name ?? 'Finishing up'}</p>
          <dl className="facts">
            <div>
              <dt>Speed</dt>
              <dd>{p.speed ? `${(p.speed / 1e6).toFixed(1)} MB/s` : p.reconnecting ? 'Paused' : 'Measuring'}</dd>
            </div>
            <div>
              <dt>Copied</dt>
              <dd>
                {formatBytes(p.bytesDone)} of {formatBytes(p.bytesTotal)}
              </dd>
            </div>
            <div>
              <dt>Verified</dt>
              <dd>
                {formatCount(p.done.size)} of {formatCount(p.items.length)}
              </dd>
            </div>
          </dl>
          <p className="muted">{p.speed ? formatLeft((p.bytesTotal - p.bytesDone) / p.speed) : 'Keep this screen open while files are copied.'}</p>
        </>
      )}
      {!running && (
        <>
          {p.phase === 'completed' ? (
            <p>
              {p.done.size
                ? `Your PC confirmed ${plural(p.done.size, 'file')} (${describeTotals(sumTotals(p.items.filter((i) => p.done.has(i.id))))}).`
                : 'Your PC already had everything.'}
            </p>
          ) : (
            <p>{p.message || (p.phase === 'declined' ? 'No files were copied. You can ask again when someone is at the PC.' : 'Files that were already verified stay on the PC.')}</p>
          )}
          {p.failed.length > 0 && (
            <Notice tone="bad">
              {plural(p.failed.length, 'file')} could not be copied: {p.failed.slice(0, 3).join(', ')}
              {p.failed.length > 3 ? ' and more' : ''}. Request the sync again to retry.
            </Notice>
          )}
        </>
      )}

      <div className="sheet-actions">
        {running ? (
          <button className="button large" onClick={onCancel}>
            Cancel sync
          </button>
        ) : (
          <button className="button primary large" onClick={onClose} autoFocus>
            Done
          </button>
        )}
      </div>
    </div>
  )
}

function Pairing({ wrongPc, onPaired }: { wrongPc: boolean; onPaired: () => void }) {
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    ;(navigator as any).userAgentData?.getHighEntropyValues?.(['model']).then((v: { model?: string }) => setName((n) => n || v.model || 'Android phone'))
    return () => {
      live.current = false
    }
  }, [])

  const pair = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const pairing = await startPairing(name.trim() || 'Android phone')
      setCode(pairing.code)
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000))
        if (!live.current) return
        const { status } = await pairing.poll()
        if (status === 'rejected') throw new Error('The PC rejected this phone.')
        if (status === 'approved') break
      }
      await pairing.finish()
      onPaired()
    } catch (e) {
      setCode('')
      setError(e instanceof TypeError ? 'The PC did not answer. Check that LocalSync is running.' : e instanceof Error ? e.message : 'Pairing failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="pairing">
      <header className="brand">
        <Logo />
        LocalSync
      </header>
      <div className="radar" data-found={!!code}>
        <Joint state={code ? 'asking' : 'apart'} />
      </div>
      {code ? (
        <>
          <h1>Compare this code with your PC</h1>
          <p className="code" aria-label={code.split('').join(' ')}>
            <span>{code.slice(0, 3)}</span>
            <span>{code.slice(3)}</span>
          </p>
          <p>If both screens show the same code, choose Codes match on the PC. If not, choose Reject.</p>
        </>
      ) : (
        <form onSubmit={pair}>
          <h1>Pair with your PC</h1>
          <p>
            This is the web version. <a href="/get">Get the Android app</a> to copy your whole gallery in the background.
          </p>
          <p>Photos, videos and contacts go straight to this computer over your own network.</p>
          {wrongPc && <Notice tone="bad">This PC is not the one you paired with. Only continue if you reinstalled LocalSync there.</Notice>}
          <label className="field">
            Name of this phone
            <input value={name} maxLength={40} required onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </label>
          {error && <Notice tone="bad">{error}</Notice>}
          <button className="button primary large" disabled={busy}>
            {busy ? 'Contacting PC' : 'Show pairing code'}
          </button>
        </form>
      )}
    </main>
  )
}

function PhoneSettings({ prefs, savePrefs, sources, removeSource, chargingKnown, install, onForget }: {
  prefs: Prefs
  savePrefs: (p: Prefs) => void
  sources: Source[]
  removeSource: (s: Source) => void
  chargingKnown: boolean
  install: ReturnType<typeof useInstall>
  onForget: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      <h1>Settings</h1>
      <section className="group">
        <Switch
          label="Screenshots and WhatsApp folders"
          hint="Include them when they are inside a folder you added."
          checked={prefs.extras}
          onChange={(extras) => savePrefs({ ...prefs, extras })}
        />
        <Switch
          label="Only while charging"
          hint={chargingKnown ? 'Sync requests wait until the phone is plugged in.' : 'This browser does not share the battery state.'}
          checked={prefs.charging && chargingKnown}
          disabled={!chargingKnown}
          onChange={(charging) => savePrefs({ ...prefs, charging })}
        />
      </section>

      <Appearance />

      <section className="group">
        <h2>Folders</h2>
        {!sources.length && <p className="muted">No folders added. You can add one on the Backup tab.</p>}
        <ul className="list">
          {sources.map((s) => (
            <li key={s.name}>
              <b>{s.name}</b>
              <button className="button icon" aria-label={`Remove folder ${s.name}`} onClick={() => removeSource(s)}>
                <Trash2 aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="group">
        <h2>App</h2>
        {install.trusted ? (
          install.prompt ? (
            <button className="button" onClick={() => install.prompt.prompt()}>
              Install on this phone
            </button>
          ) : (
            <p className="muted with-icon">
              <Check aria-hidden="true" /> The connection certificate is trusted.
            </p>
          )
        ) : (
          <>
            <p className="muted">Install the certificate from your PC to remove the browser warning and add the app to your home screen.</p>
            <a className="button" href={`http://${location.host}/`}>
              Set up certificate
            </a>
          </>
        )}
      </section>

      <section className="group">
        <h2>Pairing</h2>
        <p className="muted">Unpairing keeps every backup on the PC. To block this phone completely, revoke it on the PC too.</p>
        {confirming ? (
          <div className="row">
            <button className="button danger" onClick={onForget}>
              Unpair PC
            </button>
            <button className="button" onClick={() => setConfirming(false)}>
              Keep pairing
            </button>
          </div>
        ) : (
          <button className="button" onClick={() => setConfirming(true)}>
            Unpair this PC
          </button>
        )}
      </section>
    </>
  )
}
