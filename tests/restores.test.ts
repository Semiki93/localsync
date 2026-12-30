import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Phone, hash, item, startApp } from './client.ts'

let app: Awaited<ReturnType<typeof startApp>>
let phone: Phone
const CARDS = [
  'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Ada\\, Countess\r\nTEL;TYPE=cell:+15550100\r\nEMAIL;TYPE=home:ada@example.com\r\nEND:VCARD\r\n',
  // Two people with one name, and a name that is folded over two lines.
  'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Grace\r\nTEL:+15550101\r\nEND:VCARD\r\n',
  'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Gra\r\n ce\r\nitem1.TEL;TYPE="cell,voice":+15550102\r\nEND:VCARD\r\n',
]

before(async () => {
  app = await startApp(48316)
  phone = new Phone(app)
  const { pairId } = await phone.pair('Pixel 9')
  await app.admin(`/pairing/${pairId}/approve`)
  await phone.signIn()
  const data = CARDS.map((c) => Buffer.from(c))
  const items = data.map((c, i) => item(`${i}.vcf`, c, 'contact'))
  const session = await phone.approved(items)
  await phone.send('/sync/manifest', 'POST', session)
  for (const [i, c] of data.entries()) await phone.chunk(session.sessionId, items[i].id, 0, c, hash(c))
  await phone.send('/sync/complete', 'POST', { sessionId: session.sessionId })
})
after(() => app.close())

async function ask() {
  const id = (await phone.send('/contacts/restore', 'POST', {})).body.restoreId as string
  return { id, backup: (await app.state()).restores[0].backups[0].id }
}

test('the console lists contacts with their phone numbers and email addresses', async () => {
  const { id, backup } = await ask()
  const { body } = await app.admin(`/restores/${id}/contacts?backup=${backup}`, 'GET')
  assert.deepEqual(body, [
    { index: 0, name: 'Ada, Countess', phone: '+15550100', email: 'ada@example.com' },
    { index: 1, name: 'Grace', phone: '+15550101', email: '' },
    { index: 2, name: 'Grace', phone: '+15550102', email: '' },
  ])
  assert.equal((await app.admin(`/restores/${id}/contacts?backup=99`, 'GET')).status, 400)
})

test('only the chosen contacts are sent', async () => {
  const { id, backup } = await ask()
  assert.equal((await app.admin(`/restores/${id}/approve`, 'POST', { backup, contacts: [0, 2] })).status, 200)
  assert.equal((await phone.send(`/contacts/restore/${id}`)).body.contacts, CARDS[0] + CARDS[2])
})

test('an empty or invalid choice never sends everything', async () => {
  const { id, backup } = await ask()
  for (const contacts of [[], [3], [-1], ['0'], 'all', null]) {
    assert.equal((await app.admin(`/restores/${id}/approve`, 'POST', { backup, contacts })).status, 400)
  }
  assert.equal((await phone.send(`/contacts/restore/${id}`)).body.status, 'waiting')
  assert.equal((await app.admin(`/restores/${id}/approve`, 'POST', { backup })).status, 200)
  assert.equal((await phone.send(`/contacts/restore/${id}`)).body.contacts, CARDS.join(''))
})
