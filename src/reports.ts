import type { Post } from './telegram.js'

function total(posts: Post[], key: 'reactions' | 'forwards' | 'comments' | 'stars') {
  return posts.some(p => p[key] != null) ? posts.reduce((n, p) => n + (p[key] ?? 0), 0) : null
}

const tehran = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', hour: '2-digit', hourCycle: 'h23' })

// Telegram previews show the last album item's views and the first item's reactions.
export function groupPosts(posts: Post[]) {
  const grouped = new Map<string, Post[]>()
  for (const post of posts) {
    const key = (post.peerId ?? '') + (post.album == null ? ':id:' + post.id : ':album:' + post.album)
    const group = grouped.get(key)
    if (group) group.push(post)
    else grouped.set(key, [post])
  }
  return [...grouped.values()].map(group => {
    group.sort((a, b) => a.id - b.id)
    const first = group[0]!
    const reactions = group.find(p => p.reactions != null) ?? first
    return { ...first, views: group.findLast(p => p.views != null)?.views ?? null,
      reactions: reactions.reactions, byEmoji: reactions.byEmoji, stars: reactions.stars,
      text: group.find(p => p.text)?.text ?? '', messageIds: group.map(p => p.id) }
  })
}

function engagement(rows: Post[]) {
  const paired = rows.filter(p => p.views != null && p.reactions != null)
  const views = paired.reduce((sum, p) => sum + p.views!, 0)
  const reactions = paired.reduce((sum, p) => sum + p.reactions!, 0)
  return { posts: rows.length, paired: paired.length, pairedViews: views, pairedReactions: reactions,
    reactionsPer100Views: views ? 100 * reactions / views : null }
}

export function summarizePosts(unique: ReturnType<typeof groupPosts>) {
  const times = unique.flatMap(p => p.measuredAt ? [p.measuredAt] : []).sort()
  const hours = Array<number>(24).fill(0)
  const emojis = new Map<string, number>()
  for (const post of unique) {
    const hour = Number(tehran.format(new Date(post.date)))
    hours[hour] = hours[hour]! + 1
    for (const { emoji, count } of post.byEmoji ?? []) emojis.set(emoji, (emojis.get(emoji) ?? 0) + count)
  }
  const views = unique.flatMap(post => post.views === null ? [] : [post.views]).sort((a, b) => a - b)
  const mid = Math.floor(views.length / 2)
  return {
    ...engagement(unique), messages: unique.reduce((n, p) => n + p.messageIds.length, 0), postsByHourTehran: hours,
    oldestMeasurement: times[0] ?? null, newestMeasurement: times.at(-1) ?? null,
    views: views.length ? views.reduce((a,b) => a+b, 0) : null,
    stars: total(unique, 'stars'), byEmoji: Object.fromEntries(emojis),
    partial: unique.some(p => p.views == null || p.reactions == null),
    byMedia: Object.fromEntries([...new Set(unique.map(p => p.media ?? 'text'))].map(kind =>
      [kind, engagement(unique.filter(p => (p.media ?? 'text') === kind))])),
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
  const grouped = groupPosts(posts)
  const current = grouped.filter(p => Date.parse(p.date) <= end && Date.parse(p.date) > end - duration)
  const previous = grouped.filter(p => Date.parse(p.date) <= end - duration && Date.parse(p.date) > end - 2 * duration)
  return {
    asOf, days, sampledMessages: posts.length, oldestSample: posts.at(-1)?.date,
    current: summarizePosts(current), previous: summarizePosts(previous),
  }
}
