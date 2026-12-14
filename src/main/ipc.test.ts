import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, SettingsSaveResult } from '@shared/model'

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
