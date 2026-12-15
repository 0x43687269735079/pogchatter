import type {
  EmoteOrigin,
  EmoteProviderSettings,
  Fragment,
  HiddenSevenTvSet,
  Platform
} from '@shared/model'
import type { ResolvedEmote } from '@main/emotes/types'
import {
  fetchSevenTvChannel,
  fetchSevenTvGlobal,
  type SevenTvSet
} from '@main/emotes/providers/sevenTv'
import { fetchBttvChannel, fetchBttvGlobal } from '@main/emotes/providers/bttv'
import { fetchFfzChannel, fetchFfzGlobal } from '@main/emotes/providers/ffz'
import {
  SevenTvEvents,
  type SevenTvSetChange,
  type SocketFactory
} from '@main/emotes/SevenTvEvents'
import { debugLog } from '@main/debugLog'

type EmoteIndex = Map<string, ResolvedEmote>

/** A loadable emote scope: the platform + channel id a third-party set loads under. */
export type EmoteScope = { platform: Platform; channelId: string }

/**
 * What {@link EmoteEngine.onIndexChanged} reports: one channel scope, or `'all'` when something
 * every column resolves against changed.
 */
export type IndexChange = EmoteScope | 'all'

/** 'user', 'global', or a scope key `platform:channelId`. */
export type EmoteSourceKey = string

/** What the engine reads about the open columns, each time it resolves one. */
export interface ColumnInputs {
  /** The scopes of the same streamer's other open columns; never `scope` itself. */
  linkedScopes: (scope: EmoteScope) => readonly EmoteScope[]
  /**
   * The 7TV sets hidden per channel, as the settings hold them now; omitted, nothing is hidden.
   * Each entry names the account whose set is hidden, by scope key.
   */
  hiddenSevenTvSets?: () => readonly HiddenSevenTvSet[]
}

/**
 * What {@link EmoteEngine.list} returns for a column: its emotes, each code once and tagged with
 * where it comes from, in the order chat resolves a word, and every source in the column's
 * context, emotes or not: own, linked, account, global. A source's `hideKey` is the account scope
 * key a hidden-set entry names to hide its 7TV set in this column: its own account. `global`, and
 * every source of a column with no scope, has none. While its set is hidden, `showKeys` are the
 * accounts whose entries hide it in this column, all of which showing it again removes: its own
 * when stored, and every stored account among the column's sources that shares its set. They are
 * sorted by code units, so every source of one hidden set carries the same list.
 */
export interface ColumnEmoteList {
  emotes: Array<ResolvedEmote & { origin: EmoteOrigin; source: EmoteSourceKey }>
  sources: Array<{
    key: EmoteSourceKey
    origin: EmoteOrigin
    sevenTvHidden: boolean
    hideKey?: string
    showKeys?: string[]
  }>
}

/**
 * One scope's third-party emotes, its 7TV set apart from the rest, so a column that hides the set
 * leaves out that index alone. Within a scope `sevenTv` outranks `others`.
 */
interface ScopeIndex {
  sevenTv: EmoteIndex
  /** BTTV over FFZ. */
  others: EmoteIndex
}

/** One emote index as a column resolves it, tagged with the source it belongs to. */
interface ColumnLayer {
  index: EmoteIndex
  origin: EmoteOrigin
  source: EmoteSourceKey
  /** Offered for composing, never matched in chat text: a YouTube channel's member emoji. */
  listOnly?: true
}

/** The emote indexes one column resolves against, read when the view is built. */
interface ColumnView {
  /**
   * Every index the column has, highest precedence first. This is the one place the order is
   * written: `list` walks all of it, and a word is looked up in `lookupLayers`, which is this
   * list without its list-only layers.
   */
  layers: ColumnLayer[]
  lookupLayers: ColumnLayer[]
  /** Every linked scope's key, loaded or not, ordered by scope key. */
  linkedKeys: string[]
  /** The sources whose 7TV set is left out of this column. */
  hiddenSources: ReadonlySet<EmoteSourceKey>
  /** The account a hidden-set entry names for each source that can be hidden in this column. */
  hideKeys: ReadonlyMap<EmoteSourceKey, string>
  /** For each hidden source, the stored accounts that hide it, sorted by code units. */
  showKeys: ReadonlyMap<EmoteSourceKey, string[]>
}

/** A source of a column whose 7TV set can be hidden there. */
interface HideableSource {
  source: EmoteSourceKey
  /** The scope key of the account the set belongs to, which is what a hidden-set entry names. */
  account: string
  /**
   * The 7TV set last fetched for the account, through this source or else through another of the
   * column's sources for the same account; undefined before a load, or when it has none.
   */
  setId: string | undefined
}

function scopeKey(scope: EmoteScope): string {
  return `${scope.platform}:${scope.channelId}`
}

/** Plain code-unit order, the same on every machine and locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

function emptyScopeIndex(): ScopeIndex {
  return { sevenTv: new Map(), others: new Map() }
}

/**
 * The sources, each one whose own set id is unknown taking the set id known for its account
 * through another source here. An account has one 7TV set, and the signed-in account reaches a
 * column on its own or a linked channel twice, fetched apart: once as that channel and once as
 * `'user'`. When one of the two fetches failed, both still resolve as the one set. An account has
 * no third fetch, so a source with no set id of its own has at most one to take, whatever order
 * the sources come in.
 */
function withAccountSetIds(sources: readonly HideableSource[]): HideableSource[] {
  const known = new Map<string, string>()
  for (const { account, setId } of sources) {
    if (setId !== undefined) {
      known.set(account, setId)
    }
  }
  return sources.map((source) =>
    source.setId === undefined ? { ...source, setId: known.get(source.account) } : source
  )
}

/** The 7TV sets of the sources whose account is stored as hidden, each with every such account. */
function storedAccountsBySet(
  sources: readonly HideableSource[],
  stored: ReadonlySet<string>
): Map<string, Set<string>> {
  const bySet = new Map<string, Set<string>>()
  for (const { account, setId } of sources) {
    if (setId === undefined || !stored.has(account)) {
      continue
    }
    const accounts = bySet.get(setId) ?? new Set<string>()
    accounts.add(account)
    bySet.set(setId, accounts)
  }
  return bySet
}

/**
 * Which of a column's sources have their 7TV set hidden, given the accounts stored as hidden for
 * the column's channel. A source is hidden when its account is stored, or when its set is also the
 * set of a source here whose account is stored: one 7TV user's set is served to each of that
 * user's connections, so it reaches a column through several sources. Hiding a source stores its
 * own account. Showing a hidden one removes every stored account that hides it: its own, and each
 * that shares its set. That list is sorted by code units, so it is the same for every source of
 * the set and whatever order the sources come in; a source with no known set has its own account
 * alone.
 */
function resolveHides(
  sources: readonly HideableSource[],
  stored: ReadonlySet<string>
): Pick<ColumnView, 'hiddenSources' | 'hideKeys' | 'showKeys'> {
  const storedBySet = storedAccountsBySet(sources, stored)
  const hiddenSources = new Set<EmoteSourceKey>()
  const hideKeys = new Map<EmoteSourceKey, string>()
  const showKeys = new Map<EmoteSourceKey, string[]>()
  for (const { source, account, setId } of sources) {
    hideKeys.set(source, account)
    const hiding = new Set(setId === undefined ? undefined : storedBySet.get(setId))
    if (stored.has(account)) {
      hiding.add(account)
    }
    if (hiding.size > 0) {
      hiddenSources.add(source)
      showKeys.set(source, [...hiding].sort(compareCodeUnits))
    }
  }
  return { hiddenSources, hideKeys, showKeys }
}

/**
 * A third-party source's layers in a column, 7TV first: both of its indexes, or only `others`
 * while its 7TV set is hidden there.
 */
function sourceLayers(
  source: EmoteSourceKey,
  origin: EmoteOrigin,
  index: ScopeIndex,
  sevenTvHidden: boolean
): ColumnLayer[] {
  const indexes = sevenTvHidden ? [index.others] : [index.sevenTv, index.others]
  return indexes.map((entry) => ({ index: entry, origin, source }))
}

/** The emote `code` renders as in a column, taking the first layer that has it. */
function lookup(view: ColumnView, code: string): ResolvedEmote | undefined {
  for (const layer of view.lookupLayers) {
    const emote = layer.index.get(code)
    if (emote !== undefined) {
      return emote
    }
  }
  return undefined
}

/**
 * One scope's third-party lists, kept after indexing so the 7TV slice can be
 * live-updated by the EventAPI and the scope's index rebuilt in place.
 */
interface ThirdPartyLists {
  ffz: ResolvedEmote[]
  bttv: ResolvedEmote[]
  sevenTv: ResolvedEmote[]
  /**
   * The id of the 7TV set `sevenTv` was last fetched from, kept and dropped with that list, so a
   * failed reload keeps both. Compared for equality only, to tell that two scopes have one set.
   */
  sevenTvSetId: string | undefined
}

/** Lists are passed in increasing precedence; later entries override earlier ones. */
function buildIndex(lists: ResolvedEmote[][]): EmoteIndex {
  const index: EmoteIndex = new Map()
  for (const list of lists) {
    for (const emote of list) {
      if (emote.code !== '' && emote.url !== '') {
        index.set(emote.code, emote)
      }
    }
  }
  return index
}

/** Index a scope's lists, dropping disabled providers so their emotes never tokenize. */
function indexLists(lists: ThirdPartyLists, enabled: EmoteProviderSettings): ScopeIndex {
  return {
    sevenTv: buildIndex([enabled.sevenTv ? lists.sevenTv : []]),
    others: buildIndex([enabled.ffz ? lists.ffz : [], enabled.bttv ? lists.bttv : []])
  }
}

const ALL_PROVIDERS_ENABLED: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }

// A failed provider fetch is retried until it succeeds (a long chat session should
// recover its emotes when the network returns), backing off 30s → 5min.
const RETRY_BASE_MS = 30_000
const RETRY_CAP_MS = 300_000

// A scope every provider 404'd is cached as loaded, so nothing would ever fetch it again — but a
// channel can sign up to 7TV mid-session. Re-check it the next time a column asks for it, no more
// often than this.
const NOT_FOUND_RECHECK_MS = 300_000

// An 'all' notification re-tokenizes every column, and its causes come in bursts (columns opening
// together at startup, a login loading several catalogues). Coalesce them into one per window.
const ALL_NOTIFY_MS = 250

const NO_COLUMN_INPUTS: ColumnInputs = { linkedScopes: () => [] }

/** What a skipped 7TV fetch yields: no set id (so no EventAPI watch) and no emotes. */
function emptySevenTvSet(): SevenTvSet {
  return { setId: undefined, emotes: [] }
}

/**
 * One scope's settled provider fetches. Failed providers fall back to the scope's
 * previous list (nothing on first load), and `complete` is false so the scope retries.
 */
interface ProviderLoad {
  lists: ThirdPartyLists
  sevenTvSetId: string | undefined
  complete: boolean
}

async function settleProviders(
  fetches: [
    Promise<ResolvedEmote[]> | ResolvedEmote[],
    Promise<ResolvedEmote[]> | ResolvedEmote[],
    Promise<SevenTvSet> | SevenTvSet
  ],
  previous: ThirdPartyLists | undefined
): Promise<ProviderLoad> {
  const [ffz, bttv, sevenTv] = await Promise.allSettled(fetches)
  const sevenTvSet = sevenTv.status === 'fulfilled' ? sevenTv.value : undefined
  return {
    lists: {
      ffz: ffz.status === 'fulfilled' ? ffz.value : (previous?.ffz ?? []),
      bttv: bttv.status === 'fulfilled' ? bttv.value : (previous?.bttv ?? []),
      sevenTv: sevenTvSet?.emotes ?? previous?.sevenTv ?? [],
      sevenTvSetId: sevenTv.status === 'fulfilled' ? sevenTv.value.setId : previous?.sevenTvSetId
    },
    sevenTvSetId: sevenTvSet?.setId,
    complete:
      ffz.status === 'fulfilled' && bttv.status === 'fulfilled' && sevenTv.status === 'fulfilled'
  }
}

/**
 * Whether every enabled provider answered "no such channel": each fetch settled (nothing threw,
 * so this is not a network outage) and each returned nothing. Indistinguishable from a channel
 * that exists on every provider with zero emotes, which is why it is re-checked rather than
 * retried.
 */
function isNotFound(load: ProviderLoad): boolean {
  return (
    load.complete &&
    load.lists.ffz.length === 0 &&
    load.lists.bttv.length === 0 &&
    load.lists.sevenTv.length === 0
  )
}

/** One line per settled load — counts and scope keys only, never emote data. */
function logScopeLoad(key: string, load: ProviderLoad, notFound: boolean): void {
  debugLog('emotes', 'scope loaded', {
    scope: key,
    ffz: load.lists.ffz.length,
    bttv: load.lists.bttv.length,
    sevenTv: load.lists.sevenTv.length,
    complete: load.complete,
    notFound
  })
}

/** What a settled load left behind, for the not-found re-check. */
interface ScopeState {
  loadedAt: number
  notFound: boolean
}

/** Mutate the 7TV slice: drop removed (and replaced) codes, then append the additions. */
function mutateSevenTv(lists: ThirdPartyLists, change: SevenTvSetChange): void {
  const dropped = new Set(change.removeCodes)
  for (const emote of change.add) {
    dropped.add(emote.code)
  }
  const kept = lists.sevenTv.filter((emote) => !dropped.has(emote.code))
  kept.push(...change.add)
  lists.sevenTv = kept
}

/**
 * Loads and caches 7TV/BTTV/FFZ emotes (global + per channel) plus Twitch native
 * emotes (from Helix), and tokenizes message text against them. Loaded 7TV sets are
 * kept live by a lazily started EventAPI client (`SevenTvEvents`).
 *
 * Lookup precedence in a column, highest first: the column's own channel's third-party emotes;
 * those of the channels linked to it (the same streamer's other open columns, in scope-key order);
 * this account's own third-party emotes; third-party global; the Twitch channel's native emotes
 * (own column only); Twitch global. Within one third-party source it's FFZ < BTTV < 7TV. The
 * account's own emotes and both global layers render in every column, so a 7TV/Twitch emote typed
 * in a YouTube chat still shows; another streamer's emotes render only in that streamer's columns.
 * A hidden 7TV set is hidden per column channel and names an account: every channel, linked or
 * account source there that belongs to the account, or has the same 7TV set as one that does,
 * resolves without that set.
 */
export class EmoteEngine {
  #global: ScopeIndex = emptyScopeIndex()
  readonly #channels = new Map<string, ScopeIndex>()
  readonly #pending = new Map<string, Promise<void>>()
  /**
   * Per-scope load generation: a load applies only if no newer load of the same scope began while
   * it was in flight, so a refresh that finished first is not overwritten by the older request.
   */
  readonly #loadGeneration = new Map<string, number>()
  /** This account's own 7TV/BTTV/FFZ emotes (from its Twitch identity); applied in every column. */
  #userEmotes: ScopeIndex = emptyScopeIndex()
  /** Twitch global + this account's usable emotes (Helix); applied in every column. */
  #twitchGlobal: EmoteIndex = new Map()
  /** Twitch channel emotes keyed by room id; applied only in that Twitch channel. */
  readonly #twitchChannels = new Map<string, EmoteIndex>()
  /** A YouTube channel's proprietary/member emojis, keyed by channel id; for the picker only. */
  readonly #youtubeEmojis = new Map<string, EmoteIndex>()
  /** Source lists per scope, kept so 7TV live updates can rebuild the affected index. */
  #globalLists: ThirdPartyLists | undefined
  readonly #channelLists = new Map<string, ThirdPartyLists>()
  #userLists: ThirdPartyLists | undefined
  /** Every ensured channel's identity, kept so provider toggles can re-fetch known scopes. */
  readonly #channelScopes = new Map<string, EmoteScope>()
  /** How each channel scope's last load settled, keyed like #channels; drives the 404 re-check. */
  readonly #scopeState = new Map<string, ScopeState>()
  /** The identity loadUserEmotes was last called with, kept for the same re-fetch. */
  #userScope: EmoteScope | undefined
  /** Pending failure retries per scope key ('global', 'user', or `platform:id`). */
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Re-check timers for scopes every provider 404d: the source never re-asks for an unchanged room. */
  readonly #recheckTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #retryAttempts = new Map<string, number>()
  /** 7TV emote-set id → the scopes it backs: 'global', 'user', or a `platform:id` channel key. */
  readonly #sevenTvScopes = new Map<string, Set<string>>()
  #sevenTvEvents: SevenTvEvents | undefined
  readonly #createSocket: SocketFactory | undefined
  readonly #providers: () => EmoteProviderSettings
  readonly #now: () => number
  readonly #column: ColumnInputs
  /** Index-change subscribers; see {@link onIndexChanged}. */
  readonly #indexListeners = new Set<(changed: IndexChange) => void>()
  /** The in-flight 'all' coalescing window, if one is open. */
  #allNotifyTimer: ReturnType<typeof setTimeout> | undefined
  #disposed = false

  constructor(
    createSocket?: SocketFactory,
    providers?: () => EmoteProviderSettings,
    now?: () => number,
    column?: ColumnInputs
  ) {
    this.#createSocket = createSocket
    this.#providers = providers ?? ((): EmoteProviderSettings => ALL_PROVIDERS_ENABLED)
    this.#now = now ?? Date.now
    this.#column = column ?? NO_COLUMN_INPUTS
  }

  /**
   * Subscribe to emote-index changes so already-rendered messages can be re-tokenized: a channel's
   * set often finishes loading after its first messages (and the recent-messages backlog) arrived,
   * and 7TV live updates land later still. Reports the channel scope whose index changed (see
   * {@link affects} for the columns that reaches), or 'all' when something every column resolves
   * against changed. Returns the unsubscribe function.
   */
  onIndexChanged(listener: (changed: IndexChange) => void): () => void {
    this.#indexListeners.add(listener)
    return (): void => {
      this.#indexListeners.delete(listener)
    }
  }

  /**
   * Resolve once the scope's first load has settled — succeeded, come back empty, or failed
   * outright; the background retry cycle is not awaited. Resolves immediately for a scope that is
   * already loaded or was never ensured. Never rejects.
   */
  async whenChannelLoaded(scope: EmoteScope): Promise<void> {
    const pending = this.#pending.get(`${scope.platform}:${scope.channelId}`)
    if (pending === undefined) {
      return
    }
    try {
      await pending
    } catch {
      // A failed first load has still settled: the caller wanted "stop waiting", not "succeeded".
    }
  }

  #notifyIndexChanged(changed: IndexChange): void {
    for (const listener of this.#indexListeners) {
      listener(changed)
    }
  }

  /** Report a channel key's change, if the scope is still registered. */
  #notifyScopeKey(key: string): void {
    const scope = this.#channelScopes.get(key)
    if (scope !== undefined) {
      this.#notifyIndexChanged(scope)
    }
  }

  /** Queue one 'all' notification per {@link ALL_NOTIFY_MS} window. */
  #notifyAllChanged(): void {
    if (this.#disposed || this.#allNotifyTimer !== undefined) {
      return
    }
    this.#allNotifyTimer = setTimeout(() => {
      this.#allNotifyTimer = undefined
      this.#notifyIndexChanged('all')
    }, ALL_NOTIFY_MS)
  }

  /**
   * Report that something the engine reads through {@link ColumnInputs} changed (columns opened,
   * closed or re-linked; a 7TV set hidden or shown), so every column's rows are resolved again.
   * Coalesced like every 'all'.
   */
  resolutionInputsChanged(): void {
    this.#notifyAllChanged()
  }

  /**
   * Whether an index change reaches a column: every column for 'all'; otherwise the column on the
   * changed scope and the columns linked to it. Only 'all' reaches a column with no scope yet.
   */
  affects(changed: IndexChange, column: EmoteScope | undefined): boolean {
    if (changed === 'all') {
      return true
    }
    if (column === undefined) {
      return false
    }
    const changedKey = scopeKey(changed)
    return (
      scopeKey(column) === changedKey ||
      this.#column.linkedScopes(column).some((linked) => scopeKey(linked) === changedKey)
    )
  }

  #indexLists(lists: ThirdPartyLists): ScopeIndex {
    return indexLists(lists, this.#providers())
  }

  /** Load global third-party emotes; failed providers keep retrying in the background. */
  async loadGlobals(): Promise<void> {
    const generation = this.#beginLoad('global')
    const enabled = this.#providers()
    const load = await settleProviders(
      [
        enabled.ffz ? fetchFfzGlobal() : [],
        enabled.bttv ? fetchBttvGlobal() : [],
        enabled.sevenTv ? fetchSevenTvGlobal() : emptySevenTvSet()
      ],
      this.#globalLists
    )
    if (this.#disposed || !this.#isCurrentLoad('global', generation)) {
      return // a newer load of the globals began while this one was in flight
    }
    this.#globalLists = load.lists
    this.#global = this.#indexLists(load.lists)
    this.#watchSevenTvSet(load.sevenTvSetId, 'global')
    logScopeLoad('global', load, isNotFound(load))
    // The global layer applies in every column.
    this.#notifyAllChanged()
    this.#settleRetry('global', load.complete, () => this.loadGlobals())
  }

  /** Idempotently begin loading a channel's emotes (fire-and-forget). */
  ensureChannel(platform: Platform, channelId: string): void {
    const key = `${platform}:${channelId}`
    // Always (re)register the scope: a release during an in-flight load must not win
    // over a re-add, and the load's apply step checks this registry.
    this.#channelScopes.set(key, { platform, channelId })
    if (this.#pending.has(key)) {
      return
    }
    if (this.#channels.has(key) && !this.#dueForRecheck(key)) {
      return
    }
    this.#startChannelLoad(key, { platform, channelId })
  }

  /**
   * Start a channel load unless one is already in flight. The not-found re-check timer calls this
   * directly: a timer that fired is proof enough that the interval passed, whereas the wall-clock
   * check in ensureChannel can lag it by a millisecond — which would consume the timer and re-check
   * nothing, with no timer left to try again.
   */
  #startChannelLoad(key: string, scope: EmoteScope): void {
    if (this.#disposed || this.#pending.has(key) || !this.#channelScopes.has(key)) {
      return
    }
    const task = this.#loadChannel(key, scope).finally(() => {
      if (this.#pending.get(key) === task) {
        this.#pending.delete(key)
      }
    })
    this.#pending.set(key, task)
  }

  /** Whether a loaded scope every provider 404'd has been cached long enough to try again. */
  /**
   * A scope every provider 404d is worth asking about again later (the channel may add a 7TV set),
   * but a Twitch source only calls ensureChannel when its room id first resolves — so the engine
   * owns the timer. Cleared on release and dispose; never holds the process open.
   */
  #scheduleNotFoundRecheck(key: string, notFound: boolean): void {
    const existing = this.#recheckTimers.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.#recheckTimers.delete(key)
    }
    if (!notFound || this.#disposed) {
      return
    }
    const timer = setTimeout(() => {
      this.#recheckTimers.delete(key)
      const registered = this.#channelScopes.get(key)
      if (registered !== undefined) {
        this.#startChannelLoad(key, registered)
      }
    }, NOT_FOUND_RECHECK_MS)
    timer.unref()
    this.#recheckTimers.set(key, timer)
  }

  #dueForRecheck(key: string): boolean {
    const state = this.#scopeState.get(key)
    if (state === undefined || !state.notFound) {
      return false
    }
    return this.#now() - state.loadedAt >= NOT_FOUND_RECHECK_MS
  }

  /**
   * Forget a channel (its column was removed): drop its index, lists, and re-fetch scope,
   * stop its failure retries, and unwatch its 7TV set. A channel that had loaded reports 'all', so
   * the columns linked to it stop rendering its emotes.
   */
  releaseChannel(platform: Platform, channelId: string): void {
    const key = `${platform}:${channelId}`
    this.#channelScopes.delete(key)
    this.#channelLists.delete(key)
    this.#scopeState.delete(key)
    this.#clearRetry(key)
    this.#clearRecheck(key)
    // The load generation is kept: a scope re-ensured while its load is still in flight must let
    // that load land, and a stale counter costs nothing.
    this.#unbindSevenTvScope(key)
    if (this.#channels.delete(key)) {
      this.#notifyAllChanged()
    }
  }

  /** Fetch one channel scope and apply whatever succeeded; retries until every provider answers. */
  async #loadChannel(key: string, scope: EmoteScope): Promise<void> {
    const generation = this.#beginLoad(key)
    const enabled = this.#providers()
    const load = await settleProviders(
      [
        enabled.ffz ? fetchFfzChannel(scope.platform, scope.channelId) : [],
        enabled.bttv ? fetchBttvChannel(scope.platform, scope.channelId) : [],
        enabled.sevenTv ? fetchSevenTvChannel(scope.platform, scope.channelId) : emptySevenTvSet()
      ],
      this.#channelLists.get(key)
    )
    if (this.#disposed || !this.#channelScopes.has(key) || !this.#isCurrentLoad(key, generation)) {
      return // released, or superseded by a newer load, while the fetch was in flight
    }
    this.#channelLists.set(key, load.lists)
    this.#channels.set(key, this.#indexLists(load.lists))
    this.#watchSevenTvSet(load.sevenTvSetId, key)
    const notFound = isNotFound(load)
    this.#scopeState.set(key, { loadedAt: this.#now(), notFound })
    this.#scheduleNotFoundRecheck(key, notFound)
    logScopeLoad(key, load, notFound)
    this.#notifyIndexChanged(scope)
    this.#settleRetry(key, load.complete, () => this.#loadChannel(key, scope))
  }

  /**
   * Load this account's own 7TV/BTTV/FFZ emotes (from its Twitch id), for every column. A different
   * account from the one loaded before first drops that one's emotes, so they neither render while
   * this load is in flight nor stand in for a provider that fails in it.
   */
  async loadUserEmotes(platform: Platform, channelId: string): Promise<void> {
    const scope = { platform, channelId }
    if (this.#userScope !== undefined && scopeKey(this.#userScope) !== scopeKey(scope)) {
      this.clearUserEmotes()
    }
    this.#userScope = scope
    await this.#loadUser(scope)
  }

  async #loadUser(scope: EmoteScope): Promise<void> {
    const generation = this.#beginLoad('user')
    const enabled = this.#providers()
    const load = await settleProviders(
      [
        enabled.ffz ? fetchFfzChannel(scope.platform, scope.channelId) : [],
        enabled.bttv ? fetchBttvChannel(scope.platform, scope.channelId) : [],
        enabled.sevenTv ? fetchSevenTvChannel(scope.platform, scope.channelId) : emptySevenTvSet()
      ],
      this.#userLists
    )
    if (this.#disposed || this.#userScope !== scope || !this.#isCurrentLoad('user', generation)) {
      return // logged out, switched identity, or superseded by a newer load while in flight
    }
    this.#unbindSevenTvScope('user')
    this.#userLists = load.lists
    this.#userEmotes = this.#indexLists(load.lists)
    this.#notifyAllChanged()
    this.#watchSevenTvSet(load.sevenTvSetId, 'user')
    logScopeLoad('user', load, isNotFound(load))
    this.#settleRetry('user', load.complete, () => this.#loadUser(scope))
  }

  clearUserEmotes(): void {
    this.#unbindSevenTvScope('user')
    this.#clearRetry('user')
    this.#userScope = undefined
    this.#userLists = undefined
    this.#userEmotes = emptyScopeIndex()
    this.#notifyAllChanged()
  }

  /** After a load: a complete one ends the scope's retry cycle, an incomplete one (re)schedules. */
  #settleRetry(key: string, complete: boolean, run: () => Promise<void>): void {
    if (complete) {
      this.#clearRetry(key)
      return
    }
    if (this.#disposed || this.#retryTimers.has(key)) {
      return
    }
    const attempt = this.#retryAttempts.get(key) ?? 0
    const delay = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 4))
    this.#retryAttempts.set(key, attempt + 1)
    this.#retryTimers.set(
      key,
      setTimeout(() => {
        this.#retryTimers.delete(key)
        void run()
      }, delay)
    )
  }

  /** Start a new generation for a scope's load; the returned number identifies this load. */
  #beginLoad(key: string): number {
    const generation = (this.#loadGeneration.get(key) ?? 0) + 1
    this.#loadGeneration.set(key, generation)
    return generation
  }

  #isCurrentLoad(key: string, generation: number): boolean {
    return this.#loadGeneration.get(key) === generation
  }

  #clearRecheck(key: string): void {
    const timer = this.#recheckTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    this.#recheckTimers.delete(key)
  }

  #clearRetry(key: string): void {
    const timer = this.#retryTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    this.#retryTimers.delete(key)
    this.#retryAttempts.delete(key)
  }

  /**
   * Re-apply the emote-provider toggles at runtime: a disabled provider's emotes drop out of
   * every scope immediately (and the 7TV EventAPI socket stops when 7TV is off); re-enabled
   * providers are re-fetched for everything already loaded — globals, every ensured channel,
   * the account's own emotes — restarting the 7TV socket as its sets re-bind. Each step reports
   * an index change, so a subscriber re-tokenizing its buffered messages makes rows already
   * rendered follow the toggle too. Never rejects: a failed re-fetch leaves that scope's filtered
   * emotes.
   */
  async applyProviderSettings(): Promise<void> {
    // Re-index what's already loaded so a disabled provider's emotes vanish immediately, before the
    // async re-fetch brings re-enabled ones back.
    if (this.#globalLists !== undefined) {
      this.#global = this.#indexLists(this.#globalLists)
    }
    for (const [key, lists] of this.#channelLists) {
      this.#channels.set(key, this.#indexLists(lists))
    }
    if (this.#userLists !== undefined) {
      this.#userEmotes = this.#indexLists(this.#userLists)
    }
    this.#notifyAllChanged()
    await this.refreshEmotes()
  }

  /**
   * Re-fetch every loaded scope from its providers (globals, every channel, the account's own),
   * resetting the 7TV EventAPI socket and cancelling pending failure retries so the fresh load
   * re-binds the live sets and reschedules anything still failing. Backs the provider-toggle apply
   * and the user's manual "reload emotes". Never rejects — a scope that fails keeps what it had.
   */
  async refreshEmotes(): Promise<void> {
    // Drop the watch registry and socket outright; the re-fetches below re-bind every set that's
    // still enabled onto a fresh client (a stopped SevenTvEvents is not restartable).
    this.#sevenTvScopes.clear()
    this.#sevenTvEvents?.stop()
    this.#sevenTvEvents = undefined
    // Cancel pending failure retries — the full re-fetch below re-schedules what still fails.
    this.#clearAllRetries()
    const tasks: Array<Promise<void>> = []
    if (this.#globalLists !== undefined) {
      tasks.push(
        this.loadGlobals().catch(() => {
          // Best-effort: keep the current globals.
        })
      )
    }
    for (const [key, scope] of this.#channelScopes) {
      tasks.push(this.#loadChannel(key, scope))
    }
    const userScope = this.#userScope
    if (userScope !== undefined) {
      tasks.push(this.#loadUser(userScope))
    }
    await Promise.all(tasks)
  }

  /** Stop background work (the 7TV EventAPI socket, retries). Safe to call twice; not re-startable. */
  dispose(): void {
    this.#disposed = true
    this.#clearAllRetries()
    for (const timer of this.#recheckTimers.values()) {
      clearTimeout(timer)
    }
    this.#recheckTimers.clear()
    if (this.#allNotifyTimer !== undefined) {
      clearTimeout(this.#allNotifyTimer)
      this.#allNotifyTimer = undefined
    }
    this.#sevenTvEvents?.stop()
    this.#sevenTvEvents = undefined
  }

  #clearAllRetries(): void {
    for (const timer of this.#retryTimers.values()) {
      clearTimeout(timer)
    }
    this.#retryTimers.clear()
    this.#retryAttempts.clear()
  }

  /** Bind a loaded 7TV set to a scope and lazily start the EventAPI client to watch it. */
  #watchSevenTvSet(setId: string | undefined, scope: string): void {
    // The providers guard covers loads that were in flight when 7TV was toggled off.
    if (setId === undefined || this.#disposed || !this.#providers().sevenTv) {
      return
    }
    let scopes = this.#sevenTvScopes.get(setId)
    if (scopes === undefined) {
      scopes = new Set()
      this.#sevenTvScopes.set(setId, scopes)
    }
    scopes.add(scope)
    this.#sevenTvEvents ??= new SevenTvEvents((id, change) => {
      this.#applySevenTvChange(id, change)
    }, this.#createSocket)
    this.#sevenTvEvents.watch(setId)
  }

  #unbindSevenTvScope(scope: string): void {
    for (const [setId, scopes] of this.#sevenTvScopes) {
      scopes.delete(scope)
      if (scopes.size === 0) {
        this.#sevenTvScopes.delete(setId)
        this.#sevenTvEvents?.unwatch(setId)
      }
    }
  }

  /** Apply a live EventAPI change to every scope backed by the set, re-indexing each. */
  #applySevenTvChange(setId: string, change: SevenTvSetChange): void {
    const scopes = this.#sevenTvScopes.get(setId)
    if (scopes === undefined) {
      return
    }
    for (const scope of scopes) {
      if (scope === 'global' && this.#globalLists !== undefined) {
        mutateSevenTv(this.#globalLists, change)
        this.#global = this.#indexLists(this.#globalLists)
        // Global emotes apply in every column.
        this.#notifyAllChanged()
      } else if (scope === 'user' && this.#userLists !== undefined) {
        mutateSevenTv(this.#userLists, change)
        this.#userEmotes = this.#indexLists(this.#userLists)
        // So do the account's own.
        this.#notifyAllChanged()
      } else {
        const lists = this.#channelLists.get(scope)
        if (lists !== undefined) {
          mutateSevenTv(lists, change)
          this.#channels.set(scope, this.#indexLists(lists))
          this.#notifyScopeKey(scope)
        }
      }
    }
  }

  /** Set the Twitch global + user emote catalog (Helix), or clear it on logout. */
  setTwitchGlobal(emotes: ResolvedEmote[]): void {
    this.#twitchGlobal = buildIndex([emotes])
    this.#notifyAllChanged()
  }

  /** Set a Twitch channel's native emotes (Helix), keyed by room id. */
  setTwitchChannel(roomId: string, emotes: ResolvedEmote[]): void {
    this.#twitchChannels.set(roomId, buildIndex([emotes]))
    this.#notifyIndexChanged({ platform: 'twitch', channelId: roomId })
  }

  clearTwitch(): void {
    this.#twitchGlobal = new Map()
    this.#twitchChannels.clear()
    this.#notifyAllChanged()
  }

  /**
   * Set a YouTube channel's proprietary/member emojis (from its live-chat catalog) for the picker
   * and autocomplete. Not used for message tokenization — incoming YouTube emojis are already
   * imaged by the message parser, so these only power composing.
   */
  setYouTubeEmojis(channelId: string, emotes: ResolvedEmote[]): void {
    this.#youtubeEmojis.set(channelId, buildIndex([emotes]))
  }

  /**
   * The indexes a column resolves against right now. `tokenize`, `tokenizerFor` and `list` all read
   * a column through this, and the links are read on every call, so none of them can hold a link
   * that has since moved. A column with no scope yet has no own, linked or native channel layer.
   * The hidden 7TV sets are read on every call too. Which sources they hide, the hide key of each
   * source and the show keys of each hidden one are worked out here once (see
   * {@link resolveHides}), and a hidden source's 7TV index is left out of its layers, so all three
   * drop it together. The global 7TV set cannot be hidden, and a column with no scope hides
   * nothing.
   *
   * The layers, highest precedence first: the column's own third-party emotes (origin `channel`,
   * source its scope key), then its YouTube member emoji (the same, list-only); each linked
   * channel's (`linked`, its scope key); the account's own (`user`, `'user'`); third-party global
   * (`global`, `'global'`); the Twitch channel's native emotes (`channel`, the column's scope
   * key); Twitch global with the account's usable Twitch emotes (`global`, `'global'`).
   */
  #viewFor(scope: EmoteScope | undefined): ColumnView {
    const ownKey = scope === undefined ? undefined : scopeKey(scope)
    const linkedKeys = scope === undefined ? [] : this.#linkedKeys(scope)
    const hides =
      ownKey === undefined
        ? resolveHides([], new Set())
        : resolveHides(this.#hideableSources(ownKey, linkedKeys), this.#hiddenAccountsIn(ownKey))
    const { hiddenSources } = hides
    const layers: ColumnLayer[] = [
      ...(scope === undefined ? [] : this.#ownLayers(scope, hiddenSources)),
      ...this.#loadedLayers(linkedKeys, 'linked', hiddenSources),
      ...sourceLayers('user', 'user', this.#userEmotes, hiddenSources.has('user')),
      ...sourceLayers('global', 'global', this.#global, false),
      ...(scope === undefined ? [] : this.#twitchChannelLayers(scope)),
      { index: this.#twitchGlobal, origin: 'global', source: 'global' }
    ]
    return {
      layers,
      lookupLayers: layers.filter((layer) => layer.listOnly !== true),
      linkedKeys,
      ...hides
    }
  }

  /**
   * The sources of the column on `ownKey` whose 7TV set can be hidden there, loaded or not, each
   * with the account it belongs to and the set last fetched for it: the column's own channel and
   * each linked one, which are their own accounts, and `'user'` while an account identity is set,
   * whose account is that identity's scope key. That account is fetched a second time, as a
   * channel, when its channel is the column's own or linked: see {@link withAccountSetIds}.
   */
  #hideableSources(ownKey: string, linkedKeys: readonly string[]): HideableSource[] {
    const sources: HideableSource[] = [ownKey, ...linkedKeys].map((key) => ({
      source: key,
      account: key,
      setId: this.#channelLists.get(key)?.sevenTvSetId
    }))
    if (this.#userScope !== undefined) {
      sources.push({
        source: 'user',
        account: scopeKey(this.#userScope),
        setId: this.#userLists?.sevenTvSetId
      })
    }
    return withAccountSetIds(sources)
  }

  /** A column's own third-party layers, once loaded, then its YouTube member emoji, list-only. */
  #ownLayers(scope: EmoteScope, hiddenSources: ReadonlySet<EmoteSourceKey>): ColumnLayer[] {
    const key = scopeKey(scope)
    const layers = this.#loadedLayers([key], 'channel', hiddenSources)
    const emojis =
      scope.platform === 'youtube' ? this.#youtubeEmojis.get(scope.channelId) : undefined
    if (emojis !== undefined) {
      layers.push({ index: emojis, origin: 'channel', source: key, listOnly: true })
    }
    return layers
  }

  /** A Twitch column's native channel emotes, once Helix has supplied them. */
  #twitchChannelLayers(scope: EmoteScope): ColumnLayer[] {
    const index =
      scope.platform === 'twitch' ? this.#twitchChannels.get(scope.channelId) : undefined
    return index === undefined ? [] : [{ index, origin: 'channel', source: scopeKey(scope) }]
  }

  /**
   * The accounts, by scope key, stored as hidden for the column on `channel`. An entry made for
   * another channel is not this column's: one left behind by a column that has since moved to
   * another channel stays unused.
   */
  #hiddenAccountsIn(channel: string): Set<string> {
    const hidden = new Set<string>()
    for (const entry of this.#column.hiddenSevenTvSets?.() ?? []) {
      if (entry.channel === channel) {
        hidden.add(entry.source)
      }
    }
    return hidden
  }

  /**
   * The keys of the scopes linked to `scope`, ordered by scope key whatever order the links arrive
   * in, so a code two of them define resolves the same on every call.
   */
  #linkedKeys(scope: EmoteScope): string[] {
    return this.#column.linkedScopes(scope).map(scopeKey).sort(compareCodeUnits)
  }

  /**
   * The layers, tagged `origin`, of the channel scopes among `keys` that have loaded, in the order
   * given.
   */
  #loadedLayers(
    keys: string[],
    origin: EmoteOrigin,
    hiddenSources: ReadonlySet<EmoteSourceKey>
  ): ColumnLayer[] {
    const loaded: ColumnLayer[] = []
    for (const key of keys) {
      const index = this.#channels.get(key)
      if (index !== undefined) {
        loaded.push(...sourceLayers(key, origin, index, hiddenSources.has(key)))
      }
    }
    return loaded
  }

  /**
   * All emotes a column can use, each code once, tagged with the origin and source of the layer
   * it comes from. The first layer that has a code wins, in the order chat resolves a word (the
   * view's layer order), so the emote listed for a code is the one that code renders as. A YouTube
   * column's member emoji, which chat text is not matched against, are listed after the column's
   * own third-party emotes. With no scope, only the layers every column has. `sources` names
   * every source in the column's context whether or not it has emotes: its own scope, each linked
   * scope, `'user'` while an account identity is set, and `'global'`. A source whose 7TV set is
   * hidden in the column's channel says so there, and that set's emotes are not listed. Each
   * source that can be hidden carries its `hideKey`, and each hidden one its `showKeys` (see
   * {@link ColumnEmoteList}).
   */
  list(scope?: EmoteScope): ColumnEmoteList {
    const view = this.#viewFor(scope)
    const emotes: ColumnEmoteList['emotes'] = []
    const seen = new Set<string>()
    for (const layer of view.layers) {
      for (const emote of layer.index.values()) {
        if (!seen.has(emote.code)) {
          emotes.push({ ...emote, origin: layer.origin, source: layer.source })
          seen.add(emote.code)
        }
      }
    }
    const ownKey = scope === undefined ? undefined : scopeKey(scope)
    return { emotes, sources: this.#sourcesOf(ownKey, view) }
  }

  /** The sources {@link list} reports for a column: own, linked by scope key, account, global. */
  #sourcesOf(ownKey: string | undefined, view: ColumnView): ColumnEmoteList['sources'] {
    const sources: ColumnEmoteList['sources'] = []
    const add = (key: EmoteSourceKey, origin: EmoteOrigin): void => {
      const hideKey = view.hideKeys.get(key)
      const showKeys = view.showKeys.get(key)
      sources.push({
        key,
        origin,
        sevenTvHidden: view.hiddenSources.has(key),
        ...(hideKey === undefined ? {} : { hideKey }),
        ...(showKeys === undefined ? {} : { showKeys })
      })
    }
    if (ownKey !== undefined) {
      add(ownKey, 'channel')
    }
    for (const key of view.linkedKeys) {
      add(key, 'linked')
    }
    if (this.#userScope !== undefined) {
      add('user', 'user')
    }
    add('global', 'global')
    return sources
  }

  tokenize(fragments: Fragment[], platform: Platform, channelId: string | undefined): Fragment[] {
    return this.tokenizerFor(platform, channelId)(fragments)
  }

  /**
   * A tokenizer for one column, resolved once: use it for a batch of that column's messages, so the
   * column's links are read once rather than once per message. It reflects the indexes and links as
   * they were when it was made; make a new one for each batch.
   */
  tokenizerFor(
    platform: Platform,
    channelId: string | undefined
  ): (fragments: Fragment[]) => Fragment[] {
    const view = this.#viewFor(channelId === undefined ? undefined : { platform, channelId })
    if (view.lookupLayers.every((layer) => layer.index.size === 0)) {
      return (fragments) => fragments
    }
    return (fragments) => {
      const result: Fragment[] = []
      for (const fragment of fragments) {
        if (fragment.type === 'text' && fragment.verbatim !== true) {
          this.#tokenizeText(fragment.text, view, result)
        } else {
          result.push(fragment)
        }
      }
      return result
    }
  }

  #tokenizeText(text: string, view: ColumnView, out: Fragment[]): void {
    let buffer = ''
    for (const piece of text.split(/(\s+)/)) {
      if (piece === '') {
        continue
      }
      const emote = piece.trim() === '' ? undefined : lookup(view, piece)
      if (emote === undefined) {
        buffer += piece
        continue
      }
      if (buffer !== '') {
        out.push({ type: 'text', text: buffer })
        buffer = ''
      }
      out.push({
        type: 'emote',
        code: emote.code,
        url: emote.url,
        provider: emote.provider,
        zeroWidth: emote.zeroWidth,
        animated: emote.animated,
        matched: true
      })
    }
    if (buffer !== '') {
      out.push({ type: 'text', text: buffer })
    }
  }
}
