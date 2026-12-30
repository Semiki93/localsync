import { randomBytes } from 'node:crypto'
import { access, constants, mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { hashFile, insideRoot, writeAtomic } from './files.ts'
import type { Copy, Store } from './store.ts'
import { HttpError } from './syncs.ts'

/** Marks a backup folder, so that it can be told apart from an empty mount point or from another drive with the same letter. */
export const MARKER = '.localsync-folder'
const MARKER_TEXT = 'LocalSync recognises this backup folder by this file. Please keep it.\r\n'
/** The state of a folder is asked for many times per second. */
const FRESH = 2000
/** A sleeping drive needs a few seconds to answer. A dead network drive never does. */
const LATE = 5000
const AT_ONCE = 32

export const driveMissing = () =>
  new HttpError(409, 'drive_missing', 'The backup folder cannot be found. Connect its drive to the PC, or choose another folder there.')
const stopping = () => new HttpError(503, 'stopping', 'LocalSync is closing.')

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? ''
export const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(error))

/** Windows does not tell folders apart by upper and lower case. */
const keyOf = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))

/** The path without links and other detours. The last parts may not exist yet. */
async function realPath(path: string) {
  let at = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(await realpath(at), ...rest)
    } catch {
      const up = dirname(at)
      if (up === at) return resolve(path)
      rest.unshift(basename(at))
      at = up
    }
  }
}

/** Whether two folders are the same, or one is inside the other. */
function nested(a: string, b: string) {
  const [x, y] = [keyOf(a), keyOf(b)].map((p) => (p.endsWith(sep) ? p : p + sep))
  return x.startsWith(y) || y.startsWith(x)
}

/** For work in the background: waits while a phone needs the disk, and rests a little in between. */
export function giveWay(busy: () => boolean, signal: AbortSignal) {
  let since = Date.now()
  return async () => {
    signal.throwIfAborted()
    while (busy()) await sleep(200, undefined, { signal })
    const worked = Date.now() - since
    if (worked < 100) return
    await sleep(Math.min(worked / 4, 100), undefined, { signal })
    since = Date.now()
  }
}

type Place = Pick<Copy, 'root' | 'pc_relative_path'>
/** What reading a copy showed. `unreadable` says nothing about the file, for example when another program has locked it. */
export type ReadResult = { hash: string } | 'missing' | 'damaged' | 'unreadable' | 'unavailable'

interface Folder {
  ready: boolean
  /** Number of the drive, to notice two folders on one drive. */
  device: number | null
  checkedAt: number
  /** The drive did not answer in time. */
  late: boolean
  running: Promise<void> | null
  /** Shared by everyone who asked while a look was running, because that one may have started too early for them. */
  queued: Promise<void> | null
}

export interface Lookup {
  found: Map<string, Copy>
  /** On a drive that is not connected. */
  unavailable: string[]
  /** Noted as deleted, but a file of the right size is there again. Only its checksum can tell whether it is the same one. */
  returned: Map<string, Copy>
}

/**
 * Knows which backup folders are really there, and finds copies in them.
 *
 * Only a missing file in a folder that is there counts as deleted. Looking at a folder never blocks the
 * program: `ready` answers from memory, and one slow drive keeps at most one of these looks busy.
 */
export class Drives {
  private folders = new Map<string, Folder>()
  /** Other files in the place of a deleted copy, so that they are not read again on every check. */
  private strangers = new Map<string, string>()
  private stopped = false
  private timer: NodeJS.Timeout
  private store: Store
  private changed: (root: string, ready: boolean) => void

  constructor(store: Store, watched: () => (string | null)[], changed: (root: string, ready: boolean) => void, watchMs = 10_000) {
    this.store = store
    this.changed = changed
    // Only for folders that are missing. The others are looked at when they are used, so that drives can sleep.
    this.timer = setInterval(() => {
      for (const root of watched()) if (root && !this.folder(root).ready) void this.check(root)
    }, watchMs)
  }

  /** Looks at all folders once, but does not wait long for a slow one. */
  async start(roots: (string | null)[]) {
    const all = new Set([...roots.filter((r) => r !== null), ...this.store.roots()])
    const enough = new AbortController()
    await Promise.race([
      Promise.all([...all].map((r) => this.check(r))),
      sleep(3000, undefined, { signal: enough.signal }).catch(() => {}),
    ])
    enough.abort()
  }

  stop() {
    this.stopped = true
    clearInterval(this.timer)
  }

  private folder(root: string) {
    const key = keyOf(root)
    let folder = this.folders.get(key)
    if (!folder) this.folders.set(key, (folder = { ready: false, device: null, checkedAt: 0, late: false, running: null, queued: null }))
    return folder
  }

  private note(root: string, folder: Folder, ready: boolean, device: number | null) {
    if (this.stopped) return
    folder.checkedAt = Date.now()
    folder.device = device
    if (folder.ready === ready) return
    folder.ready = ready
    this.changed(root, ready)
  }

  /** Whether files under this backup folder can be trusted to be there or gone. Answers at once, from a look a moment ago. */
  ready(root: string): boolean {
    const folder = this.folder(root)
    if (Date.now() - folder.checkedAt > FRESH && !folder.running) void this.check(root)
    return folder.ready
  }

  /** Looks at the folder now. */
  async check(root: string): Promise<boolean> {
    const folder = this.folder(root)
    if (this.stopped || folder.late) return false
    const look = () => {
      folder.running = this.look(root)
        .catch(() => ({ ready: false, device: null }))
        .then(({ ready, device }) => {
          folder.running = null
          folder.late = false
          this.note(root, folder, ready, device)
        })
      return folder.running
    }
    const work = folder.running
      ? (folder.queued ??= folder.running.then(() => {
          folder.queued = null
          return look()
        }))
      : look()
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<true>((done) => (timer = setTimeout(done, LATE, true)))
    if (await Promise.race([work, late])) {
      folder.late = !!folder.running
      this.note(root, folder, false, null)
    }
    clearTimeout(timer)
    return folder.ready && !this.stopped
  }

  private async look(root: string) {
    const gone = { ready: false, device: null }
    const found = await this.readMarker(root)
    if (this.stopped) return gone
    const known = this.store.folderMarker(keyOf(root))
    if (found && known) {
      // Another drive took the place of the backup drive.
      if (found !== known) return gone
    } else {
      if (known || this.store.hasCopies(root)) {
        // Folders of older versions have no marker, and somebody may have removed it. One known file is enough proof.
        if (!(await this.hasKnownFile(root))) return gone
        await this.mark(root, found ?? known ?? randomBytes(16).toString('hex'), !found).catch(() => {})
      }
      // Otherwise it is new. It is created and gets its marker before the first copy, see `open`.
    }
    return { ready: true, device: await stat(root).then((s) => s.dev, () => null) }
  }

  /** Null when there is none. Fails when the folder cannot be read. */
  private async readMarker(root: string) {
    try {
      return /\bid: ([0-9a-f]{32})\b/.exec(await readFile(join(root, MARKER), 'utf8'))?.[1] ?? null
    } catch (error) {
      if (isGone(error)) return null
      throw error
    }
  }

  private async hasKnownFile(root: string) {
    const names = await readdir(root).catch(() => [])
    if (!names.length || this.stopped) return false
    for (const sample of this.store.sampleCopies(root)) if (await stat(join(root, sample)).then((s) => s.isFile(), () => false)) return true
    return false
  }

  /** Written first and remembered after that: a folder that cannot be written to must not wait for a marker it never got. */
  private async mark(root: string, id: string, write: boolean) {
    if (write) await writeAtomic(join(root, MARKER), `${MARKER_TEXT}id: ${id}\r\n`, root)
    if (this.stopped) throw stopping()
    this.store.saveFolderMarker(keyOf(root), id)
  }

  /** Whether LocalSync knows this folder but cannot find it now. Such a folder is never created again without asking. */
  async missing(root: string) {
    if (await this.check(root)) return false
    if (this.stopped) throw stopping()
    return !!this.store.folderMarker(keyOf(root)) || this.store.hasCopies(root)
  }

  /**
   * Accepts a folder: creates it if needed, and remembers its marker. A folder without a marker gets a new one,
   * so the drive that was there before is not mistaken for it when it comes back.
   * `other` is the folder of the other copy, which must not turn out to be the same one.
   */
  async register(root: string, other: string | null) {
    await mkdir(root, { recursive: true })
    await access(root, constants.W_OK)
    const found = await this.readMarker(root)
    if (this.stopped) throw stopping()
    if (found && other && found === this.store.folderMarker(keyOf(other))) {
      throw new HttpError(409, 'same_folder', 'This is the folder of your other copy, or a duplicate of it. Choose an empty folder.')
    }
    const before = this.store.folderMarker(keyOf(root))
    await this.mark(root, found ?? randomBytes(16).toString('hex'), !found)
    // Second copies that were made here before may be on another drive, so they are compared again.
    if (before !== this.store.folderMarker(keyOf(root))) this.store.forgetMirror(root)
    this.store.leaveFolder(keyOf(root), false)
    if (!(await this.check(root))) throw driveMissing()
  }

  /** "Use this folder anyway". Its files that are not there count as deleted from now on. */
  async adopt(root: string, other: string | null) {
    if (await this.check(root)) return
    try {
      await this.register(root, other)
    } catch (error) {
      if (error instanceof HttpError && error.code !== 'drive_missing') throw error
      throw new HttpError(409, 'drive_missing', 'LocalSync cannot create or write to this folder. Connect the drive, or choose another folder.')
    }
  }

  /** Makes sure that files can be written to this folder. Creates it only when it was never used. */
  async open(root: string) {
    if (!(await this.check(root))) return false
    if (this.store.folderMarker(keyOf(root))) return true
    return this.register(root, null).then(() => true, () => false)
  }

  /**
   * The backup folder has changed. Copies in the old one stay listed, and count as long as its drive is connected.
   * - The same folder under a new path, such as a drive that got another letter: its copies move along in the list.
   * - The old folder cannot be found now: it was given up, so phones are asked for those files again. They count
   *   again when it comes back. Nothing is marked as deleted.
   */
  async moved(from: string, to: string) {
    const marker = this.store.folderMarker(keyOf(to))
    for (const root of new Set([from, ...this.store.roots()])) {
      if (keyOf(root) === keyOf(to) || (await this.check(root))) continue
      if (this.stopped) throw stopping()
      if (marker && this.store.folderMarker(keyOf(root)) === marker) this.store.moveCopies(root, to)
      else if (root === from) this.store.leaveFolder(keyOf(root), true)
    }
  }

  /** Whether the folder is, contains or is inside one of the others. */
  async overlaps(path: string, others: string[]) {
    const real = await realPath(path)
    for (const other of others) {
      if (nested(path, other) || nested(real, other)) return true
      if (this.ready(other) && nested(real, await realPath(other))) return true
    }
    return false
  }

  sameDrive(a: string, b: string) {
    const [x, y] = [this.folder(a), this.folder(b)]
    return x.ready && y.ready && x.device !== null && x.device === y.device
  }

  /** Null when the ledger holds a path that leaves its folder. */
  pathOf(copy: Place) {
    const path = join(copy.root, copy.pc_relative_path)
    return insideRoot(copy.root, path) ? path : null
  }

  /** Whether there is a file of this size in the place of the copy. */
  async hasFile(copy: Place, size: number) {
    const path = this.pathOf(copy)
    return !!path && (await stat(path).then((s) => s.isFile() && s.size === size, () => false))
  }

  /**
   * Looks for the copies of these files. Notes those that somebody removed from the PC or replaced.
   * An id only samples large files, so an edited file can share it with its older version. With a
   * checksum only a copy of exactly that content counts, without one the newest copy does.
   */
  async lookup(deviceId: string, wanted: { id: string; sha256?: string }[]): Promise<Lookup> {
    const result: Lookup = { found: new Map(), unavailable: [], returned: new Map() }
    const looked = new Set<string>()
    for (let i = 0; i < wanted.length; i += AT_ONCE) {
      if (this.stopped) throw stopping()
      const batch = wanted.slice(i, i + AT_ONCE).map(({ id, sha256 }) => ({ id, copies: this.store.copies(deviceId, id, sha256) }))
      for (const { copies } of batch) {
        for (const { root } of copies) {
          if (looked.has(root)) continue
          looked.add(root)
          await this.check(root)
        }
      }
      await Promise.all(batch.map(({ id, copies }) => this.sort(result, id, copies)))
    }
    if (this.stopped) throw stopping()
    return result
  }

  private async sort(result: Lookup, id: string, copies: Copy[]) {
    let unavailable = false
    let returned: Copy | null = null
    // Verified ones come first.
    for (const copy of copies) {
      const state = await this.state(copy)
      if (state === 'found') return void result.found.set(id, copy)
      if (state === 'unavailable') unavailable = true
      if (state === 'returned') returned ??= copy
    }
    if (unavailable) result.unavailable.push(id)
    else if (returned) result.returned.set(id, returned)
  }

  private async state(copy: Copy): Promise<'found' | 'unavailable' | 'returned' | null> {
    const path = this.pathOf(copy)
    if (!path || this.stopped || copy.status === 'failed') return null
    const noted = copy.status === 'verified'
    // A folder that was given up does not keep a phone from sending its files again.
    const unavailable = () => (noted && !this.store.folderLeft(keyOf(copy.root)) ? 'unavailable' : null)
    if (!this.folder(copy.root).ready) return unavailable()
    const before = Date.now()
    const info = await stat(path).catch((error: unknown) => (isGone(error) ? null : ('error' as const)))
    if (info && info !== 'error' && info.isFile() && info.size === copy.file_size) {
      if (noted) return 'found'
      return this.strangers.get(path) === `${info.size}:${info.mtimeMs}` ? null : 'returned'
    }
    if (!noted) return null
    // The drive may have gone away a moment ago.
    const there = await this.check(copy.root)
    if (this.stopped) return null
    if (!there || info === 'error') return unavailable()
    if (info?.isFile()) this.store.noteChanged(copy.root, copy.pc_relative_path, info.size, before)
    else this.store.noteMissing(copy.root, copy.pc_relative_path, before)
    return null
  }

  /** Why a copy could not be read. */
  async explain(root: string, error: unknown): Promise<Exclude<ReadResult, object>> {
    if (!(await this.check(root))) return 'unavailable'
    if (isGone(error)) return 'missing'
    // Drives report damaged sectors like this.
    return codeOf(error) === 'EIO' ? 'damaged' : 'unreadable'
  }

  /** Reads the whole copy. `each` runs for every part and can stop it by throwing. */
  async read(copy: Place, each?: (bytes: number) => unknown): Promise<ReadResult> {
    const path = this.pathOf(copy)
    if (!path) return 'unreadable'
    if (!this.ready(copy.root) && !(await this.check(copy.root))) return 'unavailable'
    let own: unknown
    try {
      const hash = await hashFile(path, async (bytes) => {
        try {
          await each?.(bytes)
        } catch (error) {
          own = error
          throw error
        }
      })
      return { hash }
    } catch (error) {
      if (own) throw own
      return this.explain(copy.root, error)
    }
  }

  /** Reads a copy and writes down what was found, for every phone that has this file. */
  async examine(copy: Place, each?: (bytes: number) => unknown): Promise<ReadResult> {
    const before = Date.now()
    const result = await this.read(copy, each)
    this.settle(copy, result, before)
    return result
  }

  settle(copy: Place, result: ReadResult, before: number) {
    if (this.stopped) throw stopping()
    if (typeof result === 'object') this.store.noteChecked(copy.root, copy.pc_relative_path, result.hash, before)
    else if (result === 'missing') this.store.noteMissing(copy.root, copy.pc_relative_path, before)
    else if (result === 'damaged') this.store.noteChecked(copy.root, copy.pc_relative_path, '', before)
  }

  /** Checks a file that was noted as deleted and is there again. Counts it as a copy when it is the same one. */
  async takeBack(copy: Copy, each?: (bytes: number) => unknown) {
    const path = this.pathOf(copy)
    const info = path && (await stat(path).catch(() => null))
    if (!path || !info || info.size !== copy.file_size) return false
    const result = await this.examine(copy, each)
    if (typeof result !== 'object') return false
    if (result.hash === copy.stored_hash) return true
    if (this.strangers.size > 50_000) this.strangers.clear()
    this.strangers.set(path, `${info.size}:${info.mtimeMs}`)
    return false
  }

  /**
   * A copy of these bytes that this phone made before and that is still intact. Its row can say that it was deleted or
   * out of reach, and saving the file a second time would only leave a duplicate.
   */
  async intact(deviceId: string, contentHash: string): Promise<Copy | null> {
    if (this.stopped) throw stopping()
    const copy = this.store.byContent(deviceId, contentHash)
    const path = copy?.pc_relative_path && this.pathOf(copy)
    if (!copy || !path || !(await this.check(copy.root))) return null
    const info = await stat(path).catch(() => null)
    if (!info?.isFile() || info.size !== copy.file_size) return null
    const result = await this.read(copy)
    return typeof result === 'object' && result.hash === copy.stored_hash ? (copy as Copy) : null
  }
}
