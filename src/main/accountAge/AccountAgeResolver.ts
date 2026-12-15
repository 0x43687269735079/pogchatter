import type { Platform } from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { RequestSlot, type SlotOutcome } from '@main/RequestSlot'
import {
  type CreationWindow,
  type JoinedTextResult,
  parseJoinedText
} from '@main/accountAge/ageEvidence'
import {
  PANEL_BACKGROUND_QUEUE_CAP,
  PanelQueueFullError,
  PanelRequestSkipped,
  type PanelOwner,
  type PanelRevokeScope,
  type PanelScheduler
} from '@main/accountAge/PanelScheduler'
import type { TwitchUserAgeOutcome } from '@main/accountAge/twitchUsers'
import type { YouTubeAuthPhase } from '@main/sources/youtube/YouTubeAuthManager'
import type { StreamTarget } from '@main/sources/ChatSource'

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
  /** Too many lookups waiting: this one was not queued, or waited too long and was given up. */
  | 'overloaded'
  /** Not an account id (a YouTube author can arrive with only a display name). */
  | 'invalid-id'

export type AgeLookup =
  | { ok: true; created: CreationWindow }
  | { ok: false; reason: AgeUnknownReason }

export interface AccountAgeResolverDeps {
  /**
   * Helix users by id (at most 100): what Helix said about each account it returned; an account
   * it didn't return is absent. Throws on failure and on an answer that isn't Helix's shape.
   * Aborting `signal` must cancel the request.
   */
  twitchUsers(
    ids: readonly string[],
    signal: AbortSignal
  ): Promise<ReadonlyMap<string, TwitchUserAgeOutcome>>
  twitchLoggedIn(): boolean
  /** `restoring` while stored cookies are still being restored at startup. */
  youtubePhase(): YouTubeAuthPhase
  /** Whether a column is still open; a closed column's lookups are answered without asking. */
  columnOpen(channelId: string): boolean
  /** The stream a YouTube column's panel requests are about right now; read when a lookup queues. */
  youtubeTarget(channelId: string): StreamTarget | undefined
  /**
   * The moderator channel-activity panel's join text for a YouTube author, read through a column
   * about `target` (its {@link youtubeTarget} when the lookup queued). Called inside the panel
   * scheduler's request signal; `signal` is that same signal. Throws {@link PanelRequestSkipped}
   * when the column has moved to another stream since.
   */
  youtubeJoinedText(
    channelId: string,
    userId: string,
    signal: AbortSignal,
    target: StreamTarget | undefined
  ): Promise<JoinedTextResult>
  /** Told once per distinct shape of join text that couldn't be read (letters and digits masked). */
  onUnrecognized?: (shape: string) => void
  /**
   * Told when a Helix request kept running after it was aborted (its slot stays taken), and when
   * a panel answer could not be processed.
   */
  onFault?: (why: string) => void
  now?: () => number
}

/** Helix takes at most 100 ids per `GET /users`; unseen ids wait this long to share a call. */
const TWITCH_BATCH = 100
const TWITCH_DELAY_MS = 2000
/** How many lookups may wait for a request, per platform. */
const QUEUE_CAP: Record<Platform, number> = { twitch: 1000, youtube: PANEL_BACKGROUND_QUEUE_CAP }
/** How long a lookup may wait for its request to start before it is given up as `overloaded`. */
const RESIDENCE_MS: Record<Platform, number> = { twitch: 30_000, youtube: 120_000 }
/** After a YouTube column's panel is unavailable, it isn't asked again for this long. */
const YOUTUBE_CHANNEL_BACKOFF_MS = 5 * 60_000
/** A request is aborted after this long, and its slot given up on this long after that. */
const REQUEST_DEADLINE_MS = 15_000
const ABORT_GRACE_MS = 2000
/** How long a "not found" or an unreadable join text is remembered; a failure, for an account. */
const NEGATIVE_TTL_MS = 10 * 60_000
const TRANSIENT_TTL_MS = 30_000
/** Accounts remembered, oldest dropped first: creation windows, and the negative answers. */
const CACHE_CAP = 5000

const PLATFORMS: readonly Platform[] = ['twitch', 'youtube']

/**
 * One lookup that needs a request, and everyone waiting for it. It is live while it is the entry
 * under its `waitKey`; anything that revokes it (its column closing, a login change, flagging
 * switched off, its wait running out) removes that entry, after which its request, if one is still
 * sent or answered, counts for nothing.
 */
interface Job {
  waitKey: string
  platform: Platform
  channelId: string
  userId: string
  /** The column and which opening of it; this very object names the job to the panel scheduler. */
  owner: PanelOwner
  /** YouTube: the stream the column was on when the lookup queued; the request asks about it. */
  target: StreamTarget | undefined
  queuedAt: number
  /** Its request has been started (YouTube) or its batch sent (Twitch). */
  started: boolean
  /** YouTube: queued while the login was still being restored, so held back unsent. */
  parked: boolean
  waiters: Array<(lookup: AgeLookup) => void>
}

interface Remembered {
  reason: AgeUnknownReason
  until: number
}

function unknown(reason: AgeUnknownReason): AgeLookup {
  return { ok: false, reason }
}

/** Resolves once `work` has ended, whichever way. */
function ended(work: Promise<unknown>): Promise<void> {
  return work.then(
    () => undefined,
    () => undefined
  )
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
 * text (through the shared {@link PanelScheduler}: one panel request at a time, ≥4 s apart, asked
 * through the chat's column). Every lookup resolves (never rejects) with a creation window or the
 * reason it is unknown.
 *
 * Ownership: a lookup belongs to one opening of its column, one login of its platform and one
 * period of flagging being on. Concurrent lookups share a request only within all three, so a
 * reopened column, a new login or flagging switched back on never joins work started before.
 * {@link onColumnsRetained}, {@link onAuthChanged} and {@link disableFlagging} answer the lookups
 * they end at once (`transient`), drop the queued ones unsent, and abort the request in flight
 * when nobody is left waiting for it. An answer is passed on and remembered only for lookups that
 * are still owned when it arrives.
 *
 * Bounded throughout: at most 1,000 Twitch and 30 YouTube lookups wait (`overloaded` past that),
 * a lookup that has waited 30 s (Twitch) or 120 s (YouTube) without its request starting is given
 * up as `overloaded`, each request is aborted at 15 s and answered at the latest 2 s later, and the
 * caches keep at most {@link CACHE_CAP} accounts each. Creation windows don't expire; "not found"
 * and unreadable wording are remembered for 10 minutes, a failed or inconclusive answer for 30
 * seconds (for the account on Twitch, for the account in that column on YouTube), a column whose
 * panel is refused for 5 minutes.
 */
export class AccountAgeResolver {
  readonly #deps: AccountAgeResolverDeps
  readonly #panels: PanelScheduler
  readonly #now: () => number
  readonly #created: Record<Platform, Map<string, CreationWindow>> = {
    twitch: new Map(),
    youtube: new Map()
  }
  /** Negative answers per account id. */
  readonly #unknown: Record<Platform, Map<string, Remembered>> = {
    twitch: new Map(),
    youtube: new Map()
  }
  /** YouTube failures per account and column, since their cause is per column. */
  readonly #columnUnknown = new Map<string, Remembered>()
  /** Per column, until when its panel is not asked, and the stream it was refused on. */
  readonly #channelBackoff = new Map<string, { until: number; revision: number | undefined }>()
  /** Live jobs by wait key, oldest first. */
  readonly #jobs: Record<Platform, Map<string, Job>> = { twitch: new Map(), youtube: new Map() }
  /** Which opening of a column this is: a number no other opening of any column has. */
  readonly #columnEpochs = new Map<string, number>()
  /** The columns last reported open: one missing from the next report has closed. */
  #openColumns: ReadonlySet<string> = new Set()
  #epochSeq = 0
  readonly #authGen: Record<Platform, number> = { twitch: 0, youtube: 0 }
  #flagEpoch = 0
  /** Twitch jobs whose batch hasn't been sent, oldest first; only live jobs. */
  readonly #twitchQueue: Job[] = []
  readonly #twitchSlot: RequestSlot
  /** The batch whose Helix call is out. */
  #twitchBatch: Job[] | undefined
  /** A Helix call is out, or one that ignored its abort hasn't ended yet. */
  #twitchBusy = false
  #twitchTimer: ReturnType<typeof setTimeout> | undefined
  #expiryTimer: ReturnType<typeof setTimeout> | undefined
  readonly #shapesLogged = new Set<string>()
  #disposed = false

  /**
   * Args:
   *   deps: The platform boundaries.
   *   panels: The app's one YouTube panel scheduler, shared with the user cards.
   */
  constructor(deps: AccountAgeResolverDeps, panels: PanelScheduler) {
    this.#deps = deps
    this.#panels = panels
    this.#now = deps.now ?? Date.now
    this.#twitchSlot = new RequestSlot({
      deadlineMs: REQUEST_DEADLINE_MS,
      abortGraceMs: ABORT_GRACE_MS,
      ...(deps.onFault !== undefined ? { onFault: deps.onFault } : {})
    })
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
    const known = this.#answerNow(platform, channelId, userId)
    if (known !== undefined) {
      return Promise.resolve(known)
    }
    const target = platform === 'youtube' ? this.#deps.youtubeTarget(channelId) : undefined
    const waitKey = this.#waitKey(platform, channelId, userId, target)
    const jobs = this.#jobs[platform]
    const existing = jobs.get(waitKey)
    if (existing !== undefined) {
      return new Promise((resolve) => existing.waiters.push(resolve))
    }
    if (this.#waitingCount(platform) >= QUEUE_CAP[platform]) {
      return Promise.resolve(unknown('overloaded'))
    }
    return new Promise((resolve) => {
      const job: Job = {
        waitKey,
        platform,
        channelId,
        userId,
        owner: { channelId, columnEpoch: this.#columnEpoch(channelId) },
        target,
        queuedAt: this.#now(),
        started: false,
        parked: false,
        waiters: [resolve]
      }
      jobs.set(waitKey, job)
      this.#armExpiry()
      if (platform === 'twitch') {
        this.#twitchQueue.push(job)
        this.#pumpTwitch()
      } else {
        this.#queueYouTube(job)
      }
    })
  }

  /**
   * A platform's login changed (for YouTube, also when the startup restore ended): forget its
   * failures and unavailable columns, answer its waiting lookups `transient`, drop its queued jobs
   * unsent and abort its request in flight (it was asked as the previous login). A YouTube login
   * change stops every column's panel work, the user cards' too, lookups there or not.
   */
  onAuthChanged(platform: Platform): void {
    this.#authGen[platform] += 1
    this.#unknown[platform].clear()
    if (platform === 'youtube') {
      this.#columnUnknown.clear()
      this.#channelBackoff.clear()
      this.#revokeEveryColumnsPanels()
    }
    this.#revoke(platform, () => true, unknown('transient'), 'all')
  }

  /** Stop the panel work, of every kind, of every column that is open or was looked up in. */
  #revokeEveryColumnsPanels(): void {
    for (const channelId of new Set([...this.#openColumns, ...this.#columnEpochs.keys()])) {
      this.#panels.revoke(channelId, 'all')
    }
  }

  /**
   * The open columns are now exactly these: every other column's lookups are answered
   * `transient`, its queued jobs dropped unsent and its panel request in flight aborted. A column
   * opened again under the same id is a new opening and shares nothing with the closed one. The
   * closed column's other panel requests (a user card's) are stopped with it, whether or not a
   * lookup was ever made there.
   */
  onColumnsRetained(openChannelIds: readonly string[]): void {
    const open = new Set(openChannelIds)
    const closed = new Set<string>()
    for (const channelId of [...this.#openColumns, ...this.#columnEpochs.keys()]) {
      if (!open.has(channelId)) {
        closed.add(channelId)
      }
    }
    this.#openColumns = open
    for (const channelId of closed) {
      this.#columnEpochs.delete(channelId)
      this.#panels.revoke(channelId)
    }
    if (closed.size === 0) {
      return
    }
    for (const platform of PLATFORMS) {
      this.#revoke(platform, (job) => closed.has(job.channelId), unknown('transient'), 'all')
    }
  }

  /**
   * Flagging was switched off: answer every waiting lookup `transient`, drop every queued job
   * unsent and abort the lookups' requests in flight. Lookups made afterwards (flagging is on
   * again) are new work. A user card's panel request is not a lookup and is left alone.
   */
  disableFlagging(): void {
    this.#flagEpoch += 1
    this.#revokeAll('background')
  }

  /**
   * Stop: cancel the timers, settle every waiting lookup as unknown, abort the requests, and stop
   * every column's panel work, the user cards' too.
   */
  dispose(): void {
    this.#disposed = true
    clearTimeout(this.#twitchTimer)
    clearTimeout(this.#expiryTimer)
    this.#twitchTimer = undefined
    this.#expiryTimer = undefined
    this.#revokeEveryColumnsPanels()
    this.#revokeAll('all')
  }

  /**
   * A lookup's answer when no request is needed (or allowed), in the order that matters: a
   * signed-out platform and a backed-off column are said as such even when an older negative
   * answer is still remembered for the account.
   */
  #answerNow(platform: Platform, channelId: string, userId: string): AgeLookup | undefined {
    if (!isAccountId(platform, userId)) {
      return unknown('invalid-id')
    }
    if (this.#disposed) {
      return unknown('transient')
    }
    if (this.#signedOut(platform)) {
      return unknown('logged-out')
    }
    const created = this.#created[platform].get(userId)
    if (created !== undefined) {
      return { ok: true, created }
    }
    if (platform === 'youtube' && this.#backedOff(channelId)) {
      return unknown('unavailable')
    }
    const reason = this.#rememberedReason(platform, channelId, userId)
    if (reason !== undefined) {
      return unknown(reason)
    }
    return this.#deps.columnOpen(channelId) ? undefined : unknown('transient')
  }

  #signedOut(platform: Platform): boolean {
    return platform === 'twitch'
      ? !this.#deps.twitchLoggedIn()
      : this.#deps.youtubePhase() === 'logged-out'
  }

  /** Backed off for the stream the column is on now; a refusal of an earlier stream doesn't count. */
  #backedOff(channelId: string): boolean {
    const backoff = this.#channelBackoff.get(channelId)
    return (
      backoff !== undefined &&
      backoff.until > this.#now() &&
      this.#streamIsCurrent(channelId, backoff.revision)
    )
  }

  /** Whether the column is still on the stream `revision` names (or still on none). */
  #streamIsCurrent(channelId: string, revision: number | undefined): boolean {
    return this.#deps.youtubeTarget(channelId)?.revision === revision
  }

  #rememberedReason(
    platform: Platform,
    channelId: string,
    userId: string
  ): AgeUnknownReason | undefined {
    const now = this.#now()
    const account = this.#unknown[platform].get(userId)
    if (account !== undefined && account.until > now) {
      return account.reason
    }
    const column = this.#columnUnknown.get(JSON.stringify([userId, channelId]))
    return platform === 'youtube' && column !== undefined && column.until > now
      ? column.reason
      : undefined
  }

  #columnEpoch(channelId: string): number {
    let epoch = this.#columnEpochs.get(channelId)
    if (epoch === undefined) {
      this.#epochSeq += 1
      epoch = this.#epochSeq
      this.#columnEpochs.set(channelId, epoch)
    }
    return epoch
  }

  /** What lookups must share to share a request; an array, so no part runs into the next. */
  #waitKey(
    platform: Platform,
    channelId: string,
    userId: string,
    target: StreamTarget | undefined
  ): string {
    return JSON.stringify([
      platform,
      userId,
      channelId,
      this.#columnEpoch(channelId),
      this.#authGen[platform],
      this.#flagEpoch,
      target?.revision ?? null
    ])
  }

  #owns(job: Job): boolean {
    return this.#jobs[job.platform].get(job.waitKey) === job
  }

  /** Lookups waiting for a request to start. */
  #waitingCount(platform: Platform): number {
    if (platform === 'twitch') {
      return this.#twitchQueue.length
    }
    let waiting = 0
    for (const job of this.#jobs.youtube.values()) {
      waiting += job.started ? 0 : 1
    }
    return waiting
  }

  /** Answer everyone waiting on a job, once, and end the job. */
  #answer(job: Job, lookup: AgeLookup): void {
    if (this.#owns(job)) {
      this.#jobs[job.platform].delete(job.waitKey)
    }
    for (const resolve of job.waiters.splice(0)) {
      resolve(lookup)
    }
  }

  /**
   * End the live jobs of a platform that match: answer them, take them out of the queues so they
   * hold no place and are never sent, and abort a request nobody is left waiting for. `scope`
   * says whether the user cards' panel requests of those jobs' columns stop with them (`all`) or
   * only the lookups' own (`background`).
   */
  #revoke(
    platform: Platform,
    matches: (job: Job) => boolean,
    lookup: AgeLookup,
    scope: PanelRevokeScope
  ): void {
    const channels = new Set<string>()
    for (const job of this.#jobs[platform].values()) {
      if (matches(job)) {
        channels.add(job.channelId)
        this.#answer(job, lookup)
      }
    }
    if (platform === 'youtube') {
      for (const channelId of channels) {
        this.#panels.revoke(channelId, scope)
      }
      return
    }
    this.#pruneTwitchQueue()
    if (this.#twitchBatch !== undefined && !this.#twitchBatch.some((job) => this.#owns(job))) {
      this.#twitchSlot.abort(new Error('account-age lookups revoked'))
    }
  }

  #revokeAll(scope: PanelRevokeScope): void {
    for (const platform of PLATFORMS) {
      this.#revoke(platform, () => true, unknown('transient'), scope)
    }
  }

  #pruneTwitchQueue(): void {
    const live = this.#twitchQueue.filter((job) => this.#owns(job))
    this.#twitchQueue.length = 0
    this.#twitchQueue.push(...live)
  }

  /** Wake when the longest-waiting lookup has waited its limit; see {@link #expire}. */
  #armExpiry(): void {
    if (this.#expiryTimer !== undefined || this.#disposed) {
      return
    }
    let next: number | undefined
    for (const platform of PLATFORMS) {
      for (const job of this.#jobs[platform].values()) {
        if (!job.started) {
          next = Math.min(next ?? Number.POSITIVE_INFINITY, job.queuedAt + RESIDENCE_MS[platform])
          break
        }
      }
    }
    if (next === undefined) {
      return
    }
    // One past the limit: a request that starts exactly at the limit (the last of a full YouTube
    // queue, 30 turns of 4 s after it was queued) is still in time.
    this.#expiryTimer = setTimeout(
      () => {
        this.#expiryTimer = undefined
        this.#expire()
        this.#armExpiry()
      },
      Math.max(0, next + 1 - this.#now())
    )
  }

  /**
   * Give up the lookups that have waited longer than their limit without their request starting:
   * `overloaded`, which the chat is told once. One held back for the login restore is `transient`
   * instead: it waited for the login, not behind other lookups. Each leaves its queue as it is
   * given up, so its place is free for the next lookup even while a request holds the slot.
   */
  #expire(): void {
    const now = this.#now()
    for (const platform of PLATFORMS) {
      for (const job of this.#jobs[platform].values()) {
        if (!job.started && now - job.queuedAt > RESIDENCE_MS[platform]) {
          this.#answer(job, unknown(job.parked ? 'transient' : 'overloaded'))
          this.#panels.withdraw(job.owner)
        }
      }
    }
    this.#pruneTwitchQueue()
  }

  /**
   * Arrange the next Helix call: as soon as this turn ends when a full batch is waiting, else
   * after a short delay so ids arriving together share a call. Never more than one call in flight.
   */
  #pumpTwitch(): void {
    if (this.#twitchBusy || this.#disposed || this.#twitchQueue.length === 0) {
      return
    }
    if (this.#twitchQueue.length >= TWITCH_BATCH) {
      clearTimeout(this.#twitchTimer)
      this.#twitchTimer = undefined
      // Not within this turn: whoever revokes these lookups before it ends must find them unsent.
      queueMicrotask(() => {
        void this.#flushTwitch()
      })
      return
    }
    this.#twitchTimer ??= setTimeout(() => {
      this.#twitchTimer = undefined
      void this.#flushTwitch()
    }, TWITCH_DELAY_MS)
  }

  /** Send one batch of the lookups still wanted; the slot is kept until the call really ends. */
  async #flushTwitch(): Promise<void> {
    if (this.#twitchBusy || this.#disposed) {
      return
    }
    const batch = this.#takeTwitchBatch()
    if (batch.length === 0) {
      this.#pumpTwitch()
      return
    }
    this.#twitchBusy = true
    this.#twitchBatch = batch
    const ids = [...new Set(batch.map((job) => job.userId))]
    let work: Promise<unknown> = Promise.resolve()
    const outcome = await this.#twitchSlot.run((signal) => {
      const request = this.#deps.twitchUsers(ids, signal)
      work = request
      return request
    })
    this.#settleTwitch(batch, outcome)
    if (!outcome.ok && outcome.reason === 'quarantined') {
      // The call ignored its abort and still holds the slot: no second call beside it.
      await ended(work)
    }
    this.#twitchBatch = undefined
    this.#twitchBusy = false
    this.#pumpTwitch()
  }

  /** The next batch, checked right before it is sent: a lookup whose column is gone isn't asked. */
  #takeTwitchBatch(): Job[] {
    const batch: Job[] = []
    for (const job of this.#twitchQueue.splice(0, TWITCH_BATCH)) {
      if (this.#deps.columnOpen(job.channelId)) {
        job.started = true
        batch.push(job)
      } else {
        this.#answer(job, unknown('transient'))
      }
    }
    return batch
  }

  /**
   * Pass a Helix answer on to the lookups of its batch that are still owned. Only an account
   * missing from a well-formed answer is "not found"; a failed, timed-out or malformed answer and
   * an unusable creation time say nothing certain, and are remembered only briefly.
   */
  #settleTwitch(
    batch: readonly Job[],
    outcome: SlotOutcome<ReadonlyMap<string, TwitchUserAgeOutcome>>
  ): void {
    for (const job of batch) {
      if (!this.#owns(job)) {
        continue
      }
      const user = outcome.ok ? outcome.value.get(job.userId) : undefined
      if (!outcome.ok || user?.kind === 'invalid-date') {
        this.#remember(this.#unknown.twitch, job.userId, 'transient', TRANSIENT_TTL_MS)
        this.#answer(job, unknown('transient'))
      } else if (user === undefined) {
        this.#remember(this.#unknown.twitch, job.userId, 'not-found', NEGATIVE_TTL_MS)
        this.#answer(job, unknown('not-found'))
      } else {
        const created = { earliestMs: user.createdAt, latestMs: user.createdAt }
        setBounded(this.#created.twitch, job.userId, created)
        this.#answer(job, { ok: true, created })
      }
    }
  }

  #remember(
    cache: Map<string, Remembered>,
    key: string,
    reason: AgeUnknownReason,
    ttl: number
  ): void {
    setBounded(cache, key, { reason, until: this.#now() + ttl })
  }

  /**
   * Hand a job to the panel scheduler. While the login is still being restored it is held back
   * instead (asked now, it would be answered "signed out"): the end of the restore is a login
   * change, which answers it, and the author's next message asks as the restored login.
   *
   * An answer that can't be processed (a callback or the reading of it throws) is `transient` for
   * the job and reported through `onFault`: the job never stays unanswered.
   */
  #queueYouTube(job: Job): void {
    if (this.#deps.youtubePhase() === 'restoring') {
      job.parked = true
      return
    }
    void this.#panels
      .request(job.owner, (signal) => this.#askYouTube(job, signal), 'background')
      .then((outcome) => {
        this.#onPanelOutcome(job, outcome)
      })
      .catch((error: unknown) => {
        this.#answer(job, unknown('transient'))
        // Only what kind of error: its message may quote what was being read.
        const kind = error instanceof Error ? error.name : typeof error
        this.#deps.onFault?.(`a panel answer could not be processed (${kind})`)
      })
      // The fault report itself failed: there is nowhere left to report that to.
      .catch(() => undefined)
  }

  /**
   * A job's turn at the panel. Checked again before anything is sent, one step after the turn
   * began so that a job revoked in the very turn it was queued in is seen as revoked: a job that
   * is no longer owned, or that can be answered without asking by now, sends nothing and gives
   * its turn back.
   */
  async #askYouTube(job: Job, signal: AbortSignal): Promise<JoinedTextResult> {
    job.started = true
    await Promise.resolve()
    if (!this.#owns(job)) {
      throw new PanelRequestSkipped()
    }
    const known = this.#answerNow('youtube', job.channelId, job.userId)
    if (known !== undefined) {
      this.#answer(job, known)
      throw new PanelRequestSkipped()
    }
    return this.#deps.youtubeJoinedText(job.channelId, job.userId, signal, job.target)
  }

  #onPanelOutcome(job: Job, outcome: SlotOutcome<JoinedTextResult>): void {
    if (!this.#owns(job)) {
      return
    }
    if (outcome.ok) {
      this.#settleYouTube(job, outcome.value)
    } else if (outcome.error instanceof PanelQueueFullError) {
      this.#answer(job, unknown('overloaded'))
    } else if (outcome.error instanceof PanelRequestSkipped) {
      // The column moved to another stream before the turn came: nothing was asked, so nothing
      // is remembered, and a lookup made since asks about the new stream.
      this.#answer(job, unknown('transient'))
    } else if (outcome.reason === 'aborted') {
      this.#answer(job, unknown('transient'))
    } else {
      // Failed, timed out, or still running after its abort.
      this.#settleYouTube(job, { kind: 'transient' })
    }
  }

  /** Pass a panel answer on to a job that is still owned, remembering what it established. */
  #settleYouTube(job: Job, answer: JoinedTextResult): void {
    switch (answer.kind) {
      case 'transient':
      case 'unexpected-shape': {
        // Inconclusive, for this account in this column: never "not found", never a column backoff.
        // Remembered only while the column is on the stream it was asked about: after a move, the
        // next lookup asks about the new stream.
        if (this.#streamIsCurrent(job.channelId, job.target?.revision)) {
          const key = JSON.stringify([job.userId, job.channelId])
          this.#remember(this.#columnUnknown, key, 'transient', TRANSIENT_TTL_MS)
        }
        this.#answer(job, unknown('transient'))
        return
      }
      case 'identity-changed':
        // Asked as a login that has since changed: nothing to tell anyone, nothing to remember.
        this.#answer(job, unknown('transient'))
        return
      case 'logged-out':
        // Signed out since the job was queued: nothing about the account or the column to remember.
        this.#answer(job, unknown('logged-out'))
        return
      case 'unavailable':
        this.#backOff(job)
        return
      case 'no-text':
        this.#remember(this.#unknown.youtube, job.userId, 'not-found', NEGATIVE_TTL_MS)
        this.#answer(job, unknown('not-found'))
        return
      case 'text':
        this.#settleJoinedText(job, answer.text)
    }
  }

  /**
   * The column's panel was refused: back the column off and answer everything waiting on it now,
   * so its queued jobs take no turn. Per column and the stream it was refused on, so not
   * remembered for the account (another column may well have the panel) nor for the column's next
   * stream.
   */
  #backOff(job: Job): void {
    setBounded(this.#channelBackoff, job.channelId, {
      until: this.#now() + YOUTUBE_CHANNEL_BACKOFF_MS,
      revision: job.target?.revision
    })
    this.#answer(job, unknown('unavailable'))
    const sameColumn = (other: Job): boolean => other.channelId === job.channelId
    this.#revoke('youtube', sameColumn, unknown('unavailable'), 'background')
  }

  #settleJoinedText(job: Job, text: string): void {
    const created = parseJoinedText(text, this.#now())
    if (created === undefined) {
      this.#noteUnrecognized(text)
      this.#remember(this.#unknown.youtube, job.userId, 'unrecognized', NEGATIVE_TTL_MS)
      this.#answer(job, unknown('unrecognized'))
      return
    }
    setBounded(this.#created.youtube, job.userId, created)
    this.#answer(job, { ok: true, created })
  }

  #noteUnrecognized(text: string): void {
    const shape = textShape(text)
    if (!this.#shapesLogged.has(shape) && this.#shapesLogged.size < 100) {
      this.#shapesLogged.add(shape)
      this.#deps.onUnrecognized?.(shape)
    }
  }
}
