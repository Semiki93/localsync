/**
 * Colour themes for the console, the web version and the Android app.
 * Every theme is the Evergreen palette moved to another hue, so contrast and hierarchy stay the same.
 * After a change, run "npm run themes" to write the CSS and the Android resources.
 */
export interface Theme {
  id: string
  name: string
  /** OKLCH hue. */
  hue: number
  /** Strength of the colour compared to Evergreen. */
  chroma: number
  /** The same for buttons, the sidebar and the logo. */
  accent?: number
  /** The PC half of the logo, which must stand out from the phone half. */
  pc?: string
  /** Exact values where moving the hue is not enough, as [light, dark]. */
  exact?: Record<string, [string, string]>
}

export const THEMES = [
  { id: 'evergreen', name: 'Evergreen', hue: 0, chroma: 1 },
  { id: 'ocean', name: 'Ocean', hue: 255, chroma: 1.2, accent: 1.7 },
  { id: 'violet', name: 'Violet', hue: 295, chroma: 1.2, accent: 2.1 },
  { id: 'rose', name: 'Rose', hue: 355, chroma: 1.1, accent: 1.9 },
  { id: 'ember', name: 'Ember', hue: 45, chroma: 1, accent: 1.4, pc: '#8ccbff' },
  {
    id: 'graphite', name: 'Graphite', hue: 0, chroma: 0,
    // True black saves power on OLED screens.
    exact: {
      ground: ['#f4f4f4', '#000000'], surface: ['#ffffff', '#141414'], sunken: ['#e9e9e9', '#202020'],
      primary: ['#2b2b2b', '#ededed'], 'primary-press': ['#111111', '#ffffff'], 'on-primary': ['#ffffff', '#161616'],
      shell: ['#262626', '#1f1f1f'], 'shell-raised': ['#404040', '#363636'],
    },
  },
] as const satisfies readonly Theme[]

export type ThemeId = (typeof THEMES)[number]['id']
export const MODES = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] as const
export type Mode = (typeof MODES)[number][0]
