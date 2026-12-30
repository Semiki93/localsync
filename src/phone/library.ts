import { createSHA256 } from 'hash-wasm'
import { CHUNK_SIZE, SAMPLE_SIZE, sampleRanges, type Category, type ManifestItem } from '../../shared/protocol.ts'
import { sha256 } from './api.ts'
import { get, put } from './storage.ts'
import type { Card } from './vcard.ts'

export interface LocalItem extends ManifestItem {
  file: File
  /** Only for documents that the fingerprint does not cover completely, because an edit can leave it unchanged. */
  sha256?: string
}

export interface Source {
  name: string
  handle: FileSystemDirectoryHandle
}

type FolderHandle = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'read' }): Promise<PermissionState>
  requestPermission(o: { mode: 'read' }): Promise<PermissionState>
}

const PHOTO = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|dng|raw|arw|cr2|nef)$/i
const VIDEO = /\.(mp4|m4v|mov|3gp|3g2|mkv|webm|avi|mts|m2ts)$/i
const AUDIO = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|amr|wma|mid|midi)$/i
export const EXTRA_FOLDER = /(^|\/)[^/]*(screenshots?|whatsapp)[^/]*\//i

export const canPickFolders = 'showDirectoryPicker' in window

export function categoryOf(file: { name: string; type: string }): Category | null {
  if (file.type.startsWith('image/') || PHOTO.test(file.name)) return 'photo'
  if (file.type.startsWith('video/') || VIDEO.test(file.name)) return 'video'
  if (file.type.startsWith('audio/') || AUDIO.test(file.name)) return 'audio'
  return null
}

export async function pickFolder() {
  const handle: FileSystemDirectoryHandle = await (window as any).showDirectoryPicker({ mode: 'read', startIn: 'pictures' })
  const sources = await loadSources()
  for (const s of sources) if (await s.handle.isSameEntry(handle)) return sources
  const next = [...sources, { name: handle.name, handle }]
  await put('kv', 'sources', next)
  return next
}

export const loadSources = async () => (await get<Source[]>('kv', 'sources')) ?? []
export const saveSources = (sources: Source[]) => put('kv', 'sources', sources)

export const hasAccess = async (s: Source) => (await (s.handle as FolderHandle).queryPermission({ mode: 'read' })) === 'granted'
export const askAccess = async (s: Source) => (await (s.handle as FolderHandle).requestPermission({ mode: 'read' })) === 'granted'

async function* walk(folder: FileSystemDirectoryHandle, path: string): AsyncGenerator<{ file: File; path: string }> {
  for await (const [name, handle] of (folder as any).entries() as AsyncIterable<[string, FileSystemHandle]>) {
    if (name.startsWith('.')) continue
    const here = `${path}/${name}`
    if (handle.kind === 'directory') yield* walk(handle as FileSystemDirectoryHandle, here)
    else if (PHOTO.test(name) || VIDEO.test(name)) {
      try {
        yield { file: await (handle as FileSystemFileHandle).getFile(), path: here }
      } catch {
        // The file was removed or locked while scanning.
      }
    }
  }
}

async function fingerprint(file: File) {
  const parts: BlobPart[] = [`${file.size}\n`]
  for (const [start, end] of sampleRanges(file.size)) parts.push(file.slice(start, end))
  return sha256(new Uint8Array(await new Blob(parts).arrayBuffer()))
}

async function wholeHash(file: File) {
  const hasher = await createSHA256()
  for (let at = 0; at < file.size; at += CHUNK_SIZE) hasher.update(new Uint8Array(await file.slice(at, at + CHUNK_SIZE).arrayBuffer()))
  return hasher.digest('hex')
}

/** Files that are not media only count as documents when someone picked them as such. */
export async function toItem(file: File, path: string, other: Category | null = null): Promise<LocalItem | null> {
  const category = categoryOf(file) ?? other
  if (!category || !file.size) return null
  const key = `${path}|${file.size}|${file.lastModified}`
  let id = await get<string>('fingerprints', key)
  if (!id) {
    try {
      id = await fingerprint(file)
    } catch {
      return null
    }
    await put('fingerprints', key, id)
  }
  const item: LocalItem = { id, name: file.name, path, size: file.size, category, capturedAt: file.lastModified, file }
  if (category === 'document' && file.size > SAMPLE_SIZE * 3) {
    try {
      item.sha256 = await wholeHash(file)
    } catch {
      return null
    }
  }
  return item
}

/** Checksums of documents are remembered next to the fingerprints of files that the PC has. */
export const HASH_KEY = 'sha256|'
export const isBackedUp = (item: LocalItem, synced: Set<string>) => synced.has(item.id) && (!item.sha256 || synced.has(HASH_KEY + item.sha256))

/** Reads the folders and reports progress. Known files reuse their saved fingerprint. */
export async function scan(sources: Source[], onProgress: (found: number) => void, signal: AbortSignal) {
  const items: LocalItem[] = []
  const running = new Set<Promise<void>>()
  for (const source of sources) {
    for await (const { file, path } of walk(source.handle, source.name)) {
      if (signal.aborted) return items
      const task: Promise<void> = toItem(file, path).then((item) => {
        if (item) items.push(item)
        running.delete(task)
        if (items.length % 25 === 0) onProgress(items.length)
      })
      running.add(task)
      if (running.size >= 6) await Promise.race(running)
    }
  }
  await Promise.all(running)
  return items
}

export async function cardsToItems(cards: Card[], loadedAt: number) {
  const items: LocalItem[] = []
  for (const card of cards) {
    const name = `${card.name.slice(0, 80)}.vcf`
    const file = new File([card.text], name, { type: 'text/vcard', lastModified: loadedAt })
    items.push({ id: await fingerprint(file), name, path: `Contacts/${name}`, size: file.size, category: 'contact', capturedAt: loadedAt, file })
  }
  return items
}

/** Small square previews, so the PC can show what is about to arrive. */
export async function makePreviews(items: LocalItem[]) {
  const previews: { id: string; image: string }[] = []
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const context = canvas.getContext('2d')!
  for (const item of items.filter((i) => i.category === 'photo' && i.size < 40e6).slice(0, 18)) {
    try {
      const image = await createImageBitmap(item.file, { resizeWidth: 256, resizeQuality: 'medium' })
      const side = Math.min(image.width, image.height)
      context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 128, 128)
      image.close()
      previews.push({ id: item.id, image: canvas.toDataURL('image/webp', 0.7) })
    } catch {
      // Formats the browser cannot decode are listed by name only.
    }
  }
  return previews
}
