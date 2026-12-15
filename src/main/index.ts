import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  app,
  BrowserWindow,
  crashReporter,
  net,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  session,
  shell
} from 'electron'
import { Innertube, Log } from 'youtubei.js'
import {
  type AppSettings,
  type AuthState,
  type ChatEvent,
  type ChatLogSettings,
  DEFAULT_SETTINGS,
  type Platform,
  type SendResult,
  type TwitchLoginPrompt,
  BACKLOG_MESSAGES_PER_CHANNEL
} from '@shared/model'
import { AutoMod } from '@main/AutoMod'
import { EventBatcher } from '@main/Batcher'
import { StreamLogger } from '@main/chatLog/StreamLogger'
import { UserHistorySearch } from '@main/chatLog/UserHistorySearch'
import { UserNoteStore } from '@main/UserNoteStore'
import { AccountAgeResolver } from '@main/accountAge/AccountAgeResolver'
import { PanelScheduler } from '@main/accountAge/PanelScheduler'
import { twitchCreatedAt } from '@main/accountAge/twitchUsers'
import { historyOwners } from '@main/chatLog/historyScope'
// `?modulePath` resolves to the built worker bundle's path string (declared in assets.d.ts), not
// to the module's own exports, which the import rule inspects.
// oxlint-disable-next-line import/default
import userHistoryWorkerPath from '@main/chatLog/userHistoryWorker?modulePath'
import { type ColumnState, streamTargetFor } from '@main/chatLog/streamTarget'
import type { StreamTarget } from '@main/chatLog/logLines'
import { DonationStore } from '@main/DonationStore'
import { ChatterStats } from '@main/stats/ChatterStats'
import type { ChatterStatsResult } from '@shared/chatterStats'
import { RateService } from '@main/RateService'
import { localeCurrency } from '@shared/currencyFormat'
import { legacyStreamerKey } from '@shared/streamerKey'
import { EventBacklog } from '@main/EventBacklog'
import { EventAdmission } from '@main/EventAdmission'
import { ConfigStore, writeOrLog } from '@main/ConfigStore'
import { closeDebugLog, debugLog, debugLogEnabled, devFlag, initDebugLog } from '@main/debugLog'
import { KeepAlive } from '@main/KeepAlive'
import { migrateLegacyUserData } from '@main/migrateUserData'
import { RawMessageLogger, rawLogBytes } from '@main/RawMessageLogger'
import { SourceManager } from '@main/SourceManager'
import { applySpelling } from '@main/spelling'
import { AuthStore } from '@main/auth/AuthStore'
import { EmoteEngine, type IndexChange } from '@main/emotes/EmoteEngine'
import { retokenizeAgainst } from '@main/retokenize'
import { type ChannelService, registerIpc } from '@main/ipc'
import { isLoopbackRendererUrl } from '@main/net/origin'
import { proxiedFetch, proxyIgnoresCert, redactedProxyUrl } from '@main/net/proxy'
import type { ChatSource } from '@main/sources/ChatSource'
import {
  channelId,
  channelLabel,
  isAcceptableTwitchTarget,
  isAcceptableYouTubeTarget,
  isYouTubeVideoId,
  normalizeTarget
} from '@main/sources/channelId'
import {
  type DiscoveredStream,
  discoverChannelStreams,
  sortForOpening,
  unsavedStreamsWarning
} from '@main/sources/youtube/discoverStreams'
import { TwitchSource } from '@main/sources/twitch/TwitchSource'
import { TwitchAuthManager } from '@main/sources/twitch/TwitchAuthManager'
import { TwitchBadgeProvider } from '@main/sources/twitch/TwitchBadgeProvider'
import { TwitchCheermoteProvider } from '@main/sources/twitch/TwitchCheermoteProvider'
import { TwitchEmoteProvider } from '@main/sources/twitch/TwitchEmoteProvider'
import { createBrowserIdentity, createPageFetch } from '@main/sources/youtube/browserIdentity'
import { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'
import { YouTubeSource } from '@main/sources/youtube/YouTubeSource'
import {
  APP_FILE_PATH,
  applyContentSecurityPolicy,
  createWindow,
  getMainWindow,
  registerWindowControls,
  sendEvents
} from '@main/window'

// Development-only knobs (a local .env, a custom renderer URL, the debug proxy) must not be
// honored in a packaged build: a planted .env or launch-env var could otherwise load an
// attacker renderer or strip TLS off credentialed traffic. Scrub them when packaged; load a
// local .env only in development.
if (app.isPackaged) {
  delete process.env['ELECTRON_RENDERER_URL']
  delete process.env['PROXY_URL']
  delete process.env['PROXY_IGNORE_CERT']
} else {
  try {
    process.loadEnvFile()
  } catch {
    // No .env present — use the ambient environment.
  }
}

// A second instance would double-connect every chat, race this instance's config/auth file
// writes, and run the legacy-userData copy loop concurrently against the same destination
// files. Hand off to the running instance (and skip the migration) instead.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) {
  app.quit()
}
app.on('second-instance', () => {
  const mainWindow = getMainWindow()
  if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.focus()
  }
})

// See migrateLegacyUserData: must precede the debug log, ConfigStore, and AuthStore opening
// files in the new directory, and runs only under the single-instance lock.
const migrated = isPrimaryInstance
  ? migrateLegacyUserData(
      app.getPath('userData'),
      join(dirname(app.getPath('userData')), 'youtube-chat-addon')
    )
  : undefined

// `--debug-log` turns on the troubleshooting stream (stdout + <userData>/debug.log) users capture
// from a terminal. Enabled before anything below can emit a line worth keeping.
initDebugLog()

// Keep local minidumps for renderer/GPU native crashes (nothing is uploaded — there is no crash
// backend for these personal builds). A Crashpad dump under <userData>/Crashpad is the only way
// to diagnose a "render-process-gone: crashed" after the fact.
// Minidumps can embed decrypted credentials from process memory — the very data auth.bin's
// encryption protects at rest — so don't let them accumulate: keep a week for diagnostics.
const CRASH_DUMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
function pruneOldCrashDumps(): void {
  for (const subdir of ['completed', 'pending', 'new']) {
    const dumpDir = join(app.getPath('crashDumps'), subdir)
    let entries: string[]
    try {
      entries = readdirSync(dumpDir)
    } catch {
      continue // no dumps yet
    }
    for (const entry of entries) {
      const file = join(dumpDir, entry)
      try {
        if (Date.now() - statSync(file).mtimeMs > CRASH_DUMP_MAX_AGE_MS) {
          rmSync(file, { force: true })
        }
      } catch {
        // Best-effort cleanup — never let it affect startup.
      }
    }
  }
}
crashReporter.start({ uploadToServer: false })
pruneOldCrashDumps()
if (migrated !== undefined) {
  debugLog('app', 'migrated legacy user data', migrated)
}

// Chromium's sandbox broker cannot CreateProcess child processes (GPU, renderers) when the app
// runs from a network/UNC path (crbug.com/103902) — the window never appears. A raw UNC launch is
// the only case detectable without native drive-type calls; a mapped drive letter (Z:\) hits the
// same wall and is caught at runtime by the launch-failed handling in window.ts.
if (process.platform === 'win32' && process.execPath.startsWith('\\\\')) {
  debugLog('app', 'running from a network (UNC) path — child processes will likely fail to start', {
    execPath: process.execPath
  })
}

// youtubei.js logs parser type-mismatch and text-run warnings at WARNING level while parsing
// pages whose layout it doesn't fully model (e.g. watch-next chip clouds). They're non-actionable
// noise for this app; keep ERROR so genuine library failures still surface.
Log.setLevel(Log.Level.ERROR)

// Windows routes renderer Notifications through the shortcut's AppUserModelID; without this the
// moderation/highlight toasts silently never appear in a packaged build. Must match the
// electron-builder appId.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.pogchatter.app')
}

// Last-resort diagnostics: the unofficial YouTube surface means response-shape surprises are a
// matter of when, not if. A stray throw must leave a trace on disk (and keep the app alive)
// instead of silently killing a long-running chat session. Rate-capped against error storms.
let errorLogTimes: number[] = []
function logFatal(kind: string, error: unknown): void {
  const now = Date.now()
  errorLogTimes = errorLogTimes.filter((at) => now - at < 60_000)
  if (errorLogTimes.length >= 10) {
    return
  }
  errorLogTimes.push(now)
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  const line = `[${new Date().toISOString()}] ${kind}: ${detail}\n`
  console.error(line.trimEnd())
  debugLog('fatal', kind, { detail })
  try {
    appendFileSync(join(app.getPath('userData'), 'error.log'), line)
  } catch {
    // The error log must never become its own crash source.
  }
}
process.on('uncaughtException', (error) => {
  logFatal('uncaughtException', error)
})
process.on('unhandledRejection', (reason) => {
  logFatal('unhandledRejection', reason)
})

// Every Chromium child-process death (GPU, utility, …) — renderer recovery lives in window.ts;
// this is the diagnostic trail for "the window never appeared" reports. reason 'launch-failed'
// with the app on a network/VM-shared drive means the sandbox broker couldn't spawn the child.
app.on('child-process-gone', (_event, details) => {
  debugLog('app', `child process gone: ${details.type}`, {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    ...(details.name !== undefined ? { name: details.name } : {})
  })
})

// The dev-server URL the window loads in development (the bundled document otherwise). Resolved
// here, after the packaged-build env scrub above, and threaded to the window/IPC trust checks.
const RENDERER_URL = ((): string | undefined => {
  const url = process.env['ELECTRON_RENDERER_URL']
  return url !== undefined && isLoopbackRendererUrl(url) ? url : undefined
})()

// The baked-in public device-code client id, so packaged builds can log in to Twitch without any
// environment setup (a public client carries no secret — the id identifies the app, like
// Chatterino's). TWITCH_CLIENT_ID overrides it for development against another app registration.
const DEFAULT_TWITCH_CLIENT_ID = 'a7zzf30go83ua7ohuhofe2e74wblqc'
const TWITCH_CLIENT_ID = process.env['TWITCH_CLIENT_ID']?.trim() || DEFAULT_TWITCH_CLIENT_ID

// Env channels seed the config only on first run; after that the in-app list wins.
const TWITCH_CHANNELS = (process.env['TWITCH_CHANNELS'] ?? '')
  .split(',')
  .map((channel) => channel.trim())
  .filter((channel) => channel.length > 0)
const YOUTUBE_CHANNELS = (process.env['YOUTUBE_CHANNELS'] ?? '')
  .split(',')
  .map((target) => target.trim())
  .filter((target) => target.length > 0)

let manager: SourceManager | undefined
let keepAlive: KeepAlive | undefined
let batcher: EventBatcher | undefined
let chatLogger: StreamLogger | undefined
let donationStore: DonationStore | undefined
let chatterStats: ChatterStats | undefined
let userNotes: UserNoteStore | undefined
let accountAges: AccountAgeResolver | undefined
let rateService: RateService | undefined
/** App-start time: the donations panel's totals cover this session only. */
const sessionStartedAt = Date.now()
let configStore: ConfigStore | undefined
let authStore: AuthStore | undefined
// The raw wire-level connector log, driven by Settings → raw logging. Read fresh (not captured)
// by each source's rawSink closure, so toggling the setting takes effect without reconnecting.
let rawLogger: RawMessageLogger | undefined
// The directory `rawLogger` is currently open on — RawMessageLogger exposes no getter for it, so
// applyRawLog tracks it alongside the instance to detect a directory change.
let rawLoggerDir: string | undefined
// Every close so far, chained: a status read right after disabling must wait for the tail to flush
// (or the size it reports is short), and shutdown must wait for all of them — a quick off/on would
// otherwise orphan the previous file's tail.
let rawLoggerClosing: Promise<void> = Promise.resolve()
let authManager: TwitchAuthManager | undefined
let youtubeAuth: YouTubeAuthManager | undefined
let emoteEngine: EmoteEngine | undefined
let channelService: ChannelService | undefined
// Chat-to-disk logging, driven by Settings → Chat logging. When on, every open chat is logged.

/** The app's default chat-log directory, used when the user hasn't set one. */
function defaultLogDir(): string {
  return join(app.getPath('userData'), 'chat-logs')
}

/** The directory logs are written to: the configured one, or the default. */
function effectiveLogDir(): string {
  const dir = configStore?.settings().chatLog.directory.trim()
  return dir !== undefined && dir !== '' ? dir : defaultLogDir()
}

/**
 * Collect a paid event into the donations panel and tell the renderer about it.
 *
 * Sits on the same funnel every event already crosses, so the panel sees a donation whichever tab is
 * in view — and, because the store is durable, whether or not a renderer is even attached.
 */
function collectDonation(event: ChatEvent): void {
  if (donationStore === undefined) {
    return
  }
  // A moderator deleting the message afterwards arrives as a `clear`, not as a changed message, so
  // the donation's `removed` flag has to be maintained here rather than copied once at ingestion. A
  // per-message delete names the message; a timeout/ban names the user, so both are matched.
  if (event.kind === 'clear') {
    const changed = donationStore.markRemovedByTarget(event.channelId, event.target)
    if (changed.length > 0) {
      batcher?.push({ kind: 'donationsRemoved', ids: changed })
    }
    return
  }
  if (event.kind !== 'message') {
    return
  }
  // The source's resolved cross-platform identity when the source is still registered (it always
  // is, on the same event that carries the message); a legacy channel-id-derived key otherwise.
  const streamerKey = manager?.streamerKeyOf(event.channelId) ?? legacyStreamerKey(event.channelId)
  // Collection is opt-in per streamer (right-click a tab), and off altogether with the panel.
  const settings = configStore?.settings()
  if (
    settings === undefined ||
    !settings.donationsPanel ||
    !settings.donationStreamers.includes(streamerKey)
  ) {
    return
  }
  const creatorId = manager?.creatorIdOf(event.channelId)
  const donation = donationStore.record(event.message, event.channelId, {
    streamerKey,
    ...(creatorId !== undefined ? { creatorId } : {})
  })
  if (donation === undefined) {
    return
  }
  batcher?.push({ kind: 'donation', donation })
  // A currency we hold no rate for: ask again rather than leaving the donation permanently
  // unconvertible. Conversion itself happens at render time, so a later table converts this
  // donation retroactively without anything having to revisit it.
  if (donation.value.unit === 'money') {
    rateService?.recoverMissing(effectiveBaseCurrency(), donation.value.currency)
  }
}

/**
 * Count a YouTube chat message toward its stream's chatter statistics, when the setting is on.
 *
 * The stream is read from the column at the point of use: a channel column moves to the next video
 * when one ends, and its messages belong to the video it is reading now. Until the creator and
 * video are resolved there is nothing to file the message under, so it is not counted.
 */
function countChatter(event: ChatEvent): void {
  if (
    event.kind !== 'message' ||
    event.message.platform !== 'youtube' ||
    chatterStats === undefined ||
    configStore?.settings().chatterStats !== true
  ) {
    return
  }
  const creatorId = manager?.creatorIdOf(event.channelId)
  const stream = manager?.currentStreamOf(event.channelId)
  if (creatorId === undefined || stream === undefined) {
    return
  }
  chatterStats.record(event.message, {
    creatorId,
    videoId: stream.key,
    ...(stream.title !== undefined ? { title: stream.title } : {})
  })
}

/**
 * Searches the chat logs for one account's messages (the user card's "load logged history"), in a
 * worker thread so chat keeps flowing. Progress goes to the window that asked; the log directory is
 * read when each search starts, so a changed setting applies to the next one.
 */
const userHistory = new UserHistorySearch({
  workerPath: userHistoryWorkerPath,
  onProgress: (progress) => {
    const window = getMainWindow()
    if (window === undefined || window.isDestroyed()) {
      return
    }
    const contents = window.webContents
    if (contents.isDestroyed() || contents.isCrashed()) {
      return
    }
    try {
      contents.send('chat:userHistoryProgress', progress)
    } catch {
      // As in sendEvents: the frame can be disposed mid-reload even when the checks above pass. A
      // dropped progress update is harmless (the result still arrives), and must not crash main.
      debugLog('renderer', 'user-history progress dropped mid-reload')
    }
  }
})

/** Chatter statistics for the creator a YouTube column belongs to. */
function chatterStatsFor(channelId: string): ChatterStatsResult {
  if (chatterStats === undefined) {
    return { ok: false, error: 'Chatter stats are not available yet' }
  }
  const creatorId = manager?.creatorIdOf(channelId)
  if (creatorId === undefined) {
    return { ok: false, error: 'This chat’s YouTube channel is not known yet — try again shortly' }
  }
  try {
    return { ok: true, summary: chatterStats.summary(creatorId) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The currency to convert into: the user's choice, or the OS locale when they've made none. */
function effectiveBaseCurrency(): string {
  const chosen = configStore?.settings().baseCurrency ?? ''
  return chosen === '' ? localeCurrency(app.getLocale()) : chosen
}

/**
 * Bring exchange rates up to date, in the background. Deliberately not awaited anywhere: rates are a
 * nicety on top of amounts the panel can already show, so nothing waits on the network for them. The
 * renderer is told about the outcome by the service's onChange (a committed fetch, a recovery, or a
 * failure that marked the cache stale), so this doesn't diff before/after itself.
 */
function refreshRates(): void {
  void rateService?.refresh(effectiveBaseCurrency())
}

/**
 * Tell the renderer which currency the panel should convert into. Pushed on its own — separately from
 * rates — so the base follows the setting even when no rate table can be fetched (e.g. an offline base
 * change); otherwise the panel would keep the currency it opened with.
 */
function broadcastBaseCurrency(): void {
  batcher?.push({ kind: 'baseCurrency', base: effectiveBaseCurrency() })
}

/** (Re)open or close the chat logger from settings. */
function applyChatLog(settings: ChatLogSettings): void {
  if (!settings.enabled) {
    void chatLogger?.close()
    chatLogger = undefined
    return
  }
  const dir = settings.directory.trim() === '' ? defaultLogDir() : settings.directory.trim()
  if (chatLogger === undefined || chatLogger.dir !== dir) {
    void chatLogger?.close()
    chatLogger = new StreamLogger(dir, logTargetOf, {
      onOpen: (path) => {
        console.log(`Chat logging → ${path}`)
      }
    })
  }
}

/**
 * The per-stream log file an event belongs to, from the column's state when the event arrives —
 * read at the point of use, since a column can move to a new video and a Twitch stream can start.
 */
function logTargetOf(channelId: string, at: number): StreamTarget {
  const column: ColumnState = {
    channelId,
    platform: channelId.startsWith('twitch:') ? 'twitch' : 'youtube'
  }
  const creatorId = manager?.creatorIdOf(channelId)
  if (creatorId !== undefined) {
    column.creatorId = creatorId
  }
  const stream = manager?.currentStreamOf(channelId)
  if (stream !== undefined) {
    column.stream = stream
  }
  return streamTargetFor(column, at)
}

/** The directory the raw wire-level log is written to: a `raw` subdirectory of the chat-log dir. */
function rawDir(): string {
  return join(effectiveLogDir(), 'raw')
}

/**
 * (Re)open or close the raw wire-level log from settings. Follows the chat-log directory (raw
 * logging is nested under it), so a `chatLog.directory` change moves it too even when `rawLog`
 * itself didn't change.
 */
function applyRawLog(settings: AppSettings): void {
  const dir = rawDir()
  if (!settings.rawLog.enabled) {
    closeRawLog()
    return
  }
  if (rawLogger === undefined || rawLoggerDir !== dir) {
    closeRawLog()
    rawLogger = new RawMessageLogger(dir)
    rawLoggerDir = dir
  }
}

/** Close the current raw log, keeping every earlier close in the chain readers wait on. */
function closeRawLog(): void {
  const closing = rawLogger?.close() ?? Promise.resolve()
  rawLoggerClosing = Promise.all([rawLoggerClosing, closing]).then(() => undefined)
  rawLogger = undefined
  rawLoggerDir = undefined
}

/** Apply the spelling setting to the app's default session's spell-checker. */
function applySpellingSetting(value: AppSettings['spelling']): void {
  applySpelling(session.defaultSession, value)
}

/**
 * Record an event to the chat log when logging is on (every open chat is logged). Replacements are
 * logged too, so a held message's approve/hide outcome reaches the log — the logger already knew
 * how to write them; the funnel was filtering them out.
 */
function recordChatEvent(event: ChatEvent): void {
  if (
    chatLogger === undefined ||
    (event.kind !== 'message' && event.kind !== 'replace' && event.kind !== 'clear')
  ) {
    return
  }
  chatLogger.record(event)
}

// Message events are far too frequent to log individually (and their text must never reach the
// debug stream); accumulate per-channel counts and flush one `messages` line every 30 seconds.
const debugMessageCounts = new Map<string, number>()
if (debugLogEnabled()) {
  setInterval(() => {
    if (debugMessageCounts.size === 0) {
      return
    }
    debugLog('messages', 'count by channel (last 30s)', Object.fromEntries(debugMessageCounts))
    debugMessageCounts.clear()
  }, 30_000).unref()
}

/** Debug-log one renderer-bound event — everything except per-message details (counted above). */
function debugLogChatEvent(event: ChatEvent): void {
  if (event.kind === 'message') {
    debugMessageCounts.set(event.channelId, (debugMessageCounts.get(event.channelId) ?? 0) + 1)
    // A held-for-review message is the moderator-only signal we want to see arriving; log each one
    // distinctly (id + action count) rather than burying it in the 30s message tally.
    if (event.message.held !== undefined) {
      debugLog('held', event.channelId, {
        id: event.message.id,
        actions: event.message.held.actions.length
      })
    }
    return
  }
  if (event.kind === 'replace') {
    // Distinguish a held-for-review replacement (a pending card) from a moderator's hide (struck
    // "removed"): a moderated message can arrive as a replace of an item we never buffered, and
    // which it is decides whether the renderer should surface it standalone.
    debugLog('replace', event.channelId, {
      id: event.message.id,
      held: event.message.held !== undefined,
      deleted: event.message.deleted === true
    })
    return
  }
  if (event.kind === 'status') {
    const { status } = event
    debugLog('status', event.channelId, {
      state: status.state,
      ...(status.state === 'error' ? { message: status.message } : {}),
      ...('viewers' in status && status.viewers !== undefined ? { viewers: status.viewers } : {}),
      ...('degraded' in status && status.degraded === true ? { degraded: true } : {})
    })
    return
  }
  if (event.kind === 'channels') {
    debugLog('channels', `${event.channels.length} open`, {
      ids: event.channels.map((channel) => channel.id)
    })
    return
  }
  if (event.kind === 'sendRestriction') {
    debugLog('sendRestriction', event.channelId, { reason: event.reason ?? 'cleared' })
    return
  }
  if (event.kind === 'clear') {
    const { messageId, userId } = event.target
    debugLog('clear', event.channelId, {
      ...(messageId !== undefined ? { messageId } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(messageId === undefined && userId === undefined ? { wholeChat: true } : {})
    })
    return
  }
  if (event.kind === 'authorUpdate') {
    // Avatar back-fills are routine; one line per resolved author is plenty.
    debugLog('authorUpdate', event.channelId, { login: event.login })
    return
  }
  if (event.kind === 'donation') {
    // Kind and channel only — never the amount or who sent it.
    debugLog('donation', event.donation.channelId, { kind: event.donation.kind })
    return
  }
  if (
    event.kind === 'donationsRead' ||
    event.kind === 'donationsRemoved' ||
    event.kind === 'rates' ||
    event.kind === 'baseCurrency' ||
    event.kind === 'replay'
  ) {
    // Local bookkeeping; nothing diagnostic to record.
    return
  }
  if (event.kind === 'userNote') {
    // A moderator's private note: never written to the debug log, not even its length.
    return
  }
  if (event.kind === 'authorFlag') {
    debugLog('authorFlag', event.channelId, { reason: event.reason })
    return
  }
  // Login state, not credentials: booleans, ids, and the storage mode only.
  debugLog('auth', 'state', {
    twitchLoggedIn: event.auth.twitch.loggedIn,
    ...(event.auth.twitch.userName !== undefined
      ? { twitchUserName: event.auth.twitch.userName }
      : {}),
    youtubeLoggedIn: event.auth.youtube.loggedIn,
    ...(event.auth.youtube.selectedChannelId !== undefined
      ? { youtubeChannelId: event.auth.youtube.selectedChannelId }
      : {}),
    // Not named credentialStorage: the defensive key redaction would blank it.
    storage: event.auth.credentialStorage
  })
}

function authState(): AuthState {
  const twitch: AuthState['twitch'] = {
    configured: authManager?.configured ?? false,
    loggedIn: authManager?.isLoggedIn ?? false
  }
  const userName = authManager?.userName
  if (userName !== undefined) {
    twitch.userName = userName
  }
  const youtube: AuthState['youtube'] = {
    loggedIn: youtubeAuth?.isLoggedIn ?? false,
    channels: youtubeAuth?.getChannels() ?? []
  }
  const selectedChannelId = youtubeAuth?.getSelectedId()
  if (selectedChannelId !== undefined) {
    youtube.selectedChannelId = selectedChannelId
  }
  // Optimistic until the store exists (a moment at startup), so the UI doesn't flash a warning.
  const state: AuthState = {
    twitch,
    youtube,
    credentialStorage: authStore?.storageMode() ?? 'encrypted'
  }
  if (process.platform === 'linux') {
    // So the keyring notices can tell an unrecognized desktop (basic_text) from no keyring at
    // all. Linux-only API; called post-ready here, so 'unknown' never reaches the renderer.
    state.linuxKeyringBackend = safeStorage.getSelectedStorageBackend()
  }
  return state
}

function broadcastAuth(): void {
  const event: ChatEvent = { kind: 'auth', auth: authState() }
  if (debugLogEnabled()) {
    debugLogChatEvent(event)
  }
  batcher?.push(event)
}

// The outcome of the most recent device-code login attempt; the renderer awaits it
// (chat:twitchLoginResult) after showing the code, so denials/expiry reach the modal.
let twitchLoginCompletion: Promise<SendResult> = Promise.resolve({ ok: true })

function startTwitchLogin(): Promise<TwitchLoginPrompt> {
  const auth = authManager
  if (auth === undefined) {
    return Promise.resolve({ error: 'Auth is not ready yet' })
  }
  return new Promise((resolve) => {
    let prompted = false
    twitchLoginCompletion = auth
      .login((device) => {
        prompted = true
        resolve({
          userCode: device.user_code,
          verificationUri: device.verification_uri,
          expiresIn: device.expires_in
        })
      })
      .then((): SendResult => ({ ok: true }))
      .catch((error: unknown): SendResult => {
        const message = error instanceof Error ? error.message : String(error)
        if (!prompted) {
          resolve({ error: message })
        }
        return { ok: false, error: message }
      })
  })
}

// Relax Chromium's own backgrounding so a chat renderer keeps rendering when the window is occluded,
// minimized, or hidden — otherwise timers, frames, and network get throttled in the background. On
// Windows and Linux (which have no App Nap) these switches are the whole fix. On macOS they're
// necessary but not sufficient: they tune Chromium's throttling, not macOS App Nap, which suspends
// the whole renderer process (see applyKeepAwake). Must be set before the app is ready.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

let keepAwakeId: number | undefined

/**
 * Hold (or release) a power-management assertion per Settings → "Keep this Mac awake".
 *
 * While held, macOS never puts the app in App Nap. App Nap suspends a backgrounded renderer
 * outright — it stops responding, gets reported as a render-process-gone "crash" the instant the
 * user returns, and a reload then spawns a fresh renderer into the suspended bootstrap context
 * where it can't reach the Mach port rendezvous server and dies too. Per Apple's App Nap
 * heuristics an app is exempt once it takes an IOKit / NSProcessInfo assertion, which is exactly
 * what prevent-app-suspension does — at the cost of also blocking idle sleep, the trade-off the
 * setting exposes (off = the Mac can sleep, and a backgrounded app may gap). macOS only; on other
 * platforms there is no App Nap and the assertion would needlessly block system sleep.
 */
function applyKeepAwake(enabled: boolean): void {
  if (process.platform !== 'darwin') {
    return
  }
  if (enabled) {
    if (keepAwakeId === undefined || !powerSaveBlocker.isStarted(keepAwakeId)) {
      keepAwakeId = powerSaveBlocker.start('prevent-app-suspension')
    }
    return
  }
  if (keepAwakeId !== undefined && powerSaveBlocker.isStarted(keepAwakeId)) {
    powerSaveBlocker.stop(keepAwakeId)
  }
  keepAwakeId = undefined
}

void app
  .whenReady()
  .then(async () => {
    debugLog('app', 'ready', {
      locale: app.getLocale(),
      ...(process.platform === 'linux'
        ? { safeStorageBackend: safeStorage.getSelectedStorageBackend() }
        : {})
    })
    batcher = new EventBatcher(sendEvents)
    // Replay ring so a fresh renderer (startup race, crash-reload) can refill its chat buffers.
    const backlog = new EventBacklog(
      () => configStore?.settings().bufferSize ?? BACKLOG_MESSAGES_PER_CHANNEL
    )
    // Created below (it needs the source manager for the action path); the sink guards on it.
    let autoMod: AutoMod | undefined
    // A chat line a platform sends again is dropped here, before every sink: the debug log, the
    // chat log, the replay ring, the renderer, donations, chatter stats and (below) AutoMod.
    const admission = new EventAdmission()
    /** Hand an event to every sink; false when it was a repeated chat line and went nowhere. */
    const emitEvent = (event: ChatEvent): boolean => {
      if ('channelId' in event && !admission.admit(event.channelId, event)) {
        debugLog('duplicate', event.channelId, { kind: event.kind })
        return false
      }
      if (debugLogEnabled()) {
        debugLogChatEvent(event)
      }
      recordChatEvent(event)
      backlog.record(event)
      batcher?.push(event)
      collectDonation(event)
      countChatter(event)
      return true
    }
    // A channel's 7TV set (or the shared library every column tokenizes against) often finishes
    // loading after the first messages did, leaving an emote's name sitting in those rows as plain
    // text. Re-run the affected columns' buffered messages and push the rows that changed straight
    // to the renderer: `replace` swaps a rendered row in place, so it must not go through
    // emitEvent (no second chat-log line, no donation re-collection, no debug line).
    const retokenizeBuffered = (changed: IndexChange): void => {
      for (const info of sourceManager.list()) {
        const scope = sourceManager.emoteScope(info.id)
        const affected =
          changed === 'shared' ||
          (scope?.platform === changed.platform && scope.channelId === changed.channelId)
        if (!affected) {
          continue
        }
        const updated = retokenizeAgainst(backlog.messagesFor(info.id), (fragments) =>
          emotes.tokenize(fragments, info.platform, scope?.channelId)
        )
        for (const message of updated) {
          backlog.replaceMessage(info.id, message)
          batcher?.push({ kind: 'replace', channelId: info.id, message })
        }
      }
    }
    // Every YouTube moderator-panel request (account-age lookups, user cards) takes its turn here.
    const panelScheduler = new PanelScheduler({
      onFault: (why) => {
        debugLog('youtube', 'panel request did not stop', { why })
      }
    })
    const sourceManager = new SourceManager(
      (event) => {
        // An author account-age flagging flagged in this chat arrives already flagged — a new line or
        // a replacement of one — so the renderer, the replay ring and every later view agree.
        if (
          (event.kind === 'message' || event.kind === 'replace') &&
          event.message.system !== true
        ) {
          const reason = autoMod?.flagReasonFor(event.channelId, event.message.author.id)
          if (reason !== undefined) {
            event.message.flagged = true
            event.message.flagReason = reason
          }
        }
        const admitted = emitEvent(event)
        // Auto-moderation (pre-ban, account age) watches the same normalized stream the renderer gets.
        if (admitted && event.kind === 'message') {
          void autoMod?.onMessage(event.channelId, event.message)
        }
        if (event.kind === 'channels') {
          const open = event.channels.map((channel) => channel.id)
          admission.retainChannels(open)
          autoMod?.retainChannels(open)
          accountAges?.onColumnsRetained(open)
        }
      },
      // A following column (e.g. a @handle) rolled onto a video that's also open as a standalone
      // column; drop the standalone one (view + persisted config) so the chat isn't duplicated. A
      // failed save is only logged: nobody asked for this removal, so there is no one to warn.
      (duplicateChannelId) => {
        void channelService?.remove(duplicateChannelId)
      },
      // The last column using this emote scope was removed; drop its third-party emotes so they
      // stop tokenizing everywhere and the engine stops re-fetching/watching the channel.
      (scope) => {
        emoteEngine?.releaseChannel(scope.platform, scope.channelId)
      },
      // A source's cross-platform identity resolved (YouTube's creator channel): persist it onto
      // the channel's config entry so it survives restarts. `configStore` is assigned later in this
      // closure (after ConfigStore is constructed), so it's read fresh on each call via the
      // module-level binding rather than captured now.
      (sourceId, identity) => {
        writeOrLog(`streamer identity for ${sourceId}`, () => {
          configStore?.updateChannel(sourceId, identity)
        })
      }
    )
    manager = sourceManager
    // Detect OS sleep/resume (event + wall-clock watchdog) and reconnect both connectors immediately,
    // rather than waiting on dead-socket timeouts after a wake.
    keepAlive = new KeepAlive({
      reconnectAll: () => sourceManager.reconnectAll(),
      isOnline: () => net.isOnline(),
      now: () => Date.now(),
      wait: (ms) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, ms)
          timer.unref()
        }),
      onPower: (event, handler) => {
        // Literal events, not the union — powerMonitor.on's overloads are per-event.
        if (event === 'suspend') {
          powerMonitor.on('suspend', handler)
        } else {
          powerMonitor.on('resume', handler)
        }
      },
      log: (message, data) => debugLog('power', message, data)
    })
    keepAlive.start()
    accountAges = new AccountAgeResolver(
      {
        twitchUsers: (ids, signal) =>
          twitchCreatedAt((url, abort) => twitchAuth.helixFetch(url, abort), ids, {
            signal,
            onUnexpected: (why) => {
              debugLog('accountAge', 'unexpected Helix answer', { why })
            }
          }),
        twitchLoggedIn: () => twitchAuth.isLoggedIn,
        // Until the auth manager exists its stored login hasn't been looked at yet.
        youtubePhase: () => youtubeAuth?.phase ?? 'restoring',
        columnOpen: (channelId) => sourceManager.has(channelId),
        youtubeTarget: (channelId) => sourceManager.streamTargetOf(channelId),
        // The panel scheduler runs this inside its request signal, which the request follows.
        youtubeJoinedText: (channelId, userId, _signal, target) =>
          sourceManager.channelJoinedText(channelId, userId, target),
        onUnrecognized: (shape) => {
          debugLog('accountAge', 'unrecognized join text', { shape })
        },
        onFault: (why) => {
          debugLog('accountAge', 'Helix request did not stop', { why })
        }
      },
      panelScheduler
    )
    autoMod = new AutoMod({
      settings: () => configStore?.settings().preban ?? DEFAULT_SETTINGS.preban,
      accountAge: () => configStore?.settings().accountAge ?? DEFAULT_SETTINGS.accountAge,
      ages: accountAges,
      hasChannel: (channelId) => sourceManager.has(channelId),
      getMessageActions: (channelId, menuToken) =>
        sourceManager.getMessageActions(channelId, menuToken),
      runUnattendedBan: (channelId, menuToken, proceed) =>
        sourceManager.runUnattendedBan(channelId, menuToken, proceed),
      emit: emitEvent
    })
    registerIpc({
      manager: sourceManager,
      getTwitchAuth: () => authManager,
      getYouTubeAuth: () => youtubeAuth,
      getEmoteEngine: () => emoteEngine,
      // A user-triggered reload of every emote source: third-party (7TV/BTTV/FFZ) via the engine, the
      // Twitch account catalog, and each source's native emotes. Fixes emotes that failed to load at
      // start without waiting for the background retry.
      refreshEmotes: async () => {
        // Best-effort: each sub-task swallows its own failures, so one source failing must not
        // shadow the others (allSettled, not all).
        await Promise.allSettled([
          emoteEngine?.refreshEmotes() ?? Promise.resolve(),
          loadTwitchEmotes(),
          sourceManager.refreshEmotes()
        ])
      },
      getConfigStore: () => configStore,
      getAuthStore: () => authStore,
      getChannelService: () => channelService,
      getMainWindow,
      authState,
      broadcastAuth,
      // Through the batcher, after every event it holds: the ring records an event before it is
      // sent, so the renderer finds each replayed line it received live ahead of the replay.
      sendBacklog: () => {
        batcher?.push({ kind: 'replay', events: backlog.snapshot() })
        batcher?.flushNow()
      },
      chatterStats: chatterStatsFor,
      userNotes: async () => {
        // An empty list before the store opens would read as "no notes": fail, so the renderer
        // keeps editing off until the user asks again.
        if (userNotes === undefined) {
          throw new Error('Notes are not available yet')
        }
        return userNotes.snapshot()
      },
      setUserNote: async (platform, userId, text, handle) => {
        if (userNotes === undefined) {
          return { ok: false, error: 'Notes are not available yet' }
        }
        // Resolves only once the new file is in place, so the event never runs ahead of the disk.
        const saved = await userNotes.set(platform, userId, text, handle)
        if (!saved.ok) {
          return saved
        }
        batcher?.push({ kind: 'userNote', platform, userId, note: saved.note })
        return { ok: true }
      },
      searchUserHistory: (platform, userId, requestId, scope) =>
        userHistory.search(
          effectiveLogDir(),
          platform,
          userId,
          requestId,
          scope.kind === 'all'
            ? undefined
            : historyOwners(platform, scope.channelId, {
                creatorIdOf: (channelId) => sourceManager.creatorIdOf(channelId),
                channels: () => configStore?.channels() ?? []
              })
        ),
      cancelUserHistory: () => {
        userHistory.cancel()
      },
      donationsSnapshot: () => ({
        donations: donationStore?.list() ?? [],
        rates: rateService?.table(),
        rateSource: rateService?.source(),
        baseCurrency: effectiveBaseCurrency(),
        sessionStartedAt
      }),
      markDonationsRead: (ids, read) => {
        const changed = donationStore?.markRead(ids, read) ?? []
        if (changed.length > 0) {
          batcher?.push({ kind: 'donationsRead', ids: changed, read })
        }
      },
      refreshRates,
      broadcastBaseCurrency,
      clearDonations: () => {
        donationStore?.clear()
      },
      markAllDonationsRead: () => {
        const changed = donationStore?.markAllRead() ?? []
        if (changed.length > 0) {
          batcher?.push({ kind: 'donationsRead', ids: changed, read: true })
        }
      },
      startTwitchLogin,
      twitchLoginResult: () => twitchLoginCompletion,
      applyChatLog,
      applyKeepAwake,
      applyAccountAge: () => autoMod?.applyAccountAge(),
      applySpelling: applySpellingSetting,
      applyRawLog,
      defaultLogDir,
      effectiveLogDir,
      rendererUrl: RENDERER_URL,
      appFilePath: APP_FILE_PATH,
      // Time the send round-trip (IPC receipt → platform send resolved) to stdout; the renderer
      // logs its own round-trip in dev, so the difference is IPC overhead. Dev builds only.
      sendDebug: devFlag('POGCHATTER_SEND_DEBUG'),
      // Files written earlier still take space after logging is turned off; size the folder itself.
      rawLogStatus: async () => {
        await rawLoggerClosing
        return rawLogger?.status() ?? { enabled: false, bytes: rawLogBytes(rawDir()) }
      },
      openRawLogDir: async () => {
        // Only a live logger justifies creating the folder; otherwise open what exists (the raw
        // folder if earlier runs left one, else the chat-log folder it lives under).
        const dir = rawDir()
        if (rawLogger !== undefined) {
          mkdirSync(dir, { recursive: true })
        }
        await shell.openPath(existsSync(dir) ? dir : effectiveLogDir())
      }
    })
    registerWindowControls(RENDERER_URL)
    applyContentSecurityPolicy()
    createWindow(RENDERER_URL)

    const proxy = redactedProxyUrl()
    if (proxy !== undefined) {
      console.log(`Routing HTTP through upstream proxy: ${proxy}`)
      // The proxy dispatcher is the *bundled* undici's ProxyAgent driven by Electron's built-in
      // (different-version) fetch — record the pairing so a post-Electron-upgrade total-proxy
      // failure is diagnosable from the log alone.
      debugLog('net', 'proxying built-in fetch through the bundled undici ProxyAgent', {
        proxyUrl: proxy,
        nodeUndici: process.versions['undici'] ?? 'unknown'
      })
      if (proxyIgnoresCert()) {
        console.warn(
          'PROXY_IGNORE_CERT is set: upstream TLS verification is DISABLED. Proxied requests ' +
            '(including YouTube cookies and Twitch tokens) are exposed to the proxy — use only ' +
            'with a trusted local debugging proxy.'
        )
      }
    }

    const config = new ConfigStore()
    configStore = config
    applyChatLog(config.settings().chatLog)
    applyKeepAwake(config.settings().keepAwake)
    applyRawLog(config.settings())
    applySpellingSetting(config.settings().spelling)
    // Donations outlive the renderer's buffers, so their store opens with the app rather than with a
    // window. Rates refresh in the background on a daily timer; nothing waits on either.
    const userDataDir = app.getPath('userData')
    donationStore = new DonationStore({ dir: userDataDir })
    chatterStats = new ChatterStats({ dir: join(userDataDir, 'chatter-stats') })
    userNotes = new UserNoteStore({ dir: userDataDir })
    // Loads in the background; a request for the notes meanwhile waits for it. Never rejects.
    void userNotes.open()
    rateService = new RateService({
      dir: userDataDir,
      // Any table/source change (a committed fetch, a coverage recovery, or a failure that marked the
      // cache stale) reaches the open panel as a rates event carrying the provider for attribution.
      onChange: () => {
        const table = rateService?.table()
        if (table !== undefined) {
          const source = rateService?.source()
          batcher?.push(
            source !== undefined ? { kind: 'rates', table, source } : { kind: 'rates', table }
          )
        }
      }
    })
    refreshRates()
    const rateTimer = setInterval(refreshRates, 24 * 60 * 60 * 1000)
    rateTimer.unref()

    const emotes = new EmoteEngine(undefined, () => config.settings().emoteProviders)
    emoteEngine = emotes
    emotes.onIndexChanged(retokenizeBuffered)
    void emotes.loadGlobals().catch(() => {
      // Non-fatal: chat still works with native emotes only.
    })
    // The plaintext fallback (keyring-less Linux) is an explicit, revocable user opt-in.
    const store = new AuthStore(() => config.settings().allowPlaintextCredentials)
    authStore = store
    const identity = createBrowserIdentity()
    const pageFetch = createPageFetch(identity)
    const twitchBadges = new TwitchBadgeProvider()
    const twitchEmotes = new TwitchEmoteProvider()
    const twitchCheermotes = new TwitchCheermoteProvider()

    // Refresh the Twitch native emote catalog (global + this account's usable emotes)
    // into the engine on login, and clear it on logout. Personal emotes need the
    // user:read:emotes scope; a pre-scope login simply yields global emotes only.
    async function loadTwitchEmotes(): Promise<void> {
      if (!twitchAuth.isLoggedIn || twitchAuth.clientId === undefined) {
        emotes.clearTwitch()
        return
      }
      const helix = (url: string): Promise<Response | undefined> => twitchAuth.helixFetch(url)
      const userId = twitchAuth.userId
      const [global, user] = await Promise.all([
        twitchEmotes.fetchGlobal(helix),
        userId === undefined ? Promise.resolve([]) : twitchEmotes.fetchUser(userId, helix)
      ])
      emotes.setTwitchGlobal([...global, ...user])
    }

    // Load the logged-in account's own 7TV/BTTV/FFZ emotes into the shared library so they
    // (like every added channel's emotes) work in every column, including YouTube chats.
    async function loadUserEmotes(): Promise<void> {
      const userId = twitchAuth.userId
      if (userId === undefined) {
        emotes.clearUserEmotes()
        return
      }
      await emotes.loadUserEmotes('twitch', userId)
    }
    // Persist one durable browser identity (visitor_data) across restarts instead of a
    // fresh random one each boot; capture it from whichever Innertube instance builds first.
    let visitorData = config.visitorData()
    const rememberVisitor = (value: string | undefined): void => {
      if (visitorData === undefined && typeof value === 'string' && value !== '') {
        visitorData = value
        writeOrLog('YouTube visitor data', () => {
          config.setVisitorData(value)
        })
      }
    }

    const twitchAuth = new TwitchAuthManager(TWITCH_CLIENT_ID, store, () => {
      void sourceManager.reconnectByPlatform('twitch')
      // A re-login may restore the moderation permissions whose loss paused auto-mod.
      autoMod?.resetPermanentFailures('twitch')
      accountAges?.onAuthChanged('twitch')
      broadcastAuth()
      void loadTwitchEmotes()
      void loadUserEmotes()
    })
    authManager = twitchAuth
    // Don't block startup on a token refresh — reading needs no Twitch auth, and the
    // auth provider revalidates on each (re)connect. Refresh in the background.
    void twitchAuth.ensureValid().then(() => {
      broadcastAuth()
      void loadTwitchEmotes()
      void loadUserEmotes()
    })

    // When logged in, each YouTube chat reads as the login that was current when it was opened,
    // asking the auth manager for that login's client per request (so YouTube delivers the
    // moderator-only "held for review" items, and a cookie refresh needs no reconnect); logged
    // out, it reads through the anonymous instance below. A change of who is acting (login,
    // logout, channel switch, session expiry, the end of the startup restore) runs the callback
    // below: every open YouTube chat is stopped at once and reconnects on its own with the right
    // session, which also re-reads its send restriction.
    const ytAuth = new YouTubeAuthManager(
      store,
      identity.userAgent,
      () => visitorData,
      () => {
        void sourceManager.reconnectByPlatform('youtube')
        // Same as the Twitch path: fresh cookies (or a channel switch) may restore moderation
        // permissions, so auto-mod's per-channel pauses must not outlive the login.
        autoMod?.resetPermanentFailures('youtube')
        accountAges?.onAuthChanged('youtube')
        broadcastAuth()
      },
      !app.isPackaged
    )
    youtubeAuth = ytAuth
    // Restoring the authed session does network I/O; don't block startup on it
    // (sending is unavailable until it finishes, reading is unaffected).
    // The end of a restore of stored cookies is an identity change like a login: the callback
    // above reconnects the YouTube chats opened meanwhile (they read anonymously, which can't see
    // the held-for-review queue), lifts auto-mod's per-channel pauses and answers lookups made
    // signed out afresh. The renderer is told the outcome in every case, also when there was
    // nothing to restore.
    void ytAuth.init().then(() => {
      broadcastAuth()
    })

    // The anonymous YouTube reader, created lazily on the first YouTube channel and used only when
    // logged out (the authenticated session is preferred while logged in — see getYouTubeReader).
    let youtubeReader: Promise<Innertube> | undefined
    const createYouTubeReader = async (): Promise<Innertube> => {
      // Reuse the persisted visitor identity across restarts (instead of a fresh random one each
      // boot); capture whatever this instance ends up with for next time.
      // Never enable player retrieval / session caching / OAuth here without an explicit cache
      // directory under userData: youtubei.js's default cache path resolves inside app.asar
      // (read-only), so it works in dev but crashes every packaged build on first write.
      const yt = await Innertube.create({
        user_agent: identity.userAgent,
        retrieve_player: false,
        fetch: proxiedFetch,
        ...(visitorData !== undefined ? { visitor_data: visitorData } : {})
      })
      rememberVisitor(yt.session.context.client.visitorData)
      return yt
    }
    const getYouTubeReader = (): Promise<Innertube> => {
      // Prefer the authenticated session while logged in, so moderator-only items (held-for-review
      // messages) arrive; the anonymous instance is the logged-out fallback. Read the authed
      // instance fresh each call — it's rebuilt on cookie rotation/recovery.
      const authed = ytAuth.readerInnertube()
      if (authed !== undefined) {
        return Promise.resolve(authed)
      }
      if (youtubeReader === undefined) {
        // Reset the cache on failure so one transient error doesn't poison every later YouTube add.
        youtubeReader = createYouTubeReader().catch((error: unknown) => {
          youtubeReader = undefined
          throw error
        })
      }
      return youtubeReader
    }

    const makeSource = (platform: Platform, target: string, streamerKey?: string): ChatSource => {
      const id = channelId(platform, target)
      if (platform === 'youtube') {
        // The streamer this column belongs to, when already known: the key the caller associates
        // it with (a column added from another tab's menu is that tab's streamer), else one
        // persisted onto its config entry by an earlier run's creator resolution — so donations
        // attribute correctly from the first message instead of only once the creator resolves.
        const persisted = config.channels().find((c) => c.id === id)
        const persistedStreamerKey = streamerKey ?? persisted?.streamerKey
        const persistedCreatorId = persisted?.creatorId
        // Pass the reader factory, not an awaited instance: YouTubeSource acquires it
        // inside connect(), so creating a YouTube channel never blocks add()/restore.
        return new YouTubeSource(target, getYouTubeReader, pageFetch, emotes, ytAuth, {
          ...(persistedStreamerKey !== undefined ? { persistedStreamerKey } : {}),
          ...(persistedCreatorId !== undefined ? { persistedCreatorId } : {}),
          rawSink: (action) => rawLogger?.record('youtube', id, action),
          panels: panelScheduler
        })
      }
      return new TwitchSource(
        target,
        emotes,
        twitchAuth,
        {
          badges: twitchBadges,
          emotes: twitchEmotes,
          cheermotes: twitchCheermotes
        },
        {
          twitchHistory: () => config.settings().twitchHistory,
          rawSink: (line, source) => rawLogger?.record('twitch', id, line, source)
        }
      )
    }

    channelService = {
      async add(platform, target, label, streamerKey) {
        const trimmed = target.trim()
        if (trimmed === '') {
          return { ok: false, error: 'Enter a channel name' }
        }
        if (platform === 'youtube' && !isAcceptableYouTubeTarget(trimmed)) {
          return { ok: false, error: 'Enter a YouTube @handle, channel/video URL, or video id' }
        }
        if (platform === 'twitch' && !isAcceptableTwitchTarget(trimmed)) {
          return { ok: false, error: 'Enter a Twitch channel name or twitch.tv URL' }
        }
        const id = channelId(platform, trimmed)
        if (sourceManager.has(id)) {
          return { ok: false, error: 'That channel is already open' }
        }
        // A follower column (@handle / channel URL) may already be reading this exact video;
        // adding it would only flash a column that the resolved-video dedupe removes again.
        const normalized = normalizeTarget(platform, trimmed)
        if (
          platform === 'youtube' &&
          isYouTubeVideoId(normalized) &&
          sourceManager.youtubeVideoIds().has(normalized)
        ) {
          return { ok: false, error: "That video's chat is already open in another column" }
        }
        try {
          const shown = label ?? channelLabel(platform, trimmed)
          await sourceManager.add(makeSource(platform, trimmed, streamerKey), shown)
          // The column is open whatever happens to the save; a failed one is said, not undone.
          const failed = writeOrLog(`add channel ${id}`, () => {
            config.addChannel({
              platform,
              target: trimmed,
              id,
              ...(label !== undefined && { label })
            })
          })
          if (streamerKey !== undefined) {
            writeOrLog(`streamer key for ${id}`, () => {
              config.updateChannel(id, { streamerKey })
            })
          }
          return failed === undefined
            ? { ok: true }
            : { ok: true, warning: `${failed}: ${shown} won't be open after a restart.` }
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : `Failed to add ${platform} channel`
          }
        }
      },
      async addYouTubeStreams(target, originChannelId) {
        // Columns added from a tab's menu belong to that tab's streamer by the user's own say-so:
        // they take its key, so their donations group with it whatever YouTube calls the creator.
        // Only a login or a handle names a streamer for certain; a column opened by video id has a
        // key that may still be resolving, so its discoveries keep their own.
        const streamerKey =
          originChannelId !== undefined &&
          (originChannelId.startsWith('twitch:') || originChannelId.startsWith('youtube:@'))
            ? sourceManager.streamerKeyFor(originChannelId)
            : undefined
        const trimmed = target.trim()
        if (trimmed === '' || !isAcceptableYouTubeTarget(trimmed)) {
          return { ok: false, error: 'Enter a YouTube @handle or channel URL' }
        }
        if (isYouTubeVideoId(normalizeTarget('youtube', trimmed))) {
          return { ok: false, error: 'Add all streams needs a channel @handle or URL, not a video' }
        }
        let reader: Innertube
        try {
          reader = await getYouTubeReader()
        } catch {
          return { ok: false, error: 'Could not reach YouTube' }
        }
        let streams: DiscoveredStream[]
        try {
          streams = await discoverChannelStreams(reader, trimmed)
        } catch {
          return { ok: false, error: "Couldn't load the channel's streams — try again" }
        }
        // Skip streams already open — including the one a `@handle` column has resolved to, so
        // adding a channel's streams next to its handle column doesn't duplicate the live chat.
        const open = sourceManager.youtubeVideoIds()
        let added = 0
        const channelIds: string[] = []
        const unsaved: string[] = []
        const ordered = sortForOpening(streams)
        for (const stream of ordered) {
          if (open.has(stream.videoId)) {
            continue
          }
          const result = await channelService?.add(
            'youtube',
            stream.videoId,
            stream.title,
            streamerKey
          )
          if (result?.ok === true) {
            added += 1
            open.add(stream.videoId)
            channelIds.push(channelId('youtube', stream.videoId))
            if (result.warning !== undefined) {
              unsaved.push(result.warning)
            }
          }
        }
        const warning = unsavedStreamsWarning(unsaved)
        const counts = { added, total: streams.length, channelIds }
        return warning === undefined ? { ok: true, ...counts } : { ok: true, ...counts, warning }
      },
      async remove(channelId) {
        const shown = sourceManager.list().find((channel) => channel.id === channelId)?.label
        // The column closes whatever happens to the save; a failed one is said, not undone.
        await sourceManager.remove(channelId)
        const failed = writeOrLog(`remove channel ${channelId}`, () => {
          config.removeChannel(channelId)
        })
        return failed === undefined
          ? { ok: true }
          : { ok: true, warning: `${failed}: ${shown ?? channelId} will be back after a restart.` }
      }
    }

    // Restore persisted channels; seed from env only the very first run.
    const initial: Array<{ platform: Platform; target: string; label?: string }> = config.firstRun
      ? [
          ...TWITCH_CHANNELS.map((target) => ({ platform: 'twitch' as Platform, target })),
          ...YOUTUBE_CHANNELS.map((target) => ({ platform: 'youtube' as Platform, target }))
        ]
      : config.channels().map((channel) => ({
          platform: channel.platform,
          target: channel.target,
          label: channel.label
        }))
    for (const channel of initial) {
      await channelService.add(channel.platform, channel.target, channel.label)
    }

    broadcastAuth()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow(RENDERER_URL)
      }
    })
  })
  .catch((error: unknown) => {
    console.error('Failed to start application:', error)
    app.quit()
  })

app.on('window-all-closed', () => {
  debugLog('app', 'window-all-closed')
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Teardown is async (source disconnects); hold the quit until it finishes — capped so a hung
// socket can never trap the user in a zombie process.
let quitting = false
app.on('before-quit', (event) => {
  if (quitting) {
    return
  }
  quitting = true
  event.preventDefault()
  debugLog('app', 'quitting')
  keepAlive?.stop()
  batcher?.dispose()
  userHistory.dispose()
  accountAges?.dispose()
  // The 7TV socket and the engine's timers would otherwise run until the forced exit below.
  emoteEngine?.dispose()
  // Writes are debounced, so a donation (or a read tick) from the last second would otherwise be
  // lost to the forced exit below. Synchronous, so it completes before the race starts.
  donationStore?.flush()
  chatterStats?.flush()
  // close() resolves when the log's WriteStream has flushed; include it in the shutdown race
  // so tail writes reach disk before the forced app.exit below can terminate the process.
  const logFlushed = chatLogger?.close() ?? Promise.resolve()
  const rawLogFlushed = Promise.all([rawLoggerClosing, rawLogger?.close() ?? Promise.resolve()])
  const disposed = (manager?.disposeAll() ?? Promise.resolve()).catch((error: unknown) => {
    console.error('Error during shutdown:', error)
  })
  // Note saves still queued (asked for in the last moments) get the same two seconds to reach
  // disk. One that hasn't by then was never acknowledged: the notes file is whole, old or new.
  const notesFlushed = userNotes?.flush() ?? Promise.resolve()
  void Promise.race([
    Promise.all([disposed, logFlushed, rawLogFlushed, notesFlushed]).then(
      () => 'completed',
      () => 'failed'
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('2s timeout'), 2000))
  ]).then((outcome) => {
    debugLog('app', 'shutdown teardown settled', { outcome })
    debugLog('app', 're-invoking app.quit()')
    // After the chat-log close above, so shutdown debug lines flush with everything else.
    closeDebugLog()
    app.quit()
    // A SIGTERM-initiated quit can swallow the deferred re-quit (Chromium's signal shutdown and
    // this handler race); if the graceful path didn't take, stop waiting and exit outright.
    setTimeout(() => {
      // stdout only — closeDebugLog already ended the file stream.
      debugLog('app', 'graceful quit did not exit — forcing app.exit(0)')
      app.exit(0)
    }, 1500)
  })
})

// Quit-path tracing for "the process never exits" reports: together with the lines above these
// bracket where a hang sits. Both fire after closeDebugLog, so they reach stdout only.
app.on('will-quit', () => {
  debugLog('app', 'will-quit')
})
app.on('quit', () => {
  debugLog('app', 'quit')
})
