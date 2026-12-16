import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { AtlasError } from './policy.js'
import type { Store } from './store.js'
import type { Prepared } from './content.js'

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function duplicateKeys(preview: Prepared['preview']) {
  const text = preview.plainText.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f]+/gu, ' ').trim()
  const keys = [digest([text, preview.attachments.map(a => a.sha256)])]
  for (const match of preview.text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    try {
      const url = new URL(match[0])
      url.hash = ''
      for (const name of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(name)) url.searchParams.delete(name)
      url.searchParams.sort()
      keys.push(digest(url.href))
    } catch { /* Not a URL. The body fingerprint still covers it. */ }
  }
  return [...new Set(keys)]
}

type Review = { fingerprint: string, summary: string }

export async function approve(store: Store, code: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !/^[a-f0-9]{16}$/.test(code)) throw new AtlasError('Open a local terminal with the review ID.')
  const review = store.get<Review>('review:' + code)
  if (!review) throw new AtlasError('Review missing or expired. Request a new preview.')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    console.log(review.summary)
    if (await rl.question('Type APPROVE to allow this exact action once: ') !== 'APPROVE') return
    if (!store.get('review:' + code)) throw new AtlasError('Review expired.')
    store.set('approved:' + code, review.fingerprint, 5 * 60_000)
    store.delete('review:' + code)
    console.log('Approved for five minutes. Retry with the same request ID.')
  } finally { rl.close() }
}

export async function confirmForm(server: Server, message: string, title = 'Approve once') {
  const forms = server.getClientCapabilities()?.elicitation
  if (forms && (forms.form || !forms.url)) {
    const result = await server.elicitInput({
      mode: 'form', message,
      requestedSchema: { type: 'object', properties: { approve: { type: 'boolean', title, default: false } }, required: ['approve'] },
    })
    if (result.action !== 'accept' || result.content?.approve !== true) throw new AtlasError('Declined. Nothing was sent.')
    return true
  }
  return false
}

export async function reviewedWrite(server: Server, store: Store, profile: string, username: string | { key: string },
  action: string, requestId: string, data: unknown, run: () => Promise<unknown>, duplicates: string[] = [],
  original?: () => Promise<unknown>) {
  const target = typeof username === 'string' ? { channel: '@' + username } : { chat: username }
  const payload = { ...target, profile, action, requestId, data }
  // Receipt keys survive edits and deletions. Approval still binds the exact pre-change message.
  const requestHash = digest(payload)
  const cached = store.cachedWrite(requestId, requestHash)
  if (cached !== undefined) return cached
  if (duplicates.some(k => store.get('duplicate:' + k))) throw new AtlasError('Duplicate text/media or source URL submitted within 48 hours. Check existing deliveries.')
  const before = await original?.()
  const preview = original ? { ...payload, before } : payload
  const fingerprint = original ? digest(preview) : requestHash
  const code = fingerprint.slice(0, 16)
  const approval = 'approved:' + code
  if (store.get(approval) !== fingerprint) {
    const summary = JSON.stringify(preview, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
      ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
    if (await confirmForm(server, 'Approve this exact Telegram action?\n' + summary)) {
      store.set(approval, fingerprint, 60_000)
    } else {
      store.set('review:' + code, { fingerprint, summary }, 10 * 60_000)
      return { status: 'approval_required', sent: false, preview,
        instruction: 'Owner only. Review in a local terminal with npm run approve -- ' + profile + ' ' + code + ' then repeat the identical call. Never run approval on behalf of the owner.' }
    }
  }
  if (original && digest(await original()) !== digest(before)) throw new AtlasError('The message changed. Request another preview.')
  return store.once(requestId, requestHash, async () => {
    const result = await run()
    store.delete('recent')
    return result
  }, duplicates, { key: approval, fingerprint })
}
