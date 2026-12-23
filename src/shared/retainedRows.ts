import type { ChatMessage, FragmentRefresh } from '@shared/model'

/**
 * The rules for rows a chat buffer retains, shared by main's replay ring (`EventBacklog`) and the
 * renderer's buffers (`chatState`), so a replay rebuilds exactly what the live view showed.
 */

/**
 * Review rows (flagged or held) kept past the trim limit per channel, for the Flagged view; and,
 * counted apart, rows whose flags a moderator cleared.
 */
export const FLAGGED_RETENTION = 200

/**
 * The row as deleted by a moderator. A deleted row has been decided, so it also loses its `held`
 * review: it renders as a struck line, never as a card with live review controls.
 */
export function markDeleted(row: ChatMessage): ChatMessage {
  const { held: _held, ...rest } = row
  return { ...rest, deleted: true }
}

/**
 * The row with its flags cleared by a moderator, and marked so nothing flags it again. A held
 * review stays: only YouTube's own Show and Hide decide that.
 */
export function withFlagsCleared(row: ChatMessage): ChatMessage {
  const { flagged: _flagged, flagReason: _reason, termMatch: _term, ...rest } = row
  return { ...rest, flagCleared: true }
}

/**
 * The row to keep when `incoming` replaces the retained row with the same id. The replacement's own
 * content wins, but it may have been built from an older copy (a late reward-name back-fill), so it
 * keeps what the retained row learnt since: its deletion, the author's avatar, the age-flag reason,
 * the watchlist match and the highlight, or that a moderator cleared its flags, in which case the
 * replacement's own are dropped too. A deleted row stays deleted, and whenever the result is
 * deleted (either side says so, or nothing is retained and the replacement is deleted) it goes
 * through {@link markDeleted}, so it never keeps a held review.
 *
 * Args:
 *   existing: The retained row with `incoming.id`, or undefined when none is retained.
 *   incoming: The replacement.
 */
export function mergeReplacement(
  existing: ChatMessage | undefined,
  incoming: ChatMessage
): ChatMessage {
  const merged: ChatMessage =
    existing === undefined
      ? incoming
      : { ...incoming, ...keptDisplay(existing, incoming), ...keptFlags(existing, incoming) }
  const row = existing?.flagCleared === true ? withFlagsCleared(merged) : merged
  const deleted = merged.deleted === true || existing?.deleted === true
  return deleted ? markDeleted(row) : row
}

/** The author's avatar and the highlight, the replacement's own winning. */
function keptDisplay(existing: ChatMessage, incoming: ChatMessage): Partial<ChatMessage> {
  const avatarUrl = incoming.author.avatarUrl ?? existing.author.avatarUrl
  const ping = incoming.ping ?? existing.ping
  return {
    ...(avatarUrl === undefined ? {} : { author: { ...incoming.author, avatarUrl } }),
    ...(ping === undefined ? {} : { ping })
  }
}

/** The age-flag reason and watchlist match, and `flagged` whenever either is kept. */
function keptFlags(existing: ChatMessage, incoming: ChatMessage): Partial<ChatMessage> {
  const flagReason = incoming.flagReason ?? existing.flagReason
  const termMatch = incoming.termMatch ?? existing.termMatch
  const flagged = incoming.flagged === true || flagReason !== undefined || termMatch === true
  return {
    ...(flagReason === undefined ? {} : { flagReason }),
    ...(termMatch === undefined ? {} : { termMatch }),
    ...(flagged ? { flagged } : {})
  }
}

/**
 * The buffer with each row that `rows` names carrying its new fragments (a `fragments` event), and
 * everything else about the row as it was. The buffer is read once, however many rows are named.
 * An id that is not buffered is skipped; none is added. Returns `list` itself when none of its
 * rows is named, so that buffer isn't rebuilt; `list` is never modified.
 *
 * Args:
 *   list: A chat's buffered messages.
 *   rows: The new fragments by message id. When an id is named twice, the later entry is used.
 */
export function refreshFragments(
  list: ChatMessage[],
  rows: readonly FragmentRefresh[]
): ChatMessage[] {
  const fragmentsById = new Map(rows.map((row) => [row.id, row.fragments]))
  let next: ChatMessage[] | undefined
  for (const [index, message] of list.entries()) {
    const fragments = fragmentsById.get(message.id)
    if (fragments === undefined) {
      next?.push(message)
      continue
    }
    next ??= list.slice(0, index)
    next.push({ ...message, fragments })
  }
  return next ?? list
}

/**
 * A new buffer of the newest `capacity` rows, carrying rows awaiting a moderator's review across
 * the cut — the newest {@link FLAGGED_RETENTION} of them — so the Flagged view doesn't lose
 * evidence to ordinary turnover. That's watchlist and age flags (`flagged`) and YouTube automod
 * held messages (`held`). As many rows whose flags a moderator cleared are carried too: the
 * platform can send such a message again (hidden later, or after a reconnect), and only the
 * retained row says it was reviewed. Carried rows keep their chronological position ahead of the
 * kept tail. The result can therefore hold up to `capacity + 2 * FLAGGED_RETENTION` rows.
 *
 * Args:
 *   list: A buffer, oldest first.
 *   capacity: How many of the newest rows to keep, not counting those carried from the cut.
 */
export function trimToCapacity(list: readonly ChatMessage[], capacity: number): ChatMessage[] {
  if (list.length <= capacity) {
    return [...list]
  }
  const cut = list.length - capacity
  const older = list.slice(0, cut)
  const review = older.filter((row) => row.flagged === true || row.held !== undefined)
  const cleared = older.filter((row) => row.flagCleared === true && row.held === undefined)
  const carried = new Set([
    ...review.slice(-FLAGGED_RETENTION),
    ...cleared.slice(-FLAGGED_RETENTION)
  ])
  return [...older.filter((row) => carried.has(row)), ...list.slice(cut)]
}
