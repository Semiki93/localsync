import { useState } from 'react'
import { MODES, THEMES, type Mode, type ThemeId } from '../shared/themes.ts'
import { Logo } from './ui.tsx'

const root = document.documentElement

/** Colours the browser's own bars like the page. */
function paintBrowser() {
  const color = getComputedStyle(root).backgroundColor
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = color
}

export function watchAppearance() {
  paintBrowser()
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintBrowser)
  // Another tab of LocalSync changed the theme.
  addEventListener('storage', (e) => {
    if (e.key !== 'appearance' || !e.newValue) return
    Object.assign(root.dataset, JSON.parse(e.newValue))
    paintBrowser()
  })
}

/** Kept per device, because a phone and a PC are used in different light. */
export function Appearance() {
  const [theme, setTheme] = useState((root.dataset.theme ?? 'evergreen') as ThemeId)
  const [mode, setMode] = useState((root.dataset.mode ?? 'system') as Mode)
  const save = (next: { theme: ThemeId; mode: Mode }) => {
    setTheme(next.theme)
    setMode(next.mode)
    Object.assign(root.dataset, next)
    paintBrowser()
    try {
      localStorage.setItem('appearance', JSON.stringify(next))
    } catch {
      // Storage is blocked, so the choice lasts until the page closes.
    }
  }
  return (
    <section className="group">
      <h2>Appearance</h2>
      <fieldset>
        <legend className="visually-hidden">Light or dark</legend>
        <div className="segments">
          {MODES.map(([id, name]) => (
            <label key={id}>
              <input type="radio" name="mode" checked={mode === id} onChange={() => save({ theme, mode: id })} />
              {name}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="visually-hidden">Colour theme</legend>
        <div className="themes">
          {THEMES.map((t) => (
            <label key={t.id} data-theme={t.id}>
              <input type="radio" name="theme" className="visually-hidden" checked={theme === t.id} onChange={() => save({ theme: t.id, mode })} />
              <span className="theme-sample">
                <Logo />
              </span>
              {t.name}
            </label>
          ))}
        </div>
      </fieldset>
      <p className="muted">Saved on this device only.</p>
    </section>
  )
}
