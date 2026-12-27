import type { Post } from '../../types'
import type { ChannelArchivePost } from './index'
import { getChannelArchivePage } from './index'

const CACHE_KEY = 'archive:posts:v1'
const CACHE_VERSION = 2
const CACHE_MAX_AGE_MS = 60 * 60 * 1000
const CACHE_RETENTION_SECONDS = 30 * 24 * 60 * 60
const MAX_ARCHIVE_PAGES = 20

interface ArchiveBuild {
  posts: ChannelArchivePost[]
  nextCursor: string
  pagesProcessed: number
}

interface ArchiveCache {
  version: typeof CACHE_VERSION
  updatedAt: number
  posts: ChannelArchivePost[]
  build?: ArchiveBuild
}

export interface ArchiveKV {
  get: (key: string, options?: { type: 'json' }) => Promise<unknown>
  put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>
}

export interface ArchiveSnapshot {
  posts: ChannelArchivePost[]
  building: boolean
  cacheAvailable: boolean
}

function toArchivePosts(posts: Post[]): ChannelArchivePost[] {
  return posts
    .filter(post => post.id && post.datetime)
    .map(({ id, title, datetime }) => ({ id, title, datetime }))
}

function mergeArchivePosts(...groups: ChannelArchivePost[][]): ChannelArchivePost[] {
  const seen = new Set<string>()
  return groups
    .flat()
    .filter((post) => {
      if (!post.id || seen.has(post.id))
        return false
      seen.add(post.id)
      return true
    })
    .sort((a, b) => Number(b.id) - Number(a.id))
}

function isArchiveCache(value: unknown): value is ArchiveCache {
  if (!value || typeof value !== 'object')
    return false

  const cache = value as Partial<ArchiveCache>
  return cache.version === CACHE_VERSION
    && typeof cache.updatedAt === 'number'
    && Array.isArray(cache.posts)
    && (!cache.build || (
      Array.isArray(cache.build.posts)
      && typeof cache.build.nextCursor === 'string'
      && typeof cache.build.pagesProcessed === 'number'
    ))
}

function createBuild(posts: ChannelArchivePost[]): ArchiveBuild | undefined {
  const nextCursor = posts.at(-1)?.id ?? ''
  if (!nextCursor || Number(nextCursor) <= 1 || posts.length === 0)
    return undefined

  return {
    posts,
    nextCursor,
    pagesProcessed: 1,
  }
}

async function saveCache(kv: ArchiveKV, cache: ArchiveCache): Promise<void> {
  await kv.put(CACHE_KEY, JSON.stringify(cache), {
    expirationTtl: CACHE_RETENTION_SECONDS,
  })
}

export async function getCachedArchivePosts(
  kv?: ArchiveKV,
  initialPosts: Post[] = [],
): Promise<ArchiveSnapshot> {
  const fallbackPosts = toArchivePosts(initialPosts)
  if (!kv) {
    return {
      posts: fallbackPosts,
      building: false,
      cacheAvailable: false,
    }
  }

  let cached: unknown = null
  try {
    cached = await kv.get(CACHE_KEY, { type: 'json' })
  }
  catch (error) {
    console.error('[archive-cache] Failed to read KV cache:', error)
    return {
      posts: fallbackPosts,
      building: false,
      cacheAvailable: false,
    }
  }

  if (isArchiveCache(cached)) {
    if (!cached.build && cached.updatedAt > 0 && Date.now() - cached.updatedAt < CACHE_MAX_AGE_MS) {
      return {
        posts: cached.posts,
        building: false,
        cacheAvailable: true,
      }
    }

    if (cached.build) {
      return {
        posts: cached.posts.length ? cached.posts : cached.build.posts,
        building: true,
        cacheAvailable: true,
      }
    }

    const build = createBuild(fallbackPosts)
    if (!build) {
      return {
        posts: cached.posts,
        building: false,
        cacheAvailable: true,
      }
    }

    try {
      await saveCache(kv, { ...cached, build })
      return {
        posts: cached.posts,
        building: true,
        cacheAvailable: true,
      }
    }
    catch (error) {
      console.error('[archive-cache] Failed to start KV refresh:', error)
      return {
        posts: cached.posts,
        building: false,
        cacheAvailable: false,
      }
    }
  }

  const build = createBuild(fallbackPosts)
  const nextCache: ArchiveCache = build
    ? {
        version: CACHE_VERSION,
        updatedAt: 0,
        posts: [],
        build,
      }
    : {
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        posts: fallbackPosts,
      }

  try {
    await saveCache(kv, nextCache)
    return {
      posts: build ? build.posts : fallbackPosts,
      building: Boolean(build),
      cacheAvailable: true,
    }
  }
  catch (error) {
    console.error('[archive-cache] Failed to initialize KV cache:', error)
    return {
      posts: fallbackPosts,
      building: false,
      cacheAvailable: false,
    }
  }
}

/**
 * Advance the archive by one Telegram history page per request.
 * This keeps each Worker invocation bounded instead of parsing up to 20 pages at once.
 */
interface ArchiveAdvanceResult {
  complete: boolean
  count: number
  pagesProcessed: number
}

const advanceInFlight = new WeakMap<ArchiveKV, Promise<ArchiveAdvanceResult>>()

export async function advanceArchiveCache(
  kv: ArchiveKV,
): Promise<ArchiveAdvanceResult> {
  const existing = advanceInFlight.get(kv)
  if (existing)
    return existing

  const pending = advanceArchiveCacheOnce(kv)
  advanceInFlight.set(kv, pending)
  try {
    return await pending
  }
  finally {
    if (advanceInFlight.get(kv) === pending)
      advanceInFlight.delete(kv)
  }
}

async function advanceArchiveCacheOnce(
  kv: ArchiveKV,
): Promise<ArchiveAdvanceResult> {
  const cached = await kv.get(CACHE_KEY, { type: 'json' })
  if (!isArchiveCache(cached))
    throw new Error('Archive cache has not been initialized')

  if (!cached.build) {
    return {
      complete: true,
      count: cached.posts.length,
      pagesProcessed: MAX_ARCHIVE_PAGES,
    }
  }

  const page = await getChannelArchivePage(cached.build.nextCursor)
  const posts = mergeArchivePosts(cached.build.posts, page.posts)
  const pagesProcessed = cached.build.pagesProcessed + 1
  const nextCursor = page.nextCursor
  const complete = page.posts.length === 0
    || !nextCursor
    || Number(nextCursor) <= 1
    || nextCursor === cached.build.nextCursor
    || pagesProcessed >= MAX_ARCHIVE_PAGES

  const nextCache: ArchiveCache = complete
    ? {
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        posts,
      }
    : {
        ...cached,
        build: {
          posts,
          nextCursor,
          pagesProcessed,
        },
      }

  await saveCache(kv, nextCache)

  return {
    complete,
    count: posts.length,
    pagesProcessed,
  }
}
