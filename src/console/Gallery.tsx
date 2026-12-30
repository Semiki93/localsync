import { ChevronLeft, ChevronRight, Download, FolderOpen, Play, RefreshCw, Search, ShieldCheck, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CATEGORIES, type ConsoleState, type GalleryFilters, type GalleryItem, type GalleryPage, type LedgerRow } from '../../shared/protocol.ts'
import { CATEGORY, Dialog, Notice, formatBytes, formatTime } from '../ui.tsx'
import { admin, useAction } from './common.tsx'
import { contentUrl, giveUp, hasHope, makeThumb, thumbUrl } from './thumbs.ts'

const PAGE = 200
const GAP = 6
const HEAD = 56
const ROW = 68
/** Pixels above and below the window that are drawn too, so scrolling does not show gaps. */
const AHEAD = 500

interface Filter {
  device: string
  category: string
  album: string
  month: string
  q: string
}
const EVERYTHING: Filter = { device: '', category: '', album: '', month: '', q: '' }

const monthName = (month: string) => {
  const [year, number] = month.split('-').map(Number)
  return new Date(year, number - 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}
const monthOf = (item: GalleryItem) => {
  if (!item.capturedAt) return ''
  const date = new Date(item.capturedAt)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/** Loads page after page. A new filter drops answers to the old one. */
function useItems(filter: Filter, refresh: number) {
  const [items, setItems] = useState<GalleryItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const run = useRef(0)
  const busy = useRef(false)

  const load = async (after: string | null) => {
    const own = after ? run.current : ++run.current
    busy.current = true
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({ ...filter, limit: String(PAGE), ...(after && { after }) })
      const page = await admin<GalleryPage>(`/gallery?${params}`, 'GET')
      if (own !== run.current) return
      setItems((old) => (after ? [...old, ...page.items] : page.items))
      setNext(page.next)
    } catch (e) {
      if (own === run.current) setError((e as Error).message)
    }
    if (own !== run.current) return
    busy.current = false
    setLoading(false)
  }
  useEffect(() => {
    // The next page of the old list must not be added to the new one.
    busy.current = true
    const timer = setTimeout(() => load(null), filter.q ? 200 : 0)
    return () => {
      clearTimeout(timer)
      run.current++
    }
  }, [filter, refresh])

  return {
    items, loading, error,
    more: () => void (next && !busy.current && !error && load(next)),
    retry: () => void load(items.length ? next : null),
  }
}

/** The part of the element that is near the window, in pixels from its top. */
function useVisible(width: (value: number) => void) {
  const ref = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState<[number, number]>([0, 1500])
  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      if (!ref.current) return
      const box = ref.current.getBoundingClientRect()
      width(box.width)
      // Rounded, so that not every scrolled pixel draws the grid again.
      const from = Math.floor((-box.top - AHEAD) / 200) * 200
      const to = Math.ceil((innerHeight - box.top + AHEAD) / 200) * 200
      setRange((old) => (old[0] === from && old[1] === to ? old : [from, to]))
    }
    const plan = () => void (frame ||= requestAnimationFrame(update))
    update()
    const observer = new ResizeObserver(plan)
    observer.observe(ref.current!)
    addEventListener('scroll', plan, { passive: true })
    addEventListener('resize', plan)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      removeEventListener('scroll', plan)
      removeEventListener('resize', plan)
    }
  }, [])
  return { ref, range }
}

interface Line {
  top: number
  height: number
  /** A month heading when there are no items. */
  month: string
  items: GalleryItem[]
}

function layOut(items: GalleryItem[], columns: number, height: number) {
  const lines: Line[] = []
  let top = 0
  let month: string | null = null
  for (const item of items) {
    const own = monthOf(item)
    let line = lines.at(-1)
    if (own !== month) {
      month = own
      lines.push({ top, height: HEAD, month, items: [] })
      top += HEAD
      line = undefined
    }
    if (!line || !line.items.length || line.items.length === columns) {
      line = { top, height, month, items: [] }
      lines.push(line)
      top += height + GAP
    }
    line.items.push(item)
  }
  return { lines, height: top }
}

export function Gallery({ state }: { state: ConsoleState }) {
  const [filter, setFilter] = useState(EVERYTHING)
  const [refresh, setRefresh] = useState(0)
  const [filters, setFilters] = useState<GalleryFilters | null>(null)
  const [width, setWidth] = useState(0)
  const [openId, setOpenId] = useState<number | null>(null)
  const [returnTo, setReturnTo] = useState<number | null>(null)
  const { items, loading, error, more, retry } = useItems(filter, refresh)
  const { ref, range } = useVisible(setWidth)

  const kinds = CATEGORIES.filter((c) => c !== 'contact' && (state.library[c].count > 0 || filter.category === c))
  const count = CATEGORIES.reduce((n, c) => n + (c === 'contact' ? 0 : state.library[c].count), 0)
  const [shownCount, setShownCount] = useState(count)
  const reload = () => {
    setShownCount(count)
    setRefresh((n) => n + 1)
  }
  // While someone is looking at older files, new ones wait behind a button instead of moving everything.
  useEffect(() => {
    if (count !== shownCount && openId === null && scrollY < 100) reload()
  }, [count])

  useEffect(() => {
    let current = true
    const params = new URLSearchParams({ device: filter.device, category: filter.category })
    admin<GalleryFilters>(`/gallery/filters?${params}`, 'GET').then((f) => current && setFilters(f), () => {})
    return () => {
      current = false
    }
  }, [filter.device, filter.category, refresh])

  const asList = filter.category === 'audio' || filter.category === 'document'
  const smallest = width < 600 ? 104 : 150
  const columns = asList ? 1 : Math.max(2, Math.floor((width + GAP) / (smallest + GAP)))
  const cell = asList ? ROW : Math.floor((width - GAP * (columns - 1)) / columns)
  const layout = useMemo(() => (width ? layOut(items, columns, cell) : { lines: [], height: 0 }), [items, columns, cell, width])
  const visible = layout.lines.filter((l) => l.top < range[1] && l.top + l.height > range[0])

  const atEnd = range[1] >= layout.height - 600
  useEffect(() => {
    if (atEnd && width) more()
  })

  // Brings the last viewed file back into view, also when the viewer moved far away from where it was opened.
  useEffect(() => {
    if (returnTo === null) return
    const line = layout.lines.find((l) => l.items.some((i) => i.id === returnTo))
    if (line && ref.current) {
      const top = ref.current.getBoundingClientRect().top + line.top
      if (top < 0 || top + line.height > innerHeight) scrollBy(0, top - innerHeight / 3)
    }
    let tries = 0
    const focus = () => {
      const tile = ref.current?.querySelector<HTMLElement>(`[data-id="${returnTo}"]`)
      if (tile) tile.focus({ preventScroll: true })
      else if (tries++ < 10) requestAnimationFrame(focus)
    }
    requestAnimationFrame(focus)
    setReturnTo(null)
  }, [returnTo])

  const set = (change: Partial<Filter>) => {
    setFilter({ ...filter, ...change })
    scrollTo(0, 0)
  }
  const filtered = Object.values(filter).some(Boolean)
  const index = openId === null ? -1 : items.findIndex((i) => i.id === openId)

  return (
    <>
      <div className="page-head">
        <h1>Gallery</h1>
        {count !== shownCount && (
          <button className="button" onClick={() => (scrollTo(0, 0), reload())}>
            <RefreshCw aria-hidden="true" /> Show new files
          </button>
        )}
      </div>
      <div className="filters">
        <label className="search">
          <Search aria-hidden="true" />
          <span className="visually-hidden">Search the gallery</span>
          <input type="search" placeholder="File name or album" value={filter.q} onChange={(e) => set({ q: e.target.value })} />
        </label>
        {((filters?.devices.length ?? 0) > 1 || filter.device) && (
          <select aria-label="Phone" value={filter.device} onChange={(e) => set({ device: e.target.value, album: '', month: '' })}>
            <option value="">All phones</option>
            {filters?.devices.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
        )}
        <select aria-label="Type" value={filter.category} onChange={(e) => set({ category: e.target.value, album: '', month: '' })}>
          <option value="">All types</option>
          {kinds.map((c) => (
            <option key={c} value={c}>{CATEGORY[c].label}</option>
          ))}
        </select>
        <select aria-label="Album" value={filter.album} onChange={(e) => set({ album: e.target.value })}>
          <option value="">All albums</option>
          {filters?.albums.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <select aria-label="Month" value={filter.month} onChange={(e) => set({ month: e.target.value })}>
          <option value="">Any month</option>
          {filters?.months.map((m) => (
            <option key={m.month} value={m.month}>{monthName(m.month)}</option>
          ))}
        </select>
      </div>

      {!loading && !error && !items.length && (
        <p className="empty">{filtered ? 'No files match these filters.' : 'Photos, videos and other files from your phones will appear here.'}</p>
      )}
      <div ref={ref} className="gallery" style={{ height: layout.height }} data-list={asList || undefined}>
        {visible.map((l) =>
          l.items.length ? (
            <div key={l.items[0].id} className="gallery-row" style={{ top: l.top, height: l.height, gap: GAP }}>
              {l.items.map((i) => (
                <Tile key={i.id} item={i} size={cell} asList={asList} onOpen={() => setOpenId(i.id)} />
              ))}
            </div>
          ) : (
            <h2 key={`month-${l.month}`} style={{ top: l.top, height: l.height }}>
              {l.month ? monthName(l.month) : 'No date'}
            </h2>
          ),
        )}
      </div>
      {error && (
        <Notice tone="bad">
          <span>{error}</span>
          <button className="button" onClick={retry}>Try again</button>
        </Notice>
      )}
      {loading && <p className="muted" role="status">Loading files</p>}

      <Dialog
        open={index >= 0}
        className="viewer"
        label="File viewer"
        onClose={() => {
          setReturnTo(openId)
          setOpenId(null)
        }}
      >
        {index >= 0 && (
          <Viewer
            item={items[index]}
            previous={items[index - 1]}
            next={items[index + 1]}
            onShow={(item) => {
              setOpenId(item.id)
              if (items.indexOf(item) > items.length - 10) more()
            }}
            onClose={() => {
              setReturnTo(openId)
              setOpenId(null)
            }}
          />
        )}
      </Dialog>
    </>
  )
}

function Tile({ item, size, asList, onOpen }: { item: GalleryItem; size: number; asList: boolean; onOpen: () => void }) {
  const { icon: Icon, one } = CATEGORY[item.category]
  const label = `${item.name}, ${one}, ${item.capturedAt ? formatTime(item.capturedAt) : 'no date'}`
  if (asList) {
    return (
      <button className="gallery-item" data-id={item.id} data-category={item.category} aria-label={label} onClick={onOpen}>
        <span className="tile">
          <Icon aria-hidden="true" />
        </span>
        <span>
          <b>{item.name}</b>
          <small>
            {formatBytes(item.size)} · {item.album && `${item.album} · `}
            {item.deviceName}
          </small>
        </span>
      </button>
    )
  }
  return (
    <button
      className="gallery-tile"
      style={{ width: size, height: size }}
      data-id={item.id}
      data-category={item.category}
      aria-label={label}
      title={item.name}
      onClick={onOpen}
    >
      <Thumb item={item} />
      {item.category === 'video' && (
        <span className="play">
          <Play aria-hidden="true" />
        </span>
      )}
    </button>
  )
}

/** Shows the stored thumbnail, or makes it when there is none. Tiles only exist while they are near the window. */
function Thumb({ item }: { item: GalleryItem }) {
  const [src, setSrc] = useState(() => (hasHope(item) ? thumbUrl(item.id) : null))
  const work = useRef<AbortController | null>(null)
  const made = useRef('')
  useEffect(
    () => () => {
      work.current?.abort()
      if (made.current) URL.revokeObjectURL(made.current)
    },
    [],
  )
  const make = async () => {
    setSrc(null)
    if (made.current || !item.viewable) return giveUp(item)
    work.current = new AbortController()
    const { signal } = work.current
    try {
      const blob = await makeThumb(item, signal)
      if (!blob || signal.aborted) return
      made.current = URL.createObjectURL(blob)
      setSrc(made.current)
    } catch {
      // Scrolled away. The tile starts again when it comes back.
    }
  }
  const { icon: Icon } = CATEGORY[item.category]
  return src ? (
    <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={make} />
  ) : (
    <span className="no-thumb">
      <Icon aria-hidden="true" />
      <span>{item.name}</span>
    </span>
  )
}

const CHECKED: Record<LedgerRow['status'], { tone: 'good' | 'bad' | 'warn'; text: string }> = {
  verified: { tone: 'good', text: 'Checked just now. The copy on this PC is intact.' },
  failed: { tone: 'bad', text: 'This copy is damaged. It no longer matches its checksum.' },
  deleted_on_pc: { tone: 'warn', text: 'This file is no longer in its folder.' },
}

function Viewer({ item, previous, next, onShow, onClose }: {
  item: GalleryItem
  previous?: GalleryItem
  next?: GalleryItem
  onShow: (item: GalleryItem) => void
  onClose: () => void
}) {
  const { busy, error, act, clear } = useAction()
  const [checked, setChecked] = useState<{ id: number; status: LedgerRow['status'] } | null>(null)
  const [broken, setBroken] = useState(0)
  useEffect(clear, [item.id])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Players use the arrow keys to move through the recording.
      if (e.target instanceof HTMLMediaElement || e.altKey || e.ctrlKey || e.metaKey) return
      const target = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : undefined
      if (!target) return
      e.preventDefault()
      onShow(target)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })
  const url = contentUrl(item.id)
  const { icon: Icon } = CATEGORY[item.category]
  const canShow = item.viewable && broken !== item.id
  const result = checked?.id === item.id ? CHECKED[checked.status] : null
  const fail = () => setBroken(item.id)

  return (
    <div className="viewer-body" data-category={item.category}>
      <header>
        <div aria-live="polite">
          <h2>{item.name}</h2>
          <p className="muted">
            {[item.capturedAt ? formatTime(item.capturedAt) : 'No date', formatBytes(item.size), item.deviceName, item.album].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button className="button icon" aria-label="Close" title="Close" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </header>
      <div className="stage">
        {canShow && item.category === 'photo' && <img key={item.id} src={url} alt={item.name} onError={fail} />}
        {canShow && item.category === 'video' && <video key={item.id} src={url} controls onError={fail} aria-label={item.name} />}
        {(!canShow || item.category === 'audio' || item.category === 'document') && (
          <div className="no-view">
            <span className="tile">
              <Icon aria-hidden="true" />
            </span>
            {canShow && item.category === 'audio' ? (
              <audio key={item.id} src={url} controls onError={fail} aria-label={item.name} />
            ) : (
              <p>This file cannot be shown here. Open it from its folder or download it.</p>
            )}
          </div>
        )}
        <button className="button icon step" aria-label="Previous file" title="Previous file" disabled={!previous} onClick={() => previous && onShow(previous)}>
          <ChevronLeft aria-hidden="true" />
        </button>
        <button className="button icon step" aria-label="Next file" title="Next file" disabled={!next} onClick={() => next && onShow(next)}>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      <footer>
        {error && <Notice tone="bad">{error}</Notice>}
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
        <div className="row">
          <button className="button" disabled={busy} onClick={() => act(() => admin(`/files/${item.id}/reveal`))}>
            <FolderOpen aria-hidden="true" /> Show in folder
          </button>
          <button
            className="button"
            disabled={busy}
            onClick={() =>
              act(async () => {
                const { status } = await admin<{ status: LedgerRow['status'] }>(`/files/${item.id}/verify`)
                setChecked({ id: item.id, status })
              })
            }
          >
            <ShieldCheck aria-hidden="true" /> Check copy
          </button>
          <a className="button" href={`${url}?download=1`} download={item.name}>
            <Download aria-hidden="true" /> Download
          </a>
        </div>
      </footer>
    </div>
  )
}
