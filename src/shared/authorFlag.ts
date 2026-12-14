import type { ChatMessage } from '@shared/model'

/**
 * Flag one author's buffered messages for review with `reason` (an `authorFlag` event). Returns
 * `list` itself when nothing changed, so a buffer that doesn't hold the author isn't rebuilt;
 * otherwise a new array, allocated at the first changed row, that the caller can keep as is. `list`
 * is never modified. Only rows still buffered are flagged; none is added. System lines are left
 * alone, and a watchlist hit keeps its term match beside the new reason.
 *
 * Args:
 *   list: A chat's buffered messages.
 *   authorId: The flagged account.
 *   reason: Why, e.g. "account under 7 days old".
 */
export function flagAuthorMessages(
  list: ChatMessage[],
  authorId: string,
  reason: string
): ChatMessage[] {
  let next: ChatMessage[] | undefined
  for (const [index, message] of list.entries()) {
    if (!needsFlag(message, authorId, reason)) {
      next?.push(message)
      continue
    }
    next ??= list.slice(0, index)
    next.push({ ...message, flagged: true, flagReason: reason })
  }
  return next ?? list
}

function needsFlag(message: ChatMessage, authorId: string, reason: string): boolean {
  return (
    message.author.id === authorId &&
    message.system !== true &&
    !(message.flagged === true && message.flagReason === reason)
  )
}
