import { open, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError } from './syncs.ts'

export const SECURITY = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const PART = 256 * 1024

interface SendOptions {
  /** Without quotes. Must change when the content changes. */
  etag: string
  headers: Record<string, string>
  /** Waits when a speed limit is set. */
  pace?: (bytes: number) => Promise<void>
  /** Called with the place in the file of each part that is on its way. */
  sent?: (start: number, end: number) => void
  signal?: AbortSignal
}

export async function openCopy(path: string) {
  try {
    const handle = await open(path, 'r')
    const info = await handle.stat().catch(() => null)
    if (info?.isFile()) return { handle, size: info.size, changedAt: info.mtimeMs }
    await handle.close()
  } catch {
    // Missing or locked, which is the same for whoever asks.
  }
  throw new HttpError(404, 'no_file', 'This file is no longer in its folder.')
}

/** The part that a Range header asks for. Null is the whole file, which is also the answer to a header that makes no sense. */
function wanted(range: string | undefined, size: number): { start: number; end: number } | 'outside' | null {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range?.trim() ?? '') ?? []
  if (!from && !to) return null
  if (!from) return Number(to) && size ? { start: Math.max(0, size - Number(to)), end: size } : 'outside'
  if (to && Number(to) < Number(from)) return null
  if (Number(from) >= size) return 'outside'
  return { start: Number(from), end: to ? Math.min(size, Number(to) + 1) : size }
}

/** Resolves when there is room for more, or when nobody is listening any more. */
const drained = (res: ServerResponse) =>
  new Promise<void>((done) => {
    const go = () => {
      res.off('drain', go)
      res.off('close', go)
      done()
    }
    res.on('drain', go)
    res.on('close', go)
  })

/** Sends an open file, or the part that was asked for, and always closes it. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, handle: FileHandle, size: number, options: SendOptions) {
  const { pace, sent, signal } = options
  const stop = () => void res.destroy()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    if (signal?.aborted) throw new HttpError(409, 'not_active', 'This has stopped.')
    const etag = `"${options.etag}"`
    const headers = { ...SECURITY, 'Cache-Control': 'private, no-cache', ...options.headers, ETag: etag, 'Accept-Ranges': 'bytes' }
    if (req.headers['if-none-match'] === etag) return void res.writeHead(304, headers).end()
    const condition = req.headers['if-range']
    const part = !condition || condition === etag ? wanted(req.headers.range, size) : null
    if (part === 'outside') {
      return void res.writeHead(416, { ...SECURITY, 'Content-Range': `bytes */${size}`, 'Content-Length': 0, 'Cache-Control': 'no-store' }).end()
    }
    const { start, end } = part ?? { start: 0, end: size }
    res.writeHead(part ? 206 : 200, {
      ...headers,
      'Content-Length': end - start,
      ...(part && { 'Content-Range': `bytes ${start}-${end - 1}/${size}` }),
    })
    for (let at = start; at < end; ) {
      // A new buffer each time, because the last one may still wait to be sent.
      const buffer = Buffer.allocUnsafe(Math.min(PART, end - at))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, at)
      // The file became shorter. Only a broken connection tells the other side that something is missing.
      if (!bytesRead) return stop()
      await pace?.(bytesRead)
      if (res.destroyed) return
      const room = res.write(buffer.subarray(0, bytesRead))
      at += bytesRead
      if (!room) await drained(res)
      if (res.destroyed) return
      sent?.(at - bytesRead, at)
    }
    res.end()
  } catch (error) {
    if (!res.headersSent) throw error
    // Too late for an error message, so the connection breaks instead.
    stop()
  } finally {
    signal?.removeEventListener('abort', stop)
    await handle.close().catch(() => {})
  }
}
