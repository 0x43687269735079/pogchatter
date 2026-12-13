import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import {
  AGE_TIMEOUT_SECONDS,
  type AccountAgeRule,
  type AccountAgeSettings,
  type AppSettings,
  type BanRule,
  type ChatLogSettings,
  DEFAULT_SETTINGS,
  type HighlightRule,
  MAX_BUFFER_SIZE,
  MAX_AGE_RULES,
  MAX_FONT_SIZE,
  MIN_BUFFER_SIZE,
  MIN_FONT_SIZE,
  type ModerationRule,
  type ModerationSettings,
  type MonitoredUser,
  type MonitorView,
  type Platform,
  type PrebanSettings,
  type RawLogSettings
} from '@shared/model'
import { MAX_PATTERN_LENGTH } from '@shared/patternMatch'
import { normaliseStreamerKey } from '@shared/streamerKey'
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

/** One monitored user from untrusted JSON, or undefined if it isn't a valid entry. */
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
    userId,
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

/** One account-age rule from untrusted JSON, or undefined if it isn't a valid one. */
export function sanitizeAccountAgeRule(value: unknown): AccountAgeRule | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const underDays = input['underDays']
  if (typeof underDays !== 'number' || !Number.isInteger(underDays)) {
    return undefined
  }
  if (underDays < 1 || underDays > 365) {
    return undefined
  }
  const action = input['action'] as Record<string, unknown> | null | undefined
  const kind = typeof action === 'object' && action !== null ? action['kind'] : undefined
  if (kind === 'ban' || kind === 'highlight') {
    return { underDays, action: { kind } }
  }
  const seconds = typeof action === 'object' && action !== null ? action['seconds'] : undefined
  if (kind === 'timeout' && typeof seconds === 'number' && AGE_TIMEOUT_SECONDS.includes(seconds)) {
    return { underDays, action: { kind, seconds } }
  }
  return undefined
}

/**
 * Account-age settings from untrusted JSON, or undefined if not a valid object. An invalid rule is
 * dropped on its own (dropping a rule only ever removes an action); a repeated `underDays` keeps
 * the first; at most {@link MAX_AGE_RULES}. Off and dry-run unless explicitly set otherwise.
 */
export function sanitizeAccountAge(value: unknown): AccountAgeSettings | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const rules: AccountAgeRule[] = []
  const seen = new Set<number>()
  for (const entry of Array.isArray(input['rules']) ? input['rules'] : []) {
    const rule = sanitizeAccountAgeRule(entry)
    if (rule !== undefined && !seen.has(rule.underDays) && rules.length < MAX_AGE_RULES) {
      seen.add(rule.underDays)
      rules.push(rule)
    }
  }
  return { enabled: input['enabled'] === true, dryRun: input['dryRun'] !== false, rules }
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
    settings.monitoredUsers = input['monitoredUsers']
      .map(sanitizeMonitoredUser)
      .filter((user): user is MonitoredUser => user !== undefined)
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
  return settings
}

/** Plain-JSON persistence for non-sensitive settings (the channel list). */
export class ConfigStore {
  readonly #path: string
  readonly #firstRun: boolean
  #config: Config

  constructor() {
    this.#path = join(app.getPath('userData'), 'config.json')
    this.#firstRun = !existsSync(this.#path)
    this.#config = this.#load()
  }

  /** True when no config file existed at startup (so env channels can seed it once). */
  get firstRun(): boolean {
    return this.#firstRun
  }

  channels(): PersistedChannel[] {
    return this.#config.channels
  }

  addChannel(channel: PersistedChannel): void {
    if (!this.#config.channels.some((existing) => existing.id === channel.id)) {
      this.#config.channels.push(channel)
      this.#save()
    }
  }

  removeChannel(id: string): void {
    const next = this.#config.channels.filter((channel) => channel.id !== id)
    if (next.length !== this.#config.channels.length) {
      this.#config.channels = next
      this.#save()
    }
  }

  /**
   * Patch a persisted channel's resolved streamer identity (streamerKey/creatorId). A no-op for an
   * unknown id, and saves only when the patch actually changes something.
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
    this.#config.channels[index] = next
    this.#save()
  }

  /** The persisted YouTube visitor_data, for a durable browser identity across restarts. */
  visitorData(): string | undefined {
    return this.#config.visitorData
  }

  setVisitorData(value: string): void {
    if (this.#config.visitorData !== value) {
      this.#config.visitorData = value
      this.#save()
    }
  }

  /** The persisted app settings (defaults filled in for any missing key). */
  settings(): AppSettings {
    return { ...DEFAULT_SETTINGS, ...this.#config.settings }
  }

  /** Merge a settings patch (known keys only), persist, and return the new settings. */
  setSettings(patch: Partial<AppSettings>): AppSettings {
    this.#config.settings = { ...this.#config.settings, ...sanitizeSettings(patch) }
    this.#save()
    return this.settings()
  }

  #load(): Config {
    if (!existsSync(this.#path)) {
      return { channels: [], settings: { ...DEFAULT_SETTINGS } }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.#path, 'utf8')) as Partial<Config>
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
      try {
        copyFileSync(this.#path, `${this.#path}.bad`)
      } catch {
        // ignore backup failure
      }
      return { channels: [], settings: { ...DEFAULT_SETTINGS } }
    }
  }

  #save(): void {
    // Temp-file + rename: a crash mid-write must not truncate the only copy of the
    // channel list and settings.
    try {
      writeFileSync(`${this.#path}.tmp`, JSON.stringify(this.#config, null, 2))
      renameSync(`${this.#path}.tmp`, this.#path)
    } catch (error) {
      console.error('Failed to save config:', error)
    }
  }
}
