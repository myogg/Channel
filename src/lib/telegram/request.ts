import type { GetChannelInfoParams } from '../../types'
import type { RuntimeEnv } from '../env'
import type { LoadedChannelDocument } from './types'
import * as cheerio from 'cheerio'
import { defineCachedFunction } from 'ocache'
import { $fetch } from 'ofetch'
import { getBooleanEnv, getEnv, getStaticProxy, getTelegramHost } from '../env'

interface TelegramHtmlParams {
  host: string
  channel: string
  id?: string
  before?: string
  after?: string
  q?: string
  cacheKeySuffix?: string
  headers: Record<string, string>
}

export function getTelegramRequestHeaders(): Record<string, string> {
  return {
    'accept': 'text/html,application/xhtml+xml',
    'user-agent': 'BroadcastChannel/0.2.0',
  }
}

async function fetchTelegramHtml({ host, channel, id, before, after, q, headers }: TelegramHtmlParams): Promise<string> {
  const requestUrl = id
    ? `https://${host}/${channel}/${id}?embed=1&mode=tme`
    : `https://${host}/s/${channel}`

  return await $fetch<string, 'text'>(requestUrl, {
    headers,
    query: {
      before: before || undefined,
      after: after || undefined,
      q: q || undefined,
    },
    responseType: 'text',
    timeout: 15000,
    retry: 3,
    retryDelay: 100,
  })
}

const loadTelegramHtml = defineCachedFunction(fetchTelegramHtml, {
  name: 'telegram-html',
  maxAge: 60 * 60,
  // A detached refresh has no Cloudflare waitUntil context and can leave a stuck pending promise.
  swr: false,
  getKey: ({ host, channel, id, before, after, q, cacheKeySuffix }) => JSON.stringify({
    host,
    channel,
    id: id || '',
    before: before || '',
    after: after || '',
    q: q || '',
    cacheKeySuffix: cacheKeySuffix || '',
  }),
})

export async function loadChannelDocument(
  params: GetChannelInfoParams & { id?: string } = {},
  runtimeEnv: RuntimeEnv = import.meta.env,
  cacheKeySuffix?: string,
): Promise<LoadedChannelDocument> {
  const { before, after, q, id } = params
  const host = getTelegramHost(runtimeEnv)
  const channel = getEnv(runtimeEnv, 'CHANNEL')
  if (!channel)
    throw new Error('Missing required env: CHANNEL')
  const staticProxy = getStaticProxy(runtimeEnv)
  const reactionsEnabled = getBooleanEnv(runtimeEnv, 'REACTIONS')
  const html = await loadTelegramHtml({
    host,
    channel,
    id,
    before,
    after,
    q,
    cacheKeySuffix,
    headers: getTelegramRequestHeaders(),
  })

  return {
    $: cheerio.load(html, {}, false),
    channel,
    telegramHost: host,
    staticProxy,
    reactionsEnabled,
  }
}
