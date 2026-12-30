import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, join } from 'node:path'
import type { GalleryFilters, GalleryPage } from '../shared/protocol.ts'
import { exifThumb, withOrientation } from './exifThumb.ts'
import { SECURITY, openCopy, sendFile } from './serve.ts'
import type { Store } from './store.ts'
import { HttpError } from './syncs.ts'

/**
 * The only types that are shown inside the console. This origin can approve phones, so a file that could
 * run scripts (SVG, HTML, PDF) must never be opened here. Everything else is a download.
 */
const IMAGES = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.avif', '.bmp'])
const PLAYABLE: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
}
const MAX_THUMB = 200_000
const MAX_PAGE = 500

/** The type of an image by its first bytes, because a name can lie. */
function imageType(head: Buffer) {
  const text = (from: number, to: number) => head.toString('latin1', from, to)
  if (text(0, 3) === '\xff\xd8\xff') return 'image/jpeg'
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (/^GIF8[79]a/.test(text(0, 6))) return 'image/gif'
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp'
  if (text(4, 8) === 'ftyp' && /^(.{4})*?avi[fs]/s.test(text(8, 12) + '    ' + text(16, 64))) return 'image/avif'
  if (text(0, 2) === 'BM') return 'image/bmp'
  return null
}

/** Phones allow names that a header cannot carry, so the full name goes into the second form. */
function disposition(kind: 'inline' | 'attachment', name: string) {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const full = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${plain}"; filename*=UTF-8''${full}`
}

/** Start and end of a month in local time. */
function monthRange(month: string): [number, number] {
  const [, year, number] = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month) ?? []
  if (!year || Number(year) < 1000) throw new HttpError(400, 'bad_month', 'This month is not valid.')
  return [new Date(Number(year), Number(number) - 1, 1).getTime(), new Date(Number(year), Number(number), 1).getTime()]
}

function readCursor(text: string): [number, number] {
  try {
    const value = JSON.parse(Buffer.from(text, 'base64url').toString())
    if (Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n))) return [value[0], value[1]]
  } catch {
    // Falls through to the error below.
  }
  throw new HttpError(400, 'bad_cursor', 'This page is not valid. Load the gallery again.')
}

/** Lists backed up files for browsing, and serves them to the console. */
export class Gallery {
  private store: Store
  private thumbs: string

  constructor(store: Store, dataDir: string) {
    this.store = store
    this.thumbs = join(dataDir, 'thumbs')
  }

  page(query: URLSearchParams): GalleryPage {
    const get = (name: string) => query.get(name) ?? ''
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(get('limit'))) || 100))
    const rows = this.store.gallery({
      device: get('device'),
      category: get('category'),
      album: get('album'),
      range: get('month') ? monthRange(get('month')) : null,
      text: get('q').trim(),
      after: get('after') ? readCursor(get('after')) : null,
      // One more shows whether there is a next page.
      limit: limit + 1,
    })
    const items = rows.slice(0, limit)
    const last = items.at(-1)
    return {
      items: items.map(({ path, relative, ...r }) => {
        const parts = path.split('/')
        const ext = extname(relative).toLowerCase()
        return { ...r, name: parts.at(-1) || basename(relative), album: parts.at(-2) ?? '', viewable: IMAGES.has(ext) || ext in PLAYABLE }
      }),
      next: rows.length > limit && last ? Buffer.from(JSON.stringify([last.capturedAt, last.id])).toString('base64url') : null,
    }
  }

  filters(query: URLSearchParams): GalleryFilters {
    const { folders, times } = this.store.galleryGroups(query.get('device') ?? '', query.get('category') ?? '')
    const albums = new Set(folders.map((f) => f.split('/').at(-2) ?? '').filter(Boolean))
    const months: GalleryFilters['months'] = []
    // With the newest first, a date is only needed where a new month begins.
    let start = Infinity
    let current: GalleryFilters['months'][number] | null = null
    for (const time of times.sort().reverse()) {
      if (time < start) {
        const date = new Date(time)
        start = new Date(date.getFullYear(), date.getMonth(), 1).getTime()
        const year = date.getFullYear()
        // Broken dates are still in the gallery, only without a month to jump to.
        current = year >= 1000 && year <= 9999 ? { month: `${year}-${String(date.getMonth() + 1).padStart(2, '0')}`, count: 0 } : null
        if (current) months.push(current)
      }
      if (current) current.count++
    }
    return { devices: this.store.galleryDevices(), albums: [...albums].sort((a, b) => a.localeCompare(b)), months }
  }

  async content(req: IncomingMessage, res: ServerResponse, path: string, download: boolean) {
    const { handle, size, changedAt } = await openCopy(path)
    const ext = extname(path).toLowerCase()
    let type: string | null = null
    try {
      if (!download && IMAGES.has(ext)) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0)
        type = imageType(buffer.subarray(0, bytesRead))
      } else if (!download) type = PLAYABLE[ext] ?? null
    } catch (error) {
      await handle.close()
      throw error
    }
    await sendFile(req, res, handle, size, {
      etag: `${size}-${Math.round(changedAt)}`,
      headers: {
        'Content-Type': type ?? 'application/octet-stream',
        'Content-Disposition': disposition(type ? 'inline' : 'attachment', basename(path)),
      },
    })
  }

  private thumbPath(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(404, 'no_thumb', 'There is no small picture of this file.')
    return join(this.thumbs, hash.slice(0, 2), hash)
  }

  private async keep(target: string, image: Buffer) {
    const temp = `${target}.${randomBytes(6).toString('hex')}.part`
    await mkdir(dirname(target), { recursive: true })
    try {
      const handle = await open(temp, 'wx')
      try {
        await handle.writeFile(image)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  }

  async thumb(res: ServerResponse, hash: string, path: string) {
    const target = this.thumbPath(hash)
    let image: Buffer | null = await readFile(target).catch(() => null)
    if (!image) {
      image = await this.embedded(path)
      if (!image) throw new HttpError(404, 'no_thumb', 'There is no small picture of this file.')
      // Without a cache it only takes longer the next time.
      await this.keep(target, image).catch(() => {})
    }
    const type = imageType(image) ?? 'application/octet-stream'
    res.writeHead(200, { ...SECURITY, 'Content-Type': type, 'Content-Length': image.length, 'Cache-Control': 'private, max-age=3600' })
    res.end(image)
  }

  private async embedded(path: string) {
    const ext = extname(path).toLowerCase()
    if (!['.jpg', '.jpeg', '.jfif', '.heic', '.heif'].includes(ext)) return null
    const copy = await openCopy(path).catch(() => null)
    if (!copy) return null
    const { handle } = copy
    try {
      const found = await exifThumb(handle)
      if (!found) return null
      // Browsers make their own of a turned photo. They cannot open HEIC, so there the direction goes along.
      return found.orientation !== 1 && IMAGES.has(ext) ? null : withOrientation(found)
    } catch {
      return null
    } finally {
      await handle.close()
    }
  }

  async saveThumb(req: IncomingMessage, hash: string) {
    const target = this.thumbPath(hash)
    const type = req.headers['content-type']
    if (type !== 'image/webp' && type !== 'image/jpeg') throw new HttpError(415, 'bad_type', 'Expected a WebP or JPEG image.')
    const parts: Buffer[] = []
    let size = 0
    for await (const part of req as AsyncIterable<Buffer>) {
      size += part.length
      if (size > MAX_THUMB) throw new HttpError(413, 'too_large', 'The small picture is too large.')
      parts.push(part)
    }
    const image = Buffer.concat(parts)
    if (imageType(image) !== type) throw new HttpError(400, 'bad_image', 'This is not a WebP or JPEG image.')
    await this.keep(target, image)
  }
}
