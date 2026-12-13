import { safeSegment } from '@main/chatLog/StreamLogger'
import type { Platform } from '@shared/model'
import type { UserHistoryScope } from '@shared/userHistory'

/** What a chat's history scope is resolved from: the open sources and the saved columns. */
export interface HistoryScopeLookup {
  /** A YouTube column's resolved creator channel id, while it is open. */
  creatorIdOf(channelId: string): string | undefined
  /** Every saved column with its creator id, once resolved (open or not). */
  channels(): ReadonlyArray<{ id: string; creatorId?: string }>
}

const YOUTUBE_CHANNEL_ID = /^UC[\w-]{22}$/u

/** The part of a column id after its `<platform>:` prefix. */
function bareId(channelId: string): string {
  return channelId.replace(/^[a-z]+:/u, '')
}

/**
 * The log owner directories that hold one chat's streams, by the names the logger gives them (see
 * `streamTarget.ts`): a Twitch chat's are filed under its login; a YouTube chat's under its creator's
 * channel id once known, and under the column's own id (handle or video id) before that. So a
 * YouTube chat's history is its own directory, its creator's, and that of every saved column of the
 * same creator (a handle column and a video column of one streamer share history).
 *
 * The names are only compared with directory names read from the log tree; they never build a path.
 *
 * Args:
 *   platform: The chat's platform.
 *   channelId: The column id, `<platform>:<id>`.
 *   lookup: Where creator ids come from.
 */
export function historyOwners(
  platform: Platform,
  channelId: string,
  lookup: HistoryScopeLookup
): ReadonlySet<string> {
  const owners = new Set([safeSegment(bareId(channelId))])
  if (platform !== 'youtube') {
    return owners
  }
  const saved = lookup.channels()
  const bare = bareId(channelId)
  const creatorId =
    lookup.creatorIdOf(channelId) ??
    saved.find((channel) => channel.id === channelId)?.creatorId ??
    (YOUTUBE_CHANNEL_ID.test(bare) ? bare : undefined)
  if (creatorId === undefined) {
    return owners
  }
  owners.add(safeSegment(creatorId))
  for (const channel of saved) {
    if (channel.id.startsWith('youtube:') && channel.creatorId === creatorId) {
      owners.add(safeSegment(bareId(channel.id)))
    }
  }
  return owners
}

/**
 * A user-history scope from the renderer, checked: `{ kind: 'all' }`, or `{ kind: 'channel',
 * channelId }` naming a column of the searched platform. Undefined for anything else, including
 * extra fields, so a request can't smuggle a path or another platform's chat.
 *
 * Args:
 *   platform: The platform being searched.
 *   value: The untrusted scope.
 */
export function parseHistoryScope(
  platform: Platform,
  value: unknown
): UserHistoryScope | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort().join(',')
  if (record['kind'] === 'all' && keys === 'kind') {
    return { kind: 'all' }
  }
  const channelId = record['channelId']
  if (
    record['kind'] === 'channel' &&
    keys === 'channelId,kind' &&
    typeof channelId === 'string' &&
    channelId.length <= 256 &&
    channelId.startsWith(`${platform}:`) &&
    channelId.length > platform.length + 1
  ) {
    return { kind: 'channel', channelId }
  }
  return undefined
}
