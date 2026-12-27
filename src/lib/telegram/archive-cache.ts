import type { Post } from '../../types'
import { getAllChannelPosts } from './index'

const CACHE_KEY = 'archive:posts:v1'
const CACHE_MAX_AGE_MS = 60 * 60 * 1000
const CACHE_RETENTION_SECONDS = 30 * 24 * 60 * 60

interface ArchiveCache {
  version: 1
  updatedAt: number
  posts: Post[]
}

interface ArchiveKV {
  get(key: string, options?: { type: 'json' }): Promise<unknown>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

interface ArchiveRuntime {
  env?: {
    CHANNEL_ARCHIVE?: ArchiveKV
  }
  ctx?: {
    waitUntil(promise: Promise<unknown>): void
  }
}

function isArchiveCache(value: unknown): value is ArchiveCache {
  if (!value || typeof value !== 'object')
    return false

  const cache = value as Partial<ArchiveCache>
  return cache.version === 1
    && typeof cache.updatedAt === 'number'
    && Array.isArray(cache.posts)
}

async function refreshArchiveCache(kv: ArchiveKV): Promise<Post[]> {
  const posts = await getAllChannelPosts()
  const cache: ArchiveCache = {
    version: 1,
    updatedAt: Date.now(),
    posts,
  }

  try {
    await kv.put(CACHE_KEY, JSON.stringify(cache), {
      expirationTtl: CACHE_RETENTION_SECONDS,
    })
  }
  catch (error) {
    console.error('[archive-cache] Failed to save KV cache:', error)
  }

  return posts
}

export async function getCachedArchivePosts(runtime?: ArchiveRuntime): Promise<Post[]> {
  const kv = runtime?.env?.CHANNEL_ARCHIVE
  if (!kv)
    return getAllChannelPosts()

  let cached: unknown = null
  try {
    cached = await kv.get(CACHE_KEY, { type: 'json' })
  }
  catch (error) {
    console.error('[archive-cache] Failed to read KV cache:', error)
    return getAllChannelPosts()
  }

  if (isArchiveCache(cached)) {
    const isFresh = Date.now() - cached.updatedAt < CACHE_MAX_AGE_MS
    if (isFresh)
      return cached.posts

    const refresh = refreshArchiveCache(kv).catch((error) => {
      console.error('[archive-cache] Background refresh failed:', error)
    })

    if (runtime?.ctx?.waitUntil) {
      runtime.ctx.waitUntil(refresh)
      return cached.posts
    }

    await refresh
    return cached.posts
  }

  return refreshArchiveCache(kv)
}
