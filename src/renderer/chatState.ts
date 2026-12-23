import { DEFAULT_BUFFER_SIZE } from '@shared/model'
import type { ChannelInfo, ChatEvent, ChatMessage } from '@shared/model'
import { clearAuthorFlags, flagAuthorMessages } from '@shared/authorFlag'
import {
  markDeleted,
  mergeReplacement,
  refreshFragments,
  trimToCapacity
} from '@shared/retainedRows'

/** Per-channel buffer of messages, oldest first. */
export type MessageMap = Record<string, ChatMessage[]>

/**
 * Extra rows a paused channel (one a scrolled-up column is reading) may hold past `cap` before
 * trimming kicks in anyway, so scrollback isn't deleted out from under the reader but a left-open
 * column can't grow without bound.
 */
export const PAUSED_TRIM_HEADROOM = 1000

/**
 * Fold a batch of chat events into the per-channel message buffers, capping each channel at `cap`
 * messages (the configurable buffer size) so a long-running fast chat doesn't grow without bound.
 * Channels in `paused` (being read while scrolled up) trim only at a hard ceiling of
 * `cap + PAUSED_TRIM_HEADROOM`; flagged and held rows survive trimming (up to
 * `FLAGGED_RETENTION` beyond the limit) so they stay reviewable until a moderator sees them.
 * Deletion, replacement, fragment refreshes and trimming follow the rules main's replay ring uses
 * (`@shared/retainedRows`).
 *
 * Messages are deduplicated by id: YouTube re-sends recent chat items across polls (invalidation
 * mode), and a reader reconnect replays recent history — so the same item id can arrive more than
 * once. Appending it again would render a duplicate row and hand React two children with the same
 * `key` (which then mis-reconciles on the next update). Returns `prev` unchanged when nothing
 * applied, so the caller can skip a re-render.
 */
export function applyEventsToMessages(
  prev: MessageMap,
  events: ChatEvent[],
  cap: number = DEFAULT_BUFFER_SIZE,
  paused?: ReadonlySet<string>
): MessageMap {
  const batch = openBatch(prev)
  for (const event of events) {
    applyToBatch(batch, event)
  }
  return closeBatch(batch, cap, paused)
}

/**
 * One batch's working state between {@link openBatch} and {@link closeBatch}. Only this module
 * reads or writes its fields.
 */
export interface MessageBatch {
  readonly prev: MessageMap
  readonly next: MessageMap
  /** Channels that gained rows, trimmed once the batch is folded. */
  readonly touched: Set<string>
  /** Lazily-built per-channel id sets, so the dedup check is O(1) per message within the batch. */
  readonly idCache: Map<string, Set<string>>
  changed: boolean
}

/**
 * What one event did to the rows awaiting review or alerting, as {@link applyToBatch} reports it:
 * a row was `inserted` (a new message, or a held or hidden replacement of a row never buffered), a
 * buffered row was `replaced` by its merged copy, or an account-age flag `flagged` at least one
 * buffered row. Every other outcome is `none`: an event that adds, replaces or flags no row, such
 * as a re-sent id, a flag for an author with no row left to mark, a fragment refresh, a clear or a
 * channel list.
 */
export type RowChange =
  | { readonly kind: 'none' }
  | { readonly kind: 'inserted'; readonly row: ChatMessage }
  | { readonly kind: 'replaced'; readonly before: ChatMessage; readonly row: ChatMessage }
  | { readonly kind: 'flagged' }

const NO_ROW_CHANGE: RowChange = { kind: 'none' }

/** Start folding a batch of events into `prev`, which is never modified. */
export function openBatch(prev: MessageMap): MessageBatch {
  return { prev, next: { ...prev }, touched: new Set(), idCache: new Map(), changed: false }
}

/** Fold one event into the batch, in arrival order, and report what it did to the rows. */
export function applyToBatch(batch: MessageBatch, event: ChatEvent): RowChange {
  switch (event.kind) {
    case 'message':
      return addMessage(batch, event.channelId, event.message)
    case 'replace':
      return replaceMessage(batch, event.channelId, event.message)
    case 'fragments':
      refreshRows(batch, event)
      return NO_ROW_CHANGE
    case 'clear':
      clearMessages(batch, event)
      return NO_ROW_CHANGE
    case 'authorUpdate':
      backfillAvatar(batch, event)
      return NO_ROW_CHANGE
    case 'authorFlag':
      return flagAuthor(batch, event)
    case 'authorFlagsCleared':
      clearFlags(batch, event)
      return NO_ROW_CHANGE
    case 'channels':
      dropRemovedChannels(batch, event.channels)
      return NO_ROW_CHANGE
    default:
      return NO_ROW_CHANGE
  }
}

/**
 * Finish the batch: trim each channel that gained rows to `cap` (a `paused` one to its ceiling)
 * and return the new buffers, or the batch's `prev` itself when no event applied.
 */
export function closeBatch(
  batch: MessageBatch,
  cap: number = DEFAULT_BUFFER_SIZE,
  paused?: ReadonlySet<string>
): MessageMap {
  if (!batch.changed) {
    return batch.prev
  }
  const { next } = batch
  for (const channelId of batch.touched) {
    const list = next[channelId]
    const limit = paused?.has(channelId) === true ? cap + PAUSED_TRIM_HEADROOM : cap
    if (list && list.length > limit) {
      next[channelId] = trimToCapacity(list, limit)
    }
  }
  return next
}

type EventOf<K extends ChatEvent['kind']> = Extract<ChatEvent, { kind: K }>

function idsFor(batch: MessageBatch, channelId: string): Set<string> {
  let ids = batch.idCache.get(channelId)
  if (ids === undefined) {
    ids = new Set((batch.next[channelId] ?? []).map((message) => message.id))
    batch.idCache.set(channelId, ids)
  }
  return ids
}

function addMessage(batch: MessageBatch, channelId: string, message: ChatMessage): RowChange {
  const ids = idsFor(batch, channelId)
  if (ids.has(message.id)) {
    return NO_ROW_CHANGE // already shown — a re-send or replayed history line
  }
  ids.add(message.id)
  // A held-for-review message carries its original send time, and a fetched history line (Twitch
  // recent-messages) predates the live feed, so slot both into chat order by timestamp instead of
  // appending to the bottom — even when the fetch lands after the first live lines. Live messages
  // append (they arrive in order, so insertByTimestamp would land them at the end anyway —
  // appending keeps that path O(1)).
  const list = batch.next[channelId] ?? []
  batch.next[channelId] =
    message.held !== undefined || message.backlog === true
      ? insertByTimestamp(list, message)
      : [...list, message]
  batch.touched.add(channelId)
  batch.changed = true
  return { kind: 'inserted', row: message }
}

function replaceMessage(batch: MessageBatch, channelId: string, message: ChatMessage): RowChange {
  const ids = idsFor(batch, channelId)
  if (ids.has(message.id)) {
    // Merge into the buffered row in place (held → approved/hidden) without moving it.
    const list = batch.next[channelId] ?? []
    const index = list.findIndex((m) => m.id === message.id)
    const before = list[index]
    if (before === undefined) {
      return NO_ROW_CHANGE
    }
    const row = mergeReplacement(before, message)
    batch.next[channelId] = list.with(index, row)
    batch.changed = true
    return { kind: 'replaced', before, row }
  }
  if (message.held !== undefined || message.deleted === true) {
    // A moderated item — still-pending held, or already hidden — can arrive as a replace of a
    // message we never buffered: a moderator joining a stream gets the standing moderation
    // backlog as the end-state of items whose original add predates this connection. Surface it
    // rather than dropping it, so the moderator sees it (a held card, or a struck "removed"
    // line). Insert at its send-time slot, not the end, so it sits in chat order rather than
    // jumping to the bottom. A plain unbuffered replacement is an approved/edited message we
    // missed or one that was trimmed — nothing to moderate, so ignore it.
    ids.add(message.id)
    const row = mergeReplacement(undefined, message)
    batch.next[channelId] = insertByTimestamp(batch.next[channelId] ?? [], row)
    batch.touched.add(channelId)
    batch.changed = true
    return { kind: 'inserted', row }
  }
  return NO_ROW_CHANGE
}

/**
 * Rows of a chat render differently after an emote change: give those still buffered their new
 * fragments. No row is added, moved or otherwise changed, so none is trimmed or reported.
 */
function refreshRows(batch: MessageBatch, event: EventOf<'fragments'>): void {
  const list = batch.next[event.channelId]
  if (list === undefined) {
    return
  }
  const refreshed = refreshFragments(list, event.rows)
  if (refreshed !== list) {
    batch.next[event.channelId] = refreshed
    batch.changed = true
  }
}

function clearMessages(batch: MessageBatch, event: EventOf<'clear'>): void {
  const list = batch.next[event.channelId]
  if (!list) {
    return
  }
  const { messageId, userId } = event.target
  if (messageId !== undefined) {
    batch.next[event.channelId] = list.map((m) => (m.id === messageId ? markDeleted(m) : m))
  } else if (userId !== undefined) {
    batch.next[event.channelId] = list.map((m) => (m.author.id === userId ? markDeleted(m) : m))
  } else {
    batch.next[event.channelId] = []
    batch.idCache.delete(event.channelId) // whole-chat clear: forget the seen ids too
  }
  batch.changed = true
}

/**
 * An author's avatar resolved after their messages rendered (Twitch's lazy batched lookup):
 * back-fill the buffered rows so the author's earliest messages match the later ones.
 */
function backfillAvatar(batch: MessageBatch, event: EventOf<'authorUpdate'>): void {
  const list = batch.next[event.channelId]
  if (!list) {
    return
  }
  let backfilled = false
  const updated = list.map((m) => {
    if (m.author.name !== event.login || m.author.avatarUrl !== undefined) {
      return m
    }
    backfilled = true
    return { ...m, author: { ...m.author, avatarUrl: event.avatarUrl } }
  })
  if (backfilled) {
    batch.next[event.channelId] = updated
    batch.changed = true
  }
}

/** An account-age highlight: flag the author's rows still shown in that chat. */
function flagAuthor(batch: MessageBatch, event: EventOf<'authorFlag'>): RowChange {
  const list = batch.next[event.channelId]
  if (list === undefined) {
    return NO_ROW_CHANGE
  }
  const flagged = flagAuthorMessages(list, event.authorId, event.reason)
  if (flagged === list) {
    return NO_ROW_CHANGE
  }
  batch.next[event.channelId] = flagged
  batch.touched.add(event.channelId)
  batch.changed = true
  return { kind: 'flagged' }
}

/** A moderator cleared an author's flags: their rows stay in the chat, no longer up for review. */
function clearFlags(batch: MessageBatch, event: EventOf<'authorFlagsCleared'>): void {
  const list = batch.next[event.channelId]
  if (list === undefined) {
    return
  }
  const cleared = clearAuthorFlags(list, event.authorId)
  if (cleared !== list) {
    batch.next[event.channelId] = cleared
    // Rows kept past the limit only for their flags can go now.
    batch.touched.add(event.channelId)
    batch.changed = true
  }
}

/** Whether any buffered row still waits on a moderator: flagged, or held for review. */
export function hasReviewRows(messages: MessageMap): boolean {
  return Object.values(messages).some((list) =>
    list.some((row) => row.flagged === true || row.held !== undefined)
  )
}

/**
 * Drop buffers for removed channels so they don't leak or reappear if re-added, and forget their
 * seen ids, so a channel re-added later in the same batch takes its messages again.
 */
function dropRemovedChannels(batch: MessageBatch, channels: readonly ChannelInfo[]): void {
  const present = new Set(channels.map((channel) => channel.id))
  for (const channelId of Object.keys(batch.next)) {
    if (!present.has(channelId)) {
      delete batch.next[channelId]
      batch.changed = true
    }
  }
  for (const channelId of batch.idCache.keys()) {
    if (!present.has(channelId)) {
      batch.idCache.delete(channelId)
    }
  }
}

/**
 * Resolve a held-for-review row to its decided state right after a moderator acts on it, without
 * waiting for YouTube to echo the change back through polling: drop the `held` card and render the
 * message hidden (struck) or published (regular) per the chosen action. Idempotent — a later server
 * echo for the same id replaces the row in place consistently. Returns `prev` unchanged if the
 * message isn't buffered, or if `hides` is undefined — an unclassifiable action, left pending so the
 * server echo (a replace) resolves it rather than an optimistic guess.
 */
export function resolveHeldMessage(
  prev: MessageMap,
  channelId: string,
  messageId: string,
  hides: boolean | undefined
): MessageMap {
  if (hides === undefined) {
    return prev
  }
  const list = prev[channelId]
  if (list === undefined || !list.some((m) => m.id === messageId && m.held !== undefined)) {
    return prev
  }
  return {
    ...prev,
    [channelId]: list.map((m) => {
      if (m.id !== messageId) {
        return m
      }
      if (hides) {
        return markDeleted(m)
      }
      const { held: _held, ...rest } = m
      return { ...rest, deleted: false }
    })
  }
}

/**
 * Insert a message at its chronological slot in an oldest-first buffer (newest last). Used for a
 * moderation-backlog row surfaced out of band (a held/hidden replace of an unbuffered message), so
 * it lands where it was sent instead of at the bottom. Scans from the end — the backlog is small and
 * its send time is usually near the tail it's reconciled against.
 */
function insertByTimestamp(list: ChatMessage[], message: ChatMessage): ChatMessage[] {
  let index = list.length
  while (index > 0 && (list[index - 1]?.timestamp ?? 0) > message.timestamp) {
    index -= 1
  }
  return [...list.slice(0, index), message, ...list.slice(index)]
}

/** Fold a batch into the channel list (membership, per-source status, send restriction). */
export function applyEventsToChannels(prev: ChannelInfo[], events: ChatEvent[]): ChannelInfo[] {
  let next = prev
  for (const event of events) {
    if (event.kind === 'channels') {
      next = event.channels
    } else if (event.kind === 'status') {
      const { channelId, status } = event
      next = next.map((channel) => (channel.id === channelId ? { ...channel, status } : channel))
    } else if (event.kind === 'sendRestriction') {
      const { channelId, reason } = event
      next = next.map((channel) => {
        if (channel.id !== channelId) {
          return channel
        }
        const { sendRestriction: _drop, ...rest } = channel
        return reason === undefined ? rest : { ...rest, sendRestriction: reason }
      })
    }
  }
  return next
}
