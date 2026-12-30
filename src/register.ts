import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, constants, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { AtlasError } from './policy.js'

export function register(target: string, profile: string, entry: string, project = process.cwd()) {
  project = project.replace(/^"(.*)"$/, '$1')
  if (target !== 'claude' && (!isAbsolute(project) || !statSync(project, { throwIfNoEntry: false })?.isDirectory())) {
    throw new AtlasError('Choose an existing project folder using its full path.')
  }
  const name = 'atlas_' + profile
  const config = { command: process.execPath, args: [entry, 'serve', profile] }
  const locations = new Map([
    ['codex', join(project, '.codex', 'config.toml')],
    ['cursor', join(project, '.cursor', 'mcp.json')],
    ['claude-code', join(project, '.mcp.json')],
    ['claude', join(process.env.APPDATA ?? (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config')), 'Claude', 'claude_desktop_config.json')],
  ])
  const file = locations.get(target)
  if (!file) throw new AtlasError('Choose codex, cursor, claude or claude-code.')
  const exists = existsSync(file)
  const old = exists ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : ''
  let updated: string
  if (target === 'codex') {
    if (old.includes('mcp_servers.' + name) || old.includes('mcp_servers."' + name + '"')) throw new AtlasError('MCP name already configured.')
    updated = old + '\n[mcp_servers.' + name + ']\ncommand = ' + JSON.stringify(config.command) +
      '\nargs = ' + JSON.stringify(config.args) + '\ntool_timeout_sec = 180\n'
  } else {
    const doc = JSON.parse(old || '{}')
    doc.mcpServers ??= {}
    if (Array.isArray(doc) || Array.isArray(doc.mcpServers) || name in doc.mcpServers) throw new AtlasError('Invalid config or MCP name already configured.')
    doc.mcpServers[name] = config
    updated = JSON.stringify(doc, null, 2) + '\n'
  }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.atlas-' + Date.now()
  if (exists) copyFileSync(file, tmp + '.bak', constants.COPYFILE_EXCL)
  writeFileSync(tmp, updated, { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
  return file
}
