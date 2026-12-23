import { mkdirSync, statSync, createReadStream, existsSync } from 'node:fs'
import { access, constants, mkdir, statfs } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import { hostname } from 'node:os'
import { extname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { ConsoleState, FolderTemplate, Settings } from '../shared/protocol.ts'
import { Certificates } from './certs.ts'
import { Devices } from './devices.ts'
import { openFirewall, readFirewall } from './firewall.ts'
import { hashFile, insideRoot } from './files.ts'
import { Identity } from './identity.ts'
import { Restores } from './restores.ts'
import { Store } from './store.ts'
import { HttpError, SyncManager } from './syncs.ts'
import {
  SleepGuard,
  defaultRoot,
  lanAddresses,
  listFolders,
  openUrl,
  revealFile,
  subnetCheck,
  type LanAddress,
} from './system.ts'

export interface AppOptions {
  dataDir: string
  distDir: string
  /** The Android app, offered on the setup page once it has been built. */
  apkFile?: string
  lanPort: number
  consolePort: number
  /** Replaces network detection, used by the tests. */
  addresses?: LanAddress[]
  openConsole?: boolean
  onQuit?: () => void
  readFirewall?: typeof readFirewall
  openFirewall?: typeof openFirewall
}

type Handler = (c: { req: IncomingMessage; res: ServerResponse; params: string[]; query: URLSearchParams }) => unknown
type Route = [method: string, path: RegExp, handler: Handler]

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

const SECURITY = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

async function readJson(req: IncomingMessage, limit = 1 << 20) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'not_json', 'Expected JSON.')
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length
    if (size > limit) throw new HttpError(413, 'too_large', 'The request is too large.')
    parts.push(part)
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (value && typeof value === 'object') return value
  } catch {
    // Falls through to the error below.
  }
  throw new HttpError(400, 'bad_json', 'The request is not valid JSON.')
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { ...SECURITY, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body ?? { ok: true }))
}

export async function createApp(options: AppOptions) {
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 })
  const pcName = hostname()
  const store = new Store(options.dataDir)
  const identity = new Identity()
  await identity.load(options.dataDir)
  const certificates = new Certificates(options.dataDir)
  await certificates.load(pcName)

  let settings: Settings = store.settings({ root: defaultRoot(), template: 'year-month', limitMBps: 0, stripGps: false })
  let addresses: LanAddress[] = []
  let inSubnet = subnetCheck([])
  const guard = new SleepGuard()

  const consoles = new Set<ServerResponse>()
  let pushTimer: NodeJS.Timeout | null = null
  const changed = () => {
    pushTimer ??= setTimeout(async () => {
      pushTimer = null
      guard.set(syncs.transferring)
      if (!consoles.size) return
      const data = `data: ${JSON.stringify(await consoleState())}\n\n`
      for (const c of consoles) c.write(data)
    }, 200)
  }

  const syncs = new SyncManager(store, identity, () => settings, changed)
  const restores = new Restores(store, changed)
  const devices = new Devices(store, identity, certificates.fingerprint, changed)

  // Tests use made-up addresses, so they only look at the firewall when they bring their own.
  const checkFirewall = options.readFirewall ?? (options.addresses ? async () => null : readFirewall)
  let firewall: Awaited<ReturnType<typeof readFirewall>> = null
  let firewallAt = 0
  let firewallCheck: Promise<void> | null = null
  const refreshFirewall = () =>
    (firewallCheck ??= (async () => {
      // A USB cable adds a second network, which can have its own firewall profile.
      const checks = await Promise.all(addresses.map((a) => checkFirewall(a.address)))
      firewall = checks.find((c) => c && !c.state.open) ?? checks.find((c) => c) ?? null
      firewallAt = Date.now()
      firewallCheck = null
      changed()
    })())

  const callForAttention = () => {
    if (options.openConsole && !consoles.size) openUrl(`http://localhost:${options.consolePort}/`)
  }

  async function diskSpace() {
    let path = resolve(settings.root)
    while (!existsSync(path) && resolve(path, '..') !== path) path = resolve(path, '..')
    try {
      const s = await statfs(path)
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
    } catch {
      return { free: 0, total: 0 }
    }
  }

  async function consoleState(): Promise<ConsoleState> {
    return {
      firewall: firewall?.state ?? null,
      pcName,
      platform: process.platform,
      addresses: addresses.map((a) => a.address),
      port: options.lanPort,
      caFingerprint: certificates.fingerprint,
      settings,
      disk: await diskSpace(),
      devices: store.devices().map((d) => ({ ...d, autoAccept: !!d.autoAccept, online: devices.isOnline(d.id) })),
      pairing: devices.pendingPairings(),
      syncs: syncs.views(),
      restores: restores.views(),
      sessions: store.sessions(100),
      library: store.library(),
    }
  }

  async function updateSettings(body: Partial<Settings>) {
    const next = { ...settings }
    if (body.root !== undefined) {
      if (typeof body.root !== 'string' || !isAbsolute(body.root)) throw new HttpError(400, 'bad_root', 'Enter a full folder path.')
      const root = resolve(body.root)
      try {
        await mkdir(root, { recursive: true })
        await access(root, constants.W_OK)
      } catch {
        throw new HttpError(400, 'bad_root', 'LocalSync cannot write to this folder. Choose another one.')
      }
      next.root = root
    }
    if (body.template !== undefined) {
      if (!(['flat', 'year-month', 'album'] as FolderTemplate[]).includes(body.template)) throw new HttpError(400, 'bad_template', 'Unknown folder layout.')
      next.template = body.template
    }
    if (body.limitMBps !== undefined) {
      if (!Number.isFinite(body.limitMBps) || body.limitMBps < 0 || body.limitMBps > 1000) {
        throw new HttpError(400, 'bad_limit', 'Enter a speed between 0 and 1000 MB/s.')
      }
      next.limitMBps = body.limitMBps
    }
    if (body.stripGps !== undefined) next.stripGps = body.stripGps === true
    store.saveSettings(next)
    settings = next
    changed()
  }

  function storedPath(id: string) {
    const row = store.file(Number(id))
    if (!row?.pc_relative_path) throw new HttpError(404, 'no_file', 'There is no copy of this file on the PC.')
    const path = join(row.root, row.pc_relative_path)
    if (!insideRoot(row.root, path)) throw new HttpError(400, 'bad_path', 'The stored path is not valid.')
    return { row, path }
  }

  function exportFiles(format: string, res: ServerResponse) {
    const { rows } = store.files('', '', '', 1_000_000, 0)
    const list = rows.map((r) => ({
      device: r.deviceName,
      category: r.category,
      original_path: r.originalPath,
      pc_path: r.relativePath ?? '',
      size_bytes: r.size,
      sha256: r.sha256,
      captured_at: r.capturedAt ? new Date(r.capturedAt).toISOString() : '',
      synced_at: new Date(r.syncedAt).toISOString(),
      status: r.status,
    }))
    const csv = format === 'csv'
    // A leading apostrophe stops spreadsheets from running file names as formulas.
    const cell = (v: unknown) => `"${String(v).replace(/^[=+\-@\t\r]/, "'$&").replaceAll('"', '""')}"`
    const heads = ['device', 'category', 'original_path', 'pc_path', 'size_bytes', 'sha256', 'captured_at', 'synced_at', 'status']
    const body = csv
      ? '\ufeff' + [heads.join(','), ...list.map((r) => Object.values(r).map(cell).join(','))].join('\r\n')
      : JSON.stringify(list, null, 2)
    res.writeHead(200, {
      ...SECURITY,
      'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/json',
      'Content-Disposition': `attachment; filename="localsync-receipts.${csv ? 'csv' : 'json'}"`,
    })
    res.end(body)
  }

  const phoneRoutes: Route[] = [
    ['GET', /^\/v1\/hello$/, () => ({ pcName, platform: process.platform })],
    ['POST', /^\/v1\/pair\/start$/, async ({ req }) => devices.startPairing(await readJson(req), req.socket.remoteAddress ?? '')],
    ['POST', /^\/v1\/pair\/reveal$/, async ({ req }) => {
      const result = devices.revealPairing(await readJson(req))
      callForAttention()
      return result
    }],
    ['GET', /^\/v1\/pair\/(\w+)$/, ({ params }) => devices.pairingStatus(params[0])],
    ['POST', /^\/v1\/auth\/challenge$/, async ({ req }) => devices.challenge(await readJson(req))],
    ['POST', /^\/v1\/auth\/verify$/, async ({ req }) => devices.signIn(await readJson(req))],
    ['GET', /^\/v1\/status$/, async ({ req }) => {
      devices.authorize(req.headers.authorization)
      return { pcName, platform: process.platform, freeBytes: (await diskSpace()).free }
    }],
    ['POST', /^\/v1\/ledger\/check$/, async ({ req }) => {
      const device = devices.authorize(req.headers.authorization)
      const { ids } = await readJson(req, 32 << 20)
      if (!Array.isArray(ids)) throw new HttpError(400, 'bad_request', 'Expected a list of files.')
      return { verified: ids.filter((id) => typeof id === 'string' && store.findVerified(device.id, id)) }
    }],
    ['POST', /^\/v1\/sync\/request$/, async ({ req }) => {
      const device = devices.authorize(req.headers.authorization)
      const result = await syncs.request(device, await readJson(req, 96 << 20))
      try {
        if (!device.auto_accept) throw new Error('Ask first')
        await syncs.accept(result.requestId)
      } catch {
        // Also when space is short: the console then explains what to do.
        callForAttention()
      }
      return result
    }],
    ['POST', /^\/v1\/contacts\/restore$/, async ({ req }) => {
      const result = await restores.request(devices.authorize(req.headers.authorization))
      callForAttention()
      return result
    }],
    ['GET', /^\/v1\/contacts\/restore\/(\w+)$/, ({ req, params }) => restores.poll(devices.authorize(req.headers.authorization).id, params[0])],
    ['GET', /^\/v1\/sync\/request\/(\w+)$/, ({ req, params }) => syncs.poll(devices.authorize(req.headers.authorization).id, params[0])],
    ['POST', /^\/v1\/sync\/cancel$/, async ({ req }) => {
      const device = devices.authorize(req.headers.authorization)
      syncs.cancel(String((await readJson(req)).sessionId), device.id)
    }],
    ['POST', /^\/v1\/sync\/manifest$/, async ({ req }) => syncs.begin(devices.authorize(req.headers.authorization), await readJson(req))],
    ['GET', /^\/v1\/sync\/blob\/(\w+)$/, ({ req, params }) =>
      syncs.blobState(devices.authorize(req.headers.authorization), String(req.headers['x-session']), params[0])],
    ['PUT', /^\/v1\/sync\/blob\/(\w+)$/, ({ req, params }) =>
      syncs.receive(devices.authorize(req.headers.authorization), String(req.headers['x-session']), params[0], req)],
    ['POST', /^\/v1\/sync\/complete$/, async ({ req }) => syncs.complete(devices.authorize(req.headers.authorization), await readJson(req))],
  ]

  const consoleRoutes: Route[] = [
    ['GET', /^\/admin\/events$/, async ({ req, res }) => {
      res.writeHead(200, { ...SECURITY, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      res.write(`data: ${JSON.stringify(await consoleState())}\n\n`)
      consoles.add(res)
      if (Date.now() - firewallAt > 10_000) void refreshFirewall()
      req.on('close', () => consoles.delete(res))
    }],
    ['POST', /^\/admin\/pairing\/(\w+)\/(approve|reject)$/, ({ params }) => devices.resolvePairing(params[0], params[1] === 'approve')],
    ['POST', /^\/admin\/syncs\/(\w+)\/accept$/, ({ params }) => syncs.accept(params[0])],
    ['POST', /^\/admin\/syncs\/(\w+)\/decline$/, ({ params }) => syncs.decline(params[0])],
    ['POST', /^\/admin\/syncs\/(\w+)\/cancel$/, ({ params }) => syncs.cancel(params[0])],
    ['GET', /^\/admin\/syncs\/(\w+)\/items$/, ({ params }) => syncs.items(params[0])],
    ['POST', /^\/admin\/restores\/(\w+)\/approve$/, async ({ req, params }) => restores.resolve(params[0], String((await readJson(req)).backup))],
    ['POST', /^\/admin\/restores\/(\w+)\/decline$/, ({ params }) => restores.resolve(params[0], null)],
    ['PUT', /^\/admin\/devices\/(\w+)$/, async ({ req, params }) => {
      store.setAutoAccept(params[0], (await readJson(req)).autoAccept === true)
      changed()
    }],
    ['DELETE', /^\/admin\/devices\/(\w+)$/, ({ params }) => {
      devices.revoke(params[0])
      syncs.dropDevice(params[0])
      restores.dropDevice(params[0])
    }],
    ['PUT', /^\/admin\/settings$/, async ({ req }) => updateSettings(await readJson(req))],
    ['GET', /^\/admin\/folders$/, async ({ query }) => {
      try {
        return await listFolders(query.get('path') ?? '')
      } catch {
        throw new HttpError(400, 'bad_folder', 'This folder cannot be opened.')
      }
    }],
    ['GET', /^\/admin\/files$/, ({ query }) =>
      store.files(query.get('q') ?? '', query.get('category') ?? '', query.get('status') ?? '', 50, Math.max(0, Number(query.get('offset')) || 0))],
    ['POST', /^\/admin\/files\/(\d+)\/verify$/, async ({ params }) => {
      const { row, path } = storedPath(params[0])
      const status = !existsSync(path) ? 'deleted_on_pc' : (await hashFile(path)) === row.stored_hash ? 'verified' : 'failed'
      store.setFileStatus(row.id, status)
      changed()
      return { status }
    }],
    ['POST', /^\/admin\/files\/(\d+)\/reveal$/, ({ params }) => {
      const { path } = storedPath(params[0])
      if (!existsSync(path)) throw new HttpError(404, 'no_file', 'This file is no longer in its folder.')
      revealFile(path)
    }],
    ['GET', /^\/admin\/export\.(csv|json)$/, ({ params, res }) => exportFiles(params[0], res)],
    // Waits a moment, so the answer still reaches the console.
    ['POST', /^\/admin\/quit$/, () => void setTimeout(() => options.onQuit?.(), 300)],
    ['POST', /^\/admin\/firewall$/, async () => {
      if (!firewall) throw new HttpError(409, 'no_firewall', 'LocalSync could not read the Windows Firewall settings.')
      try {
        await (options.openFirewall ?? openFirewall)(firewall.profile)
      } catch {
        throw new HttpError(409, 'not_allowed', 'The rule was not added, because Windows did not get your permission.')
      }
      await firewallCheck
      await refreshFirewall()
      if (!firewall?.state.open) throw new HttpError(409, 'still_blocked', 'Windows still blocks phones. A security policy or another rule may be in the way.')
    }],
  ]

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (pathname === '/ca.crt') {
      res.writeHead(200, {
        ...SECURITY,
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="localsync-ca.crt"',
      })
      return res.end(certificates.caPem)
    }
    if (pathname === '/localsync.apk') {
      if (!options.apkFile || !existsSync(options.apkFile)) return res.writeHead(204, SECURITY).end()
      res.writeHead(200, {
        ...SECURITY,
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': statSync(options.apkFile).size,
        'Content-Disposition': 'attachment; filename="localsync.apk"',
        'Cache-Control': 'no-store',
      })
      if (req.method === 'HEAD') return res.end()
      return createReadStream(options.apkFile).pipe(res)
    }
    let file = join(options.distDir, normalize(decodeURIComponent(pathname)))
    const found = insideRoot(options.distDir, file) && existsSync(file) && statSync(file).isFile()
    if (!found) {
      if (extname(pathname)) throw new HttpError(404, 'not_found', 'Not found.')
      file = join(options.distDir, 'index.html')
      if (!existsSync(file)) throw new HttpError(503, 'not_built', 'Run "npm run build" first.')
    }
    res.writeHead(200, {
      ...SECURITY,
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    if (req.method === 'HEAD') return res.end()
    createReadStream(file).pipe(res)
  }

  const handle = (routes: Route[], allowed: (req: IncomingMessage) => boolean) => async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!allowed(req)) throw new HttpError(403, 'forbidden', 'Not allowed.')
      const url = new URL(req.url ?? '/', 'http://localsync')
      for (const [method, path, handler] of routes) {
        const match = req.method === method && path.exec(url.pathname)
        if (!match) continue
        const result = await handler({ req, res, params: match.slice(1), query: url.searchParams })
        if (!res.headersSent) sendJson(res, 200, result)
        return
      }
      if ((req.method !== 'GET' && req.method !== 'HEAD') || /^\/(v1|admin)\//.test(url.pathname)) {
        throw new HttpError(404, 'not_found', 'Not found.')
      }
      serveStatic(req, res, url.pathname)
    } catch (error) {
      if (res.headersSent) return res.destroy()
      const known = error instanceof HttpError
      const aborted = (error as NodeJS.ErrnoException).code === 'ECONNRESET'
      if (!known && !aborted) console.error(error)
      if (!req.complete) res.setHeader('Connection', 'close')
      sendJson(res, known ? error.status : 500, {
        code: known ? error.code : 'internal',
        message: known ? error.message : 'Something went wrong on the PC.',
        ...(known ? error.extra : {}),
      })
    }
  }

  // The console controls approvals. Checking Host and Origin keeps other web pages on this PC away from it.
  const consoleHosts = [`localhost:${options.consolePort}`, `127.0.0.1:${options.consolePort}`]
  const consoleServer = createServer(
    handle(consoleRoutes, (req) => {
      const origin = req.headers.origin
      return consoleHosts.includes(req.headers.host ?? '') && (!origin || consoleHosts.includes(origin.replace('http://', ''))) &&
        (req.method === 'GET' || req.method === 'HEAD' || !!origin)
    }),
  )

  const phoneHandler = handle(phoneRoutes, () => true)
  const setupServer: HttpServer = createServer(handle([], () => true))
  const listeners = new Map<string, NetServer>()
  const sockets = new Set<Socket>()
  let tlsServer: ReturnType<typeof createTlsServer> | null = null

  /** One port speaks both protocols: HTTPS for the app, plain HTTP only for the first-time setup page. */
  const onSocket = (socket: Socket) => {
    if (!inSubnet(socket.remoteAddress)) return socket.destroy()
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(10_000, () => socket.destroy())
    socket.once('data', (first) => {
      socket.setTimeout(0)
      socket.removeAllListeners('timeout')
      socket.pause()
      socket.unshift(first)
      const target = first[0] === 0x16 ? tlsServer : setupServer
      target?.emit('connection', socket)
      process.nextTick(() => socket.resume())
    })
  }

  async function bindLan() {
    const next = options.addresses ?? lanAddresses()
    const key = (list: LanAddress[]) => list.map((a) => a.address).sort().join()
    if (key(next) === key(addresses) && tlsServer && next.every((a) => listeners.has(a.address))) return
    addresses = next
    inSubnet = subnetCheck(next)
    const credentials = await certificates.issue(next.map((a) => a.address), pcName.toLowerCase())
    if (tlsServer) tlsServer.setSecureContext(credentials)
    else {
      tlsServer = createTlsServer({ ...credentials, minVersion: 'TLSv1.2' }, phoneHandler)
      tlsServer.requestTimeout = 0
    }
    for (const [address, server] of listeners) {
      if (next.some((a) => a.address === address)) continue
      server.close()
      listeners.delete(address)
    }
    for (const { address } of next) {
      if (listeners.has(address)) continue
      const server = createNetServer(onSocket)
      await new Promise<void>((done, fail) => {
        server.once('error', fail)
        server.listen(options.lanPort, address, () => {
          server.removeListener('error', fail)
          done()
        })
      })
      server.on('error', (e) => console.error(e))
      listeners.set(address, server)
    }
    void refreshFirewall()
    changed()
  }

  await bindLan()
  await new Promise<void>((done, fail) => {
    consoleServer.once('error', fail)
    consoleServer.listen(options.consolePort, '127.0.0.1', done)
  })
  const networkTimer = setInterval(() => {
    bindLan().catch((e) => console.error('Could not follow the network change:', e.message))
    // Reading the firewall starts a helper process, so only do it while someone is waiting for a fix.
    if (consoles.size && firewall && !firewall.state.open && Date.now() - firewallAt > 25_000) void refreshFirewall()
    changed()
  }, 10_000)

  return {
    addresses: () => addresses.map((a) => a.address),
    async close() {
      clearInterval(networkTimer)
      syncs.stop()
      guard.set(false)
      if (pushTimer) clearTimeout(pushTimer)
      for (const c of consoles) c.end()
      for (const s of sockets) s.destroy()
      for (const s of listeners.values()) s.close()
      consoleServer.closeAllConnections()
      await new Promise((done) => consoleServer.close(done))
      if (pushTimer) clearTimeout(pushTimer)
      store.close()
    },
  }
}
