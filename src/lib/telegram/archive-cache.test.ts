import type { Post } from '../../types'
import type { ChannelArchivePost } from './index'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { advanceArchiveCache, getCachedArchivePosts } from './archive-cache'

const { getChannelArchivePage } = vi.hoisted(() => ({
  getChannelArchivePage: vi.fn(),
}))

vi.mock('./index', () => ({
  getChannelArchivePage,
}))

const CACHE_KEY = 'archive:posts:v1'
const RETENTION_SECONDS = 30 * 24 * 60 * 60

function createPost(id = '100'): Post {
  return {
    id,
    title: `Post ${id}`,
    type: 'text',
    datetime: '2026-12-27T00:00:00.000Z',
    tags: [],
    text: 'Content',
    content: '<p>Content</p>',
    reactions: [],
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

function createCache(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    updatedAt: Date.now(),
    posts: [{ id: '90', title: 'Cached', datetime: '2026-01-01T00:00:00.000Z' }],
    ...overrides,
  }
}

describe('archive cache', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getChannelArchivePage.mockReset()
  })

  it('uses the initial Telegram page when KV is unavailable', async () => {
    const result = await getCachedArchivePosts(undefined, [createPost()])

    expect(result).toEqual({
      posts: [{ id: '100', title: 'Post 100', datetime: '2026-12-27T00:00:00.000Z' }],
      building: false,
      cacheAvailable: false,
    })
  })

  it('initializes a paginated cache and applies the 30-day retention', async () => {
    const { kv, put, read } = createKV()

    const result = await getCachedArchivePosts(kv, [createPost()])

    expect(result.building).toBe(true)
    expect(result.cacheAvailable).toBe(true)
    expect(put).toHaveBeenCalledWith(CACHE_KEY, expect.any(String), {
      expirationTtl: RETENTION_SECONDS,
    })
    expect(read()).toMatchObject({
      version: 2,
      updatedAt: 0,
      build: {
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
  })

  it('serves a fresh cache without starting a rebuild', async () => {
    const cached = createCache()
    const { kv, put } = createKV(cached)

    const result = await getCachedArchivePosts(kv, [createPost('200')])

    expect(result.posts).toEqual(cached.posts)
    expect(result.building).toBe(false)
    expect(put).not.toHaveBeenCalled()
  })

  it('keeps stale posts visible while starting a refresh', async () => {
    const stale = createCache({ updatedAt: Date.now() - 60 * 60 * 1000 - 1 })
    const { kv, read } = createKV(stale)

    const result = await getCachedArchivePosts(kv, [createPost('100')])

    expect(result.posts).toEqual(stale.posts)
    expect(result.building).toBe(true)
    expect(read()).toMatchObject({
      posts: stale.posts,
      build: {
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
  })

  it('falls back to the initial page when KV reads fail', async () => {
    const { kv, get } = createKV()
    get.mockRejectedValueOnce(new Error('KV unavailable'))

    const result = await getCachedArchivePosts(kv, [createPost()])

    expect(result.posts).toHaveLength(1)
    expect(result.cacheAvailable).toBe(false)
    expect(result.building).toBe(false)
  })

  it('does not claim cache availability when initialization writes fail', async () => {
    const { kv, put } = createKV()
    put.mockRejectedValueOnce(new Error('KV write failed'))

    const result = await getCachedArchivePosts(kv, [createPost()])

    expect(result.posts).toHaveLength(1)
    expect(result.cacheAvailable).toBe(false)
    expect(result.building).toBe(false)
  })

  it('advances one Telegram page and stores the next cursor', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
    const { kv, read } = createKV(initial)
    getChannelArchivePage.mockResolvedValueOnce({
      posts: [{ id: '80', title: 'Post 80', datetime: '2025-12-01T00:00:00.000Z' }],
      nextCursor: '80',
    })

    const result = await advanceArchiveCache(kv)

    expect(getChannelArchivePage).toHaveBeenCalledOnce()
    expect(getChannelArchivePage).toHaveBeenCalledWith('100')
    expect(result).toEqual({ complete: false, count: 2, pagesProcessed: 2 })
    expect(read()).toMatchObject({
      build: {
        nextCursor: '80',
        pagesProcessed: 2,
      },
    })
  })

  it('coalesces concurrent advances in the same Worker isolate', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
    const { kv, put } = createKV(initial)
    let releasePage!: (value: { posts: ChannelArchivePost[], nextCursor: string }) => void
    getChannelArchivePage.mockReturnValueOnce(new Promise((resolve) => {
      releasePage = resolve
    }))

    const first = advanceArchiveCache(kv)
    const second = advanceArchiveCache(kv)

    await Promise.resolve()
    expect(getChannelArchivePage).toHaveBeenCalledOnce()

    releasePage({
      posts: [{ id: '80', title: 'Post 80', datetime: '2025-12-01T00:00:00.000Z' }],
      nextCursor: '80',
    })
    const results = await Promise.all([first, second])

    expect(results[0]).toEqual(results[1])
    expect(put).toHaveBeenCalledOnce()
  })

  it('keeps the cursor unchanged after Telegram failure so a later request can retry', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
    const { kv, put, read } = createKV(initial)
    getChannelArchivePage.mockRejectedValueOnce(new Error('Telegram temporarily unavailable'))

    await expect(advanceArchiveCache(kv)).rejects.toThrow('Telegram temporarily unavailable')
    expect(read()).toEqual(initial)
    expect(put).not.toHaveBeenCalled()

    getChannelArchivePage.mockResolvedValueOnce({
      posts: [{ id: '80', title: 'Post 80', datetime: '2025-12-01T00:00:00.000Z' }],
      nextCursor: '80',
    })
    const retry = await advanceArchiveCache(kv)

    expect(retry.complete).toBe(false)
    expect(read()).toMatchObject({
      build: {
        nextCursor: '80',
        pagesProcessed: 2,
      },
    })
  })

  it('continues pagination when a page has no renderable posts but has a raw cursor', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
    const { kv, read } = createKV(initial)
    getChannelArchivePage.mockResolvedValueOnce({ posts: [], nextCursor: '80' })

    const result = await advanceArchiveCache(kv)

    expect(result).toEqual({ complete: false, count: 1, pagesProcessed: 2 })
    expect(read()).toMatchObject({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '80',
        pagesProcessed: 2,
      },
    })
  })

  it('completes and publishes the rebuilt archive when Telegram returns an empty page', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 1,
      },
    })
    const { kv, read } = createKV(initial)
    getChannelArchivePage.mockResolvedValueOnce({ posts: [], nextCursor: '' })

    const result = await advanceArchiveCache(kv)

    expect(result.complete).toBe(true)
    expect(result.count).toBe(1)
    expect(read()).toMatchObject({
      posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
      updatedAt: expect.any(Number),
    })
    expect(read()).not.toHaveProperty('build')
  })

  it('stops after the twentieth page', async () => {
    const initial = createCache({
      build: {
        posts: [{ id: '100', title: 'Post 100', datetime: '2026-01-01T00:00:00.000Z' }],
        nextCursor: '100',
        pagesProcessed: 19,
      },
    })
    const { kv, read } = createKV(initial)
    getChannelArchivePage.mockResolvedValueOnce({
      posts: [{ id: '80', title: 'Post 80', datetime: '2025-12-01T00:00:00.000Z' }],
      nextCursor: '80',
    })

    const result = await advanceArchiveCache(kv)

    expect(result).toEqual({ complete: true, count: 2, pagesProcessed: 20 })
    expect(read()).not.toHaveProperty('build')
  })
})
