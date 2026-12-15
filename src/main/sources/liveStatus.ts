import type { SourceStatus } from '@shared/model'

export type LiveStatus = Extract<SourceStatus, { state: 'live' }>

/** What a source knows about a live broadcast; every field optional (a missing one is unknown). */
export interface LiveFields {
  viewers?: number | undefined
  title?: string | undefined
  category?: string | undefined
  startedAt?: number | undefined
  likes?: number | undefined
  degraded?: boolean | undefined
}

/**
 * A live status with its keys always in one order and unknown fields absent (never 0 or ''), so
 * `BaseChatSource.setStatus`'s JSON comparison sees an unchanged broadcast as unchanged and any
 * real change as a change.
 */
export function buildLiveStatus(fields: LiveFields): LiveStatus {
  const status: LiveStatus = { state: 'live' }
  if (fields.viewers !== undefined && Number.isSafeInteger(fields.viewers) && fields.viewers >= 0) {
    status.viewers = fields.viewers
  }
  if (fields.title !== undefined && fields.title !== '') {
    status.title = fields.title
  }
  if (fields.category !== undefined && fields.category !== '') {
    status.category = fields.category
  }
  if (fields.startedAt !== undefined && Number.isFinite(fields.startedAt)) {
    status.startedAt = fields.startedAt
  }
  if (fields.likes !== undefined && Number.isSafeInteger(fields.likes) && fields.likes >= 0) {
    status.likes = fields.likes
  }
  if (fields.degraded === true) {
    status.degraded = true
  }
  return status
}
