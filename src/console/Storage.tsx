import { Copy, Folder, ShieldCheck, TriangleAlert, Unplug } from 'lucide-react'
import { useEffect, useState } from 'react'
import { CATEGORIES, type ConsoleState, type LedgerRow } from '../../shared/protocol.ts'
import { Dialog, Notice, formatBytes, formatCount, formatTime, plural } from '../ui.tsx'
import { FolderPicker, admin, useAction } from './common.tsx'

/** Asks before a folder is accepted that does not look like the one LocalSync knows. */
function AdoptButton({ path, title, text }: { path: string; title: string; text: string }) {
  const [asking, setAsking] = useState(false)
  const { busy, error, act } = useAction()
  return (
    <>
      <button className="button" onClick={() => setAsking(true)}>Use this folder anyway</button>
      <Dialog open={asking} className="modal" label={title} onClose={() => setAsking(false)}>
        <div className="modal-body">
          <h2>{title}</h2>
          <p>{text}</p>
          {error && <Notice tone="bad">{error}</Notice>}
          <div className="row">
            <button className="button primary" disabled={busy} onClick={() => act(async () => (await admin(path), setAsking(false)))}>
              Use this folder
            </button>
            <button className="button" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </div>
      </Dialog>
    </>
  )
}

export function DriveNotice({ state }: { state: ConsoleState }) {
  if (state.drive.ready) return null
  return (
    <section className="request missing" aria-label="Backup folder not found" role="alert">
      <Unplug aria-hidden="true" />
      <div className="request-body">
        <h1>The backup folder cannot be found</h1>
        <p>
          Nothing is lost. Connect the drive with this folder and LocalSync continues by itself. Until then, phones cannot back up to this PC.
        </p>
        <p className="path">
          <code>{state.drive.root}</code>
        </p>
        <div className="row">
          <AdoptButton
            path="/drive/adopt"
            title="Start with an empty folder?"
            text={`New backups will go to ${state.drive.root}, which is created if it does not exist. Backups that are not in this folder will be listed as missing, and phones will copy those files again. Nothing on the other drive is changed. If you still have that drive, connect it instead.`}
          />
          <a className="button plain" href="#settings">
            Choose another folder
          </a>
        </div>
      </div>
    </section>
  )
}

/** How many files still have this status. A new backup may have replaced them since the last check. */
function useStillThere(status: LedgerRow['status'], found: number, state: ConsoleState) {
  const [count, setCount] = useState(found)
  const verified = CATEGORIES.reduce((n, c) => n + state.library[c].count, 0)
  useEffect(() => {
    let current = true
    setCount(found)
    // Without an answer, the result of the check is the better guess.
    if (found) admin<{ total: number }>(`/files?status=${status}`, 'GET').then(({ total }) => current && setCount(Math.min(found, total)), () => {})
    return () => {
      current = false
    }
  }, [status, found, verified])
  return count
}

/** Shown when a full check found something wrong. */
export function CheckResult({ state, missingToo }: { state: ConsoleState; missingToo?: boolean }) {
  const { last, running } = state.integrity
  const damaged = useStillThere('failed', last?.damaged ?? 0, state)
  const missing = useStillThere('deleted_on_pc', (missingToo && last?.missing) || 0, state)
  if (!last || running) return null
  return (
    <>
      {damaged > 0 && (
        <Notice tone="bad">
          <TriangleAlert aria-hidden="true" />
          <span>
            <b>{plural(damaged, 'file is', 'files are')} damaged.</b> The copy no longer matches its checksum. If the file is still on the phone, the next backup copies it again.
          </span>
          <a className="button" href="#activity?status=failed">Show damaged files</a>
        </Notice>
      )}
      {missing > 0 && (
        <Notice>
          <TriangleAlert aria-hidden="true" />
          <span>
            <b>{plural(missing, 'file is', 'files are')} missing.</b> Somebody moved or deleted them in the backup folder.
          </span>
          <a className="button" href="#activity?status=deleted_on_pc">Show missing files</a>
        </Notice>
      )}
    </>
  )
}

const HOW_OFTEN = [[0, 'Never'], [7, 'Every week'], [30, 'Every month'], [90, 'Every 3 months']] as const

export function CheckFiles({ state, save }: { state: ConsoleState; save: (change: { integrityDays: number }) => void }) {
  const { busy, error, act } = useAction()
  const { running, done, total, bytesDone, bytesTotal, last } = state.integrity
  return (
    <section className="group">
      <h2>Check all files</h2>
      <p className="muted">Reads every copy again and compares it with its checksum. This finds files that a failing drive has damaged.</p>
      <div className="setting">
        <div>
          <b>{running ? 'Checking' : 'Last check'}</b>
          <small role="status">
            {running
              ? `${formatCount(done)} of ${plural(total, 'file')}, ${formatBytes(bytesDone)} of ${formatBytes(bytesTotal)}`
              : last
                ? `${formatTime(last.at)}, ${plural(last.checked, 'file')} checked${last.damaged || last.missing ? '' : '. All of them are intact.'}${last.unavailable ? ` ${plural(last.unavailable, 'file')} could not be checked, because the drive was not connected.` : ''}`
                : 'Not checked yet.'}
          </small>
        </div>
        {running ? (
          <button className="button" disabled={busy} onClick={() => act(() => admin('/integrity/stop'))}>Stop</button>
        ) : (
          <button className="button" disabled={busy || !state.drive.ready} onClick={() => act(() => admin('/integrity/start'))}>
            <ShieldCheck aria-hidden="true" /> Check now
          </button>
        )}
      </div>
      {running && (
        <div className="space-bar" aria-hidden="true">
          <i style={{ width: `${bytesTotal ? (bytesDone / bytesTotal) * 100 : 0}%` }} />
        </div>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      <CheckResult state={state} missingToo />
      <div className="setting">
        <label htmlFor="integrity-days">
          <b>Check by itself</b>
          <small>Runs in the background and pauses while a phone is copying.</small>
        </label>
        <select id="integrity-days" value={state.settings.integrityDays} onChange={(e) => save({ integrityDays: Number(e.target.value) })}>
          {HOW_OFTEN.map(([days, name]) => (
            <option key={days} value={days}>{name}</option>
          ))}
        </select>
      </div>
    </section>
  )
}

function mirrorStatus({ mirror: m }: ConsoleState): { tone: 'good' | 'warn' | 'quiet'; label: string; detail: string } {
  const waiting = `${plural(m.pending, 'file')}, ${formatBytes(m.pendingBytes)}`
  if (!m.ready) return { tone: 'warn', label: 'Drive not connected', detail: m.pending ? `${waiting} waiting. Copying continues when the drive is back.` : 'Copying continues when the drive is back.' }
  if (m.running) return { tone: 'good', label: 'Copying', detail: `${waiting} left` }
  if (m.pending) return { tone: 'warn', label: `${plural(m.pending, 'file')} waiting`, detail: `${formatBytes(m.pendingBytes)} to copy` }
  return { tone: 'good', label: 'Up to date', detail: m.lastAt ? `Last copied ${formatTime(m.lastAt)}` : 'There is nothing to copy yet.' }
}

/** One line for the overview. */
export function MirrorLine({ state }: { state: ConsoleState }) {
  if (!state.mirror.root) return null
  const { tone, label } = mirrorStatus(state)
  return (
    <p className="muted">
      Second copy: <span className="status" data-tone={state.mirror.error ? 'bad' : tone}>{state.mirror.error ? 'Needs attention' : label}</span>
    </p>
  )
}

export function SecondCopy({ state }: { state: ConsoleState }) {
  const { mirror } = state
  const { busy, error, act } = useAction()
  const [browsing, setBrowsing] = useState(false)
  const status = mirrorStatus(state)
  return (
    <section className="group">
      <h2>Second copy</h2>
      <p className="muted">Keeps every backed up file in another folder too, best on an external drive. Then one broken drive does not take everything with it.</p>
      <div className="setting">
        <div>
          <b>Folder</b>
          <small className="path">{mirror.root ?? 'Off'}</small>
        </div>
        <span className="row">
          <button className="button" onClick={() => setBrowsing(true)}>
            <Folder aria-hidden="true" /> {mirror.root ? 'Change' : 'Choose folder'}
          </button>
          {mirror.root && (
            <button className="button" disabled={busy} onClick={() => act(() => admin('/settings', 'PUT', { mirrorRoot: null }))}>
              Turn off
            </button>
          )}
        </span>
      </div>
      {mirror.root && (
        <div className="setting">
          <div role="status">
            <span className="status" data-tone={status.tone}>{status.label}</span>
            <small>{status.detail}</small>
          </div>
          {!mirror.ready ? (
            <AdoptButton
              path="/mirror/adopt"
              title="Use this folder for the second copy?"
              text={`All files will be copied to ${mirror.root}, which is created if it does not exist. If you still have the other drive, connect it instead.`}
            />
          ) : (
            !mirror.running && (mirror.pending > 0 || mirror.error) && (
              <button className="button" disabled={busy} onClick={() => act(() => admin('/mirror/start'))}>
                <Copy aria-hidden="true" /> Copy now
              </button>
            )
          )}
        </div>
      )}
      {mirror.root && mirror.error && <Notice tone="bad">{mirror.error}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {mirror.root && mirror.sameDrive && (
        <Notice>
          <TriangleAlert aria-hidden="true" />
          <span>This folder is on the same drive as the backup. If that drive fails, both copies are lost. Choose a folder on another drive.</span>
        </Notice>
      )}
      <Dialog open={browsing} className="modal" label="Choose a folder for the second copy" onClose={() => setBrowsing(false)}>
        <FolderPicker
          title="Choose a folder for the second copy"
          start={mirror.root ?? ''}
          onClose={() => setBrowsing(false)}
          onPick={async (mirrorRoot) => {
            await admin('/settings', 'PUT', { mirrorRoot })
            setBrowsing(false)
          }}
        />
      </Dialog>
    </section>
  )
}
