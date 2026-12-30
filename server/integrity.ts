import { randomBytes } from 'node:crypto'
import type { IntegrityState, Settings } from '../shared/protocol.ts'
import { driveMissing, giveWay, type Drives } from './drives.ts'
import type { Copy, Store } from './store.ts'
import { HttpError } from './syncs.ts'

const DAY = 24 * 3600_000
/** How much is read while a phone waits for the answer to a quick check. The rest is read in the background. */
const QUICK_BYTES = 64 * 1024 ** 2
const QUICK_MS = 2000
/** How long the answer of a finished job is kept. It gets old, because files can be deleted after the check. */
const ANSWER_LIFE = 5 * 60_000
/** Sorts after every path in a folder. */
const LAST = '\u{10ffff}'

/** A full check. It is stored, so that it can continue after a restart. */
interface Run {
  startedAt: number
  done: number
  bytes: number
  damaged: number
  missing: number
}

interface Notes {
  /** Where the days until the next automatic check start when there was no check yet. */
  since: number
  last: IntegrityState['last']
  run: Run | null
}

interface Job {
  id: string
  total: number
  done: number
  /** Set when every file was read. */
  verified: string[] | null
  touchedAt: number
  finishedAt: number
  stop: AbortController
}

export interface IntegrityTimes {
  /** How often to look whether a check is due. Also the wait after a start. */
  tickMs?: number
  dayMs?: number
  jobLifeMs?: number
}

/**
 * Reads copies again and compares them with their checksums: all of them now and then, and single ones
 * when a phone is about to delete its originals. A damaged file is only marked, never deleted.
 */
export class Integrity {
  private store: Store
  private drives: Drives
  private settings: () => Settings
  private transferring: () => boolean
  private changed: () => void
  private times: Required<IntegrityTimes>
  private notes: Notes
  private closing = new AbortController()
  private running: { stop: AbortController; work: Promise<void>; files: number; bytes: number; part: number } | null = null
  /** At most one per phone. */
  private jobs = new Map<string, Job>()
  private work = new Set<Promise<void>>()
  /** Files that are back after they were noted as deleted, and are too large to check while the phone waits. */
  private returned = new Map<string, Copy>()
  private returning = false
  private timers: NodeJS.Timeout[]
  private savedAt = 0
  private shownAt = 0

  constructor(store: Store, drives: Drives, settings: () => Settings, transferring: () => boolean, changed: () => void, times: IntegrityTimes = {}) {
    this.store = store
    this.drives = drives
    this.settings = settings
    this.transferring = transferring
    this.changed = changed
    this.times = { tickMs: 10 * 60_000, dayMs: DAY, jobLifeMs: 60_000, ...times }
    this.notes = store.readNote<Notes>('integrity') ?? { since: Date.now(), last: null, run: null }
    this.save()
    this.timers = [
      setInterval(() => this.tick(), this.times.tickMs),
      setInterval(() => this.sweep(), Math.min(5000, this.times.jobLifeMs / 2)),
    ]
  }

  /** A phone is waiting for its files to be checked. */
  get answering() {
    return [...this.jobs.values()].some((j) => !j.verified)
  }

  async stop() {
    for (const t of this.timers) clearInterval(t)
    if (this.notes.run) this.save()
    this.closing.abort()
    await Promise.all([this.running?.work, ...this.work])
  }

  private save() {
    this.savedAt = Date.now()
    this.store.writeNote('integrity', this.notes)
  }

  private show() {
    if (Date.now() - this.shownAt < 1000) return
    this.shownAt = Date.now()
    this.changed()
  }

  view(): IntegrityState {
    const { run, last } = this.notes
    if (!this.running || !run) return { running: false, done: 0, total: 0, bytesDone: 0, bytesTotal: 0, last }
    const { files, bytes, part } = this.running
    return { running: true, done: run.done, total: Math.max(files, run.done), bytesDone: Math.min(run.bytes + part, bytes), bytesTotal: bytes, last }
  }

  private tick() {
    if (this.running) return
    const { since, last, run } = this.notes
    const days = this.settings().integrityDays
    if (!run && (!days || Date.now() - Math.max(since, last?.at ?? 0) < days * this.times.dayMs)) return
    void this.start().catch(() => {
      // The drive is not connected, so it is tried again later.
    })
  }

  /** Starts a full check, or continues the one that was running when LocalSync was closed. */
  async start() {
    // One that was stopped a moment ago may still be ending.
    if (this.running?.stop.signal.aborted) await this.running.work
    if (this.running) return
    if (!(await this.drives.check(this.settings().root))) throw driveMissing()
    if (this.running || this.closing.signal.aborted) return
    const run = (this.notes.run ??= { startedAt: Date.now(), done: 0, bytes: 0, damaged: 0, missing: 0 })
    const left = this.store.leftToCheck(run.startedAt)
    const stop = new AbortController()
    this.running = { stop, work: Promise.resolve(), files: run.done + left.files, bytes: run.bytes + left.bytes, part: 0 }
    this.save()
    this.changed()
    this.running.work = this.readAll(run, AbortSignal.any([stop.signal, this.closing.signal]))
      .catch((error) => {
        if (!stop.signal.aborted && !this.closing.signal.aborted) console.error('The check of all files stopped:', error)
      })
      .finally(() => {
        this.running = null
        if (!this.closing.signal.aborted) this.changed()
      })
  }

  /** Stopped by the user. The next automatic check waits for the full time again. */
  cancel() {
    this.running?.stop.abort()
    this.notes.run = null
    this.notes.since = Date.now()
    this.save()
    this.changed()
  }

  private async readAll(run: Run, signal: AbortSignal) {
    const rest = giveWay(() => this.transferring() || this.answering, signal)
    let after = { root: '', path: '' }
    for (;;) {
      await rest()
      // Yields to requests, also when many files are skipped.
      await new Promise(setImmediate)
      signal.throwIfAborted()
      const next = this.store.nextToCheck(after, run.startedAt)
      if (!next) break
      after = { root: next.root, path: next.pc_relative_path }
      if (!this.drives.ready(next.root)) {
        after.path = LAST
        continue
      }
      // Files that were noted as deleted are only read when something is there again.
      if (!next.expected && !(await this.drives.hasFile(next, next.size))) continue
      const result = await this.drives.examine(next, async (bytes) => {
        if (this.running && next.expected) this.running.part += bytes
        this.show()
        await rest()
      })
      signal.throwIfAborted()
      if (result === 'unavailable') after.path = LAST
      if (this.running) this.running.part = 0
      if (!next.expected || result === 'unavailable' || result === 'unreadable') continue
      run.done++
      run.bytes += next.size
      if (result === 'missing') run.missing++
      else if (result === 'damaged' || !this.store.isIntact(next.root, next.pc_relative_path)) run.damaged++
      // The files note for themselves that they were checked, so the numbers may be a little old after a crash.
      if (Date.now() - this.savedAt > 2000) this.save()
      this.show()
    }
    const { done: checked, damaged, missing } = run
    // What is left could not be read: its drive is not connected, or another program has locked the file.
    this.notes.last = { at: Date.now(), checked, damaged, missing, unavailable: this.store.leftToCheck(run.startedAt).files }
    this.notes.run = null
    this.save()
  }

  /** One file, for the console. */
  async checkOne(copy: Pick<Copy, 'id' | 'root' | 'pc_relative_path'>) {
    const result = await this.drives.examine(copy, () => this.closing.signal.throwIfAborted())
    if (result === 'unavailable') throw new HttpError(409, 'drive_missing', 'The drive with this file is not connected.')
    if (result === 'unreadable') throw new HttpError(409, 'unreadable', 'This file cannot be read right now. Another program may be using it.')
    this.changed()
    return { status: this.store.file(copy.id)!.status }
  }

  /**
   * Which of these files have a copy. This only looks whether the files are there.
   *
   * Older versions noted files as deleted when their drive was not connected. When such a file is there
   * again, its checksum decides. Small amounts are read at once. The rest is read in the background and
   * reported as `pending` until then: not verified yet, but copying it again would be a waste.
   */
  async check(deviceId: string, ids: string[]) {
    const { found, unavailable, returned } = await this.drives.lookup(deviceId, ids.map((id) => ({ id })))
    const verified = new Set(found.keys())
    const pending: string[] = []
    const until = Date.now() + QUICK_MS
    let bytes = QUICK_BYTES
    for (const [id, copy] of returned) {
      if (copy.file_size <= bytes && Date.now() < until) {
        bytes -= copy.file_size
        if (await this.drives.takeBack(copy, () => this.closing.signal.throwIfAborted())) verified.add(id)
      } else {
        this.returned.set(`${copy.root}|${copy.pc_relative_path}`, copy)
        pending.push(id)
      }
    }
    if (this.returned.size && !this.returning) this.track(this.takeBackAll())
    if (returned.size) this.changed()
    return { verified: ids.filter((id) => verified.has(id)), unavailable, pending }
  }

  private async takeBackAll() {
    this.returning = true
    const rest = giveWay(() => this.transferring() || this.answering, this.closing.signal)
    try {
      for (const [key, copy] of this.returned) {
        await rest()
        await this.drives.takeBack(copy, rest)
        this.returned.delete(key)
        this.show()
      }
    } finally {
      this.returning = false
    }
  }

  private track(work: Promise<void>) {
    const tracked = work
      .catch((error) => {
        if (!this.closing.signal.aborted) console.error(error)
      })
      .finally(() => this.work.delete(tracked))
    this.work.add(tracked)
  }

  /** A phone asks before it deletes its originals, so every byte is read from the file again. */
  startJob(deviceId: string, ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 200_000 || !ids.every((id) => typeof id === 'string')) {
      throw new HttpError(400, 'bad_request', 'Expected a list of files.')
    }
    this.dropDevice(deviceId)
    const unique = [...new Set<string>(ids)]
    const job: Job = {
      id: randomBytes(16).toString('hex'), total: unique.length, done: 0, verified: null,
      touchedAt: Date.now(), finishedAt: 0, stop: new AbortController(),
    }
    this.jobs.set(deviceId, job)
    const signal = AbortSignal.any([job.stop.signal, this.closing.signal])
    this.track(this.runJob(deviceId, job, unique, signal).catch((error) => {
      if (signal.aborted) return
      if (this.jobs.get(deviceId) === job) this.jobs.delete(deviceId)
      throw error
    }))
    return { jobId: job.id }
  }

  private async runJob(deviceId: string, job: Job, ids: string[], signal: AbortSignal) {
    const intact: string[] = []
    for (const id of ids) {
      signal.throwIfAborted()
      // Files with the same id are different versions of one file. Without knowing which one the phone has, all must be good.
      const copies = this.store.copies(deviceId, id)
      let good = copies.length > 0
      for (const copy of copies) {
        if (copy.status === 'deleted_on_pc') good = (await this.drives.takeBack(copy, () => signal.throwIfAborted())) && good
        else {
          const result = await this.drives.examine(copy, () => signal.throwIfAborted())
          good = typeof result === 'object' && result.hash === copy.stored_hash && good
        }
      }
      if (good) intact.push(id)
      job.done++
    }
    signal.throwIfAborted()
    // Reading can take long. Files that went away since then do not count.
    const { found } = await this.drives.lookup(deviceId, intact.map((id) => ({ id })))
    signal.throwIfAborted()
    job.verified = intact.filter((id) => found.has(id))
    job.finishedAt = Date.now()
    this.changed()
  }

  pollJob(deviceId: string, id: string) {
    this.sweep()
    const job = this.jobs.get(deviceId)
    if (job?.id !== id) throw new HttpError(404, 'no_job', 'This check has ended. Start it again.')
    job.touchedAt = Date.now()
    return { done: job.done, total: job.total, finished: !!job.verified, verified: job.verified ?? [] }
  }

  private sweep() {
    const now = Date.now()
    for (const [deviceId, job] of this.jobs) {
      if (now - job.touchedAt > this.times.jobLifeMs || (job.verified && now - job.finishedAt > ANSWER_LIFE)) this.dropDevice(deviceId)
    }
  }

  dropDevice(deviceId: string) {
    this.jobs.get(deviceId)?.stop.abort()
    this.jobs.delete(deviceId)
  }
}
