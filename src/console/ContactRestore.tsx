import { Check, Search } from 'lucide-react'
import { useState } from 'react'
import type { ContactRow, RestoreView } from '../../shared/protocol.ts'
import { Joint, Notice, formatCount, formatTime, plural } from '../ui.tsx'
import { admin, useAction } from './common.tsx'

export function RestoreRequest({ request }: { request: RestoreView }) {
  const { busy, error, act } = useAction()
  const [backup, setBackup] = useState(request.backups[0].id)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<(ContactRow & { chosen: boolean })[] | null>(null)
  const [showAll, setShowAll] = useState(true)

  const load = async () => {
    const found = await admin<ContactRow[]>(`/restores/${request.id}/contacts?backup=${encodeURIComponent(backup)}`, 'GET')
    setRows(found.map((r) => ({ ...r, chosen: true })))
  }
  const choose = (picked: ContactRow[], chosen: boolean) => {
    const ids = new Set(picked.map((r) => r.index))
    setRows((old) => old && old.map((r) => (ids.has(r.index) ? { ...r, chosen } : r)))
  }

  const filtered = (rows ?? []).filter((r) =>
    !query || [r.name, r.phone, r.email].some((v) => v.toLowerCase().includes(query.toLowerCase())),
  )
  const listed = showAll ? filtered : filtered.filter((r) => r.chosen)
  const chosenCount = (rows ?? []).filter((r) => r.chosen).length

  return (
    <section className="request" aria-label="Contact restore request">
      <Joint state="asking" />
      <div className="request-body">
        <h1>{request.deviceName} wants to restore contacts</h1>
        <p>Choose the backup to send. Contacts that are already on the phone are kept and not added twice.</p>
        <label className="field">
          Contact backup
          <select
            value={backup}
            disabled={busy}
            onChange={(e) => {
              setBackup(e.target.value)
              setRows(null)
              setShowAll(true)
              setQuery('')
            }}
          >
            {request.backups.map((b) => (
              <option key={b.id} value={b.id}>
                {b.deviceName}, {formatTime(b.savedAt)}, {plural(b.count, 'contact')}
              </option>
            ))}
          </select>
        </label>
        {rows && (
          <>
            <div className="row">
              <label className="search">
                <Search aria-hidden="true" />
                <span className="visually-hidden">Search contacts</span>
                <input type="search" placeholder="Name, phone or email" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <button className="button" onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Only chosen' : 'Show all'}
              </button>
            </div>
            <p className="muted" role="status">
              {chosenCount === rows.length ? 'All contacts are chosen.' : `${plural(chosenCount, 'contact')} of ${formatCount(rows.length)} chosen.`}
            </p>
            <div className="table-wrap short contact-table">
              <table>
                <thead>
                  <tr>
                    <th className="choice">
                      <input
                        type="checkbox"
                        aria-label="Choose all listed contacts"
                        checked={filtered.length > 0 && filtered.every((r) => r.chosen)}
                        ref={(box) => {
                          if (box) box.indeterminate = filtered.some((r) => r.chosen) && !filtered.every((r) => r.chosen)
                        }}
                        onChange={(e) => choose(filtered, e.target.checked)}
                      />
                    </th>
                    <th>Name</th>
                    <th>Phone</th>
                    <th>Email</th>
                  </tr>
                </thead>
                <tbody>
                  {listed.map((r) => (
                    <tr key={r.index}>
                      <td className="choice">
                        <input
                          id={`contact-${r.index}`}
                          type="checkbox"
                          checked={r.chosen}
                          onChange={(e) => choose([r], e.target.checked)}
                        />
                      </td>
                      <td>
                        <label htmlFor={`contact-${r.index}`}>
                          <span className="visually-hidden">Choose </span>
                          {r.name}
                        </label>
                      </td>
                      <td>{r.phone}</td>
                      <td>{r.email}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!listed.length && <p className="empty">{query ? 'No contacts match your search.' : showAll ? 'This backup has no contacts.' : 'No contacts are chosen.'}</p>}
            </div>
          </>
        )}
        {error && <Notice tone="bad">{error}</Notice>}
        <div className="row">
          <button
            className="button primary large"
            disabled={busy || (rows !== null && chosenCount === 0)}
            onClick={() =>
              act(() =>
                rows
                  ? admin(`/restores/${request.id}/approve`, 'POST', { backup, contacts: rows.filter((r) => r.chosen).map((r) => r.index) })
                  : load(),
              )
            }
          >
            <Check aria-hidden="true" />
            {rows ? `Send ${plural(chosenCount, 'contact')}` : busy ? 'Reading contacts' : 'Choose contacts'}
          </button>
          <button className="button large" disabled={busy} onClick={() => act(() => admin(`/restores/${request.id}/decline`))}>
            Decline
          </button>
        </div>
      </div>
    </section>
  )
}
