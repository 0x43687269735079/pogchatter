import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import {
  type AccountAgeSettings,
  type AppSettings,
  type BanRule,
  type ChatLogSettings,
  DEFAULT_SETTINGS,
  type EmoteLink,
  type EmoteProvider,
  type Favourite,
  type HiddenSevenTvSet,
  type HighlightRule,
  MAX_BUFFER_SIZE,
  DEFAULT_AGE_DAYS,
  MAX_EMOTE_LINKS,
  MAX_FAVOURITES,
  MAX_FONT_SIZE,
  MAX_HIDDEN_SEVENTV_SETS,
  MIN_BUFFER_SIZE,
  MIN_FONT_SIZE,
  type ModerationRule,
  type ModerationSettings,
  type MonitoredUser,
  type MonitorView,
  type Platform,
  PREBAN_RESTART_NOTE,
  type PrebanSettings,
  type RawLogSettings,
  type SettingsSaveResult
} from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { emoteLinkOf } from '@shared/emoteLinks'
import { canonicalAuthorId } from '@shared/identity'
import { MAX_PATTERN_LENGTH } from '@shared/patternMatch'
import { normaliseStreamerKey } from '@shared/streamerKey'
import { isApprovedEmoteUrl } from '@main/net/imageUrl'
import { channelId, isPlatform } from '@main/sources/channelId'

export interface PersistedChannel {
  platform: Platform
  target: string
  id: string
  /** Display label override (e.g. a discovered stream title), so columns keep their name across restarts. */
  label?: string
  /** Cross-platform streamer identity key, once resolved (see `@shared/streamerKey`). */
  streamerKey?: string
  /** YouTube creator channel id, once resolved. */
  creatorId?: string
}

interface Config {
  channels: PersistedChannel[]
  visitorData?: string
  settings: AppSettings
}

function isPersistedChannel(value: unknown): value is PersistedChannel {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const channel = value as Record<string, unknown>
  return (
    isPlatform(channel['platform']) &&
    typeof channel['target'] === 'string' &&
    typeof channel['id'] === 'string' &&
    (channel['label'] === undefined || typeof channel['label'] === 'string')
  )
}

/**
 * Keep `streamerKey`/`creatorId` only when they're non-empty strings, dropping the key entirely
 * otherwise — a stale or hand-edited config file can carry junk (wrong type, or an empty string),
 * and `exactOptionalPropertyTypes` means "unset" must be the key's absence, not `''`.
 */
function sanitizePersistedChannel(channel: PersistedChannel): PersistedChannel {
  const { platform, target, id, label, streamerKey, creatorId } = channel
  const sanitized: PersistedChannel = { platform, target, id }
  if (typeof label === 'string') {
    sanitized.label = label
  }
  if (typeof streamerKey === 'string' && streamerKey !== '') {
    sanitized.streamerKey = streamerKey
  }
  if (typeof creatorId === 'string' && creatorId !== '') {
    sanitized.creatorId = creatorId
  }
  return sanitized
}

/**
 * Recompute each persisted channel's id from its target, so entries written under an older
 * normalization scheme (e.g. /channel/ URLs before they canonicalized to the bare UC id) keep
 * matching the live source ids — otherwise removing such a column would never stick. Entries
 * whose targets now collapse to one id keep only the first.
 */
function recomputeChannelIds(channels: PersistedChannel[]): PersistedChannel[] {
  const result: PersistedChannel[] = []
  for (const channel of channels) {
    const id = channelId(channel.platform, channel.target)
    if (!result.some((existing) => existing.id === id)) {
      result.push({ ...channel, id })
    }
  }
  return result
}

/** One highlight rule from untrusted JSON, or undefined if it isn't a valid rule. */
function sanitizeHighlight(value: unknown): HighlightRule | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const pattern = input['pattern']
  const target = input['target']
  if (
    typeof pattern !== 'string' ||
    pattern === '' ||
    (target !== 'user' && target !== 'message')
  ) {
    return undefined
  }
  const rule: HighlightRule = { pattern, isRegex: input['isRegex'] === true, target }
  if (typeof input['color'] === 'string') {
    rule.color = input['color']
  }
  for (const key of ['flash', 'sound', 'notify'] as const) {
    if (typeof input[key] === 'boolean') {
      rule[key] = input[key] as boolean
    }
  }
  return rule
}

/** One monitor view from untrusted JSON, or undefined if it isn't a valid view. */
function sanitizeMonitor(value: unknown): MonitorView | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const id = input['id']
  const label = input['label']
  const members = input['members']
  if (typeof id !== 'string' || id === '' || typeof label !== 'string' || !Array.isArray(members)) {
    return undefined
  }
  return { id, label, members: members.filter((m): m is string => typeof m === 'string') }
}

/** One moderation watchlist rule from untrusted JSON, or undefined if its pattern is missing/empty. */
export function sanitizeModerationRule(value: unknown): ModerationRule | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const pattern = input['pattern']
  if (typeof pattern !== 'string' || pattern === '') {
    return undefined
  }
  return { pattern, isRegex: input['isRegex'] === true }
}

/**
 * One pre-ban rule from untrusted JSON (a stale config, an imported file, or the renderer), or
 * undefined if its pattern is missing/empty/oversized. Platforms keep only known values; an empty
 * platform list collapses to "both" (the key is dropped).
 */
export function sanitizeBanRule(value: unknown): BanRule | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const pattern = input['pattern']
  if (typeof pattern !== 'string' || pattern === '' || pattern.length > MAX_PATTERN_LENGTH) {
    return undefined
  }
  const rule: BanRule = { pattern, isRegex: input['isRegex'] === true }
  if (Array.isArray(input['platforms'])) {
    const platforms = input['platforms'].filter(isPlatform)
    if (platforms.length > 0 && platforms.length < 2) {
      rule.platforms = platforms
    }
  }
  if (typeof input['note'] === 'string' && input['note'].trim() !== '') {
    rule.note = input['note'].trim().slice(0, 500)
  }
  return rule
}

/**
 * One monitored user from untrusted JSON, or undefined if it isn't a valid entry. A YouTube user
 * saved under a bare name by an earlier build comes back under the `name:` key their lines carry
 * today, so the entry keeps highlighting them and can still be removed.
 */
function sanitizeMonitoredUser(value: unknown): MonitoredUser | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const userId = input['userId']
  if (!isPlatform(input['platform']) || typeof userId !== 'string' || userId === '') {
    return undefined
  }
  const entry: MonitoredUser = {
    platform: input['platform'],
    userId: canonicalAuthorId(input['platform'], userId),
    addedAt:
      typeof input['addedAt'] === 'number' && Number.isFinite(input['addedAt'])
        ? input['addedAt']
        : 0
  }
  if (typeof input['handle'] === 'string' && input['handle'] !== '') {
    entry.handle = input['handle']
  }
  return entry
}

/**
 * The valid monitored users of a stored or submitted list, one per account. Two entries for the
 * same user (a bare name and its `name:` form, or a plain repeat) become the one added first, in
 * the place of the first of them; which survives does not depend on their order in the list.
 */
function sanitizeMonitoredUsers(values: readonly unknown[]): MonitoredUser[] {
  const byKey = new Map<string, MonitoredUser>()
  for (const value of values) {
    const user = sanitizeMonitoredUser(value)
    if (user === undefined) {
      continue
    }
    const key = `${user.platform}:${user.userId}`
    const kept = byKey.get(key)
    byKey.set(key, kept === undefined ? user : firstAdded(kept, user))
  }
  return [...byKey.values()]
}

/** Of two entries for one user, the one added first; at the same time, the one with a handle. */
function firstAdded(a: MonitoredUser, b: MonitoredUser): MonitoredUser {
  if (a.addedAt !== b.addedAt) {
    return a.addedAt < b.addedAt ? a : b
  }
  return (b.handle ?? '') > (a.handle ?? '') ? b : a
}

/** Pre-ban settings from untrusted JSON, or undefined if not a valid object. */
function sanitizePreban(value: unknown): PrebanSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const rules = Array.isArray(input['rules'])
    ? input['rules'].map(sanitizeBanRule).filter((rule): rule is BanRule => rule !== undefined)
    : []
  // The safety defaults are the conservative ones: auto-ban stays opted out and dry-run stays on
  // unless the stored value explicitly says otherwise.
  return { enabled: input['enabled'] === true, dryRun: input['dryRun'] !== false, rules }
}

/**
 * Account-age settings from untrusted JSON; undefined only when there is no value at all (the key
 * is absent, so nothing is to change). Off unless explicitly on; a threshold that isn't a whole
 * number of days in 1–365 becomes the default. Anything that isn't these settings — not an
 * object, an array, or the earlier shape that listed rules instead of a threshold — is flagging
 * off at the default threshold: it never switches lookups on.
 */
export function sanitizeAccountAge(value: unknown): AccountAgeSettings | undefined {
  if (value === undefined) {
    return undefined
  }
  const off: AccountAgeSettings = { enabled: false, underDays: DEFAULT_AGE_DAYS }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return off
  }
  const input = value as Record<string, unknown>
  if (!('underDays' in input) && 'rules' in input) {
    return off
  }
  const days = input['underDays']
  const underDays =
    typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 365
      ? days
      : DEFAULT_AGE_DAYS
  return { enabled: input['enabled'] === true, underDays }
}

/** Moderation settings from untrusted JSON, or undefined if not a valid object. */
function sanitizeModeration(value: unknown): ModerationSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const rules = Array.isArray(input['rules'])
    ? input['rules']
        .map(sanitizeModerationRule)
        .filter((rule): rule is ModerationRule => rule !== undefined)
    : []
  return { rules, sound: input['sound'] !== false, notify: input['notify'] === true }
}

/** Chat-log settings from untrusted JSON, or undefined if not a valid object. */
function sanitizeChatLog(value: unknown): ChatLogSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  return {
    enabled: input['enabled'] === true,
    directory: typeof input['directory'] === 'string' ? input['directory'] : ''
  }
}

/** Raw-log settings from untrusted JSON, or undefined if not a valid object. */
function sanitizeRawLog(value: unknown): RawLogSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  return { enabled: input['enabled'] === true }
}

/** A ceiling on the donation streamer list: a tab per streamer is the realistic scale. */
const MAX_DONATION_STREAMERS = 200

/** Every {@link EmoteProvider}; typed as a record so a new provider must be listed here. */
const EMOTE_PROVIDERS: Readonly<Record<EmoteProvider, true>> = {
  twitch: true,
  youtube: true,
  '7tv': true,
  bttv: true,
  ffz: true
}

function isEmoteProvider(value: unknown): value is EmoteProvider {
  return typeof value === 'string' && Object.hasOwn(EMOTE_PROVIDERS, value)
}

const MAX_FAVOURITE_URL_LENGTH = 2048

/** True for an approved emote image URL (see `isApprovedEmoteUrl`) of at most 2,048 characters. */
function isFavouriteUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_FAVOURITE_URL_LENGTH &&
    isApprovedEmoteUrl(value)
  )
}

/** A string of `min`–`max` units (as `measure` counts them) with no whitespace. */
function isToken(value: unknown, max: number, measure: (text: string) => number): value is string {
  if (typeof value !== 'string' || /\s/u.test(value)) {
    return false
  }
  const length = measure(value)
  return length >= 1 && length <= max
}

const codeUnits = (text: string): number => text.length
const codePoints = (text: string): number => [...text].length

/** One favourite from untrusted JSON, rebuilt from its known fields, or undefined if invalid. */
function sanitizeFavourite(value: unknown): Favourite | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  if (input['kind'] === 'emoji') {
    const native = input['native']
    return isToken(native, 32, codeUnits) ? { kind: 'emoji', native } : undefined
  }
  const { code, provider, url, animated } = input
  if (
    input['kind'] !== 'emote' ||
    !isToken(code, 100, codePoints) ||
    !isEmoteProvider(provider) ||
    !isFavouriteUrl(url) ||
    typeof animated !== 'boolean'
  ) {
    return undefined
  }
  return { kind: 'emote', code, provider, url, animated }
}

/**
 * The valid favourites of a stored or submitted list, or undefined when it isn't a list. One per
 * key (an emoji's native string, an emote's code), the first kept, in list order; at most
 * {@link MAX_FAVOURITES}.
 */
function sanitizeFavourites(value: unknown): Favourite[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const byKey = new Map<string, Favourite>()
  for (const entry of value) {
    const favourite = sanitizeFavourite(entry)
    if (favourite === undefined) {
      continue
    }
    const key = favourite.kind === 'emoji' ? `emoji:${favourite.native}` : `emote:${favourite.code}`
    if (!byKey.has(key)) {
      byKey.set(key, favourite)
    }
  }
  return [...byKey.values()].slice(0, MAX_FAVOURITES)
}

/** A scope key: `twitch:` or `youtube:` followed by that platform's account id. */
function isScopeKey(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const colon = value.indexOf(':')
  const platform = value.slice(0, colon)
  return colon > 0 && isPlatform(platform) && isAccountId(platform, value.slice(colon + 1))
}

/** One hidden 7TV set from untrusted JSON, rebuilt from its known fields, or undefined. */
function sanitizeHiddenSevenTvSet(value: unknown): HiddenSevenTvSet | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const { channel, source } = value as Record<string, unknown>
  if (!isScopeKey(channel) || !isScopeKey(source)) {
    return undefined
  }
  return { channel, source }
}

/** Plain code-unit order, so the stored order never depends on the locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

/**
 * The valid hidden 7TV sets of a stored or submitted list, or undefined when it isn't a list. One
 * per (channel, source) pair, sorted by `channel` then `source`; the first
 * {@link MAX_HIDDEN_SEVENTV_SETS} of that order.
 */
function sanitizeHiddenSevenTvSets(value: unknown): HiddenSevenTvSet[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const sorted = value
    .map(sanitizeHiddenSevenTvSet)
    .filter((entry): entry is HiddenSevenTvSet => entry !== undefined)
    .sort((a, b) => compareCodeUnits(a.channel, b.channel) || compareCodeUnits(a.source, b.source))
  const unique = sorted.filter((entry, index) => {
    const previous = sorted[index - 1]
    return previous?.channel !== entry.channel || previous.source !== entry.source
  })
  return unique.slice(0, MAX_HIDDEN_SEVENTV_SETS)
}

/**
 * One emote link from untrusted JSON, rebuilt from its known fields with its keys in code-unit
 * order, or undefined unless both keys are scope keys on different platforms.
 */
function sanitizeEmoteLink(value: unknown): EmoteLink | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const { a, b } = value as Record<string, unknown>
  if (!isScopeKey(a) || !isScopeKey(b)) {
    return undefined
  }
  const platformOf = (key: string): string => key.slice(0, key.indexOf(':'))
  return platformOf(a) === platformOf(b) ? undefined : emoteLinkOf(a, b)
}

/**
 * The valid emote links of a stored or submitted list, or undefined when it isn't a list. One per
 * pair, sorted by `a` then `b`; the first {@link MAX_EMOTE_LINKS} of that order.
 */
function sanitizeEmoteLinks(value: unknown): EmoteLink[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const sorted = value
    .map(sanitizeEmoteLink)
    .filter((link): link is EmoteLink => link !== undefined)
    .sort((x, y) => compareCodeUnits(x.a, y.a) || compareCodeUnits(x.b, y.b))
  const unique = sorted.filter((link, index) => {
    const previous = sorted[index - 1]
    return previous?.a !== link.a || previous.b !== link.b
  })
  return unique.slice(0, MAX_EMOTE_LINKS)
}

/** Keep only known setting keys with the right types, so a stale file or the renderer can't inject arbitrary config. */
function sanitizeSettings(value: unknown): Partial<AppSettings> {
  if (typeof value !== 'object' || value === null) {
    return {}
  }
  const input = value as Record<string, unknown>
  const settings: Partial<AppSettings> = {}
  if (typeof input['devMode'] === 'boolean') {
    settings.devMode = input['devMode']
  }
  if (typeof input['bufferSize'] === 'number' && Number.isFinite(input['bufferSize'])) {
    // Clamp to the supported range, so a hand-edited file can't ask for an unrenderable buffer.
    settings.bufferSize = Math.max(
      MIN_BUFFER_SIZE,
      Math.min(MAX_BUFFER_SIZE, Math.round(input['bufferSize']))
    )
  }
  if (Array.isArray(input['highlights'])) {
    settings.highlights = input['highlights']
      .map(sanitizeHighlight)
      .filter((rule): rule is HighlightRule => rule !== undefined)
  }
  if (Array.isArray(input['monitors'])) {
    settings.monitors = input['monitors']
      .map(sanitizeMonitor)
      .filter((monitor): monitor is MonitorView => monitor !== undefined)
  }
  const moderation = sanitizeModeration(input['moderation'])
  if (moderation !== undefined) {
    settings.moderation = moderation
  }
  const accountAge = sanitizeAccountAge(input['accountAge'])
  if (accountAge !== undefined) {
    settings.accountAge = accountAge
  }
  const preban = sanitizePreban(input['preban'])
  if (preban !== undefined) {
    settings.preban = preban
  }
  if (Array.isArray(input['monitoredUsers'])) {
    settings.monitoredUsers = sanitizeMonitoredUsers(input['monitoredUsers'])
  }
  if (input['theme'] === 'ice' || input['theme'] === 'midnight') {
    settings.theme = input['theme']
  }
  if (typeof input['fontSize'] === 'number' && Number.isFinite(input['fontSize'])) {
    settings.fontSize = Math.max(
      MIN_FONT_SIZE,
      Math.min(MAX_FONT_SIZE, Math.round(input['fontSize']))
    )
  }
  if (typeof input['emoteProviders'] === 'object' && input['emoteProviders'] !== null) {
    const providers = input['emoteProviders'] as Record<string, unknown>
    settings.emoteProviders = {
      sevenTv: providers['sevenTv'] !== false,
      bttv: providers['bttv'] !== false,
      ffz: providers['ffz'] !== false
    }
  }
  if (Array.isArray(input['columnOrder'])) {
    settings.columnOrder = input['columnOrder']
      .filter((id): id is string => typeof id === 'string' && id !== '')
      .slice(0, 200)
  }
  if (input['layout'] === 'scroll' || input['layout'] === 'tabs') {
    settings.layout = input['layout']
  }
  if (typeof input['activeTabId'] === 'string' && input['activeTabId'] !== '') {
    settings.activeTabId = input['activeTabId']
  }
  const chatLog = sanitizeChatLog(input['chatLog'])
  if (chatLog !== undefined) {
    settings.chatLog = chatLog
  }
  if (typeof input['allowPlaintextCredentials'] === 'boolean') {
    settings.allowPlaintextCredentials = input['allowPlaintextCredentials']
  }
  if (typeof input['keepAwake'] === 'boolean') {
    settings.keepAwake = input['keepAwake']
  }
  if (typeof input['twitchHistory'] === 'boolean') {
    settings.twitchHistory = input['twitchHistory']
  }
  // Empty means "follow the system locale"; anything else must look like an ISO 4217 code, so a
  // garbage value falls back to the default rather than reaching the rate request.
  const baseCurrency = input['baseCurrency']
  if (
    typeof baseCurrency === 'string' &&
    (baseCurrency === '' || /^[A-Za-z]{3}$/u.test(baseCurrency))
  ) {
    settings.baseCurrency = baseCurrency.toUpperCase()
  }
  if (typeof input['showConvertedAmounts'] === 'boolean') {
    settings.showConvertedAmounts = input['showConvertedAmounts']
  }
  if (
    input['spelling'] === 'en-US' ||
    input['spelling'] === 'en-GB' ||
    input['spelling'] === 'off'
  ) {
    settings.spelling = input['spelling']
  }
  const rawLog = sanitizeRawLog(input['rawLog'])
  if (rawLog !== undefined) {
    settings.rawLog = rawLog
  }
  if (typeof input['embedGifs'] === 'boolean') {
    settings.embedGifs = input['embedGifs']
  }
  if (typeof input['donationsPanel'] === 'boolean') {
    settings.donationsPanel = input['donationsPanel']
  }
  if (typeof input['chatterStats'] === 'boolean') {
    settings.chatterStats = input['chatterStats']
  }
  if (typeof input['alwaysShowModerationPanel'] === 'boolean') {
    settings.alwaysShowModerationPanel = input['alwaysShowModerationPanel']
  }
  if (Array.isArray(input['donationStreamers'])) {
    const keys = input['donationStreamers']
      .filter((key): key is string => typeof key === 'string')
      .map((key) => normaliseStreamerKey(key))
      .filter((key) => key !== '')
    settings.donationStreamers = [...new Set(keys)].slice(0, MAX_DONATION_STREAMERS)
  }
  const favourites = sanitizeFavourites(input['favourites'])
  if (favourites !== undefined) {
    settings.favourites = favourites
  }
  const hiddenSevenTvSets = sanitizeHiddenSevenTvSets(input['hiddenSevenTvSets'])
  if (hiddenSevenTvSets !== undefined) {
    settings.hiddenSevenTvSets = hiddenSevenTvSets
  }
  const emoteLinks = sanitizeEmoteLinks(input['emoteLinks'])
  if (emoteLinks !== undefined) {
    settings.emoteLinks = emoteLinks
  }
  return settings
}

/**
 * A failed config write as an error naming only the error code: the filesystem's own message
 * carries the file path (inside the user's home folder), and this text can reach the renderer.
 * The original error stays as the cause.
 */
function saveFailure(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code
  const detail = typeof code === 'string' && /^[A-Z0-9_]+$/u.test(code) ? ` (${code})` : ''
  return new Error(`Couldn't write the settings file${detail}`, { cause: error })
}

/**
 * Run a config write for a caller that carries on whatever happens: a failed write is logged with
 * `operation` (what was being saved, and for which channel) and the error's code-only message,
 * never the settings, and answered (the same path-free text) for a caller that tells the user. The
 * store still holds what the file holds.
 */
export function writeOrLog(operation: string, write: () => void): string | undefined {
  try {
    write()
    return undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    console.error(`Config not saved (${operation}): ${reason}`)
    return reason
  }
}

/** Whether pre-ban acts for real: switched on and not in dry run. */
function prebanIsLive(preban: PrebanSettings): boolean {
  return preban.enabled && !preban.dryRun
}

/** True when `current` pre-ban is live and `wanted` is not (disabled, or a dry run). */
function switchesPrebanOff(current: PrebanSettings, wanted: PrebanSettings): boolean {
  return prebanIsLive(current) && !prebanIsLive(wanted)
}

/**
 * Plain-JSON persistence for non-sensitive settings (the channel list). Every change is written
 * to disk first and adopted in memory only once the new file is in place, so memory never holds
 * a change the file lacks — except a pre-ban switch-off, which takes effect even when its save
 * fails.
 */
export class ConfigStore {
  readonly #path: string
  readonly #firstRun: boolean
  #config: Config
  // What a fresh load would read: differs from `#config` only by a suspended pre-ban.
  #committed: Config

  constructor() {
    this.#path = join(app.getPath('userData'), 'config.json')
    this.#firstRun = !existsSync(this.#path)
    this.#config = this.#load()
    this.#committed = this.#config
  }

  /** True when no config file existed at startup (so env channels can seed it once). */
  get firstRun(): boolean {
    return this.#firstRun
  }

  channels(): PersistedChannel[] {
    return this.#config.channels
  }

  /** Throws when the file can't be written, leaving the channel list as it was. */
  addChannel(channel: PersistedChannel): void {
    if (!this.#config.channels.some((existing) => existing.id === channel.id)) {
      this.#commit({ ...this.#config, channels: [...this.#config.channels, channel] })
    }
  }

  /** Throws when the file can't be written, leaving the channel list as it was. */
  removeChannel(id: string): void {
    const next = this.#config.channels.filter((channel) => channel.id !== id)
    if (next.length !== this.#config.channels.length) {
      this.#commit({ ...this.#config, channels: next })
    }
  }

  /**
   * Patch a persisted channel's resolved streamer identity (streamerKey/creatorId). A no-op for an
   * unknown id, and saves only when the patch actually changes something. Throws when the file
   * can't be written, leaving the channel as it was.
   */
  updateChannel(id: string, patch: { streamerKey?: string; creatorId?: string }): void {
    const index = this.#config.channels.findIndex((channel) => channel.id === id)
    const current = this.#config.channels[index]
    if (current === undefined) {
      return
    }
    let changed = false
    const next: PersistedChannel = { ...current }
    if (patch.streamerKey !== undefined && patch.streamerKey !== current.streamerKey) {
      next.streamerKey = patch.streamerKey
      changed = true
    }
    if (patch.creatorId !== undefined && patch.creatorId !== current.creatorId) {
      next.creatorId = patch.creatorId
      changed = true
    }
    if (!changed) {
      return
    }
    this.#commit({ ...this.#config, channels: this.#config.channels.with(index, next) })
  }

  /** The persisted YouTube visitor_data, for a durable browser identity across restarts. */
  visitorData(): string | undefined {
    return this.#config.visitorData
  }

  /** Throws when the file can't be written, leaving the stored value as it was. */
  setVisitorData(value: string): void {
    if (this.#config.visitorData !== value) {
      this.#commit({ ...this.#config, visitorData: value })
    }
  }

  /** The persisted app settings (defaults filled in for any missing key). */
  settings(): AppSettings {
    return { ...DEFAULT_SETTINGS, ...this.#config.settings }
  }

  /**
   * Merge a settings patch (known keys only) and persist it. A newly monitored user must have an
   * account id; one already monitored stays as it was saved. When the file can't be written the
   * settings stay as last saved, except that a pre-ban switch-off (disabled, or dry run) still
   * takes effect in memory so auto-ban stops; the error then says a restart may undo it.
   */
  setSettings(patch: Partial<AppSettings>): SettingsSaveResult {
    const clean = sanitizeSettings(patch)
    if (clean.monitoredUsers !== undefined) {
      const key = (user: MonitoredUser): string => `${user.platform}:${user.userId}`
      const known = new Set(this.settings().monitoredUsers.map(key))
      clean.monitoredUsers = clean.monitoredUsers.filter(
        (user) => known.has(key(user)) || isAccountId(user.platform, user.userId)
      )
    }
    const settings: AppSettings = { ...this.#config.settings, ...clean }
    try {
      this.#commit({ ...this.#config, settings })
      return { ok: true, settings: this.settings() }
    } catch (error) {
      // The write throws only saveFailure errors, whose message names the code, never the path.
      const reason = error instanceof Error ? error.message : 'unknown error'
      console.error('Failed to save config:', reason)
      if (switchesPrebanOff(this.#config.settings.preban, settings.preban)) {
        this.#suspendPreban(settings.preban)
      }
      let text = `${reason}; the last saved settings are back.`
      if (switchesPrebanOff(this.#committed.settings.preban, this.#config.settings.preban)) {
        text += ` ${PREBAN_RESTART_NOTE}`
      }
      return { ok: false, error: text, settings: this.settings() }
    }
  }

  /** Apply only the de-escalating part of `wanted` (off, dry run) to the pre-ban in memory. */
  #suspendPreban(wanted: PrebanSettings): void {
    const current = this.#config.settings.preban
    const preban: PrebanSettings = {
      ...current,
      enabled: current.enabled && wanted.enabled,
      dryRun: current.dryRun || wanted.dryRun
    }
    this.#config = { ...this.#config, settings: { ...this.#config.settings, preban } }
  }

  #load(): Config {
    if (!existsSync(this.#path)) {
      return { channels: [], settings: { ...DEFAULT_SETTINGS } }
    }
    let bytes: Buffer | undefined
    try {
      bytes = readFileSync(this.#path)
      const parsed = JSON.parse(bytes.toString('utf8')) as Partial<Config>
      const config: Config = {
        channels: Array.isArray(parsed.channels)
          ? recomputeChannelIds(
              parsed.channels.filter(isPersistedChannel).map(sanitizePersistedChannel)
            )
          : [],
        settings: { ...DEFAULT_SETTINGS, ...sanitizeSettings(parsed.settings) }
      }
      if (typeof parsed.visitorData === 'string' && parsed.visitorData !== '') {
        config.visitorData = parsed.visitorData
      }
      return config
    } catch {
      // Corrupt config: keep a backup for inspection rather than silently overwriting it.
      if (bytes !== undefined) {
        this.#backUp(bytes)
      }
      return { channels: [], settings: { ...DEFAULT_SETTINGS } }
    }
  }

  /** Copy a corrupt file's bytes to `config.json.bad`, private (0600), replacing an older copy. */
  #backUp(bytes: Buffer): void {
    const backup = `${this.#path}.bad`
    try {
      // A new file, so it never keeps an older copy's (possibly wider) mode.
      rmSync(backup, { force: true })
      writeFileSync(backup, bytes, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      console.error('Failed to back up the unreadable config:', error)
    }
  }

  /**
   * Write `next` to disk, then adopt it; on a failed write memory keeps what it held (the file's
   * contents, apart from a suspended pre-ban, which `next` carries to disk when built from memory).
   */
  #commit(next: Config): void {
    this.#write(next)
    this.#config = next
    this.#committed = next
  }

  /**
   * Temp file, then rename: a crash mid-write must not truncate the only copy of the channel list
   * and settings. The temp file is created fresh and private (0600), so the renamed config is too.
   * A failure throws a path-free error for the caller to report (setSettings, or writeOrLog).
   */
  #write(config: Config): void {
    const temp = `${this.#path}.tmp`
    try {
      // A leftover temp file (a crash mid-save) would keep its own mode: start from none.
      rmSync(temp, { force: true })
      writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.#path)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // Nothing more to do: the write already failed and is reported to the caller below.
      }
      throw saveFailure(error)
    }
  }
}
