import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, utimes, type FileHandle } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import exifr from 'exifr'
import { sampleRanges, type FolderTemplate, type ManifestItem } from '../shared/protocol.ts'

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

/** Makes a phone-supplied name safe as a single path segment on Windows and Linux. */
export function safeSegment(name: string, fallback = 'file') {
  let clean = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^[. ]+|[. ]+$/g, '')
  if (RESERVED.test(clean)) clean = `_${clean}`
  if (clean.length > 120) {
    const ext = extname(clean).slice(0, 12)
    clean = clean.slice(0, 120 - ext.length).trimEnd() + ext
  }
  return clean || fallback
}

/** `each` runs after every part. It can slow the reading down, or stop it by throwing. */
export async function hashFile(path: string, each?: (bytes: number) => unknown) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    hash.update(chunk)
    if (each) await each(chunk.length)
  }
  return hash.digest('hex')
}

export async function fingerprintFile(handle: FileHandle, size: number) {
  const hash = createHash('sha256').update(`${size}\n`)
  for (const [start, end] of sampleRanges(size)) {
    const buffer = Buffer.alloc(end - start)
    await handle.read(buffer, 0, buffer.length, start)
    hash.update(buffer)
  }
  return hash.digest('hex')
}

async function captureDate(path: string, item: ManifestItem) {
  if (item.category === 'photo' && item.size < 100e6) {
    try {
      // Given a path, exifr leaves the file open.
      const tags = await exifr.parse(await readFile(path), ['DateTimeOriginal'])
      const date = tags?.DateTimeOriginal
      if (date instanceof Date && date.getFullYear() > 1970) return date
    } catch {
      // Not every image format carries EXIF.
    }
  }
  return new Date(item.capturedAt)
}

function folderFor(item: ManifestItem, date: Date, template: FolderTemplate) {
  if (item.category === 'contact') return ['Contacts']
  const parents = item.path.split('/').slice(0, -1).filter(Boolean)
  if (item.category === 'audio') return ['Audio', safeSegment(parents.at(-1) ?? '', 'Audio')]
  if (item.category === 'document') {
    // Documents keep their own folders, because the date says little about them.
    if (parents[0]?.toLowerCase() === 'documents') parents.shift()
    return ['Documents', ...parents.slice(0, 8).map((p) => safeSegment(p, 'Folder').slice(0, 60).replace(/[. ]+$/, ''))]
  }
  const year = String(date.getFullYear())
  const month = String(date.getMonth() + 1).padStart(2, '0')
  if (template === 'flat') return []
  if (template === 'year-month') return [year, month]
  const album = item.path.split('/').at(-2) ?? ''
  return [safeSegment(album, 'Camera'), `${year}-${month}`]
}

/** Blanks the GPS block of a JPEG in place. Returns whether anything changed. */
export async function stripJpegGps(handle: FileHandle) {
  const head = Buffer.alloc(256 * 1024)
  const { bytesRead } = await handle.read(head, 0, head.length, 0)
  const data = head.subarray(0, bytesRead)
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return false
  let at = 2
  while (at + 10 < data.length && data[at] === 0xff && data[at + 1] !== 0xda) {
    const length = data.readUInt16BE(at + 2)
    if (data[at + 1] === 0xe1 && data.toString('latin1', at + 4, at + 10) === 'Exif\0\0') {
      return blankGps(handle, data.subarray(at + 10, at + 2 + length), at + 10)
    }
    at += 2 + length
  }
  return false
}

async function blankGps(handle: FileHandle, tiff: Buffer, base: number) {
  const little = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (o: number) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
  const u32 = (o: number) => (little ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  const sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]
  try {
    const ifd = u32(4)
    for (let i = 0; i < u16(ifd); i++) {
      const pointer = ifd + 2 + i * 12
      if (u16(pointer) !== 0x8825) continue
      const gps = u32(pointer + 8)
      const count = u16(gps)
      for (let j = 0; j < count; j++) {
        const entry = gps + 2 + j * 12
        const bytes = (sizes[u16(entry + 2)] ?? 1) * u32(entry + 4)
        if (bytes > 4) tiff.fill(0, u32(entry + 8), u32(entry + 8) + bytes)
      }
      tiff.fill(0, gps, gps + 2 + count * 12)
      await handle.write(tiff, 0, tiff.length, base)
      return true
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
  return false
}

export function insideRoot(root: string, path: string) {
  const base = resolve(root)
  return resolve(path).startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * Creates the folders between the root and this one, but never the root itself. When its drive is gone,
 * the copy must fail instead of going to a new folder on another drive.
 */
export async function makeFolder(root: string, folder: string) {
  if (await stat(folder).then((s) => s.isDirectory(), () => false)) return
  let path = resolve(root)
  for (const part of relative(path, resolve(folder)).split(sep).filter(Boolean)) {
    path = join(path, part)
    await mkdir(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e
    })
  }
}

function freeName(folder: string, name: string) {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let candidate = name
  for (let n = 2; existsSync(join(folder, candidate)); n++) candidate = `${stem} (${n})${ext}`
  return candidate
}

let placing: Promise<unknown> = Promise.resolve()

/** Moves a verified temp file to its final place. Runs one at a time so two files cannot claim one name. */
export function placeFile(part: string, item: ManifestItem, root: string, deviceFolder: string, template: FolderTemplate) {
  const task = placing.then(async () => {
    const date = await captureDate(part, item)
    const folder = join(root, deviceFolder, ...folderFor(item, date, template))
    if (!insideRoot(root, folder)) throw new Error('Path leaves the backup folder')
    // Fails when the drive is gone, before anything is created.
    await utimes(part, date, date)
    await makeFolder(root, folder)
    const target = join(folder, freeName(folder, safeSegment(item.name)))
    await rename(part, target)
    return target
  })
  placing = task.catch(() => {})
  return task
}

/** Writes through a temp file so a crash never leaves a partial result. The root must be there already. */
export async function writeAtomic(target: string, content: string, root: string) {
  await makeFolder(root, dirname(target))
  const temp = `${target}.part`
  const handle = await open(temp, 'w')
  try {
    await handle.writeFile(content)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, target).catch(async (e) => {
    await rm(temp, { force: true })
    throw e
  })
}
