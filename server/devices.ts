import { randomBytes } from 'node:crypto'
import { caProofText, codeFromDigest, deviceProofText, pairingText, serverProofText } from '../shared/protocol.ts'
import { sha256, verifySignature, type Identity } from './identity.ts'
import type { Store } from './store.ts'
import { HttpError, uniqueFolder } from './syncs.ts'

const PAIR_LIFE = 2 * 60_000
const TOKEN_LIFE = 12 * 3_600_000

interface Pairing {
  id: string
  name: string
  key: string
  address: string
  nonce: string
  code: string | null
  status: 'pending' | 'approved' | 'rejected'
  expires: number
}

/** Pairing codes, proof of identity and access tokens for phones. */
export class Devices {
  private pairings = new Map<string, Pairing>()
  private challenges = new Map<string, { deviceId: string; expires: number }>()
  private tokens = new Map<string, { deviceId: string; expires: number }>()
  private seen = new Map<string, number>()
  private store: Store
  private identity: Identity
  private changed: () => void
  private caFingerprint: string

  constructor(store: Store, identity: Identity, caFingerprint: string, changed: () => void) {
    this.caFingerprint = caFingerprint
    this.store = store
    this.identity = identity
    this.changed = changed
  }

  private clean() {
    const now = Date.now()
    for (const map of [this.pairings, this.challenges, this.tokens]) {
      for (const [key, value] of map) if (value.expires < now) map.delete(key)
    }
  }

  /**
   * Both sides commit to their keys before either random value is known, so an
   * attacker in the middle gets one guess in a million at a matching code.
   */
  async startPairing(body: { name?: unknown; publicKey?: unknown }, address: string) {
    this.clean()
    const { name, publicKey } = body
    if (typeof name !== 'string' || typeof publicKey !== 'string' || publicKey.length > 400) {
      throw new HttpError(400, 'bad_pairing', 'The pairing request is not valid.')
    }
    for (const [id, p] of this.pairings) if (p.address === address) this.pairings.delete(id)
    if (this.pairings.size >= 5) throw new HttpError(429, 'too_many', 'Too many phones are pairing. Try again in two minutes.')
    const p: Pairing = {
      id: randomBytes(16).toString('hex'),
      name: name.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 40) || 'Phone',
      key: publicKey,
      address,
      nonce: randomBytes(16).toString('hex'),
      code: null,
      status: 'pending',
      expires: Date.now() + PAIR_LIFE,
    }
    this.pairings.set(p.id, p)
    return { pairId: p.id, serverKey: this.identity.publicKey, commitment: sha256(p.nonce), caProof: await this.identity.sign(caProofText(this.caFingerprint)) }
  }

  revealPairing(body: { pairId?: unknown; nonce?: unknown }) {
    const p = this.pairing(String(body.pairId))
    if (p.code || typeof body.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(body.nonce)) {
      throw new HttpError(400, 'bad_pairing', 'The pairing request is not valid.')
    }
    p.code = codeFromDigest(sha256(pairingText(p.key, this.identity.publicKey, body.nonce, p.nonce)))
    this.changed()
    return { nonce: p.nonce }
  }

  private pairing(id: string) {
    this.clean()
    const p = this.pairings.get(id)
    if (!p) throw new HttpError(404, 'pairing_expired', 'This pairing code has expired. Start again.')
    return p
  }

  pairingStatus(id: string) {
    return { status: this.pairing(id).status }
  }

  resolvePairing(id: string, approve: boolean) {
    const p = this.pairing(id)
    if (p.status !== 'pending' || !p.code) throw new HttpError(409, 'not_pending', 'This phone is no longer waiting.')
    p.status = approve ? 'approved' : 'rejected'
    if (approve) {
      const deviceId = sha256(p.key).slice(0, 32)
      this.store.addDevice({
        id: deviceId,
        name: p.name,
        folder: uniqueFolder(this.store, deviceId, p.name),
        public_key: p.key,
        paired_at: Date.now(),
      })
    }
    this.changed()
  }

  pendingPairings() {
    this.clean()
    return [...this.pairings.values()]
      .filter((p) => p.status === 'pending' && p.code)
      .map((p) => ({ id: p.id, name: p.name, code: p.code!, address: p.address }))
  }

  async challenge(body: { deviceId?: unknown; clientNonce?: unknown }) {
    this.clean()
    const { deviceId, clientNonce } = body
    if (typeof deviceId !== 'string' || typeof clientNonce !== 'string' || !/^[0-9a-f]{32}$/.test(clientNonce)) {
      throw new HttpError(400, 'bad_request', 'The sign-in request is not valid.')
    }
    if (!this.store.device(deviceId)) throw new HttpError(403, 'not_paired', 'This phone is not paired with the PC.')
    if (this.challenges.size > 1000) throw new HttpError(429, 'too_many', 'Too many requests. Try again shortly.')
    const nonce = randomBytes(16).toString('hex')
    this.challenges.set(nonce, { deviceId, expires: Date.now() + 60_000 })
    return { nonce, signature: await this.identity.sign(serverProofText(clientNonce, nonce)) }
  }

  async signIn(body: { deviceId?: unknown; nonce?: unknown; signature?: unknown }) {
    const nonce = String(body.nonce)
    const challenge = this.challenges.get(nonce)
    this.challenges.delete(nonce)
    const device = challenge && challenge.expires > Date.now() ? this.store.device(challenge.deviceId) : undefined
    if (!device || body.deviceId !== device.id || !(await verifySignature(device.public_key, deviceProofText(nonce), String(body.signature)))) {
      throw new HttpError(403, 'not_paired', 'The PC could not confirm this phone.')
    }
    const token = randomBytes(32).toString('hex')
    this.tokens.set(token, { deviceId: device.id, expires: Date.now() + TOKEN_LIFE })
    return { token }
  }

  authorize(header: string | undefined) {
    const entry = this.tokens.get(header?.replace(/^Bearer /, '') ?? '')
    if (!entry || entry.expires < Date.now()) throw new HttpError(401, 'signed_out', 'Sign in again.')
    const device = this.store.device(entry.deviceId)
    if (!device) throw new HttpError(403, 'not_paired', 'This phone is not paired with the PC.')
    const before = this.seen.get(device.id) ?? 0
    this.seen.set(device.id, Date.now())
    if (Date.now() - before > 30_000) this.changed()
    return device
  }

  isOnline(id: string) {
    return Date.now() - (this.seen.get(id) ?? 0) < 30_000
  }

  revoke(id: string) {
    this.store.revokeDevice(id)
    for (const [token, entry] of this.tokens) if (entry.deviceId === id) this.tokens.delete(token)
    this.changed()
  }
}
