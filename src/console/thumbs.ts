import type { GalleryItem } from '../../shared/protocol.ts'

/** Decoding full photos is heavy, so only a few are open at the same time. */
const AT_ONCE = 2
const MAX_TRIES = 2
const MAX_BYTES = 200_000
/** Reading a larger photo only for a small picture is not worth it. */
const MAX_PHOTO = 80e6
const SIDE = 480

let running = 0
const queue: (() => void)[] = []
const tries = new Map<number, number>()

export const contentUrl = (id: number) => `/admin/files/${id}/content`
export const thumbUrl = (id: number) => `/admin/files/${id}/thumb`

/** Whether asking for a thumbnail again makes sense in this session. */
export const hasHope = (item: GalleryItem) =>
  (item.category === 'photo' || item.category === 'video') && (tries.get(item.id) ?? 0) < MAX_TRIES
export const giveUp = (item: GalleryItem) => void tries.set(item.id, MAX_TRIES)

function turn(signal: AbortSignal) {
  return new Promise<void>((done, fail) => {
    const start = () => {
      signal.removeEventListener('abort', leave)
      running++
      done()
    }
    const leave = () => {
      const place = queue.indexOf(start)
      if (place >= 0) queue.splice(place, 1)
      fail(signal.reason)
    }
    if (signal.aborted) return fail(signal.reason)
    if (running < AT_ONCE) return start()
    signal.addEventListener('abort', leave, { once: true })
    queue.push(start)
  })
}

async function toBlob(source: ImageBitmap | HTMLVideoElement, width: number, height: number) {
  const scale = Math.min(1, SIDE / Math.min(width, height), (SIDE * 3) / Math.max(width, height))
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
  canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height)
  for (const quality of [0.8, 0.6, 0.4, 0.2]) {
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
    if (blob.size <= MAX_BYTES) return blob
  }
  throw new Error('The thumbnail stays too large.')
}

async function fromPhoto(item: GalleryItem, signal: AbortSignal) {
  if (item.size > MAX_PHOTO) throw new Error('The photo is too large for a thumbnail.')
  const response = await fetch(contentUrl(item.id), { signal })
  if (!response.ok) throw new Error('The photo could not be read.')
  const file = await response.blob()
  signal.throwIfAborted()
  const image = await createImageBitmap(file, { resizeWidth: SIDE * 2, resizeQuality: 'medium' })
  try {
    return await toBlob(image, image.width, image.height)
  } finally {
    image.close()
  }
}

async function fromVideo(item: GalleryItem, signal: AbortSignal) {
  const video = document.createElement('video')
  video.muted = true
  video.preload = 'auto'
  const ends = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const happens = (event: string) =>
    new Promise<void>((done, fail) => {
      video.addEventListener(event, () => done(), { once: true })
      video.addEventListener('error', () => fail(new Error('The video cannot be shown.')), { once: true })
      if (ends.aborted) fail(ends.reason)
      ends.addEventListener('abort', () => fail(ends.reason), { once: true })
    })
  try {
    const loaded = happens('loadeddata')
    video.src = contentUrl(item.id)
    await loaded
    // The very first frame is often black.
    const at = Math.min(1, (Number.isFinite(video.duration) ? video.duration : 0) / 2)
    if (at > 0) {
      const found = happens('seeked')
      video.currentTime = at
      await found
    }
    return await toBlob(video, video.videoWidth, video.videoHeight)
  } finally {
    // Stops the download.
    video.removeAttribute('src')
    video.load()
  }
}

/** Makes a missing thumbnail and stores it on the PC. Null when the file cannot be shown. Throws when stopped. */
export async function makeThumb(item: GalleryItem, signal: AbortSignal): Promise<Blob | null> {
  await turn(signal)
  try {
    const blob = await (item.category === 'video' ? fromVideo(item, signal) : fromPhoto(item, signal))
    const stored = await fetch(thumbUrl(item.id), { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type } }).catch(() => null)
    if (!stored?.ok) tries.set(item.id, (tries.get(item.id) ?? 0) + 1)
    return blob
  } catch (error) {
    if (signal.aborted) throw error
    giveUp(item)
    return null
  } finally {
    running--
    queue.shift()?.()
  }
}
