import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64.')
const root = fileURLToPath(new URL('../.tools/', import.meta.url))
mkdirSync(root, { recursive: true })
const dir = mkdtempSync(join(root, 'install-'))
try {
  const url = 'https://github.com/gotd/cli/releases/download/v0.12.1/tg_0.12.1_windows_amd64.tar.gz'
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) })
  if (!response.ok) throw Error('Download failed (' + response.status + ')')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== 'f52125f5a1b6d7a7380b1a61346270589f3dd0fdef7436e569b6bca6fc9b66a2') {
    throw Error('gotd archive checksum mismatch.')
  }
  writeFileSync(join(dir, 'release.tar.gz'), bytes)
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xzf', 'release.tar.gz', 'tg.exe', 'LICENSE'], { cwd: dir, windowsHide: true })
  for (const file of ['LICENSE', 'tg.exe']) renameSync(join(dir, file), join(root, file))
  console.log('Installed gotd CLI v0.12.1 for Atlas.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
