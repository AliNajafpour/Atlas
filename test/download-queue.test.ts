import { tl } from '@mtcute/node'
import { afterEach, expect, it, vi } from 'vitest'
import { DownloadQueue } from '../src/download-queue.js'
import { AtlasError } from '../src/policy.js'

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

it('shares the global limit and skips saturated media types without blocking smaller files', async () => {
  vi.stubEnv('ATLAS_DOWNLOAD_CONCURRENCY', '5')
  const queue = new DownloadQueue()
  const signal = new AbortController().signal
  const started: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const jobs = ['video', 'video', 'video', 'audio', 'voice', 'photo', 'photo'].map((type, i) =>
    queue.run(type, i < 4 ? 50 * 1024 * 1024 : 1, signal, async () => { started.push(type); await gate }))
  await Promise.resolve()
  expect(started).toEqual(['video', 'video', 'voice', 'photo', 'photo'])
  release()
  await Promise.all(jobs)
  expect(started).toHaveLength(7)
})

it('backs off across calls on mtcute FLOOD_WAIT, halves concurrency and allows queued cancellation', async () => {
  vi.useFakeTimers()
  vi.stubEnv('ATLAS_DOWNLOAD_CONCURRENCY', '4')
  const queue = new DownloadQueue()
  const signal = new AbortController().signal
  const attempts: number[] = []
  const jobs = [queue.run('photo', 1, signal, async attempt => {
    attempts.push(attempt)
    if (!attempt) throw tl.RpcError.fromTl({ errorCode: 420, errorMessage: 'FLOOD_WAIT_2' })
  })]
  await vi.advanceTimersByTimeAsync(1)
  const cancel = new AbortController()
  const cancelled = queue.run('photo', 1, cancel.signal, async () => { throw Error('should not run') })
  cancel.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  for (let i = 0; i < 3; i++) jobs.push(queue.run('photo', 1, signal, async () => {
    attempts.push(0)
    await new Promise(resolve => setTimeout(resolve, 100))
  }))
  await vi.advanceTimersByTimeAsync(1998)
  expect(attempts).toEqual([0])
  await vi.advanceTimersByTimeAsync(1)
  expect(attempts).toEqual([0, 1, 0, 0])
  await vi.runAllTimersAsync()
  await Promise.all(jobs)
})

it('retries broken streams but fails fast on disk errors, permission loss and long waits', async () => {
  const queue = new DownloadQueue()
  const signal = new AbortController().signal
  const run = (error: unknown) => queue.run('audio', 1, signal, async attempt => {
    if (!attempt) throw error
    return attempt
  })
  await expect(run(Object.assign(new AtlasError('Short read'), { code: 'ECONNRESET' }))).resolves.toBe(1)
  await expect(run(tl.RpcError.fromTl({ errorCode: 400, errorMessage: 'TIMEOUT' }))).resolves.toBe(1)
  await expect(run(Object.assign(new Error('No space'), { code: 'ENOSPC' }))).rejects.toThrow('No space')
  await expect(run(new AtlasError('Permission denied'))).rejects.toThrow('Permission denied')
  await expect(run({ text: 'FLOOD_PREMIUM_WAIT_65' })).rejects.toThrow('Retry after 65 seconds')
})
