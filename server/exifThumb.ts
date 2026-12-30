import type { FileHandle } from 'node:fs/promises'

const JPEG_HEAD = 256 * 1024
const MAX_META = 4 << 20
const MAX_EXIF = 1 << 20
const MAX_THUMB = 200_000

export interface ExifThumb {
  image: Buffer
  /** How to turn the image, from 1 to 8. 1 is upright. */
  orientation: number
}

async function readAt(handle: FileHandle, at: number, length: number) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, at)
  return buffer.subarray(0, bytesRead)
}

function jpegExif(data: Buffer) {
  let at = 2
  while (at + 10 < data.length && data[at] === 0xff && data[at + 1] !== 0xda) {
    const length = data.readUInt16BE(at + 2)
    if (data[at + 1] === 0xe1 && data.toString('latin1', at + 4, at + 10) === 'Exif\0\0') return data.subarray(at + 10, at + 2 + length)
    at += 2 + length
  }
  return null
}

/** The boxes that HEIC files are made of. */
function boxes(data: Buffer) {
  const list: { kind: string; body: Buffer }[] = []
  for (let at = 0; at + 8 <= data.length; ) {
    const size = data.readUInt32BE(at) || data.length - at
    if (size < 8) break
    list.push({ kind: data.toString('latin1', at + 4, at + 8), body: data.subarray(at + 8, at + size) })
    at += size
  }
  return list
}

/** Where the EXIF data of a HEIC file is, from its list of items and their places. */
function exifPlace(meta: Buffer) {
  const inside = boxes(meta.subarray(4))
  const info = inside.find((b) => b.kind === 'iinf')?.body
  const places = inside.find((b) => b.kind === 'iloc')?.body
  if (!info || !places) return null
  let id = -1
  for (const { kind, body } of boxes(info.subarray(info[0] ? 8 : 6))) {
    if (kind !== 'infe' || body[0] < 2) continue
    const wide = body[0] > 2 ? 4 : 2
    if (body.toString('latin1', 6 + wide, 10 + wide) === 'Exif') id = body.readUIntBE(4, wide)
  }
  if (id < 0) return null

  const version = places[0]
  let at = 6
  const next = (bytes: number) => {
    let value = 0
    for (let i = 0; i < bytes; i++) value = value * 256 + places.readUInt8(at++)
    return value
  }
  const wide = version === 2 ? 4 : 2
  const sizes = [places[4] >> 4, places[4] & 15, places[5] >> 4, version ? places[5] & 15 : 0]
  for (let left = next(wide); left > 0; left--) {
    const item = next(wide)
    // Anything but 0 means that the place is not counted from the start of the file.
    const method = version ? next(2) & 15 : 0
    const source = next(2)
    const base = next(sizes[2])
    const parts = next(2)
    if (item !== id) {
      at += parts * (sizes[3] + sizes[0] + sizes[1])
      continue
    }
    if (method || source || parts !== 1) return null
    next(sizes[3])
    return { start: base + next(sizes[0]), length: next(sizes[1]) }
  }
  return null
}

async function heicExif(handle: FileHandle) {
  let at = 0
  for (let n = 0; n < 20; n++) {
    const head = await readAt(handle, at, 16)
    if (head.length < 16) return null
    const long = head.readUInt32BE(0) === 1
    const size = long ? Number(head.readBigUInt64BE(8)) : head.readUInt32BE(0)
    if (size < 16) return null
    if (head.toString('latin1', 4, 8) !== 'meta') {
      at += size
      continue
    }
    if (long || size > MAX_META) return null
    const place = exifPlace(await readAt(handle, at + 8, size - 8))
    if (!place || place.length > MAX_EXIF) return null
    const data = await readAt(handle, place.start, place.length)
    return data.subarray(4 + data.readUInt32BE(0))
  }
  return null
}

function thumbOf(tiff: Buffer): ExifThumb | null {
  const little = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (o: number) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
  const u32 = (o: number) => (little ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  const tags = (at: number) => {
    const found = new Map<number, number>()
    const count = u16(at)
    for (let i = 0; i < count; i++) {
      const entry = at + 2 + i * 12
      found.set(u16(entry), u16(entry + 2) === 3 ? u16(entry + 8) : u32(entry + 8))
    }
    return { found, next: u32(at + 2 + count * 12) }
  }
  const photo = tags(u32(4))
  if (!photo.next) return null
  const { found } = tags(photo.next)
  const start = found.get(0x201)
  const length = found.get(0x202)
  if (!start || !length || length > MAX_THUMB || start + length > tiff.length) return null
  const image = tiff.subarray(start, start + length)
  if (image.length < 4 || image.readUIntBE(0, 3) !== 0xffd8ff) return null
  const orientation = found.get(0x112) ?? photo.found.get(0x112) ?? 1
  return { image, orientation: orientation >= 1 && orientation <= 8 ? orientation : 1 }
}

/**
 * The small picture that cameras store inside a photo. Reads only the parts it needs,
 * and within limits, because the file can be large or made to cause trouble.
 */
export async function exifThumb(handle: FileHandle): Promise<ExifThumb | null> {
  try {
    const head = await readAt(handle, 0, 12)
    if (head.length < 12) return null
    const tiff =
      head.readUInt16BE(0) === 0xffd8 ? jpegExif(await readAt(handle, 0, JPEG_HEAD))
      : head.toString('latin1', 4, 8) === 'ftyp' ? await heicExif(handle)
      : null
    return tiff && thumbOf(tiff)
  } catch (error) {
    // A damaged or unusual file points outside its own data.
    if (error instanceof RangeError) return null
    throw error
  }
}

/** Notes the orientation in the image itself, where browsers look for it. */
export function withOrientation({ image, orientation }: ExifThumb) {
  if (orientation === 1) return image
  const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000000000000000000', 'hex')
  exif.writeUInt16LE(orientation, 28)
  return Buffer.concat([image.subarray(0, 2), exif, image.subarray(2)])
}
