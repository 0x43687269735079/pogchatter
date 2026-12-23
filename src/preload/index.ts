import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AddStreamsResult,
  AppSettings,
  AuthState,
  BanRule,
  ChannelChangeResult,
  ChannelInfo,
  ChatAction,
  ChatApi,
  ChatEvent,
  ChatMessage,
  ColumnEmotes,
  EmoteLinkMenu,
  ModerationExport,
  ModerationImport,
  ModerationRule,
  Platform,
  PrebanImport,
  RawLogStatus,
  SendReply,
  SendResult,
  SettingsSaveResult,
  TwitchLoginPrompt,
  UserModerationActivity,
  UserNotesLoad,
  UserProfile,
  WindowControlsApi
} from '@shared/model'
import type { DonationsSnapshot } from '@shared/donations'
import type { ChatterStatsResult } from '@shared/chatterStats'
import type { UserHistoryProgress, UserHistoryResult, UserHistoryScope } from '@shared/userHistory'
import { createEventBuffer } from '@preload/eventBuffer'

// Listen from preload time, not first subscription: main starts pushing batches the moment its
// sources connect, which can beat React's mount. The buffer queues those early batches (bounded)
// and drains them into the renderer's callback in order.
const eventBuffer = createEventBuffer()
ipcRenderer.on('chat:events', (_event: IpcRendererEvent, events: ChatEvent[]): void => {
  eventBuffer.deliver(events)
})

const api: ChatApi = {
  onEvents(callback: (events: ChatEvent[]) => void): () => void {
    return eventBuffer.subscribe(callback)
  },
  requestBacklog(): Promise<void> {
    return ipcRenderer.invoke('chat:requestBacklog') as Promise<void>
  },
  getDonations(): Promise<DonationsSnapshot> {
    return ipcRenderer.invoke('chat:getDonations') as Promise<DonationsSnapshot>
  },
  getChatterStats(channelId: string): Promise<ChatterStatsResult> {
    return ipcRenderer.invoke('chat:getChatterStats', channelId) as Promise<ChatterStatsResult>
  },
  getUserNotes(): Promise<UserNotesLoad> {
    return ipcRenderer.invoke('chat:getUserNotes') as Promise<UserNotesLoad>
  },
  setUserNote(
    platform: Platform,
    userId: string,
    text: string,
    handle?: string
  ): Promise<SendResult> {
    return ipcRenderer.invoke(
      'chat:setUserNote',
      platform,
      userId,
      text,
      handle
    ) as Promise<SendResult>
  },
  searchUserHistory(
    platform: Platform,
    userId: string,
    requestId: number,
    scope: UserHistoryScope
  ): Promise<UserHistoryResult> {
    return ipcRenderer.invoke(
      'chat:searchUserHistory',
      platform,
      userId,
      requestId,
      scope
    ) as Promise<UserHistoryResult>
  },
  cancelUserHistory(): Promise<void> {
    return ipcRenderer.invoke('chat:cancelUserHistory') as Promise<void>
  },
  onUserHistoryProgress(callback: (progress: UserHistoryProgress) => void): () => void {
    const listener = (_event: IpcRendererEvent, progress: UserHistoryProgress): void => {
      callback(progress)
    }
    ipcRenderer.on('chat:userHistoryProgress', listener)
    return () => {
      ipcRenderer.removeListener('chat:userHistoryProgress', listener)
    }
  },
  markDonationsRead(ids: string[], read: boolean): Promise<void> {
    return ipcRenderer.invoke('chat:markDonationsRead', ids, read) as Promise<void>
  },
  clearDonations(): Promise<void> {
    return ipcRenderer.invoke('chat:clearDonations') as Promise<void>
  },
  markAllDonationsRead(): Promise<void> {
    return ipcRenderer.invoke('chat:markAllDonationsRead') as Promise<void>
  },
  listChannels(): Promise<ChannelInfo[]> {
    return ipcRenderer.invoke('chat:listChannels') as Promise<ChannelInfo[]>
  },
  send(channelId: string, text: string, reply?: SendReply): Promise<SendResult> {
    // Stamp the click time (Date.now is wall-clock, comparable across processes) as a trailing
    // IPC arg so SEND_DEBUG in main can measure click→handler latency. Not part of the public API.
    return ipcRenderer.invoke(
      'chat:send',
      channelId,
      text,
      reply,
      Date.now()
    ) as Promise<SendResult>
  },
  getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[]> {
    return ipcRenderer.invoke('chat:getMessageActions', channelId, menuToken) as Promise<
      ChatAction[]
    >
  },
  runMessageAction(
    channelId: string,
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<SendResult> {
    return ipcRenderer.invoke(
      'chat:runMessageAction',
      channelId,
      menuToken,
      actionId,
      timeoutSeconds
    ) as Promise<SendResult>
  },
  runHeldAction(channelId: string, token: string): Promise<SendResult> {
    return ipcRenderer.invoke('chat:runHeldAction', channelId, token) as Promise<SendResult>
  },
  clearAuthorFlags(channelId: string, authorId: string): Promise<SendResult> {
    return ipcRenderer.invoke('chat:clearAuthorFlags', channelId, authorId) as Promise<SendResult>
  },
  getAuthState(): Promise<AuthState> {
    return ipcRenderer.invoke('chat:getAuthState') as Promise<AuthState>
  },
  loginTwitch(): Promise<TwitchLoginPrompt> {
    return ipcRenderer.invoke('chat:loginTwitch') as Promise<TwitchLoginPrompt>
  },
  twitchLoginResult(): Promise<SendResult> {
    return ipcRenderer.invoke('chat:twitchLoginResult') as Promise<SendResult>
  },
  logoutTwitch(): Promise<void> {
    return ipcRenderer.invoke('chat:logoutTwitch') as Promise<void>
  },
  loginYouTube(cookies: string): Promise<SendResult> {
    return ipcRenderer.invoke('chat:loginYouTube', cookies) as Promise<SendResult>
  },
  logoutYouTube(): Promise<void> {
    return ipcRenderer.invoke('chat:logoutYouTube') as Promise<void>
  },
  selectYouTubeChannel(channelId: string): Promise<SendResult> {
    return ipcRenderer.invoke('chat:selectYouTubeChannel', channelId) as Promise<SendResult>
  },
  getEmotes(channelId: string): Promise<ColumnEmotes> {
    return ipcRenderer.invoke('chat:getEmotes', channelId) as Promise<ColumnEmotes>
  },
  getEmoteLinkMenu(columnId: string): Promise<EmoteLinkMenu> {
    return ipcRenderer.invoke('chat:getEmoteLinkMenu', columnId) as Promise<EmoteLinkMenu>
  },
  refreshEmotes(): Promise<void> {
    return ipcRenderer.invoke('chat:refreshEmotes') as Promise<void>
  },
  getReplyThread(channelId: string, threadToken: string): Promise<ChatMessage[]> {
    return ipcRenderer.invoke('chat:getReplyThread', channelId, threadToken) as Promise<
      ChatMessage[]
    >
  },
  getUserProfile(channelId: string, userId: string): Promise<UserProfile | undefined> {
    return ipcRenderer.invoke('chat:getUserProfile', channelId, userId) as Promise<
      UserProfile | undefined
    >
  },
  getUserModerationHistory(
    channelId: string,
    userId: string
  ): Promise<UserModerationActivity | undefined> {
    return ipcRenderer.invoke('chat:getUserModerationHistory', channelId, userId) as Promise<
      UserModerationActivity | undefined
    >
  },
  addChannel(platform: Platform, target: string): Promise<ChannelChangeResult> {
    return ipcRenderer.invoke('chat:addChannel', platform, target) as Promise<ChannelChangeResult>
  },
  addYouTubeStreams(target: string, originChannelId?: string): Promise<AddStreamsResult> {
    return ipcRenderer.invoke(
      'chat:addYouTubeStreams',
      target,
      originChannelId
    ) as Promise<AddStreamsResult>
  },
  removeChannel(channelId: string): Promise<ChannelChangeResult> {
    return ipcRenderer.invoke('chat:removeChannel', channelId) as Promise<ChannelChangeResult>
  },
  defaultLogDirectory(): Promise<string> {
    return ipcRenderer.invoke('chat:defaultLogDir') as Promise<string>
  },
  pickLogDirectory(): Promise<string | undefined> {
    return ipcRenderer.invoke('chat:pickLogDir') as Promise<string | undefined>
  },
  openLogDirectory(): Promise<void> {
    return ipcRenderer.invoke('chat:openLogDir') as Promise<void>
  },
  exportModerationRules(rules: ModerationRule[]): Promise<ModerationExport> {
    return ipcRenderer.invoke('chat:exportModerationRules', rules) as Promise<ModerationExport>
  },
  importModerationRules(): Promise<ModerationImport> {
    return ipcRenderer.invoke('chat:importModerationRules') as Promise<ModerationImport>
  },
  exportPrebanRules(rules: BanRule[]): Promise<ModerationExport> {
    return ipcRenderer.invoke('chat:exportPrebanRules', rules) as Promise<ModerationExport>
  },
  importPrebanRules(): Promise<PrebanImport> {
    return ipcRenderer.invoke('chat:importPrebanRules') as Promise<PrebanImport>
  },
  getSettings(): Promise<AppSettings> {
    return ipcRenderer.invoke('chat:getSettings') as Promise<AppSettings>
  },
  setSettings(patch: Partial<AppSettings>): Promise<SettingsSaveResult> {
    return ipcRenderer.invoke('chat:setSettings', patch) as Promise<SettingsSaveResult>
  },
  rawLogStatus(): Promise<RawLogStatus> {
    return ipcRenderer.invoke('chat:rawLogStatus') as Promise<RawLogStatus>
  },
  openRawLogDir(): Promise<void> {
    return ipcRenderer.invoke('chat:openRawLogDir') as Promise<void>
  }
}

contextBridge.exposeInMainWorld('chat', api)

const win: WindowControlsApi = {
  platform: process.platform,
  minimize: () => {
    ipcRenderer.send('win:minimize')
  },
  toggleMaximize: () => {
    ipcRenderer.send('win:toggleMaximize')
  },
  close: () => {
    ipcRenderer.send('win:close')
  }
}

contextBridge.exposeInMainWorld('win', win)
