import assert from 'node:assert/strict'
import { test } from 'node:test'
import { judge } from '../server/firewall.ts'

const facts = (category: string, allow: string[], block: string[] = [], enabled = true) => judge({ network: 'Home', category, enabled, allow, block })

test('a rule only counts for the kind of network the PC is on', () => {
  assert.equal(facts('Public', []).open, false)
  assert.equal(facts('Public', ['Private']).open, false)
  assert.equal(facts('Public', ['Private, Public']).open, true)
  assert.equal(facts('Private', ['Private']).open, true)
  assert.equal(facts('DomainAuthenticated', ['Domain']).open, true)
  assert.equal(facts('Public', ['Any']).open, true)
})

test('a block rule wins, unless the firewall is off', () => {
  assert.deepEqual(facts('Public', ['Any'], ['Public']), { network: 'Home', isPublic: true, open: false, blocked: true })
  assert.equal(facts('Private', ['Any'], ['Public']).open, true)
  assert.equal(facts('Public', [], [], false).open, true)
})