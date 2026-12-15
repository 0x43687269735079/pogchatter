import type {
  ChannelInfo,
  ChatAction,
  ChatEvent,
  ChatMessage,
  ClearTarget,
  EmoteLink,
  EmoteLinkTarget,
  Platform,
  SendReply,
  SourceStatus,
  UserModerationActivity,
  UserProfile
} from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { linkedKeys } from '@shared/emoteLinks'
import { legacyStreamerKey } from '@shared/streamerKey'
import type {
  ChatSource,
  CurrentStream,
  StreamTarget,
  UnattendedBanResult
} from '@main/sources/ChatSource'
import { channelId } from '@main/sources/channelId'
import type { JoinedTextResult } from '@main/accountAge/ageEvidence'

/** A source's emote identity: the platform + channel id its third-party emotes load under. */
export interface EmoteScope {
  platform: Platform
  channelId: string
}

/** A scope's `platform:channelId` key. */
function scopeKey(scope: EmoteScope): string {
  return `${scope.platform}:${scope.channelId}`
}

/** Plain code-unit order, the same on every machine and locale (never `localeCompare`). */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

/** How a channel is linked to another: by streamer name, by a stored link, both, or neither. */
function linkKind(automatic: boolean, stored: boolean): EmoteLinkTarget['link'] {
  if (automatic) {
    return stored ? 'both' : 'automatic'
  }
  return stored ? 'manual' : 'none'
}

/**
 * How long a source's lifecycle queue waits for one `connect()` or `disconnect()` before it moves
 * on without it. A YouTube connect is the anonymous client, the video resolution, `getInfo` and
 * the page snapshot (6 s at most per fetch), so a healthy one ends well inside this.
 */
const LIFECYCLE_BOUND_MS = 30_000

/** How a bounded lifecycle call ended. */
type Outcome = { kind: 'done' } | { kind: 'failed'; error: unknown } | { kind: 'timed-out' }

/**
 * `work`'s outcome, or `timed-out` once `ms` have passed. Never rejects. The timeout does not
 * stop the work: its late outcome is ignored here (a late rejection does not go unhandled).
 */
function within(work: Promise<void>, ms: number): Promise<Outcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ kind: 'timed-out' })
    }, ms)
    timer.unref()
    work.then(
      () => {
        clearTimeout(timer)
        resolve({ kind: 'done' })
      },
      (error: unknown) => {
        clearTimeout(timer)
        resolve({ kind: 'failed', error })
      }
    )
  })
}

/**
 * Owns the set of active chat sources and fans their events out to one sink.
 *
 * Source lifecycles:
 * - Each source has its own queue. A `connect()` starts only once the connect before it and every
 *   `disconnect()` asked of that source have settled, or have run past
 *   {@link LIFECYCLE_BOUND_MS}; one source's stalled step never delays another source.
 * - A stop is never queued: a reconnect or a removal calls `disconnect()` at once, also over a
 *   connect still in flight, because that is what cancels it. {@link reconnectByPlatform} and
 *   {@link reconnectAll} stop every affected source before the call returns and before any of
 *   them connects again, so none keeps reading with the old session while another is slow.
 * - At most one reconnect waits per source: asking again while it waits joins it.
 * - Once a removal has been asked for, the source is not connected again (unless the removal
 *   fails).
 * - A connect that fails, or has not settled within the bound, is shown as an error on its column
 *   unless the source was stopped, connected again or removed meanwhile, and {@link list} shows
 *   it too until the source reports a status of its own or a later connect succeeds (a failed
 *   stop is shown the same way). The bound is per step,
 *   so a reconnect can take three of them (90 s) before it is given up on: waiting for a stalled
 *   earlier connect, then for the stop, then for its own connect.
 */
export class SourceManager {
  readonly #sources = new Map<string, ChatSource>()
  readonly #labels = new Map<string, string>()
  readonly #detachers = new Map<string, () => void>()
  /** Per source, the last lifecycle step queued; absent while the queue is idle. */
  readonly #queueTails = new WeakMap<ChatSource, Promise<void>>()
  /** Per source, the reconnect that is waiting for its turn (its connect has not started). */
  readonly #reconnectsWaiting = new WeakMap<ChatSource, Promise<void>>()
  /** Per source, the latest `disconnect()` asked of it, bounded. */
  readonly #stops = new WeakMap<ChatSource, Promise<Outcome>>()
  /**
   * Per source, a count of its stops and connects: a connect's failure or timeout is still its
   * own while the count is unchanged.
   */
  readonly #lifecycleSeq = new WeakMap<ChatSource, number>()
  /** Sources whose removal has been asked for and has not failed: never connected again. */
  readonly #removing = new WeakSet<ChatSource>()
  /**
   * Per source, the lifecycle failure last shown on its column, until the source reports a status
   * of its own or a later connect succeeds. {@link list} shows it in place of the source's status.
   */
  readonly #failures = new WeakMap<ChatSource, SourceStatus>()
  readonly #onEvent: (event: ChatEvent) => void
  readonly #onDuplicate: (channelId: string) => void
  readonly #onScopeReleased: (scope: EmoteScope) => void
  readonly #onIdentityResolved: (
    sourceId: string,
    identity: { streamerKey: string; creatorId?: string }
  ) => void
  /** Source ids that have already reported a resolved identity, so it fires only once each. */
  /** The creator id last reported per source, so an owner change is reported again. */
  readonly #identityReported = new Map<string, string>()

  constructor(
    onEvent: (event: ChatEvent) => void,
    onDuplicate: (channelId: string) => void = () => {},
    onScopeReleased: (scope: EmoteScope) => void = () => {},
    onIdentityResolved: (
      sourceId: string,
      identity: { streamerKey: string; creatorId?: string }
    ) => void = () => {}
  ) {
    this.#onEvent = onEvent
    this.#onDuplicate = onDuplicate
    this.#onScopeReleased = onScopeReleased
    this.#onIdentityResolved = onIdentityResolved
  }

  async add(source: ChatSource, label: string): Promise<void> {
    this.#sources.set(source.id, source)
    this.#labels.set(source.id, label)
    // Keep references to detach on remove/dispose, so a late event from an in-flight
    // operation on a removed source can't reach the renderer.
    const onMessage = (message: ChatMessage): void => {
      this.#onEvent({ kind: 'message', channelId: source.id, message })
    }
    const onReplace = (message: ChatMessage): void => {
      this.#onEvent({ kind: 'replace', channelId: source.id, message })
    }
    const onStatus = (status: SourceStatus): void => {
      this.#failures.delete(source)
      this.#onEvent({ kind: 'status', channelId: source.id, status })
      this.#reportIdentityIfResolved(source)
    }
    const onClear = (target: ClearTarget): void => {
      this.#onEvent({ kind: 'clear', channelId: source.id, target })
    }
    const onRestriction = (reason: string | undefined): void => {
      this.#onEvent({ kind: 'sendRestriction', channelId: source.id, reason })
    }
    // Re-announce too: a new video can put the source on another emote scope, or on one already
    // loaded, and a creator found with it can change its streamer key, so links move.
    const onResolved = (videoId: string): void => {
      this.#dedupeResolved(videoId)
      this.#onEvent({ kind: 'channels', channels: this.list() })
    }
    // Relabel the channel to the resolved stream title (a `@handle` column otherwise shows the bare
    // handle, which reads like a chatter in the monitor's origin tag), and re-announce the list.
    const onTitle = (title: string): void => {
      this.#reportIdentityIfResolved(source)
      if (this.#labels.get(source.id) === title) {
        return
      }
      this.#labels.set(source.id, title)
      this.#onEvent({ kind: 'channels', channels: this.list() })
    }
    const onAuthorUpdate = (login: string, avatarUrl: string): void => {
      this.#onEvent({ kind: 'authorUpdate', channelId: source.id, login, avatarUrl })
    }
    source.on('message', onMessage)
    source.on('replace', onReplace)
    source.on('status', onStatus)
    source.on('clear', onClear)
    source.on('restriction', onRestriction)
    source.on('resolved', onResolved)
    source.on('title', onTitle)
    source.on('authorUpdate', onAuthorUpdate)
    this.#detachers.set(source.id, () => {
      source.off('message', onMessage)
      source.off('replace', onReplace)
      source.off('status', onStatus)
      source.off('clear', onClear)
      source.off('restriction', onRestriction)
      source.off('resolved', onResolved)
      source.off('title', onTitle)
      source.off('authorUpdate', onAuthorUpdate)
    })
    // Announce the new channel so the renderer picks up sources added after its
    // initial snapshot (e.g. YouTube, which connects a few seconds later).
    this.#onEvent({ kind: 'channels', channels: this.list() })
    // Connect in the background: a slow handshake (or a stalled debug proxy) must not
    // block add() and thus startup restore or the add-channel form. Failures surface as status.
    void this.#enqueue(source, () => this.#connect(source, 'Failed to connect'))
  }

  /**
   * Run `step` for `source` after the steps already queued for it: at once when there are none.
   * `step` must not reject.
   */
  #enqueue(source: ChatSource, step: () => Promise<void>): Promise<void> {
    const previous = this.#queueTails.get(source)
    const run = previous === undefined ? step() : previous.then(step)
    const tail = run.finally(() => {
      if (this.#queueTails.get(source) === tail) {
        this.#queueTails.delete(source)
      }
    })
    this.#queueTails.set(source, tail)
    return tail
  }

  /** Count one more stop or connect of `source`; returns the new count. */
  #nextLifecycle(source: ChatSource): number {
    const seq = (this.#lifecycleSeq.get(source) ?? 0) + 1
    this.#lifecycleSeq.set(source, seq)
    return seq
  }

  /**
   * Connect `source` and wait for it, at most {@link LIFECYCLE_BOUND_MS}. Never rejects: a
   * failure (also one that arrives after the bound) and reaching the bound are each shown on the
   * column if this connect is still the source's latest lifecycle step. A connect that comes up
   * after the bound, or after an earlier failure, replaces the error with the source's own status.
   */
  async #connect(source: ChatSource, fallbackMessage: string): Promise<void> {
    const seq = this.#nextLifecycle(source)
    const connecting = (async () => source.connect())().then(
      () => {
        if (this.#lifecycleSeq.get(source) === seq) {
          this.#clearFailure(source)
        }
      },
      (error: unknown) => {
        if (this.#lifecycleSeq.get(source) === seq) {
          this.#reportFailure(source, error, fallbackMessage)
        }
      }
    )
    const outcome = await within(connecting, LIFECYCLE_BOUND_MS)
    if (outcome.kind === 'timed-out' && this.#lifecycleSeq.get(source) === seq) {
      this.#reportFailure(source, new Error('Connecting timed out'), fallbackMessage)
    }
  }

  /**
   * Call `source.disconnect()` now, whatever is queued or in flight for it, and remember it as
   * the source's latest stop. The returned outcome is bounded and never rejects.
   */
  #stop(source: ChatSource): Promise<Outcome> {
    this.#nextLifecycle(source)
    const stopping = within((async () => source.disconnect())(), LIFECYCLE_BOUND_MS)
    this.#stops.set(source, stopping)
    return stopping
  }

  /** The outcome of the latest stop asked of `source`, including one asked while waiting. */
  async #latestStop(source: ChatSource): Promise<Outcome> {
    for (;;) {
      const stopping = this.#stops.get(source)
      if (stopping === undefined) {
        return { kind: 'done' }
      }
      const outcome = await stopping
      if (this.#stops.get(source) === stopping) {
        return outcome
      }
    }
  }

  /** Show a lifecycle failure on the source's column, unless the source is no longer registered. */
  #reportFailure(source: ChatSource, error: unknown, fallbackMessage: string): void {
    // The source may have been removed (and the id possibly re-added with a new source)
    // meanwhile; don't report a stale failure against the current channel.
    if (this.#sources.get(source.id) !== source) {
      return
    }
    const status: SourceStatus = {
      state: 'error',
      message: error instanceof Error ? error.message : fallbackMessage
    }
    this.#failures.set(source, status)
    this.#onEvent({ kind: 'status', channelId: source.id, status })
  }

  /** Replace a failure shown on the source's column with the source's own status. */
  #clearFailure(source: ChatSource): void {
    if (!this.#failures.delete(source) || this.#sources.get(source.id) !== source) {
      return
    }
    this.#onEvent({ kind: 'status', channelId: source.id, status: source.status() })
  }

  list(): ChannelInfo[] {
    return [...this.#sources.values()].map((source) => {
      const info: ChannelInfo = {
        id: source.id,
        platform: source.platform,
        label: this.#labels.get(source.id) ?? source.id,
        status: this.#failures.get(source) ?? source.status(),
        streamerKey: source.streamerKey?.() ?? legacyStreamerKey(source.id)
      }
      const restriction = source.sendRestriction?.()
      if (restriction !== undefined) {
        info.sendRestriction = restriction
      }
      const creatorId = source.creator?.()?.channelId
      if (creatorId !== undefined) {
        info.creatorId = creatorId
      }
      return info
    })
  }

  has(sourceId: string): boolean {
    return this.#sources.has(sourceId)
  }

  /** The emote scope (platform + channel id) for a source, if it has resolved one. */
  emoteScope(sourceId: string): { platform: Platform; channelId: string } | undefined {
    return this.#sources.get(sourceId)?.emoteScope?.()
  }

  /**
   * The emote scopes of the other open columns of the streamer(s) on `scope`, and of the open
   * channels the user has linked with it.
   *
   * Args:
   *   scope: The scope whose links to find.
   *   manual: The links the user has stored, read from the settings for each call.
   *
   * Returns:
   *   The scopes of every registered source on another platform whose streamer key equals the key
   *   of a source on `scope`, plus the other side of each link in `manual` that holds `scope`
   *   while a registered source is on that side; without duplicates, sorted by
   *   `platform:channelId` in code-unit order. Within one platform the scope already names the
   *   account, and the lossy name key cannot tell two accounts apart, so same-platform scopes
   *   never link. An empty key links nothing; a source with no scope yet is skipped. Links are not
   *   transitive: a scope linked to `scope` brings none of its own links.
   */
  linkedEmoteScopes(scope: EmoteScope, manual: readonly EmoteLink[] = []): EmoteScope[] {
    const linked = this.#automaticPeers(scope)
    const registered = this.#otherPlatformScopes(scope.platform)
    for (const key of linkedKeys(manual, scopeKey(scope))) {
      const other = registered.get(key)
      if (other !== undefined) {
        linked.set(key, other)
      }
    }
    return [...linked.entries()]
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([, linkedScope]) => linkedScope)
  }

  /**
   * What a column's emotes can be linked with, for its tab menu.
   *
   * Args:
   *   sourceId: The column.
   *   manual: The links the user has stored.
   *
   * Returns:
   *   The column's scope and one target per scope on the other platform with a registered source,
   *   sorted by `platform:channelId` in code-unit order: `automatic` when
   *   {@link linkedEmoteScopes} links it without `manual`, `manual` when a stored link pairs it
   *   with the column's scope, `both` when both hold, else `none`. `waiting` counts the registered
   *   sources on the other platform with no scope yet. A column with no scope yet gets no scope,
   *   no targets, and every registered source on the other platform in `waiting`. Undefined for an
   *   unknown source.
   */
  emoteLinkTargets(
    sourceId: string,
    manual: readonly EmoteLink[]
  ):
    | {
        scope?: EmoteScope
        targets: Array<{ scope: EmoteScope; link: EmoteLinkTarget['link'] }>
        waiting: number
      }
    | undefined {
    const source = this.#sources.get(sourceId)
    if (source === undefined) {
      return undefined
    }
    const others = [...this.#sources.values()].filter((other) => other.platform !== source.platform)
    const scope = source.emoteScope?.()
    if (scope === undefined) {
      return { targets: [], waiting: others.length }
    }
    const waiting = others.filter((other) => other.emoteScope?.() === undefined).length
    const automatic = this.#automaticPeers(scope)
    const stored = new Set(linkedKeys(manual, scopeKey(scope)))
    const targets = [...this.#otherPlatformScopes(scope.platform).entries()]
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([key, target]) => ({
        scope: target,
        link: linkKind(automatic.has(key), stored.has(key))
      }))
    return { scope: { ...scope }, targets, waiting }
  }

  /**
   * The scopes on another platform than `scope`'s whose registered sources share a non-empty
   * streamer key with a source on `scope`, by `platform:channelId`.
   */
  #automaticPeers(scope: EmoteScope): Map<string, EmoteScope> {
    const ownKey = scopeKey(scope)
    const keys = new Set<string>()
    for (const source of this.#sources.values()) {
      const sourceScope = source.emoteScope?.()
      const key = this.streamerKeyOf(source.id)
      const onScope = sourceScope !== undefined && scopeKey(sourceScope) === ownKey
      if (onScope && key !== undefined && key !== '') {
        keys.add(key)
      }
    }
    const linked = new Map<string, EmoteScope>()
    for (const source of this.#sources.values()) {
      const sourceScope = source.emoteScope?.()
      const key = this.streamerKeyOf(source.id)
      if (sourceScope === undefined || key === undefined || !keys.has(key)) {
        continue
      }
      if (sourceScope.platform !== scope.platform) {
        linked.set(scopeKey(sourceScope), { ...sourceScope })
      }
    }
    return linked
  }

  /** The scopes of the registered sources on another platform than `platform`, by key. */
  #otherPlatformScopes(platform: Platform): Map<string, EmoteScope> {
    const scopes = new Map<string, EmoteScope>()
    for (const source of this.#sources.values()) {
      const sourceScope = source.emoteScope?.()
      if (sourceScope !== undefined && sourceScope.platform !== platform) {
        scopes.set(scopeKey(sourceScope), { ...sourceScope })
      }
    }
    return scopes
  }

  /**
   * The name to show for the emotes of `scope`.
   *
   * Args:
   *   scope: The scope to name.
   *
   * Returns:
   *   Among the sources on `scope`, ordered by source id in code-unit order, the first non-empty
   *   creator name, else the first one's label; undefined when no source is on `scope`.
   */
  emoteSourceName(scope: EmoteScope): string | undefined {
    const onScope = this.#sourcesOn(scope)
    const first = onScope[0]
    if (first === undefined) {
      return undefined
    }
    for (const source of onScope) {
      const name = source.creator?.()?.name
      if (name !== undefined && name !== '') {
        return name
      }
    }
    return this.#labels.get(first.id)
  }

  /**
   * The account name a user typed to open `scope`, to tell apart channels that share a name.
   *
   * Args:
   *   scope: The scope to find a handle for.
   *
   * Returns:
   *   Among the sources on `scope`, ordered by source id in code-unit order, the first Twitch
   *   login (`twitch:<login>`) or YouTube handle (`youtube:@<handle>`, kept with its `@`) in a
   *   source id; undefined when no source on `scope` was opened by one (a YouTube stream or
   *   channel id).
   */
  emoteSourceHandle(scope: EmoteScope): string | undefined {
    for (const source of this.#sourcesOn(scope)) {
      if (source.id.startsWith('twitch:')) {
        return source.id.slice('twitch:'.length)
      }
      if (source.id.startsWith('youtube:@')) {
        return source.id.slice('youtube:'.length)
      }
    }
    return undefined
  }

  /** The registered sources on `scope`, ordered by source id in code-unit order. */
  #sourcesOn(scope: EmoteScope): ChatSource[] {
    const key = scopeKey(scope)
    return [...this.#sources.values()]
      .filter((source) => {
        const sourceScope = source.emoteScope?.()
        return sourceScope !== undefined && scopeKey(sourceScope) === key
      })
      .sort((a, b) => compareCodeUnits(a.id, b.id))
  }

  /** A registered source's cross-platform streamer key, or undefined if it isn't registered. */
  streamerKeyOf(sourceId: string): string | undefined {
    const source = this.#sources.get(sourceId)
    return source === undefined
      ? undefined
      : (source.streamerKey?.() ?? legacyStreamerKey(source.id))
  }

  /** The broadcast a registered source is reading right now, when its platform identifies one. */
  currentStreamOf(sourceId: string): CurrentStream | undefined {
    return this.#sources.get(sourceId)?.currentStream?.()
  }

  /** A YouTube source's resolved creator channel id, or undefined if not registered/resolved. */
  creatorIdOf(sourceId: string): string | undefined {
    return this.#sources.get(sourceId)?.creator?.()?.channelId
  }

  /**
   * Report a source's resolved cross-platform identity to {@link #onIdentityResolved}, once, the
   * first time its creator becomes known (YouTube only — other sources never expose `creator()`).
   */
  /** The streamer key a source reports today, for columns added on its behalf. */
  streamerKeyFor(sourceId: string): string | undefined {
    const source = this.#sources.get(sourceId)
    if (source === undefined) {
      return undefined
    }
    return source.streamerKey?.() ?? legacyStreamerKey(source.id)
  }

  #reportIdentityIfResolved(source: ChatSource): void {
    const creator = source.creator?.()
    if (creator === undefined) {
      return
    }
    const streamerKey = source.streamerKey?.() ?? legacyStreamerKey(source.id)
    // Creator and key together: the same creator can gain a better key (the handle resolving after
    // a name-derived key was stored), and that must reach the config too.
    const mark = `${creator.channelId} ${streamerKey}`
    if (this.#identityReported.get(source.id) === mark) {
      return
    }
    this.#identityReported.set(source.id, mark)
    this.#onIdentityResolved(source.id, { streamerKey, creatorId: creator.channelId })
    // The renderer learns creatorId only through a channels event, and status changes don't send
    // one — re-announce so a video-id column's tab menu stops waiting on "resolving…".
    this.#onEvent({ kind: 'channels', channels: this.list() })
  }

  /** Video ids currently open across YouTube sources (a `@handle` column resolves to one too). */
  youtubeVideoIds(): Set<string> {
    const ids = new Set<string>()
    for (const source of this.#sources.values()) {
      if (source.platform === 'youtube') {
        const videoId = source.resolvedVideoId?.()
        if (videoId !== undefined) {
          ids.add(videoId)
        }
      }
    }
    return ids
  }

  /**
   * A YouTube source resolved to `videoId`. If more than one column is now on that video — a
   * standalone `youtube:<videoId>` column (a waiting room added by "add all streams") plus a
   * following column (e.g. a `@handle` column that just rolled to the next stream), or two
   * follower columns for the same creator added in different forms — remove the duplicates so
   * the chat isn't shown twice. The standalone column is always the one dropped; among followers
   * the first-added one is kept.
   */
  #dedupeResolved(videoId: string): void {
    const standaloneId = channelId('youtube', videoId)
    const onVideo = [...this.#sources.values()].filter(
      (source) =>
        source.platform === 'youtube' &&
        (source.id === standaloneId || source.resolvedVideoId?.() === videoId)
    )
    if (onVideo.length < 2) {
      return
    }
    const keep = onVideo.find((source) => source.id !== standaloneId)
    for (const source of onVideo) {
      if (source !== keep) {
        this.#onDuplicate(source.id)
      }
    }
  }

  /**
   * Disconnect and remove a single source, then tell the renderer the new channel list. The source
   * is stopped at once and never connected again, whatever was queued for it; a `disconnect()`
   * that does not settle within {@link LIFECYCLE_BOUND_MS} is not waited for. Rejects, leaving the
   * source registered, when its `disconnect()` fails.
   */
  async remove(sourceId: string): Promise<void> {
    const source = this.#sources.get(sourceId)
    if (source === undefined) {
      return
    }
    const scope = source.emoteScope?.()
    // From here on no reconnect connects this source, also one asked for while this stop is out.
    this.#removing.add(source)
    const stopped = await this.#stop(source)
    if (stopped.kind === 'failed') {
      this.#removing.delete(source)
      throw stopped.error
    }
    if (this.#sources.get(sourceId) !== source) {
      // Another removal of this source (or a dispose) finished while this one waited; the id may
      // already belong to a new source.
      return
    }
    this.#detachers.get(sourceId)?.()
    this.#detachers.delete(sourceId)
    this.#sources.delete(sourceId)
    this.#labels.delete(sourceId)
    this.#identityReported.delete(sourceId)
    // Release the scope only when no remaining source shares it (two columns can — e.g.
    // two streams of one YouTube channel), so the survivors keep their emotes.
    if (scope !== undefined && !this.#scopeInUse(scope)) {
      this.#onScopeReleased(scope)
    }
    this.#onEvent({ kind: 'channels', channels: this.list() })
  }

  #scopeInUse(scope: EmoteScope): boolean {
    for (const source of this.#sources.values()) {
      const other = source.emoteScope?.()
      if (other?.platform === scope.platform && other.channelId === scope.channelId) {
        return true
      }
    }
    return false
  }

  /** Re-check send eligibility for a platform's sources (e.g. after a YouTube login or channel switch). */
  refreshSendability(platform: Platform): void {
    for (const source of this.#sources.values()) {
      if (source.platform === platform) {
        source.refreshSendability?.()
      }
    }
  }

  /**
   * Disconnect and reconnect every source of a platform (after a login, logout or channel
   * switch). Every one of them is stopped before this returns; each then connects on its own.
   * Resolves once every reconnect has settled or run past its bound.
   */
  reconnectByPlatform(platform: Platform): Promise<void> {
    return this.#reconnectSources(
      [...this.#sources.values()].filter((source) => source.platform === platform)
    )
  }

  /**
   * Reconnect every registered source — the wake/watchdog recovery path (see {@link KeepAlive}). After
   * a sleep, both connectors' sockets are half-open and silently dead, so reconnecting discards them.
   */
  reconnectAll(): Promise<void> {
    return this.#reconnectSources([...this.#sources.values()])
  }

  #reconnectSources(sources: ChatSource[]): Promise<void> {
    // Stop them all first, in this turn: #reconnect calls disconnect() before anything is awaited.
    const reconnects = sources.map((source) => this.#reconnect(source))
    return Promise.all(reconnects).then(() => undefined)
  }

  /**
   * Stop `source` now and connect it again when its turn comes. While a reconnect is already
   * waiting for its turn this one joins it: the connect it leads to starts after this stop too.
   * One source's failure is shown on its column and never abandons the others.
   */
  #reconnect(source: ChatSource): Promise<void> {
    void this.#stop(source)
    const waiting = this.#reconnectsWaiting.get(source)
    if (waiting !== undefined) {
      return waiting
    }
    const reconnect = this.#enqueue(source, async () => {
      const stopped = await this.#latestStop(source)
      this.#reconnectsWaiting.delete(source)
      // Removed meanwhile, or being removed (its removal may still be waiting for an earlier stop
      // than the one this waited for): don't reconnect a channel the user closed and leak its
      // connection.
      if (this.#sources.get(source.id) !== source || this.#removing.has(source)) {
        return
      }
      if (stopped.kind === 'failed') {
        this.#reportFailure(source, stopped.error, 'Failed to reconnect')
        return
      }
      await this.#connect(source, 'Failed to reconnect')
    })
    this.#reconnectsWaiting.set(source, reconnect)
    return reconnect
  }

  async send(channelId: string, text: string, reply?: SendReply): Promise<void> {
    const source = this.#sources.get(channelId)
    if (!source) {
      throw new Error(`No chat source registered for channel "${channelId}"`)
    }
    await source.send(text, reply)
  }

  /**
   * Right-click actions available on a message: empty if the source/platform has none, undefined
   * if the source couldn't read them (see {@link ChatSource.getMessageActions}).
   */
  async getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[] | undefined> {
    const source = this.#sources.get(channelId)
    if (source?.getMessageActions === undefined) {
      return []
    }
    return source.getMessageActions(menuToken)
  }

  async runMessageAction(
    channelId: string,
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<void> {
    const source = this.#sources.get(channelId)
    if (source?.runMessageAction === undefined) {
      throw new Error('No chat actions available for this channel')
    }
    await source.runMessageAction(menuToken, actionId, timeoutSeconds)
  }

  /**
   * Ban a message's author with nobody confirming it (pre-ban); see
   * {@link ChatSource.runUnattendedBan}. Only a source's own strict path is used; a source without
   * one is refused on every platform: the manual action path is never used unattended.
   */
  async runUnattendedBan(
    channelId: string,
    menuToken: string,
    proceed: () => boolean
  ): Promise<UnattendedBanResult> {
    const source = this.#sources.get(channelId)
    if (source?.runUnattendedBan === undefined) {
      throw new Error('No unattended ban available for this channel')
    }
    return source.runUnattendedBan(menuToken, proceed)
  }

  async runHeldAction(channelId: string, token: string): Promise<void> {
    const source = this.#sources.get(channelId)
    if (source?.runHeldAction === undefined) {
      throw new Error('No chat actions available for this channel')
    }
    await source.runHeldAction(token)
  }

  /** A Super Chat's reply thread (donation + replies); empty if the source can't fetch one. */
  async getReplyThread(channelId: string, threadToken: string): Promise<ChatMessage[]> {
    return (await this.#sources.get(channelId)?.getReplyThread?.(threadToken)) ?? []
  }

  /**
   * Platform profile details for an author (user card); undefined if the source can't fetch one, or
   * `userId` isn't an account id on that platform (a placeholder or a name is never looked up).
   */
  async getUserProfile(channelId: string, userId: string): Promise<UserProfile | undefined> {
    const source = this.#sources.get(channelId)
    if (source === undefined || !isAccountId(source.platform, userId)) {
      return undefined
    }
    return await source.getUserProfile?.(userId)
  }

  /**
   * A moderator's channel-activity for an author (counts + history); undefined if the source can't
   * fetch it, or `userId` isn't an account id on that platform.
   */
  async getUserModerationHistory(
    channelId: string,
    userId: string
  ): Promise<UserModerationActivity | undefined> {
    const source = this.#sources.get(channelId)
    if (source === undefined || !isAccountId(source.platform, userId)) {
      return undefined
    }
    return await source.getUserModerationHistory?.(userId)
  }

  /** The stream a column's panel requests are about right now; see {@link ChatSource.streamTarget}. */
  streamTargetOf(channelId: string): StreamTarget | undefined {
    return this.#sources.get(channelId)?.streamTarget?.()
  }

  /**
   * An author's join text from a column's moderator panel (YouTube), asked about `target`, the
   * column's {@link streamTargetOf} when the lookup was queued; see {@link JoinedTextResult}.
   */
  async channelJoinedText(
    channelId: string,
    userId: string,
    target: StreamTarget | undefined
  ): Promise<JoinedTextResult> {
    const source = this.#sources.get(channelId)
    if (source?.channelJoinedText === undefined) {
      // No such column (closed meanwhile), or a platform without the panel.
      return source === undefined ? { kind: 'transient' } : { kind: 'unavailable' }
    }
    return await source.channelJoinedText(userId, target)
  }

  /** Re-fetch every source's native emotes (Twitch channel emotes, YouTube emoji catalogs). */
  async refreshEmotes(): Promise<void> {
    await Promise.all(
      [...this.#sources.values()].map((source) => source.refreshEmotes?.() ?? Promise.resolve())
    )
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.#sources.values()].map((source) => source.disconnect()))
    for (const detach of this.#detachers.values()) {
      detach()
    }
    this.#detachers.clear()
    this.#sources.clear()
    this.#labels.clear()
    this.#identityReported.clear()
  }
}
