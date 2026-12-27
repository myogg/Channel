import type { APIRoute } from 'astro'
import type { ArchiveKV } from '../../lib/telegram/archive-cache'
import { env } from 'cloudflare:workers'
import { advanceArchiveCache } from '../../lib/telegram/archive-cache'

export const POST: APIRoute = async () => {
  const archiveKV = (env as unknown as { CHANNEL_ARCHIVE?: ArchiveKV }).CHANNEL_ARCHIVE
  if (!archiveKV) {
    return Response.json(
      { error: 'Archive KV binding is unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    )
  }

  try {
    const result = await advanceArchiveCache(archiveKV)
    return Response.json(result, {
      headers: { 'cache-control': 'no-store' },
    })
  }
  catch (error) {
    console.error('[archive-cache] Batch request failed:', error)
    return Response.json(
      { error: 'Archive cache batch failed' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    )
  }
}
