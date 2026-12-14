import {
  buildEmoteImageUrl,
  parseChatMessage,
  type ChatCommunitySubInfo,
  type ChatMessage as TwitchChatMessage,
  type ChatSubGiftInfo,
  type ChatSubInfo,
  type ChatUser,
  type ParsedMessageTextPart
} from '@twurple/chat'
import type {
  Author,
  Badge,
  ChatMessage,
  ClearTarget,
  Fragment,
  Highlight,
  ReplyContext
} from '@shared/model'
import { isHttpsImageFrom } from '@main/net/imageUrl'

/**
 * The slice of twurple's UserNotice the sub-event builders read. Structural (rather than the
 * UserNotice class) so tests can fabricate notices without ircv3 plumbing.
 */
export interface TwitchUserNotice {
  id: string
  date: Date
  userInfo: ChatUser
  emoteOffsets: Map<string, string[]>
  tags: Map<string, string>
}

/** One parsed `gifs` tag entry: a GIF's code-point range into the message text, and its URL. */
interface GifTagEntry {
  start: number
  end: number
  id: string
  url: string
}

/**
 * Twitch serves chat GIFs from GIPHY, so that is the only host an image may be loaded from. The tag
 * is trusted when it comes from Twitch's own server, but the recent-messages backlog is a third
 * party's replay of it — an attacker-chosen host there would turn every viewer into a tracking-pixel
 * fetch. Credentials in the URL are refused for the same reason.
 */
function isGiphyImageUrl(url: string): boolean {
  return isHttpsImageFrom(url, ['giphy.com'])
}

const GIF_ENTRY_BOUND = /^\d+$/

/** Parse one `<start>-<end>|<gif_id>|<url>` entry, or `undefined` if it is malformed. */
function parseGifEntry(entry: string): GifTagEntry | undefined {
  const firstPipe = entry.indexOf('|')
  const secondPipe = firstPipe === -1 ? -1 : entry.indexOf('|', firstPipe + 1)
  if (firstPipe === -1 || secondPipe === -1) {
    return undefined
  }
  const range = entry.slice(0, firstPipe)
  const id = entry.slice(firstPipe + 1, secondPipe)
  // The URL is everything after the second `|` — it may itself contain `|`, so it is never split on.
  const url = entry.slice(secondPipe + 1)
  const dash = range.indexOf('-')
  if (dash === -1 || !isGiphyImageUrl(url)) {
    return undefined
  }
  const startText = range.slice(0, dash)
  const endText = range.slice(dash + 1)
  if (!GIF_ENTRY_BOUND.test(startText) || !GIF_ENTRY_BOUND.test(endText)) {
    return undefined
  }
  const start = Number(startText)
  const end = Number(endText)
  return start <= end ? { start, end, id, url } : undefined
}

/**
 * Parse the IRC `gifs` tag: a comma-separated list of `<start>-<end>|<gif_id>|<url>` entries with
 * zero-based code-point positions into the message text (the same convention as the `emotes`
 * tag). Malformed entries are dropped; the result is sorted by start with any entry overlapping
 * an earlier kept one dropped too, so it is safe to splice in without further overlap checks.
 */
export function parseGifTag(value: string | undefined): GifTagEntry[] {
  if (value === undefined || value === '') {
    return []
  }
  const candidates = value
    .split(',')
    .map(parseGifEntry)
    .filter((entry): entry is GifTagEntry => entry !== undefined)
    .sort((a, b) => a.start - b.start)
  const kept: GifTagEntry[] = []
  for (const entry of candidates) {
    const last = kept[kept.length - 1]
    if (last === undefined || entry.start > last.end) {
      kept.push(entry)
    }
  }
  return kept
}

/**
 * Split a text part around the GIF ranges that land fully inside it, into text / link / text.
 * A range only partly inside the part (spanning into an adjacent emote or text part) is ignored,
 * as if the message carried no GIF metadata for it.
 */
function spliceGifs(
  part: ParsedMessageTextPart,
  ranges: GifTagEntry[],
  codePoints: string[]
): Fragment[] {
  const partEnd = part.position + part.length
  const covering = ranges.filter((range) => range.start >= part.position && range.end < partEnd)
  if (covering.length === 0) {
    return [{ type: 'text', text: part.text }]
  }
  const fragments: Fragment[] = []
  let cursor = part.position
  for (const range of covering) {
    if (range.start > cursor) {
      fragments.push({ type: 'text', text: codePoints.slice(cursor, range.start).join('') })
    }
    fragments.push({
      type: 'gif',
      text: codePoints.slice(range.start, range.end + 1).join(''),
      url: range.url,
      id: range.id
    })
    cursor = range.end + 1
  }
  if (cursor < partEnd) {
    fragments.push({ type: 'text', text: codePoints.slice(cursor, partEnd).join('') })
  }
  return fragments
}

/** Supplies cheermote prefixes for message parsing and resolves one cheer to its tier art. */
export interface CheermoteResolver {
  names(): string[]
  resolve(name: string, bits: number): { url: string; animated: boolean } | undefined
}

function toFragments(
  text: string,
  msg: Pick<TwitchChatMessage, 'emoteOffsets' | 'tags'>,
  cheermotes?: CheermoteResolver
): Fragment[] {
  const cheermoteNames = cheermotes?.names() ?? []
  const parts = parseChatMessage(
    text,
    msg.emoteOffsets,
    cheermoteNames.length > 0 ? cheermoteNames : undefined
  )
  const gifRanges = parseGifTag(msg.tags.get('gifs'))
  const codePoints = gifRanges.length > 0 ? [...text] : []
  const fragments: Fragment[] = []
  for (const part of parts) {
    if (part.type === 'emote') {
      fragments.push({
        type: 'emote',
        code: part.name,
        url: buildEmoteImageUrl(part.id, { size: '2.0', backgroundType: 'dark' }),
        provider: 'twitch'
      })
    } else if (part.type === 'cheer') {
      // The parser lowercases cheer names; recover the typed text (positions are in code
      // points, like the parser counts) for the fallback and the emote tooltip.
      const typed = [...text].slice(part.position, part.position + part.length).join('')
      const art = cheermotes?.resolve(part.name, part.amount)
      // verbatim: a third-party emote named like the amount (e.g. 7TV's "1984") or like the
      // cheer itself must not replace these in the later tokenize pass.
      if (art === undefined) {
        fragments.push({ type: 'text', text: typed, verbatim: true })
      } else {
        // Twitch renders a cheer as the tier's image followed by the bits amount.
        fragments.push(
          { type: 'emote', code: typed, url: art.url, provider: 'twitch', animated: art.animated },
          { type: 'text', text: String(part.amount), verbatim: true }
        )
      }
    } else if (gifRanges.length > 0) {
      fragments.push(...spliceGifs(part, gifRanges, codePoints))
    } else {
      fragments.push({ type: 'text', text: part.text })
    }
  }
  return fragments
}

/** Resolves a Twitch badge (set id + version) to an image URL, when one is available. */
export type BadgeResolver = (setId: string, version: string) => string | undefined

/** Resolves a Twitch login to a cached profile-image URL, when one is available. */
export type AvatarResolver = (login: string) => string | undefined

/** Optional context for {@link normalizeTwitchMessage}: lazy resolvers and the logged-in user. */
export interface NormalizeOptions {
  /** Badge image lookup ({@link BadgeResolver}), once badge art has loaded. */
  resolveBadge?: BadgeResolver | undefined
  /** Avatar lookup ({@link AvatarResolver}); only set while logged in (Helix-backed). */
  resolveAvatar?: AvatarResolver | undefined
  /** The logged-in user's id, so their own messages get no moderation menu. */
  selfUserId?: string | undefined
  /** Cheermote names + art ({@link CheermoteResolver}); only consulted on bits messages. */
  cheermotes?: CheermoteResolver | undefined
  /** Channel-points reward title lookup by reward id; only consulted on custom-reward messages. */
  resolveReward?: ((rewardId: string) => string | undefined) | undefined
}

/**
 * What a Twitch right-click action needs to target its message: the message id (for remove) and
 * the author (for timeout/ban). Carried on {@link ChatMessage.menuToken} — Twitch has no
 * server-issued menu token like YouTube's, so the client encodes the context itself.
 */
export interface TwitchMenuContext {
  messageId: string
  userId: string
  userLogin: string
  /** USERNOTICE-derived (sub/gift card): Helix cannot delete those, so hide the remove action. */
  noDelete?: boolean
}

/** Encode a message's moderation context as its `menuToken`. */
export function encodeTwitchMenuToken(context: TwitchMenuContext): string {
  return JSON.stringify(context)
}

/** Decode a `menuToken` back to its moderation context. Throws on a malformed token. */
export function decodeTwitchMenuToken(token: string): TwitchMenuContext {
  let parsed: unknown
  try {
    parsed = JSON.parse(token)
  } catch {
    throw new Error('Malformed Twitch chat action token')
  }
  const context = parsed as Partial<TwitchMenuContext>
  if (
    typeof context?.messageId !== 'string' ||
    typeof context.userId !== 'string' ||
    typeof context.userLogin !== 'string'
  ) {
    throw new Error('Malformed Twitch chat action token')
  }
  const decoded: TwitchMenuContext = {
    messageId: context.messageId,
    userId: context.userId,
    userLogin: context.userLogin
  }
  if (context.noDelete === true) {
    decoded.noDelete = true
  }
  return decoded
}

function toBadges(user: ChatUser, resolve?: BadgeResolver): Badge[] {
  const badges: Badge[] = []
  const add = (type: string, label: string, setId: string): void => {
    const badge: Badge = { type, label }
    const image = resolve?.(setId, user.badges.get(setId) ?? '1')
    if (image !== undefined) {
      badge.imageUrl = image
    }
    badges.push(badge)
  }
  if (user.isBroadcaster) {
    add('broadcaster', 'Broadcaster', 'broadcaster')
  }
  if (user.isMod) {
    add('moderator', 'Moderator', 'moderator')
  }
  if (user.isVip) {
    add('vip', 'VIP', 'vip')
  }
  if (user.isSubscriber || user.isFounder) {
    add('subscriber', 'Subscriber', user.badges.has('founder') ? 'founder' : 'subscriber')
  }
  return badges
}

/** Twitch's `user-type` tag values and badge sets for Twitch's own staff (IRC tags reference). */
const STAFF_TYPES = new Set(['staff', 'admin', 'global_mod'])

function isStaff(user: ChatUser): boolean {
  return (
    STAFF_TYPES.has(user.userType ?? '') || [...STAFF_TYPES].some((type) => user.badges.has(type))
  )
}

function toAuthor(user: ChatUser, options: NormalizeOptions): Author {
  const author: Author = {
    id: user.userId,
    name: user.userName,
    displayName: user.displayName || user.userName,
    badges: toBadges(user, options.resolveBadge),
    roles: {
      broadcaster: user.isBroadcaster,
      moderator: user.isMod,
      vip: user.isVip,
      subscriber: user.isSubscriber || user.isFounder
    }
  }
  if (isStaff(user)) {
    author.roles.staff = true
  }
  // Only carry a platform-provided colour; the renderer falls back to a theme palette.
  if (user.color) {
    author.color = user.color
  }
  const avatar = options.resolveAvatar?.(user.userName)
  if (avatar !== undefined) {
    author.avatarUrl = avatar
  }
  return author
}

/**
 * Twitch's shared service accounts for anonymous cheers and anonymous gifts. Their lines get a
 * human label and no moderation menu — banning a service account moderates no one and would block
 * the channel's future anonymous notices.
 */
const ANONYMOUS_LOGINS = new Set(['ananonymouscheerer', 'ananonymousgifter'])

/**
 * Label the author and attach the right-click moderation context, where each applies: an anonymous
 * service account reads as "Anonymous" and is never moderable, and the logged-in user's own lines
 * carry no menu (there is nothing to moderate). `noDelete` marks a USERNOTICE-derived card, which
 * Helix cannot delete.
 */
function applyIdentity(
  message: ChatMessage,
  user: ChatUser,
  options: NormalizeOptions,
  noDelete: boolean
): void {
  if (ANONYMOUS_LOGINS.has(user.userName)) {
    message.author.displayName = 'Anonymous'
    return
  }
  if (user.userId === options.selfUserId) {
    return
  }
  const context: TwitchMenuContext = {
    messageId: message.id,
    userId: user.userId,
    userLogin: user.userName
  }
  if (noDelete) {
    context.noDelete = true
  }
  message.menuToken = encodeTwitchMenuToken(context)
}

/**
 * Build the reply context for a Twitch message: the directly-replied-to parent plus, when present,
 * the thread root id. The thread starter's display name is only carried when the parent is itself
 * the root (IRC gives no display name for the thread root otherwise — the renderer resolves it).
 */
function buildReplyContext(msg: TwitchChatMessage): ReplyContext | undefined {
  if (!msg.isReply || msg.parentMessageId === null) {
    return undefined
  }
  const reply: ReplyContext = {
    parentId: msg.parentMessageId,
    parentAuthor: msg.parentMessageUserDisplayName ?? msg.parentMessageUserName ?? '',
    parentText: msg.parentMessageText ?? ''
  }
  if (msg.threadMessageId !== null) {
    reply.threadId = msg.threadMessageId
    if (msg.threadMessageId === msg.parentMessageId && reply.parentAuthor !== '') {
      reply.threadAuthor = reply.parentAuthor
    }
  }
  return reply
}

function toHighlight(msg: TwitchChatMessage): Highlight | undefined {
  if (msg.bits > 0) {
    return { kind: 'bits', amount: msg.bits }
  }
  if (msg.isFirst) {
    return { kind: 'first_message' }
  }
  return undefined
}

/** Twitch's plan ids, as humans read them. Unknown plans stay unlabelled rather than guessed. */
function tierLabel(plan: string): string | undefined {
  switch (plan) {
    case '1000':
      return 'Tier 1'
    case '2000':
      return 'Tier 2'
    case '3000':
      return 'Tier 3'
    case 'Prime':
      return 'Prime'
    default:
      return undefined
  }
}

/**
 * Mark the message's time as Twitch's own when the line carried a usable `tmi-sent-ts` tag. Twurple
 * builds `date` from that tag alone (`new Date(Number(tag))`), so without one the time is not a
 * platform time (and `date` is invalid). A tag beyond the largest date also gives an invalid
 * `date`, so the message's built time has to be a real one too.
 */
function markPlatformTime(message: ChatMessage, tags: Map<string, string>): void {
  const sent = tags.get('tmi-sent-ts')
  const ms = sent === undefined ? Number.NaN : Number(sent)
  if (Number.isFinite(ms) && ms > 0 && Number.isFinite(message.timestamp)) {
    message.platformTimestamp = true
  }
}

/**
 * A removal (CLEARCHAT: ban, timeout, chat clear; CLEARMSG: one message) with the time Twitch sent
 * it, when the line carried a usable `tmi-sent-ts` tag. The tag is read directly: Twurple's
 * `ClearChat.date` and `ClearMsg.date` are `new Date(Number(tag))`, an invalid date without one.
 * Without a usable tag the target is returned as it is, with no time.
 *
 * Args:
 *   target: What was removed.
 *   tags: The IRC tags of the CLEARCHAT or CLEARMSG line (Twurple's `msg.tags`).
 */
export function twitchClearTarget(target: ClearTarget, tags: Map<string, string>): ClearTarget {
  const sent = tags.get('tmi-sent-ts')
  const ms = sent === undefined ? Number.NaN : Number(sent)
  const usable = Number.isFinite(ms) && ms > 0 && Number.isFinite(new Date(ms).getTime())
  return usable ? { ...target, sentAt: ms } : target
}

/** The shared skeleton of a USERNOTICE-derived message (sub, resub, gift): identity + moderation. */
function fromUserNotice(
  sourceId: string,
  msg: TwitchUserNotice,
  options: NormalizeOptions
): ChatMessage {
  const message: ChatMessage = {
    id: msg.id,
    platform: 'twitch',
    channelId: sourceId,
    timestamp: msg.date.getTime(),
    author: toAuthor(msg.userInfo, options),
    fragments: []
  }
  markPlatformTime(message, msg.tags)
  applyIdentity(message, msg.userInfo, options, true)
  return message
}

/**
 * Map a sub or resub USERNOTICE onto the model: a `subscription` highlight card carrying the tier,
 * the cumulative months (resubs only — a fresh sub's "1" is noise), and the resub message (with
 * native emotes) as the body.
 */
export function normalizeTwitchSub(
  sourceId: string,
  subInfo: ChatSubInfo,
  msg: TwitchUserNotice,
  kind: 'sub' | 'resub',
  options: NormalizeOptions = {}
): ChatMessage {
  const message = fromUserNotice(sourceId, msg, options)
  const resub = kind === 'resub'
  const highlight: Highlight = {
    kind: 'subscription',
    headerText: resub ? 'resubscribed' : 'subscribed'
  }
  const tier = tierLabel(subInfo.plan)
  if (tier !== undefined) {
    highlight.tier = tier
  }
  if (resub) {
    highlight.months = subInfo.months
  }
  if (subInfo.originalGiftInfo !== undefined) {
    // A multi-month gifted sub renewing itself: the gifter's purchase was announced (and counted)
    // when they bought it, so this month's line must not be counted as money again.
    highlight.notAPurchase = true
  }
  message.highlight = highlight
  if (subInfo.message !== undefined && subInfo.message !== '') {
    message.fragments = toFragments(subInfo.message, msg)
  }
  return message
}

/**
 * Map a gifted sub USERNOTICE onto the model. The notice's author is the gifter (Twitch sends
 * anonymous gifts as the AnAnonymousGifter account); the recipient rides in the header line.
 */
export function normalizeTwitchSubGift(
  sourceId: string,
  subInfo: ChatSubGiftInfo,
  msg: TwitchUserNotice,
  options: NormalizeOptions = {}
): ChatMessage {
  const message = fromUserNotice(sourceId, msg, options)
  const tier = tierLabel(subInfo.plan)
  const highlight: Highlight = {
    kind: 'membership_gift',
    count: 1,
    headerText: `gifted a ${tier !== undefined ? `${tier} ` : ''}sub to ${subInfo.displayName}`
  }
  if (tier !== undefined) {
    highlight.tier = tier
  }
  message.highlight = highlight
  return message
}

/**
 * Map a community gift USERNOTICE ("X is gifting N subs") onto the model. The per-recipient
 * follow-up notices are deduplicated by the source, so this one line represents the whole batch.
 */
export function normalizeTwitchCommunitySub(
  sourceId: string,
  subInfo: ChatCommunitySubInfo,
  msg: TwitchUserNotice,
  options: NormalizeOptions = {}
): ChatMessage {
  const message = fromUserNotice(sourceId, msg, options)
  const tier = tierLabel(subInfo.plan)
  const highlight: Highlight = {
    kind: 'membership_gift',
    count: subInfo.count,
    headerText:
      `is gifting ${subInfo.count} ${tier !== undefined ? `${tier} ` : ''}` +
      `sub${subInfo.count === 1 ? '' : 's'} to the community`
  }
  if (tier !== undefined) {
    highlight.tier = tier
  }
  message.highlight = highlight
  return message
}

/**
 * A USERNOTICE with no user-typed body (raid, sub upgrade, pay-forward, sub-extend, bits-badge)
 * rendered as a system line: the real author is kept (for the log and moderation) while `text` — a
 * generated description naming who and what — is the visible body.
 */
export function normalizeTwitchNotice(
  sourceId: string,
  msg: TwitchUserNotice,
  text: string,
  options: NormalizeOptions = {}
): ChatMessage {
  const message = fromUserNotice(sourceId, msg, options)
  message.system = true
  message.fragments = [{ type: 'text', text }]
  return message
}

/**
 * A moderator/broadcaster announcement (`/announce`) as a system line: a marker plus the announcer's
 * name, then the announced message with native emotes preserved. The author is kept for the log.
 */
export function normalizeTwitchAnnouncement(
  sourceId: string,
  text: string,
  msg: TwitchUserNotice,
  options: NormalizeOptions = {}
): ChatMessage {
  const message = fromUserNotice(sourceId, msg, options)
  message.system = true
  message.fragments = [
    { type: 'text', text: `📣 ${message.author.displayName}: ` },
    ...toFragments(text, msg)
  ]
  return message
}

/**
 * Map a twurple ChatMessage onto the normalized model. `sourceId` identifies the column;
 * `options` carries the badge/avatar resolvers and the logged-in user (see {@link NormalizeOptions}).
 */
export function normalizeTwitchMessage(
  sourceId: string,
  text: string,
  msg: TwitchChatMessage,
  options: NormalizeOptions = {}
): ChatMessage {
  const message: ChatMessage = {
    id: msg.id,
    platform: 'twitch',
    channelId: sourceId,
    timestamp: msg.date.getTime(),
    author: toAuthor(msg.userInfo, options),
    // Cheermote parsing only applies to messages that actually carry bits — without that guard,
    // typing "Cheer100" in a plain message would render as a cheer.
    fragments: toFragments(text, msg, msg.bits > 0 ? options.cheermotes : undefined)
  }
  markPlatformTime(message, msg.tags)

  applyIdentity(message, msg.userInfo, options, false)

  const highlight = toHighlight(msg)
  if (highlight !== undefined) {
    message.highlight = highlight
  }

  // Channel-points highlight and custom-reward message are independent signals a message may carry.
  if (msg.isHighlight) {
    message.highlighted = true
  }
  if (msg.rewardId !== null) {
    const reward: { id: string; name?: string } = { id: msg.rewardId }
    const name = options.resolveReward?.(msg.rewardId)
    if (name !== undefined) {
      reward.name = name
    }
    message.reward = reward
  }

  const reply = buildReplyContext(msg)
  if (reply !== undefined) {
    message.reply = reply
  }

  return message
}
