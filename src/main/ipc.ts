import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { type DonationsSnapshot, DONATION_RETENTION } from '@shared/donations'
import type { ChatterStatsResult } from '@shared/chatterStats'
import type { UserHistoryResult, UserHistoryScope } from '@shared/userHistory'
import {
  type AddStreamsResult,
  type AppSettings,
  type AuthState,
  type BanRule,
  type ChannelChangeResult,
  type ChannelEmote,
  type ChatLogSettings,
  type ColumnEmotes,
  DEFAULT_SETTINGS,
  type EmoteLinkMenu,
  type EmoteLinkTarget,
  type EmoteSourceInfo,
  MAX_USER_NOTE_LENGTH,
  type ModerationExport,
  type ModerationImport,
  type ModerationRule,
  type Platform,
  type PrebanImport,
  type RawLogStatus,
  type SendResult,
  type SettingsSaveResult,
  type TwitchLoginPrompt,
  type UserNotesLoad
} from '@shared/model'
import { type ConfigStore, sanitizeBanRule, sanitizeModerationRule } from '@main/ConfigStore'
import { debugLog, debugLogEnabled } from '@main/debugLog'
import { isValidSendReply } from '@main/sendReply'
import type { SourceManager } from '@main/SourceManager'
import type { AuthStore } from '@main/auth/AuthStore'
import type { ColumnEmoteList, EmoteEngine, EmoteScope } from '@main/emotes/EmoteEngine'
import { isTrustedRendererUrl } from '@main/net/origin'
import { isPlatform } from '@main/sources/channelId'
import { parseHistoryScope } from '@main/chatLog/historyScope'
import { isAccountId } from '@shared/accountId'
import type { TwitchAuthManager } from '@main/sources/twitch/TwitchAuthManager'
import type { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'

/** Adds/removes chat columns and persists the channel list (implemented by the composition root). */
export interface ChannelService {
  /** `streamerKey`, when given, files the column under that streamer from its first message. */
  add(
    platform: Platform,
    target: string,
    label?: string,
    streamerKey?: string
  ): Promise<ChannelChangeResult>
  /** `originChannelId` is the tab whose menu asked, whose streamer the new columns then belong to. */
  addYouTubeStreams(target: string, originChannelId?: string): Promise<AddStreamsResult>
  /** Closes the column; a warning says when the channel list couldn't be saved. */
  remove(channelId: string): Promise<ChannelChangeResult>
}

/**
 * Everything the chat IPC surface needs, threaded in explicitly so handlers never reach for
 * module globals. Most services are wired after registration (the renderer can invoke handlers
 * before bootstrap finishes), so they're read through getters that may return undefined — each
 * handler already answers "not ready yet" gracefully.
 */
export interface IpcDeps {
  manager: SourceManager
  getTwitchAuth(): TwitchAuthManager | undefined
  getYouTubeAuth(): YouTubeAuthManager | undefined
  getEmoteEngine(): EmoteEngine | undefined
  /** Reload every emote source (third-party + Twitch + YouTube) on user request. */
  refreshEmotes(): Promise<void>
  getConfigStore(): ConfigStore | undefined
  getAuthStore(): AuthStore | undefined
  getChannelService(): ChannelService | undefined
  getMainWindow(): BrowserWindow | undefined
  /** A snapshot of both platforms' login state for the renderer. */
  authState(): AuthState
  /** Everything the donations panel needs to open: the stored list, rates, and the session start. */
  donationsSnapshot(): DonationsSnapshot
  /** Chatter statistics for the creator a YouTube column belongs to. */
  chatterStats(channelId: string): ChatterStatsResult
  /** The stored notes and how their file loaded; rejects while the store isn't open yet. */
  userNotes(): Promise<UserNotesLoad>
  /** Save (or, empty, delete) one account's note; resolved once on disk. */
  setUserNote(
    platform: Platform,
    userId: string,
    text: string,
    handle?: string
  ): Promise<SendResult>
  /** Clear an author's review flags in one open chat, everywhere they are kept. */
  clearAuthorFlags(channelId: string, authorId: string): void
  /** Search the chat logs for one account's messages (cancels any search in flight). */
  searchUserHistory(
    platform: Platform,
    userId: string,
    requestId: number,
    scope: UserHistoryScope
  ): Promise<UserHistoryResult>
  /** Stop the user-history search in flight, if any. */
  cancelUserHistory(): void
  /** Set read state on the named donations; broadcasts what actually changed. */
  markDonationsRead(ids: string[], read: boolean): void
  markAllDonationsRead(): void
  /** Forget every collected donation; the collection starts again from nothing. */
  clearDonations(): void
  /** Re-fetch exchange rates for the current base currency (no-op while the cache is fresh). */
  refreshRates(): void
  /** Tell the renderer which currency the panel converts into (so the base follows the setting). */
  broadcastBaseCurrency(): void
  /** Push an auth snapshot to the renderer through the event batcher. */
  broadcastAuth(): void
  /**
   * Send the retained chat history to the renderer as a `replay` event, behind every event already
   * queued for it (startup race, crash-reload).
   */
  sendBacklog(): void
  /** Start the Twitch device-code login and resolve with the code prompt (or an error). */
  startTwitchLogin(): Promise<TwitchLoginPrompt>
  /** Resolve when the pending device-code login finishes: ok on success, the failure otherwise. */
  twitchLoginResult(): Promise<SendResult>
  /** (Re)open or close the chat logger from settings. */
  applyChatLog(settings: ChatLogSettings): void
  /** Hold or release the macOS keep-awake power assertion per the setting. */
  applyKeepAwake(enabled: boolean): void
  /** Act on saved account-age settings now (switching flagging off drops its state and queue). */
  applyAccountAge(): void
  /** Apply the spelling setting to the app's default session's spell-checker. */
  applySpelling(value: AppSettings['spelling']): void
  /** (Re)open or close the raw wire-level log from settings. */
  applyRawLog(settings: AppSettings): void
  /** The app's default chat-log directory, used when the user hasn't set one. */
  defaultLogDir(): string
  /** The directory logs are written to: the configured one, or the default. */
  effectiveLogDir(): string
  /** Trusted-sender inputs: the dev loopback renderer URL (if any) and the bundled document. */
  rendererUrl: string | undefined
  appFilePath: string
  /** POGCHATTER_SEND_DEBUG: time the send round-trip (IPC receipt → platform send resolved). */
  sendDebug: boolean
  /** The raw wire-level log's current state (on/off, file size, why it's off if disabled). */
  rawLogStatus(): Promise<RawLogStatus>
  /** Reveal the raw log directory in the OS file manager. */
  openRawLogDir(): Promise<void>
}

const PLATFORM_NAME: Record<Platform, string> = { twitch: 'Twitch', youtube: 'YouTube' }

/**
 * The name of the streamer a linked scope key belongs to, with its platform, and with `detail`
 * beside the platform when given. Never a throw: a key with no platform prefix gets a generic label.
 */
function linkedSourceLabel(
  key: string,
  manager: Pick<SourceManager, 'emoteSourceName'>,
  detail?: string
): string {
  const separator = key.indexOf(':')
  const platform = key.slice(0, separator)
  if (!isPlatform(platform)) {
    return 'Linked channel'
  }
  const platformName =
    detail === undefined ? PLATFORM_NAME[platform] : `${PLATFORM_NAME[platform]}, ${detail}`
  const name = manager.emoteSourceName({ platform, channelId: key.slice(separator + 1) })
  return name === undefined || name === '' ? platformName : `${name} (${platformName})`
}

/**
 * The link menu's targets, labelled. Targets whose labels would be the same also show the login or
 * handle their column was opened by, else their channel id; the other labels are unchanged.
 */
function labelledLinkTargets(
  targets: ReadonlyArray<{ scope: EmoteScope; link: EmoteLinkTarget['link'] }>,
  manager: Pick<SourceManager, 'emoteSourceName' | 'emoteSourceHandle'>
): EmoteLinkTarget[] {
  const labelled = targets.map(({ scope, link }) => {
    const key = `${scope.platform}:${scope.channelId}`
    return { scope, key, label: linkedSourceLabel(key, manager), link }
  })
  const counts = new Map<string, number>()
  for (const { label } of labelled) {
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return labelled.map(({ scope, key, label, link }) => {
    if (counts.get(label) === 1) {
      return { scope: key, label, link }
    }
    const detail = manager.emoteSourceHandle(scope) ?? scope.channelId
    return { scope: key, label: linkedSourceLabel(key, manager, detail), link }
  })
}

function sourceLabel(
  source: ColumnEmoteList['sources'][number],
  manager: Pick<SourceManager, 'emoteSourceName'>
): string {
  switch (source.origin) {
    case 'channel':
      return 'This channel'
    case 'linked':
      return linkedSourceLabel(source.key, manager)
    case 'user':
      return 'Your emotes'
    case 'global':
      return 'Global'
  }
}

/** What `chat:getEmotes` answers: the engine's list, labelled, with its hide and show keys. */
function columnEmotes(
  list: ColumnEmoteList,
  scope: EmoteScope | undefined,
  manager: Pick<SourceManager, 'emoteSourceName'>
): ColumnEmotes {
  const channel = scope === undefined ? undefined : `${scope.platform}:${scope.channelId}`
  const sources: EmoteSourceInfo[] = list.sources.map((source) => ({
    key: source.key,
    origin: source.origin,
    label: sourceLabel(source, manager),
    sevenTvHidden: source.sevenTvHidden,
    ...(source.hideKey === undefined ? {} : { hideKey: source.hideKey }),
    ...(source.showKeys === undefined ? {} : { showKeys: source.showKeys })
  }))
  const emotes: ChannelEmote[] = list.emotes.map((emote) => ({
    code: emote.code,
    url: emote.url,
    provider: emote.provider,
    animated: emote.animated,
    origin: emote.origin,
    source: emote.source
  }))
  return channel === undefined ? { sources, emotes } : { channel, sources, emotes }
}

export function registerIpc(deps: IpcDeps): void {
  const { manager: activeManager, rendererUrl, appFilePath, sendDebug } = deps
  // Only the trusted app renderer may invoke IPC. With the navigation lockdown this is
  // belt-and-suspenders, but it ensures any unexpected page can never drive chat or auth.
  const handle = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedRendererUrl(event.senderFrame?.url, rendererUrl, appFilePath)) {
        return undefined
      }
      return listener(event, ...args)
    })
  }

  handle('chat:listChannels', () => activeManager.list())
  handle('chat:requestBacklog', () => {
    deps.sendBacklog()
  })
  handle('chat:getDonations', () => deps.donationsSnapshot())
  handle('chat:getUserNotes', () => deps.userNotes())
  handle(
    'chat:setUserNote',
    async (_event, platform, userId, text, handle): Promise<SendResult> => {
      // The store checks the id format and the length; here only the types (untrusted renderer).
      if (
        !isPlatform(platform) ||
        typeof userId !== 'string' ||
        typeof text !== 'string' ||
        text.length > 10 * MAX_USER_NOTE_LENGTH ||
        (handle !== undefined && typeof handle !== 'string')
      ) {
        return { ok: false, error: 'Invalid note' }
      }
      return deps.setUserNote(platform, userId, text, handle)
    }
  )
  handle('chat:getChatterStats', (_event, channelId): ChatterStatsResult => {
    if (typeof channelId !== 'string' || !activeManager.has(channelId)) {
      return { ok: false, error: 'Unknown chat' }
    }
    return deps.chatterStats(channelId)
  })
  handle(
    'chat:searchUserHistory',
    (_event, platform, userId, requestId, scope): Promise<UserHistoryResult> => {
      // Only a real account id (Twitch digits, YouTube UC + 22) is searched; anything else is
      // refused unseen, answering under the caller's request id when that much is valid.
      const validId = Number.isSafeInteger(requestId) && (requestId as number) > 0
      const answerId = validId ? (requestId as number) : 0
      if (!isPlatform(platform) || !validId) {
        return Promise.resolve({ ok: false, requestId: answerId, error: 'Invalid request' })
      }
      const validScope = parseHistoryScope(platform, scope)
      if (!isAccountId(platform, userId) || validScope === undefined) {
        return Promise.resolve({ ok: false, requestId: answerId, error: 'Invalid request' })
      }
      return deps.searchUserHistory(platform, userId, requestId as number, validScope)
    }
  )
  handle('chat:cancelUserHistory', () => {
    deps.cancelUserHistory()
  })
  handle('chat:clearDonations', () => {
    deps.clearDonations()
  })
  handle('chat:markDonationsRead', (_event, ids, read) => {
    if (Array.isArray(ids) && typeof read === 'boolean') {
      deps.markDonationsRead(
        ids
          .filter((id): id is string => typeof id === 'string' && id.length <= 256)
          .slice(0, DONATION_RETENTION),
        read
      )
    }
  })
  handle('chat:markAllDonationsRead', () => {
    deps.markAllDonationsRead()
  })
  handle('chat:send', async (_event, channelId, text, reply, clientTime): Promise<SendResult> => {
    if (typeof channelId !== 'string' || typeof text !== 'string' || !isValidSendReply(reply)) {
      return { ok: false, error: 'Invalid send request' }
    }
    if (sendDebug && typeof clientTime === 'number') {
      // Click (preload stamp) → this handler: IPC transit + renderer event handling.
      console.log(`[send] ${channelId}: click→main ${Date.now() - clientTime}ms`)
    }
    const startedAt = sendDebug || debugLogEnabled() ? performance.now() : 0
    try {
      await activeManager.send(channelId, text, reply)
      if (sendDebug) {
        console.log(`[send] ${channelId}: ok in ${Math.round(performance.now() - startedAt)}ms`)
      }
      if (debugLogEnabled()) {
        // The length, never the text: enough to correlate with platform-side rejections.
        debugLog('send', 'ok', {
          channelId,
          textLength: text.length,
          ms: Math.round(performance.now() - startedAt)
        })
      }
      return { ok: true }
    } catch (error) {
      if (sendDebug) {
        console.log(`[send] ${channelId}: failed in ${Math.round(performance.now() - startedAt)}ms`)
      }
      const message = error instanceof Error ? error.message : 'Failed to send message'
      if (debugLogEnabled()) {
        debugLog('send', 'failed', {
          channelId,
          textLength: text.length,
          ms: Math.round(performance.now() - startedAt),
          error: message
        })
      }
      return { ok: false, error: message }
    }
  })
  handle('chat:getMessageActions', (_event, channelId, menuToken) => {
    if (typeof channelId !== 'string' || typeof menuToken !== 'string') {
      return Promise.resolve([])
    }
    // The menu shows nothing either way when the actions couldn't be read.
    return activeManager.getMessageActions(channelId, menuToken).then((actions) => actions ?? [])
  })
  handle(
    'chat:runMessageAction',
    async (_event, channelId, menuToken, actionId, timeoutSeconds): Promise<SendResult> => {
      if (
        typeof channelId !== 'string' ||
        typeof menuToken !== 'string' ||
        typeof actionId !== 'string'
      ) {
        return { ok: false, error: 'Invalid action request' }
      }
      const seconds = typeof timeoutSeconds === 'number' ? timeoutSeconds : undefined
      try {
        await activeManager.runMessageAction(channelId, menuToken, actionId, seconds)
        debugLog('action', 'ok', {
          channelId,
          actionId,
          ...(seconds !== undefined ? { timeoutSeconds: seconds } : {})
        })
        return { ok: true }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Action failed'
        debugLog('action', 'failed', {
          channelId,
          actionId,
          ...(seconds !== undefined ? { timeoutSeconds: seconds } : {}),
          error: message
        })
        return { ok: false, error: message }
      }
    }
  )
  handle('chat:runHeldAction', async (_event, channelId, token): Promise<SendResult> => {
    if (typeof channelId !== 'string' || typeof token !== 'string') {
      return { ok: false, error: 'Invalid action request' }
    }
    try {
      await activeManager.runHeldAction(channelId, token)
      debugLog('action', 'held ok', { channelId })
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Action failed'
      debugLog('action', 'held failed', { channelId, error: message })
      return { ok: false, error: message }
    }
  })
  handle('chat:clearAuthorFlags', (_event, channelId, authorId): SendResult => {
    if (typeof channelId !== 'string' || typeof authorId !== 'string' || authorId === '') {
      return { ok: false, error: 'Invalid flag request' }
    }
    if (!activeManager.has(channelId)) {
      return { ok: false, error: 'This chat is no longer open' }
    }
    deps.clearAuthorFlags(channelId, authorId)
    return { ok: true }
  })
  handle('chat:getAuthState', () => deps.authState())
  handle('chat:loginTwitch', async (): Promise<TwitchLoginPrompt> => {
    debugLog('login', 'twitch start')
    const prompt = await deps.startTwitchLogin()
    if ('error' in prompt) {
      debugLog('login', 'twitch prompt failed', { error: prompt.error })
    } else {
      debugLog('login', 'twitch device code prompted')
    }
    return prompt
  })
  handle('chat:twitchLoginResult', async (): Promise<SendResult> => {
    const result = await deps.twitchLoginResult()
    if (result.ok) {
      debugLog('login', 'twitch ok')
    } else {
      debugLog('login', 'twitch failed', { error: result.error })
    }
    return result
  })
  handle('chat:logoutTwitch', () => {
    debugLog('login', 'twitch logout')
    deps.getTwitchAuth()?.logout()
  })
  handle('chat:loginYouTube', async (_event, cookies): Promise<SendResult> => {
    // The cookies argument is the credential itself — only the outcome may be logged.
    debugLog('login', 'youtube start')
    const youtubeAuth = deps.getYouTubeAuth()
    if (youtubeAuth === undefined) {
      debugLog('login', 'youtube failed', { error: 'auth not ready yet' })
      return { ok: false, error: 'YouTube auth is not ready yet' }
    }
    if (typeof cookies !== 'string') {
      debugLog('login', 'youtube failed', { error: 'invalid cookies argument' })
      return { ok: false, error: 'Invalid cookies' }
    }
    try {
      await youtubeAuth.setCookies(cookies)
      activeManager.refreshSendability('youtube')
      debugLog('login', 'youtube ok')
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'YouTube login failed'
      debugLog('login', 'youtube failed', { error: message })
      return { ok: false, error: message }
    }
  })
  handle('chat:logoutYouTube', () => {
    debugLog('login', 'youtube logout')
    deps.getYouTubeAuth()?.logout()
    activeManager.refreshSendability('youtube')
  })
  handle('chat:selectYouTubeChannel', async (_event, channelId): Promise<SendResult> => {
    const youtubeAuth = deps.getYouTubeAuth()
    if (youtubeAuth === undefined) {
      return { ok: false, error: 'YouTube auth is not ready yet' }
    }
    if (typeof channelId !== 'string') {
      return { ok: false, error: 'Invalid channel' }
    }
    try {
      await youtubeAuth.selectChannel(channelId)
      // The new identity may have different chat access (e.g. a brand channel that is a member).
      activeManager.refreshSendability('youtube')
      debugLog('login', 'youtube channel selected', { channelId })
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to switch channel'
      debugLog('login', 'youtube channel select failed', { channelId, error: message })
      return { ok: false, error: message }
    }
  })
  handle('chat:getEmotes', (_event, channelId): ColumnEmotes => {
    const emoteEngine = deps.getEmoteEngine()
    if (typeof channelId !== 'string' || emoteEngine === undefined) {
      return { sources: [], emotes: [] }
    }
    const scope = activeManager.emoteScope(channelId)
    return columnEmotes(emoteEngine.list(scope), scope, activeManager)
  })
  handle('chat:getEmoteLinkMenu', (_event, columnId): EmoteLinkMenu => {
    if (typeof columnId !== 'string') {
      return { targets: [], waiting: 0 }
    }
    const links = deps.getConfigStore()?.settings().emoteLinks ?? []
    const answer = activeManager.emoteLinkTargets(columnId, links)
    if (answer === undefined) {
      return { targets: [], waiting: 0 }
    }
    if (answer.scope === undefined) {
      return { targets: [], waiting: answer.waiting }
    }
    const targets = labelledLinkTargets(answer.targets, activeManager)
    const scope = `${answer.scope.platform}:${answer.scope.channelId}`
    return { scope, targets, waiting: answer.waiting }
  })
  handle('chat:refreshEmotes', async () => {
    try {
      await deps.refreshEmotes()
    } catch {
      // Best-effort reload; individual sources already swallow their own fetch failures.
    }
  })
  handle('chat:getReplyThread', (_event, channelId, threadToken) => {
    if (typeof channelId !== 'string' || typeof threadToken !== 'string') {
      return Promise.resolve([])
    }
    return activeManager.getReplyThread(channelId, threadToken)
  })
  handle('chat:getUserProfile', async (_event, channelId, userId) => {
    if (typeof channelId !== 'string' || typeof userId !== 'string') {
      return undefined
    }
    try {
      return await activeManager.getUserProfile(channelId, userId)
    } catch {
      // Best-effort: the card renders without the platform extras.
      return undefined
    }
  })
  handle('chat:getUserModerationHistory', async (_event, channelId, userId) => {
    if (typeof channelId !== 'string' || typeof userId !== 'string') {
      return undefined
    }
    try {
      return await activeManager.getUserModerationHistory(channelId, userId)
    } catch {
      // Best-effort: the card renders without the moderation activity.
      return undefined
    }
  })
  handle('chat:addChannel', (_event, platform, target): Promise<ChannelChangeResult> => {
    if (!isPlatform(platform) || typeof target !== 'string') {
      return Promise.resolve({ ok: false, error: 'Invalid channel request' })
    }
    return (
      deps.getChannelService()?.add(platform, target) ??
      Promise.resolve({ ok: false, error: 'Not ready yet' })
    )
  })
  handle('chat:addYouTubeStreams', (_event, target, origin): Promise<AddStreamsResult> => {
    if (typeof target !== 'string' || (origin !== undefined && typeof origin !== 'string')) {
      return Promise.resolve({ ok: false, error: 'Invalid channel request' })
    }
    return (
      deps.getChannelService()?.addYouTubeStreams(target, origin) ??
      Promise.resolve({ ok: false, error: 'Not ready yet' })
    )
  })
  handle('chat:removeChannel', (_event, channelId): Promise<ChannelChangeResult> => {
    if (typeof channelId !== 'string') {
      return Promise.resolve({ ok: false, error: 'Invalid channel request' })
    }
    return (
      deps.getChannelService()?.remove(channelId) ??
      Promise.resolve({ ok: false, error: 'Not ready yet' })
    )
  })
  handle(
    'chat:getSettings',
    (): AppSettings => deps.getConfigStore()?.settings() ?? DEFAULT_SETTINGS
  )
  handle('chat:setSettings', (_event, patch): SettingsSaveResult => {
    const configStore = deps.getConfigStore()
    if (configStore === undefined) {
      const error = "Couldn't save settings while the app is starting; try again."
      return { ok: false, error, settings: DEFAULT_SETTINGS }
    }
    if (typeof patch !== 'object' || patch === null) {
      const error = "Couldn't save settings: the change wasn't valid."
      return { ok: false, error, settings: configStore.settings() }
    }
    const result = configStore.setSettings(patch as Partial<AppSettings>)
    // A failed save left the settings as last saved (a pre-ban switch-off aside, which the store
    // already holds in memory and auto-ban reads from there), so there is nothing to apply.
    if (result.ok) {
      applySavedSettings(deps, patch, result.settings)
    }
    return result
  })
  handle('chat:defaultLogDir', (): string => deps.defaultLogDir())
  handle('chat:pickLogDir', async (): Promise<string | undefined> => {
    const mainWindow = deps.getMainWindow()
    if (mainWindow === undefined) {
      return undefined
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose chat-log folder',
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? undefined : result.filePaths[0]
  })
  handle('chat:openLogDir', async (): Promise<void> => {
    const dir = deps.effectiveLogDir()
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // openPath surfaces the failure to the user; nothing else to do here.
    }
    await shell.openPath(dir)
  })
  handle('chat:exportModerationRules', async (_event, rules): Promise<ModerationExport> => {
    const mainWindow = deps.getMainWindow()
    if (mainWindow === undefined) {
      return { canceled: true }
    }
    const clean = sanitizeRules(rules)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export moderation rules',
      defaultPath: 'moderation-rules.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || result.filePath === undefined) {
      return { canceled: true }
    }
    try {
      writeFileSync(result.filePath, JSON.stringify({ version: 1, rules: clean }, null, 2))
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Failed to write file' }
    }
  })
  handle('chat:importModerationRules', async (): Promise<ModerationImport> => {
    const mainWindow = deps.getMainWindow()
    if (mainWindow === undefined) {
      return { canceled: true }
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import moderation rules',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    })
    const path = result.filePaths[0]
    if (result.canceled || path === undefined) {
      return { canceled: true }
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : (parsed as { rules?: unknown })?.rules
      if (!Array.isArray(list)) {
        return { ok: false, error: 'That file is not a moderation rules export.' }
      }
      return { ok: true, rules: sanitizeRules(list) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Failed to read file' }
    }
  })
  handle('chat:exportPrebanRules', async (_event, rules): Promise<ModerationExport> => {
    const mainWindow = deps.getMainWindow()
    if (mainWindow === undefined) {
      return { canceled: true }
    }
    const clean = sanitizeBanRules(rules)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export pre-ban rules',
      defaultPath: 'preban-rules.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || result.filePath === undefined) {
      return { canceled: true }
    }
    try {
      writeFileSync(
        result.filePath,
        // The `kind` marker distinguishes this file from the watchlist export, so a watchlist
        // can never be imported as ban rules by mistake (bans are destructive; flags aren't).
        JSON.stringify({ version: 1, kind: PREBAN_FILE_KIND, rules: clean }, null, 2)
      )
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Failed to write file' }
    }
  })
  handle('chat:importPrebanRules', async (): Promise<PrebanImport> => {
    const mainWindow = deps.getMainWindow()
    if (mainWindow === undefined) {
      return { canceled: true }
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import pre-ban rules',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    })
    const path = result.filePaths[0]
    if (result.canceled || path === undefined) {
      return { canceled: true }
    }
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        kind?: unknown
        rules?: unknown
      }
      // Require the marker: importing some other rules file (e.g. the flag watchlist) as a list
      // of users to BAN must fail loudly, not half-work.
      if (parsed?.kind !== PREBAN_FILE_KIND || !Array.isArray(parsed.rules)) {
        return { ok: false, error: 'That file is not a pre-ban rules export.' }
      }
      return { ok: true, rules: sanitizeBanRules(parsed.rules) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Failed to read file' }
    }
  })
  handle('chat:rawLogStatus', (): Promise<RawLogStatus> => deps.rawLogStatus())
  handle('chat:openRawLogDir', () => deps.openRawLogDir())
}

/** Act on a saved settings patch: run each hook its keys need, with the saved values. */
function applySavedSettings(deps: IpcDeps, patch: object, saved: AppSettings): void {
  deps.applyChatLog(saved.chatLog)
  deps.applyKeepAwake(saved.keepAwake)
  applyFeatureSettings(deps, patch)
  applySystemSettings(deps, patch, saved)
}

/** Credential storage, spelling and the raw log: the hooks that reach the OS. */
function applySystemSettings(deps: IpcDeps, patch: object, saved: AppSettings): void {
  if ('allowPlaintextCredentials' in patch) {
    // Apply the new policy now (write or scrub the plaintext store) and tell the UI.
    deps.getAuthStore()?.refreshPersistence()
    deps.broadcastAuth()
  }
  if ('spelling' in patch) {
    deps.applySpelling(saved.spelling)
  }
  if ('rawLog' in patch || 'chatLog' in patch) {
    deps.applyRawLog(saved)
  }
}

/** Account age, emote providers and the base currency: the hooks that reach other services. */
function applyFeatureSettings(deps: IpcDeps, patch: object): void {
  if ('accountAge' in patch) {
    deps.applyAccountAge()
  }
  if ('emoteProviders' in patch) {
    // Drop/re-fetch third-party emotes and stop/restart the 7TV socket to match the toggles.
    void deps.getEmoteEngine()?.applyProviderSettings()
  }
  if ('hiddenSevenTvSets' in patch || 'emoteLinks' in patch) {
    // The engine reads the hidden sets and the emote links each time it resolves a column; this
    // makes the rows already rendered follow the saved lists.
    deps.getEmoteEngine()?.resolutionInputsChanged()
  }
  if ('baseCurrency' in patch) {
    // Tell the panel the new base right away, so it follows the setting even if rates can't be
    // fetched (offline) — the base must not stay on the currency the panel opened with.
    deps.broadcastBaseCurrency()
    // Rates are fetched for one base and conversion refuses a table built for another, so without
    // this every donation would read as an unrecognised currency until the next daily refresh.
    deps.refreshRates()
  }
}

/** File marker for pre-ban exports (see the export handler). */
const PREBAN_FILE_KIND = 'pogchatter-preban'

/** Keep only well-formed pre-ban rules from untrusted input (a file or the renderer). */
function sanitizeBanRules(value: unknown): BanRule[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.map(sanitizeBanRule).filter((rule): rule is BanRule => rule !== undefined)
}

/** Keep only well-formed moderation rules from untrusted input (a file or the renderer). */
function sanitizeRules(value: unknown): ModerationRule[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map(sanitizeModerationRule)
    .filter((rule): rule is ModerationRule => rule !== undefined)
}
