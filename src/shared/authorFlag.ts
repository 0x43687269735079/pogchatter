import type { ChatMessage } from '@shared/model'

/**
 * Flag one author's buffered messages for review with `reason` (an `authorFlag` event): the same
 * list back when nothing changed, so a buffer that doesn't hold the author isn't rebuilt. Only rows
 * still buffered are flagged; none is added. System lines are left alone, and a watchlist hit keeps
 * its term match beside the new reason.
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
    if (
      message.author.id !== authorId ||
      message.system === true ||
      (message.flagged === true && message.flagReason === reason)
    ) {
      return message
    }
    changed = true
    return { ...message, flagged: true, flagReason: reason }
  })
  return changed ? next : list
}
