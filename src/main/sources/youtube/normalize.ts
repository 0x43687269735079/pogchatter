import type {
  Author,
  Badge,
  ChatMessage,
  ClearTarget,
  Fragment,
  HeldReview,
  Highlight,
  ModerationCount,
  ReplyContext,
  UserActivityEntry,
  UserModerationActivity
} from '@shared/model'
import { authorNameKey } from '@shared/identity'
import { parseHeldActions } from '@main/sources/youtube/liveChatActions'

// Minimal shapes of the raw InnerTube live-chat renderers we consume. Parsing the
// raw JSON (rather than youtubei.js's typed LiveChat) keeps one unexpected action
// type (merch shelves, engagement panels, ...) from breaking the whole batch.
interface RawThumb {
  url?: string
  width?: number
}
interface RawThumbs {
  thumbnails?: RawThumb[]
}
interface RawEmoji {
  emojiId?: string
  image?: RawThumbs
  isCustomEmoji?: boolean
  shortcuts?: string[]
}
interface RawRun {
  text?: string
  emoji?: RawEmoji
  /** Present on a link run; carries the real target (YouTube truncates the displayed `text`). */
  navigationEndpoint?: {
    urlEndpoint?: { url?: string }
    commandMetadata?: { webCommandMetadata?: { url?: string } }
  }
}
interface RawText {
  simpleText?: string
  runs?: RawRun[]
}
interface RawBadge {
  liveChatAuthorBadgeRenderer?: {
    customThumbnail?: RawThumbs
    icon?: { iconType?: string }
  }
}
interface RawRenderer {
  id?: string
  authorName?: RawText
  authorPhoto?: RawThumbs
  authorBadges?: RawBadge[]
  authorExternalChannelId?: string
  message?: RawText
  timestampUsec?: string
  purchaseAmountText?: RawText
  bodyBackgroundColor?: number
  backgroundColor?: number
  sticker?: RawThumbs
  headerSubtext?: RawText
  headerPrimaryText?: RawText
  /** On a `liveChatSponsorshipsHeaderRenderer` (gift purchase): the "Gifted N memberships" line. */
  primaryText?: RawText
  /** The "⋮" menu token; opens the per-message action menu (report/block/moderation). */
  contextMenuEndpoint?: { liveChatItemContextMenuEndpoint?: { params?: string } }
  /** On a `liveChatAutoModMessageRenderer`: the wrapped message held for review. */
  autoModeratedItem?: RawItem
  /** On a held renderer: YouTube's Show/Hide review buttons (raw JSON). */
  moderationButtons?: unknown
  /** On a `liveChatAutoModMessageRenderer`: the "held for review" explanatory line. */
  headerText?: RawText
  /** On a replaced message that was hidden ("Message … hidden by @mod") — present = deleted state. */
  deletedStateMessage?: RawText
  /**
   * On a reply to a Super Chat, a chip whose tap opens the donation's reply thread and whose title
   * is the donor's handle — the only marker that ties a reply back to the donation it answers.
   */
  beforeContentButtons?: RawBeforeContentButton[]
}
interface RawBeforeContentButton {
  buttonViewModel?: {
    title?: string
    onTap?: {
      innertubeCommand?: {
        showEngagementPanelEndpoint?: {
          identifier?: { tag?: string }
          /** The token that opens this donation's reply-thread panel via get_panel. */
          globalConfiguration?: { params?: string }
        }
      }
    }
  }
}
interface RawItem {
  liveChatTextMessageRenderer?: RawRenderer
  liveChatPaidMessageRenderer?: RawRenderer
  liveChatPaidStickerRenderer?: RawRenderer
  liveChatMembershipItemRenderer?: RawRenderer
  liveChatAutoModMessageRenderer?: RawRenderer
  /** "X gifted N memberships" — author + `primaryText` live in the nested header renderer. */
  liveChatSponsorshipsGiftPurchaseAnnouncementRenderer?: {
    id?: string
    timestampUsec?: string
    authorExternalChannelId?: string
    header?: { liveChatSponsorshipsHeaderRenderer?: RawRenderer }
  }
  /** "X was gifted a membership by Y" — a top-level author + `message`. */
  liveChatSponsorshipsGiftRedemptionAnnouncementRenderer?: RawRenderer
  /** "Slow mode is on", "Members-only mode is on", … — a YouTube-authored mode notice. */
  liveChatModeChangeMessageRenderer?: {
    id?: string
    timestampUsec?: string
    text?: RawText
    subtext?: RawText
  }
  /**
   * "@user was timed out by @mod for 60 seconds.", "@user was hidden by @mod.", "@user was unhidden
   * by @mod." — YouTube's moderation-activity notice, delivered to moderators on the moderator
   * continuation for the user-scoped actions (timeout / hide-user / unhide-user). Both the target and
   * the acting moderator are handle-only runs inside `message` (no channel id); the timeout duration
   * is text inside those runs too, so rendering them verbatim covers every duration. See
   * {@link moderationNotice}. (Single-message hide uses a different shape — see the replace path.)
   */
  liveChatModerationMessageRenderer?: { id?: string; timestampUsec?: string; message?: RawText }
}
export interface RawAction {
  addChatItemAction?: { item?: RawItem }
  // YouTube deletes a message two ways: mark-as-deleted (leaves a "deleted" placeholder) and
  // remove (drops it entirely); each has a single-item and a by-author (ban) form. All map to a
  // clear so the message is struck through / removed and captured by the chat log.
  markChatItemAsDeletedAction?: { targetItemId?: string }
  markChatItemsByAuthorAsDeletedAction?: { externalChannelId?: string }
  removeChatItemAction?: { targetItemId?: string }
  removeChatItemByAuthorAction?: { externalChannelId?: string }
  replayChatItemAction?: { actions?: RawAction[] }
  // Replace a message in place (held → approved text, or → a hidden deleted-state placeholder); the
  // replacement renderer carries the same id as the target.
  replaceChatItemAction?: { targetItemId?: string; replacementItem?: RawItem }
}

function pickThumb(thumbs: RawThumbs | undefined): string {
  const list = thumbs?.thumbnails
  if (list === undefined || list.length === 0) {
    return ''
  }
  let best = list[0]
  for (const thumb of list) {
    if (best === undefined || (thumb.width ?? 0) > (best.width ?? 0)) {
      best = thumb
    }
  }
  return best?.url ?? ''
}

function textToString(text: RawText | undefined): string {
  if (text === undefined) {
    return ''
  }
  if (text.simpleText !== undefined) {
    return text.simpleText
  }
  return (text.runs ?? []).map((run) => run.text ?? '').join('')
}

function argbToHex(argb: number | undefined): string | undefined {
  if (argb === undefined || argb === 0) {
    return undefined
  }
  return `#${(argb & 0xffffff).toString(16).padStart(6, '0')}`
}

/**
 * YouTube's send time (`timestampUsec`, epoch microseconds) as a number, or undefined when the
 * renderer carries none or it does not parse to a positive number.
 */
export function platformUsec(usec: unknown): number | undefined {
  if (typeof usec !== 'string' && typeof usec !== 'number') {
    return undefined
  }
  const value = Number(usec)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * A message's time fields from the renderer's `timestampUsec`: YouTube's own time, marked as such,
 * or the local clock (unmarked) when YouTube sent none.
 */
function timeFields(
  usec: string | undefined
): Pick<ChatMessage, 'timestamp' | 'platformTimestamp'> {
  const value = platformUsec(usec)
  return value === undefined
    ? { timestamp: Date.now() }
    : { timestamp: Math.floor(value / 1000), platformTimestamp: true }
}

/**
 * A message's id fields: YouTube's own id, or — when the renderer has none, or an empty one — the
 * id built from its content by `build`, marked as such.
 */
function idFields(
  id: string | undefined,
  build: () => string
): Pick<ChatMessage, 'id' | 'syntheticId'> {
  return id === undefined || id === '' ? { id: build(), syntheticId: true } : { id }
}

/** Deterministic 32-bit string hash (djb2), as hex — for deriving a stable id from message content. */
function hashString(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  }
  return (hash >>> 0).toString(16)
}

/**
 * A stable id for a chat item that arrived without one (rare ticker/system items). It must be
 * identical across re-sends so the renderer's id-based dedup catches a repeat, yet differ between
 * distinct items — so it folds in the raw timestamp, the author, and a hash of the message text.
 * It never uses {@link timeFields}'s Date.now() fallback, which would make each re-send look new
 * and reintroduce the duplicate rows dedup is meant to prevent.
 */
function fallbackId(sourceId: string, renderer: RawRenderer): string {
  const usec = renderer.timestampUsec ?? '0'
  const author = renderer.authorExternalChannelId ?? ''
  return `${sourceId}-${usec}-${author}-${hashString(textToString(renderer.message))}`
}

/**
 * A stable id for an id-less synthetic event (gift purchase, mode change). Like {@link fallbackId} it
 * folds in the event kind, the raw timestamp, the author, and a hash of the visible text — so two
 * distinct id-less events of the same kind don't collapse to a shared `…:0` id and get deduped away
 * (and it never uses {@link timeFields}'s Date.now() fallback, which would make every re-send look
 * new).
 */
function syntheticId(
  sourceId: string,
  kind: string,
  usec: string | undefined,
  author: string,
  text: string
): string {
  return `${sourceId}-${kind}-${usec ?? '0'}-${author}-${hashString(text)}`
}

/**
 * The full URL behind a link run. YouTube truncates a link's displayed `text` (e.g.
 * `https://example.com/very/long...`) and keeps the real target in the run's navigation endpoint,
 * wrapped in a `youtube.com/redirect?…&q=<encoded url>`. Unwrap the `q` param to the real URL so the
 * whole link is shown (Twitch already sends full links). Returns undefined for a non-link run.
 */
function runUrl(run: RawRun): string | undefined {
  const endpoint = run.navigationEndpoint
  const url = endpoint?.urlEndpoint?.url ?? endpoint?.commandMetadata?.webCommandMetadata?.url
  if (url === undefined || url === '') {
    return undefined
  }
  if (/^https?:\/\/(?:www\.)?youtube\.com\/redirect\?/.test(url)) {
    const q = url.match(/[?&]q=([^&]+)/)
    if (q?.[1] !== undefined) {
      try {
        return decodeURIComponent(q[1])
      } catch {
        // Fall through to the raw redirect URL if the q param isn't valid percent-encoding.
      }
    }
  }
  return url
}

function toFragments(message: RawText | undefined): Fragment[] {
  const runs = message?.runs
  if (runs === undefined || runs.length === 0) {
    const text = message?.simpleText
    return text !== undefined && text !== '' ? [{ type: 'text', text }] : []
  }
  const fragments: Fragment[] = []
  for (const run of runs) {
    const emoji = run.emoji
    // A proprietary YouTube emoji (the `:face-blue-smiling:` set, or a channel's member emojis)
    // renders as an image and has a channel-id/hash `emojiId` (so it contains `/`); a standard
    // unicode emoji's `emojiId` is the character itself. Render the former as an emote image.
    const hasImage = (emoji?.image?.thumbnails?.length ?? 0) > 0
    const proprietary = emoji?.emojiId?.includes('/') === true || emoji?.isCustomEmoji === true
    if (emoji !== undefined && hasImage && proprietary) {
      fragments.push({
        type: 'emote',
        code: emoji.shortcuts?.[0] ?? run.text ?? emoji.emojiId ?? '',
        url: pickThumb(emoji.image),
        provider: 'youtube',
        zeroWidth: false,
        animated: false
      })
    } else if (emoji !== undefined) {
      // Standard emoji (or a custom one missing an image) carry their unicode in `emojiId`,
      // not `text` — emit it as text so the system emoji font renders it.
      const text = run.text ?? emoji.emojiId ?? emoji.shortcuts?.[0] ?? ''
      if (text !== '') {
        fragments.push({ type: 'text', text })
      }
    } else if (run.text !== undefined) {
      // A link run shows YouTube's truncated text; substitute the full URL so the whole link is read.
      fragments.push({ type: 'text', text: runUrl(run) ?? run.text })
    }
  }
  return fragments
}

// `idOverride` carries a stable channel id that lives outside `renderer` — e.g. a gift purchase
// keeps the gifter's id on the outer announcement renderer, not the nested header passed here.
function toAuthor(renderer: RawRenderer, idOverride?: string): Author {
  const badges: Badge[] = []
  const roles = { broadcaster: false, moderator: false, member: false, verified: false }
  for (const badge of renderer.authorBadges ?? []) {
    const inner = badge.liveChatAuthorBadgeRenderer
    if (inner === undefined) {
      continue
    }
    if (inner.customThumbnail !== undefined) {
      roles.member = true
      badges.push({ type: 'member', label: 'Member', imageUrl: pickThumb(inner.customThumbnail) })
    } else if (inner.icon?.iconType === 'OWNER') {
      roles.broadcaster = true
      badges.push({ type: 'broadcaster', label: 'Owner' })
    } else if (inner.icon?.iconType === 'MODERATOR') {
      roles.moderator = true
      badges.push({ type: 'moderator', label: 'Moderator' })
    } else if (inner.icon?.iconType === 'VERIFIED') {
      roles.verified = true
      badges.push({ type: 'verified', label: 'Verified' })
    }
  }
  const name = textToString(renderer.authorName) || 'Unknown'
  const author: Author = {
    // Without YouTube's channel id the author is grouped by name, under a key that can never pass
    // for an account id (a display name may look like one).
    id: idOverride ?? renderer.authorExternalChannelId ?? authorNameKey(name),
    name,
    displayName: name,
    badges,
    roles
  }
  const avatar = pickThumb(renderer.authorPhoto)
  if (avatar !== '') {
    author.avatarUrl = avatar
  }
  return author
}

/** The engagement-panel tag YouTube gives a Super Chat's reply thread. */
const REPLY_THREAD_TAG = 'PAreply_thread'

/**
 * If this message is a reply to a Super Chat, surface it as a reply so the row shows it threads off
 * that donation. A reply arrives in the normal poll as an ordinary text message carrying a
 * "before content" chip that opens the donation's reply thread; the chip's title is the donor's
 * handle. The donation's own text isn't included inline, so only the author is known here.
 */
function donationReply(renderer: RawRenderer): ReplyContext | undefined {
  for (const button of renderer.beforeContentButtons ?? []) {
    const vm = button.buttonViewModel
    const endpoint = vm?.onTap?.innertubeCommand?.showEngagementPanelEndpoint
    if (
      endpoint?.identifier?.tag === REPLY_THREAD_TAG &&
      vm?.title !== undefined &&
      vm.title !== ''
    ) {
      const reply: ReplyContext = { parentId: '', parentAuthor: vm.title, parentText: '' }
      const token = endpoint.globalConfiguration?.params
      if (token !== undefined && token !== '') {
        reply.threadToken = token
      }
      return reply
    }
  }
  return undefined
}

function baseMessage(sourceId: string, renderer: RawRenderer): ChatMessage {
  const message: ChatMessage = {
    ...idFields(renderer.id, () => fallbackId(sourceId, renderer)),
    platform: 'youtube',
    channelId: sourceId,
    ...timeFields(renderer.timestampUsec),
    author: toAuthor(renderer),
    fragments: toFragments(renderer.message)
  }
  const menuToken = renderer.contextMenuEndpoint?.liveChatItemContextMenuEndpoint?.params
  if (menuToken !== undefined && menuToken !== '') {
    message.menuToken = menuToken
  }
  // A replaced message YouTube has hidden carries a "Message … hidden by @mod" deletedStateMessage;
  // render it like any moderator-deleted line (dimmed/struck, or hidden per the reveal setting).
  if (renderer.deletedStateMessage !== undefined) {
    message.deleted = true
  }
  // A message held for review carries a headerText. It arrives wrapped in a
  // liveChatAutoModMessageRenderer when freshly held (handled by heldMessage), but in the Live view
  // and the standing backlog it comes as an ordinary renderer bearing that same header — so detect
  // it here, by the header, for that shape.
  const held = buildHeld(renderer)
  if (held !== undefined) {
    message.held = held
  }
  const reply = donationReply(renderer)
  if (reply !== undefined) {
    message.reply = reply
  }
  return message
}

/**
 * The held-for-review state on a message renderer, or undefined if it isn't held. YouTube marks a
 * held message with a headerText ("This message is held for review.") plus its Show/Hide review
 * buttons and per-author moderation buttons. It reaches us two ways — wrapped in a
 * liveChatAutoModMessageRenderer when freshly held, or, in the Live view and the standing backlog, as
 * an ordinary renderer carrying that same header — and the header is the signal common to both.
 */
function buildHeld(renderer: RawRenderer): HeldReview | undefined {
  const header = textToString(renderer.headerText)
  if (header === '') {
    return undefined
  }
  return { actions: parseHeldActions(renderer), headerText: header }
}

/**
 * A YouTube automod "held for review" message (`liveChatAutoModMessageRenderer`). YouTube delivers
 * these only to moderators/the broadcaster: the visible message (author + text) is the wrapped
 * `autoModeratedItem`, while the outer renderer carries the review header, the inline approve/remove
 * buttons, the per-author moderation menu, and the id the held item is later approved/removed under.
 */
function heldMessage(sourceId: string, outer: RawRenderer): ChatMessage {
  const inner = outer.autoModeratedItem
  const innerRenderer =
    inner?.liveChatTextMessageRenderer ??
    inner?.liveChatPaidMessageRenderer ??
    inner?.liveChatMembershipItemRenderer
  // Build the visible row from the wrapped item (author + text), falling back to the outer renderer
  // if YouTube ever omits the inner one.
  const message = baseMessage(sourceId, innerRenderer ?? outer)
  // The held container owns the id — a later replaceChatItemAction (approve → text, or hide →
  // deleted state) targets it. The wrapped item carries the same id in practice; prefer the outer
  // one explicitly. The ⋮ menu token comes from the wrapped item (baseMessage already set it); the
  // held renderer has no top-level context menu of its own.
  if (outer.id !== undefined && outer.id !== '') {
    message.id = outer.id
    delete message.syntheticId
  }
  // The autoMod wrapper is always held; its header/buttons live on the outer renderer (the inner
  // item only supplied the visible text above, so baseMessage didn't see them).
  message.held = buildHeld(outer) ?? { actions: parseHeldActions(outer) }
  return message
}

function applyAmount(
  message: ChatMessage,
  highlight: Highlight,
  color: number | undefined
): ChatMessage {
  const hex = argbToHex(color)
  if (hex !== undefined) {
    highlight.color = hex
  }
  message.highlight = highlight
  return message
}

/** Expand one raw chat action into normalized new messages, in-place replacements, and clears. */
export function normalizeAction(
  sourceId: string,
  action: RawAction
): { messages: ChatMessage[]; replacements: ChatMessage[]; clears: ClearTarget[] } {
  const messages: ChatMessage[] = []
  const replacements: ChatMessage[] = []
  const clears: ClearTarget[] = []
  collect(sourceId, action, messages, replacements, clears)
  return { messages, replacements, clears }
}

// The action types collect() consumes — must mirror RawAction. Anything else at an action's top
// level is an unknown type (skipped, but worth surfacing as a parse-health signal).
const KNOWN_ACTION_KEYS = new Set([
  'addChatItemAction',
  'markChatItemAsDeletedAction',
  'markChatItemsByAuthorAsDeletedAction',
  'removeChatItemAction',
  'removeChatItemByAuthorAction',
  'replayChatItemAction',
  'replaceChatItemAction'
])
// Metadata that rides alongside an action key on the same object without being an action type.
const ACTION_METADATA_KEYS = new Set(['clickTrackingParams'])
// Actions we recognize and deliberately skip — they carry no chat content. Classified so they
// don't trip the parse-health warning: `liveChatReportModerationStateCommand` accompanies a
// moderator's own actions to sync the report/hold state; `toggleLiveChatModerationActivityCommand`
// and `liveChatAddToToastAction` arrive once when the "Moderation activity" stream is entered (the
// mode acknowledgement + its "Moderation activity on" toast) — neither is a chat item.
const IGNORED_ACTION_KEYS = new Set([
  'liveChatReportModerationStateCommand',
  'toggleLiveChatModerationActivityCommand',
  'liveChatAddToToastAction'
])
// The item renderers collect() consumes from an addChatItemAction — must mirror RawItem.
const KNOWN_ITEM_KEYS = new Set([
  'liveChatTextMessageRenderer',
  'liveChatPaidMessageRenderer',
  'liveChatPaidStickerRenderer',
  'liveChatMembershipItemRenderer',
  'liveChatAutoModMessageRenderer',
  'liveChatSponsorshipsGiftPurchaseAnnouncementRenderer',
  'liveChatSponsorshipsGiftRedemptionAnnouncementRenderer',
  'liveChatModeChangeMessageRenderer',
  'liveChatModerationMessageRenderer'
])
// Item renderers we recognize and deliberately don't render — informational, not chat content.
// Classified here so they don't trip the parse-health warning (seen in the field: the
// "welcome to live chat" engagement banner arrives on nearly every chat open).
const IGNORED_ITEM_KEYS = new Set([
  'liveChatViewerEngagementMessageRenderer',
  'liveChatPlaceholderItemRenderer'
])

/**
 * The top-level action/renderer type keys of `action` that {@link normalizeAction} does not
 * recognize (and therefore skips), or `[]` for a fully-understood action. Returns key names only —
 * never content — so a caller can log them as a parse-health signal when YouTube's shapes drift.
 */
export function unknownActionKeys(action: RawAction): string[] {
  const unknown: string[] = []
  collectUnknownKeys(action, unknown)
  return unknown
}

function reportUnknownItemKeys(item: RawItem | undefined, out: string[]): void {
  for (const itemKey of Object.keys(item ?? {})) {
    if (!KNOWN_ITEM_KEYS.has(itemKey) && !IGNORED_ITEM_KEYS.has(itemKey)) {
      out.push(itemKey)
    }
  }
}

function collectUnknownKeys(action: RawAction, out: string[]): void {
  for (const key of Object.keys(action)) {
    if (ACTION_METADATA_KEYS.has(key) || IGNORED_ACTION_KEYS.has(key)) {
      continue
    }
    if (!KNOWN_ACTION_KEYS.has(key)) {
      out.push(key)
    } else if (key === 'replayChatItemAction') {
      for (const inner of action.replayChatItemAction?.actions ?? []) {
        collectUnknownKeys(inner, out)
      }
    } else if (key === 'addChatItemAction') {
      reportUnknownItemKeys(action.addChatItemAction?.item, out)
    } else if (key === 'replaceChatItemAction') {
      reportUnknownItemKeys(action.replaceChatItemAction?.replacementItem, out)
    }
  }
}

function collect(
  sourceId: string,
  action: RawAction,
  messages: ChatMessage[],
  replacements: ChatMessage[],
  clears: ClearTarget[]
): void {
  if (action.replayChatItemAction !== undefined) {
    for (const inner of action.replayChatItemAction.actions ?? []) {
      collect(sourceId, inner, messages, replacements, clears)
    }
    return
  }
  if (action.replaceChatItemAction !== undefined) {
    const target = action.replaceChatItemAction.targetItemId
    const item = action.replaceChatItemAction.replacementItem
    if (target !== undefined && item !== undefined) {
      // Normalize the replacement through the same item dispatch, then key it to the target id so it
      // updates that row in place (held → approved text, or → a hidden deleted-state placeholder).
      const replaced: ChatMessage[] = []
      collect(sourceId, { addChatItemAction: { item } }, replaced, [], clears)
      for (const replacement of replaced) {
        // The target id is YouTube's own, whatever id the replacement renderer carried or lacked.
        replacement.id = target
        delete replacement.syntheticId
        replacements.push(replacement)
      }
      const notice = hideNotice(sourceId, item, target)
      if (notice !== undefined) {
        messages.push(notice)
      }
    }
    return
  }
  const deletedId =
    action.markChatItemAsDeletedAction?.targetItemId ?? action.removeChatItemAction?.targetItemId
  if (deletedId !== undefined) {
    clears.push({ messageId: deletedId })
    return
  }
  const bannedAuthor =
    action.markChatItemsByAuthorAsDeletedAction?.externalChannelId ??
    action.removeChatItemByAuthorAction?.externalChannelId
  if (bannedAuthor !== undefined) {
    clears.push({ userId: bannedAuthor })
    return
  }
  const item = action.addChatItemAction?.item
  if (item === undefined) {
    return
  }
  if (item.liveChatTextMessageRenderer !== undefined) {
    messages.push(baseMessage(sourceId, item.liveChatTextMessageRenderer))
  } else if (item.liveChatPaidMessageRenderer !== undefined) {
    const renderer = item.liveChatPaidMessageRenderer
    messages.push(
      applyAmount(
        baseMessage(sourceId, renderer),
        { kind: 'superchat', displayAmount: textToString(renderer.purchaseAmountText) },
        renderer.bodyBackgroundColor
      )
    )
  } else if (item.liveChatPaidStickerRenderer !== undefined) {
    const renderer = item.liveChatPaidStickerRenderer
    const message = baseMessage(sourceId, renderer)
    const url = pickThumb(renderer.sticker)
    if (url !== '') {
      message.fragments = [
        {
          type: 'emote',
          code: 'sticker',
          url,
          provider: 'youtube',
          zeroWidth: false,
          animated: false
        }
      ]
    }
    messages.push(
      applyAmount(
        message,
        { kind: 'supersticker', displayAmount: textToString(renderer.purchaseAmountText) },
        renderer.backgroundColor
      )
    )
  } else if (item.liveChatAutoModMessageRenderer !== undefined) {
    messages.push(heldMessage(sourceId, item.liveChatAutoModMessageRenderer))
  } else if (item.liveChatMembershipItemRenderer !== undefined) {
    const renderer = item.liveChatMembershipItemRenderer
    // baseMessage keeps the member's own milestone-chat text (renderer.message) as fragments; the
    // milestone/welcome line goes on the highlight. headerPrimaryText is the milestone ("Member for
    // 6 months"); headerSubtext is the new-member welcome / level. Prefer the milestone when present.
    // Not a system line: the member is a real author, so the card takes review markers and opens
    // the user card. What must leave cards out tests for them (isYouTubeMembershipCard).
    const message = baseMessage(sourceId, renderer)
    const highlight: Highlight = { kind: 'membership' }
    const milestone = textToString(renderer.headerPrimaryText)
    const header = milestone || textToString(renderer.headerSubtext)
    if (header !== '') {
      highlight.headerText = header
    }
    if (milestone !== '') {
      // headerPrimaryText only appears on a milestone ("Member for 6 months"), which an existing
      // member posts repeatedly — no money changes hands, so revenue accounting must not count it
      // as a new membership every time.
      highlight.notAPurchase = true
    }
    message.highlight = highlight
    messages.push(message)
  } else if (item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer !== undefined) {
    const renderer = item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer
    const header = renderer.header?.liveChatSponsorshipsHeaderRenderer
    if (header !== undefined) {
      const headerText = textToString(header.primaryText)
      const message: ChatMessage = {
        ...idFields(renderer.id, () =>
          syntheticId(
            sourceId,
            'gift',
            renderer.timestampUsec,
            renderer.authorExternalChannelId ?? '',
            headerText
          )
        ),
        platform: 'youtube',
        channelId: sourceId,
        ...timeFields(renderer.timestampUsec),
        // The gifter's stable channel id is on the outer renderer, not the nested header — carry it
        // so the log/UI key the gift to the actual channel, not the mutable display name.
        author: toAuthor(header, renderer.authorExternalChannelId),
        fragments: []
      }
      const highlight: Highlight = { kind: 'membership_gift' }
      if (headerText !== '') {
        highlight.headerText = headerText
      }
      // "Gifted 5 memberships" is one event but five subs; without the count the panel would report
      // it as a single gifted member. Twitch community gifts already carry a count — mirror that here.
      const gifted = giftCount(headerText)
      if (gifted !== undefined) {
        highlight.count = gifted
      }
      message.highlight = highlight
      messages.push(message)
    }
  } else if (item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer !== undefined) {
    const message = baseMessage(
      sourceId,
      item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer
    )
    // The "was gifted a membership by X" line is the whole content, so carry it on the header.
    const headerText = textToString(
      item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer.message
    )
    // The gifter's purchase was already announced by its own renderer, so this delivery to the
    // recipient must not be counted as a second membership.
    message.highlight =
      headerText !== ''
        ? { kind: 'membership', headerText, notAPurchase: true }
        : { kind: 'membership', notAPurchase: true }
    message.fragments = []
    messages.push(message)
  } else if (item.liveChatModeChangeMessageRenderer !== undefined) {
    messages.push(modeChangeMessage(sourceId, item.liveChatModeChangeMessageRenderer))
  } else if (item.liveChatModerationMessageRenderer !== undefined) {
    // Timeout / hide-user / unhide-user announce themselves here (the target's messages are struck
    // by a sibling markChatItemsByAuthorAsDeletedAction). Skip if the runs are empty, defensively.
    const notice = moderationNotice(sourceId, item.liveChatModerationMessageRenderer)
    if (notice !== undefined) {
      messages.push(notice)
    }
  }
}

/**
 * How many memberships a gift-purchase announcement covered, from its "Gifted N memberships" header —
 * `undefined` when no plain number is present. YouTube localizes the wording but the quantity is a
 * digit run, so the first integer is taken (grouping separators stripped); a wildly implausible value
 * is ignored so a mis-parse cannot invent a huge gift.
 */
function giftCount(headerText: string): number | undefined {
  const match = /(\d[\d,]*)/u.exec(headerText)
  if (match?.[1] === undefined) {
    return undefined
  }
  const count = Number.parseInt(match[1].replace(/,/gu, ''), 10)
  return Number.isInteger(count) && count > 0 && count <= 100_000 ? count : undefined
}

/** The YouTube-authored system identity carried by mode-change and moderation-activity notices. */
function youtubeAuthor(): Author {
  return {
    id: 'youtube',
    name: 'YouTube',
    displayName: 'YouTube',
    badges: [],
    roles: { broadcaster: false, moderator: false }
  }
}

/** A YouTube mode-change notice (slow mode, members-only, …) as a system line authored by YouTube. */
function modeChangeMessage(
  sourceId: string,
  renderer: { id?: string; timestampUsec?: string; text?: RawText; subtext?: RawText }
): ChatMessage {
  const text = textToString(renderer.text)
  const subtext = textToString(renderer.subtext)
  return {
    ...idFields(renderer.id, () =>
      syntheticId(sourceId, 'mode', renderer.timestampUsec, '', `${text} ${subtext}`)
    ),
    platform: 'youtube',
    channelId: sourceId,
    ...timeFields(renderer.timestampUsec),
    author: youtubeAuthor(),
    fragments: [{ type: 'text', text: subtext !== '' ? `${text} — ${subtext}` : text }],
    system: true
  }
}

/**
 * A YouTube moderation-activity notice ("@user was timed out by @mod for 60 seconds.", "@user was
 * hidden by @mod.", …) as a distinct moderation-accent system line authored by YouTube. The acting
 * moderator, the target, and the timeout duration all live in the runs, so every action and duration
 * flows through this one helper by rendering the runs verbatim — no per-action or per-duration code.
 * Also reused for the single-message hide, whose "hidden by @mod" wording lives in a `deletedStateMessage`
 * (see the replace path). Returns `undefined` when the runs carry no text, so an empty renderer skips.
 */
function moderationNotice(
  sourceId: string,
  renderer: { id?: string; timestampUsec?: string | undefined; message?: RawText }
): ChatMessage | undefined {
  const fragments = toFragments(renderer.message)
  if (fragments.length === 0) {
    return undefined
  }
  return {
    ...idFields(renderer.id, () =>
      syntheticId(sourceId, 'mod', renderer.timestampUsec, '', textToString(renderer.message))
    ),
    platform: 'youtube',
    channelId: sourceId,
    ...timeFields(renderer.timestampUsec),
    author: youtubeAuthor(),
    fragments,
    system: true,
    moderationNotice: true
  }
}

/**
 * The moderation notice for a single-message hide. YouTube emits no `liveChatModerationMessageRenderer`
 * for it — it just replaces the message with a `deletedStateMessage` naming the mod ("… hidden by
 * @mod.") — so synthesize the same notice from that wording, alongside the struck row, to flag it like
 * the other actions. The id is target-stable so YouTube's cross-poll re-sends of the replace dedup.
 * Returns undefined when the replacement isn't a hidden text message.
 */
function hideNotice(sourceId: string, item: RawItem, targetId: string): ChatMessage | undefined {
  const hidden = item.liveChatTextMessageRenderer
  if (hidden?.deletedStateMessage === undefined) {
    return undefined
  }
  const notice = moderationNotice(sourceId, {
    id: syntheticId(sourceId, 'modhide', hidden.timestampUsec, '', targetId),
    timestampUsec: hidden.timestampUsec,
    message: hidden.deletedStateMessage
  })
  if (notice !== undefined) {
    // YouTube sends no id for this notice: the one above is built here.
    notice.syntheticId = true
  }
  return notice
}

interface RawEngagementPanel {
  content?: {
    engagementPanelSectionListRenderer?: {
      content?: {
        sectionListRenderer?: {
          header?: { liveChatItemDisplayRenderer?: { item?: RawItem } }
          contents?: Array<{ liveChatItemDisplayListRenderer?: { items?: RawItem[] } }>
        }
      }
    }
  }
}

function pushItem(sourceId: string, item: RawItem | undefined, out: ChatMessage[]): void {
  if (item === undefined) {
    return
  }
  const { messages } = normalizeAction(sourceId, { addChatItemAction: { item } })
  out.push(...messages)
}

/**
 * A Super Chat reply thread from a get_panel response: the donation (the section header) followed by
 * its replies (the list items), oldest first. Each item is normalized like a live-chat item, so
 * highlights, emojis, timestamps and per-message menu tokens come through. Returns an empty list on
 * any shape drift, so a parser change can't crash the thread view.
 */
export function parseReplyThread(sourceId: string, data: unknown): ChatMessage[] {
  const section = (data as RawEngagementPanel | undefined)?.content
    ?.engagementPanelSectionListRenderer?.content?.sectionListRenderer
  const messages: ChatMessage[] = []
  pushItem(sourceId, section?.header?.liveChatItemDisplayRenderer?.item, messages)
  for (const block of section?.contents ?? []) {
    for (const item of block.liveChatItemDisplayListRenderer?.items ?? []) {
      pushItem(sourceId, item, messages)
    }
  }
  return messages
}

/** One `contents[]` entry of the channel-activity panel — a heading/plain message, the counts, or the history. */
interface RawActivityBlock {
  listItemViewModel?: { title?: { content?: string; styleRuns?: unknown[] } }
  liveChatChannelActivityReputationRenderer?: {
    factoids?: Array<{ factoidRenderer?: { value?: { simpleText?: string }; label?: RawText } }>
  }
  liveChatItemDisplayListRenderer?: { items?: RawItem[] }
}

/** The `get_panel` channel-activity response envelope. */
interface RawChannelActivity {
  content?: {
    engagementPanelSectionListRenderer?: {
      content?: { sectionListRenderer?: { contents?: RawActivityBlock[] } }
    }
  }
}

/**
 * A moderator's `get_panel` "channel activity" for one user: the moderation-count factoids (deleted /
 * timeout / hide, labels kept verbatim since YouTube pluralizes and localizes them), followed by the
 * user's message history (moderated/held items normalized with their deleted state; unmoderated ones
 * come as plain text). A `listItemViewModel` with `styleRuns` is a section heading; without them it's
 * a plain message. Returns undefined on shape drift or an empty panel, so the card degrades quietly.
 */
export function parseChannelActivity(
  sourceId: string,
  targetChannelId: string,
  data: unknown
): UserModerationActivity | undefined {
  const contents = (data as RawChannelActivity | undefined)?.content
    ?.engagementPanelSectionListRenderer?.content?.sectionListRenderer?.contents
  if (contents === undefined) {
    return undefined
  }
  const counts: ModerationCount[] = []
  const history: UserActivityEntry[] = []
  let countsTitle: string | undefined
  let historyTitle: string | undefined
  let lastHeading: string | undefined
  for (const block of contents) {
    const listItem = block.listItemViewModel
    if (listItem !== undefined) {
      const title = listItem.title?.content ?? ''
      // A bold heading labels the section that follows; a plain row is one of the user's messages.
      if (listItem.title?.styleRuns !== undefined) {
        lastHeading = title
      } else if (title !== '') {
        history.push({ kind: 'plain', text: title })
      }
      continue
    }
    const factoids = block.liveChatChannelActivityReputationRenderer?.factoids
    if (factoids !== undefined) {
      countsTitle = lastHeading
      for (const factoid of factoids) {
        const value = factoid.factoidRenderer?.value?.simpleText
        const label = textToString(factoid.factoidRenderer?.label)
        if (value !== undefined && label !== '') {
          counts.push({ label, value })
        }
      }
      continue
    }
    const items = block.liveChatItemDisplayListRenderer?.items
    if (items !== undefined) {
      historyTitle = lastHeading
      const messages: ChatMessage[] = []
      for (const item of items) {
        pushItem(sourceId, item, messages)
      }
      for (const message of messages) {
        // The panel is scoped to this one user, so every row is theirs — pin the id to the requested
        // channel even when a renderer omits authorExternalChannelId (else it falls back to the handle).
        message.author = { ...message.author, id: targetChannelId }
        history.push({ kind: 'message', message })
      }
    }
  }
  if (counts.length === 0 && history.length === 0) {
    return undefined
  }
  const activity: UserModerationActivity = { counts, history }
  if (countsTitle !== undefined) {
    activity.countsTitle = countsTitle
  }
  if (historyTitle !== undefined) {
    activity.historyTitle = historyTitle
  }
  return activity
}
