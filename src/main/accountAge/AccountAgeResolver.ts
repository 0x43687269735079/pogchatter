import type { Platform } from '@shared/model'
import { type CreationWindow, parseJoinedText } from '@main/accountAge/ageEvidence'

/** Why an account's age is unknown; every one of them means "take no action". */
export type AgeUnknownReason =
  /** Twitch: not signed in, so Helix can't be asked. */
  | 'logged-out'
  /** YouTube: the channel-activity panel gave nothing (not signed in, not a moderator, failed). */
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
  /**
   * The moderator channel-activity panel's join text for a YouTube author, read through the
   * column's source; undefined when the panel isn't available there.
   */
  youtubeJoinedText(channelId: string, userId: string): Promise<string | undefined>
  /** Told once per distinct shape of join text that couldn't be read. */
  onUnrecognized?: (text: string) => void
  now?: () => number
}

const TWITCH_ID = /^\d{1,20}$/u
const YOUTUBE_ID = /^UC[\w-]{22}$/u

/** Helix takes at most 100 ids per `GET /users`; unseen ids wait this long to share a call. */
const TWITCH_BATCH = 100
const TWITCH_DELAY_MS = 2000
const TWITCH_QUEUE_CAP = 1000
/** One YouTube panel request at a time, at least this far apart, at most this many waiting. */
const YOUTUBE_SPACING_MS = 1500
const YOUTUBE_QUEUE_CAP = 200
/** After a YouTube column's panel gives nothing, it isn't asked again for this long. */
const YOUTUBE_CHANNEL_BACKOFF_MS = 5 * 60_000
/** How long a "not found" or an unreadable join text is remembered; a failure, for an account. */
const NEGATIVE_TTL_MS = 10 * 60_000
const TRANSIENT_TTL_MS = 30_000
/** Accounts remembered, oldest dropped first: creation windows, and the negative answers. */
const CACHE_CAP = 5000

interface Waiter {
  resolve: (lookup: AgeLookup) => void
}

interface YouTubeJob {
  key: string
  channelId: string
  userId: string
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

/** The shape of a join text, for logging it without the number (e.g. "Joined # days ago"). */
function textShape(text: string): string {
  return text.replace(/\d+/gu, '#').slice(0, 64)
}

/**
 * Finds when accounts were created, for account-age rules: Twitch from Helix (exact, batched up
 * to 100 ids), YouTube from the moderator channel-activity panel's relative join text (one
 * request at a time, spaced, per column). Every lookup resolves (never rejects) with a creation
 * window or the reason it is unknown; concurrent lookups of one account share one request.
 *
 * Bounded throughout: queues refuse past their caps (`overloaded`), and the caches keep at most
 * {@link CACHE_CAP} accounts. Creation windows don't expire (creation time doesn't change); "not
 * found" and unreadable text are remembered for 10 minutes, a failure for 30 seconds, a YouTube
 * column whose panel gives nothing for 5 minutes. {@link resetPlatform} forgets the negative
 * answers when that platform's login changes.
 */
export class AccountAgeResolver {
  readonly #deps: AccountAgeResolverDeps
  readonly #now: () => number
  readonly #created = new Map<string, CreationWindow>()
  readonly #unknown = new Map<string, { reason: AgeUnknownReason; until: number }>()
  readonly #waiting = new Map<string, Waiter[]>()
  readonly #twitchQueue: string[] = []
  #twitchTimer: ReturnType<typeof setTimeout> | undefined
  /** A Helix call is in flight: further ids wait in the queue (bounded) for the next one. */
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
    const valid = platform === 'twitch' ? TWITCH_ID.test(userId) : YOUTUBE_ID.test(userId)
    if (!valid) {
      return Promise.resolve({ ok: false, reason: 'invalid-id' })
    }
    const key = `${platform}:${userId}`
    const known = this.#cached(key)
    if (known !== undefined) {
      return Promise.resolve(known)
    }
    if (this.#disposed) {
      return Promise.resolve({ ok: false, reason: 'transient' })
    }
    const pending = this.#waiting.get(key)
    if (pending !== undefined) {
      return new Promise((resolve) => pending.push({ resolve }))
    }
    if (platform === 'twitch') {
      return this.#queueTwitch(key, userId)
    }
    return this.#queueYouTube(key, channelId, userId)
  }

  /** Forget a platform's failures and unavailable columns (its login changed). */
  resetPlatform(platform: Platform): void {
    for (const key of this.#unknown.keys()) {
      if (key.startsWith(`${platform}:`)) {
        this.#unknown.delete(key)
      }
    }
    if (platform === 'youtube') {
      this.#channelBackoff.clear()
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
      this.#settle(key, { ok: false, reason: 'transient' })
    }
  }

  #cached(key: string): AgeLookup | undefined {
    const created = this.#created.get(key)
    if (created !== undefined) {
      return { ok: true, created }
    }
    const unknown = this.#unknown.get(key)
    if (unknown !== undefined && unknown.until > this.#now()) {
      return { ok: false, reason: unknown.reason }
    }
    return undefined
  }

  #settle(key: string, lookup: AgeLookup, ttl?: number): void {
    if (lookup.ok) {
      setBounded(this.#created, key, lookup.created)
    } else if (ttl !== undefined) {
      setBounded(this.#unknown, key, { reason: lookup.reason, until: this.#now() + ttl })
    }
    const waiters = this.#waiting.get(key) ?? []
    this.#waiting.delete(key)
    for (const waiter of waiters) {
      waiter.resolve(lookup)
    }
  }

  #wait(key: string): Promise<AgeLookup> {
    return new Promise((resolve) => {
      this.#waiting.set(key, [{ resolve }])
    })
  }

  #queueTwitch(key: string, userId: string): Promise<AgeLookup> {
    if (!this.#deps.twitchLoggedIn()) {
      return Promise.resolve({ ok: false, reason: 'logged-out' })
    }
    if (this.#twitchQueue.length >= TWITCH_QUEUE_CAP) {
      return Promise.resolve({ ok: false, reason: 'overloaded' })
    }
    const result = this.#wait(key)
    this.#twitchQueue.push(userId)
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
    const ids = this.#twitchQueue.splice(0, TWITCH_BATCH)
    if (ids.length === 0) {
      return
    }
    this.#twitchBusy = true
    try {
      const found = new Map((await this.#deps.twitchUsers(ids)).map((user) => [user.id, user]))
      for (const id of ids) {
        const user = found.get(id)
        const key = `twitch:${id}`
        if (user !== undefined && Number.isFinite(user.createdAt)) {
          const created = { earliestMs: user.createdAt, latestMs: user.createdAt }
          this.#settle(key, { ok: true, created })
        } else {
          this.#settle(key, { ok: false, reason: 'not-found' }, NEGATIVE_TTL_MS)
        }
      }
    } catch {
      for (const id of ids) {
        this.#settle(`twitch:${id}`, { ok: false, reason: 'transient' }, TRANSIENT_TTL_MS)
      }
    } finally {
      this.#twitchBusy = false
      this.#pumpTwitch()
    }
  }

  #queueYouTube(key: string, channelId: string, userId: string): Promise<AgeLookup> {
    const backoffUntil = this.#channelBackoff.get(channelId)
    if (backoffUntil !== undefined && backoffUntil > this.#now()) {
      return Promise.resolve({ ok: false, reason: 'unavailable' })
    }
    if (this.#youtubeQueue.length >= YOUTUBE_QUEUE_CAP) {
      return Promise.resolve({ ok: false, reason: 'overloaded' })
    }
    const result = this.#wait(key)
    this.#youtubeQueue.push({ key, channelId, userId })
    this.#pumpYouTube()
    return result
  }

  /** Start the next YouTube request when none is running and the spacing allows. */
  #pumpYouTube(): void {
    if (this.#youtubeBusy || this.#youtubeTimer !== undefined || this.#disposed) {
      return
    }
    const job = this.#youtubeQueue.shift()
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

  async #runYouTube(job: YouTubeJob): Promise<void> {
    const backoffUntil = this.#channelBackoff.get(job.channelId)
    if (backoffUntil !== undefined && backoffUntil > this.#now()) {
      this.#settle(job.key, { ok: false, reason: 'unavailable' })
      return
    }
    let text: string | undefined
    try {
      text = await this.#deps.youtubeJoinedText(job.channelId, job.userId)
    } catch {
      this.#settle(job.key, { ok: false, reason: 'transient' }, TRANSIENT_TTL_MS)
      return
    }
    if (text === undefined) {
      setBounded(this.#channelBackoff, job.channelId, this.#now() + YOUTUBE_CHANNEL_BACKOFF_MS)
      this.#settle(job.key, { ok: false, reason: 'unavailable' })
      return
    }
    const created = parseJoinedText(text, this.#now())
    if (created === undefined) {
      const shape = textShape(text)
      if (!this.#shapesLogged.has(shape) && this.#shapesLogged.size < 100) {
        this.#shapesLogged.add(shape)
        this.#deps.onUnrecognized?.(shape)
      }
      this.#settle(job.key, { ok: false, reason: 'unrecognized' }, NEGATIVE_TTL_MS)
      return
    }
    this.#settle(job.key, { ok: true, created })
  }
}
