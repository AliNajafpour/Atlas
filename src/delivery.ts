import { createHash } from 'node:crypto'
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

export async function deliver(store: Store, profile: string, username: string | { key: string },
  action: string, requestId: string, data: unknown, run: () => Promise<unknown>, duplicates: string[] = [],
  original?: () => Promise<unknown>) {
  const target = typeof username === 'string' ? { channel: '@' + username } : { chat: username }
  const payload = { ...target, profile, action, requestId, data }
  // Resolve retries before checking the original, which may already have been deleted.
  const requestHash = digest(payload)
  const cached = store.cachedWrite(requestId, requestHash)
  if (cached !== undefined) return cached
  await original?.()
  return store.once(requestId, requestHash, async () => {
    const result = await run()
    store.delete('recent')
    return result
  }, duplicates)
}
