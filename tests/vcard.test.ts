import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fromPicker, parseVcf } from '../src/phone/vcard.ts'

const wrap = (lines: string[]) => ['BEGIN:VCARD', ...lines, 'END:VCARD'].join('\r\n') + '\r\n'

test('converts Android 2.1 exports to vCard 4.0', () => {
  const [card] = parseVcf(
    wrap([
      'VERSION:2.1',
      'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=C3=89milie;Zo=\r\n=C3=A9;;;',
      'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Zo=C3=A9 =C3=89milie',
      'TEL;CELL;PREF:+49 170 1234567',
      'PHOTO;ENCODING=BASE64;JPEG:AAAA\r\n BBBB',
    ]),
  )
  assert.equal(card.name, 'Zoé Émilie')
  assert.match(card.text, /^BEGIN:VCARD\r\nVERSION:4\.0\r\n/)
  assert.match(card.text, /N:Émilie;Zoé;;;/)
  assert.match(card.text, /TEL;PREF=1;TYPE=cell:\+49 170 1234567/)
  assert.match(card.text, /PHOTO:data:image\/jpeg;base64,AAAABBBB/)
})

test('order and revision stamps do not change a contact', () => {
  const a = parseVcf(wrap(['VERSION:3.0', 'FN:Ada', 'TEL:1', 'EMAIL:a@b.c', 'REV:2020']) + wrap(['VERSION:3.0', 'FN:Bo']))
  const b = parseVcf(wrap(['VERSION:3.0', 'FN:Bo']) + wrap(['VERSION:3.0', 'REV:2026', 'EMAIL:a@b.c', 'FN:Ada', 'TEL:1']))
  assert.deepEqual(a, b)
  assert.equal(a.length, 2)
})

test('a contact without a display name gets one', () => {
  assert.equal(parseVcf(wrap(['VERSION:3.0', 'N:Hopper;Grace;;;']))[0].name, 'Grace Hopper')
  assert.match(parseVcf(wrap(['VERSION:3.0', 'TEL:555']))[0].text, /FN:555/)
})

test('picked contacts are escaped and folded', () => {
  const [card] = fromPicker([{ name: ['Doe; Jane, ' + 'ü'.repeat(80)], tel: ['1'], address: [{ addressLine: ['1 Main St'], city: 'Town' }] }])
  assert.match(card.text, /FN:Doe\\; Jane\\, /)
  assert.match(card.text, /ADR:;;1 Main St;Town;;;/)
  for (const line of card.text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75)
})
