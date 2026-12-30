// Writes src/themes.css and the Android theme resources from shared/themes.ts.
import { mkdirSync, writeFileSync } from 'node:fs'
import { THEMES, type Theme } from '../shared/themes.ts'

/** Evergreen, as [light, dark]. */
const BASE: Record<string, [string, string]> = {
  ground: ['#f1f5f3', '#0d1614'],
  surface: ['#ffffff', '#15211e'],
  sunken: ['#e5ece9', '#1d2c28'],
  line: ['#d3deda', '#2b3d38'],
  control: ['#7d918b', '#67807a'],
  ink: ['#10211d', '#e9f2ef'],
  'ink-soft': ['#4b605a', '#a3b8b1'],
  primary: ['#0b6655', '#6fe0c0'],
  'primary-press': ['#084f42', '#92ebd1'],
  'on-primary': ['#ffffff', '#06251e'],
  shell: ['#0b4f45', '#0a3a33'],
  'shell-raised': ['#17645a', '#14504a'],
  'shell-off': ['#3b4a46', '#27332f'],
  'on-shell': ['#f0faf7', '#f0faf7'],
  'on-shell-soft': ['#b9dbd2', '#b9dbd2'],
  mint: ['#6fe0c0', '#6fe0c0'],
  gold: ['#ffc14d', '#ffc14d'],
}
/** The same in every theme, because these colours carry a meaning. */
const FIXED = { good: ['#0b6655', '#6fe0c0'], warn: ['#8a5300', '#ffc977'], bad: ['#b3203f', '#ff9bad'], photo: ['#c27800', '#ffc14d'], video: ['#d8456b', '#ff7d9b'], audio: ['#8a55d6', '#c6a4ff'], document: ['#4c8712', '#a9d95f'], contact: ['#2f74e0', '#7db2ff'] }
const WEB_ONLY = ['primary-press', 'shell-raised']
const ACCENTS = ['primary', 'primary-press', 'shell', 'shell-raised', 'mint']

const linear = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))

function toOklch(hex: string) {
  const [r, g, b] = linear(hex)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, C: Math.hypot(A, B) }
}

/** Lowers the chroma until the colour fits on a normal screen. */
function toHex(L: number, C: number, hue: number): string {
  const a = C * Math.cos((hue * Math.PI) / 180)
  const b = C * Math.sin((hue * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  if (C > 0.001 && rgb.some((c) => c < -0.0005 || c > 1.0005)) return toHex(L, C * 0.97, hue)
  return '#' + rgb.map((c) => Math.min(1, Math.max(0, c))).map((c) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)).toString(16).padStart(2, '0')).join('')
}

function palette(theme: Theme) {
  const move = (hex: string, strength: number) => {
    if (theme.id === 'evergreen') return hex
    const { L, C } = toOklch(hex)
    return toHex(L, C < 0.0005 ? 0 : C * strength, theme.hue)
  }
  return Object.fromEntries(
    Object.entries(BASE).map(([token, [light, dark]]) => {
      if (token === 'gold') return [token, [theme.pc ?? light, theme.pc ?? dark]]
      const strength = (ACCENTS.includes(token) && theme.accent) || theme.chroma
      return [token, theme.exact?.[token] ?? [move(light, strength), move(dark, strength)]]
    }),
  ) as Record<string, [string, string]>
}

const luminance = (hex: string) => linear(hex).reduce((n, c, i) => n + c * [0.2126, 0.7152, 0.0722][i], 0)
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}
const RULES: [front: string, back: string, minimum: number][] = [
  ...['ground', 'surface', 'sunken'].flatMap((b): [string, string, number][] => [['ink', b, 7], ['ink-soft', b, 4.5], ['primary', b, 4.5]]),
  ...['ground', 'surface'].flatMap((b): [string, string, number][] => [['good', b, 4.5], ['warn', b, 4.5], ['bad', b, 4.5], ['photo', b, 3], ['video', b, 3], ['audio', b, 3], ['document', b, 3], ['contact', b, 3], ['control', b, 3]]),
  ['on-primary', 'primary', 4.5], ['on-primary', 'primary-press', 4.5],
  ...['shell', 'shell-raised', 'shell-off'].map((b): [string, string, number] => ['on-shell', b, 4.5]),
  ['on-shell-soft', 'shell', 4.5], ['on-shell-soft', 'shell-off', 4.5], ['mint', 'shell', 3], ['gold', 'shell', 3],
]

const all = THEMES.map((theme: Theme) => ({ ...theme, colors: palette(theme) }))
let lowest = Infinity
for (const theme of all) {
  const colors: Record<string, string[]> = { ...theme.colors, ...FIXED }
  for (const [front, back, minimum] of RULES) {
    for (const mode of [0, 1]) {
      const ratio = contrast(colors[front][mode], colors[back][mode])
      lowest = Math.min(lowest, ratio / minimum)
      if (ratio < minimum) {
        console.error(`${theme.name} ${mode ? 'dark' : 'light'}: ${front} on ${back} is ${ratio.toFixed(2)}, needs ${minimum}`)
        process.exitCode = 1
      }
    }
  }
}

const note = 'Written by scripts/themes.ts. Change shared/themes.ts instead.'
const pair = ([light, dark]: string[]) => (light === dark ? light : `light-dark(${light}, ${dark})`)
const block = (selector: string, colors: Record<string, string[]>) => `${selector} {\n${Object.entries(colors).map(([t, c]) => `  --${t}: ${pair(c)};\n`).join('')}}\n`
writeFileSync(
  'src/themes.css',
  `/* ${note} */\n` + block(':root', FIXED) + all.map((t) => block(t.id === 'evergreen' ? `:root, [data-theme='${t.id}']` : `[data-theme='${t.id}']`, t.colors)).join(''),
)

const res = 'android/app/src/main/res'
const xml = (path: string, body: string) => {
  mkdirSync(`${res}/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true })
  writeFileSync(`${res}/${path}`, `<?xml version="1.0" encoding="utf-8"?>\n<!-- ${note} -->\n${body}`)
}
const native = (token: string) => token.replaceAll('-', '_')
const tokens = Object.keys(BASE).filter((t) => !WEB_ONLY.includes(t))
for (const [folder, mode] of [['values', 0], ['values-night', 1]] as const) {
  const line = (name: string, hex: string) => `    <color name="${name}">${hex.toUpperCase()}</color>\n`
  xml(
    `${folder}/colors.xml`,
    `<resources>\n    <bool name="light">${!mode}</bool>\n${Object.entries(FIXED).map(([t, c]) => line(t, c[mode])).join('')}` +
      all.map((t) => tokens.map((token) => line(`${t.id}_${native(token)}`, t.colors[token][mode])).join('')).join('') +
      '</resources>\n',
  )
}
xml(
  'values/themes.xml',
  `<resources>\n${tokens.map((t) => `    <attr name="tone_${native(t)}" format="color" />\n`).join('')}` +
    all
      .map((t) => `    <style name="App.${t.name}" parent="App.Base">\n${tokens.map((token) => `        <item name="tone_${native(token)}">@color/${t.id}_${native(token)}</item>\n`).join('')}    </style>\n`)
      .join('') +
    '</resources>\n',
)
// The code keeps using R.color.ink and so on. Each one follows the theme of the screen.
for (const token of tokens) {
  xml(`color/${native(token)}.xml`, `<selector xmlns:android="http://schemas.android.com/apk/res/android">\n    <item android:color="?attr/tone_${native(token)}" />\n</selector>\n`)
}
console.log(`${all.length} themes written. Closest contrast is ${(lowest * 100).toFixed(0)}% of its minimum.`)
