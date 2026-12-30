import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const { version } = pkg
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Use a numeric version.')
const files = [
  'README.md', 'LICENSE', '.gitignore', '.npmrc', 'Connect Atlas.cmd', 'package.json', 'package-lock.json', 'tsconfig.json',
  'docs/images/01-proxy.png', 'docs/images/02-qr.png', 'docs/images/03-verification.png', 'docs/images/04-connected.png',
  'docs/images/durov-public.png', 'docs/examples/durov-public.csv', 'docs/examples/atlas-benchmark.csv',
  'docs/examples/atlas-delivery.csv',
  'scripts/install-tg.mjs', 'scripts/release.mjs', 'scripts/smoke.mjs',
  'test/atlas.test.ts', 'test/background.test.ts', 'test/chats.test.ts',
  'test/download-file.test.ts', 'test/download-queue.test.ts',
  ...['archive', 'background', 'chats', 'cli', 'content', 'gotd', 'live', 'login', 'policy', 'register', 'reports', 'delivery',
    'download-file', 'download-queue', 'downloads', 'media', 'server', 'setup', 'store', 'telegram', 'vault'].map(name => 'src/' + name + '.ts'),
]
const out = join(root, 'release')
mkdirSync(out, { recursive: true })
const stage = mkdtempSync(join(out, 'build-'))
const name = 'Atlas-' + version
for (const relative of files) {
  const source = resolve(root, relative)
  const file = join(stage, name, relative)
  if (!lstatSync(source).isFile()) throw Error('Expected regular file ' + relative)
  const bytes = readFileSync(source)
  if (relative.endsWith('.png') && bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw Error('Invalid screenshot ' + relative)
  const text = relative.endsWith('.png') ? '' : bytes.toString('utf8')
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[\w]{30,}|github_pat_[\w]{30,}|[a-z]:[\\/]Users[\\/]|(?:tg:\/\/|t\.me\/)proxy\?server=(?!localhost)|_authToken\s*=|[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i.test(text)) {
    throw Error('Review possible private material in ' + relative)
  }
  mkdirSync(dirname(file), { recursive: true })
  copyFileSync(source, file)
}
const archive = name + (process.platform === 'win32' ? '.zip' : '.tar.gz')
execFileSync('tar', [process.platform === 'win32' ? '-acf' : '-czf', archive, name], { cwd: stage, windowsHide: true })
const archives = [archive]
const digest = file => createHash('sha256').update(readFileSync(join(stage, file))).digest('hex')
if (process.argv.includes('--bundle')) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64.')
  // Build only from staged files. Never package the developer's profile or .tools folder.
  const cwd = join(stage, name)
  const run = (...args) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true })
  run(join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json')
  run(process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
  run('scripts/install-tg.mjs')
  const title = 'Atlas · Telegram MCP Server'
  const manifest = {
    manifest_version: '0.3', name: pkg.name, display_name: title, version,
    description: pkg.description, author: { name: 'AliNajafpour' }, license: pkg.license,
    homepage: pkg.homepage, repository: { type: 'git', url: pkg.repository },
    compatibility: { platforms: ['win32'], runtimes: pkg.engines },
    server: { type: 'node', entry_point: 'dist/cli.js',
      mcp_config: { command: 'node', args: ['${__dirname}/dist/cli.js', 'serve', 'personal'] } },
  }
  writeFileSync(join(cwd, 'manifest.json'), JSON.stringify(manifest, null, 2))
  const zip = 'Atlas-Windows-x64.zip'
  const bundle = pkg.name + '-win32-x64.mcpb'
  execFileSync('tar', ['-acf', join(stage, zip), 'manifest.json', 'package.json', 'LICENSE', 'Connect Atlas.cmd',
    'dist', 'node_modules', '.tools/tg.exe', '.tools/LICENSE'], { cwd, windowsHide: true })
  copyFileSync(join(stage, zip), join(stage, bundle))
  archives.push(zip, bundle)

  const check = mkdtempSync(join(stage, 'check-'))
  execFileSync('tar', ['-xf', join(stage, bundle)], { cwd: check, windowsHide: true })
  const { checkBinary } = await import(pathToFileURL(join(check, 'dist/gotd.js')))
  checkBinary()
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'bundle-check', version })
  const config = manifest.server.mcp_config
  await client.connect(new StdioClientTransport({ command: config.command, cwd: check,
    args: config.args.map(arg => arg.replace('${__dirname}', check)),
    env: { ...process.env, APPDATA: check, LOCALAPPDATA: check } }))
  try {
    assert.equal(client.getServerVersion().version, version)
    const tools = (await client.listTools()).tools.map(t => t.name)
    for (const name of ['connect_telegram', 'download_chat_media', 'download_chat_media_batch', 'download_status', 'cancel_download', 'resume_download']) {
      assert.ok(tools.includes(name), 'Missing tool ' + name)
    }
  } finally { await client.close() }
  const server = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.AliNajafpour/atlas-telegram-mcp', title, version,
    description: pkg.description, websiteUrl: pkg.homepage, repository: { url: pkg.repository, source: 'github' },
    packages: [{ registryType: 'mcpb', identifier: pkg.repository + '/releases/download/v' + version + '/' + bundle,
      fileSha256: digest(bundle), transport: { type: 'stdio' } }],
  }
  writeFileSync(join(stage, 'server.json'), JSON.stringify(server, null, 2) + '\n')
}
writeFileSync(join(stage, 'SHA256SUMS'), archives.map(file => digest(file) + '  ' + file + '\n').join(''))
console.log(JSON.stringify({ stage, files: files.length, archive, hash: digest(archive) }))
