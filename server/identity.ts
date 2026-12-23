import { createHash, webcrypto } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KEY = { name: 'ECDSA', namedCurve: 'P-256' }
const SIGN = { name: 'ECDSA', hash: 'SHA-256' }

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** The PC's long-lived signing key. Phones pin it when they pair. */
export class Identity {
  private key!: CryptoKey
  publicKey = ''

  async load(dir: string) {
    const file = join(dir, 'identity.json')
    if (!existsSync(file)) {
      const pair = (await webcrypto.subtle.generateKey(KEY, true, ['sign', 'verify'])) as CryptoKeyPair
      writeFileSync(
        file,
        JSON.stringify({
          private: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64'),
          public: Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64'),
        }),
        { mode: 0o600 },
      )
    }
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    this.key = await webcrypto.subtle.importKey('pkcs8', Buffer.from(saved.private, 'base64'), KEY, false, ['sign']) as CryptoKey
    this.publicKey = saved.public
  }

  async sign(text: string) {
    return Buffer.from(await webcrypto.subtle.sign(SIGN, this.key, Buffer.from(text))).toString('base64')
  }
}

export async function verifySignature(publicKey: string, text: string, signature: string) {
  try {
    const key = await webcrypto.subtle.importKey('spki', Buffer.from(publicKey, 'base64'), KEY, false, ['verify'])
    return await webcrypto.subtle.verify(SIGN, key, Buffer.from(signature, 'base64'), Buffer.from(text))
  } catch {
    return false
  }
}
