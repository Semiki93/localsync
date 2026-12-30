import { ChevronLeft, Folder } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Notice } from '../ui.tsx'

export async function admin<T = unknown>(path: string, method = 'POST', body?: unknown): Promise<T> {
  const response = await fetch(`/admin${path}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.message ?? 'LocalSync did not answer. Check that it is still running.')
  return result
}

export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, act, clear: () => setError('') }
}

export function FolderPicker({ title, start, onPick, onClose }: { title: string; start: string; onPick: (path: string) => Promise<void>; onClose: () => void }) {
  const [path, setPath] = useState(start)
  const [view, setView] = useState<{ path: string; parent: string | null; folders: { name: string; path: string }[] } | null>(null)
  const [error, setError] = useState('')
  const open = async (target: string) => {
    setError('')
    try {
      const next = await admin<NonNullable<typeof view>>(`/folders?path=${encodeURIComponent(target)}`, 'GET')
      setView(next)
      setPath(next.path)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    const look = (path: string) => admin<NonNullable<typeof view>>(`/folders?path=${encodeURIComponent(path)}`, 'GET').then(setView)
    // The folder may not exist yet, so fall back to the one above it, or to the list of drives when its drive is gone.
    look(start)
      .catch(() => look(start.replace(/[\\/][^\\/]+[\\/]?$/, '')))
      .catch(() => look(''))
      .catch((e) => setError(e.message))
  }, [])
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onPick(path).catch((e) => setError(e.message))
      }}
    >
      <h2>{title}</h2>
      <label className="field">
        Folder path
        <input value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} />
      </label>
      {error && <Notice tone="bad">{error}</Notice>}
      <ul className="folders">
        {view && view.parent !== null && (
          <li>
            <button type="button" onClick={() => open(view.parent!)}>
              <ChevronLeft aria-hidden="true" /> Up one level
            </button>
          </li>
        )}
        {view?.folders.map((f) => (
          <li key={f.path}>
            <button type="button" onClick={() => open(f.path)}>
              <Folder aria-hidden="true" /> {f.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        <button className="button primary" disabled={!path}>
          Use this folder
        </button>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}
