import type { ChatMessage } from '@shared/model'
import { withFlagsCleared } from '@shared/retainedRows'

/**
 * Flag one author's buffered messages for review with `reason` (an `authorFlag` event). Returns
 * `list` itself when nothing changed, so a buffer that doesn't hold the author isn't rebuilt;
 * otherwise a new array that the caller can keep as is. `list` is never modified. Only rows still
 * buffered are flagged; none is added. System lines and rows whose flags a moderator cleared are
 * left alone, and a watchlist hit keeps its term match beside the new reason.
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
  return changeRows(
    list,
    (message) => needsFlag(message, authorId, reason),
    (message) => ({ ...message, flagged: true, flagReason: reason })
  )
}

/**
 * Clear the flags of one author's buffered messages (an `authorFlagsCleared` event), returning and
 * sharing rows like {@link flagAuthorMessages}. Every chat line of the author is marked cleared,
 * flagged or not: main's ring doesn't know the watchlist matches, which only the renderer tags, so
 * without the mark a replay would tag those rows again.
 */
export function clearAuthorFlags(list: ChatMessage[], authorId: string): ChatMessage[] {
  return changeRows(
    list,
    (message) =>
      message.author.id === authorId && message.system !== true && message.flagCleared !== true,
    withFlagsCleared
  )
}

/** `list` with `change` applied to the rows `matches` names, or `list` itself when it names none. */
function changeRows(
  list: ChatMessage[],
  matches: (message: ChatMessage) => boolean,
  change: (message: ChatMessage) => ChatMessage
): ChatMessage[] {
  return list.some(matches)
    ? list.map((message) => (matches(message) ? change(message) : message))
    : list
}

function needsFlag(message: ChatMessage, authorId: string, reason: string): boolean {
  return (
    message.author.id === authorId &&
    message.system !== true &&
    message.flagCleared !== true &&
    !(message.flagged === true && message.flagReason === reason)
  )
}
