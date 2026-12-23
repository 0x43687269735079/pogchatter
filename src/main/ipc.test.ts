import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AppSettings,
  ChatEvent,
  ColumnEmotes,
  EmoteLinkMenu,
  HiddenSevenTvSet,
  Platform,
  SettingsSaveResult
} from '@shared/model'
import type { EventsSocket } from '@main/emotes/SevenTvEvents'
import type { ChannelService } from '@main/ipc'
import { SourceManager } from '@main/SourceManager'
import { BaseChatSource } from '@main/sources/ChatSource'
import { groupEmoteSets } from '@renderer/emoji'
import { toggleHiddenSet } from '@renderer/favourites'

// The settings handler runs against a real ConfigStore in a temp folder; only Electron is mocked
// (its `ipcMain` records the handlers so a test can invoke them as the renderer would).
const { userData, handlers } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return {
    userData: `${tmpdir()}/pogchatter-ipc-${process.pid}`,
    handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  }
})
vi.mock('electron', () => ({
  app: { getPath: () => userData, isPackaged: false },
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, listener)
    }
  },
  dialog: {},
  shell: {}
}))

// The emote fetchers are faked so a real EmoteEngine can answer `chat:getEmotes`: every channel
// (and the account) serves one BTTV emote whose code and url name its scope; nothing else serves.
vi.mock('@main/emotes/providers/bttv', () => ({
  fetchBttvGlobal: vi.fn(() => Promise.resolve([])),
  fetchBttvChannel: vi.fn((platform: string, channelId: string) =>
    Promise.resolve([
      {
        code: `jam_${channelId}`,
        provider: 'bttv',
        url: `https://cdn.betterttv.net/emote/${platform}-${channelId}/2x`,
        zeroWidth: false,
        animated: false
      }
    ])
  )
}))
vi.mock('@main/emotes/providers/ffz', () => ({
  fetchFfzGlobal: vi.fn(() => Promise.resolve([])),
  fetchFfzChannel: vi.fn(() => Promise.resolve([]))
}))
vi.mock('@main/emotes/providers/sevenTv', () => ({
  fetchSevenTvGlobal: vi.fn(() => Promise.resolve({ setId: undefined, emotes: [] })),
  fetchSevenTvChannel: vi.fn(() => Promise.resolve({ setId: undefined, emotes: [] }))
}))

const { ConfigStore } = await import('@main/ConfigStore')
const { registerIpc } = await import('@main/ipc')
const { EmoteEngine } = await import('@main/emotes/EmoteEngine')
const { fetchSevenTvChannel } = await import('@main/emotes/providers/sevenTv')
const { EventBacklog } = await import('@main/EventBacklog')
const { retokenizeColumns } = await import('@main/retokenizeColumns')
type IpcDeps = Parameters<typeof registerIpc>[0]
type EmoteScope = import('@main/emotes/EmoteEngine').EmoteScope

const RENDERER = 'http://localhost:5173'
const TEMP = join(userData, 'config.json.tmp')

function hooks() {
  return {
    applyChatLog: vi.fn(),
    applyKeepAwake: vi.fn(),
    applyAccountAge: vi.fn(),
    applySpelling: vi.fn(),
    applyRawLog: vi.fn(),
    broadcastBaseCurrency: vi.fn(),
    refreshRates: vi.fn(),
    broadcastAuth: vi.fn(),
    refreshPersistence: vi.fn(),
    applyProviderSettings: vi.fn(() => Promise.resolve())
  }
}

function register(store: InstanceType<typeof ConfigStore> | undefined): ReturnType<typeof hooks> {
  const spies = hooks()
  const deps = {
    ...spies,
    manager: {},
    rendererUrl: RENDERER,
    appFilePath: '/nonexistent/index.html',
    sendDebug: false,
    getConfigStore: () => store,
    getAuthStore: () => ({ refreshPersistence: spies.refreshPersistence }),
    getEmoteEngine: () => ({ applyProviderSettings: spies.applyProviderSettings })
  } as unknown as IpcDeps
  registerIpc(deps)
  return spies
}

function setSettings(patch: unknown): SettingsSaveResult {
  const handler = handlers.get('chat:setSettings')
  if (handler === undefined) {
    throw new Error('chat:setSettings was not registered')
  }
  return handler({ senderFrame: { url: `${RENDERER}/` } }, patch) as SettingsSaveResult
}

/** Every patch key that has a hook, so a test can check that none of them ran. */
const HOOKED: Partial<AppSettings> = {
  accountAge: { enabled: true, underDays: 3 },
  emoteProviders: { sevenTv: false, bttv: true, ffz: true },
  baseCurrency: 'GBP',
  allowPlaintextCredentials: true,
  spelling: 'en-GB',
  rawLog: { enabled: true },
  chatLog: { enabled: true, directory: '' },
  keepAwake: false
}

/** The urls every WebSocket a test constructed was opened to; none may reach the network. */
const openedSockets: string[] = []

/** A WebSocket that records where it was opened and goes nowhere. */
class RecordingWebSocket {
  constructor(url: string) {
    openedSockets.push(url)
  }

  send(): void {}

  close(): void {}

  addEventListener(): void {}
}

beforeEach(() => {
  handlers.clear()
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
  vi.stubGlobal('WebSocket', RecordingWebSocket)
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // An engine built without a socket factory opens a real 7TV live-update socket.
  expect(openedSockets.splice(0)).toEqual([])
})

describe('chat:setSettings', () => {
  it('runs the hooks with the saved settings when the save succeeds', () => {
    const spies = register(new ConfigStore())
    const result = setSettings(HOOKED)
    expect(result.ok).toBe(true)
    expect(spies.applyChatLog).toHaveBeenCalledWith(result.settings.chatLog)
    expect(spies.applyKeepAwake).toHaveBeenCalledWith(false)
    expect(spies.applyAccountAge).toHaveBeenCalledOnce()
    expect(spies.applyProviderSettings).toHaveBeenCalledOnce()
    expect(spies.broadcastBaseCurrency).toHaveBeenCalledOnce()
    expect(spies.refreshRates).toHaveBeenCalledOnce()
    expect(spies.refreshPersistence).toHaveBeenCalledOnce()
    expect(spies.broadcastAuth).toHaveBeenCalledOnce()
    expect(spies.applySpelling).toHaveBeenCalledWith('en-GB')
    expect(spies.applyRawLog).toHaveBeenCalledWith(result.settings)
  })

  it('runs no hook when the save fails, and answers with the error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    const spies = register(store)
    mkdirSync(TEMP)
    const result = setSettings(HOOKED)
    expect(result).toEqual({ ok: false, error: expect.any(String), settings: store.settings() })
    for (const spy of Object.values(spies)) {
      expect(spy).not.toHaveBeenCalled()
    }
  })

  it('stops live pre-ban in memory when the save that switched it off fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    register(store)
    const live = { enabled: true, dryRun: false, rules: [] }
    expect(setSettings({ preban: live }).ok).toBe(true)
    mkdirSync(TEMP)
    const result = setSettings({ preban: { ...live, enabled: false } })
    expect(result.ok ? '' : result.error).toContain('a restart may turn it back on')
    expect(store.settings().preban.enabled).toBe(false)
  })

  it('refuses a patch that is not an object, and answers before the store exists', () => {
    register(new ConfigStore())
    expect(setSettings('devMode')).toMatchObject({ ok: false })
    handlers.clear()
    register(undefined)
    expect(setSettings({ devMode: true })).toMatchObject({ ok: false })
  })
})

// A real engine behind the handler; the manager is a fake answering SourceManager's two emote
// questions from fixed tables: which scope a column is on, and whose a scope's emotes are.
describe('chat:getEmotes', () => {
  const TWITCH_MOSS: EmoteScope = { platform: 'twitch', channelId: '41000001' }
  const YOUTUBE_MOSS: EmoteScope = { platform: 'youtube', channelId: 'UCmossflowerAAAAAAAAAAAA' }
  const TWITCH_FERN: EmoteScope = { platform: 'twitch', channelId: '41000002' }
  const ACCOUNT: EmoteScope = { platform: 'twitch', channelId: '41000009' }
  const COLUMNS = new Map<string, EmoteScope>([
    ['twitch:mossflower', TWITCH_MOSS],
    ['youtube:@mossflower', YOUTUBE_MOSS],
    ['twitch:tidalfern', TWITCH_FERN]
  ])
  const engines: Array<InstanceType<typeof EmoteEngine>> = []

  function keyOf(scope: EmoteScope): string {
    return `${scope.platform}:${scope.channelId}`
  }

  /** The emote the faked BTTV serves for a scope, as the handler answers it. */
  function jam(scope: EmoteScope, origin: string, source: string): unknown {
    return {
      code: `jam_${scope.channelId}`,
      url: `https://cdn.betterttv.net/emote/${scope.platform}-${scope.channelId}/2x`,
      provider: 'bttv',
      animated: false,
      origin,
      source
    }
  }

  /**
   * An engine with the Moss columns linked to each other, every column's scope loaded. Given a
   * settings store, it reads the hidden 7TV sets from it as the app does; without one, none.
   */
  async function loadedEngine(
    store?: InstanceType<typeof ConfigStore>
  ): Promise<InstanceType<typeof EmoteEngine>> {
    const links = new Map([
      [keyOf(TWITCH_MOSS), [YOUTUBE_MOSS]],
      [keyOf(YOUTUBE_MOSS), [TWITCH_MOSS]]
    ])
    // A test that serves a set with an id gets a 7TV live-update socket that goes nowhere.
    const socket: EventsSocket = { send: () => {}, close: () => {}, addEventListener: () => {} }
    const engine = new EmoteEngine(() => socket, undefined, undefined, {
      linkedScopes: (scope) => links.get(keyOf(scope)) ?? [],
      hiddenSevenTvSets: () => store?.settings().hiddenSevenTvSets ?? []
    })
    engines.push(engine)
    for (const scope of COLUMNS.values()) {
      engine.ensureChannel(scope.platform, scope.channelId)
      await engine.whenChannelLoaded(scope)
    }
    return engine
  }

  function getEmotes(
    engine: InstanceType<typeof EmoteEngine>,
    names: Map<string, string | undefined>,
    columnId: unknown
  ): unknown {
    handlers.clear()
    const deps = {
      ...hooks(),
      manager: {
        emoteScope: (id: string) => COLUMNS.get(id),
        emoteSourceName: (scope: EmoteScope) => names.get(keyOf(scope))
      },
      rendererUrl: RENDERER,
      appFilePath: '/nonexistent/index.html',
      sendDebug: false,
      getConfigStore: () => undefined,
      getAuthStore: () => ({ refreshPersistence: vi.fn() }),
      getEmoteEngine: () => engine
    } as unknown as IpcDeps
    registerIpc(deps)
    const handler = handlers.get('chat:getEmotes')
    if (handler === undefined) {
      throw new Error('chat:getEmotes was not registered')
    }
    return handler({ senderFrame: { url: `${RENDERER}/` } }, columnId)
  }

  afterEach(() => {
    for (const engine of engines.splice(0)) {
      engine.dispose()
    }
  })

  it("names the channels a column's emotes come from, and lists no other streamer's", async () => {
    const engine = await loadedEngine()
    const names = new Map([
      [keyOf(TWITCH_MOSS), '#mossflower'],
      [keyOf(YOUTUBE_MOSS), 'Moss Flower'],
      [keyOf(TWITCH_FERN), '#tidalfern']
    ])

    expect(getEmotes(engine, names, 'twitch:mossflower')).toEqual({
      channel: keyOf(TWITCH_MOSS),
      sources: [
        {
          key: keyOf(TWITCH_MOSS),
          origin: 'channel',
          label: 'This channel',
          sevenTvHidden: false,
          hideKey: keyOf(TWITCH_MOSS)
        },
        {
          key: keyOf(YOUTUBE_MOSS),
          origin: 'linked',
          label: 'Moss Flower (YouTube)',
          sevenTvHidden: false,
          hideKey: keyOf(YOUTUBE_MOSS)
        },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
      ],
      emotes: [
        jam(TWITCH_MOSS, 'channel', keyOf(TWITCH_MOSS)),
        jam(YOUTUBE_MOSS, 'linked', keyOf(YOUTUBE_MOSS))
      ]
    })
    expect(getEmotes(engine, names, 'youtube:@mossflower')).toMatchObject({
      channel: keyOf(YOUTUBE_MOSS),
      sources: [
        { key: keyOf(YOUTUBE_MOSS), label: 'This channel' },
        { key: keyOf(TWITCH_MOSS), label: '#mossflower (Twitch)' },
        { key: 'global', label: 'Global' }
      ]
    })
    expect(getEmotes(engine, names, 'twitch:tidalfern')).toMatchObject({
      sources: [{ key: keyOf(TWITCH_FERN) }, { key: 'global' }],
      emotes: [jam(TWITCH_FERN, 'channel', keyOf(TWITCH_FERN))]
    })
  })

  it.each([
    ['no name', undefined],
    ['an empty name', '']
  ])('labels a linked channel with %s by its platform alone, never its id', async (_l, name) => {
    const engine = await loadedEngine()
    const names = new Map([[keyOf(YOUTUBE_MOSS), name]])

    const answer = getEmotes(engine, names, 'twitch:mossflower') as ColumnEmotes
    expect(answer.sources[1]).toEqual({
      key: keyOf(YOUTUBE_MOSS),
      origin: 'linked',
      label: 'YouTube',
      sevenTvHidden: false,
      hideKey: keyOf(YOUTUBE_MOSS)
    })
  })

  it('labels a linked source whose key has no platform prefix generically, and still answers', async () => {
    const stray = { platform: 'kick', channelId: '41000003' } as unknown as EmoteScope
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) => (keyOf(scope) === keyOf(TWITCH_MOSS) ? [stray] : [])
    })
    engines.push(engine)
    engine.ensureChannel(TWITCH_MOSS.platform, TWITCH_MOSS.channelId)
    await engine.whenChannelLoaded(TWITCH_MOSS)
    const names = new Map([[keyOf(stray), 'Stray Name']])

    expect(getEmotes(engine, names, 'twitch:mossflower')).toEqual({
      channel: keyOf(TWITCH_MOSS),
      sources: [
        {
          key: keyOf(TWITCH_MOSS),
          origin: 'channel',
          label: 'This channel',
          sevenTvHidden: false,
          hideKey: keyOf(TWITCH_MOSS)
        },
        {
          key: 'kick:41000003',
          origin: 'linked',
          label: 'Linked channel',
          sevenTvHidden: false,
          hideKey: 'kick:41000003'
        },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
      ],
      emotes: [jam(TWITCH_MOSS, 'channel', keyOf(TWITCH_MOSS))]
    })
  })

  it('lists user and global sources, none with a hide key, for a column with no scope yet', async () => {
    const engine = await loadedEngine()
    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)

    const answer = getEmotes(engine, new Map(), 'youtube:vid00000001') as ColumnEmotes
    expect(answer).toEqual({
      sources: [
        { key: 'user', origin: 'user', label: 'Your emotes', sevenTvHidden: false },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
      ],
      emotes: [jam(ACCOUNT, 'user', 'user')]
    })
    expect(answer).not.toHaveProperty('channel')
    for (const source of answer.sources) {
      expect(source).not.toHaveProperty('hideKey')
    }
    // Once the column has a channel, the account's source hides by the account's own key.
    expect(getEmotes(engine, new Map(), 'twitch:mossflower')).toMatchObject({
      sources: [
        {},
        {},
        { key: 'user', label: 'Your emotes', hideKey: keyOf(ACCOUNT) },
        { key: 'global' }
      ]
    })
  })

  it('answers the empty shape for an id that is not a string', async () => {
    const engine = await loadedEngine()
    expect(getEmotes(engine, new Map(), 42)).toEqual({ sources: [], emotes: [] })
  })

  // The settings handler, this handler and the buffered re-tokenize on one real store and one real
  // engine, wired as the app wires them. The Twitch channels also serve a 7TV set here.
  describe('with hidden 7TV sets', () => {
    const WINDOW_MS = 250
    const MOSS_COLUMN = 'twitch:mossflower'
    const MOSS_YOUTUBE_COLUMN = 'youtube:@mossflower'
    const FERN_COLUMN = 'twitch:tidalfern'
    const MOSS = keyOf(TWITCH_MOSS)
    const HIDE_MOSS: HiddenSevenTvSet = { channel: MOSS, source: MOSS }
    const SEVEN_TV = new Map([
      [MOSS, 'mossWAVE'],
      [keyOf(TWITCH_FERN), 'fernWAVE']
    ])
    /** Per test: the 7TV set a scope is served, by id and its one code; none have an id unless set. */
    const servedSets = new Map<string, { setId: string; code: string }>()

    async function wire(store: InstanceType<typeof ConfigStore>) {
      const engine = await loadedEngine(store)
      const backlog = new EventBacklog()
      const pushed: ChatEvent[] = []
      engine.onIndexChanged((changed) => {
        retokenizeColumns(changed, {
          columns: () =>
            [...COLUMNS].map(([id, scope]) => ({ id, platform: scope.platform, scope })),
          engine,
          backlog,
          push: (event) => {
            pushed.push(event)
          }
        })
      })
      handlers.clear()
      registerIpc({
        ...hooks(),
        manager: {
          emoteScope: (id: string) => COLUMNS.get(id),
          emoteSourceName: () => undefined
        },
        rendererUrl: RENDERER,
        appFilePath: '/nonexistent/index.html',
        sendDebug: false,
        getConfigStore: () => store,
        getAuthStore: () => ({ refreshPersistence: vi.fn() }),
        getEmoteEngine: () => engine
      } as unknown as IpcDeps)
      return {
        engine,
        pushed,
        /** A chat line arriving in a column: tokenized against it as it stands, then buffered. */
        say: (columnId: string, id: string, text: string): void => {
          const scope = COLUMNS.get(columnId)
          if (scope === undefined) {
            throw new Error(`${columnId} is not one of the fixture's columns`)
          }
          backlog.record({
            kind: 'message',
            channelId: columnId,
            message: {
              id,
              platform: scope.platform,
              channelId: columnId,
              timestamp: 1_700_000_000_000,
              author: {
                id: 'u-42',
                name: 'mossflower',
                displayName: 'Mossflower',
                badges: [],
                roles: { broadcaster: false, moderator: false }
              },
              fragments: engine.tokenize([{ type: 'text', text }], scope.platform, scope.channelId)
            }
          })
        },
        /** A column's buffered rows as a reader sees them: each emote as `<code>`. */
        rows: (columnId: string): string[] =>
          backlog
            .messagesFor(columnId)
            .map((row) =>
              row.fragments.map((f) => (f.type === 'emote' ? `<${f.code}>` : f.text)).join('')
            ),
        row: (columnId: string) => backlog.messagesFor(columnId)[0]
      }
    }

    function invoke(channel: string, arg: unknown): unknown {
      const handler = handlers.get(channel)
      if (handler === undefined) {
        throw new Error(`${channel} was not registered`)
      }
      return handler({ senderFrame: { url: `${RENDERER}/` } }, arg)
    }

    function emotesOf(columnId: string): ColumnEmotes {
      return invoke('chat:getEmotes', columnId) as ColumnEmotes
    }

    function codes(answer: ColumnEmotes): string[] {
      return answer.emotes.map((emote) => emote.code)
    }

    function hiddenFlags(answer: ColumnEmotes): Array<[string, boolean]> {
      return answer.sources.map((source) => [source.key, source.sevenTvHidden])
    }

    beforeEach(() => {
      vi.useFakeTimers()
      servedSets.clear()
      vi.mocked(fetchSevenTvChannel).mockImplementation((platform, channelId) => {
        const served = servedSets.get(`${platform}:${channelId}`)
        const code = served?.code ?? SEVEN_TV.get(`${platform}:${channelId}`)
        return Promise.resolve({
          setId: served?.setId,
          emotes:
            code === undefined
              ? []
              : [
                  {
                    code,
                    provider: '7tv',
                    url: `https://cdn.7tv.app/emote/${code}/2x.webp`,
                    zeroWidth: false,
                    animated: false
                  }
                ]
        })
      })
    })
    afterEach(() => {
      vi.mocked(fetchSevenTvChannel).mockImplementation(() =>
        Promise.resolve({ setId: undefined, emotes: [] })
      )
      vi.useRealTimers()
    })

    it("drops a hidden set's code from that channel's answer and marks the source, no other's", async () => {
      const store = new ConfigStore()
      await wire(store)
      // Shown: the channel's own set is listed there and, through the link, in its YouTube peer.
      expect(codes(emotesOf(MOSS_COLUMN))).toContain('mossWAVE')
      expect(hiddenFlags(emotesOf(MOSS_COLUMN))).toEqual([
        [MOSS, false],
        [keyOf(YOUTUBE_MOSS), false],
        ['global', false]
      ])

      expect(invoke('chat:setSettings', { hiddenSevenTvSets: [HIDE_MOSS] })).toMatchObject({
        ok: true
      })

      const answer = emotesOf(MOSS_COLUMN)
      expect(answer.sources[0]).toEqual({
        key: MOSS,
        origin: 'channel',
        label: 'This channel',
        sevenTvHidden: true,
        hideKey: MOSS,
        showKeys: [MOSS]
      })
      expect(hiddenFlags(answer)).toEqual([
        [MOSS, true],
        [keyOf(YOUTUBE_MOSS), false],
        ['global', false]
      ])
      // The same source's BTTV emote is still there, and so is the linked channel's.
      expect(codes(answer)).toEqual([
        `jam_${TWITCH_MOSS.channelId}`,
        `jam_${YOUTUBE_MOSS.channelId}`
      ])
      // The YouTube peer still lists the set, and an unrelated channel its own.
      const peer = emotesOf(MOSS_YOUTUBE_COLUMN)
      expect(codes(peer)).toContain('mossWAVE')
      expect(hiddenFlags(peer)).toEqual([
        [keyOf(YOUTUBE_MOSS), false],
        [MOSS, false],
        ['global', false]
      ])
      const fern = emotesOf(FERN_COLUMN)
      expect(codes(fern)).toContain('fernWAVE')
      expect(hiddenFlags(fern)).toEqual([
        [keyOf(TWITCH_FERN), false],
        ['global', false]
      ])
    })

    it('re-renders the buffered rows of that channel on a hide, and again on a show', async () => {
      const store = new ConfigStore()
      const wired = await wire(store)
      const changed = vi.spyOn(wired.engine, 'resolutionInputsChanged')
      const line = `hi mossWAVE jam_${TWITCH_MOSS.channelId}`
      wired.say(MOSS_COLUMN, 'moss-1', line)
      wired.say(MOSS_YOUTUBE_COLUMN, 'moss-yt-1', 'hi mossWAVE')
      wired.say(FERN_COLUMN, 'fern-1', 'hi fernWAVE')
      expect(wired.rows(MOSS_COLUMN)).toEqual([`hi <mossWAVE> <jam_${TWITCH_MOSS.channelId}>`])

      invoke('chat:setSettings', { hiddenSevenTvSets: [HIDE_MOSS] })
      expect(changed).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(WINDOW_MS)

      expect(wired.rows(MOSS_COLUMN)).toEqual([`hi mossWAVE <jam_${TWITCH_MOSS.channelId}>`])
      expect(wired.pushed).toEqual([
        {
          kind: 'fragments',
          channelId: MOSS_COLUMN,
          rows: [{ id: 'moss-1', fragments: wired.row(MOSS_COLUMN)?.fragments }]
        }
      ])
      expect(wired.rows(MOSS_YOUTUBE_COLUMN)).toEqual(['hi <mossWAVE>'])
      expect(wired.rows(FERN_COLUMN)).toEqual(['hi <fernWAVE>'])

      wired.pushed.length = 0
      invoke('chat:setSettings', { hiddenSevenTvSets: [] })
      vi.advanceTimersByTime(WINDOW_MS)

      expect(wired.rows(MOSS_COLUMN)).toEqual([`hi <mossWAVE> <jam_${TWITCH_MOSS.channelId}>`])
      expect(wired.pushed).toEqual([
        {
          kind: 'fragments',
          channelId: MOSS_COLUMN,
          rows: [{ id: 'moss-1', fragments: wired.row(MOSS_COLUMN)?.fragments }]
        }
      ])
      expect(codes(emotesOf(MOSS_COLUMN))).toContain('mossWAVE')
      expect(emotesOf(MOSS_COLUMN).sources[0]).toMatchObject({ key: MOSS, sevenTvHidden: false })
    })

    it('keeps the set shown, and re-renders nothing, when the hide could not be saved', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const store = new ConfigStore()
      const wired = await wire(store)
      const changed = vi.spyOn(wired.engine, 'resolutionInputsChanged')
      wired.say(MOSS_COLUMN, 'moss-1', 'hi mossWAVE')
      mkdirSync(TEMP)

      expect(invoke('chat:setSettings', { hiddenSevenTvSets: [HIDE_MOSS] })).toMatchObject({
        ok: false,
        settings: { hiddenSevenTvSets: [] }
      })

      expect(changed).not.toHaveBeenCalled()
      vi.advanceTimersByTime(WINDOW_MS)
      expect(wired.pushed).toEqual([])
      expect(wired.rows(MOSS_COLUMN)).toEqual(['hi <mossWAVE>'])
      const answer = emotesOf(MOSS_COLUMN)
      expect(codes(answer)).toContain('mossWAVE')
      expect(answer.sources[0]).toMatchObject({ key: MOSS, sevenTvHidden: false })
    })

    /** Each source's key, whether its 7TV set is hidden, and the hide key that shows it again. */
    function hideState(answer: ColumnEmotes): Array<[string, boolean, string | undefined]> {
      return answer.sources.map((source) => [source.key, source.sevenTvHidden, source.hideKey])
    }

    it('hides your emotes with your own channel set by one entry, under one header', async () => {
      const store = new ConfigStore()
      const wired = await wire(store)
      // Signed in as Moss: your emotes are the Moss account's set, which is this channel's set.
      await wired.engine.loadUserEmotes(TWITCH_MOSS.platform, TWITCH_MOSS.channelId)
      expect(hideState(emotesOf(MOSS_COLUMN))).toEqual([
        [MOSS, false, MOSS],
        [keyOf(YOUTUBE_MOSS), false, keyOf(YOUTUBE_MOSS)],
        ['user', false, MOSS],
        ['global', false, undefined]
      ])

      expect(invoke('chat:setSettings', { hiddenSevenTvSets: [HIDE_MOSS] })).toMatchObject({
        ok: true
      })

      const answer = emotesOf(MOSS_COLUMN)
      expect(hideState(answer)).toEqual([
        [MOSS, true, MOSS],
        [keyOf(YOUTUBE_MOSS), false, keyOf(YOUTUBE_MOSS)],
        ['user', true, MOSS],
        ['global', false, undefined]
      ])
      expect(codes(answer)).not.toContain('mossWAVE')
      const headers = groupEmoteSets(answer.emotes, answer.sources)
        .filter((set) => set.hidden)
        .map((set) => [set.label, set.hideKey])
      expect(headers).toEqual([['7TV · This channel', MOSS]])
    })

    it('shows a twin hidden through its shared set again by removing the entry it names', async () => {
      // Both Moss connections are served the one 7TV set of the Moss 7TV user.
      const MOSS_SET = '01HMOSSSET0000000000000000'
      servedSets.set(MOSS, { setId: MOSS_SET, code: 'mossWAVE' })
      servedSets.set(keyOf(YOUTUBE_MOSS), { setId: MOSS_SET, code: 'mossWAVE' })
      const store = new ConfigStore()
      const wired = await wire(store)
      wired.say(MOSS_COLUMN, 'moss-1', 'hi mossWAVE')
      invoke('chat:setSettings', { hiddenSevenTvSets: [HIDE_MOSS] })
      vi.advanceTimersByTime(WINDOW_MS)

      const hidden = emotesOf(MOSS_COLUMN)
      expect(codes(hidden)).not.toContain('mossWAVE')
      expect(wired.rows(MOSS_COLUMN)).toEqual(['hi mossWAVE'])
      const twin = hidden.sources.find((source) => source.key === keyOf(YOUTUBE_MOSS))
      // The twin's own account is not stored: showing it removes the entry of the account that is.
      expect(twin).toMatchObject({ sevenTvHidden: true, showKeys: [MOSS] })

      const entries = (twin?.showKeys ?? []).map((source) => ({ channel: MOSS, source }))
      const shown = toggleHiddenSet(store.settings().hiddenSevenTvSets, entries)
      expect(invoke('chat:setSettings', { hiddenSevenTvSets: shown })).toMatchObject({
        ok: true,
        settings: { hiddenSevenTvSets: [] }
      })
      vi.advanceTimersByTime(WINDOW_MS)

      const answer = emotesOf(MOSS_COLUMN)
      expect(hideState(answer)).toEqual([
        [MOSS, false, MOSS],
        [keyOf(YOUTUBE_MOSS), false, keyOf(YOUTUBE_MOSS)],
        ['global', false, undefined]
      ])
      expect(codes(answer)).toContain('mossWAVE')
      expect(wired.rows(MOSS_COLUMN)).toEqual(['hi <mossWAVE>'])
    })

    it('shows a set that two stored entries hide by one header, whose keys remove both', async () => {
      // Both Moss connections are served the one 7TV set, and each account is stored as hidden.
      const MOSS_SET = '01HMOSSSET0000000000000000'
      const MOSS_YOUTUBE = keyOf(YOUTUBE_MOSS)
      servedSets.set(MOSS, { setId: MOSS_SET, code: 'mossWAVE' })
      servedSets.set(MOSS_YOUTUBE, { setId: MOSS_SET, code: 'mossWAVE' })
      const store = new ConfigStore()
      const wired = await wire(store)
      wired.say(MOSS_COLUMN, 'moss-1', 'hi mossWAVE')
      // A third entry, for another channel, is not this column's to remove.
      const elsewhere: HiddenSevenTvSet = { channel: keyOf(TWITCH_FERN), source: MOSS }
      invoke('chat:setSettings', {
        hiddenSevenTvSets: [{ channel: MOSS, source: MOSS_YOUTUBE }, elsewhere, HIDE_MOSS]
      })
      vi.advanceTimersByTime(WINDOW_MS)

      const hidden = emotesOf(MOSS_COLUMN)
      expect(codes(hidden)).not.toContain('mossWAVE')
      expect(wired.rows(MOSS_COLUMN)).toEqual(['hi mossWAVE'])
      const headers = groupEmoteSets(hidden.emotes, hidden.sources).filter((set) => set.hidden)
      expect(headers.map((set) => [set.label, set.showKeys])).toEqual([
        ['7TV · This channel', [MOSS, MOSS_YOUTUBE]]
      ])

      const entries = (headers[0]?.showKeys ?? []).map((source) => ({ channel: MOSS, source }))
      const shown = toggleHiddenSet(store.settings().hiddenSevenTvSets, entries)
      expect(invoke('chat:setSettings', { hiddenSevenTvSets: shown })).toMatchObject({
        ok: true,
        settings: { hiddenSevenTvSets: [elsewhere] }
      })
      vi.advanceTimersByTime(WINDOW_MS)

      const answer = emotesOf(MOSS_COLUMN)
      expect(hideState(answer)).toEqual([
        [MOSS, false, MOSS],
        [MOSS_YOUTUBE, false, MOSS_YOUTUBE],
        ['global', false, undefined]
      ])
      expect(codes(answer)).toContain('mossWAVE')
      expect(wired.rows(MOSS_COLUMN)).toEqual(['hi <mossWAVE>'])
    })
  })
})

/** A column whose emote scope, streamer key and creator name a test sets directly. */
class ScopedSource extends BaseChatSource {
  constructor(
    readonly id: string,
    readonly platform: Platform,
    readonly options: { scope?: EmoteScope; key: string; creatorName?: string }
  ) {
    super()
  }

  emoteScope(): EmoteScope | undefined {
    return this.options.scope
  }

  streamerKey(): string {
    return this.options.key
  }

  creator(): { channelId: string; name: string } | undefined {
    const { scope, creatorName } = this.options
    return scope === undefined || creatorName === undefined
      ? undefined
      : { channelId: scope.channelId, name: creatorName }
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

// The settings handler, the link menu, `chat:getEmotes` and the buffered re-tokenize on one real
// store, one real SourceManager and one real engine, wired as the app wires them. Moss and Fern are
// different streamers, so nothing links them until the user does.
describe('emote links', () => {
  const WINDOW_MS = 250
  const MOSS_COLUMN = 'twitch:mossflower'
  const FERN_COLUMN = 'youtube:@tidalfern'
  const UNRESOLVED_COLUMN = 'youtube:vid00000001'
  const TWITCH_MOSS: EmoteScope = { platform: 'twitch', channelId: '41000001' }
  const YOUTUBE_FERN: EmoteScope = { platform: 'youtube', channelId: 'UCtidalfernAAAAAAAAAAAAA' }
  const MOSS = `twitch:${TWITCH_MOSS.channelId}`
  const FERN = `youtube:${YOUTUBE_FERN.channelId}`
  const LINK = { a: MOSS, b: FERN }
  const FERN_JAM = `jam_${YOUTUBE_FERN.channelId}`
  const engines: Array<InstanceType<typeof EmoteEngine>> = []

  /** Wires the Moss, Fern and unresolved columns, plus `extra` columns a test opens beside them. */
  async function wire(store: InstanceType<typeof ConfigStore>, extra: ScopedSource[] = []) {
    const manager = new SourceManager(() => {})
    const sources = [
      new ScopedSource(MOSS_COLUMN, 'twitch', { scope: TWITCH_MOSS, key: 'mossflower' }),
      new ScopedSource(FERN_COLUMN, 'youtube', {
        scope: YOUTUBE_FERN,
        key: 'tidalfern',
        creatorName: 'Tidal Fern'
      }),
      new ScopedSource(UNRESOLVED_COLUMN, 'youtube', { key: 'mossflower' }),
      ...extra
    ]
    for (const source of sources) {
      await manager.add(source, source.id)
    }
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) => manager.linkedEmoteScopes(scope, store.settings().emoteLinks),
      hiddenSevenTvSets: () => store.settings().hiddenSevenTvSets
    })
    engines.push(engine)
    for (const scope of [TWITCH_MOSS, YOUTUBE_FERN]) {
      engine.ensureChannel(scope.platform, scope.channelId)
      await engine.whenChannelLoaded(scope)
    }
    const backlog = new EventBacklog()
    const pushed: ChatEvent[] = []
    engine.onIndexChanged((changed) => {
      retokenizeColumns(changed, {
        columns: () =>
          sources.map((source) => ({
            id: source.id,
            platform: source.platform,
            scope: manager.emoteScope(source.id)
          })),
        engine,
        backlog,
        push: (event) => {
          pushed.push(event)
        }
      })
    })
    handlers.clear()
    registerIpc({
      ...hooks(),
      manager,
      rendererUrl: RENDERER,
      appFilePath: '/nonexistent/index.html',
      sendDebug: false,
      getConfigStore: () => store,
      getAuthStore: () => ({ refreshPersistence: vi.fn() }),
      getEmoteEngine: () => engine
    } as unknown as IpcDeps)
    return {
      engine,
      pushed,
      /** A chat line arriving in the Moss column: tokenized as it stands, then buffered. */
      say: (id: string, text: string): void => {
        backlog.record({
          kind: 'message',
          channelId: MOSS_COLUMN,
          message: {
            id,
            platform: 'twitch',
            channelId: MOSS_COLUMN,
            timestamp: 1_700_000_000_000,
            author: {
              id: 'u-42',
              name: 'mossflower',
              displayName: 'Mossflower',
              badges: [],
              roles: { broadcaster: false, moderator: false }
            },
            fragments: engine.tokenize([{ type: 'text', text }], 'twitch', TWITCH_MOSS.channelId)
          }
        })
      },
      /** The Moss column's buffered rows as a reader sees them: each emote as `<code>`. */
      rows: (): string[] =>
        backlog
          .messagesFor(MOSS_COLUMN)
          .map((row) =>
            row.fragments.map((f) => (f.type === 'emote' ? `<${f.code}>` : f.text)).join('')
          )
    }
  }

  function invoke(channel: string, arg: unknown): unknown {
    const handler = handlers.get(channel)
    if (handler === undefined) {
      throw new Error(`${channel} was not registered`)
    }
    return handler({ senderFrame: { url: `${RENDERER}/` } }, arg)
  }

  function sourceKeys(columnId: string): string[] {
    return (invoke('chat:getEmotes', columnId) as ColumnEmotes).sources.map((source) => source.key)
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    for (const engine of engines.splice(0)) {
      engine.dispose()
    }
    vi.useRealTimers()
  })

  it("renders a linked channel's emotes in the buffered rows after linking, and text after unlinking", async () => {
    const store = new ConfigStore()
    const wired = await wire(store)
    const changed = vi.spyOn(wired.engine, 'resolutionInputsChanged')
    wired.say('moss-1', `hi ${FERN_JAM}`)
    expect(wired.rows()).toEqual([`hi ${FERN_JAM}`])
    expect(sourceKeys(MOSS_COLUMN)).toEqual([MOSS, 'global'])

    // Stored reversed: the store orders the pair.
    expect(invoke('chat:setSettings', { emoteLinks: [{ a: FERN, b: MOSS }] })).toMatchObject({
      ok: true,
      settings: { emoteLinks: [LINK] }
    })
    expect(changed).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(WINDOW_MS)

    expect(wired.rows()).toEqual([`hi <${FERN_JAM}>`])
    expect(wired.pushed).toMatchObject([{ kind: 'fragments', channelId: MOSS_COLUMN }])
    expect(sourceKeys(MOSS_COLUMN)).toEqual([MOSS, FERN, 'global'])
    expect(sourceKeys(FERN_COLUMN)).toEqual([FERN, MOSS, 'global'])

    wired.pushed.length = 0
    invoke('chat:setSettings', { emoteLinks: [] })
    expect(changed).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(WINDOW_MS)

    expect(wired.rows()).toEqual([`hi ${FERN_JAM}`])
    expect(wired.pushed).toMatchObject([{ kind: 'fragments', channelId: MOSS_COLUMN }])
    expect(sourceKeys(MOSS_COLUMN)).toEqual([MOSS, 'global'])
  })

  it('links nothing, and re-renders nothing, when the link could not be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    const wired = await wire(store)
    const changed = vi.spyOn(wired.engine, 'resolutionInputsChanged')
    wired.say('moss-1', `hi ${FERN_JAM}`)
    mkdirSync(TEMP)

    expect(invoke('chat:setSettings', { emoteLinks: [LINK] })).toMatchObject({
      ok: false,
      settings: { emoteLinks: [] }
    })

    expect(changed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(WINDOW_MS)
    expect(wired.pushed).toEqual([])
    expect(wired.rows()).toEqual([`hi ${FERN_JAM}`])
    expect(sourceKeys(MOSS_COLUMN)).toEqual([MOSS, 'global'])
    expect(invoke('chat:getEmoteLinkMenu', MOSS_COLUMN)).toMatchObject({
      targets: [{ scope: FERN, link: 'none' }]
    })
  })

  it("offers the other platform's open channels, labelled, marked by the stored links", async () => {
    const store = new ConfigStore()
    await wire(store)
    // The unresolved YouTube column waits on the Twitch side; nothing waits on the YouTube side.
    expect(invoke('chat:getEmoteLinkMenu', MOSS_COLUMN)).toEqual({
      scope: MOSS,
      targets: [{ scope: FERN, label: 'Tidal Fern (YouTube)', link: 'none' }],
      waiting: 1
    })

    store.setSettings({ emoteLinks: [LINK] })

    expect(invoke('chat:getEmoteLinkMenu', MOSS_COLUMN)).toEqual({
      scope: MOSS,
      targets: [{ scope: FERN, label: 'Tidal Fern (YouTube)', link: 'manual' }],
      waiting: 1
    })
    expect(invoke('chat:getEmoteLinkMenu', FERN_COLUMN)).toEqual({
      scope: FERN,
      targets: [{ scope: MOSS, label: `${MOSS_COLUMN} (Twitch)`, link: 'manual' }],
      waiting: 0
    })
  })

  it.each<[string, unknown, number]>([
    ['an id that is not a string', 42, 0],
    ['an unknown column', 'twitch:nobody', 0],
    // Its Twitch column waits for this column's own channel.
    ['a column whose scope is unresolved', UNRESOLVED_COLUMN, 1]
  ])('answers no scope for %s, and saves nothing', async (_label, columnId, waiting) => {
    const store = new ConfigStore()
    store.setSettings({ emoteLinks: [LINK] })
    const wired = await wire(store)
    const changed = vi.spyOn(wired.engine, 'resolutionInputsChanged')
    const save = vi.spyOn(store, 'setSettings')

    expect(invoke('chat:getEmoteLinkMenu', columnId)).toEqual({ targets: [], waiting })
    expect(save).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('tells apart channels whose labels collide, and leaves the others as they are', async () => {
    const clips: EmoteScope = { platform: 'youtube', channelId: 'UCmossclipsAAAAAAAAAAAAA' }
    const vods: EmoteScope = { platform: 'youtube', channelId: 'UCmossvodsAAAAAAAAAAAAAA' }
    const otherMoss: EmoteScope = { platform: 'twitch', channelId: '41000009' }
    await wire(new ConfigStore(), [
      // A handle column, and a stream column with no handle: both creators are named "Moss".
      new ScopedSource('youtube:@mossclips', 'youtube', {
        scope: clips,
        key: 'mossclips',
        creatorName: 'Moss'
      }),
      new ScopedSource('youtube:vid00000002', 'youtube', {
        scope: vods,
        key: 'mossvods',
        creatorName: 'Moss'
      }),
      // A second Twitch channel named like the first.
      new ScopedSource('twitch:mossflowertwo', 'twitch', {
        scope: otherMoss,
        key: 'mossflowertwo',
        creatorName: MOSS_COLUMN
      })
    ])

    expect((invoke('chat:getEmoteLinkMenu', MOSS_COLUMN) as EmoteLinkMenu).targets).toEqual([
      {
        scope: `youtube:${clips.channelId}`,
        label: 'Moss (YouTube, @mossclips)',
        link: 'none'
      },
      {
        scope: `youtube:${vods.channelId}`,
        label: `Moss (YouTube, ${vods.channelId})`,
        link: 'none'
      },
      { scope: FERN, label: 'Tidal Fern (YouTube)', link: 'none' }
    ])
    expect((invoke('chat:getEmoteLinkMenu', FERN_COLUMN) as EmoteLinkMenu).targets).toEqual([
      { scope: MOSS, label: `${MOSS_COLUMN} (Twitch, mossflower)`, link: 'none' },
      {
        scope: `twitch:${otherMoss.channelId}`,
        label: `${MOSS_COLUMN} (Twitch, mossflowertwo)`,
        link: 'none'
      }
    ])
  })
})

describe('chat:getMessageActions', () => {
  function registerWithMenu(actions: unknown): void {
    handlers.clear()
    const deps = {
      ...hooks(),
      manager: { getMessageActions: vi.fn().mockResolvedValue(actions) },
      rendererUrl: RENDERER,
      appFilePath: '/nonexistent/index.html',
      sendDebug: false,
      getConfigStore: () => undefined,
      getAuthStore: () => ({ refreshPersistence: vi.fn() }),
      getEmoteEngine: () => ({ applyProviderSettings: vi.fn() })
    } as unknown as IpcDeps
    registerIpc(deps)
  }

  function getMessageActions(): unknown {
    const handler = handlers.get('chat:getMessageActions')
    if (handler === undefined) {
      throw new Error('chat:getMessageActions was not registered')
    }
    return handler({ senderFrame: { url: `${RENDERER}/` } }, 'youtube:chan', 'tok')
  }

  it('gives the menu an empty list when the actions could not be read', async () => {
    registerWithMenu(undefined)
    await expect(getMessageActions()).resolves.toEqual([])
  })

  it('passes a menu that was read through unchanged', async () => {
    const actions = [{ id: 'ban', label: 'Ban user', destructive: true }]
    registerWithMenu(actions)
    await expect(getMessageActions()).resolves.toEqual(actions)
  })
})

describe('chat:clearAuthorFlags', () => {
  function clear(...args: unknown[]): { result: unknown; clearAuthorFlags: unknown } {
    handlers.clear()
    const clearAuthorFlags = vi.fn()
    registerIpc({
      ...hooks(),
      manager: { has: (id: string) => id === 'youtube:open' },
      rendererUrl: RENDERER,
      appFilePath: '/nonexistent/index.html',
      sendDebug: false,
      getConfigStore: () => undefined,
      clearAuthorFlags
    } as unknown as IpcDeps)
    const result = handlers.get('chat:clearAuthorFlags')?.(
      { senderFrame: { url: `${RENDERER}/` } },
      ...args
    )
    return { result, clearAuthorFlags }
  }

  it('clears one author in an open chat', () => {
    const { result, clearAuthorFlags } = clear('youtube:open', 'UCa1B2c3D4e5F6g7H8i9J0kL')
    expect(result).toEqual({ ok: true })
    expect(clearAuthorFlags).toHaveBeenCalledExactlyOnceWith(
      'youtube:open',
      'UCa1B2c3D4e5F6g7H8i9J0kL'
    )
  })

  it.each([
    ['a closed chat', ['youtube:closed', 'UCa1B2c3D4e5F6g7H8i9J0kL']],
    ['no author', ['youtube:open', '']],
    ['a malformed author', ['youtube:open', { id: 'UCa1B2c3D4e5F6g7H8i9J0kL' }]],
    ['nothing', []]
  ])('refuses %s, saying why', (_name, args) => {
    const { result, clearAuthorFlags } = clear(...args)
    expect(result).toEqual({ ok: false, error: expect.any(String) })
    expect(clearAuthorFlags).not.toHaveBeenCalled()
  })
})

// Opening or closing a column takes effect at once; a channel list that couldn't be saved comes
// back as a warning on the result, which the renderer shows until dismissed.
describe('channel handlers', () => {
  const WARNING =
    "Couldn't write the settings file (ENOSPC): somechannel will be back after a restart."

  function registerWith(service: ChannelService | undefined): void {
    handlers.clear()
    const deps = {
      ...hooks(),
      manager: {},
      rendererUrl: RENDERER,
      appFilePath: '/nonexistent/index.html',
      sendDebug: false,
      getConfigStore: () => undefined,
      getAuthStore: () => ({ refreshPersistence: vi.fn() }),
      getEmoteEngine: () => ({ applyProviderSettings: vi.fn() }),
      getChannelService: () => service
    } as unknown as IpcDeps
    registerIpc(deps)
  }

  function invoke(channel: string, ...args: unknown[]): unknown {
    const handler = handlers.get(channel)
    if (handler === undefined) {
      throw new Error(`${channel} was not registered`)
    }
    return handler({ senderFrame: { url: `${RENDERER}/` } }, ...args)
  }

  function service(results: Partial<ChannelService>): ChannelService {
    return {
      add: vi.fn(() => Promise.resolve({ ok: true as const })),
      addYouTubeStreams: vi.fn(() =>
        Promise.resolve({ ok: true as const, added: 0, total: 0, channelIds: [] })
      ),
      remove: vi.fn(() => Promise.resolve({ ok: true as const })),
      ...results
    }
  }

  it('answers a removal with its result, the warning included', async () => {
    const remove = vi.fn(() => Promise.resolve({ ok: true as const, warning: WARNING }))
    registerWith(service({ remove }))
    await expect(invoke('chat:removeChannel', 'twitch:somechannel')).resolves.toEqual({
      ok: true,
      warning: WARNING
    })
    expect(remove).toHaveBeenCalledWith('twitch:somechannel')
  })

  it('answers a removal that was saved with a plain success', async () => {
    registerWith(service({}))
    await expect(invoke('chat:removeChannel', 'twitch:somechannel')).resolves.toEqual({
      ok: true
    })
  })

  it('refuses a removal with no channel id, or before the app is ready', async () => {
    const remove = vi.fn(() => Promise.resolve({ ok: true as const }))
    registerWith(service({ remove }))
    await expect(invoke('chat:removeChannel', 42)).resolves.toEqual({
      ok: false,
      error: 'Invalid channel request'
    })
    expect(remove).not.toHaveBeenCalled()
    registerWith(undefined)
    await expect(invoke('chat:removeChannel', 'twitch:somechannel')).resolves.toEqual({
      ok: false,
      error: 'Not ready yet'
    })
  })

  it('passes an add warning, and the streams warning with its counts, to the renderer', async () => {
    const added = { ok: true as const, warning: WARNING }
    const streams = {
      ok: true as const,
      added: 2,
      total: 3,
      channelIds: ['youtube:AbCdEfGhIjK', 'youtube:LmNoPqRsTuV'],
      warning: WARNING
    }
    registerWith(
      service({
        add: vi.fn(() => Promise.resolve(added)),
        addYouTubeStreams: vi.fn(() => Promise.resolve(streams))
      })
    )
    await expect(invoke('chat:addChannel', 'twitch', 'somechannel')).resolves.toEqual(added)
    await expect(invoke('chat:addYouTubeStreams', '@somechannel')).resolves.toEqual(streams)
  })
})
