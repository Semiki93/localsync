import { createSHA256 } from 'hash-wasm'
import { CHUNK_SIZE, manifestText, type Receipt, type SyncStatus } from '../../shared/protocol.ts'
import { ApiError, authed, authedPost, checkReceipt, sha256 } from './api.ts'
import { HASH_KEY, makePreviews, type LocalItem } from './library.ts'
import { put } from './storage.ts'

export type Phase = 'asking' | 'waiting' | 'copying' | 'verifying' | 'completed' | 'declined' | 'cancelled' | 'interrupted'

export interface Progress {
  phase: Phase
  items: LocalItem[]
  done: Set<string>
  current: LocalItem | null
  bytesDone: number
  bytesTotal: number
  speed: number
  failed: string[]
  reconnecting: boolean
  message: string
}

const RETRY_FOR = 120_000
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

class Stopped extends Error {
  phase: Phase
  constructor(phase: Phase, message = '') {
    super(message)
    this.phase = phase
  }
}

export class Transfer {
  progress: Progress
  private listener: (p: Progress) => void
  private onSynced: (id: string) => void
  private sessionId = ''
  private cancelled = false
  private controller = new AbortController()
  private meter: { at: number; bytes: number }[] = []
  private verified = 0

  constructor(items: LocalItem[], listener: (p: Progress) => void, onSynced: (id: string) => void) {
    this.listener = listener
    this.onSynced = onSynced
    this.progress = {
      phase: 'asking',
      items,
      done: new Set(),
      current: null,
      bytesDone: 0,
      bytesTotal: items.reduce((n, i) => n + i.size, 0),
      speed: 0,
      failed: [],
      reconnecting: false,
      message: '',
    }
  }

  private update(change: Partial<Progress>) {
    this.progress = { ...this.progress, ...change }
    this.listener(this.progress)
  }

  async cancel() {
    this.cancelled = true
    this.controller.abort()
    if (this.sessionId) await authedPost('/sync/cancel', { sessionId: this.sessionId }).catch(() => {})
  }

  private check() {
    if (this.cancelled) throw new Stopped('cancelled')
  }

  /** Repeats a step while the connection is down. Other errors pass straight through. */
  private async steady<T>(step: () => Promise<T>): Promise<T> {
    const started = Date.now()
    for (let wait = 1000; ; wait = Math.min(wait * 2, 8000)) {
      this.check()
      try {
        const result = await step()
        if (this.progress.reconnecting) this.update({ reconnecting: false })
        return result
      } catch (error) {
        this.check()
        const offline = !(error instanceof ApiError) || error.code === 'short_chunk' || error.code === 'busy'
        if (!offline || error instanceof Stopped) throw error
        if (Date.now() - started > RETRY_FOR) throw new Stopped('interrupted', 'The PC stayed out of reach. Finished files are safe.')
        this.update({ reconnecting: true, speed: 0 })
        await pause(wait)
      }
    }
  }

  async run() {
    let lock: WakeLockSentinel | null = null
    const keepAwake = async () => {
      if (document.visibilityState === 'visible') lock = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null
    }
    document.addEventListener('visibilitychange', keepAwake)
    try {
      await keepAwake()
      await this.work()
    } catch (error) {
      if (error instanceof Stopped) this.update({ phase: error.phase, message: error.message })
      else if (error instanceof ApiError && error.code === 'not_active') {
        const phase = (error.body.status as SyncStatus) === 'cancelled' ? 'cancelled' : 'interrupted'
        this.update({ phase, message: phase === 'cancelled' ? 'The sync was stopped on the PC.' : 'The sync stopped on the PC.' })
      } else {
        this.update({ phase: 'interrupted', message: error instanceof Error ? error.message : 'The sync stopped.' })
      }
    } finally {
      document.removeEventListener('visibilitychange', keepAwake)
      await (lock as WakeLockSentinel | null)?.release().catch(() => {})
    }
    return this.progress
  }

  private async work() {
    const { items } = this.progress
    const manifest = items.map(({ file, ...i }) => i)
    const previews = await makePreviews(items)
    this.check()
    const { requestId } = await authedPost<{ requestId: string }>('/sync/request', { items: manifest, previews })
    this.sessionId = requestId
    if (this.cancelled) {
      await this.cancel()
      this.check()
    }
    this.update({ phase: 'waiting' })

    let acceptToken: string | null = null
    while (!acceptToken) {
      await pause(800)
      const poll = await this.steady(() => authed<{ status: SyncStatus; acceptToken: string | null }>(`/sync/request/${requestId}`))
      if (poll.status === 'declined') throw new Stopped('declined')
      if (poll.status !== 'waiting' && poll.status !== 'accepted') throw new Stopped('interrupted', 'Nobody answered on the PC in time.')
      acceptToken = poll.acceptToken
    }

    const digest = await sha256(manifestText(manifest))
    const plan = await authedPost<{ missing: string[]; resume: Record<string, number>; already: Receipt[] }>('/sync/manifest', {
      sessionId: requestId,
      acceptToken,
      digest,
    })
    const known = new Map(items.map((i) => [i.id, i]))
    for (const receipt of plan.already) if (await checkReceipt(receipt, receipt.id)) await this.markSynced(receipt, known.get(receipt.id))
    const missing = new Set(plan.missing)
    const queue = items.filter((i) => missing.has(i.id))
    this.update({ phase: 'copying', items: queue, done: new Set(), bytesTotal: queue.reduce((n, i) => n + i.size, 0) })

    for (const [index, item] of queue.entries()) {
      this.check()
      this.update({ current: item })
      const last = index === queue.length - 1
      let receipt: Receipt | null = null
      for (let attempt = 0; attempt < 2 && !receipt; attempt++) {
        try {
          receipt = await this.upload(item, attempt ? 0 : (plan.resume[item.id] ?? 0), last)
        } catch (error) {
          const unreadable = error instanceof DOMException && error.name === 'NotReadableError'
          if (!unreadable && !(error instanceof ApiError && error.code === 'checksum')) throw error
          if (unreadable) break
        }
      }
      if (receipt && (await this.markSynced(receipt, item))) {
        this.verified += item.size
        this.update({ done: new Set(this.progress.done).add(item.id), bytesDone: this.verified })
      } else {
        this.verified += item.size
        this.update({ failed: [...this.progress.failed, item.name], bytesDone: this.verified })
      }
    }
    this.update({ phase: 'verifying', current: null, speed: 0 })
    await this.steady(() => authedPost('/sync/complete', { sessionId: requestId }))
    this.update({ phase: 'completed' })
  }

  /** False when the receipt is for other content, for example because the document was edited in the meantime. */
  private async markSynced(receipt: Receipt, item?: LocalItem) {
    if (item?.sha256) {
      if (receipt.sha256 !== item.sha256) return false
      await put('synced', HASH_KEY + item.sha256, receipt.syncedAt)
      this.onSynced(HASH_KEY + item.sha256)
    }
    await put('synced', receipt.id, receipt.syncedAt)
    this.onSynced(receipt.id)
    return true
  }

  private async upload(item: LocalItem, offset: number, last: boolean): Promise<Receipt> {
    const hasher = await createSHA256()
    let hashed = 0
    const hashTo = async (end: number) => {
      while (hashed < end) {
        this.check()
        const stop = Math.min(end, hashed + CHUNK_SIZE)
        hasher.update(new Uint8Array(await item.file.slice(hashed, stop).arrayBuffer()))
        hashed = stop
      }
    }
    let digest = ''
    let uncertain = false
    for (;;) {
      const state: { offset: number; receipt?: Receipt } = await this.steady(async () => {
        if (uncertain) {
          // After a dropped connection only the PC knows how much it kept.
          const known = await authed<{ offset: number; receipt?: Receipt }>(`/sync/blob/${item.id}`, { headers: { 'X-Session': this.sessionId } })
          uncertain = false
          offset = known.offset
          if (known.receipt) {
            await hashTo(item.size)
            digest ||= hasher.digest('hex')
            return known
          }
        }
        const end = Math.min(item.size, offset + CHUNK_SIZE)
        const final = end === item.size
        await hashTo(offset)
        // The last part carries the checksum. Earlier parts can be hashed while they are sent.
        if (final) {
          await hashTo(end)
          digest ||= hasher.digest('hex')
          if (last) this.update({ phase: 'verifying' })
        }
        const body = item.file.slice(offset, end)
        const send = authed<{ offset: number; receipt?: Receipt }>(`/sync/blob/${item.id}`, {
          method: 'PUT',
          body,
          signal: this.controller.signal,
          headers: { 'X-Session': this.sessionId, 'X-Chunk-Offset': String(offset), 'X-Content-SHA256': digest },
        })
        try {
          const [reply] = await Promise.all([send, hashTo(end)])
          return reply
        } catch (error) {
          await send.catch(() => {})
          if (error instanceof DOMException && error.name === 'NotReadableError') throw new ApiError(422, { code: 'checksum' })
          uncertain = !(error instanceof ApiError) || error.code === 'short_chunk' || error.code === 'busy'
          if (error instanceof ApiError && error.code === 'wrong_offset') return { offset: error.body.offset as number }
          throw error
        }
      })
      this.measure(Math.max(0, state.offset - offset))
      offset = state.offset
      if (state.receipt) {
        if (!(await checkReceipt(state.receipt, item.id, digest))) throw new Stopped('interrupted', 'The PC sent a receipt that could not be confirmed.')
        return state.receipt
      }
      this.update({ bytesDone: this.verified + offset })
    }
  }

  private measure(bytes: number) {
    const now = Date.now()
    this.meter.push({ at: now, bytes })
    while (this.meter.length > 2 && now - this.meter[0].at > 5000) this.meter.shift()
    const span = (now - this.meter[0].at) / 1000
    if (span > 0.3) this.update({ speed: this.meter.slice(1).reduce((n, m) => n + m.bytes, 0) / span })
  }
}
