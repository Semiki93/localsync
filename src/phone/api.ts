import {
  codeFromDigest,
  deviceProofText,
  pairingText,
  receiptText,
  serverProofText,
  type PcStatus,
  type Receipt,
} from '../../shared/protocol.ts'
import { clear, get, put } from './storage.ts'

const KEY = { name: 'ECDSA', namedCurve: 'P-256' }
const SIGN = { name: 'ECDSA', hash: 'SHA-256' }

interface Trust {
  deviceId: string
  serverKey: string
  pcName: string
}

export class ApiError extends Error {
  status: number
  code: string
  body: Record<string, any>
  constructor(status: number, body: Record<string, any>) {
    super(body.message ?? 'The PC did not answer as expected.')
    this.status = status
    this.code = body.code ?? ''
    this.body = body
  }
}

const encode = (text: string) => new TextEncoder().encode(text)
const toHex = (data: ArrayBuffer | Uint8Array) => [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, '0')).join('')
const toBase64 = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)))
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
const randomHex = () => toHex(crypto.getRandomValues(new Uint8Array(16)))
export const sha256 = async (data: string | Uint8Array<ArrayBuffer>) =>
  toHex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encode(data) : data))

let token = ''
let trust: Trust | undefined

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/v1${path}`, { cache: 'no-store', ...init })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiError(response.status, body)
  return body
}

const post = <T>(path: string, body: unknown, headers: HeadersInit = {}) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } })

async function deviceKeys() {
  const saved = await get<CryptoKeyPair>('kv', 'keys')
  if (saved) return saved
  const pair = await crypto.subtle.generateKey(KEY, false, ['sign', 'verify'])
  await put('kv', 'keys', pair)
  return pair
}

async function signedByPc(serverKey: string, text: string, signature: string) {
  const key = await crypto.subtle.importKey('spki', fromBase64(serverKey), KEY, false, ['verify'])
  return crypto.subtle.verify(SIGN, key, fromBase64(signature), encode(text))
}

export const loadTrust = async () => (trust = await get<Trust>('kv', 'trust'))

export async function forgetPc() {
  trust = undefined
  token = ''
  await put('kv', 'trust', undefined)
  await clear('synced')
}

export async function startPairing(name: string) {
  const keys = await deviceKeys()
  const publicKey = toBase64(await crypto.subtle.exportKey('spki', keys.publicKey))
  const { pcName } = await request<PcStatus>('/hello')
  const start = await post<{ pairId: string; serverKey: string; commitment: string }>('/pair/start', { name, publicKey })
  const nonce = randomHex()
  const reveal = await post<{ nonce: string }>('/pair/reveal', { pairId: start.pairId, nonce })
  if ((await sha256(reveal.nonce)) !== start.commitment) throw new Error('The PC could not be confirmed. Do not continue on this network.')
  const code = codeFromDigest(await sha256(pairingText(publicKey, start.serverKey, nonce, reveal.nonce)))
  return {
    code,
    poll: () => request<{ status: 'pending' | 'approved' | 'rejected' }>(`/pair/${start.pairId}`),
    async finish() {
      trust = { deviceId: (await sha256(publicKey)).slice(0, 32), serverKey: start.serverKey, pcName }
      await clear('synced')
      await put('kv', 'trust', trust)
    },
  }
}

async function signIn() {
  if (!trust) throw new ApiError(403, { code: 'not_paired' })
  const { deviceId, serverKey } = trust
  const clientNonce = randomHex()
  const challenge = await post<{ nonce: string; signature: string }>('/auth/challenge', { deviceId, clientNonce })
  if (!(await signedByPc(serverKey, serverProofText(clientNonce, challenge.nonce), challenge.signature))) {
    throw new ApiError(495, { code: 'wrong_pc', message: 'This is not the PC you paired with.' })
  }
  const keys = await deviceKeys()
  const signature = toBase64(await crypto.subtle.sign(SIGN, keys.privateKey, encode(deviceProofText(challenge.nonce))))
  token = (await post<{ token: string }>('/auth/verify', { deviceId, nonce: challenge.nonce, signature })).token
}

/** Signs in when needed, and once more if the PC restarted in between. */
export async function authed<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!token) await signIn()
  const send = () => request<T>(path, { ...init, headers: { ...(init.headers as object), Authorization: `Bearer ${token}` } })
  try {
    return await send()
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error
    await signIn()
    return send()
  }
}

export const authedPost = <T>(path: string, body: unknown) =>
  authed<T>(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })

export async function checkReceipt(receipt: Receipt, id: string, sha?: string) {
  if (!trust || receipt.id !== id || (sha && receipt.sha256 !== sha)) return false
  return signedByPc(trust.serverKey, receiptText(trust.deviceId, receipt), receipt.signature)
}
