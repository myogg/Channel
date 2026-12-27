import type { ArchiveKV } from './lib/telegram/archive-cache'
import { handle } from '@astrojs/cloudflare/handler'
import { syncArchiveCache } from './lib/telegram/archive-cache'

declare global {
  interface Env {
    CHANNEL?: string
    TELEGRAM_HOST?: string
    STATIC_PROXY?: string
    REACTIONS?: string
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handle(request, env, ctx)
  },

  async scheduled(controller: ScheduledController, env: Env) {
    if (!env.CHANNEL_ARCHIVE)
      throw new Error('CHANNEL_ARCHIVE KV binding is unavailable')

    const result = await syncArchiveCache(env.CHANNEL_ARCHIVE as unknown as ArchiveKV, {
      CHANNEL: env.CHANNEL,
      TELEGRAM_HOST: env.TELEGRAM_HOST,
      STATIC_PROXY: env.STATIC_PROXY,
      REACTIONS: env.REACTIONS,
    }, String(controller.scheduledTime))
    console.info('[archive-cache] Scheduled sync completed', {
      cron: controller.cron,
      count: result.count,
      pagesProcessed: result.pagesProcessed,
      historicalPageProcessed: result.historicalPageProcessed,
    })
  },
} satisfies ExportedHandler<Env>
