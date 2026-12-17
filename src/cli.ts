import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { safeError, AtlasError, settings, permissions, type Settings } from './policy.js'
import { createServer, type Context } from './server.js'
import { setup, secret } from './setup.js'
import { Store } from './store.js'
import { Channel } from './telegram.js'
import { dataDir, loadEncrypted, loadProfile, profileName, saveEncrypted } from './vault.js'
import { BackgroundChannel, checkAccount, hasBackground, loadBackground, setupBackground } from './background.js'
import { approve } from './review.js'
import { search, sync } from './archive.js'
import { requestAccess, readChat, findChats, describeAccess, grantMinutes } from './chats.js'
import { agentLogin, chooseConnection, localPrompt } from './login.js'
import { register } from './register.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const filename = 'settings.dpapi'
const [, , action, name, option, ...args] = process.argv
if (name) process.env.ATLAS_PROFILE = name

function openStore(background: boolean, storageKey: string) {
  return new Store(join(dataDir(), background ? 'background.sqlite' : 'atlas.sqlite'), Buffer.from(storageKey, 'hex'))
}

async function connect(config: Settings): Promise<Context> {
  const mediaRoot = config.media ? join(root, config.media) : join(root, 'media', profileName())
  mkdirSync(mediaRoot, { recursive: true, mode: 0o700 })
  const guide = join(config.media ? root : mediaRoot, 'writing-style.md')
  if (config.mode === 'background') {
    const bg = loadBackground()
    return { channel: new BackgroundChannel(bg, config.username), store: openStore(true, bg.storageKey), mediaRoot, guide }
  }
  const profile = loadProfile()
  if (!profile) throw new AtlasError('Run npm run setup for this profile.')
  const channel = await Channel.connect(profile, config.username)
  try {
    return { channel, store: openStore(false, profile.storageKey), mediaRoot, guide }
  } catch (error) {
    await channel.close()
    throw error
  }
}

async function main() {
  const alias = profileName()
  const saved = loadEncrypted(filename)
  const prior = saved === undefined ? undefined : settings.parse(saved)
  if (action === 'install') {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const target = (await rl.question('Choose codex, cursor, claude or claude-code. Press Enter if already registered. ')).trim()
      if (target) console.log(register(target, alias, fileURLToPath(import.meta.url)))
      console.log('Restart your MCP client and ask it to connect Telegram with Atlas.')
    } finally { rl.close() }
    return
  }
  if (action === 'configure' || action === 'background' || action === 'setup') {
    const username = (option ?? prior?.username ?? await secret('Channel username without @')).trim().replace(/^@/, '')
    if (!username && action !== 'background') throw new AtlasError('A channel username is required for channel setup.')
    if (prior && username !== prior.username) throw new AtlasError('Use a new profile for another channel.')
    const mode = action === 'setup' ? 'native' : action === 'background' ? 'background' : prior?.mode ?? (hasBackground() ? 'background' : 'native')
    const parsed = settings.safeParse({ username, mode, permissions: action === 'configure' ? (args[0] ?? 'read').split(',') : prior?.permissions ?? ['read'],
      media: prior?.media ?? (action === 'configure' && !prior ? args[2] : undefined), watch: action === 'configure' ? args[1] === 'watch' : prior?.watch })
    if (!parsed.success) throw new AtlasError('Check the channel username and permissions. Include read. Use comma-separated names from ' + permissions.join(', ') + '.')
    const config = parsed.data
    if (action === 'configure') {
      const ctx = await connect(config)
      try { await ctx.channel.info() } finally { await ctx.channel.close(); ctx.store.close() }
    } else if (mode === 'background') await setupBackground(username)
    else await setup(username, false)
    saveEncrypted(filename, config)
    console.log('Configured ' + (username ? '@' + username : 'Telegram') + ' for ' + alias + ' (' + config.permissions.join(', ') + '). Restart the MCP server.')
    return
  }
  if (action === 'register') {
    console.log(register(option ?? 'codex', alias, fileURLToPath(import.meta.url), args[0]))
    return
  }
  if (!prior && action !== 'serve') throw new AtlasError('Connect Telegram first.')
  const config = prior ?? settings.parse({ username: '', mode: 'background', permissions: ['read'] })
  const background = config.mode === 'background'
  if (background && ['access', 'activity', 'find', 'mine'].includes(action ?? '')) {
    const bg = loadBackground()
    const store = openStore(true, bg.storageKey)
    try {
      if (action === 'activity') {
        console.log(JSON.stringify(store.activity(), null, 2))
      } else if (action === 'access') {
        if (!option) return console.log(JSON.stringify(describeAccess(bg.accountId), null, 2))
        if (option !== 'selected' && option !== 'on-demand') throw new AtlasError('Choose selected or on-demand.')
        const minutes = args[0] === undefined ? undefined : Number(args[0])
        if (minutes !== undefined && !grantMinutes.safeParse(minutes).success) throw new AtlasError('Use 1–10080 whole minutes.')
        const result = await store.track('request_chat_access.' + option, () =>
          requestAccess({ mode: option, minutes }, async label => {
            if (await localPrompt(label, 'confirm') !== 'yes') throw new AtlasError('Access change declined.')
          }))
        store.delete('chat-index')
        console.log(JSON.stringify(result))
      } else {
        if (!option) throw new AtlasError('Name the chat.')
        const data = action === 'mine' ? await store.track('read_chat', () => readChat(option, true, 5, '', undefined, { store })) :
          await store.track('find_chats', () => findChats(option, { store }))
        console.log(JSON.stringify(data))
      }
    } finally { store.close() }
    return
  }
  if (action === 'proxy') {
    if (background) await setupBackground(config.username, () => chooseConnection(config.username))
    else await setup(config.username, true)
    console.log('Connection verified and saved. Restart the MCP to use it everywhere.')
    return
  }
  if (action === 'approve' || action === 'archive') {
    const profile = background ? loadBackground() : loadProfile()
    if (!profile) throw new AtlasError('No connection.')
    const store = openStore(background, profile.storageKey)
    try {
      if (action === 'approve') await approve(store, option ?? '')
      else console.log(JSON.stringify(search(store, option ?? '', 100, args[0] ? Number(args[0]) : undefined)))
    } finally { store.close() }
    return
  }
  if (action === 'doctor') {
    if (!config.username) {
      const via = await checkAccount()
      console.log(JSON.stringify({ verified: true, via }))
      return
    }
    const { channel, store } = await connect(config)
    try {
      const info = await channel.info()
      const posts = await channel.posts(undefined, undefined, 3)
      console.log(JSON.stringify({ ...info, verifiedRecentPosts: posts.length }, null, 2))
    } finally { store.close(); await channel.close() }
    return
  }
  if (action !== 'serve') throw new AtlasError('Choose setup, background, configure, register, proxy, doctor, archive, approve, access, activity, find, mine or serve.')
  let active: Promise<Context> | undefined
  let timer: NodeJS.Timeout | undefined
  let syncing: Promise<unknown> | undefined
  let closing = false
  async function context(watch = true) {
    if (closing) throw new AtlasError('MCP is shutting down.')
    active ??= connect(config).catch(error => { active = undefined; throw error })
    const ctx = await active
    if (watch && !closing && config.watch && ctx.channel instanceof BackgroundChannel) {
      ctx.channel.watch(() => {
        if (closing) return
        clearTimeout(timer)
        ctx.store.delete('recent')
        timer = setTimeout(() => {
          syncing ??= sync(ctx.store, ctx.channel, false).catch(() => console.error('Archive refresh deferred.')).finally(() => { syncing = undefined })
        }, 2000)
      })
    }
    return ctx
  }
  const login = background ? agentLogin(prior, async () => {
    const ctx = await active
    if (!ctx) return
    await ctx.channel.close()
    clearTimeout(timer)
    await syncing
    ctx.store.delete('chat-index')
    ctx.channel = new BackgroundChannel(loadBackground(), config.username)
  }) : undefined
  const server = createServer(config.username, context, background, config.permissions, alias, login)
  async function shutdown() {
    if (closing) return
    closing = true
    clearTimeout(timer)
    await login?.cancel()
    const ctx = await active?.catch(() => undefined)
    await ctx?.channel.close()
    await syncing
    ctx?.store.close()
  }
  server.onclose = shutdown
  process.stdin.once('end', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  await server.connect(new StdioServerTransport())
}

main().catch(error => {
  console.error(safeError(error))
  process.exitCode = 1
})
