import { FileText, Image, Music, UserRound, Video, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { CATEGORIES, type Category, type CategoryTotals, type MosaicCell, type SyncStatus } from '../shared/protocol.ts'

export const CATEGORY: Record<Category, { label: string; one: string; icon: LucideIcon }> = {
  photo: { label: 'Photos', one: 'photo', icon: Image },
  video: { label: 'Videos', one: 'video', icon: Video },
  audio: { label: 'Audio', one: 'audio file', icon: Music },
  document: { label: 'Documents', one: 'document', icon: FileText },
  contact: { label: 'Contacts', one: 'contact', icon: UserRound },
}

export const STATUS: Record<SyncStatus, { label: string; tone: 'good' | 'warn' | 'bad' | 'quiet' }> = {
  waiting: { label: 'Waiting', tone: 'quiet' },
  accepted: { label: 'Accepted', tone: 'good' },
  transferring: { label: 'Copying', tone: 'good' },
  completed: { label: 'Completed', tone: 'good' },
  declined: { label: 'Declined', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'quiet' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
}

export function formatBytes(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (bytes >= 1000 && i < units.length - 1) {
    bytes /= 1000
    i++
  }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: i > 1 && bytes < 100 ? 1 : 0 })} ${units[i]}`
}

export const formatCount = (n: number) => n.toLocaleString()
export const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
export function formatAgo(time: number) {
  const minutes = Math.round((time - Date.now()) / 60_000)
  if (minutes > -1) return 'just now'
  if (minutes > -60) return relative.format(minutes, 'minute')
  if (minutes > -60 * 24) return relative.format(Math.round(minutes / 60), 'hour')
  if (minutes > -60 * 24 * 7) return relative.format(Math.round(minutes / 1440), 'day')
  return new Date(time).toLocaleDateString(undefined, { dateStyle: 'medium' })
}
export const formatTime = (time: number) => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function formatLeft(seconds: number) {
  if (!Number.isFinite(seconds)) return 'Working out time left'
  if (seconds < 60) return 'Less than a minute left'
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `About ${plural(minutes, 'minute')} left` : `About ${plural(Math.round(minutes / 60), 'hour')} left`
}

export function describeTotals(totals: Record<Category, CategoryTotals>) {
  const parts = (Object.keys(CATEGORY) as Category[]).filter((c) => totals[c].count).map((c) => plural(totals[c].count, CATEGORY[c].one))
  return parts.length ? new Intl.ListFormat('en-GB').format(parts) : 'no new items'
}

/** Audio and documents only take up room once there are some. */
export const shownCategories = (totals: Record<Category, CategoryTotals>, chosen = '') =>
  CATEGORIES.filter((c) => totals[c].count > 0 || c === chosen || (c !== 'audio' && c !== 'document'))

export const platformName = (p: string) => (p === 'win32' ? 'Windows' : p === 'linux' ? 'Linux' : p === 'darwin' ? 'macOS' : p)

/** The current tab lives in the URL hash, so the back button works. A tab can have options after a question mark. */
export function useTab<T extends string>(tabs: readonly T[]) {
  const read = () => {
    const tab = location.hash.slice(1).split('?')[0] as T
    return tabs.includes(tab) ? tab : tabs[0]
  }
  const [tab, setTab] = useState(read)
  useEffect(() => {
    const update = () => {
      const apply = () => flushSync(() => setTab(read()))
      if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(apply)
      else apply()
      scrollTo(0, 0)
    }
    addEventListener('hashchange', update)
    return () => removeEventListener('hashchange', update)
  }, [])
  return tab
}

export function Logo() {
  return (
    <svg className="logo" viewBox="11 14 42 36" aria-hidden="true">
      <path d="M20 16h9v9.1a7 7 0 0 1 0 13.8V48h-9a7 7 0 0 1-7-7V23a7 7 0 0 1 7-7Z" fill="var(--mint)" />
      <path d="M33 16h11a7 7 0 0 1 7 7v18a7 7 0 0 1-7 7H33v-6.2a11 11 0 0 0 0-19.6Z" fill="var(--gold)" />
    </svg>
  )
}

export type JointState = 'apart' | 'asking' | 'joined' | 'broken'

/** Phone and PC as two halves. They only close once both sides have said yes. */
export function Joint({ state }: { state: JointState }) {
  return (
    <svg className="joint" data-state={state} viewBox="0 0 120 64" aria-hidden="true">
      <g className="joint-phone">
        <path d="M32 8h22v15.1a9 9 0 0 1 0 17.8V56H32a10 10 0 0 1-10-10V18A10 10 0 0 1 32 8Z" />
        <rect x="30" y="17" width="13" height="30" rx="3" />
      </g>
      <g className="joint-pc">
        <path d="M58 8h30a10 10 0 0 1 10 10v28a10 10 0 0 1-10 10H58V44.4a13 13 0 0 0 0-24.8Z" />
        <rect x="73" y="19" width="18" height="13" rx="2.5" />
        <rect x="78" y="36" width="8" height="3" rx="1.5" />
      </g>
    </svg>
  )
}

/** Every cell is a file (or a small group), filled once the PC has verified it. */
export function Mosaic({ cells, label }: { cells: MosaicCell[]; label: string }) {
  return (
    <div className="mosaic" role="img" aria-label={label} data-few={cells.length <= 36 || undefined}>
      {cells.map((c, i) => (
        <i key={i} data-category={c.category} data-active={c.active || undefined} style={{ '--done': c.done } as React.CSSProperties} />
      ))}
    </div>
  )
}

export function Status({ status }: { status: SyncStatus }) {
  const { label, tone } = STATUS[status]
  return (
    <span className="status" data-tone={tone}>
      {label}
    </span>
  )
}

export function Switch({ label, hint, checked, onChange, disabled }: {
  label: string
  hint?: ReactNode
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className="switch-row">
      <span>
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </span>
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  )
}

export function Dialog({ open, onClose, className, label, children }: {
  open: boolean
  onClose: () => void
  className?: string
  label: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (open && !ref.current?.open) ref.current?.showModal()
    if (!open) ref.current?.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      {open && children}
    </dialog>
  )
}

export function Notice({ tone = 'warn', children }: { tone?: 'warn' | 'bad' | 'good'; children: ReactNode }) {
  return (
    <div className="notice" data-tone={tone} role={tone === 'bad' ? 'alert' : 'status'}>
      {children}
    </div>
  )
}
