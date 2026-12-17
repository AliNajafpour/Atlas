import { randomBytes, createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { BackgroundChannel, postArgs, readMessages, verifyBackground } from '../src/background.js'
import { content, prepare } from '../src/content.js'
import { proxyUrl, workspace } from '../src/gotd.js'
import { permissions } from '../src/policy.js'
import { merge, archived } from '../src/archive.js'
import { createServer } from '../src/server.js'
import { Store } from '../src/store.js'

const dirs: string[] = []
function temp() {
  const path = mkdtempSync(join(tmpdir(), 'atlas-bg-'))
  dirs.push(path)
  return path
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const proxyLink = 'https://t.me/proxy?server=localhost&port=443&secret=' + 'dd' + 'ab'.repeat(16)
const peer = { id: 177, username: 'ExampleFeed', type: 'channel' }

it('uses direct mode only on explicit opt-in and validates proxy links', () => {
  expect(proxyUrl(null)).toBeUndefined()
  expect(() => proxyUrl('DIRECT')).toThrow()
  expect(proxyUrl(proxyLink + '&account=all')).toBe(proxyLink.replace('https://t.me/', 'tg://'))
  for (const link of ['', 'socks5://localhost:123', 'https://example.com']) expect(() => proxyUrl(link)).toThrow()
})

it('requires a pinned channel, unambiguous cache and current administrator', async () => {
  const dir = temp()
  const file = join(dir, 'gotd.peers.default.user.' + createHash('md5').update('default:0:user:').digest('hex') + '.json')
  const cache = (peers: object) => writeFileSync(file, JSON.stringify({ peers }))
  const run = vi.fn(async (args: string[]) => args[0] === 'chat' ? { peer } : { peers: [{ type: 'user', id: 7 }] })
  cache({ 'channel_:177': 42 })
  await expect(verifyBackground(run, dir, 7, 177, peer.username)).resolves.toMatchObject({ id: 177, administrator: true })
  expect(run.mock.calls).toEqual([[['chat', 'full', '@ExampleFeed']], [['admins', 'id:177']]])
  await expect(verifyBackground(run, dir, 7, 888, peer.username)).rejects.toThrow(/identity/)
  await expect(verifyBackground(run, dir, 8, 177, peer.username)).rejects.toThrow(/administrator/)
  cache({ 'channel_:177': 42, 'users_:177': 22 })
  await expect(verifyBackground(run, dir, 7, 177, peer.username)).rejects.toThrow(/unique/)
})

it('rejects unexpected history and strips all sender metadata', () => {
  const messages = [{ id: 5, text: 'سلام', date: 1766000000, from: { name: 'secret' } }]
  const rows = readMessages({ peer, messages }, 177, false)
  expect(rows[0]).toMatchObject({ id: 5, forwarded: null, views: null, text: 'سلام' })
  expect(rows[0]).not.toHaveProperty('from')
  expect(() => readMessages({ peer, messages }, 9, false)).toThrow()
  expect(readMessages({ peer: { id: 0, type: '' }, messages: null }, 177, true)).toEqual([])
})

it('prevents flag injection and never degrades an unsupported scheduled post to an immediate send', async () => {
  const dir = temp()
  const post = await prepare(content.parse({ text: '--peer @someone' }), dir)
  expect(postArgs('id:177', post, [])).toEqual(['send', '--peer', 'id:177', '--', '--peer @someone'])
  post.preview.scheduleAt = new Date(Date.now() + 600000).toISOString()
  expect(postArgs('id:177', post, []).slice(0, 3)).toEqual(['schedule', 'send', '--at'])
  const files = ['one.jpg', 'two.jpg']
  for (const file of files) writeFileSync(join(dir, file), Buffer.from('ffd8ff', 'hex'))
  for (const paths of [files, files.slice(0, 1)]) {
    const media = await prepare(content.parse({ files: paths, scheduleAt: post.preview.scheduleAt }), dir)
    if (paths.length > 1) expect(() => postArgs('id:177', media, paths)).toThrow(/plain/)
    else {
      expect(postArgs('id:177', media, paths)).toContain('--schedule')
      expect(media.preview.attachments[0]?.kind).toBe('document')
    }
  }
})

it.runIf(process.platform === 'win32' && existsSync('.tools/tg.exe'))('uses a fresh isolated CLI directory and removes it on success or error', async () => {
  vi.stubEnv('LOCALAPPDATA', temp())
  vi.stubEnv('TG_ACCOUNT', 'all')
  let path = ''
  const accounts = await workspace(proxyLink, 'ZHVtbXk=', async (run, dir) => {
    path = dir
    return run(['accounts'])
  })
  expect(accounts).toMatchObject({ accounts: [{ label: 'default', has_session: true }] })
  expect(existsSync(path)).toBe(false)
  await expect(workspace(proxyLink, undefined, async (_, dir) => {
    path = dir
    throw Error('aborted')
  })).rejects.toThrow('aborted')
  expect(existsSync(path)).toBe(false)
}, 15000)

it('exposes restricted MCP tools, blocks retargeting and keeps retries idempotent', async () => {
  const store = new Store(':memory:', randomBytes(32))
  const channel = new BackgroundChannel({ proxyLink, accountId: 7, channelId: 177, storageKey: '', session: '' }, peer.username)
  const publish = vi.spyOn(channel, 'publish').mockResolvedValue([{ id: 41, scheduled: false, url: 'https://t.me/ExampleFeed/41' }])
  const server = createServer('ExampleFeed', async () => ({ channel, store, mediaRoot: '' }), true, permissions)
  const client = new Client({ name: 'background-tests', version: '1' }, { capabilities: { elicitation: { form: {} } } })
  const confirm = vi.fn(async () => ({ action: 'decline' as const }))
  client.setRequestHandler(ElicitRequestSchema, confirm)
  const [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(left)
  await client.connect(right)
  try {
    const tools = (await client.listTools()).tools
    expect(tools.some(t => t.name === 'get_performance_report')).toBe(true)
    expect(tools.some(t => t.name === 'reply_comment')).toBe(false)
    const now = new Date().toISOString()
    const rows = Array.from({ length: 50 }, (_, i) => ({
      id: 50 - i, date: now, measuredAt: now, views: 100, reactions: 1, stars: 0, forwards: 0, scheduled: false,
      media: null, album: null, text: 'test', forwarded: false,
    }))
    const posts = vi.spyOn(channel, 'posts').mockResolvedValueOnce(rows).mockResolvedValueOnce([{ ...rows[0]!, reactions: 5 }])
    const stats = await client.callTool({ name: 'get_performance_report', arguments: { refresh: true, reactionIds: [50,49] } })
    expect(stats.isError).toBeFalsy()
    expect(posts).toHaveBeenCalledTimes(2)
    expect(posts).toHaveBeenLastCalledWith(undefined, undefined, 2, [50,49])
    expect(archived(store).posts).toHaveLength(49)
    expect(archived(store).posts[0]!.reactions).toBe(5)
    expect(archived(store).posts.some(p => p.id === 49)).toBe(false)
    const args = { text: 'سلام', requestId: 'message_1' }
    const call = (extra = {}) => client.callTool({ name: 'publish_post', arguments: { ...args, ...extra } })
    expect((await call({ peer: '@other' })).isError).toBe(true)
    expect(publish).not.toHaveBeenCalled()
    expect((await call()).isError).toBeFalsy()
    expect((await call()).isError).toBeFalsy()
    expect((await call({ requestId: 'message_2', text: ' سلام ' })).isError).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    expect(publish).toHaveBeenCalledTimes(1)
  } finally { await client.close(); store.close() }
})

it('defaults to read access, hides analytics and publishes only with permission on hosts without forms', async () => {
  for (const access of [['read'], ['read', 'publish']] as const) {
    const store = new Store(':memory:', randomBytes(32))
    const channel = new BackgroundChannel({ proxyLink, accountId: 7, channelId: 177, storageKey: '', session: '' }, peer.username)
    const send = vi.spyOn(channel, 'publish').mockResolvedValue([])
    const server = createServer(peer.username, async () => ({ channel, store, mediaRoot: temp() }), true, access)
    const client = new Client({ name: 'test', version: '1' })
    const [a,b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    await client.connect(b)
    try {
      const names = (await client.listTools()).tools.map(t => t.name)
      expect(names).not.toContain('download_media')
      expect(names).not.toContain('get_performance_report')
      expect(names).not.toContain('manage_schedule')
      const sample = readMessages({ peer, messages: [{ id: 57, date: 1766000000, text: 'test' }] }, 177, false)
      vi.spyOn(channel, 'posts').mockResolvedValue([{ ...sample[0]!, views: 55, reactions: 7, stars: 2, byEmoji: [{ emoji: '❤', count: 7 }] }])
      const page = await client.callTool({ name: 'get_posts', arguments: { count: 100 } })
      expect(page.isError).toBeFalsy()
      expect(JSON.parse((page.content as { text: string }[])[0]!.text)[0]).toMatchObject({ views: null, reactions: null, stars: null, byEmoji: null })
      expect((await client.callTool({ name: 'get_posts', arguments: { count: 101 } })).isError).toBe(true)
      const args = { text: 'test', requestId: 'publish-123' }
      const call = (extra = {}) => client.callTool({ name: 'publish_post', arguments: { ...args, ...extra } })
      if (access.length === 1) expect((await call()).isError).toBe(true)
      else {
        expect((await call()).isError).toBeFalsy()
        expect((await call({ text: 'changed' })).isError).toBe(true)
        expect((await call({ scheduleAt: new Date(Date.now() + 360000).toISOString() })).isError).toBe(true)
        expect((await call({ approve: true })).isError).toBe(true)
      }
      expect(send).toHaveBeenCalledTimes(access.length === 1 ? 0 : 1)
    } finally { await client.close(); store.close() }
  }
})

it('refreshes a complete short history and removes deleted messages without inventing views', () => {
  const store = new Store(':memory:', randomBytes(32))
  try {
    const rows = readMessages({ peer, messages: [{ id: 57, date: 1766000000, text: 'test' }] }, 177, false)
    merge(store, rows, 'first', true)
    expect(archived(store)).toMatchObject({ complete: true, posts: [{ id: 57, views: null, reactions: null }] })
    merge(store, [], 'next', true)
    expect(archived(store).posts).toEqual([])
  } finally { store.close() }
})
