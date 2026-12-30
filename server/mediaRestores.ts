import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { CATEGORIES, type Category, type MediaRestoreChoice, type MediaRestoreFile, type MediaRestoreView } from '../shared/protocol.ts'
import type { Drives } from './drives.ts'
import { fingerprintFile, insideRoot } from './files.ts'
import { openCopy, sendFile } from './serve.ts'
import type { DeviceRow, MediaChoice, MediaRow, Store } from './store.ts'
import { HttpError } from './syncs.ts'

/** The phone asks every second while its restore screen is open. */
const SILENT_LIFE = 15_000
/** The phone retries a lost connection for two minutes. */
const COPY_LIFE = 5 * 60_000
const SHOWN = 15_000
/** How long the phone can still learn how its restore ended. */
const KEPT = 10 * 60_000
const CHECKS_AT_ONCE = 32

type Result = 'saved' | 'skipped' | 'failed'
const RESULTS: Result[] = ['saved', 'skipped', 'failed']

interface SentFile {
  view: MediaRestoreFile
  root: string
  relative: string
  path: string
  /** How much this file adds to the progress. */
  counted: number
  /** How far the copy was read from its start without a gap. */
  read: number
  result: Result | null
  /** Shared by reports that arrive twice, so a file is only linked once. */
  linking: Promise<string | null> | null
}

interface Restore {
  id: string
  device: DeviceRow
  sources: MediaRestoreView['sources']
  status: MediaRestoreView['status']
  /** While the chosen files are looked up on the disk. */
  preparing: boolean
  files: Map<number, SentFile>
  counts: Record<Result, number>
  bytesTotal: number
  bytesDone: number
  touchedAt: number
  stop: AbortController
}

const arrived = (f: SentFile) => f.result === 'saved' || f.result === 'skipped'
const isTime = (value: unknown) => value === undefined || value === null || Number.isFinite(value)

function parseChoice(body: Partial<MediaRestoreChoice>): MediaChoice {
  const { deviceId, categories = [], from, to, files } = body
  if (files !== undefined) {
    if (!Array.isArray(files) || !files.length || !files.every((id) => Number.isSafeInteger(id))) {
      throw new HttpError(400, 'bad_files', 'Choose at least one file.')
    }
    return { files }
  }
  if (typeof deviceId !== 'string' || !deviceId) throw new HttpError(400, 'bad_source', 'Choose a phone to restore from.')
  const valid = Array.isArray(categories) && categories.length && categories.every((c) => c !== 'contact' && CATEGORIES.includes(c))
  if (!valid) throw new HttpError(400, 'bad_categories', 'Choose at least one kind of file.')
  if (!isTime(from) || !isTime(to)) throw new HttpError(400, 'bad_dates', 'These dates are not valid.')
  return { deviceId, categories, from: from ?? null, to: to ?? null }
}

/**
 * Sends photos, videos and other files back to a phone. They may come from another phone, so the
 * phone never sees what there is: someone at the PC chooses the files, which is also the approval.
 */
export class MediaRestores {
  private restores = new Map<string, Restore>()
  private timer: NodeJS.Timeout
  private store: Store
  private drives: Drives
  private pace: (bytes: number) => Promise<void>
  private changed: () => void

  constructor(store: Store, drives: Drives, pace: (bytes: number) => Promise<void>, changed: () => void) {
    this.store = store
    this.drives = drives
    this.pace = pace
    this.changed = changed
    this.timer = setInterval(() => this.sweep(), 5000)
  }

  stop() {
    clearInterval(this.timer)
    for (const r of this.restores.values()) this.finish(r, 'interrupted')
    this.restores.clear()
  }

  get copying() {
    return [...this.restores.values()].some((r) => r.status === 'copying')
  }

  /** One line for the tray icon. */
  get headline() {
    for (const r of this.restores.values()) {
      if (r.status === 'waiting') return `${r.device.name} wants to restore files`
      if (r.status === 'copying') return `Sending files to ${r.device.name}, ${r.bytesTotal ? Math.floor((r.bytesDone / r.bytesTotal) * 100) : 100}%`
    }
    return null
  }

  private isOver(r: Restore) {
    return r.status !== 'waiting' && r.status !== 'copying'
  }

  private finish(r: Restore, status: Restore['status']) {
    if (this.isOver(r)) return
    r.status = status
    r.touchedAt = Date.now()
    r.stop.abort()
    this.changed()
  }

  private remove(r: Restore) {
    this.restores.delete(r.id)
    r.stop.abort()
    this.changed()
  }

  private sweep() {
    for (const r of this.restores.values()) {
      const silent = Date.now() - r.touchedAt
      if (r.status === 'copying' && silent > COPY_LIFE) this.finish(r, 'interrupted')
      else if (r.status === 'waiting' && silent > SILENT_LIFE && !r.preparing) this.remove(r)
      else if (this.isOver(r) && silent > KEPT) this.remove(r)
    }
  }

  /** Backup folders that can be read right now. */
  private async roots() {
    const roots = this.store.mediaRoots()
    const there = await Promise.all(roots.map((root) => this.drives.check(root)))
    return roots.filter((_, i) => there[i])
  }

  async request(device: DeviceRow) {
    const sources = this.store.mediaSources(await this.roots())
    if (!sources.length) throw new HttpError(404, 'no_backup', 'There are no photos, videos or other files to restore on this PC.')
    for (const r of this.restores.values()) if (r.device.id === device.id) this.remove(r)
    const id = randomBytes(16).toString('hex')
    this.restores.set(id, {
      id,
      device,
      sources,
      status: 'waiting',
      preparing: false,
      files: new Map(),
      counts: { saved: 0, skipped: 0, failed: 0 },
      bytesTotal: 0,
      bytesDone: 0,
      touchedAt: Date.now(),
      stop: new AbortController(),
    })
    this.changed()
    return { restoreId: id }
  }

  private find(id: string, deviceId?: string) {
    this.sweep()
    const r = this.restores.get(id)
    if (!r || (deviceId && r.device.id !== deviceId)) throw new HttpError(404, 'no_restore', 'This restore request has ended. Ask again from the phone.')
    return r
  }

  private waiting(id: string) {
    const r = this.find(id)
    if (r.status !== 'waiting' || r.preparing) throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
    return r
  }

  poll(deviceId: string, id: string, brief: boolean) {
    const r = this.find(id, deviceId)
    if (!this.isOver(r)) r.touchedAt = Date.now()
    if (r.status !== 'copying' || brief) return { status: r.status }
    return { status: r.status, files: [...r.files.values()].map((f) => f.view) }
  }

  async count(id: string, query: URLSearchParams) {
    this.waiting(id)
    const time = (name: string) => (query.get(name) ? Number(query.get(name)) : null)
    const categories = (query.get('categories') ?? '').split(',').filter(Boolean) as Category[]
    if (!categories.length) return { count: 0, bytes: 0 }
    const choice = parseChoice({ deviceId: query.get('device') ?? '', categories, from: time('from'), to: time('to') })
    return this.store.mediaCount(await this.roots(), choice)
  }

  private async check(row: MediaRow): Promise<SentFile | null> {
    const path = join(row.root, row.relative)
    if (!insideRoot(row.root, path)) return null
    const info = await stat(path).catch(() => null)
    // A different size means that it is no longer the file that was backed up.
    if (!info?.isFile() || info.size !== row.size) return null
    const { root, relative, ...rest } = row
    const view = { ...rest, name: row.path.split('/').at(-1) || 'file' }
    return { view, root, relative, path, counted: 0, read: 0, result: null, linking: null }
  }

  async approve(id: string, body: Partial<MediaRestoreChoice>) {
    const r = this.waiting(id)
    const choice = parseChoice(body)
    r.preparing = true
    try {
      const rows = this.store.mediaFiles(await this.roots(), choice)
      const found: SentFile[] = []
      for (let i = 0; i < rows.length; i += CHECKS_AT_ONCE) {
        for (const f of await Promise.all(rows.slice(i, i + CHECKS_AT_ONCE).map((row) => this.check(row)))) if (f) found.push(f)
      }
      if (this.restores.get(id) !== r || r.status !== 'waiting') throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
      if (!found.length) throw new HttpError(409, 'no_files', 'None of these files can be read on this PC right now. Choose something else.')
      r.files = new Map(found.map((f) => [f.view.id, f]))
      r.bytesTotal = found.reduce((n, f) => n + f.view.size, 0)
      r.status = 'copying'
      r.touchedAt = Date.now()
      this.changed()
    } finally {
      r.preparing = false
    }
  }

  decline(id: string) {
    this.finish(this.waiting(id), 'declined')
  }

  cancel(id: string) {
    this.finish(this.find(id), 'cancelled')
  }

  /** The phone has everything it wants, or gave up. */
  end(deviceId: string, id: string, cancelled: boolean) {
    const r = this.find(id, deviceId)
    if (cancelled) return this.finish(r, 'cancelled')
    if (r.status === 'waiting') throw new HttpError(409, 'not_active', 'This restore has not started.', { status: r.status })
    if (this.isOver(r)) return
    // What the phone never reported did not arrive.
    r.counts.failed = r.files.size - r.counts.saved - r.counts.skipped
    this.finish(r, 'completed')
  }

  private progress(r: Restore, f: SentFile, bytes: number) {
    r.bytesDone += bytes - f.counted
    f.counted = bytes
    this.changed()
  }

  async send(deviceId: string, id: string, fileId: number, req: IncomingMessage, res: ServerResponse) {
    const r = this.find(id, deviceId)
    if (r.status !== 'copying') throw new HttpError(409, 'not_active', 'This restore has stopped.', { status: r.status })
    r.touchedAt = Date.now()
    const f = r.files.get(fileId)
    if (!f) throw new HttpError(404, 'no_file', 'This file is not part of the restore.')
    if (!this.drives.ready(f.root)) throw new HttpError(404, 'no_file', 'The drive with this file is not connected.')
    const { handle, size } = await openCopy(f.path)
    if (size !== f.view.size) {
      await handle.close()
      throw new HttpError(404, 'no_file', 'This file has changed on the PC.')
    }
    await sendFile(req, res, handle, size, {
      etag: f.view.sha256,
      headers: { 'Content-Type': 'application/octet-stream' },
      pace: this.pace,
      signal: r.stop.signal,
      sent: (start, end) => {
        r.touchedAt = Date.now()
        if (start <= f.read) f.read = Math.max(f.read, end)
        if (!arrived(f) && end > f.counted) this.progress(r, f, end)
      },
    })
  }

  async report(deviceId: string, id: string, body: { fileId?: unknown; result?: unknown }) {
    const r = this.find(id, deviceId)
    const result = body.result as Result
    if (!RESULTS.includes(result)) throw new HttpError(400, 'bad_request', 'Unknown result.')
    const f = r.files.get(Number(body.fileId))
    if (!f) throw new HttpError(404, 'no_file', 'This file is not part of the restore.')
    if (r.status === 'copying') r.touchedAt = Date.now()
    // An answer can arrive twice, and a file that arrived stays that way.
    if (!arrived(f)) this.note(r, f, result)
    if (result === 'failed') return { fingerprint: null }
    f.linking ??= this.link(r, f)
    const fingerprint = await f.linking.catch((error) => {
      console.error('Could not link a restored file:', error)
      return null
    })
    // Another try can work, for example after the drive is back.
    if (!fingerprint) f.linking = null
    if (r.status === 'copying') r.touchedAt = Date.now()
    return { fingerprint }
  }

  private note(r: Restore, f: SentFile, result: Result) {
    // The phone may still save a file after a stop. It is linked, but the numbers stay as they were.
    if (this.isOver(r)) return
    if (f.result) r.counts[f.result]--
    f.result = result
    r.counts[result]++
    this.progress(r, f, result === 'failed' ? 0 : f.view.size)
  }

  /**
   * Notes that the phone has the bytes of this copy, so that it does not send them again.
   * The PC looks at its own copy first, because the phone may delete its file later.
   */
  private async link(r: Restore, f: SentFile): Promise<string | null> {
    const { id, size, sha256 } = f.view
    if (!(await this.drives.check(f.root))) return null
    const known = this.store.byContent(r.device.id, sha256)
    if (known?.status === 'verified' && known.pc_relative_path) {
      if (!(await this.drives.check(known.root)) || (await this.drives.hasFile(known, known.file_size))) return known.fingerprint
    }
    const { handle, size: now } = await openCopy(f.path).catch(() => ({ handle: null, size: 0 }))
    if (!handle) return null
    let fingerprint: string
    try {
      if (now !== size) return null
      fingerprint = await fingerprintFile(handle, size)
    } finally {
      await handle.close()
    }
    // The phone compared what it received, but a file that it already had says nothing about this copy.
    if (f.result !== 'saved' || f.read < size) {
      const found = await this.drives.examine({ root: f.root, pc_relative_path: f.relative })
      if (typeof found !== 'object' || found.hash !== sha256) return null
    }
    // Unpairing the phone in the meantime must not add a file.
    if (this.restores.get(r.id) !== r) return null
    const linked = this.store.linkCopy({ source: id, relativePath: f.relative, storedHash: sha256, device: r.device, fingerprint })
    this.changed()
    return linked ? fingerprint : null
  }

  dropDevice(deviceId: string) {
    for (const r of this.restores.values()) if (r.device.id === deviceId) this.remove(r)
  }

  views(): MediaRestoreView[] {
    this.sweep()
    const now = Date.now()
    return [...this.restores.values()]
      .filter((r) => now - r.touchedAt < SHOWN || r.status === 'copying' || r.preparing)
      .map((r) => ({
        id: r.id,
        deviceName: r.device.name,
        status: r.status,
        sources: r.sources,
        filesTotal: r.files.size,
        filesDone: r.counts.saved,
        filesSkipped: r.counts.skipped,
        filesFailed: r.counts.failed,
        bytesTotal: r.bytesTotal,
        bytesDone: r.bytesDone,
      }))
  }
}
