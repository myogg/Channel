import type { ChannelArchivePage, ChannelArchivePost } from './index'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getCachedArchivePosts, syncArchiveCache } from './archive-cache'

const { getChannelArchivePage } = vi.hoisted(() => ({
  getChannelArchivePage: vi.fn(),
}))

vi.mock('./index', () => ({
  getChannelArchivePage,
}))

const CACHE_KEY = 'archive:posts:v1'

function post(id: string): ChannelArchivePost {
  return { id, title: `Post ${id}`, datetime: '2026-12-27T00:00:00.000Z' }
}

function page(posts: ChannelArchivePost[], nextCursor: string): ChannelArchivePage {
  return {
    posts,
    nextCursor,
    channel: { title: 'Test Channel', description: '', descriptionHTML: null, avatar: undefined },
  }
}

function createKV(initial: unknown = null) {
  let value = initial
  const get = vi.fn(async () => value)
  const put = vi.fn(async (_key: string, serialized: string) => {
    value = JSON.parse(serialized)
  })

  return {
    kv: { get, put },
    get,
    put,
    read: () => value,
  }
}

function cache(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    updatedAt: Date.now() - 100 * 24 * 60 * 60 * 1000,
    posts: [post('90')],
    ...overrides,
  }
}

describe('archive KV cache', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getChannelArchivePage.mockReset()
  })

  it('reads a stale cache directly without contacting Telegram or writing KV', async () => {
    const stored = cache()
    const { kv, put } = createKV(stored)

    const result = await getCachedArchivePosts(kv)

    expect(result.posts).toEqual(stored.posts)
    expect(result.building).toBe(false)
    expect(result.cacheAvailable).toBe(true)
    expect(getChannelArchivePage).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it('returns an empty snapshot on a cache miss without initializing from Telegram', async () => {
    const { kv, put } = createKV()

    const result = await getCachedArchivePosts(kv)

    expect(result).toEqual({ posts: [], building: false, cacheAvailable: true })
    expect(getChannelArchivePage).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it('returns an empty snapshot when KV is unavailable', async () => {
    const result = await getCachedArchivePosts(undefined)

    expect(result).toEqual({ posts: [], building: false, cacheAvailable: false })
  })

  it('incrementally merges the newest Telegram page into the existing archive', async () => {
    const stored = cache({ posts: [post('90'), post('80')] })
    const { kv, put, read } = createKV(stored)
    getChannelArchivePage.mockResolvedValueOnce(page([post('110'), post('100'), post('90')], '90'))

    const result = await syncArchiveCache(kv)

    expect(getChannelArchivePage).toHaveBeenCalledOnce()
    expect(getChannelArchivePage).toHaveBeenCalledWith()
    expect(result).toMatchObject({ count: 4, historicalPageProcessed: false })
    expect((read() as { posts: ChannelArchivePost[] }).posts.map(item => item.id)).toEqual(['110', '100', '90', '80'])
    expect(put).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledWith(CACHE_KEY, expect.any(String))
  })

  it('starts a historical backfill even when the newest page has no renderable posts', async () => {
    const { kv, read } = createKV()
    getChannelArchivePage.mockResolvedValueOnce(page([], '100'))

    await syncArchiveCache(kv)

    expect(read()).toMatchObject({
      posts: [],
      build: { posts: [], nextCursor: '100', pagesProcessed: 1 },
    })
  })

  it('uses a unique latest-page cache key for each scheduled check', async () => {
    const { kv } = createKV(cache())
    const runtimeEnv = { CHANNEL: 'janleng' }
    getChannelArchivePage.mockResolvedValueOnce(page([post('110')], '90'))

    await syncArchiveCache(kv, runtimeEnv, 'scheduled-123')

    expect(getChannelArchivePage).toHaveBeenCalledWith('', runtimeEnv, 'scheduled-123')
  })

  it('starts the initial backfill using the raw Telegram cursor', async () => {
    const { kv, read } = createKV()
    getChannelArchivePage.mockResolvedValueOnce(page([post('105'), post('110')], '100'))

    await syncArchiveCache(kv)

    expect(read()).toMatchObject({
      posts: [post('110'), post('105')],
      build: { nextCursor: '100', pagesProcessed: 1 },
    })
  })

  it('merges latest posts and advances an existing historical build without losing old records', async () => {
    const stored = cache({
      posts: [post('90'), post('80')],
      build: { posts: [post('110'), post('100')], nextCursor: '100', pagesProcessed: 1 },
    })
    const { kv, read } = createKV(stored)
    getChannelArchivePage
      .mockResolvedValueOnce(page([post('130'), post('120'), post('110')], '110'))
      .mockResolvedValueOnce(page([post('95'), post('90')], '90'))

    const result = await syncArchiveCache(kv)

    expect(getChannelArchivePage).toHaveBeenCalledTimes(2)
    expect(getChannelArchivePage).toHaveBeenNthCalledWith(1)
    expect(getChannelArchivePage).toHaveBeenNthCalledWith(2, '100')
    expect(result.historicalPageProcessed).toBe(true)
    expect(read()).toMatchObject({
      posts: [post('130'), post('120'), post('110'), post('100'), post('95'), post('90'), post('80')],
      build: { nextCursor: '90', pagesProcessed: 2 },
    })
  })

  it('coalesces overlapping scheduled syncs for the same KV binding', async () => {
    const stored = cache()
    const { kv, put } = createKV(stored)
    let release!: (value: ChannelArchivePage) => void
    getChannelArchivePage.mockReturnValueOnce(new Promise((resolve) => {
      release = resolve
    }))

    const first = syncArchiveCache(kv)
    const second = syncArchiveCache(kv)
    await Promise.resolve()
    expect(getChannelArchivePage).toHaveBeenCalledOnce()

    release(page([post('100')], '90'))
    const results = await Promise.all([first, second])

    expect(results[0]).toEqual(results[1])
    expect(put).toHaveBeenCalledOnce()
  })

  it('does not overwrite the cache when the Telegram request fails', async () => {
    const stored = cache()
    const { kv, put, read } = createKV(stored)
    getChannelArchivePage.mockRejectedValueOnce(new Error('Telegram unavailable'))

    await expect(syncArchiveCache(kv)).rejects.toThrow('Telegram unavailable')
    expect(read()).toEqual(stored)
    expect(put).not.toHaveBeenCalled()
  })
})
