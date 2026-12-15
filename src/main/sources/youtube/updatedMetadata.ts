/**
 * Parser for YouTube's `/youtubei/v1/updated_metadata` response: the watch page polls it while a
 * stream is live for the viewer count, likes and title edits. Shapes from captures (web client
 * 2.20260529, live and scheduled streams):
 *
 * - `continuation.timedContinuationData { timeoutMs, continuation }` — the next request's token.
 * - `actions[].updateViewershipAction.viewCount.videoViewCountRenderer.originalViewCount` — the
 *   concurrent viewers as a digit string ("17903"), beside localized text ("17,903 watching now").
 * - `frameworkUpdates.entityBatchUpdate.mutations[].payload.likeCountEntity
 *   .likeCountIfIndifferentNumber` — likes as a digit string, not counting the viewer's own like.
 * - `actions[].updateTitleAction.title.runs[].text` — the title, when the streamer edits it.
 *
 * Only these exact paths are read and only digit strings or safe integers count; localized text
 * ("17k") is never parsed. Anything missing is left out, never reported as 0.
 */

export interface MetadataUpdate {
  /** People watching now; `null` when the count says the stream is no longer live. */
  viewers?: number | null
  likes?: number
  title?: string
  continuation?: string
  /** The server's suggested wait before the next request (ms). */
  timeoutMs?: number
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function at(value: unknown, ...path: string[]): unknown {
  let node = value
  for (const key of path) {
    if (!isObject(node)) {
      return undefined
    }
    node = node[key]
  }
  return node
}

/** A non-negative count from a digit string or a safe integer; undefined otherwise. */
function count(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string' && /^\d{1,15}$/u.test(value)) {
    return Number(value)
  }
  return undefined
}

function runsText(value: unknown): string | undefined {
  const runs = at(value, 'runs')
  if (Array.isArray(runs)) {
    const text = runs.map((run) => at(run, 'text')).filter((part) => typeof part === 'string')
    const joined = text.join('')
    return joined === '' ? undefined : joined
  }
  const simple = at(value, 'simpleText')
  return typeof simple === 'string' && simple !== '' ? simple : undefined
}

function readActions(actions: unknown, update: MetadataUpdate): void {
  if (!Array.isArray(actions)) {
    return
  }
  for (const action of actions) {
    // A count marked not live is the video's total views (the stream ended), not people watching.
    const renderer = at(action, 'updateViewershipAction', 'viewCount', 'videoViewCountRenderer')
    const viewers =
      at(renderer, 'isLive') === false ? null : count(at(renderer, 'originalViewCount'))
    if (viewers !== undefined) {
      update.viewers = viewers
    }
    const title = runsText(at(action, 'updateTitleAction', 'title'))
    if (title !== undefined) {
      update.title = title
    }
  }
}

function readLikes(data: unknown, update: MetadataUpdate): void {
  const mutations = at(data, 'frameworkUpdates', 'entityBatchUpdate', 'mutations')
  if (!Array.isArray(mutations)) {
    return
  }
  for (const mutation of mutations) {
    const likes = count(at(mutation, 'payload', 'likeCountEntity', 'likeCountIfIndifferentNumber'))
    if (likes !== undefined) {
      update.likes = likes
    }
  }
}

/** What one `updated_metadata` response says; an unreadable response gives an empty update. */
export function parseUpdatedMetadata(data: unknown): MetadataUpdate {
  const update: MetadataUpdate = {}
  const timed = at(data, 'continuation', 'timedContinuationData')
  const token = at(timed, 'continuation')
  if (typeof token === 'string' && token !== '') {
    update.continuation = token
  }
  const timeoutMs = count(at(timed, 'timeoutMs'))
  if (timeoutMs !== undefined) {
    update.timeoutMs = timeoutMs
  }
  readActions(at(data, 'actions'), update)
  readLikes(data, update)
  return update
}
