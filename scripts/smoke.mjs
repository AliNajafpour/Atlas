// Read-only on Telegram. Refreshes the profile's encrypted local archive.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const client = new Client({ name: 'atlas-check', version: '1' })
const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const profile = process.argv[2] ?? 'personal'
async function check(name, args = {}) {
  const start = Date.now()
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 })
  if (result.isError) throw new Error(name + ': ' + result.content[0].text)
  console.log(name, Date.now() - start, 'ms')
  return JSON.parse(result.content[0].text)
}
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'serve', profile],
  env: { ...process.env, NODE_NO_WARNINGS: '1' } }))
try {
  const tools = (await client.listTools()).tools.map(t => t.name)
  if (!tools.includes('get_channel_info')) {
    const login = await check('connect_telegram')
    assert.equal(login.status, 'configured')
    assert.equal(login.verified, true)
    console.log({ profile, access: login.access, rules: login.rules })
  } else await checkChannel(tools)
} finally { await client.close() }

async function checkChannel(tools) {
  const info = await check('get_channel_info')
  console.log({ mode: info.mode, tools: tools.length, profile: info.profile })
  const result = await check('sync_archive')
  const page = await check('search_archive', { count: 3 })
  assert.equal(page.stored, result.stored)
  console.log({ entries: page.stored, complete: page.complete })
  if (page.nextBefore) {
    const older = await check('get_posts', { before: page.nextBefore, count: 3 })
    assert.ok(older.length && older.every(p => p.id < page.nextBefore))
  }
  const brief = await check('get_channel_brief', { query: 'AI', refresh: true })
  assert.ok(Array.isArray(brief.matches))
  const writing = await check('get_writing_context', { count: 2 })
  console.log({ samples: writing.style.samples, guide: !!writing.guide })
  if (tools.includes('get_performance_report')) {
    const stats = await check('get_performance_report', { reactionIds: page.posts.slice(0, 1).map(p => p.id) })
    console.log({ sampledMessages: stats.sampledMessages, measuredReactions: stats.current.measuredReactions })
  }
  if (info.watch && info.watch !== 'off') {
    const end = await check('get_channel_info')
    assert.equal(end.watch, 'connected')
    console.log('Live watcher ready')
  }
}
