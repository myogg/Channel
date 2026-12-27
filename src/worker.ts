import { handle } from '@astrojs/cloudflare/handler'
import { syncArchiveCache, type ArchiveKV } from './lib/telegram/archive-cache'

interface WorkerEnv {
  CHANNEL?: string
  TELEGRAM_HOST?: string
  STATIC_PROXY?: string
  REACTIONS?: string
  CHANNEL_ARCHIVE?: ArchiveKV
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    return handle(request, env, ctx)
  },

  async scheduled(controller: ScheduledController, env: WorkerEnv) {
    if (!env.CHANNEL_ARCHIVE)
      throw new Error('CHANNEL_ARCHIVE KV binding is unavailable')

    const result = await syncArchiveCache(env.CHANNEL_ARCHIVE, {
      CHANNEL: env.CHANNEL,
      TELEGRAM_HOST: env.TELEGRAM_HOST,
      STATIC_PROXY: env.STATIC_PROXY,
      REACTIONS: env.REACTIONS,
    })
    console.log('[archive-cache] Scheduled sync completed', {
      cron: controller.cron,
      count: result.count,
      pagesProcessed: result.pagesProcessed,
      historicalPageProcessed: result.historicalPageProcessed,
    })
  },
}
