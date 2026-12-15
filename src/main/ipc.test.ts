import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, ColumnEmotes, SettingsSaveResult } from '@shared/model'
import type { ChannelService } from '@main/ipc'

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

beforeEach(() => {
  handlers.clear()
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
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

  /** An engine with the Moss columns linked to each other, every column's scope loaded. */
  async function loadedEngine(): Promise<InstanceType<typeof EmoteEngine>> {
    const links = new Map([
      [keyOf(TWITCH_MOSS), [YOUTUBE_MOSS]],
      [keyOf(YOUTUBE_MOSS), [TWITCH_MOSS]]
    ])
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) => links.get(keyOf(scope)) ?? []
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
          hideable: true
        },
        {
          key: keyOf(YOUTUBE_MOSS),
          origin: 'linked',
          label: 'Moss Flower (YouTube)',
          sevenTvHidden: false,
          hideable: true
        },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false, hideable: false }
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
      hideable: true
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
          hideable: true
        },
        {
          key: 'kick:41000003',
          origin: 'linked',
          label: 'Linked channel',
          sevenTvHidden: false,
          hideable: true
        },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false, hideable: false }
      ],
      emotes: [jam(TWITCH_MOSS, 'channel', keyOf(TWITCH_MOSS))]
    })
  })

  it('lists user and global sources, none hideable, for a column with no scope yet', async () => {
    const engine = await loadedEngine()
    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)

    const answer = getEmotes(engine, new Map(), 'youtube:vid00000001')
    expect(answer).toEqual({
      sources: [
        {
          key: 'user',
          origin: 'user',
          label: 'Your emotes',
          sevenTvHidden: false,
          hideable: false
        },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false, hideable: false }
      ],
      emotes: [jam(ACCOUNT, 'user', 'user')]
    })
    expect(answer).not.toHaveProperty('channel')
    // The account's source is hideable once the column has a channel.
    expect(getEmotes(engine, new Map(), 'twitch:mossflower')).toMatchObject({
      sources: [{}, {}, { key: 'user', label: 'Your emotes', hideable: true }, { key: 'global' }]
    })
  })

  it('answers the empty shape for an id that is not a string', async () => {
    const engine = await loadedEngine()
    expect(getEmotes(engine, new Map(), 42)).toEqual({ sources: [], emotes: [] })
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
