export interface Card {
  name: string
  text: string
}

export interface PickedContact {
  name?: string[]
  tel?: string[]
  email?: string[]
  address?: { addressLine?: string[]; city?: string; region?: string; postalCode?: string; country?: string }[]
}

const escape = (v: string) => v.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, '\\$&')

function decodeQuoted(value: string, charset: string) {
  const bytes: number[] = []
  for (let i = 0; i < value.length; i++) {
    const hex = value[i] === '=' && /^[0-9a-f]{2}$/i.test(value.slice(i + 1, i + 3))
    if (hex) {
      bytes.push(parseInt(value.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(...new TextEncoder().encode(value[i]))
  }
  try {
    return new TextDecoder(charset).decode(new Uint8Array(bytes))
  } catch {
    return new TextDecoder().decode(new Uint8Array(bytes))
  }
}

/** Lines may be at most 75 bytes, and a character must not be split. */
function fold(line: string) {
  const encoder = new TextEncoder()
  let out = ''
  let width = 0
  for (const char of line) {
    const size = encoder.encode(char).length
    if (width + size > 75) {
      out += '\r\n '
      width = 1
    }
    out += char
    width += size
  }
  return out
}

function build(name: string, lines: string[]): Card {
  const body = [...new Set(lines)].sort()
  return { name, text: ['BEGIN:VCARD', 'VERSION:4.0', ...body, 'END:VCARD'].map(fold).join('\r\n') + '\r\n' }
}

/** Converts one vCard 2.1 or 3.0 property to its 4.0 form. */
function convert(line: string) {
  const split = /^((?:"[^"]*"|[^":])*):([\s\S]*)$/.exec(line)
  if (!split) return null
  let value = split[2]
  const [rawName, ...rawParams] = split[1].split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/)
  const property = rawName.toUpperCase()
  if (/^(BEGIN|END|VERSION|REV|PRODID)$/.test(property.replace(/^.*\./, ''))) return null

  const params: string[] = []
  const types = new Set<string>()
  let encoding = ''
  let charset = 'utf-8'
  for (const param of rawParams) {
    const at = param.indexOf('=')
    const key = at < 0 ? 'TYPE' : param.slice(0, at).toUpperCase()
    const content = at < 0 ? param : param.slice(at + 1)
    if (key === 'ENCODING' || /^(quoted-printable|base64)$/i.test(content)) encoding = content.toUpperCase()
    else if (key === 'CHARSET') charset = content
    else if (key === 'TYPE') for (const t of content.replaceAll('"', '').split(',')) types.add(t.toLowerCase())
    else params.push(`${key}=${content}`)
  }
  if (encoding === 'QUOTED-PRINTABLE') value = decodeQuoted(value, charset).replace(/\r?\n/g, '\\n')
  if (encoding === 'B' || encoding === 'BASE64') {
    const kind = [...types].find((t) => /^(jpe?g|png|gif|webp)$/.test(t)) ?? 'jpeg'
    return `${property}:data:image/${kind === 'jpg' ? 'jpeg' : kind};base64,${value.replace(/\s/g, '')}`
  }
  if (types.delete('pref')) params.push('PREF=1')
  if (types.size) params.push(`TYPE=${types.size > 1 ? `"${[...types].sort().join(',')}"` : [...types][0]}`)
  return [property, ...params.sort()].join(';') + `:${value}`
}

const unescape = (v: string) => v.replace(/\\n/gi, ' ').replace(/\\(.)/g, '$1')

export function parseVcf(text: string): Card[] {
  const joined = text
    // Quoted-printable values continue after a trailing "=".
    .replace(/^[^\r\n]*QUOTED-PRINTABLE[^\r\n]*(?:\r?\n[^\r\n]*)*?(?<!=)$/gim, (m) => m.replace(/=\r?\n/g, ''))
    .replace(/\r?\n[ \t]/g, '')
  const cards: Card[] = []
  for (const block of joined.match(/BEGIN:VCARD[\s\S]*?END:VCARD/gi) ?? []) {
    const lines = block.split(/\r?\n/).map(convert).filter((l) => l !== null)
    let name = unescape(lines.find((l) => /^FN[;:]/.test(l))?.replace(/^[^:]*:/, '') ?? '').trim()
    if (!name) {
      const parts = lines.find((l) => /^N[;:]/.test(l))?.replace(/^[^:]*:/, '').split(/(?<!\\);/) ?? []
      name = unescape([parts[1], parts[0]].filter(Boolean).join(' ')).trim()
      if (!name) name = unescape(lines.find((l) => /^(ORG|TEL|EMAIL)[;:]/.test(l))?.replace(/^[^:]*:/, '') ?? 'No name')
      const kept = lines.filter((l) => !/^FN[;:]/.test(l))
      cards.push(build(name, [...kept, `FN:${escape(name)}`]))
    } else cards.push(build(name, lines))
  }
  return sortCards(cards)
}

export function fromPicker(contacts: PickedContact[]): Card[] {
  return sortCards(
    contacts.map((c) => {
      const name = c.name?.find((n) => n.trim())?.trim() || c.tel?.[0] || c.email?.[0] || 'No name'
      return build(name, [
        `FN:${escape(name)}`,
        ...(c.tel ?? []).map((t) => `TEL:${escape(t.trim())}`),
        ...(c.email ?? []).map((e) => `EMAIL:${escape(e.trim())}`),
        ...(c.address ?? []).map(
          (a) => `ADR:;;${[(a.addressLine ?? []).join(', '), a.city, a.region, a.postalCode, a.country].map((p) => escape(p ?? '')).join(';')}`,
        ),
      ])
    }),
  )
}

/** Byte order rather than locale order, so the result is the same on every phone. */
function sortCards(cards: Card[]) {
  const unique = new Map(cards.map((c) => [c.text, c]))
  return [...unique.values()].sort((a, b) => (a.name === b.name ? (a.text < b.text ? -1 : 1) : a.name < b.name ? -1 : 1))
}
