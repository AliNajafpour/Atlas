import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Use a numeric version.')
const files = [
  'README.md', 'LICENSE', '.gitignore', '.npmrc', 'Connect Atlas.cmd', 'package.json', 'package-lock.json', 'tsconfig.json',
  'docs/images/01-proxy.png', 'docs/images/02-qr.png', 'docs/images/03-verification.png', 'docs/images/04-connected.png',
  'docs/images/durov-public.png', 'docs/examples/durov-public.csv', 'docs/examples/atlas-benchmark.csv',
  'docs/examples/atlas-delivery.csv',
  'scripts/install-tg.mjs', 'scripts/release.mjs', 'scripts/smoke.mjs',
  'test/atlas.test.ts', 'test/background.test.ts', 'test/chats.test.ts',
  ...['archive', 'background', 'chats', 'cli', 'content', 'gotd', 'live', 'login', 'policy', 'register', 'reports', 'delivery', 'server', 'setup', 'store', 'telegram', 'vault'].map(name => 'src/' + name + '.ts'),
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
const hash = createHash('sha256').update(readFileSync(join(stage, archive))).digest('hex')
writeFileSync(join(stage, 'SHA256SUMS'), hash + '  ' + archive + '\n')
console.log(JSON.stringify({ stage, files: files.length, archive, hash }))
