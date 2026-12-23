import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { X509Certificate, randomBytes, webcrypto } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
const DAY = 86_400_000
x509.cryptoProvider.set(webcrypto as unknown as Crypto)

const pem = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`
const pemBody = (text: string) => Buffer.from(text.replace(/-----[^-]+-----|\s/g, ''), 'base64')

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts)
  const length = body.length < 128 ? [body.length] : [0x81, body.length]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}

/**
 * Users install this CA on their phone, so it is limited to private addresses
 * and local names. A leaked key could not be used to impersonate a public site.
 */
function nameConstraints() {
  const ranges = [
    [10, 0, 0, 0, 255, 0, 0, 0],
    [172, 16, 0, 0, 255, 240, 0, 0],
    [192, 168, 0, 0, 255, 255, 0, 0],
    [127, 0, 0, 0, 255, 0, 0, 0],
  ]
  const trees = [
    ...['local', 'localhost'].map((n) => der(0x30, der(0x82, Buffer.from(n)))),
    ...ranges.map((r) => der(0x30, der(0x87, Buffer.from(r)))),
  ]
  return new x509.Extension('2.5.29.30', true, new Uint8Array(der(0x30, der(0xa0, ...trees))))
}

const newKeys = () => webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as Promise<CryptoKeyPair>
const serial = () => '01' + randomBytes(15).toString('hex')

export class Certificates {
  private caCert!: x509.X509Certificate
  private caKey!: CryptoKey
  caPem = ''
  fingerprint = ''
  private dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  async load(pcName: string) {
    const certFile = join(this.dir, 'ca.crt')
    const keyFile = join(this.dir, 'ca.key')
    if (existsSync(certFile) && existsSync(keyFile)) {
      this.caPem = readFileSync(certFile, 'utf8')
      this.caCert = new x509.X509Certificate(this.caPem)
      this.caKey = await webcrypto.subtle.importKey('pkcs8', pemBody(readFileSync(keyFile, 'utf8')), ALG, true, ['sign']) as CryptoKey
    } else {
      const keys = await newKeys()
      const name = `CN=LocalSync on ${pcName.replace(/[^\w .-]/g, '')}, O=LocalSync`
      this.caCert = await x509.X509CertificateGenerator.create({
        serialNumber: serial(),
        subject: name,
        issuer: name,
        notBefore: new Date(Date.now() - DAY),
        notAfter: new Date(Date.now() + 3650 * DAY),
        signingAlgorithm: ALG,
        publicKey: keys.publicKey,
        signingKey: keys.privateKey,
        extensions: [
          new x509.BasicConstraintsExtension(true, 0, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
          nameConstraints(),
          await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
        ],
      })
      this.caKey = keys.privateKey
      this.caPem = pem('CERTIFICATE', this.caCert.rawData)
      writeFileSync(keyFile, pem('PRIVATE KEY', await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)), { mode: 0o600 })
      writeFileSync(certFile, this.caPem)
    }
    this.fingerprint = new X509Certificate(this.caPem).fingerprint256
  }

  /** A fresh server certificate for the addresses in use right now. */
  async issue(addresses: string[], hostname: string) {
    const keys = await newKeys()
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serial(),
      subject: 'CN=LocalSync receiver',
      issuer: this.caCert.subject,
      notBefore: new Date(Date.now() - DAY),
      notAfter: new Date(Date.now() + 390 * DAY),
      signingAlgorithm: ALG,
      publicKey: keys.publicKey,
      signingKey: this.caKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1']),
        new x509.SubjectAlternativeNameExtension([
          { type: 'dns', value: 'localhost' },
          { type: 'dns', value: `${hostname}.local` },
          ...addresses.map((value) => ({ type: 'ip' as const, value })),
        ]),
        await x509.AuthorityKeyIdentifierExtension.create(this.caCert.publicKey),
      ],
    })
    return {
      key: pem('PRIVATE KEY', await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)),
      cert: pem('CERTIFICATE', cert.rawData) + this.caPem,
    }
  }
}
