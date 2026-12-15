import { mkdirSync, rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelEmote, SettingsSaveResult } from '@shared/model'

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

/** What the engine lists: every scope tag, with the fields the IPC answer leaves out. */
const LISTED = [
  {
    code: 'ChannelEmote',
    provider: '7tv',
    url: 'https://cdn.7tv.app/emote/01ABCDEFGHJKMNPQRSTVWXYZ00/2x.webp',
    zeroWidth: true,
    animated: true,
    scope: 'channel'
  },
  {
    code: 'LibraryEmote',
    provider: 'bttv',
    url: 'https://cdn.betterttv.net/emote/5f1b0186cf6d2144653d2970/2x',
    zeroWidth: false,
    animated: false,
    scope: 'library'
  },
  {
    code: 'GlobalEmote',
    provider: 'twitch',
    url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
    zeroWidth: false,
    animated: false,
    scope: 'global'
  }
]

const ANSWERED: ChannelEmote[] = [
  {
    code: 'ChannelEmote',
    url: 'https://cdn.7tv.app/emote/01ABCDEFGHJKMNPQRSTVWXYZ00/2x.webp',
    provider: '7tv',
    animated: true,
    scope: 'channel'
  },
  {
    code: 'LibraryEmote',
    url: 'https://cdn.betterttv.net/emote/5f1b0186cf6d2144653d2970/2x',
    provider: 'bttv',
    animated: false,
    scope: 'library'
  },
  {
    code: 'GlobalEmote',
    url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
    provider: 'twitch',
    animated: false,
    scope: 'global'
  }
]

function fakeEngine() {
  return {
    list: vi.fn((_scope?: unknown) => LISTED),
    applyProviderSettings: vi.fn(() => Promise.resolve())
  }
}

function fakeManager() {
  return { emoteScope: vi.fn((id: string) => (id === COLUMN ? SCOPE : undefined)) }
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
    expect(invoke('chat:getEmotes', id)).toEqual([])
    expect(manager.emoteScope).not.toHaveBeenCalled()
    expect(engine.list).not.toHaveBeenCalled()
  })

  it('answers an empty list when there is no emote engine yet', () => {
    const manager = fakeManager()
    register({ manager, engine: undefined })
    expect(invoke('chat:getEmotes', COLUMN)).toEqual([])
    expect(manager.emoteScope).not.toHaveBeenCalled()
  })

  it("lists the column's emote scope, answering each emote's five fields in order", () => {
    const engine = fakeEngine()
    const manager = fakeManager()
    register({ manager, engine })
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
    expect(invoke('chat:getEmotes', id)).toEqual(ANSWERED)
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
