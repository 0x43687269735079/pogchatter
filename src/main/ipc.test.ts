import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, SettingsSaveResult } from '@shared/model'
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

const { ConfigStore } = await import('@main/ConfigStore')
const { registerIpc } = await import('@main/ipc')
type IpcDeps = Parameters<typeof registerIpc>[0]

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
