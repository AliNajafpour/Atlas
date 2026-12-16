import type { Post } from './telegram.js'

function total(posts: Post[], key: 'reactions' | 'forwards' | 'comments') {
  return posts.some(p => p[key] != null) ? posts.reduce((n, p) => n + (p[key] ?? 0), 0) : null
}

export function summarizePosts(posts: Post[]) {
  const seen = new Set<string>()
  const unique = posts.filter(post => {
    if (post.album == null) return true
    if (seen.has(post.album)) return false
    seen.add(post.album)
    return true
  })
  const views = unique.flatMap(post => post.views === null ? [] : [post.views]).sort((a, b) => a - b)
  const mid = Math.floor(views.length / 2)
  return {
    posts: unique.length,
    originals: unique.filter(post => post.forwarded === false).length,
    unknownOrigin: unique.filter(post => post.forwarded == null).length,
    measuredViews: views.length,
    medianViews: views.length ? (views[mid]! + views[Math.floor((views.length - 1) / 2)]!) / 2 : null,
    measuredReactions: unique.filter(p => p.reactions != null).length,
    reactions: total(unique, 'reactions'),
    forwards: total(unique, 'forwards'),
    comments: total(unique, 'comments'),
    topByReactions: unique.filter(p => p.reactions != null).sort((a,b) => b.reactions! - a.reactions!).slice(0, 3)
      .map(({ id, text, reactions }) => ({ id, excerpt: text.slice(0, 120), reactions })),
    topByViews: unique.filter(post => post.views !== null).sort((a, b) => b.views! - a.views!).slice(0, 3)
      .map(({ id, text, views }) => ({ id, excerpt: text.slice(0, 120), views })),
  }
}

export function report(posts: Post[], days: number, asOf: string) {
  const end = Date.parse(asOf)
  const duration = days * 86_400_000
  const current = posts.filter(p => Date.parse(p.date) <= end && Date.parse(p.date) > end - duration)
  const previous = posts.filter(p => Date.parse(p.date) <= end - duration && Date.parse(p.date) > end - 2 * duration)
  return {
    asOf, days, sampledMessages: posts.length, oldestSample: posts.at(-1)?.date,
    current: summarizePosts(current), previous: summarizePosts(previous),
  }
}
