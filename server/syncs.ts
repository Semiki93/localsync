import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rm, stat, statfs } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { IncomingMessage } from 'node:http'
import {
  CATEGORIES,
  CHUNK_SIZE,
  SPACE_BUFFER,
  buildMosaic,
  manifestText,
  receiptText,
  sumTotals,
  type ManifestItem,
  type Receipt,
  type Settings,
  type SyncStatus,
  type SyncView,
} from '../shared/protocol.ts'
import { fingerprintFile, hashFile, insideRoot, placeFile, safeSegment, stripJpegGps, writeAtomic } from './files.ts'
import { sha256, type Identity } from './identity.ts'
import type { DeviceRow, Store } from './store.ts'

const TOKEN_LIFE = 120_000
const WAITING_LIFE = 5 * 60_000
const IDLE_LIFE = 5 * 60_000
const STALL_LIFE = 20_000
/** How many files a phone may send at once. Hides the time spent on checking each file. */
const LANES = 3
const TEMP = '.localsync_tmp'
const IMAGE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/

export class HttpError extends Error {
  status: number
  code: string
  extra: object
  constructor(status: number, code: string, message: string, extra: object = {}) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/** One file that is arriving or being checked. */
interface Lane {
  busy: boolean
  bytes: number
  /** Set while a part is arriving. Verification cannot be interrupted. */
  upload: { abort: (reason: Error) => void; ended: Promise<void> } | null
}

interface Sync {
  id: string
  device: DeviceRow
  status: SyncStatus
  createdAt: number
  touchedAt: number
  items: Map<string, ManifestItem>
  needed: Set<string>
  done: Set<string>
  failed: Set<string>
  previews: SyncView['previews']
  digest: string
  token: string | null
  tokenExpires: number
  root: string
  template: Settings['template']
  stripGps: boolean
  freeBytes: number
  bytesNeeded: number
  bytesVerified: number
  lanes: Map<string, Lane>
  current: string | null
  meter: { at: number; bytes: number }[]
}

function parseItems(input: unknown): ManifestItem[] {
  const bad = () => new HttpError(400, 'bad_manifest', 'The file list is not valid.')
  if (!Array.isArray(input) || !input.length || input.length > 200_000) throw bad()
  return input.map((i) => {
    if (
      typeof i?.id !== 'string' || !/^[0-9a-f]{64}$/.test(i.id) ||
      typeof i.name !== 'string' || typeof i.path !== 'string' || i.name.length > 1000 || i.path.length > 4000 ||
      !Number.isSafeInteger(i.size) || i.size <= 0 ||
      !Number.isFinite(i.capturedAt) || Math.abs(i.capturedAt) > 8.64e15 ||
      !CATEGORIES.includes(i.category)
    ) throw bad()
    return { id: i.id, name: i.name, path: i.path, size: i.size, category: i.category, capturedAt: i.capturedAt }
  })
}

export class SyncManager {
  private syncs = new Map<string, Sync>()
  private timer: NodeJS.Timeout
  private nextSend = 0
  private store: Store
  private identity: Identity
  private settings: () => Settings
  private changed: () => void

  constructor(store: Store, identity: Identity, settings: () => Settings, changed: () => void) {
    this.store = store
    this.identity = identity
    this.settings = settings
    this.changed = changed
    this.timer = setInterval(() => this.sweep(), 5000)
  }

  stop() {
    clearInterval(this.timer)
    for (const s of this.syncs.values()) this.finish(s, 'interrupted')
  }

  get transferring() {
    return [...this.syncs.values()].some((s) => s.status === 'transferring')
  }

  private sweep() {
    const now = Date.now()
    for (const s of this.syncs.values()) {
      if ([...s.lanes.values()].some((l) => l.busy)) continue
      const expired =
        (s.status === 'waiting' && now - s.createdAt > WAITING_LIFE) ||
        (s.status === 'accepted' && now > s.tokenExpires) ||
        (s.status === 'transferring' && now - s.touchedAt > IDLE_LIFE)
      if (expired) this.finish(s, 'interrupted')
      else if (this.isOver(s) && now - s.touchedAt > 10 * 60_000) this.syncs.delete(s.id)
    }
  }

  private isOver(s: Sync) {
    return !['waiting', 'accepted', 'transferring'].includes(s.status)
  }

  private finish(s: Sync, status: SyncStatus) {
    if (this.isOver(s)) return
    s.status = status
    s.token = null
    s.current = null
    s.touchedAt = Date.now()
    for (const lane of s.lanes.values()) lane.upload?.abort(new HttpError(409, 'not_active', 'This sync has stopped.', { status }))
    this.store.endSession(s.id, status, {
      files: s.done.size,
      bytes: s.bytesVerified,
      skipped: s.items.size - s.needed.size,
      failed: s.failed.size,
    })
    this.changed()
  }

  private async freeSpace(root: string) {
    let path = root
    while (!existsSync(path)) {
      const up = join(path, '..')
      if (up === path) break
      path = up
    }
    const s = await statfs(path)
    return s.bavail * s.bsize
  }

  async request(device: DeviceRow, body: { items?: unknown; previews?: unknown }) {
    const items = parseItems(body.items)
    const unique = new Map(items.map((i) => [i.id, i]))
    const list = [...unique.values()]
    const needed = list.filter((i) => !this.store.findVerified(device.id, i.id))
    const names = new Map(list.map((i) => [i.id, i.name]))
    const previews = Array.isArray(body.previews)
      ? body.previews
          .filter((p) => names.has(p?.id) && typeof p.image === 'string' && p.image.length < 60_000 && IMAGE.test(p.image))
          .slice(0, 24)
          .map((p) => ({ id: p.id, name: names.get(p.id)!, image: p.image }))
      : []
    const { root, template, stripGps } = this.settings()
    const freeBytes = await this.freeSpace(root)

    for (const old of this.syncs.values()) if (old.device.id === device.id) this.finish(old, 'interrupted')
    const now = Date.now()
    const sync: Sync = {
      id: randomBytes(16).toString('hex'),
      device,
      status: 'waiting',
      createdAt: now,
      touchedAt: now,
      items: unique,
      needed: new Set(needed.map((i) => i.id)),
      done: new Set(),
      failed: new Set(),
      previews,
      digest: sha256(manifestText(list)),
      token: null,
      tokenExpires: 0,
      root,
      template,
      stripGps,
      freeBytes,
      bytesNeeded: needed.reduce((n, i) => n + i.size, 0),
      bytesVerified: 0,
      lanes: new Map(),
      current: null,
      meter: [],
    }
    this.syncs.set(sync.id, sync)
    this.store.startSession(sync.id, device)
    this.changed()
    return { requestId: sync.id }
  }

  private find(id: string, deviceId?: string) {
    const s = this.syncs.get(id)
    if (!s || (deviceId && s.device.id !== deviceId)) throw new HttpError(404, 'no_session', 'This sync no longer exists.')
    return s
  }

  poll(deviceId: string, id: string) {
    const s = this.find(id, deviceId)
    return { status: s.status, acceptToken: s.token }
  }

  async accept(id: string) {
    const s = this.find(id)
    if (s.status !== 'waiting') throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
    s.freeBytes = await this.freeSpace(s.root)
    if (!this.hasRoom(s)) {
      this.changed()
      throw new HttpError(409, 'no_space', 'There is not enough free space for this backup.')
    }
    s.status = 'accepted'
    s.token = randomBytes(24).toString('hex')
    s.tokenExpires = Date.now() + TOKEN_LIFE
    this.changed()
  }

  decline(id: string) {
    const s = this.find(id)
    if (s.status !== 'waiting') throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
    this.finish(s, 'declined')
  }

  cancel(id: string, deviceId?: string) {
    this.finish(this.find(id, deviceId), 'cancelled')
  }

  dropDevice(deviceId: string) {
    for (const s of this.syncs.values()) if (s.device.id === deviceId) this.finish(s, 'cancelled')
  }

  private hasRoom(s: Sync) {
    return s.freeBytes >= s.bytesNeeded + SPACE_BUFFER
  }

  private async receipt(deviceId: string, id: string, hash: string, size: number, syncedAt: number): Promise<Receipt> {
    const body = { id, sha256: hash, size, syncedAt }
    return { ...body, signature: await this.identity.sign(receiptText(deviceId, body)) }
  }

  private part(s: Sync, id: string) {
    return join(s.root, TEMP, `${s.device.id}-${id}.part`)
  }

  private async offset(s: Sync, item: ManifestItem) {
    const size = await stat(this.part(s, item.id)).then((f) => f.size, () => 0)
    return size <= item.size ? size : 0
  }

  /** Spends the single-use token and starts the transfer. */
  async begin(device: DeviceRow, body: { sessionId?: string; acceptToken?: string; digest?: string }) {
    const s = this.find(String(body.sessionId), device.id)
    const valid = s.status === 'accepted' && s.token && body.acceptToken === s.token && Date.now() <= s.tokenExpires
    if (!valid) throw new HttpError(403, 'bad_token', 'The approval has expired. Request the sync again.')
    if (body.digest !== s.digest) {
      this.finish(s, 'interrupted')
      throw new HttpError(409, 'manifest_changed', 'The file list changed after approval. Request the sync again.')
    }
    s.token = null
    s.status = 'transferring'
    s.touchedAt = Date.now()
    await mkdir(join(s.root, TEMP), { recursive: true })
    const resume: Record<string, number> = {}
    const already: Receipt[] = []
    for (const item of s.items.values()) {
      if (s.needed.has(item.id)) {
        const at = await this.offset(s, item)
        if (at) resume[item.id] = at
        continue
      }
      const row = this.store.findVerified(device.id, item.id)
      if (row) already.push(await this.receipt(device.id, item.id, row.content_hash, row.file_size, row.synced_at))
    }
    this.changed()
    return { missing: [...s.needed], resume, already, lanes: LANES }
  }

  private active(device: DeviceRow, sessionId: string, itemId: string) {
    const s = this.find(sessionId, device.id)
    if (s.status !== 'transferring') throw new HttpError(409, 'not_active', 'This sync has stopped.', { status: s.status })
    const item = s.items.get(itemId)
    if (!item || !s.needed.has(itemId)) throw new HttpError(404, 'unknown_file', 'This file is not part of the approved sync.')
    s.touchedAt = Date.now()
    return { s, item }
  }

  /** A phone that comes back replaces its own upload, which may be stuck on a dead connection. */
  private async takeOver(s: Sync, itemId: string) {
    const lane = s.lanes.get(itemId)
    if (lane?.upload) {
      const { abort, ended } = lane.upload
      abort(new HttpError(400, 'short_chunk', 'A newer connection replaced this one.'))
      await ended
    }
    if (lane?.busy) throw new HttpError(409, 'busy', 'The PC is still checking the last part.')
  }

  async blobState(device: DeviceRow, sessionId: string, itemId: string) {
    const { s, item } = this.active(device, sessionId, itemId)
    await this.takeOver(s, itemId)
    const row = this.store.findVerified(device.id, itemId)
    if (row) {
      return { offset: item.size, receipt: await this.receipt(device.id, itemId, row.content_hash, row.file_size, row.synced_at) }
    }
    return { offset: await this.offset(s, item) }
  }

  /** Shared by every transfer, so the cap applies to the PC as a whole. */
  private async throttle(bytes: number) {
    const limit = this.settings().limitMBps * 1e6
    if (!limit) return
    const now = Date.now()
    // Timers wake late, so a short credit keeps the average at the limit instead of far below it.
    this.nextSend = Math.max(now - 200, this.nextSend) + (bytes / limit) * 1000
    const wait = this.nextSend - now
    if (wait > 5) await new Promise((r) => setTimeout(r, wait))
  }

  async receive(device: DeviceRow, sessionId: string, itemId: string, req: IncomingMessage) {
    const { s, item } = this.active(device, sessionId, itemId)
    await this.takeOver(s, itemId)
    if (!s.lanes.has(itemId) && s.lanes.size >= LANES) {
      // Files that were given up halfway do not hold a place.
      for (const [id, l] of s.lanes) if (!l.busy) s.lanes.delete(id)
      if (s.lanes.size >= LANES) throw new HttpError(409, 'busy', 'The PC is still receiving other files.')
    }
    const lane: Lane = s.lanes.get(itemId) ?? { busy: false, bytes: 0, upload: null }
    s.lanes.set(itemId, lane)
    const start = Number(req.headers['x-chunk-offset'])
    const length = Number(req.headers['content-length'])
    const expected = String(req.headers['x-content-sha256'] ?? '')
    lane.busy = true
    try {
      const path = this.part(s, itemId)
      const have = await this.offset(s, item)
      if (start !== have) throw new HttpError(409, 'wrong_offset', 'The PC has a different amount of this file.', { offset: have })
      if (!Number.isInteger(length) || length < 0 || length > CHUNK_SIZE || start + length > item.size) {
        throw new HttpError(400, 'bad_chunk', 'This part has the wrong size.')
      }
      s.current = itemId
      const ended = Promise.withResolvers<void>()
      const stop = Promise.withResolvers<never>()
      stop.promise.catch(() => {})
      lane.upload = { abort: stop.reject, ended: ended.promise }
      const dropped = () => stop.reject(new HttpError(400, 'short_chunk', 'The connection dropped mid-part.'))
      const stall = setTimeout(dropped, STALL_LIFE)
      req.socket.once('close', dropped)
      const parts = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]()
      const handle = await open(path, start ? 'r+' : 'w')
      let at = start
      try {
        for (;;) {
          const next = await Promise.race([parts.next(), stop.promise])
          if (next.done) break
          const data = next.value
          stall.refresh()
          if (at + data.length > start + length) throw new HttpError(400, 'bad_chunk', 'This part has the wrong size.')
          await handle.write(data, 0, data.length, at)
          at += data.length
          lane.bytes = at
          this.measure(s, data.length)
          this.changed()
          await this.throttle(data.length)
        }
        if (at !== start + length) throw new HttpError(400, 'short_chunk', 'The connection dropped mid-part.')
        if (at === item.size) await handle.sync()
      } catch (error) {
        await handle.truncate(start).catch(() => {})
        lane.bytes = start
        throw error
      } finally {
        clearTimeout(stall)
        req.socket.removeListener('close', dropped)
        await handle.close()
        lane.upload = null
        // Verification follows directly for the last part, so stay busy until then.
        if (at < item.size) lane.busy = false
        ended.resolve()
      }
      s.touchedAt = Date.now()
      if (at < item.size) return { offset: at }
      return await this.verify(s, item, path, expected)
    } finally {
      lane.busy = false
    }
  }

  private async verify(s: Sync, item: ManifestItem, path: string, expected: string) {
    const contentHash = await hashFile(path)
    const handle = await open(path, 'r+')
    let storedHash = contentHash
    try {
      const matches = contentHash === expected && (await fingerprintFile(handle, item.size)) === item.id
      if (!matches) {
        await handle.close()
        await rm(path, { force: true })
        s.failed.add(item.id)
        s.lanes.delete(item.id)
        this.store.record({
          device: s.device, category: item.category, fingerprint: item.id, contentHash, storedHash: contentHash,
          originalPath: item.path, root: s.root, relativePath: null, size: item.size,
          capturedAt: item.capturedAt, syncedAt: Date.now(), status: 'failed',
        })
        throw new HttpError(422, 'checksum', 'The checksum did not match, so the copy was discarded.')
      }
      if (s.stripGps && item.category === 'photo' && (await stripJpegGps(handle))) {
        await handle.sync()
        storedHash = ''
      }
    } finally {
      await handle.close().catch(() => {})
    }
    if (!storedHash) storedHash = await hashFile(path)
    // Cancelling or revoking while the checksum ran must not add a file.
    if (s.status !== 'transferring') throw new HttpError(409, 'not_active', 'This sync has stopped.', { status: s.status })
    const target = await placeFile(path, item, s.root, s.device.folder, s.template)
    const syncedAt = Date.now()
    this.store.record({
      device: s.device, category: item.category, fingerprint: item.id, contentHash, storedHash,
      originalPath: item.path, root: s.root, relativePath: relative(s.root, target), size: item.size,
      capturedAt: item.capturedAt, syncedAt, status: 'verified',
    })
    s.done.add(item.id)
    s.failed.delete(item.id)
    s.bytesVerified += item.size
    s.lanes.delete(item.id)
    if (s.current === item.id) s.current = null
    this.changed()
    return { offset: item.size, receipt: await this.receipt(s.device.id, item.id, contentHash, item.size, syncedAt) }
  }

  async complete(device: DeviceRow, body: { sessionId?: string }) {
    const s = this.find(String(body.sessionId), device.id)
    if (s.status === 'completed') return { files: s.done.size, failed: s.failed.size }
    if (s.status !== 'transferring') throw new HttpError(409, 'not_active', 'This sync has stopped.', { status: s.status })
    await this.saveContactSnapshot(s)
    const left = [...s.needed].filter((id) => !s.done.has(id))
    for (const id of left) s.failed.add(id)
    this.finish(s, 'completed')
    return { files: s.done.size, failed: s.failed.size }
  }

  /** One dated file with every contact in this sync, ready to import elsewhere. */
  private async saveContactSnapshot(s: Sync) {
    const contacts = [...s.items.values()].filter((i) => i.category === 'contact')
    if (!contacts.some((c) => s.done.has(c.id))) return
    const cards: string[] = []
    for (const c of contacts) {
      const row = this.store.findVerified(s.device.id, c.id)
      if (row) cards.push(await readFile(join(row.root, row.pc_relative_path), 'utf8'))
    }
    const d = new Date()
    const two = (n: number) => String(n).padStart(2, '0')
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
    const folder = join(s.root, s.device.folder)
    if (!insideRoot(s.root, folder)) return
    let target = join(folder, `contacts_${day}.vcf`)
    if (existsSync(target)) target = join(folder, `contacts_${day}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.vcf`)
    await writeAtomic(target, cards.join(''))
  }

  private measure(s: Sync, bytes: number) {
    const now = Date.now()
    const last = s.meter.at(-1)
    if (last && now - last.at < 250) last.bytes += bytes
    else s.meter.push({ at: now, bytes })
    while (s.meter.length > 1 && now - s.meter[0].at > 4000) s.meter.shift()
  }

  private speed(s: Sync) {
    if (s.status !== 'transferring' || !s.meter.length) return 0
    const now = Date.now()
    if (now - s.meter.at(-1)!.at > 3000) return 0
    return s.meter.reduce((n, m) => n + m.bytes, 0) / Math.max(0.5, (now - s.meter[0].at) / 1000)
  }

  items(id: string) {
    const s = this.find(id)
    return [...s.items.values()].slice(0, 1000).map((i) => ({ ...i, needed: s.needed.has(i.id) }))
  }

  views(): SyncView[] {
    return [...this.syncs.values()]
      .filter((s) => !this.isOver(s) || Date.now() - s.touchedAt < 15_000)
      .map((s) => {
        const items = [...s.items.values()]
        return {
          id: s.id,
          deviceName: s.device.name,
          status: s.status,
          createdAt: s.createdAt,
          totals: sumTotals(items.filter((i) => s.needed.has(i.id))),
          itemCount: items.length,
          bytesTotal: items.reduce((n, i) => n + i.size, 0),
          bytesNeeded: s.bytesNeeded,
          alreadyOnPc: s.items.size - s.needed.size,
          freeBytes: s.freeBytes,
          canAccept: this.hasRoom(s),
          previews: s.status === 'waiting' ? s.previews : [],
          mosaic: buildMosaic(items.filter((i) => s.needed.has(i.id)), (id) => s.done.has(id), s.current),
          bytesDone: s.bytesVerified + [...s.lanes.values()].reduce((n, l) => n + l.bytes, 0),
          filesDone: s.done.size,
          filesNeeded: s.needed.size,
          speed: this.speed(s),
          current: s.current ? s.items.get(s.current)!.name : null,
        }
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  }
}

export function uniqueFolder(store: Store, id: string, name: string) {
  const known = store.knownFolder(id)
  if (known) return known
  const base = safeSegment(name, 'Phone')
  let folder = base
  for (let n = 2; store.folderOwner(folder); n++) folder = `${base} (${n})`
  return folder
}
