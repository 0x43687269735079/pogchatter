import type { ChatterSummary } from '@shared/chatterStats'
import type { Author, ChatMessage } from '@shared/model'

export type ChatterSort = 'streams' | 'messages' | 'lastSeen'

/** Rows shown at once; a filter narrows the rest. Keeps a creator with years of chat responsive. */
export const CHATTER_ROW_LIMIT = 300

/**
 * The chatters to show: matching `filter` (by name, case-insensitive, or exact channel id), in
 * `sort` order with ties broken by the other measures, capped at `limit`.
 */
export function viewChatters(
  chatters: readonly ChatterSummary[],
  sort: ChatterSort,
  filter: string,
  limit: number = CHATTER_ROW_LIMIT
): ChatterSummary[] {
  const query = filter.trim().toLowerCase()
  const matching =
    query === ''
      ? [...chatters]
      : chatters.filter(
          (chatter) =>
            chatter.name.toLowerCase().includes(query) || chatter.id.toLowerCase() === query
        )
  const order: Record<ChatterSort, (a: ChatterSummary, b: ChatterSummary) => number> = {
    streams: (a, b) => b.streams - a.streams || b.messages - a.messages || b.lastSeen - a.lastSeen,
    messages: (a, b) => b.messages - a.messages || b.streams - a.streams || b.lastSeen - a.lastSeen,
    lastSeen: (a, b) => b.lastSeen - a.lastSeen || b.streams - a.streams || b.messages - a.messages
  }
  return matching.sort(order[sort]).slice(0, limit)
}

/**
 * The author to open a stats row's user card with: the newest buffered message's author from that
 * chatter in the column when there is one (it carries their badges, roles and avatar), else one
 * built from the stats summary alone — id and latest name, no badges, no roles. Nothing in it
 * grants an action: the card's moderation goes through real messages' menus.
 *
 * Args:
 *   chatter: The stats row.
 *   messages: The column's buffered messages, oldest first.
 */
export function statsAuthor(chatter: ChatterSummary, messages: readonly ChatMessage[]): Author {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message !== undefined && message.system !== true && message.author.id === chatter.id) {
      return message.author
    }
  }
  return {
    id: chatter.id,
    name: chatter.name,
    displayName: chatter.name,
    badges: [],
    roles: { broadcaster: false, moderator: false }
  }
}
