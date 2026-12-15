import { mkdirSync, rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ColumnEmotes, SettingsSaveResult } from '@shared/model'
import type { ColumnEmoteList } from '@main/emotes/EmoteEngine'

// Characterization of the emote IPC surface as it is before emote scoping: what `chat:getEmotes`
// answers, and when a settings save tells the emote engine to re-apply its provider toggles.
//
// Settings saves run against a real ConfigStore in a temp folder; only Electron is mocked (its
// `ipcMain` records the handlers so a test can invoke them as the renderer would). The emote
// engine is a fake that records what it is asked for.
const { userData, handlers } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return {
    userData: `${tmpdir()}/pogchatter-ipc-emotes-char-${process.pid}`,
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

const { ConfigStore } = await import('@main/ConfigStore')
const { registerIpc } = await import('@main/ipc')
const { SourceManager } = await import('@main/SourceManager')
type IpcDeps = Parameters<typeof registerIpc>[0]

const RENDERER = 'http://localhost:5173'
const COLUMN = 'twitch:somechannel'
const SCOPE = { platform: 'twitch' as const, channelId: '123456789' }

// Changed when listed emotes gained a source tag: `chat:getEmotes` answers `ColumnEmotes`
// ({ channel?, sources, emotes }) where it answered a bare list, each emote tagged with its origin
// and source key in place of the scope tag; the engine's `list` answers `{ emotes, sources }`. The
// `library` tag is gone: its emote below is now a linked channel's. Labels come from the manager's
// `emoteSourceName`, which the fake manager now answers like SourceManager does.
const LINKED_KEY = 'youtube:UCmossflowerAAAAAAAAAAAA'
/** The signed-in account, whose scope key the account's source hides by. */
const ACCOUNT_KEY = 'twitch:987654321'
const GLOBAL_EMOTE = {
  code: 'GlobalEmote',
  provider: 'twitch',
  url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
  zeroWidth: false,
  animated: false,
  origin: 'global',
  source: 'global'
} as const

/** What the engine lists for the column: every origin, with the fields the IPC answer leaves out. */
const LISTED: ColumnEmoteList = {
  emotes: [
    {
      code: 'ChannelEmote',
      provider: '7tv',
      url: 'https://cdn.7tv.app/emote/01ABCDEFGHJKMNPQRSTVWXYZ00/2x.webp',
      zeroWidth: true,
      animated: true,
      origin: 'channel',
      source: 'twitch:123456789'
    },
    {
      code: 'LibraryEmote',
      provider: 'bttv',
      url: 'https://cdn.betterttv.net/emote/5f1b0186cf6d2144653d2970/2x',
      zeroWidth: false,
      animated: false,
      origin: 'linked',
      source: LINKED_KEY
    },
    GLOBAL_EMOTE
  ],
  sources: [
    {
      key: 'twitch:123456789',
      origin: 'channel',
      sevenTvHidden: false,
      hideKey: 'twitch:123456789'
    },
    { key: LINKED_KEY, origin: 'linked', sevenTvHidden: false, hideKey: LINKED_KEY },
    { key: 'user', origin: 'user', sevenTvHidden: false, hideKey: ACCOUNT_KEY },
    { key: 'global', origin: 'global', sevenTvHidden: false }
  ]
}

/** What the engine lists with no scope: only the sources every column has. */
const LISTED_UNSCOPED: ColumnEmoteList = {
  emotes: [GLOBAL_EMOTE],
  sources: [
    { key: 'user', origin: 'user', sevenTvHidden: false },
    { key: 'global', origin: 'global', sevenTvHidden: false }
  ]
}

// Changed: each source's `hideable` flag became the engine's `hideKey`, passed through as listed,
// and absent where the engine lists none.
const ANSWERED: ColumnEmotes = {
  channel: 'twitch:123456789',
  sources: [
    {
      key: 'twitch:123456789',
      origin: 'channel',
      label: 'This channel',
      sevenTvHidden: false,
      hideKey: 'twitch:123456789'
    },
    {
      key: LINKED_KEY,
      origin: 'linked',
      label: 'Moss Flower (YouTube)',
      sevenTvHidden: false,
      hideKey: LINKED_KEY
    },
    {
      key: 'user',
      origin: 'user',
      label: 'Your emotes',
      sevenTvHidden: false,
      hideKey: ACCOUNT_KEY
    },
    { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
  ],
  emotes: [
    {
      code: 'ChannelEmote',
      url: 'https://cdn.7tv.app/emote/01ABCDEFGHJKMNPQRSTVWXYZ00/2x.webp',
      provider: '7tv',
      animated: true,
      origin: 'channel',
      source: 'twitch:123456789'
    },
    {
      code: 'LibraryEmote',
      url: 'https://cdn.betterttv.net/emote/5f1b0186cf6d2144653d2970/2x',
      provider: 'bttv',
      animated: false,
      origin: 'linked',
      source: LINKED_KEY
    },
    {
      code: 'GlobalEmote',
      url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
      provider: 'twitch',
      animated: false,
      origin: 'global',
      source: 'global'
    }
  ]
}

/**
 * With no scope there is no channel, so nothing is hideable. Changed: `hideable: false` became an
 * absent `hideKey`.
 */
const ANSWERED_UNSCOPED: ColumnEmotes = {
  sources: [
    { key: 'user', origin: 'user', label: 'Your emotes', sevenTvHidden: false },
    { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
  ],
  emotes: [
    {
      code: 'GlobalEmote',
      url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
      provider: 'twitch',
      animated: false,
      origin: 'global',
      source: 'global'
    }
  ]
}

const EMPTY: ColumnEmotes = { sources: [], emotes: [] }

function fakeEngine() {
  return {
    list: vi.fn((scope?: unknown) => (scope === undefined ? LISTED_UNSCOPED : LISTED)),
    applyProviderSettings: vi.fn(() => Promise.resolve())
  }
}

function fakeManager() {
  return {
    emoteScope: vi.fn((id: string) => (id === COLUMN ? SCOPE : undefined)),
    emoteSourceName: vi.fn((scope: { platform: string; channelId: string }) =>
      `${scope.platform}:${scope.channelId}` === LINKED_KEY ? 'Moss Flower' : undefined
    )
  }
}

interface Setup {
  manager?: unknown
  engine?: ReturnType<typeof fakeEngine> | undefined
  store?: InstanceType<typeof ConfigStore> | undefined
}

function register({ manager = {}, engine, store }: Setup): void {
  handlers.clear()
  const deps = {
    applyChatLog: vi.fn(),
    applyKeepAwake: vi.fn(),
    applyAccountAge: vi.fn(),
    applySpelling: vi.fn(),
    applyRawLog: vi.fn(),
    broadcastBaseCurrency: vi.fn(),
    refreshRates: vi.fn(),
    broadcastAuth: vi.fn(),
    manager,
    rendererUrl: RENDERER,
    appFilePath: '/nonexistent/index.html',
    sendDebug: false,
    getConfigStore: () => store,
    getAuthStore: () => ({ refreshPersistence: vi.fn() }),
    getEmoteEngine: () => engine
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

beforeEach(() => {
  handlers.clear()
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('chat:getEmotes', () => {
  it.each([
    ['a number', 42],
    ['undefined', undefined],
    ['null', null],
    ['an object', { id: COLUMN }]
  ])('answers an empty list for an id that is %s, asking nothing', (_label, id) => {
    const engine = fakeEngine()
    const manager = fakeManager()
    register({ manager, engine })
    // Changed with source tags: the empty answer is the empty ColumnEmotes, where it was [].
    expect(invoke('chat:getEmotes', id)).toEqual(EMPTY)
    expect(manager.emoteScope).not.toHaveBeenCalled()
    expect(engine.list).not.toHaveBeenCalled()
  })

  it('answers an empty list when there is no emote engine yet', () => {
    const manager = fakeManager()
    register({ manager, engine: undefined })
    // Changed with source tags: the empty answer is the empty ColumnEmotes, where it was [].
    expect(invoke('chat:getEmotes', COLUMN)).toEqual(EMPTY)
    expect(manager.emoteScope).not.toHaveBeenCalled()
  })

  it("lists the column's emote scope, answering each emote's six fields in order", () => {
    const engine = fakeEngine()
    const manager = fakeManager()
    register({ manager, engine })
    // Changed with source tags: the answer is ColumnEmotes, with labelled sources and tagged
    // emotes.
    expect(invoke('chat:getEmotes', COLUMN)).toEqual(ANSWERED)
    expect(manager.emoteScope).toHaveBeenCalledExactlyOnceWith(COLUMN)
    expect(engine.list).toHaveBeenCalledExactlyOnceWith(SCOPE)
  })

  it.each([
    ['a column that is not open', 'twitch:nosuchchannel'],
    ['an empty id', '']
  ])('lists with no scope for %s, answering the same shape', (_label, id) => {
    const engine = fakeEngine()
    register({ manager: new SourceManager(() => {}), engine })
    // Changed with source tags: with no scope the answer has no channel and nothing hideable.
    expect(invoke('chat:getEmotes', id)).toEqual(ANSWERED_UNSCOPED)
    expect(engine.list).toHaveBeenCalledExactlyOnceWith(undefined)
  })
})

describe('emote provider settings applied on save', () => {
  function save(patch: unknown): SettingsSaveResult {
    return invoke('chat:setSettings', patch) as SettingsSaveResult
  }

  it('tells the engine once when the patch carries emoteProviders', () => {
    const engine = fakeEngine()
    register({ engine, store: new ConfigStore() })
    expect(save({ emoteProviders: { sevenTv: false, bttv: true, ffz: true } }).ok).toBe(true)
    expect(engine.applyProviderSettings).toHaveBeenCalledOnce()
  })

  it.each([
    ['a string', 'off'],
    ['null', null],
    ['undefined', undefined]
  ])(
    'tells the engine when the patch carries emoteProviders as %s, which is not saved',
    (_label, value) => {
      const engine = fakeEngine()
      const store = new ConfigStore()
      register({ engine, store })
      expect(save({ emoteProviders: value }).ok).toBe(true)
      expect(engine.applyProviderSettings).toHaveBeenCalledOnce()
      expect(store.settings().emoteProviders).toEqual({ sevenTv: true, bttv: true, ffz: true })
    }
  )

  it.each([
    ['another setting', { devMode: true }],
    ['the other feature settings', { accountAge: { enabled: true, underDays: 3 } }],
    ['nothing', {}]
  ])('leaves the engine alone when the patch carries %s', (_label, patch) => {
    const engine = fakeEngine()
    register({ engine, store: new ConfigStore() })
    expect(save(patch).ok).toBe(true)
    expect(engine.applyProviderSettings).not.toHaveBeenCalled()
  })

  it('saves emoteProviders when there is no emote engine to tell', () => {
    const store = new ConfigStore()
    register({ engine: undefined, store })
    const toggles = { sevenTv: false, bttv: false, ffz: true }
    expect(save({ emoteProviders: toggles }).ok).toBe(true)
    expect(store.settings().emoteProviders).toEqual(toggles)
  })
})
