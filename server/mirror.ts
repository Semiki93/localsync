import { createHash } from 'node:crypto'
import { link, open, readdir, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { SPACE_BUFFER, type MirrorState, type Settings } from '../shared/protocol.ts'
import { giveWay, isGone, type Drives, type ReadResult } from './drives.ts'
import { hashFile, insideRoot, makeFolder } from './files.ts'
import type { Copy, Store } from './store.ts'

const TEMP = '.localsync_tmp'
const PART = 'second-copy.part'
const PART_SIZE = 1 << 20
/** Counting asks the whole list, and the console wants to know several times per second. */
const COUNT_LIFE = 1000

/** A problem with the original. The other files can still be copied. */
class SourceProblem extends Error {}
/** A problem with the folder for the second copy. The message is shown to the user. */
class MirrorProblem extends Error {}
/** The drive went away. That is not a problem: the copy continues when it is back. */
class MirrorGone extends Error {}

interface Source {
  root: string
  /** The same in both folders, unless another file has the name already. */
  relative: string
  size: number
  hash: string
}

/**
 * Keeps a second copy of the backup in another folder. It only ever adds files: deleting or damaging
 * something in the backup must not reach the second copy. When backup folders were changed over time, files from
 * both can have the same path. Then the later one gets a number, like any other name that is taken.
 */
export class Mirror {
  private store: Store
  private drives: Drives
  private settings: () => Settings
  private busy: () => boolean
  private changed: () => void
  private stopped = false
  private running: { stop: AbortController; work: Promise<void> } | null = null
  private again = false
  private error: string | null = null
  private count = { root: '', until: 0, files: 0, bytes: 0 }
  /** Contact lists that were compared already. They are not in the ledger. */
  private lists = new Set<string>()
  private timer: NodeJS.Timeout

  constructor(store: Store, drives: Drives, settings: () => Settings, busy: () => boolean, changed: () => void) {
    this.store = store
    this.drives = drives
    this.settings = settings
    this.busy = busy
    this.changed = changed
    // Catches files that did not come with a sync, such as repaired ones.
    this.timer = setInterval(() => {
      if (!this.error && this.pending(this.settings().mirrorRoot).files) this.start()
    }, 60_000)
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.running?.stop.abort()
    await this.running?.work
  }

  private pending(root: string | null) {
    if (!root) return { files: 0, bytes: 0 }
    const started = performance.now()
    if (this.count.root !== root || started > this.count.until) {
      const waiting = this.store.waitingForMirror(root)
      const now = performance.now()
      // A long list takes longer to count, so its number is used longer.
      this.count = { root, until: now + COUNT_LIFE + (now - started) * 20, ...waiting }
    }
    return this.count
  }

  view(): MirrorState {
    const { root, mirrorRoot } = this.settings()
    const { files, bytes } = this.pending(mirrorRoot)
    const last = this.store.readNote<{ root: string; at: number }>('mirror')
    return {
      root: mirrorRoot,
      ready: !!mirrorRoot && this.drives.ready(mirrorRoot),
      running: !!this.running,
      pending: files,
      pendingBytes: bytes,
      lastAt: last && last.root === mirrorRoot ? last.at : null,
      error: mirrorRoot ? this.error : null,
      sameDrive: !!mirrorRoot && this.drives.sameDrive(root, mirrorRoot),
    }
  }

  /** The folder was changed or turned off. */
  reset() {
    this.error = null
    this.count.until = 0
    this.lists.clear()
    this.running?.stop.abort()
    this.start()
  }

  /** Copies everything that is missing. Safe to call at any time. */
  start() {
    const { mirrorRoot } = this.settings()
    if (this.stopped) return
    if (this.running) {
      this.again = true
      return
    }
    if (!mirrorRoot) return
    this.again = false
    const stop = new AbortController()
    this.running = { stop, work: Promise.resolve() }
    this.running.work = this.run(mirrorRoot, stop.signal)
      .then(
        () => void (this.error = null),
        (error) => {
          if (stop.signal.aborted) return
          if (error instanceof MirrorGone) return void (this.error = null)
          this.error = error instanceof MirrorProblem ? error.message : 'The second copy stopped because of an unexpected problem.'
          if (!(error instanceof MirrorProblem)) console.error('The second copy stopped:', error)
        },
      )
      .finally(() => {
        this.running = null
        this.count.until = 0
        if (this.stopped) return
        this.changed()
        if (this.again) this.start()
      })
    this.changed()
  }

  private async run(mirror: string, signal: AbortSignal) {
    const rest = giveWay(this.busy, signal)
    await rest()
    if (!(await this.drives.open(mirror))) return
    signal.throwIfAborted()
    const temp = join(mirror, TEMP)
    await this.toMirror(mirror, () => makeFolder(mirror, temp))
    await rm(join(temp, PART), { force: true }).catch(() => {})

    let copied = !this.view().lastAt
    const skipped = new Set<string>()
    for (let after = 0; ; ) {
      await rest()
      // Yields to requests, also when many files are skipped.
      await new Promise(setImmediate)
      signal.throwIfAborted()
      const copy = this.store.nextForMirror(mirror, after, [...skipped])
      if (!copy) break
      if (!this.drives.ready(copy.root)) {
        // Continues when that drive is back.
        skipped.add(copy.root)
        continue
      }
      after = copy.id
      if (!insideRoot(copy.root, join(copy.root, copy.pc_relative_path))) continue
      copied = (await this.copyFile(mirror, copy, rest, signal)) || copied
    }
    await this.copyLists(mirror, rest, signal)
    signal.throwIfAborted()
    if (copied) this.store.writeNote('mirror', { root: mirror, at: Date.now() })
  }

  private async copyFile(mirror: string, copy: Copy, rest: () => Promise<void>, signal: AbortSignal) {
    const before = Date.now()
    let result: ReadResult
    try {
      const source = { root: copy.root, relative: copy.pc_relative_path, size: copy.file_size, hash: copy.stored_hash }
      const hash = await this.copy(mirror, source, rest)
      signal.throwIfAborted()
      if (hash === copy.stored_hash) {
        this.store.noteMirrored(copy, mirror)
        this.changed()
        return true
      }
      result = { hash }
    } catch (error) {
      if (!(error instanceof SourceProblem)) throw error
      result = await this.drives.explain(copy.root, error.cause)
    }
    signal.throwIfAborted()
    // Damaged or deleted in the backup, so the phone can send it again.
    this.drives.settle(copy, result, before)
    this.changed()
    return false
  }

  /** Runs a step on the drive with the second copy, and explains problems with it. */
  private async toMirror<T>(mirror: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step()
    } catch (error) {
      if (error instanceof MirrorProblem || error instanceof MirrorGone) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new MirrorProblem('The drive with the second copy is full.')
      if (await this.drives.check(mirror)) {
        console.error('The second copy could not be written:', error)
        throw new MirrorProblem('LocalSync cannot write to the folder for the second copy. Check the drive, then try again.')
      }
      throw new MirrorGone()
    }
  }

  /** Where the file goes. `done` when it is there already. A name that another file has is never used again. */
  private async place(mirror: string, source: Source, rest: () => Promise<void>) {
    const ext = extname(source.relative)
    const stem = join(mirror, source.relative.slice(0, source.relative.length - ext.length))
    for (let n = 1; ; n++) {
      const target = n === 1 ? stem + ext : `${stem} (${n})${ext}`
      if (!insideRoot(mirror, target)) throw new Error('Path leaves the folder for the second copy')
      const info = await stat(target).catch((error) => {
        if (isGone(error)) return null
        throw error
      })
      if (!info) return { target, done: false }
      if (!info.isFile() || info.size !== source.size) continue
      let stop: unknown
      const same = await hashFile(target, () => rest().catch((error) => {
        stop = error
        throw error
      })).then((hash) => hash === source.hash, () => false)
      if (stop) throw stop
      if (same) return { target, done: true }
    }
  }

  /** Returns the checksum of what was read. Nothing was kept when it is not the expected one. */
  private async copy(mirror: string, source: Source, rest: () => Promise<void>): Promise<string> {
    const { done } = await this.guarded(mirror, () => this.place(mirror, source, rest))
    if (done) return source.hash
    const space = await this.toMirror(mirror, () => statfs(mirror))
    if (space.bavail * space.bsize < source.size + SPACE_BUFFER) {
      throw new MirrorProblem('There is not enough free space on the drive with the second copy.')
    }

    const part = join(mirror, TEMP, PART)
    const from = await open(join(source.root, source.relative), 'r').catch((cause) => {
      throw new SourceProblem('open', { cause })
    })
    let kept = false
    try {
      const to = await this.toMirror(mirror, () => open(part, 'w'))
      try {
        const hash = await this.pour(mirror, from, to, rest)
        if (hash !== source.hash) return hash
        await this.toMirror(mirror, async () => {
          const { atime, mtime } = await from.stat()
          await to.utimes(atime, mtime)
          await to.sync()
        })
      } finally {
        await to.close().catch(() => {})
      }
      // Read back, because a failing drive may not store what it was given.
      if ((await this.guarded(mirror, () => hashFile(part, rest))) !== source.hash) {
        throw new MirrorProblem('A file in the second copy did not match its checksum. The drive may be failing.')
      }
      await this.guarded(mirror, () => this.keep(mirror, source, part, rest))
      kept = true
      return source.hash
    } finally {
      await from.close().catch(() => {})
      if (!kept) await rm(part, { force: true }).catch(() => {})
    }
  }

  /** Like `toMirror`, for steps that can also be stopped. */
  private async guarded<T>(mirror: string, step: () => Promise<T>): Promise<T> {
    try {
      return await step()
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error
      return this.toMirror(mirror, () => Promise.reject(error))
    }
  }

  private async pour(mirror: string, from: FileHandle, to: FileHandle, rest: () => Promise<void>) {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(PART_SIZE)
    for (;;) {
      const { bytesRead } = await from.read(buffer, 0, buffer.length).catch((cause) => {
        throw new SourceProblem('read', { cause })
      })
      if (!bytesRead) return hash.digest('hex')
      const data = buffer.subarray(0, bytesRead)
      hash.update(data)
      await this.toMirror(mirror, () => to.writeFile(data))
      await rest()
    }
  }

  /** Gives the finished file its name. A link fails when the name was taken a moment ago, where renaming would overwrite. */
  private async keep(mirror: string, source: Source, part: string, rest: () => Promise<void>) {
    for (;;) {
      const { target, done } = await this.place(mirror, source, rest)
      if (done) return
      await makeFolder(mirror, dirname(target))
      try {
        await link(part, target)
        await rm(part, { force: true }).catch(() => {})
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        // Drives with FAT or exFAT have no links. Nothing else writes here, so looking first is enough.
        if (await stat(target).then(() => true, (e) => !isGone(e))) continue
        await rename(part, target)
      }
      // Without this, a power cut could take back the new name after it was noted. Windows does it by itself.
      if (process.platform !== 'win32') {
        const folder = await open(dirname(target), 'r')
        await folder.sync().catch(() => {})
        await folder.close()
      }
      return
    }
  }

  /** The dated files with all contacts. */
  private async copyLists(mirror: string, rest: () => Promise<void>, signal: AbortSignal) {
    for (const { root, folder } of this.store.contactFolders()) {
      const dir = join(root, folder)
      if (!insideRoot(root, dir) || !this.drives.ready(root)) continue
      const names = await readdir(dir).catch(() => [])
      for (const name of names.filter((n) => /^contacts_\d{4}-\d\d-\d\d(_\d{6})?\.vcf$/.test(n))) {
        await rest()
        const path = join(dir, name)
        const info = await stat(path).catch(() => null)
        const key = info && `${path}|${info.size}|${info.mtimeMs}`
        if (!key || this.lists.has(key)) continue
        // They have no checksum of their own, so reading twice has to give the same result.
        const hash = await hashFile(path).catch(() => null)
        if (!hash) continue
        const copied = await this.copy(mirror, { root, relative: join(folder, name), size: info.size, hash }, rest).catch((error) => {
          if (error instanceof SourceProblem) return null
          throw error
        })
        signal.throwIfAborted()
        if (copied === hash) this.lists.add(key)
      }
    }
  }
}
