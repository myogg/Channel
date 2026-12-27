import type { ChannelInfo, GetChannelInfoParams, Post } from '../../types'
import { modifyHTMLContent } from './content'
import { extractPost } from './parse'
import { loadChannelDocument } from './request'
import { normalizeUrlAttribute } from './url'
import type { RuntimeEnv } from '../env'

export interface ChannelArchivePost {
  id: string
  title: string
  datetime: string
}

export interface ChannelArchiveMetadata {
  title: string
  description: string
  descriptionHTML: string | null
  avatar: string | undefined
}

export interface ChannelArchivePage {
  posts: ChannelArchivePost[]
  nextCursor: string
  channel: ChannelArchiveMetadata
}

export function isRenderablePost(post: Post | null | undefined): post is Post {
  return Boolean(post?.id && post.type === 'text' && post.content)
}

export async function getChannelPost(id: string): Promise<Post | null> {
  const { $, channel, telegramHost, staticProxy, reactionsEnabled } = await loadChannelDocument({ id })
  const post = await extractPost($, null, { channel, telegramHost, staticProxy, reactionsEnabled })

  return isRenderablePost(post) ? post : null
}

export async function getChannelInfo(params: GetChannelInfoParams = {}): Promise<ChannelInfo> {
  const { before = '', after = '', q = '' } = params
  const { $, channel, telegramHost, staticProxy, reactionsEnabled } = await loadChannelDocument({ before, after, q })
  const postNodes = $('.tgme_channel_history .tgme_widget_message_wrap').toArray()
  const avatar = $('.tgme_page_photo_image img').attr('src')
  const posts = (await Promise.all(
    postNodes.map((item, index) => extractPost($, item, { channel, telegramHost, staticProxy, index, reactionsEnabled })),
  ))
    .reverse()
    .filter(isRenderablePost)

  const channelInfo: ChannelInfo = {
    posts,
    title: $('.tgme_channel_info_header_title').text(),
    description: $('.tgme_channel_info_description').text(),
    descriptionHTML: (await modifyHTMLContent($, $('.tgme_channel_info_description'), { telegramHost, staticProxy })).html(),
    avatar: avatar ? normalizeUrlAttribute(avatar) : avatar,
  }

  return channelInfo
}

/**
 * Read only the small fields used by the archive page.
 * Avoid full post rendering, syntax highlighting, stickers, and Telegraph expansion.
 */
function getArchiveTitle(text: string): string {
  const stopIndexes = [text.indexOf('。'), text.indexOf(String.fromCharCode(10)), text.indexOf('http')]
    .filter(index => index >= 0)
  return stopIndexes.length ? text.slice(0, Math.min(...stopIndexes)) : text
}

export async function getChannelArchivePage(before = '', runtimeEnv?: RuntimeEnv): Promise<ChannelArchivePage> {
  const { $, telegramHost, staticProxy } = runtimeEnv
    ? await loadChannelDocument({ before }, runtimeEnv)
    : await loadChannelDocument({ before })
  const postNodes = $('.tgme_channel_history .tgme_widget_message_wrap').toArray()
  // Keep the oldest raw Telegram message ID as the cursor even when that
  // message is filtered from the renderable archive (for example, a service-only page).
  // Use the minimum numeric ID instead of relying on DOM ordering.
  const rawMessageIds = postNodes
    .map(item => $(item).find('.tgme_widget_message').attr('data-post')?.split('/').pop() ?? '')
    .filter(id => /^\d+$/.test(id))
  const rawOldestId = rawMessageIds.reduce(
    (oldest, id) => !oldest || Number(id) < Number(oldest) ? id : oldest,
    '',
  )

  const posts = postNodes
    .map((item): ChannelArchivePost | null => {
      const message = $(item).find('.tgme_widget_message')
      const className = message.attr('class') ?? ''
      if (className.includes('service_message'))
        return null

      const id = (message.attr('data-post') ?? '').split('/').pop() ?? ''
      const datetime = message.find('.tgme_widget_message_date time').attr('datetime') ?? ''
      if (!id || !datetime)
        return null

      const text = message.find('.tgme_widget_message_text').text()
      const hasMedia = message.find([
        '.tgme_widget_message_photo',
        '.tgme_widget_message_video',
        '.tgme_widget_message_document',
        '.tgme_widget_message_audio',
        '.tgme_widget_message_voice',
        '.tgme_widget_message_sticker',
        '.tgme_widget_message_poll',
        '.tgme_widget_message_roundvideo',
        '.tgme_widget_message_game',
        '.tgme_widget_message_invoice',
        '.tgme_widget_message_location',
        '.tgme_widget_message_contact',
      ].join(', ')).length > 0

      if (!text.trim() && !hasMedia)
        return null

      return {
        id,
        title: getArchiveTitle(text),
        datetime,
      }
    })
    .filter((post): post is ChannelArchivePost => post !== null)
    .reverse()

  const avatar = $('.tgme_page_photo_image img').attr('src')
  const description = $('.tgme_channel_info_description')
  const channel: ChannelArchiveMetadata = {
    title: $('.tgme_channel_info_header_title').text(),
    description: description.text(),
    descriptionHTML: (await modifyHTMLContent($, description, { telegramHost, staticProxy })).html(),
    avatar: avatar ? normalizeUrlAttribute(avatar) : avatar,
  }

  return {
    posts,
    nextCursor: rawOldestId,
    channel,
  }
}

export async function getAllChannelPosts(maxPages = 20): Promise<Post[]> {
  const allPosts: Post[] = []
  let beforeCursor = ''

  for (let page = 0; page < maxPages; page++) {
    const info = await getChannelInfo({ before: beforeCursor })
    if (info.posts.length === 0)
      break

    allPosts.push(...info.posts)

    const oldestId = info.posts[info.posts.length - 1]?.id
    if (!oldestId || Number(oldestId) <= 1)
      break
    beforeCursor = oldestId
  }

  const seen = new Set<string>()
  return allPosts
    .filter((post) => {
      if (seen.has(post.id))
        return false
      seen.add(post.id)
      return true
    })
    .sort((a, b) => Number(b.id) - Number(a.id))
}
