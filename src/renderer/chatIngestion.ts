import { isHistoryMessage } from '@shared/model'
import type { AppSettings, AuthState, ChannelInfo, ChatEvent, ChatMessage } from '@shared/model'
import { type MessageHits, tagMessage } from '@renderer/chatEvents'
import {
  applyToBatch,
  closeBatch,
  hasReviewRows,
  type MessageBatch,
  type MessageMap,
  openBatch
} from '@renderer/chatState'
import { messageText } from '@renderer/highlights'
import { clearUnread, raiseUnread, type UnreadLevel } from '@renderer/unread'

/** What the shell knows when a batch arrives; none of it is modified. */
export interface IngestContext {
  readonly settings: AppSettings
  /** Channels a scrolled-up column is reading, which trim only at their higher ceiling. */
  readonly paused: ReadonlySet<string>
  readonly prevUnread: ReadonlyMap<string, UnreadLevel>
  readonly activeId: string | undefined
  readonly flaggedColumnId: string
  /** Whether the flagged-for-review view was showing before this batch. */
  readonly wasFlaggedVisible: boolean
  /**
   * `channel|author` for each author whose account-age flag has been raised in that chat, so their
   * later lines, which arrive already flagged, don't alert again.
   */
  readonly ageAlerted: ReadonlySet<string>
  /**
   * A replay of rows this renderer is refilling (main's backlog ring): rows, tags, the review-panel
   * latch and `ageAlerted` are restored, but nothing is counted, sounded, flashed or notified and
   * no tab level changes.
   */
  readonly suppressSideEffects?: boolean
}

/** One batch folded into the buffers, with every effect its committed changes call for. */
export interface IngestResult {
  /** The new buffers, or the previous object itself when no event applied. */
  readonly messages: MessageMap
  /** The new tab levels, or `prevUnread` itself when none was raised. */
  readonly unread: ReadonlyMap<string, UnreadLevel>
  /** Live messages that entered a buffer (feeds the status-bar msgs/sec counter). */
  readonly added: number
  /** Channels whose column should flash. */
  readonly flashed: ReadonlySet<string>
  /** Play the ping sound once for the batch. */
  readonly sound: boolean
  /**
   * OS-notification payload for the batch's last notifying change: a `★` highlight (rule notify
   * on) or a `⚑` moderation flag (moderation notify on). A line hitting both notifies as `⚑`.
   */
  readonly notify: { title: string; body: string } | undefined
  /** A row to review (held, or flagged for account age) entered or appeared in a buffer. */
  readonly latchReviewPanel: boolean
  /** `ageAlerted` after this batch, or the context's set itself when it did not change. */
  readonly ageAlerted: ReadonlySet<string>
  /** The latest auth snapshot in the batch, if any auth event arrived. */
  readonly auth: AuthState | undefined
}

type Notification = NonNullable<IngestResult['notify']>
type EventOf<K extends ChatEvent['kind']> = Extract<ChatEvent, { kind: K }>

const AGE_FLAG_TITLE = '⚑ New account flagged'
const NO_AGE_ALERTS: ReadonlySet<string> = new Set()

/** The batch's working state: the buffers being folded and the effects collected so far. */
interface Fold {
  readonly ctx: IngestContext
  readonly batch: MessageBatch
  /** False for a replay, which counts and alerts nothing. */
  readonly alerts: boolean
  /** Whether tab levels are tracked: the tabs layout, outside a replay. */
  readonly tabs: boolean
  readonly unread: Map<string, UnreadLevel>
  unreadChanged: boolean
  /** A flagged or held row arrived: raise the flagged view's tab once the batch is folded. */
  reviewTab: boolean
  latch: boolean
  added: number
  sound: boolean
  notify: Notification | undefined
  readonly flashed: Set<string>
  /** The context's set until the first change, then this batch's own copy. */
  ageAlerted: ReadonlySet<string>
  ownAgeAlerted: Set<string> | undefined
  auth: AuthState | undefined
}

/**
 * Fold a batch of chat events into the message buffers, in arrival order, and derive every effect
 * from the rows that actually changed, so nothing alerts for a row that isn't on screen:
 *
 * - A new message that enters a buffer is tagged (highlight, watchlist); a live one is counted and
 *   alerts for its hits. A line that arrives already flagged for account age alerts once per author
 *   and chat (`ageAlerted`). History (a fetched backlog, the opening snapshot) is never counted,
 *   sounded, flashed or notified, and raises a tab only when it is held for review.
 * - An `authorFlag` that marks at least one buffered row alerts like a watchlist hit and records
 *   the author; one that marks none has no effect and records nothing, so that author's next live
 *   flagged line raises the alert instead.
 * - A replacement that newly holds a row for review, buffered or not, raises the chat's tab and the
 *   flagged view's tab, silently, like a held message.
 * - Any row that becomes held or age-flagged latches the review panel, replay included.
 * - Clearing an author's flags alerts nothing, and lowers the flagged view's tab once no row is
 *   left to review in any chat. The panel stays latched, so it doesn't vanish under the moderator.
 * - A `fragments` refresh changes how rows already shown render and has no other effect: no row is
 *   tagged against the rules, counted, alerted for or added, and no tab or latch changes.
 *
 * The result does not depend on where in the batch a review item sits: the flagged view's tab is
 * raised after the fold, when the view was showing or this batch latched it. While account-age
 * flagging is off `ageAlerted` is empty and nothing is recorded; a `channels` event drops the
 * entries of removed chats.
 *
 * `events` must already be filtered for re-sent ids (`SeenMessageIds`). Messages are tagged in
 * place; `prev` and everything in `ctx` are left as they were. The function has no side effects of
 * its own: the caller commits the result once and then plays the sound, flash and notification.
 *
 * Args:
 *   prev: The per-channel buffers before the batch.
 *   events: The batch, in arrival order.
 *   ctx: Settings and the shell state the effects depend on.
 */
export function ingestChatBatch(
  prev: MessageMap,
  events: readonly ChatEvent[],
  ctx: IngestContext
): IngestResult {
  const fold = openFold(prev, ctx)
  for (const event of events) {
    applyEvent(fold, event)
  }
  if (fold.reviewTab && (ctx.wasFlaggedVisible || fold.latch)) {
    raiseTab(fold, ctx.flaggedColumnId, 'alert')
  }
  const messages = closeBatch(fold.batch, ctx.settings.bufferSize, ctx.paused)
  const unread = fold.unreadChanged ? fold.unread : ctx.prevUnread
  const reviewed =
    events.some((event) => event.kind === 'authorFlagsCleared') && !hasReviewRows(messages)
  return {
    messages,
    unread: reviewed ? clearUnread(unread, ctx.flaggedColumnId) : unread,
    added: fold.added,
    flashed: fold.flashed,
    sound: fold.sound,
    notify: fold.notify,
    latchReviewPanel: fold.latch,
    ageAlerted: fold.ageAlerted,
    auth: fold.auth
  }
}

function openFold(prev: MessageMap, ctx: IngestContext): Fold {
  const alerts = ctx.suppressSideEffects !== true
  const flagging = ctx.settings.accountAge.enabled
  return {
    ctx,
    batch: openBatch(prev),
    alerts,
    tabs: alerts && ctx.settings.layout === 'tabs',
    unread: new Map(ctx.prevUnread),
    unreadChanged: false,
    reviewTab: false,
    latch: false,
    added: 0,
    sound: false,
    notify: undefined,
    flashed: new Set(),
    ageAlerted: flagging || ctx.ageAlerted.size === 0 ? ctx.ageAlerted : NO_AGE_ALERTS,
    ownAgeAlerted: undefined,
    auth: undefined
  }
}

function applyEvent(fold: Fold, event: ChatEvent): void {
  switch (event.kind) {
    case 'message':
      ingestMessage(fold, event)
      return
    case 'replace':
      ingestReplacement(fold, event)
      return
    case 'authorFlag':
      ingestAuthorFlag(fold, event)
      return
    case 'channels':
      applyToBatch(fold.batch, event)
      forgetRemovedChats(fold, event.channels)
      return
    case 'auth':
      fold.auth = event.auth
      return
    default:
      applyToBatch(fold.batch, event)
  }
}

function ingestMessage(fold: Fold, event: EventOf<'message'>): void {
  const { channelId, message } = event
  const hits = tagMessage(message, fold.ctx.settings)
  const change = applyToBatch(fold.batch, event)
  if (change.kind !== 'inserted') {
    return
  }
  noteReviewRow(fold, change.row, undefined)
  const history = isHistoryMessage(message)
  if (!history) {
    alertLiveMessage(fold, event, hits)
  }
  // History was there before this session: like sound and notifications, it raises no tab, except
  // a held item, which still waits on a moderator.
  if (history && message.held === undefined) {
    return
  }
  // A highlight alerts the chat's own tab; only a flagged or held row also alerts the flagged view.
  const review = message.flagged === true || message.held !== undefined
  raiseTab(fold, channelId, review || message.ping !== undefined ? 'alert' : 'activity')
  fold.reviewTab ||= review
}

/** Count a live message that entered a buffer and collect the alerts its hits ask for. */
function alertLiveMessage(fold: Fold, event: EventOf<'message'>, hits: MessageHits): void {
  const { channelId, message } = event
  const reason = message.flagReason
  const ageAlertOwed = reason !== undefined && recordAgeAlert(fold, channelId, message.author.id)
  if (!fold.alerts) {
    return
  }
  fold.added += 1
  const { highlight } = hits
  if (highlight !== undefined) {
    if (highlight.flash) {
      fold.flashed.add(channelId)
    }
    fold.sound ||= highlight.sound
    if (highlight.notify) {
      fold.notify = { title: `★ ${message.author.displayName}`, body: messageText(message) }
    }
  }
  if (ageAlertOwed) {
    moderationAlert(fold, channelId, { title: AGE_FLAG_TITLE, body: reason })
  }
  if (hits.watchlist) {
    const title = `⚑ ${message.author.displayName}`
    moderationAlert(fold, channelId, { title, body: messageText(message) })
  }
}

function ingestReplacement(fold: Fold, event: EventOf<'replace'>): void {
  // A replacement is tagged like a new message so the row keeps its highlight and watchlist flag,
  // but it is a row already shown (or one being surfaced for review): it is never counted and
  // never sounds, flashes or notifies.
  tagMessage(event.message, fold.ctx.settings)
  const change = applyToBatch(fold.batch, event)
  if (change.kind !== 'inserted' && change.kind !== 'replaced') {
    return
  }
  const before = change.kind === 'replaced' ? change.before : undefined
  if (noteReviewRow(fold, change.row, before)) {
    raiseTab(fold, event.channelId, 'alert')
    fold.reviewTab = true
  }
}

function ingestAuthorFlag(fold: Fold, event: EventOf<'authorFlag'>): void {
  if (applyToBatch(fold.batch, event).kind !== 'flagged') {
    return
  }
  fold.latch = true
  recordAgeAlert(fold, event.channelId, event.authorId)
  raiseTab(fold, event.channelId, 'alert')
  fold.reviewTab = true
  if (fold.alerts) {
    moderationAlert(fold, event.channelId, { title: AGE_FLAG_TITLE, body: event.reason })
  }
}

/**
 * Latch the review panel when `row` is held or age-flagged and `before`, the row it replaced, was
 * not. Returns whether the row is newly held for review.
 */
function noteReviewRow(fold: Fold, row: ChatMessage, before: ChatMessage | undefined): boolean {
  const newlyHeld = row.held !== undefined && before?.held === undefined
  const newlyAgeFlagged = row.flagReason !== undefined && before?.flagReason === undefined
  fold.latch ||= newlyHeld || newlyAgeFlagged
  return newlyHeld
}

/** Flash the chat and follow the moderation sound and notify settings. */
function moderationAlert(fold: Fold, channelId: string, notification: Notification): void {
  const { moderation } = fold.ctx.settings
  fold.flashed.add(channelId)
  fold.sound ||= moderation.sound
  if (moderation.notify) {
    fold.notify = notification
  }
}

/** Raise a tab's level, unless it is the active tab or tab levels aren't tracked. */
function raiseTab(fold: Fold, id: string, level: UnreadLevel): void {
  if (!fold.tabs || id === fold.ctx.activeId) {
    return
  }
  fold.unreadChanged = raiseUnread(fold.unread, id, level) || fold.unreadChanged
}

/**
 * Whether the author's age flag has not been raised in this chat yet. Records it as raised, except
 * while account-age flagging is off, when nothing is kept.
 */
function recordAgeAlert(fold: Fold, channelId: string, authorId: string): boolean {
  const key = `${channelId}|${authorId}`
  if (fold.ageAlerted.has(key)) {
    return false
  }
  if (fold.ctx.settings.accountAge.enabled) {
    ownAgeAlerted(fold).add(key)
  }
  return true
}

function ownAgeAlerted(fold: Fold): Set<string> {
  if (fold.ownAgeAlerted === undefined) {
    fold.ownAgeAlerted = new Set(fold.ageAlerted)
    fold.ageAlerted = fold.ownAgeAlerted
  }
  return fold.ownAgeAlerted
}

/** Drop the age-alert entries of chats that are no longer open. */
function forgetRemovedChats(fold: Fold, channels: readonly ChannelInfo[]): void {
  const open = channels.map((channel) => `${channel.id}|`)
  const stale = [...fold.ageAlerted].filter((key) => !open.some((prefix) => key.startsWith(prefix)))
  if (stale.length === 0) {
    return
  }
  const own = ownAgeAlerted(fold)
  for (const key of stale) {
    own.delete(key)
  }
}
