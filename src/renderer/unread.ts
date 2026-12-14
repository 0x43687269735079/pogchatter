/**
 * A tab's unread state in the tabs layout: nothing new, ordinary new messages (`activity`), or a
 * ping/highlight, moderation-flag, or held-for-review item that wants a moderator's eye (`alert`).
 */
export type UnreadLevel = 'none' | 'activity' | 'alert'

const RANK: Record<UnreadLevel, number> = { none: 0, activity: 1, alert: 2 }

/**
 * Raise `id` to `level` in `levels` when that is higher than its current level; an alert is never
 * downgraded. Returns whether the map changed, so a caller folding a batch can hand back the map it
 * started from when nothing did. Which tabs a batch raises is decided by `ingestChatBatch`.
 */
export function raiseUnread(
  levels: Map<string, UnreadLevel>,
  id: string,
  level: UnreadLevel
): boolean {
  const current = levels.get(id) ?? 'none'
  if (RANK[level] <= RANK[current]) {
    return false
  }
  levels.set(id, level)
  return true
}

/** Clear a column's unread level (its tab is now active/visible). Returns `prev` unchanged if clear. */
export function clearUnread(
  prev: ReadonlyMap<string, UnreadLevel>,
  id: string
): ReadonlyMap<string, UnreadLevel> {
  if ((prev.get(id) ?? 'none') === 'none') {
    return prev
  }
  const next = new Map(prev)
  next.delete(id)
  return next
}
