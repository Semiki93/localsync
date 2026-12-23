import { createHash, randomBytes, webcrypto } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, type AppOptions } from '../server/app.ts'
import {
  codeFromDigest,
  deviceProofText,
  manifestText,
  pairingText,
  sampleRanges,
  type Category,
  type ConsoleState,
  type ManifestItem,
} from '../shared/protocol.ts'

export const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

export function fingerprint(data: Buffer) {
  const h = createHash('sha256').update(`${data.length}\n`)
  for (const [a, b] of sampleRanges(data.length)) h.update(data.subarray(a, b))
  return h.digest('hex')
}

export const item = (name: string, data: Buffer, category: Category = 'photo', path = `DCIM/Camera/${name}`): ManifestItem => ({
  id: fingerprint(data),
  name,
  path,
  size: data.length,
  category,
  capturedAt: new Date(2026, 4, 17, 12).getTime(),
})

interface Reply {
  status: number
  body: any
}

export function call(url: string, method = 'GET', body?: unknown, headers: Record<string, string | number> = {}): Promise<Reply> {
  const raw = Buffer.isBuffer(body)
  const payload = body === undefined ? undefined : raw ? (body as Buffer) : Buffer.from(JSON.stringify(body))
  return new Promise((done, fail) => {
    const send = url.startsWith('https') ? httpsRequest : httpRequest
    const req = send(
      url,
      {
        method,
        rejectUnauthorized: false,
        headers: { ...(payload && { 'Content-Length': payload.length, ...(!raw && { 'Content-Type': 'application/json' }) }), ...headers },
      },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (d) => parts.push(d))
        res.on('end', () => {
          const text = Buffer.concat(parts).toString()
          let parsed: unknown = text
          try {
            parsed = JSON.parse(text)
          } catch {}
          done({ status: res.statusCode!, body: parsed })
        })
      },
    )
    req.on('error', fail)
    req.end(payload)
  })
}

export async function startApp(lanPort: number, distDir = join(import.meta.dirname, '..', 'dist'), address = '127.0.0.2', extra: Partial<AppOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'localsync-test-'))
  const root = join(dir, 'backup')
  const consolePort = lanPort + 1
  const start = () =>
    createApp({ dataDir: join(dir, 'data'), distDir, lanPort, consolePort, addresses: [{ address, prefix: 8 }], ...extra })
  let app = await start()
  const consoleBase = `http://localhost:${consolePort}`
  const admin = (path: string, method = 'POST', body?: unknown) =>
    call(`${consoleBase}/admin${path}`, method, body, { Origin: consoleBase })
  await admin('/settings', 'PUT', { root })

  const state = () =>
    new Promise<ConsoleState>((done, fail) => {
      const req = httpRequest(`${consoleBase}/admin/events`, (res) => {
        let text = ''
        res.on('data', (d) => {
          text += d
          if (!text.includes('\n\n')) return
          req.destroy()
          done(JSON.parse(text.slice(6, text.indexOf('\n\n'))))
        })
      })
      req.on('error', fail)
      req.end()
    })

  return {
    root,
    lan: `https://${address}:${lanPort}`,
    lanHttp: `http://${address}:${lanPort}`,
    console: consoleBase,
    admin,
    state,
    async restart() {
      await app.close()
      app = await start()
    },
    async close() {
      await app.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

type App = Awaited<ReturnType<typeof startApp>>

export class Phone {
  key!: CryptoKeyPair
  publicKey = ''
  token = ''
  app: App

  constructor(app: App) {
    this.app = app
  }

  get id() {
    return hash(this.publicKey).slice(0, 32)
  }

  async pair(name: string) {
    this.key = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
    this.publicKey = Buffer.from(await webcrypto.subtle.exportKey('spki', this.key.publicKey)).toString('base64')
    const start = await call(`${this.app.lan}/v1/pair/start`, 'POST', { name, publicKey: this.publicKey })
    const nonce = randomBytes(16).toString('hex')
    const reveal = await call(`${this.app.lan}/v1/pair/reveal`, 'POST', { pairId: start.body.pairId, nonce })
    const code = codeFromDigest(hash(pairingText(this.publicKey, start.body.serverKey, nonce, reveal.body.nonce)))
    return { pairId: start.body.pairId as string, code, commitmentHolds: hash(reveal.body.nonce) === start.body.commitment }
  }

  async signIn() {
    const challenge = await call(`${this.app.lan}/v1/auth/challenge`, 'POST', { deviceId: this.id, clientNonce: randomBytes(16).toString('hex') })
    if (challenge.status !== 200) return challenge
    const signature = Buffer.from(
      await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key.privateKey, Buffer.from(deviceProofText(challenge.body.nonce))),
    ).toString('base64')
    const reply = await call(`${this.app.lan}/v1/auth/verify`, 'POST', { deviceId: this.id, nonce: challenge.body.nonce, signature })
    this.token = reply.body.token ?? ''
    return reply
  }

  send(path: string, method = 'GET', body?: unknown, headers: Record<string, string | number> = {}) {
    return call(`${this.app.lan}/v1${path}`, method, body, { Authorization: `Bearer ${this.token}`, ...headers })
  }

  async approved(items: ManifestItem[]) {
    const { body } = await this.send('/sync/request', 'POST', { items })
    await this.app.admin(`/syncs/${body.requestId}/accept`)
    const poll = await this.send(`/sync/request/${body.requestId}`)
    return { sessionId: body.requestId as string, acceptToken: poll.body.acceptToken as string, digest: hash(manifestText(items)) }
  }

  chunk(sessionId: string, id: string, offset: number, data: Buffer, sha256 = '') {
    return this.send(`/sync/blob/${id}`, 'PUT', data, { 'X-Session': sessionId, 'X-Chunk-Offset': offset, 'X-Content-SHA256': sha256 })
  }
}
