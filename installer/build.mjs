// Builds the Windows installer and the Linux packages into release/. Run with "npm run package".
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const root = join(import.meta.dirname, '..')
const cache = join(root, '.tools', 'cache')
const out = join(root, 'release')
const stage = join(out, 'stage')
const APK = 'android/app/build/outputs/apk/release/app-release.apk'
const INNO = {
  url: 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe',
  sha256: '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0',
}
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const nodeUrl = `https://nodejs.org/dist/${process.version}`

async function download(url, sha256, name) {
  const file = join(cache, name)
  const matches = () => createHash('sha256').update(readFileSync(file)).digest('hex') === sha256
  if (existsSync(file) && matches()) return file
  console.log('Downloading', url)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  mkdirSync(cache, { recursive: true })
  writeFileSync(file, Buffer.from(await response.arrayBuffer()))
  if (!matches()) {
    rmSync(file)
    throw new Error(`${url} does not match its checksum`)
  }
  return file
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`${command} failed (${result.error?.message ?? result.status})`)
}

/** Packages the receiver needs at run time. The web app is already bundled in dist. */
function serverModules() {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
  const found = new Set()
  const visit = (name, from) => {
    for (let at = from; ; at = at.slice(0, Math.max(0, at.lastIndexOf('/node_modules/')))) {
      const path = `${at ? `${at}/` : ''}node_modules/${name}`
      if (lock[path]) {
        if (found.has(path)) return
        found.add(path)
        const { dependencies, peerDependencies = {}, peerDependenciesMeta = {} } = lock[path]
        const peers = Object.keys(peerDependencies).filter((peer) => !peerDependenciesMeta[peer]?.optional)
        for (const next of [...Object.keys(dependencies ?? {}), ...peers]) visit(next, path)
        return
      }
      if (!at) throw new Error(`${name} is not in package-lock.json`)
    }
  }
  for (const file of readdirSync(join(root, 'server'))) {
    for (const [, name] of readFileSync(join(root, 'server', file), 'utf8').matchAll(/(?:^import |from )'((?:@[^/'\n]+\/)?[^./'\n][^/'\n]*)/gm)) {
      if (!name.startsWith('node:')) visit(name, '')
    }
  }
  return [...found]
}

function copyApp(target) {
  for (const path of ['package.json', 'server', 'shared', 'dist', APK, ...serverModules()]) {
    // Nested packages are listed on their own.
    cpSync(join(root, path), join(target, path), { recursive: true, filter: (f) => !relative(join(root, path), f).includes('node_modules') })
  }
}

/** Loads the packaged receiver outside the project, where it cannot borrow the project's own node_modules. */
function checkApp() {
  const copy = mkdtempSync(join(tmpdir(), 'localsync-check-'))
  try {
    copyApp(copy)
    run(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(copy, 'server', 'app.ts')).href)})`])
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

/** Marks the runtime as a window program, so Windows does not open a console for it. */
function withoutConsole(exe) {
  const pe = exe.readUInt32LE(0x3c)
  if (exe.toString('latin1', pe, pe + 4) !== 'PE\0\0' || exe.readUInt16LE(pe + 0x5c) !== 3) throw new Error('Unexpected node.exe layout')
  exe.writeUInt16LE(2, pe + 0x5c)
  return exe
}

const executable = (path) => /(^|\/)(node|localsync|install\.sh|postinst|prerm)$/.test(path)

/** Written by hand, because Windows has no file modes to copy. */
function tar(files) {
  const blocks = []
  const seen = new Set()
  const add = (path, data) => {
    let name = path
    let prefix = ''
    if (Buffer.byteLength(name) > 100) {
      const cut = path.indexOf('/', path.length - 101)
      prefix = path.slice(0, cut)
      name = path.slice(cut + 1)
      if (cut < 0 || prefix.length > 155) throw new Error(`Path too long: ${path}`)
    }
    const head = Buffer.alloc(512)
    const octal = (value, at, size) => head.write(value.toString(8).padStart(size - 1, '0'), at)
    head.write(name, 0)
    octal(!data || executable(path) ? 0o755 : 0o644, 100, 8)
    octal(0, 108, 8)
    octal(0, 116, 8)
    octal(data?.length ?? 0, 124, 12)
    octal(Math.floor(Date.now() / 1000), 136, 12)
    head.fill(' ', 148, 156)
    head.write(data ? '0' : '5', 156)
    head.write('ustar\x0000', 257, 'latin1')
    head.write('root', 265)
    head.write('root', 297)
    head.write(prefix, 345)
    head.write(`${head.reduce((n, b) => n + b, 0).toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(head)
    if (data) blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  const addFolder = (path) => {
    if (path === '.' || seen.has(path)) return
    addFolder(dirname(path))
    seen.add(path)
    add(`${path}/`)
  }
  for (const [path, data] of files) {
    addFolder(dirname(path))
    add(path, Buffer.from(data))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), { level: 9 })
}

const walk = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
const tree = (dir, at) => walk(dir).map((f) => [`${at}/${relative(dir, f).replaceAll('\\', '/')}`, readFileSync(f)])
const text = (name) => readFileSync(join(import.meta.dirname, name), 'utf8').replaceAll('\r\n', '\n')

function ar(files) {
  const parts = [Buffer.from('!<arch>\n')]
  for (const [name, data] of files) {
    const time = Math.floor(Date.now() / 1000)
    parts.push(Buffer.from(`${name.padEnd(16)}${String(time).padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(data.length).padEnd(10)}\`\n`), data)
    if (data.length % 2) parts.push(Buffer.from('\n'))
  }
  return Buffer.concat(parts)
}

async function windows(sums) {
  if (process.platform !== 'win32') return console.log('Skipping the Windows installer, which can only be built on Windows.')
  const app = join(stage, 'windows')
  copyApp(app)
  const node = await download(`${nodeUrl}/win-x64/node.exe`, sums['win-x64/node.exe'], `node-${process.version}.exe`)
  writeFileSync(join(app, 'LocalSync.exe'), withoutConsole(readFileSync(node)))
  cpSync(join(import.meta.dirname, 'localsync.ico'), join(app, 'localsync.ico'))
  const inno = join(root, '.tools', 'inno')
  if (!existsSync(join(inno, 'ISCC.exe'))) {
    const setup = await download(INNO.url, INNO.sha256, 'innosetup.exe')
    run(setup, ['/PORTABLE=1', '/VERYSILENT', '/CURRENTUSER', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${inno}`])
  }
  run(join(inno, 'ISCC.exe'), ['/Q', `/DVersion=${version}`, `/DSource=${app}`, `/DOut=${out}`, join(import.meta.dirname, 'windows.iss')])
}

async function linux(sums) {
  const app = join(stage, 'linux')
  copyApp(app)
  const name = `node-${process.version}-linux-x64`
  const archive = await download(`${nodeUrl}/${name}.tar.gz`, sums[`${name}.tar.gz`], `${name}.tar.gz`)
  const tarCommand = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
  run(tarCommand, ['-xzf', archive, '-C', app, '--strip-components=2', `${name}/bin/node`])
  const files = [...tree(app, 'app'), ['app/localsync', text('localsync.sh')], ['app/localsync.svg', readFileSync(join(root, 'public', 'icon.svg'))]]

  const folder = `localsync-${version}-linux-x64`
  writeFileSync(join(out, `${folder}.tar.gz`), tar([...files.map(([p, d]) => [`${folder}/${p}`, d]), [`${folder}/install.sh`, text('install.sh')]]))

  const desktop = text('localsync.desktop')
  const data = [
    ...files.map(([p, d]) => [`./opt/localsync/${p.slice(4)}`, d]),
    ['./usr/bin/localsync', '#!/bin/sh\nexec /opt/localsync/localsync "$@"\n'],
    ['./usr/share/applications/localsync.desktop', desktop.replaceAll('@APP@', '/opt/localsync')],
  ]
  const control = `Package: localsync
Version: ${version}
Architecture: amd64
Maintainer: Semiki93 <Semiki93@users.noreply.github.com>
Installed-Size: ${Math.ceil(data.reduce((n, [, d]) => n + d.length, 0) / 1024)}
Depends: libc6, libstdc++6, libatomic1
Recommends: xdg-utils
Section: utils
Priority: optional
Description: Private phone-to-PC backup over your own network
 Receives photos, videos and contacts from an Android phone. No cloud, no account.
`
  const prerm = "#!/bin/sh\npkill -f '^/opt/localsync/node ' || true\n"
  writeFileSync(
    join(out, `localsync_${version}_amd64.deb`),
    ar([
      ['debian-binary', Buffer.from('2.0\n')],
      ['control.tar.gz', tar([['./control', control], ['./prerm', prerm]])],
      ['data.tar.gz', tar(data)],
    ]),
  )
}

for (const [path, hint] of [['dist/index.html', 'npm run build'], [APK, './gradlew assembleRelease in the android folder']]) {
  if (!existsSync(join(root, path))) throw new Error(`${path} is missing. Run ${hint} first.`)
}
checkApp()
rmSync(out, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })
const list = await (await fetch(`${nodeUrl}/SHASUMS256.txt`)).text()
const sums = Object.fromEntries(list.trim().split('\n').map((l) => l.split(/\s+/).reverse()))
await linux(sums)
await windows(sums)
rmSync(stage, { recursive: true, force: true })
for (const file of readdirSync(out)) console.log(`release/${file}  ${(statSync(join(out, file)).size / 1e6).toFixed(1)} MB`)
