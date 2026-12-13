import type { ChatMessage } from '@shared/model'

/**
 * Flag one author's buffered messages for review with `reason` (an `authorFlag` event): the same
 * list back when nothing changed, so a buffer that doesn't hold the author isn't rebuilt. System
 * lines and messages already flagged (a watchlist hit keeps its own meaning) are left alone.
 *
 * Args:
 *   list: A chat's buffered messages.
 *   authorId: The flagged account.
 *   reason: Why, e.g. "account under 7 days old".
 */
export function flagAuthorMessages(
  list: readonly ChatMessage[],
  authorId: string,
  reason: string
): readonly ChatMessage[] {
  let changed = false
  const next = list.map((message) => {
    if (message.author.id !== authorId || message.system === true || message.flagged === true) {
      return message
    }
    changed = true
    return { ...message, flagged: true, flagReason: reason }
  })
  return changed ? next : list
}

/**
 * The buffered messages with an `authorFlag` applied: the author's rows flagged, or — when none
 * is buffered any more (the lookup outlasted the buffer) — the flagged triggering message added,
 * so the flag always leaves something to review. `insert` places it (each buffer has its own
 * ordering). The same list back when nothing changed.
 */
export function applyAuthorFlag(
  list: readonly ChatMessage[],
  flag: { authorId: string; reason: string; message: ChatMessage },
  insert: (list: readonly ChatMessage[], message: ChatMessage) => readonly ChatMessage[]
): readonly ChatMessage[] {
  if (list.some((message) => message.author.id === flag.authorId && message.system !== true)) {
    return flagAuthorMessages(list, flag.authorId, flag.reason)
  }
  return list.some((message) => message.id === flag.message.id) ? list : insert(list, flag.message)
}
