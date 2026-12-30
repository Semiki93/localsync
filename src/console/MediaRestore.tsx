import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { CATEGORIES, type Category, type MediaRestoreChoice, type MediaRestoreView } from '../../shared/protocol.ts'
import { CATEGORY, Joint, Notice, formatBytes, formatCount, plural } from '../ui.tsx'
import { admin, useAction } from './common.tsx'

const FILES = CATEGORIES.filter((c) => c !== 'contact')

const toInput = (time: number) => {
  const d = new Date(time)
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** Start or end of a day on this PC. Null for a date that is not complete yet. */
const fromInput = (value: string, end: boolean) => {
  const time = new Date(`${value}T${end ? '23:59:59.999' : '00:00:00'}`).getTime()
  return Number.isFinite(time) ? time : null
}

export function MediaRestoreRequest({ request }: { request: MediaRestoreView }) {
  const { busy, error, act } = useAction()
  const [deviceId, setDeviceId] = useState(request.sources[0]?.deviceId ?? '')
  const [off, setOff] = useState<Category[]>([])
  const [ranged, setRanged] = useState(false)
  const [first, setFirst] = useState('')
  const [last, setLast] = useState('')
  const [count, setCount] = useState<{ key: string; count: number; bytes: number } | null>(null)
  const [countError, setCountError] = useState('')

  const source = request.sources.find((s) => s.deviceId === deviceId) ?? request.sources[0]
  const available = source ? FILES.filter((c) => source.totals[c].count > 0) : []
  const categories = available.filter((c) => !off.includes(c))
  const from = ranged ? fromInput(first, false) : null
  const to = ranged ? fromInput(last, true) : null
  const badDates = ranged && (from === null || to === null || from > to)
  const ready = !!source && categories.length > 0 && !badDates
  const params = new URLSearchParams({ device: source?.deviceId ?? '', categories: categories.join(), ...(from !== null && { from: String(from) }), ...(to !== null && { to: String(to) }) })
  const key = params.toString()

  useEffect(() => {
    if (!ready) return
    let current = true
    const timer = setTimeout(async () => {
      try {
        const result = await admin<{ count: number; bytes: number }>(`/media-restores/${request.id}/count?${key}`, 'GET')
        if (!current) return
        setCount({ key, ...result })
        setCountError('')
      } catch (e) {
        if (current) setCountError((e as Error).message)
      }
    }, 200)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [key, ready, request.id])

  /** Only the answer for the choice on screen counts. */
  const total = ready && count?.key === key ? count : null
  const choice: MediaRestoreChoice = { deviceId: source?.deviceId ?? '', categories, from, to }

  return (
    <section className="request" aria-label="File restore request">
      <Joint state="asking" />
      <div className="request-body">
        <h1>{request.deviceName} wants to restore files</h1>
        <p>Choose what to send. Files that are already on the phone are skipped.</p>
        {!source && <Notice>There is no backup on this PC that could be sent.</Notice>}
        {request.sources.length > 1 && (
          <label className="field">
            Backup of
            <select
              value={source.deviceId}
              disabled={busy}
              onChange={(e) => {
                setDeviceId(e.target.value)
                setRanged(false)
              }}
            >
              {request.sources.map((s) => (
                <option key={s.deviceId} value={s.deviceId}>
                  {s.deviceName}, {plural(FILES.reduce((n, c) => n + s.totals[c].count, 0), 'file')}
                </option>
              ))}
            </select>
          </label>
        )}
        {request.sources.length === 1 && <p className="muted">From the backup of {source.deviceName}.</p>}
        {source && (
          <>
            <fieldset className="checks" disabled={busy}>
              <legend className="visually-hidden">Types of files</legend>
              {available.map((c) => (
                <label key={c} data-category={c}>
                  <input
                    type="checkbox"
                    checked={!off.includes(c)}
                    onChange={(e) => setOff(e.target.checked ? off.filter((o) => o !== c) : [...off, c])}
                  />
                  <span>
                    <b>
                      <i className="dot" /> {CATEGORY[c].label}
                    </b>
                    <small>
                      {formatCount(source.totals[c].count)} · {formatBytes(source.totals[c].bytes)}
                    </small>
                  </span>
                </label>
              ))}
            </fieldset>
            <fieldset className="dates" disabled={busy}>
              <legend className="visually-hidden">Dates</legend>
              <label className="check">
                <input
                  type="checkbox"
                  checked={ranged}
                  onChange={(e) => {
                    setRanged(e.target.checked)
                    setFirst(toInput(source.from ?? Date.now()))
                    setLast(toInput(source.to ?? Date.now()))
                  }}
                />
                Only from certain dates
              </label>
              {ranged && (
                <div className="row">
                  <label className="field inline">
                    From
                    <input type="date" value={first} max={last || undefined} onChange={(e) => setFirst(e.target.value)} />
                  </label>
                  <label className="field inline">
                    to
                    <input type="date" value={last} min={first || undefined} onChange={(e) => setLast(e.target.value)} />
                  </label>
                </div>
              )}
            </fieldset>
            <p role="status">
              {!categories.length ? (
                'Choose at least one type of file.'
              ) : badDates ? (
                'Choose a first and a last day, in that order.'
              ) : !total ? (
                countError ? '' : 'Counting files'
              ) : total.count ? (
                <>
                  <b>{plural(total.count, 'file')}</b>, {formatBytes(total.bytes)} to send.
                </>
              ) : (
                'No files match this choice.'
              )}
            </p>
          </>
        )}
        {(error || (ready && countError)) && <Notice tone="bad">{error || countError}</Notice>}
        <div className="row">
          <button
            className="button primary large"
            disabled={busy || !total?.count}
            onClick={() => act(() => admin(`/media-restores/${request.id}/approve`, 'POST', choice))}
          >
            <Check aria-hidden="true" /> Send files
          </button>
          <button className="button large" disabled={busy} onClick={() => act(() => admin(`/media-restores/${request.id}/decline`))}>
            Decline
          </button>
        </div>
      </div>
    </section>
  )
}

const TITLES: Record<Exclude<MediaRestoreView['status'], 'waiting'>, (name: string) => string> = {
  copying: (name) => `Sending files to ${name}`,
  completed: (name) => `${name} has its files back`,
  declined: (name) => `Restore for ${name} declined`,
  cancelled: (name) => `Restore for ${name} cancelled`,
  interrupted: (name) => `Restore for ${name} was interrupted`,
}

export function MediaRestoreProgress({ restore: r }: { restore: MediaRestoreView }) {
  const { busy, error, act } = useAction()
  if (r.status === 'waiting') return null
  const running = r.status === 'copying'
  const handled = r.filesDone + r.filesSkipped + r.filesFailed
  const share = r.bytesTotal ? (r.bytesDone / r.bytesTotal) * 100 : r.filesTotal ? (handled / r.filesTotal) * 100 : 100
  return (
    <section className="request" data-status={r.status} aria-label="Restore progress">
      <Joint state={running || r.status === 'completed' ? 'joined' : 'broken'} />
      <div className="request-body">
        <h1>{r.status === 'completed' && r.filesFailed > 0 ? `Restore for ${r.deviceName} finished` : TITLES[r.status](r.deviceName)}</h1>
        {r.status !== 'declined' && (
          <>
            <div
              className="space-bar"
              role="progressbar"
              aria-label="Files sent"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.floor(share)}
            >
              <i style={{ width: `${Math.min(100, share)}%` }} />
            </div>
            <dl className="facts">
              <div>
                <dt>On the phone</dt>
                <dd>{formatCount(r.filesDone + r.filesSkipped)} of {formatCount(r.filesTotal)}</dd>
              </div>
              <div>
                <dt>Copied</dt>
                <dd>{formatBytes(r.bytesDone)} of {formatBytes(r.bytesTotal)}</dd>
              </div>
              {r.filesSkipped > 0 && (
                <div>
                  <dt>Already there</dt>
                  <dd>{formatCount(r.filesSkipped)}</dd>
                </div>
              )}
              {r.filesFailed > 0 && (
                <div>
                  <dt>Not copied</dt>
                  <dd>{formatCount(r.filesFailed)}</dd>
                </div>
              )}
            </dl>
          </>
        )}
        {!running && r.filesFailed > 0 && (
          <Notice>{plural(r.filesFailed, 'file')} could not be copied. Restore again on the phone to retry. Files it already has are skipped.</Notice>
        )}
        {error && <Notice tone="bad">{error}</Notice>}
        {running && (
          <div className="row">
            <button className="button" disabled={busy} onClick={() => act(() => admin(`/media-restores/${r.id}/cancel`))}>
              Cancel
            </button>
            <p className="muted">Files that are already on the phone stay there.</p>
          </div>
        )}
      </div>
    </section>
  )
}
