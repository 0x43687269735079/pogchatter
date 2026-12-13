import type { Platform } from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { withDeadline } from '@main/withDeadline'
import {
  type CreationWindow,
  type JoinedTextResult,
  parseJoinedText
} from '@main/accountAge/ageEvidence'

/** Why an account's age is unknown; every one of them means "no flag". */
export type AgeUnknownReason =
  /** Not signed in to the platform, so it can't be asked. */
  | 'logged-out'
  /** YouTube: the moderator panel isn't answered in that column (the account doesn't moderate it). */
  | 'unavailable'
  /** YouTube: the join text is worded in a way that isn't understood. */
  | 'unrecognized'
  | 'not-found'
  | 'transient'
  /** Too many lookups waiting: this one was not queued. */
  | 'overloaded'
  /** Not an account id (a YouTube author can arrive with only a display name). */
  | 'invalid-id'

export type AgeLookup =
  | { ok: true; created: CreationWindow }
  | { ok: false; reason: AgeUnknownReason }

export interface AccountAgeResolverDeps {
  /** Helix users by id (at most 100): each found account's id and creation time. Throws on failure. */
  twitchUsers(ids: string[]): Promise<Array<{ id: string; createdAt: number }>>
  twitchLoggedIn(): boolean
  youtubeLoggedIn(): boolean
  /** Whether a column is still open; a closed column's queued YouTube jobs are dropped unsent. */
  columnOpen(channelId: string): boolean
  /** The moderator channel-activity panel's join text for a YouTube author, read through a column. */
  youtubeJoinedText(channelId: string, userId: string): Promise<JoinedTextResult>
  /** Told once per distinct shape of join text that couldn't be read (letters and digits masked). */
  onUnrecognized?: (shape: string) => void
  now?: () => number
}

/** Helix takes at most 100 ids per `GET /users`; unseen ids wait this long to share a call. */
const TWITCH_BATCH = 100
const TWITCH_DELAY_MS = 2000
const TWITCH_QUEUE_CAP = 1000
/**
 * One YouTube panel request at a time, at least this far apart, at most this many waiting: a pace
 * no faster than a moderator opening chatters' cards by hand.
 */
const YOUTUBE_SPACING_MS = 4000
const YOUTUBE_QUEUE_CAP = 30
/** After a YouTube column's panel is unavailable, it isn't asked again for this long. */
const YOUTUBE_CHANNEL_BACKOFF_MS = 5 * 60_000
/**
 * A request that hasn't answered by then counts as failed for its waiters (its late answer is
 * ignored). The request itself keeps its slot until it ends, so there is never a second one.
 */
const REQUEST_DEADLINE_MS = 15_000
/** How long a "not found" or an unreadable join text is remembered; a failure, for an account. */
const NEGATIVE_TTL_MS = 10 * 60_000
const TRANSIENT_TTL_MS = 30_000
/** Accounts remembered, oldest dropped first: creation windows, and the negative answers. */
const CACHE_CAP = 5000

interface Waiter {
  resolve: (lookup: AgeLookup) => void
}

interface YouTubeJob {
  /** Joins concurrent lookups: per column, since availability is per column. */
  waitKey: string
  /** The answer's cache key: per account. */
  cacheKey: string
  channelId: string
  userId: string
  generation: number
}

/** Resolves once `work` has ended, whichever way. */
function ended(work: Promise<unknown>): Promise<void> {
  return work.then(
    () => undefined,
    () => undefined
  )
}

/** A YouTube failure's cache key: per column, since its cause (not ready, closed) is per column. */
function columnKey(job: { cacheKey: string; channelId: string }): string {
  return `${job.cacheKey}|${job.channelId}`
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > CACHE_CAP) {
    const oldest = map.keys().next().value
    if (oldest === undefined) {
      break
    }
    map.delete(oldest)
  }
}

/** A join text's shape with its words and numbers masked ("w w # w w"), safe to log. */
function textShape(text: string): string {
  return text
    .replace(/\p{L}+/gu, 'w')
    .replace(/\d+/gu, '#')
    .replace(/[^w# ]/gu, '.')
    .slice(0, 40)
}

/**
 * Finds when accounts were created, for account-age flagging: Twitch from Helix (exact, batched up
 * to 100 ids, one call in flight), YouTube from the moderator channel-activity panel's relative join
 * text (one request at a time, ≥4 s apart, through the chat's column). Every lookup resolves (never
 * rejects) with a creation window or the reason it is unknown; concurrent lookups share a request
 * (YouTube's per column, since the panel's availability is per column).
 *
 * Bounded throughout: queues refuse past their caps (`overloaded`), each request has a 15 s deadline,
 * and the caches keep at most {@link CACHE_CAP} accounts. Creation windows don't expire; "not found"
 * and unreadable text are remembered for 10 minutes, a failure for 30 seconds, a column whose panel
 * is unavailable for 5 minutes. {@link resetPlatform} starts a new generation for that platform's
 * login: answers to requests made before it are passed on as `transient` and never cached.
 */
export class AccountAgeResolver {
  readonly #deps: AccountAgeResolverDeps
  readonly #now: () => number
  readonly #created = new Map<string, CreationWindow>()
  readonly #unknown = new Map<string, { reason: AgeUnknownReason; until: number }>()
  readonly #waiting = new Map<string, Waiter[]>()
  readonly #generation: Record<Platform, number> = { twitch: 0, youtube: 0 }
  readonly #twitchQueue: Array<{ userId: string; waitKey: string; generation: number }> = []
  #twitchTimer: ReturnType<typeof setTimeout> | undefined
  #twitchBusy = false
  readonly #youtubeQueue: YouTubeJob[] = []
  #youtubeTimer: ReturnType<typeof setTimeout> | undefined
  #youtubeBusy = false
  #youtubeLastAt = Number.NEGATIVE_INFINITY
  readonly #channelBackoff = new Map<string, number>()
  readonly #shapesLogged = new Set<string>()
  #disposed = false

  constructor(deps: AccountAgeResolverDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
  }

  /**
   * When one account was created, or why that is unknown.
   *
   * Args:
   *   platform: The account's platform.
   *   channelId: The column the author is chatting in (YouTube asks through it).
   *   userId: The account id.
   */
  lookup(platform: Platform, channelId: string, userId: string): Promise<AgeLookup> {
    if (!isAccountId(platform, userId)) {
      return Promise.resolve({ ok: false, reason: 'invalid-id' })
    }
    const cacheKey = `${platform}:${userId}`
    const known =
      platform === 'youtube' ? this.#cachedYouTube({ cacheKey, channelId }) : this.#cached(cacheKey)
    if (known !== undefined) {
      return Promise.resolve(known)
    }
    if (this.#disposed) {
      return Promise.resolve({ ok: false, reason: 'transient' })
    }
    const generation = this.#generation[platform]
    const waitKey =
      platform === 'youtube'
        ? `${cacheKey}|${channelId}|${generation}`
        : `${cacheKey}|${generation}`
    const pending = this.#waiting.get(waitKey)
    if (pending !== undefined) {
      return new Promise((resolve) => pending.push({ resolve }))
    }
    if (platform === 'twitch') {
      return this.#queueTwitch(waitKey, userId, generation)
    }
    return this.#queueYouTube({ waitKey, cacheKey, channelId, userId, generation })
  }

  /**
   * A platform's login changed: forget its failures and unavailable columns, drop its queued jobs
   * unsent, and treat answers to requests already made as `transient` (they were asked as the
   * previous login).
   */
  resetPlatform(platform: Platform): void {
    this.#generation[platform] += 1
    for (const key of this.#unknown.keys()) {
      if (key.startsWith(`${platform}:`)) {
        this.#unknown.delete(key)
      }
    }
    if (platform === 'youtube') {
      this.#channelBackoff.clear()
    }
    this.#dropQueued(platform)
  }

  /** Flagging was switched off: drop every queued job unsent, answering its waiters `transient`. */
  cancelQueued(): void {
    this.#dropQueued('twitch')
    this.#dropQueued('youtube')
  }

  #dropQueued(platform: Platform): void {
    const queue = platform === 'twitch' ? this.#twitchQueue : this.#youtubeQueue
    for (const job of queue.splice(0)) {
      this.#resolveWaiters(job.waitKey, { ok: false, reason: 'transient' })
    }
  }

  /** Stop: cancel the timers and settle every waiting lookup as unknown. */
  dispose(): void {
    this.#disposed = true
    clearTimeout(this.#twitchTimer)
    clearTimeout(this.#youtubeTimer)
    this.#twitchQueue.length = 0
    this.#youtubeQueue.length = 0
    for (const key of this.#waiting.keys()) {
      this.#resolveWaiters(key, { ok: false, reason: 'transient' })
    }
  }

  #cached(cacheKey: string): AgeLookup | undefined {
    const created = this.#created.get(cacheKey)
    if (created !== undefined) {
      return { ok: true, created }
    }
    const unknown = this.#unknown.get(cacheKey)
    if (unknown !== undefined && unknown.until > this.#now()) {
      return { ok: false, reason: unknown.reason }
    }
    return undefined
  }

  #cachedYouTube(job: { cacheKey: string; channelId: string }): AgeLookup | undefined {
    return this.#cached(job.cacheKey) ?? this.#cached(columnKey(job))
  }

  /**
   * Hand an answer to everyone waiting on `waitKey`, caching it under `cacheKey` (for `ttl` when it
   * is negative) — unless the platform's login changed since the request, when it is passed on as
   * `transient` and not cached.
   */
  #settle(
    platform: Platform,
    job: { waitKey: string; cacheKey: string; generation: number },
    lookup: AgeLookup,
    ttl?: number
  ): void {
    if (job.generation !== this.#generation[platform]) {
      this.#resolveWaiters(job.waitKey, { ok: false, reason: 'transient' })
      return
    }
    if (lookup.ok) {
      setBounded(this.#created, job.cacheKey, lookup.created)
    } else if (ttl !== undefined) {
      setBounded(this.#unknown, job.cacheKey, { reason: lookup.reason, until: this.#now() + ttl })
    }
    this.#resolveWaiters(job.waitKey, lookup)
  }

  #resolveWaiters(waitKey: string, lookup: AgeLookup): void {
    const waiters = this.#waiting.get(waitKey) ?? []
    this.#waiting.delete(waitKey)
    for (const waiter of waiters) {
      waiter.resolve(lookup)
    }
  }

  #wait(waitKey: string): Promise<AgeLookup> {
    return new Promise((resolve) => {
      this.#waiting.set(waitKey, [{ resolve }])
    })
  }

  #queueTwitch(waitKey: string, userId: string, generation: number): Promise<AgeLookup> {
    if (!this.#deps.twitchLoggedIn()) {
      return Promise.resolve({ ok: false, reason: 'logged-out' })
    }
    if (this.#twitchQueue.length >= TWITCH_QUEUE_CAP) {
      return Promise.resolve({ ok: false, reason: 'overloaded' })
    }
    const result = this.#wait(waitKey)
    this.#twitchQueue.push({ userId, waitKey, generation })
    this.#pumpTwitch()
    return result
  }

  /**
   * Send the next batch: at once when a full one is waiting, else after a short delay so ids
   * arriving together share a call. Never more than one call in flight.
   */
  #pumpTwitch(): void {
    if (this.#twitchBusy || this.#disposed || this.#twitchQueue.length === 0) {
      return
    }
    if (this.#twitchQueue.length >= TWITCH_BATCH) {
      clearTimeout(this.#twitchTimer)
      this.#twitchTimer = undefined
      void this.#flushTwitch()
      return
    }
    this.#twitchTimer ??= setTimeout(() => {
      this.#twitchTimer = undefined
      void this.#flushTwitch()
    }, TWITCH_DELAY_MS)
  }

  async #flushTwitch(): Promise<void> {
    if (this.#twitchBusy) {
      return
    }
    const batch = this.#twitchQueue.splice(0, TWITCH_BATCH)
    if (batch.length === 0) {
      return
    }
    this.#twitchBusy = true
    const settle = (entry: (typeof batch)[number], lookup: AgeLookup, ttl?: number): void => {
      this.#settle('twitch', { ...entry, cacheKey: `twitch:${entry.userId}` }, lookup, ttl)
    }
    const ids = [...new Set(batch.map((entry) => entry.userId))]
    const request = Promise.resolve().then(() => this.#deps.twitchUsers(ids))
    try {
      const users = await withDeadline(request, REQUEST_DEADLINE_MS)
      const found = new Map(users.map((user) => [user.id, user]))
      for (const entry of batch) {
        const user = found.get(entry.userId)
        if (user !== undefined && Number.isFinite(user.createdAt)) {
          const created = { earliestMs: user.createdAt, latestMs: user.createdAt }
          settle(entry, { ok: true, created })
        } else {
          settle(entry, { ok: false, reason: 'not-found' }, NEGATIVE_TTL_MS)
        }
      }
    } catch {
      for (const entry of batch) {
        settle(entry, { ok: false, reason: 'transient' }, TRANSIENT_TTL_MS)
      }
    } finally {
      await ended(request)
      this.#twitchBusy = false
      this.#pumpTwitch()
    }
  }

  #queueYouTube(job: YouTubeJob): Promise<AgeLookup> {
    if (!this.#deps.youtubeLoggedIn()) {
      return Promise.resolve({ ok: false, reason: 'logged-out' })
    }
    if (this.#backedOff(job.channelId)) {
      return Promise.resolve({ ok: false, reason: 'unavailable' })
    }
    if (this.#youtubeQueue.length >= YOUTUBE_QUEUE_CAP) {
      return Promise.resolve({ ok: false, reason: 'overloaded' })
    }
    const result = this.#wait(job.waitKey)
    this.#youtubeQueue.push(job)
    this.#pumpYouTube()
    return result
  }

  #backedOff(channelId: string): boolean {
    const until = this.#channelBackoff.get(channelId)
    return until !== undefined && until > this.#now()
  }

  /**
   * Start the next YouTube request when none is running and the spacing allows. Jobs that no longer
   * need a request (their column closed or backed off, or their account answered meanwhile) are
   * settled first, so they never take a spacing slot.
   */
  #pumpYouTube(): void {
    if (this.#youtubeBusy || this.#youtubeTimer !== undefined || this.#disposed) {
      return
    }
    let job = this.#youtubeQueue.shift()
    while (job !== undefined) {
      const answer = this.#answerWithoutAsking(job)
      if (answer === undefined) {
        break
      }
      this.#resolveWaiters(job.waitKey, answer)
      job = this.#youtubeQueue.shift()
    }
    if (job === undefined) {
      return
    }
    const wait = this.#youtubeLastAt + YOUTUBE_SPACING_MS - this.#now()
    if (wait > 0) {
      this.#youtubeQueue.unshift(job)
      this.#youtubeTimer = setTimeout(() => {
        this.#youtubeTimer = undefined
        this.#pumpYouTube()
      }, wait)
      return
    }
    this.#youtubeBusy = true
    this.#youtubeLastAt = this.#now()
    void this.#runYouTube(job).finally(() => {
      this.#youtubeBusy = false
      this.#pumpYouTube()
    })
  }

  /** A queued job's answer when it no longer needs a request; undefined when it does. */
  #answerWithoutAsking(job: YouTubeJob): AgeLookup | undefined {
    if (!this.#deps.columnOpen(job.channelId)) {
      return { ok: false, reason: 'transient' }
    }
    if (this.#backedOff(job.channelId)) {
      return { ok: false, reason: 'unavailable' }
    }
    return this.#cachedYouTube(job)
  }

  /** One panel request; it keeps the slot (the caller's `busy`) until it has really ended. */
  async #runYouTube(job: YouTubeJob): Promise<void> {
    const request = Promise.resolve().then(() =>
      this.#deps.youtubeJoinedText(job.channelId, job.userId)
    )
    let answer: JoinedTextResult
    try {
      answer = await withDeadline(request, REQUEST_DEADLINE_MS)
    } catch {
      answer = { kind: 'transient' }
    }
    this.#settleYouTube(job, answer)
    await ended(request)
  }

  #settleYouTube(job: YouTubeJob, answer: JoinedTextResult): void {
    if (answer.kind === 'transient') {
      const perColumn = { ...job, cacheKey: columnKey(job) }
      this.#settle('youtube', perColumn, { ok: false, reason: 'transient' }, TRANSIENT_TTL_MS)
      return
    }
    if (answer.kind === 'logged-out') {
      // Signed out since the job was queued: nothing about the account or the column to remember.
      this.#settle('youtube', job, { ok: false, reason: 'logged-out' })
      return
    }
    if (answer.kind === 'unavailable') {
      if (job.generation === this.#generation.youtube) {
        setBounded(this.#channelBackoff, job.channelId, this.#now() + YOUTUBE_CHANNEL_BACKOFF_MS)
      }
      // Per column, so not cached for the account: another column may well have the panel.
      this.#settle('youtube', job, { ok: false, reason: 'unavailable' })
      return
    }
    if (answer.kind === 'no-text') {
      this.#settle('youtube', job, { ok: false, reason: 'not-found' }, NEGATIVE_TTL_MS)
      return
    }
    const created = parseJoinedText(answer.text, this.#now())
    if (created === undefined) {
      this.#noteUnrecognized(answer.text)
      this.#settle('youtube', job, { ok: false, reason: 'unrecognized' }, NEGATIVE_TTL_MS)
      return
    }
    this.#settle('youtube', job, { ok: true, created })
  }

  #noteUnrecognized(text: string): void {
    const shape = textShape(text)
    if (!this.#shapesLogged.has(shape) && this.#shapesLogged.size < 100) {
      this.#shapesLogged.add(shape)
      this.#deps.onUnrecognized?.(shape)
    }
  }
}
