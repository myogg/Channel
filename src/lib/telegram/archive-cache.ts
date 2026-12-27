import type { RuntimeEnv } from '../env'
import type { ChannelArchiveMetadata, ChannelArchivePage, ChannelArchivePost } from './index'
import { getChannelArchivePage } from './index'

const CACHE_KEY = 'archive:posts:v1'
const CACHE_VERSION = 2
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
  channel?: ChannelArchiveMetadata
  build?: ArchiveBuild
}

export interface ArchiveKV {
  get: (key: string, options?: { type: 'json' }) => Promise<unknown>
  put: (key: string, value: string) => Promise<void>
}

export interface ArchiveSnapshot {
  posts: ChannelArchivePost[]
  channel?: ChannelArchiveMetadata
  building: boolean
  cacheAvailable: boolean
}

interface ArchiveSyncResult {
  count: number
  pagesProcessed: number
  historicalPageProcessed: boolean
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

function createBuild(page: ChannelArchivePage): ArchiveBuild | undefined {
  const nextCursor = page.nextCursor
  if (!nextCursor || Number(nextCursor) <= 1)
    return undefined

  return {
    posts: mergeArchivePosts(page.posts),
    nextCursor,
    pagesProcessed: 1,
  }
}

async function saveCache(kv: ArchiveKV, cache: ArchiveCache): Promise<void> {
  // No expirationTtl: the archive is durable and is not a short-lived page cache.
  await kv.put(CACHE_KEY, JSON.stringify(cache))
}

/** Read only from KV. This function never contacts Telegram or starts a rebuild. */
export async function getCachedArchivePosts(kv?: ArchiveKV): Promise<ArchiveSnapshot> {
  if (!kv) {
    return {
      posts: [],
      building: false,
      cacheAvailable: false,
    }
  }

  try {
    const cached = await kv.get(CACHE_KEY, { type: 'json' })
    if (cached === null) {
      return {
        posts: [],
        building: false,
        cacheAvailable: true,
      }
    }

    if (!isArchiveCache(cached)) {
      console.error('[archive-cache] Unsupported KV cache format')
      return {
        posts: [],
        building: false,
        cacheAvailable: false,
      }
    }

    return {
      posts: cached.posts.length ? cached.posts : (cached.build?.posts ?? []),
      channel: cached.channel,
      building: Boolean(cached.build),
      cacheAvailable: true,
    }
  }
  catch (error) {
    console.error('[archive-cache] Failed to read KV cache:', error)
    return {
      posts: [],
      building: false,
      cacheAvailable: false,
    }
  }
}

const syncInFlight = new WeakMap<ArchiveKV, Promise<ArchiveSyncResult>>()

/**
 * Scheduled incremental sync:
 * - Always fetch the newest Telegram page and merge it into the existing archive.
 * - If a historical backfill is already in progress, advance it by one page.
 * - Never discard previously cached posts and write the KV key only once per run.
 */
export async function syncArchiveCache(kv: ArchiveKV, runtimeEnv?: RuntimeEnv, cacheKeySuffix?: string): Promise<ArchiveSyncResult> {
  const existing = syncInFlight.get(kv)
  if (existing)
    return existing

  const pending = syncArchiveCacheOnce(kv, runtimeEnv, cacheKeySuffix)
  syncInFlight.set(kv, pending)
  try {
    return await pending
  }
  finally {
    if (syncInFlight.get(kv) === pending)
      syncInFlight.delete(kv)
  }
}

async function syncArchiveCacheOnce(kv: ArchiveKV, runtimeEnv?: RuntimeEnv, cacheKeySuffix?: string): Promise<ArchiveSyncResult> {
  const [rawCache, latestPage] = await Promise.all([
    kv.get(CACHE_KEY, { type: 'json' }),
    runtimeEnv || cacheKeySuffix ? getChannelArchivePage('', runtimeEnv, cacheKeySuffix) : getChannelArchivePage(),
  ])

  const latestChannel = latestPage.channel
  if (rawCache === null) {
    const build = createBuild(latestPage)
    const nextCache: ArchiveCache = {
      version: CACHE_VERSION,
      updatedAt: Date.now(),
      posts: mergeArchivePosts(latestPage.posts),
      channel: latestChannel,
      ...(build ? { build } : {}),
    }
    await saveCache(kv, nextCache)
    return {
      count: latestPage.posts.length,
      pagesProcessed: 1,
      historicalPageProcessed: false,
    }
  }

  if (!isArchiveCache(rawCache))
    throw new Error('Archive KV contains an unsupported cache format; refusing to overwrite it')

  const cached = rawCache
  const latestPosts = mergeArchivePosts(latestPage.posts, cached.posts)

  if (!cached.build) {
    await saveCache(kv, {
      ...cached,
      updatedAt: Date.now(),
      posts: latestPosts,
      channel: latestChannel,
    })
    return {
      count: latestPosts.length,
      pagesProcessed: 1,
      historicalPageProcessed: false,
    }
  }

  const historicalPage = runtimeEnv
    ? await getChannelArchivePage(cached.build.nextCursor, runtimeEnv)
    : await getChannelArchivePage(cached.build.nextCursor)
  const buildPosts = mergeArchivePosts(latestPage.posts, cached.build.posts, historicalPage.posts)
  const pagesProcessed = cached.build.pagesProcessed + 1
  const nextCursor = historicalPage.nextCursor
  const complete = !nextCursor
    || Number(nextCursor) <= 1
    || nextCursor === cached.build.nextCursor
    || pagesProcessed >= MAX_ARCHIVE_PAGES

  const nextCache: ArchiveCache = complete
    ? {
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        posts: mergeArchivePosts(buildPosts, cached.posts),
        channel: latestChannel,
      }
    : {
        ...cached,
        updatedAt: Date.now(),
        posts: mergeArchivePosts(buildPosts, cached.posts),
        channel: latestChannel,
        build: {
          posts: buildPosts,
          nextCursor,
          pagesProcessed,
        },
      }

  await saveCache(kv, nextCache)

  return {
    count: nextCache.posts.length,
    pagesProcessed,
    historicalPageProcessed: true,
  }
}
