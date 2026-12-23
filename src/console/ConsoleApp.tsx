import {
  Bell, Check, ChevronLeft, ChevronRight, Copy, Download, Folder, FolderOpen, LayoutDashboard, ListChecks, QrCode, Search,
  Settings as Cog, ShieldCheck, Smartphone, TriangleAlert,
} from 'lucide-react'
import QRCode from 'qrcode'
import { useEffect, useRef, useState } from 'react'
import {
  CATEGORIES, SPACE_BUFFER, type Category, type ConsoleState, type FolderTemplate, type LedgerRow, type ManifestItem, type RestoreView, type Settings,
  type SyncView,
} from '../../shared/protocol.ts'
import { Appearance } from '../Appearance.tsx'
import {
  CATEGORY, Dialog, Joint, Logo, Mosaic, Notice, Status, Switch, describeTotals, formatAgo, formatBytes, formatCount, formatLeft,
  formatTime, plural, useTab,
} from '../ui.tsx'

async function admin<T = unknown>(path: string, method = 'POST', body?: unknown): Promise<T> {
  const response = await fetch(`/admin${path}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.message ?? 'LocalSync did not answer. Check that it is still running.')
  return result
}

function useConsoleState() {
  const [state, setState] = useState<ConsoleState | null>(null)
  const [connected, setConnected] = useState(true)
  useEffect(() => {
    const events = new EventSource('/admin/events')
    events.onmessage = (e) => {
      setState(JSON.parse(e.data))
      setConnected(true)
    }
    events.onerror = () => setConnected(false)
    return () => events.close()
  }, [])
  return { state, connected }
}

/** Raises a system notification for anything that needs an answer while the window is in the background. */
function useAlerts(state: ConsoleState | null) {
  const known = useRef(new Set<string>())
  useEffect(() => {
    if (!state) return
    const open = [
      ...state.pairing.map((p) => ({ id: p.id, title: `${p.name} wants to pair`, body: `Compare the code ${p.code}` })),
      ...state.syncs
        .filter((s) => s.status === 'waiting')
        .map((s) => ({ id: s.id, title: `${s.deviceName} wants to back up`, body: `${describeTotals(s.totals)}, ${formatBytes(s.bytesNeeded)}` })),
      ...state.restores.map((r) => ({ id: r.id, title: `${r.deviceName} wants to restore contacts`, body: 'Choose a backup to send' })),
    ]
    document.title = open.length ? `(${open.length}) LocalSync` : 'LocalSync'
    if (open.length) (navigator as any).setAppBadge?.(open.length).catch(() => {})
    else (navigator as any).clearAppBadge?.().catch(() => {})
    for (const alert of open) {
      if (known.current.has(alert.id)) continue
      known.current.add(alert.id)
      if (window.Notification?.permission !== 'granted' || document.hasFocus()) continue
      navigator.serviceWorker?.ready.then((r) =>
        r.showNotification(alert.title, { body: alert.body, tag: alert.id, icon: '/icon-192.png', requireInteraction: true }),
      )
    }
  }, [state])
}

const TABS = ['overview', 'activity', 'devices', 'settings'] as const
const NAV = [
  ['overview', 'Overview', LayoutDashboard],
  ['activity', 'Activity', ListChecks],
  ['devices', 'Devices', Smartphone],
  ['settings', 'Settings', Cog],
] as const

export default function ConsoleApp() {
  const tab = useTab(TABS)
  const { state, connected } = useConsoleState()
  useAlerts(state)
  useEffect(() => {
    navigator.serviceWorker?.register('/sw.js').catch(() => {})
  }, [])

  // Finished syncs stay visible for a moment, but only where they do not get in the way.
  const live = (state?.syncs ?? []).filter((s) => tab === 'overview' || ['waiting', 'accepted', 'transferring'].includes(s.status))
  return (
    <div className="console">
      <aside className="rail">
        <div className="brand">
          <Logo />
          LocalSync
        </div>
        <nav aria-label="Main">
          {NAV.map(([id, label, Icon]) => (
            <a key={id} href={`#${id}`} aria-current={tab === id ? 'page' : undefined}>
              <Icon aria-hidden="true" />
              <span>{label}</span>
            </a>
          ))}
        </nav>
        {state && (
          <p className="rail-foot">
            <b>{state.pcName}</b>
            <span>{state.addresses.length ? `Ready at ${state.addresses[0]}` : 'No home network found'}</span>
          </p>
        )}
      </aside>

      <main>
        {!connected && <Notice tone="bad">LocalSync has stopped on this PC. Start it again to receive backups.</Notice>}
        {state ? (
          <>
            {state.pairing.map((p) => (
              <PairRequest key={p.id} request={p} />
            ))}
            {state.restores.map((r) => (
              <RestoreRequest key={r.id} request={r} />
            ))}
            {live.map((s) => (s.status === 'waiting' ? <SyncRequest key={s.id} sync={s} /> : <SyncProgress key={s.id} sync={s} />))}
            {tab === 'overview' && <Overview state={state} busy={live.length + state.pairing.length + state.restores.length > 0} />}
            {tab === 'activity' && <Activity state={state} />}
            {tab === 'devices' && <DevicesView state={state} />}
            {tab === 'settings' && <SettingsView state={state} />}
          </>
        ) : (
          connected && <div className="skeleton" aria-busy="true" aria-label="Loading" />
        )}
      </main>
    </div>
  )
}

function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, act }
}

function PairRequest({ request }: { request: ConsoleState['pairing'][number] }) {
  const { busy, error, act } = useAction()
  return (
    <section className="request" aria-label="Pairing request">
      <Joint state="asking" />
      <div className="request-body">
        <h1>{request.name} wants to pair</h1>
        <p className="code" aria-label={request.code.split('').join(' ')}>
          <span>{request.code.slice(0, 3)}</span>
          <span>{request.code.slice(3)}</span>
        </p>
        <p>Check that the phone shows the same code. The request comes from {request.address.replace('::ffff:', '')}.</p>
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="row">
          <button className="button primary large" disabled={busy} onClick={() => act(() => admin(`/pairing/${request.id}/approve`))}>
            <Check aria-hidden="true" /> Codes match
          </button>
          <button className="button large" disabled={busy} onClick={() => act(() => admin(`/pairing/${request.id}/reject`))}>
            Reject
          </button>
        </div>
      </div>
    </section>
  )
}

function RestoreRequest({ request }: { request: RestoreView }) {
  const { busy, error, act } = useAction()
  const [backup, setBackup] = useState(request.backups[0].id)
  return (
    <section className="request" aria-label="Contact restore request">
      <Joint state="asking" />
      <div className="request-body">
        <h1>{request.deviceName} wants to restore contacts</h1>
        <p>Choose the backup to send. Contacts that are already on the phone are kept and not added twice.</p>
        <label className="field">
          Contact backup
          <select value={backup} onChange={(e) => setBackup(e.target.value)}>
            {request.backups.map((b) => (
              <option key={b.id} value={b.id}>
                {b.deviceName}, {formatTime(b.savedAt)}, {plural(b.count, 'contact')}
              </option>
            ))}
          </select>
        </label>
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="row">
          <button className="button primary large" disabled={busy} onClick={() => act(() => admin(`/restores/${request.id}/approve`, 'POST', { backup }))}>
            <Check aria-hidden="true" /> Send contacts
          </button>
          <button className="button large" disabled={busy} onClick={() => act(() => admin(`/restores/${request.id}/decline`))}>
            Decline
          </button>
        </div>
      </div>
    </section>
  )
}

function SyncRequest({ sync }: { sync: SyncView }) {
  const { busy, error, act } = useAction()
  const [items, setItems] = useState<(ManifestItem & { needed: boolean })[] | null>(null)
  const after = sync.freeBytes - sync.bytesNeeded
  const share = Math.min(100, (sync.bytesNeeded / Math.max(1, sync.freeBytes)) * 100)
  return (
    <section className="request" aria-label="Sync request">
      <Joint state="asking" />
      <div className="request-body">
        <h1>
          {sync.deviceName} wants to back up {describeTotals(sync.totals)}
        </h1>
        <div className="space">
          <div className="space-bar" aria-hidden="true">
            <i style={{ width: `${Math.max(share, 1)}%` }} data-over={!sync.canAccept || undefined} />
          </div>
          <p>
            <b>{formatBytes(sync.bytesNeeded)}</b> to copy.{' '}
            {sync.canAccept ? `${formatBytes(after)} stays free on this drive.` : `${formatBytes(sync.freeBytes)} is free on this drive.`}
            {sync.alreadyOnPc > 0 && ` ${plural(sync.alreadyOnPc, 'item')} already on this PC will be skipped.`}
          </p>
        </div>
        {!sync.canAccept && (
          <Notice tone="bad">
            <TriangleAlert aria-hidden="true" />
            Free up {formatBytes(sync.bytesNeeded + SPACE_BUFFER - sync.freeBytes)} or choose another drive in Settings, then ask for the sync again.
            LocalSync keeps {formatBytes(SPACE_BUFFER)} in reserve.
          </Notice>
        )}
        {sync.previews.length > 0 && (
          <ul className="previews" aria-label="Previews of incoming photos">
            {sync.previews.map((p) => (
              <li key={p.id}>
                <img src={p.image} alt={p.name} title={p.name} width={64} height={64} />
              </li>
            ))}
          </ul>
        )}
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="row">
          <button className="button primary large" disabled={busy || !sync.canAccept} onClick={() => act(() => admin(`/syncs/${sync.id}/accept`))}>
            <Check aria-hidden="true" /> Accept sync
          </button>
          <button className="button large" disabled={busy} onClick={() => act(() => admin(`/syncs/${sync.id}/decline`))}>
            Decline
          </button>
          <button
            className="button large plain"
            aria-expanded={!!items}
            onClick={() => (items ? setItems(null) : act(async () => setItems(await admin(`/syncs/${sync.id}/items`, 'GET'))))}
          >
            {items ? 'Hide items' : 'View items'}
          </button>
        </div>
        {items && (
          <div className="table-wrap short">
            <table>
              <thead>
                <tr>
                  <th>File on the phone</th>
                  <th>Type</th>
                  <th className="num">Size</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <td className="path" title={i.path}>{i.path}</td>
                    <td>{CATEGORY[i.category].label}</td>
                    <td className="num">{formatBytes(i.size)}</td>
                    <td>{i.needed ? 'Copy' : 'Skip, already here'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {sync.itemCount > items.length && <p className="muted">Showing the first {formatCount(items.length)} of {formatCount(sync.itemCount)}.</p>}
          </div>
        )}
      </div>
    </section>
  )
}

function SyncProgress({ sync }: { sync: SyncView }) {
  const { busy, error, act } = useAction()
  const running = sync.status === 'accepted' || sync.status === 'transferring'
  const percent = sync.bytesNeeded ? Math.floor((sync.bytesDone / sync.bytesNeeded) * 100) : 100
  const titles: Partial<Record<SyncView['status'], string>> = {
    accepted: `Waiting for ${sync.deviceName} to start`,
    transferring: `Receiving from ${sync.deviceName}`,
    completed: `${sync.deviceName} is backed up`,
    declined: `Request from ${sync.deviceName} declined`,
    cancelled: `Sync with ${sync.deviceName} cancelled`,
    interrupted: `Sync with ${sync.deviceName} was interrupted`,
  }
  return (
    <section className="request" data-status={sync.status} aria-label="Sync progress">
      <Joint state={running || sync.status === 'completed' ? 'joined' : 'broken'} />
      <div className="request-body">
        <h1>{titles[sync.status]}</h1>
        {sync.status !== 'declined' && (
          <>
            <Mosaic cells={sync.mosaic} label={`${sync.filesDone} of ${sync.filesNeeded} files verified`} />
            <dl className="facts">
              <div>
                <dt>Verified</dt>
                <dd>{formatCount(sync.filesDone)} of {formatCount(sync.filesNeeded)}</dd>
              </div>
              <div>
                <dt>Copied</dt>
                <dd>{formatBytes(sync.bytesDone)} of {formatBytes(sync.bytesNeeded)}</dd>
              </div>
              {running && (
                <div>
                  <dt>Speed</dt>
                  <dd>{sync.speed ? `${(sync.speed / 1e6).toFixed(1)} MB/s` : 'Waiting for data'}</dd>
                </div>
              )}
            </dl>
          </>
        )}
        {error && <Notice tone="bad">{error}</Notice>}
        {running && (
          <div className="row">
            <button className="button" disabled={busy} onClick={() => act(() => admin(`/syncs/${sync.id}/cancel`))}>
              Stop sync
            </button>
            <p className="muted current">
              {percent}%{sync.speed > 0 && ` · ${formatLeft((sync.bytesNeeded - sync.bytesDone) / sync.speed)}`}
              {sync.current && ` · ${sync.current}`}
            </p>
          </div>
        )}
      </div>
    </section>
  )
}

function ConnectCode({ state }: { state: ConsoleState }) {
  const [address, setAddress] = useState(state.addresses[0])
  const chosen = state.addresses.includes(address) ? address : state.addresses[0]
  const url = `http://${chosen}:${state.port}/get`
  const [image, setImage] = useState('')
  useEffect(() => {
    QRCode.toDataURL(url, { margin: 1, width: 416, color: { dark: '#0b2b26', light: '#ffffff' } }).then(setImage)
  }, [url])
  if (!chosen) return <Notice>Connect this PC to your home Wi-Fi or Ethernet. The code appears as soon as a private network is found.</Notice>
  return (
    <div className="connect">
      {image && <img src={image} width={208} height={208} alt={`QR code for ${url}`} />}
      <div>
        <ol className="steps compact">
          <li>Join the same Wi-Fi as this PC on your phone.</li>
          <li>Scan the code with the phone camera and open it in Chrome.</li>
          <li>Compare the six-digit code on both screens.</li>
        </ol>
        <p className="address">
          <code>{url}</code>
          <CopyButton text={url} label="Copy address" />
        </p>
        {state.addresses.length > 1 && (
          <label className="field inline">
            Network
            <select value={chosen} onChange={(e) => setAddress(e.target.value)}>
              {state.addresses.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  )
}

/** Shown wherever a phone is about to connect, because a blocked port looks like a page that never loads. */
function FirewallFix({ state }: { state: ConsoleState }) {
  const { busy, error, act } = useAction()
  const f = state.firewall
  if (!f || f.open) return null
  return (
    <Notice tone="warn">
      <TriangleAlert aria-hidden="true" />
      <span>
        <b>Windows Firewall is blocking phones.</b>{' '}
        {f.blocked
          ? 'A rule in Windows blocks the program that runs LocalSync (Node.js). Open "Allow an app through Windows Firewall" and allow Node.js for this network.'
          : f.isPublic
            ? `Windows treats "${f.network}" as a public network. You can open port ${state.port} to devices on the same network. They still cannot copy anything until you approve them here.`
            : `Open port ${state.port} to devices on "${f.network}" so your phone can connect.`}
        {error && <span className="notice-error" role="alert">{error}</span>}
      </span>
      {!f.blocked && (
        <button className="button" disabled={busy} onClick={() => act(() => admin('/firewall'))}>
          <ShieldCheck aria-hidden="true" /> {busy ? 'Waiting for Windows' : 'Allow phones'}
        </button>
      )}
    </Notice>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      className="button icon"
      aria-label={copied ? 'Copied' : label}
      title={label}
      onClick={async () => {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </button>
  )
}

function Overview({ state, busy }: { state: ConsoleState; busy: boolean }) {
  const [showCode, setShowCode] = useState(false)
  const [permission, setPermission] = useState(window.Notification?.permission)
  const paired = state.devices.length > 0
  const total = CATEGORIES.reduce((n, c) => n + state.library[c].bytes, 0)
  const used = state.disk.total - state.disk.free
  return (
    <>
      <FirewallFix state={state} />
      {!busy && (
        <section className="ready">
          <div className="ready-head">
            <div>
              <h1>{paired ? 'Ready for a backup' : 'Connect your phone'}</h1>
              {paired && <p>Open LocalSync on your phone and request a sync. You accept it here.</p>}
            </div>
            {paired && (
              <button className="button" aria-expanded={showCode} onClick={() => setShowCode(!showCode)}>
                <QrCode aria-hidden="true" /> {showCode ? 'Hide code' : 'Connect a phone'}
              </button>
            )}
          </div>
          {(!paired || showCode) && <ConnectCode state={state} />}
        </section>
      )}

      {permission === 'default' && (
        <Notice tone="good">
          <Bell aria-hidden="true" />
          <span>Get a notification when a phone asks for a sync and this window is in the background.</span>
          <button className="button" onClick={async () => setPermission(await Notification.requestPermission())}>
            Turn on
          </button>
        </Notice>
      )}

      <div className="columns">
        <section>
          <h2>Recent syncs</h2>
          {!state.sessions.length && <p className="empty">Finished, declined and interrupted syncs will be listed here.</p>}
          <ul className="list">
            {state.sessions.slice(0, 8).map((s) => (
              <li key={s.id}>
                <div>
                  <b>{s.deviceName}</b>
                  <small>
                    {s.files ? `${plural(s.files, 'file')}, ${formatBytes(s.bytes)}` : 'No files copied'}
                    {s.skipped > 0 && ` · ${formatCount(s.skipped)} skipped, already on PC`}
                    {s.failed > 0 && ` · ${formatCount(s.failed)} not copied`}
                  </small>
                </div>
                <div className="end">
                  <Status status={s.status} />
                  <small>{formatAgo(s.startedAt)}</small>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section>
          <h2>On this PC</h2>
          <div className="stack-bar" aria-hidden="true">
            {CATEGORIES.map((c) => state.library[c].bytes > 0 && <i key={c} data-category={c} style={{ flexGrow: state.library[c].bytes / total }} />)}
          </div>
          <table className="plain-table">
            <tbody>
              {CATEGORIES.map((c) => (
                <tr key={c}>
                  <th scope="row">
                    <i className="dot" data-category={c} /> {CATEGORY[c].label}
                  </th>
                  <td className="num">{formatCount(state.library[c].count)}</td>
                  <td className="num">{formatBytes(state.library[c].bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Backup drive</h3>
          <div className="space-bar" aria-hidden="true">
            <i style={{ width: `${state.disk.total ? (used / state.disk.total) * 100 : 0}%` }} />
          </div>
          <p className="muted">
            {formatBytes(state.disk.free)} free of {formatBytes(state.disk.total)}
          </p>
          <p className="muted path">{state.settings.root}</p>
        </section>
      </div>
    </>
  )
}

const FILE_STATUS = {
  verified: { label: 'Verified', tone: 'good' },
  failed: { label: 'Failed', tone: 'bad' },
  deleted_on_pc: { label: 'Missing on PC', tone: 'warn' },
} as const

function Activity({ state }: { state: ConsoleState }) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [status, setStatus] = useState('')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<{ total: number; rows: LedgerRow[] } | null>(null)
  const [checking, setChecking] = useState<number | null>(null)
  const [error, setError] = useState('')
  const count = CATEGORIES.reduce((n, c) => n + state.library[c].count, 0)

  useEffect(() => {
    let current = true
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query, category, status, offset: String(offset) })
        const result = await admin<typeof page>(`/files?${params}`, 'GET')
        if (current) setPage(result)
      } catch (e) {
        if (current) setError((e as Error).message)
      }
    }, 150)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, category, status, offset, count])

  const filter = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value)
    setOffset(0)
  }
  const verify = async (row: LedgerRow) => {
    setChecking(row.id)
    setError('')
    try {
      const result = await admin<{ status: LedgerRow['status'] }>(`/files/${row.id}/verify`)
      setPage((p) => p && { ...p, rows: p.rows.map((r) => (r.id === row.id ? { ...r, status: result.status } : r)) })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setChecking(null)
    }
  }
  const filtered = query || category || status

  return (
    <>
      <div className="page-head">
        <h1>Activity</h1>
        <div className="row">
          <a className="button" href="/admin/export.csv" download>
            <Download aria-hidden="true" /> Export CSV
          </a>
          <a className="button" href="/admin/export.json" download>
            <Download aria-hidden="true" /> Export JSON
          </a>
        </div>
      </div>
      <div className="filters">
        <label className="search">
          <Search aria-hidden="true" />
          <span className="visually-hidden">Search files</span>
          <input type="search" placeholder="File name or SHA-256" value={query} onChange={filter(setQuery)} />
        </label>
        <select aria-label="Type" value={category} onChange={filter(setCategory)}>
          <option value="">All types</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>{CATEGORY[c].label}</option>
          ))}
        </select>
        <select aria-label="Status" value={status} onChange={filter(setStatus)}>
          <option value="">Any status</option>
          {Object.entries(FILE_STATUS).map(([id, s]) => (
            <option key={id} value={id}>{s.label}</option>
          ))}
        </select>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {page && !page.rows.length && (
        <p className="empty">{filtered ? 'No files match these filters.' : 'Every copied file will be listed here with its checksum.'}</p>
      )}
      {page && page.rows.length > 0 && (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>File on this PC</th>
                  <th>Phone</th>
                  <th className="num">Size</th>
                  <th>Copied</th>
                  <th>SHA-256</th>
                  <th>Status</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {page.rows.map((r) => (
                  <tr key={r.id}>
                    <td className="path" title={r.relativePath ?? r.originalPath}>
                      <i className="dot" data-category={r.category} title={CATEGORY[r.category].label} /> {r.relativePath ?? r.originalPath}
                    </td>
                    <td>{r.deviceName}</td>
                    <td className="num">{formatBytes(r.size)}</td>
                    <td>{formatTime(r.syncedAt)}</td>
                    <td>
                      <code title={r.sha256}>{r.sha256.slice(0, 10)}</code>
                    </td>
                    <td>
                      <span className="status" data-tone={FILE_STATUS[r.status].tone}>{FILE_STATUS[r.status].label}</span>
                    </td>
                    <td className="actions">
                      {r.relativePath && (
                        <>
                          <button
                            className="button icon"
                            disabled={checking !== null}
                            data-busy={checking === r.id || undefined}
                            aria-label={`Check ${r.relativePath} again`}
                            title="Check the file again"
                            onClick={() => verify(r)}
                          >
                            <ShieldCheck aria-hidden="true" />
                          </button>
                          <button
                            className="button icon"
                            aria-label={`Open the folder of ${r.relativePath}`}
                            title="Open folder"
                            onClick={() => admin(`/files/${r.id}/reveal`).catch((e) => setError(e.message))}
                          >
                            <FolderOpen aria-hidden="true" />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span>
              {formatCount(offset + 1)} to {formatCount(offset + page.rows.length)} of {formatCount(page.total)}
            </span>
            <button className="button icon" aria-label="Previous page" disabled={!offset} onClick={() => setOffset(offset - 50)}>
              <ChevronLeft aria-hidden="true" />
            </button>
            <button className="button icon" aria-label="Next page" disabled={offset + 50 >= page.total} onClick={() => setOffset(offset + 50)}>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        </>
      )}
    </>
  )
}

function DevicesView({ state }: { state: ConsoleState }) {
  const [confirming, setConfirming] = useState('')
  const { busy, error, act } = useAction()
  return (
    <>
      <div className="page-head">
        <h1>Devices</h1>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      <ul className="list roomy">
        {state.devices.map((d) => (
          <li key={d.id}>
            <Smartphone aria-hidden="true" />
            <div>
              <b>{d.name}</b>
              <small>
                {d.lastSyncAt ? `Last file ${formatAgo(d.lastSyncAt)}` : 'No syncs yet'} · {plural(d.files, 'file')}, {formatBytes(d.bytes)} ·{' '}
                {d.online ? 'Connected now' : `Paired ${formatAgo(d.pairedAt)}`}
              </small>
              <Switch
                label="Accept syncs automatically"
                hint="Backups from this phone start without asking here. Restoring contacts always asks."
                checked={d.autoAccept}
                onChange={(autoAccept) => act(() => admin(`/devices/${d.id}`, 'PUT', { autoAccept }))}
              />
            </div>
            {confirming === d.id ? (
              <div className="row">
                <button className="button danger" disabled={busy} onClick={() => act(() => admin(`/devices/${d.id}`, 'DELETE'))}>
                  Revoke {d.name}
                </button>
                <button className="button" onClick={() => setConfirming('')}>
                  Keep
                </button>
              </div>
            ) : (
              <button className="button" onClick={() => setConfirming(d.id)}>
                Revoke trust
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="muted">Revoking stops a running sync and blocks the phone at once. Its backups stay on this PC.</p>
      <section className="ready">
        <h2>Connect a phone</h2>
        <FirewallFix state={state} />
        <ConnectCode state={state} />
      </section>
    </>
  )
}

const TEMPLATES: { id: FolderTemplate; label: string; path: string }[] = [
  { id: 'year-month', label: 'By month', path: '2026/12/IMG_1024.jpg' },
  { id: 'album', label: 'By album, then month', path: 'Camera/2026-12/IMG_1024.jpg' },
  { id: 'flat', label: 'One folder', path: 'IMG_1024.jpg' },
]

function SettingsView({ state }: { state: ConsoleState }) {
  const { settings } = state
  const { error, act } = useAction()
  const [browsing, setBrowsing] = useState(false)
  const [limit, setLimit] = useState(String(settings.limitMBps || ''))
  const [saved, setSaved] = useState(false)
  const save = (change: Partial<Settings>) =>
    act(async () => {
      await admin('/settings', 'PUT', change)
      setSaved(true)
      setTimeout(() => setSaved(false), 1500)
    })
  const windows = state.platform === 'win32'
  const ufw = `sudo ufw allow from 192.168.0.0/16 to any port ${state.port} proto tcp`
  const firewalld = `sudo firewall-cmd --permanent --add-port=${state.port}/tcp && sudo firewall-cmd --reload`

  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
        <span className="saved" data-on={saved} role="status">
          {saved && 'Saved'}
        </span>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}

      <Appearance />

      <section className="group">
        <h2>Storage</h2>
        <div className="setting">
          <div>
            <b>Backup folder</b>
            <small className="path">{settings.root}</small>
          </div>
          <button className="button" onClick={() => setBrowsing(true)}>
            <Folder aria-hidden="true" /> Change folder
          </button>
        </div>
        <fieldset>
          <legend>Folder layout for photos and videos</legend>
          {TEMPLATES.map((t) => (
            <label key={t.id} className="radio">
              <input type="radio" name="template" checked={settings.template === t.id} onChange={() => save({ template: t.id })} />
              <span>
                <b>{t.label}</b>
                <small>
                  <code>{t.path}</code>
                </small>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="muted">Changes apply to new syncs. Files that are already here stay where they are.</p>
      </section>

      <section className="group">
        <h2>Transfer</h2>
        <form
          className="setting"
          onSubmit={(e) => {
            e.preventDefault()
            save({ limitMBps: Number(limit) || 0 })
          }}
        >
          <label htmlFor="limit">
            <b>Speed limit</b>
            <small>Keeps room for games and calls. Leave empty for full speed.</small>
          </label>
          <span className="row">
            <input id="limit" type="number" min={0} max={1000} step="any" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
            MB/s
            <button className="button">Save limit</button>
          </span>
        </form>
        <Switch
          label="Remove location from JPEG photos"
          hint="Deletes GPS data from the copy on this PC. Other formats and videos keep theirs."
          checked={settings.stripGps}
          onChange={(stripGps) => save({ stripGps })}
        />
      </section>

      <section className="group">
        <h2>Network</h2>
        {windows ? (
          state.firewall && !state.firewall.open ? (
            <FirewallFix state={state} />
          ) : (
            <p className="muted">
              {state.firewall ? 'Windows Firewall lets phones on this network reach LocalSync.' : 'LocalSync could not read the Windows Firewall settings.'}
            </p>
          )
        ) : (
          <>
            <p className="muted">If phones cannot connect, allow port {state.port} with the command for your firewall.</p>
            {[ufw, firewalld].map((c) => (
              <p className="address" key={c}>
                <code>{c}</code>
                <CopyButton text={c} label="Copy command" />
              </p>
            ))}
          </>
        )}
        <div className="setting">
          <div>
            <b>Keep the same address</b>
            <small>Phones find this PC at {state.addresses[0] ?? 'its network address'}. Reserve that address in your router, or phones must pair again when it changes.</small>
          </div>
        </div>
        <div className="setting">
          <div>
            <b>Certificate fingerprint (SHA-256)</b>
            <small>
              <code className="wrap">{state.caFingerprint}</code>
            </small>
          </div>
        </div>
      </section>

      <section className="group">
        <h2>This program</h2>
        <div className="setting">
          <div>
            <b>Quit LocalSync</b>
            <small>Phones cannot reach this PC until you open LocalSync again. A running sync stops and can continue later.</small>
          </div>
          <button className="button" onClick={() => act(() => admin('/quit'))}>Quit</button>
        </div>
      </section>

      <Dialog open={browsing} className="modal" label="Choose a backup folder" onClose={() => setBrowsing(false)}>
        <FolderPicker
          start={settings.root}
          onClose={() => setBrowsing(false)}
          onPick={async (root) => {
            await admin('/settings', 'PUT', { root })
            setBrowsing(false)
          }}
        />
      </Dialog>
    </>
  )
}

function FolderPicker({ start, onPick, onClose }: { start: string; onPick: (path: string) => Promise<void>; onClose: () => void }) {
  const [path, setPath] = useState(start)
  const [view, setView] = useState<{ path: string; parent: string | null; folders: { name: string; path: string }[] } | null>(null)
  const [error, setError] = useState('')
  const open = async (target: string) => {
    setError('')
    try {
      const next = await admin<NonNullable<typeof view>>(`/folders?path=${encodeURIComponent(target)}`, 'GET')
      setView(next)
      setPath(next.path)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    // The default folder may not exist yet, so fall back to the one above it.
    admin<NonNullable<typeof view>>(`/folders?path=${encodeURIComponent(start)}`, 'GET').then(setView, () =>
      open(start.replace(/[\\/][^\\/]+[\\/]?$/, '')).then(() => setPath(start)),
    )
  }, [])
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onPick(path).catch((e) => setError(e.message))
      }}
    >
      <h2>Choose a backup folder</h2>
      <label className="field">
        Folder path
        <input value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} />
      </label>
      {error && <Notice tone="bad">{error}</Notice>}
      <ul className="folders">
        {view && view.parent !== null && (
          <li>
            <button type="button" onClick={() => open(view.parent!)}>
              <ChevronLeft aria-hidden="true" /> Up one level
            </button>
          </li>
        )}
        {view?.folders.map((f) => (
          <li key={f.path}>
            <button type="button" onClick={() => open(f.path)}>
              <Folder aria-hidden="true" /> {f.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        <button className="button primary" disabled={!path}>
          Use this folder
        </button>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}
