import { randomBytes } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ContactRow, RestoreView } from '../shared/protocol.ts'
import { insideRoot } from './files.ts'
import type { DeviceRow, Store } from './store.ts'
import { HttpError } from './syncs.ts'

/** The phone asks every second while its restore screen is open. */
const SILENT_LIFE = 15_000
const PER_PHONE = 10

interface Backup {
  id: string
  deviceName: string
  savedAt: number
  count: number
  path: string
}

interface Restore {
  id: string
  device: DeviceRow
  backups: Backup[]
  status: 'waiting' | 'approved' | 'declined'
  chosen: Backup | null
  /** Null sends every contact. */
  selected: Set<number> | null
  touchedAt: number
}

/** Every contact in a backup file, in order. */
const cardsOf = (text: string) => text.match(/^BEGIN:VCARD[\s\S]*?^END:VCARD[ \t]*(\r?\n|$)/gim) ?? []

/** Reads what the console shows. Names of properties can have a group and parameters, as in "item1.TEL;TYPE=cell:". */
function contactRow(card: string, index: number): ContactRow {
  const lines = card.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  const value = (property: string) => {
    const pattern = new RegExp(`^(?:[\\w-]+\\.)?${property}(?:;(?:"[^"]*"|[^":])*)?:(.*)$`, 'i')
    for (const line of lines) {
      const found = pattern.exec(line)?.[1].replace(/\\n/gi, ' ').replace(/\\(.)/g, '$1').trim()
      if (found) return found
    }
    return ''
  }
  const phone = value('TEL').replace(/^tel:/i, '')
  const email = value('EMAIL')
  return { index, name: value('FN') || phone || email || 'No name', phone, email }
}

/**
 * Sends a contact backup back to a phone. It may come from another phone, so the
 * phone never sees the list: someone at the PC picks the backup, which is also the approval.
 */
export class Restores {
  private restores = new Map<string, Restore>()
  private store: Store
  private changed: () => void

  constructor(store: Store, changed: () => void) {
    this.store = store
    this.changed = changed
  }

  private clean() {
    for (const [id, r] of this.restores) if (Date.now() - r.touchedAt > SILENT_LIFE) this.restores.delete(id)
  }

  private async backups() {
    const list: Backup[] = []
    for (const { name, folder, root } of this.store.contactFolders()) {
      const dir = join(root, folder)
      if (!insideRoot(root, dir)) continue
      const names = (await readdir(dir).catch(() => [])).filter((f) => /^contacts_\d{4}-\d\d-\d\d(_\d{6})?\.vcf$/.test(f))
      for (const file of names.sort().reverse().slice(0, PER_PHONE)) {
        const path = join(dir, file)
        try {
          const count = (await readFile(path, 'utf8')).match(/^BEGIN:VCARD/gm)?.length ?? 0
          if (count) list.push({ id: String(list.length), deviceName: name, savedAt: (await stat(path)).mtimeMs, count, path })
        } catch {
          // Removed or locked, so it cannot be restored.
        }
      }
    }
    return list.sort((a, b) => b.savedAt - a.savedAt)
  }

  async request(device: DeviceRow) {
    const backups = await this.backups()
    if (!backups.length) throw new HttpError(404, 'no_backup', 'There is no contact backup on this PC yet.')
    for (const [id, r] of this.restores) if (r.device.id === device.id) this.restores.delete(id)
    const id = randomBytes(16).toString('hex')
    this.restores.set(id, { id, device, backups, status: 'waiting', chosen: null, selected: null, touchedAt: Date.now() })
    this.changed()
    return { restoreId: id }
  }

  private find(id: string, deviceId?: string) {
    this.clean()
    const r = this.restores.get(id)
    if (!r || (deviceId && r.device.id !== deviceId)) throw new HttpError(404, 'no_restore', 'This restore request has ended. Ask again from the phone.')
    return r
  }

  /** The contacts of one backup, so that the PC can leave some out. */
  async contacts(id: string, backupId: string | null): Promise<ContactRow[]> {
    const r = this.find(id)
    if (r.status !== 'waiting') throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
    const backup = r.backups.find((b) => b.id === backupId)
    if (!backup) throw new HttpError(400, 'bad_backup', 'Choose one of the listed backups.')
    const cards = cardsOf(await readFile(backup.path, 'utf8').catch(() => ''))
    if (!cards.length) throw new HttpError(404, 'no_file', 'This contact backup could not be read.')
    return cards.map(contactRow)
  }

  /** The answer carries the contacts once the PC has approved. */
  async poll(deviceId: string, id: string) {
    const r = this.find(id, deviceId)
    r.touchedAt = Date.now()
    if (r.status !== 'approved') return { status: r.status }
    try {
      const text = await readFile(r.chosen!.path, 'utf8')
      const { selected } = r
      return { status: r.status, contacts: selected ? cardsOf(text).filter((_, i) => selected.has(i)).join('') : text }
    } catch {
      throw new HttpError(404, 'no_file', 'This contact backup is no longer on the PC.')
    }
  }

  resolve(id: string, backupId: unknown, contacts?: unknown) {
    const r = this.find(id)
    if (r.status !== 'waiting') throw new HttpError(409, 'not_waiting', 'This request is no longer waiting.')
    if (backupId === null) r.status = 'declined'
    else {
      const chosen = r.backups.find((b) => b.id === backupId)
      if (!chosen) throw new HttpError(400, 'bad_backup', 'Choose one of the listed backups.')
      if (contacts !== undefined) {
        const valid = Array.isArray(contacts) && contacts.length && contacts.every((n) => Number.isInteger(n) && n >= 0 && n < chosen.count)
        if (!valid) throw new HttpError(400, 'bad_contacts', 'Choose at least one contact.')
        r.selected = new Set(contacts)
      }
      r.chosen = chosen
      r.status = 'approved'
    }
    this.changed()
  }

  dropDevice(deviceId: string) {
    for (const [id, r] of this.restores) if (r.device.id === deviceId) this.restores.delete(id)
  }

  views(): RestoreView[] {
    this.clean()
    return [...this.restores.values()]
      .filter((r) => r.status === 'waiting')
      .map((r) => ({ id: r.id, deviceName: r.device.name, backups: r.backups.map(({ path: _, ...b }) => b) }))
  }
}
