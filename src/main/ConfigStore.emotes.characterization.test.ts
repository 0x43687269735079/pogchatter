import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/model'

// Characterization of the emote settings as they are before emote scoping: how `emoteProviders`
// is read from the settings file and from a renderer patch, and how unknown keys are dropped.
//
// The real ConfigStore runs against a real temp directory; only Electron's `app` is mocked.
const userData = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return `${tmpdir()}/pogchatter-cfg-emotes-char-${process.pid}`
})
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { ConfigStore } = await import('@main/ConfigStore')
const CONFIG = join(userData, 'config.json')

const ALL_ON = { sevenTv: true, bttv: true, ffz: true }

beforeEach(() => {
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function writeSettingsFile(settings: unknown): void {
  writeFileSync(CONFIG, JSON.stringify({ channels: [], settings }))
}

function savedSettings(): Record<string, unknown> {
  const file = JSON.parse(readFileSync(CONFIG, 'utf8')) as { settings: Record<string, unknown> }
  return file.settings
}

describe('emote providers read from the settings file', () => {
  it('starts with every provider on when there is no file', () => {
    expect(new ConfigStore().settings().emoteProviders).toEqual(ALL_ON)
  })

  it('fills in the defaults for a file that omits emoteProviders', () => {
    writeSettingsFile({ devMode: true })
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULT_SETTINGS, devMode: true })
  })

  it('keeps a provider switched off and turns on any provider the file leaves out', () => {
    writeSettingsFile({ emoteProviders: { sevenTv: false } })
    expect(new ConfigStore().settings().emoteProviders).toEqual({
      sevenTv: false,
      bttv: true,
      ffz: true
    })
  })

  it.each([
    ['a string', 'off'],
    ['a number', 0],
    ['a boolean', false],
    ['null', null]
  ])('ignores an emoteProviders value that is %s, leaving every provider on', (_label, value) => {
    writeSettingsFile({ emoteProviders: value })
    expect(new ConfigStore().settings().emoteProviders).toEqual(ALL_ON)
  })

  it('reads an array, which is an object, as every provider on', () => {
    writeSettingsFile({ emoteProviders: [false, false, false] })
    expect(new ConfigStore().settings().emoteProviders).toEqual(ALL_ON)
  })

  it('switches a provider off only for a literal false, never for a false-looking value', () => {
    writeSettingsFile({ emoteProviders: { sevenTv: 'false', bttv: 0, ffz: null } })
    expect(new ConfigStore().settings().emoteProviders).toEqual(ALL_ON)
  })

  it('drops unknown settings keys and unknown provider fields from the file', () => {
    writeSettingsFile({
      emoteProviders: { sevenTv: false, bttv: true, ffz: true, unknownProvider: false },
      unknownSetting: { channel: 'twitch:123456789' }
    })
    const settings = new ConfigStore().settings()
    expect(settings).toEqual({
      ...DEFAULT_SETTINGS,
      emoteProviders: { sevenTv: false, bttv: true, ffz: true }
    })
    expect(settings).not.toHaveProperty('unknownSetting')
  })
})

describe('emote providers from a renderer patch', () => {
  it('saves the toggles, and a fresh instance reads them back', () => {
    const toggles = { sevenTv: false, bttv: true, ffz: false }
    expect(new ConfigStore().setSettings({ emoteProviders: toggles })).toEqual({
      ok: true,
      settings: { ...DEFAULT_SETTINGS, emoteProviders: toggles }
    })
    expect(new ConfigStore().settings().emoteProviders).toEqual(toggles)
  })

  it('replaces the whole object: a provider the patch leaves out turns back on', () => {
    const store = new ConfigStore()
    store.setSettings({ emoteProviders: { sevenTv: true, bttv: false, ffz: true } })
    const result = store.setSettings({ emoteProviders: { sevenTv: false } } as never)
    expect(result.settings.emoteProviders).toEqual({ sevenTv: false, bttv: true, ffz: true })
  })

  it.each([
    ['a string', 'off'],
    ['a number', 42],
    ['a boolean', false],
    ['null', null],
    ['undefined', undefined]
  ])('ignores an emoteProviders value that is %s, keeping the saved toggles', (_label, value) => {
    const store = new ConfigStore()
    const saved = { sevenTv: false, bttv: true, ffz: false }
    store.setSettings({ emoteProviders: saved })
    const result = store.setSettings({ emoteProviders: value } as never)
    expect(result).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, emoteProviders: saved } })
    expect(new ConfigStore().settings().emoteProviders).toEqual(saved)
  })

  it('switches a provider off only for a literal false, never for a false-looking value', () => {
    const result = new ConfigStore().setSettings({
      emoteProviders: { sevenTv: 'false', bttv: 0, ffz: null }
    } as never)
    expect(result.settings.emoteProviders).toEqual(ALL_ON)
  })

  it('drops unknown keys and provider fields, in memory and in the file', () => {
    const store = new ConfigStore()
    const result = store.setSettings({
      emoteProviders: { sevenTv: true, bttv: false, ffz: true, unknownProvider: false },
      unknownSetting: ['twitch:123456789']
    } as never)
    const expected = { sevenTv: true, bttv: false, ffz: true }
    expect(result).toEqual({
      ok: true,
      settings: { ...DEFAULT_SETTINGS, emoteProviders: expected }
    })
    expect(savedSettings()).not.toHaveProperty('unknownSetting')
    expect(savedSettings()['emoteProviders']).toEqual(expected)
  })
})
