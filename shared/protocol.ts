export type Category = 'photo' | 'video' | 'audio' | 'document' | 'contact'
export const CATEGORIES: Category[] = ['photo', 'video', 'audio', 'document', 'contact']
/** What a phone may ask for, so that new apps still work with older receivers. */
export const FEATURES = ['deep-verify', 'media-restore', 'audio', 'document'] as const

export const LAN_PORT = 48200
export const CONSOLE_PORT = 48201
export const CHUNK_SIZE = 4 * 1024 * 1024
export const SAMPLE_SIZE = 64 * 1024
export const SPACE_BUFFER = 2 * 1024 ** 3
export const MOSAIC_CELLS = 144

export interface ManifestItem {
  /** Fast fingerprint of the content, see `sampleRanges`. */
  id: string
  name: string
  /** Path on the phone, used for the album name. */
  path: string
  size: number
  category: Category
  capturedAt: number
  /** Of the whole content. Phones send it for documents, because an edit can leave the fingerprint of a large file as it was. */
  sha256?: string
}

export type SyncStatus =
  | 'waiting'
  | 'accepted'
  | 'transferring'
  | 'completed'
  | 'declined'
  | 'cancelled'
  | 'interrupted'

export type FolderTemplate = 'flat' | 'year-month' | 'album'

export interface Receipt {
  id: string
  sha256: string
  size: number
  syncedAt: number
  signature: string
}

export interface CategoryTotals {
  count: number
  bytes: number
}

export interface MosaicCell {
  category: Category
  /** 0 to 1, the verified share of the files this cell stands for. */
  done: number
  active: boolean
}

export interface SyncView {
  id: string
  deviceName: string
  status: SyncStatus
  createdAt: number
  totals: Record<Category, CategoryTotals>
  itemCount: number
  bytesTotal: number
  bytesNeeded: number
  alreadyOnPc: number
  freeBytes: number
  canAccept: boolean
  previews: { id: string; name: string; image: string }[]
  mosaic: MosaicCell[]
  bytesDone: number
  filesDone: number
  filesNeeded: number
  speed: number
  current: string | null
}

export interface DeviceView {
  id: string
  name: string
  folder: string
  pairedAt: number
  lastSyncAt: number | null
  files: number
  bytes: number
  online: boolean
  /** Syncs from this phone start without asking. */
  autoAccept: boolean
}

export interface RestoreView {
  id: string
  deviceName: string
  /** Newest first. */
  backups: { id: string; deviceName: string; savedAt: number; count: number }[]
}

/** One contact of a backup, listed in the console so that single contacts can be left out. */
export interface ContactRow {
  /** Position in the backup file. */
  index: number
  name: string
  phone: string
  email: string
}

/** A phone that wants photos, videos or other files back. */
export interface MediaRestoreView {
  id: string
  deviceName: string
  status: 'waiting' | 'copying' | 'completed' | 'declined' | 'cancelled' | 'interrupted'
  /** Phones with a backup on this PC, including ones that are no longer paired. */
  sources: { deviceId: string; deviceName: string; totals: Record<Category, CategoryTotals>; from: number | null; to: number | null }[]
  filesTotal: number
  filesDone: number
  filesSkipped: number
  filesFailed: number
  bytesTotal: number
  bytesDone: number
}

/** The answer to a media restore. Without `files`, everything that matches the other fields is sent. */
export interface MediaRestoreChoice {
  deviceId: string
  categories: Category[]
  /** Capture time in milliseconds, both ends included. */
  from?: number | null
  to?: number | null
  /** Ledger ids. */
  files?: number[]
}

export interface MediaRestoreFile {
  id: number
  name: string
  /** Path on the phone that made the backup. */
  path: string
  size: number
  category: Exclude<Category, 'contact'>
  capturedAt: number
  /** Of the copy on the PC, which is what the phone receives. */
  sha256: string
}

export interface DriveState {
  /** False when the backup folder is on a drive that is not connected. Nothing is copied or marked as deleted then. */
  ready: boolean
  root: string
}

export interface IntegrityState {
  running: boolean
  done: number
  total: number
  bytesDone: number
  bytesTotal: number
  /** Null before the first full check. */
  last: { at: number; checked: number; damaged: number; missing: number; unavailable: number } | null
}

export interface MirrorState {
  root: string | null
  ready: boolean
  running: boolean
  /** Files that do not have a second copy yet. */
  pending: number
  pendingBytes: number
  lastAt: number | null
  error: string | null
  /** The second copy is on the same drive, so it does not help when that drive fails. */
  sameDrive: boolean
}

export interface GalleryItem {
  id: number
  deviceName: string
  category: Category
  name: string
  album: string
  size: number
  capturedAt: number
  /** Can be shown by a browser. */
  viewable: boolean
}

export interface GalleryPage {
  items: GalleryItem[]
  /** Pass as `after` to get the next page. */
  next: string | null
}

export interface GalleryFilters {
  devices: { id: string; name: string }[]
  albums: string[]
  months: { month: string; count: number }[]
}

export interface SessionRow {
  id: string
  deviceName: string
  status: SyncStatus
  startedAt: number
  endedAt: number | null
  files: number
  bytes: number
  skipped: number
  failed: number
}

export interface Settings {
  root: string
  template: FolderTemplate
  limitMBps: number
  stripGps: boolean
  /** Folder for a second copy, or null. */
  mirrorRoot: string | null
  /** Days between full checks of all files. 0 is off. */
  integrityDays: number
}

export interface LedgerRow {
  id: number
  deviceName: string
  category: Category
  sha256: string
  originalPath: string
  relativePath: string | null
  size: number
  capturedAt: number | null
  syncedAt: number
  status: 'verified' | 'failed' | 'deleted_on_pc'
}

export interface FirewallState {
  network: string
  isPublic: boolean
  /** Phones can reach this PC. */
  open: boolean
  /** A rule for this program blocks it, which an extra allow rule cannot fix. */
  blocked: boolean
}

export interface ConsoleState {
  /** Null when unknown or not on Windows. */
  firewall: FirewallState | null
  pcName: string
  platform: string
  addresses: string[]
  port: number
  caFingerprint: string
  settings: Settings
  disk: { free: number; total: number }
  devices: DeviceView[]
  pairing: { id: string; name: string; code: string; address: string }[]
  syncs: SyncView[]
  restores: RestoreView[]
  mediaRestores: MediaRestoreView[]
  drive: DriveState
  integrity: IntegrityState
  mirror: MirrorState
  /** An icon in the notification area shows new requests, so the console does not have to. */
  tray: boolean
  sessions: SessionRow[]
  library: Record<Category, CategoryTotals>
}

export interface PcStatus {
  pcName: string
  platform: string
  freeBytes: number
  /** Syncs from this phone start without asking on the PC. */
  autoAccept: boolean
  driveReady: boolean
  features: readonly string[]
}

/** The byte ranges hashed for the fast fingerprint. Small files are read whole. */
export function sampleRanges(size: number): [number, number][] {
  if (size <= SAMPLE_SIZE * 3) return [[0, size]]
  const middle = Math.floor(size / 2) - SAMPLE_SIZE / 2
  return [
    [0, SAMPLE_SIZE],
    [middle, middle + SAMPLE_SIZE],
    [size - SAMPLE_SIZE, size],
  ]
}

export const manifestText = (items: Pick<ManifestItem, 'id' | 'size' | 'category'>[]) =>
  items.map((i) => `${i.id}:${i.size}:${i.category}`).join('\n')

export const pairingText = (deviceKey: string, serverKey: string, deviceNonce: string, serverNonce: string) =>
  `localsync-pair|${deviceKey}|${serverKey}|${deviceNonce}|${serverNonce}`

export const codeFromDigest = (hex: string) =>
  String(parseInt(hex.slice(0, 8), 16) % 1_000_000).padStart(6, '0')

/** Ties the TLS certificate to the signing key that the pairing code confirms. Native apps pin it. */
export const caProofText = (fingerprint: string) => `localsync-ca|${fingerprint.replaceAll(':', '').toLowerCase()}`

export const serverProofText = (deviceNonce: string, nonce: string) => `localsync-server|${deviceNonce}|${nonce}`
export const deviceProofText = (nonce: string) => `localsync-device|${nonce}`
export const receiptText = (deviceId: string, r: Omit<Receipt, 'signature'>) =>
  `localsync-receipt|${deviceId}|${r.id}|${r.sha256}|${r.size}|${r.syncedAt}`

export const emptyTotals = (): Record<Category, CategoryTotals> => ({
  photo: { count: 0, bytes: 0 },
  video: { count: 0, bytes: 0 },
  audio: { count: 0, bytes: 0 },
  document: { count: 0, bytes: 0 },
  contact: { count: 0, bytes: 0 },
})

export function sumTotals(items: Pick<ManifestItem, 'size' | 'category'>[]) {
  const totals = emptyTotals()
  for (const i of items) {
    totals[i.category].count++
    totals[i.category].bytes += i.size
  }
  return totals
}

/** One cell per file, or per small group of same-category files in large batches. */
export function buildMosaic(items: ManifestItem[], isDone: (id: string) => boolean, activeId: string | null): MosaicCell[] {
  const cells: MosaicCell[] = []
  const per = Math.max(1, Math.ceil(items.length / MOSAIC_CELLS))
  for (const category of CATEGORIES) {
    const group = items.filter((i) => i.category === category)
    for (let i = 0; i < group.length; i += per) {
      const slice = group.slice(i, i + per)
      cells.push({
        category,
        done: slice.filter((s) => isDone(s.id)).length / slice.length,
        active: slice.some((s) => s.id === activeId),
      })
    }
  }
  return cells
}
