import type { ChannelInfo, GetChannelInfoParams, Post } from '../../types'
import { modifyHTMLContent } from './content'
import { extractPost } from './parse'
import { loadChannelDocument } from './request'
import { normalizeUrlAttribute } from './url'

export interface ChannelArchivePost {
  id: string
  title: string
  datetime: string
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
export async function getChannelArchivePage(before = ''): Promise<{
  posts: ChannelArchivePost[]
  nextCursor: string
}> {
  const { $ } = await loadChannelDocument({ before })
  const postNodes = $('.tgme_channel_history .tgme_widget_message_wrap').toArray()
  // Telegram's page is ordered oldest-to-newest in the source DOM.
  // Keep the raw oldest message ID as the cursor even when that message is filtered
  // from the renderable archive (for example, a service-only page).
  const rawOldestMessage = postNodes[0] ? $(postNodes[0]).find('.tgme_widget_message') : null
  const rawOldestId = rawOldestMessage?.attr('data-post')?.split('/').pop() ?? ''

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

  return {
    posts,
    nextCursor: rawOldestId,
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
