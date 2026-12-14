import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/model'

// Characterization of settings persistence, pinned before the 0.8.0 redesign. The tests whose
// expectation the redesign changed on purpose (saves reach the file before memory, and config
// files are private) say so in their own comment; everything else is behaviour kept as it was.
//
// The real ConfigStore runs against a real temp directory; only Electron's `app` is mocked.
const userData = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return `${tmpdir()}/pogchatter-cfg-char-${process.pid}`
})
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { ConfigStore } = await import('@main/ConfigStore')
const CONFIG = join(userData, 'config.json')
const TEMP = `${CONFIG}.tmp`
const BACKUP = `${CONFIG}.bad`
const POSIX = process.platform !== 'win32'

const TWITCH_CHANNEL = {
  platform: 'twitch' as const,
  target: 'somechannel',
  id: 'twitch:somechannel'
}
const OTHER_CHANNEL = {
  platform: 'twitch' as const,
  target: 'otherchannel',
  id: 'twitch:otherchannel'
}

let errors: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** Make every later save fail: the temp path is a directory, so writing it throws. */
function breakWrites(): void {
  mkdirSync(TEMP)
}

function onDisk(): Record<string, unknown> {
  return JSON.parse(readFileSync(CONFIG, 'utf8')) as Record<string, unknown>
}

describe('ConfigStore save path (characterization)', () => {
  it('writes through a fixed temp name and leaves no temp file behind', () => {
    new ConfigStore().setSettings({ devMode: true })
    expect(existsSync(TEMP)).toBe(false)
    expect((onDisk()['settings'] as Record<string, unknown>)['devMode']).toBe(true)
  })

  it('replaces a stale temp file left by an earlier crash and still saves', () => {
    writeFileSync(TEMP, 'half-written junk')
    new ConfigStore().setSettings({ devMode: true })
    expect(existsSync(TEMP)).toBe(false)
    expect(new ConfigStore().settings().devMode).toBe(true)
  })

  it('does not write on load: a missing file stays missing until the first change', () => {
    const store = new ConfigStore()
    expect(store.firstRun).toBe(true)
    expect(existsSync(CONFIG)).toBe(false)
    store.setSettings({ devMode: true })
    expect(existsSync(CONFIG)).toBe(true)
    expect(new ConfigStore().firstRun).toBe(false)
  })
})

describe('ConfigStore write failure (characterization)', () => {
  // Changed on purpose: the save is written before memory changes, so a failed write leaves the
  // settings as last saved and the caller gets the error with them, instead of memory quietly
  // holding settings the file lacks.
  it('a failed setSettings write keeps the saved settings and answers with the error', () => {
    new ConfigStore().setSettings({ fontSize: 15 })
    const store = new ConfigStore()
    breakWrites()
    const result = store.setSettings({ devMode: true, fontSize: 14 })
    const saved = { ...DEFAULT_SETTINGS, fontSize: 15 }
    expect(result).toEqual({ ok: false, error: expect.any(String), settings: saved })
    expect(store.settings()).toEqual(saved)
    expect(new ConfigStore().settings()).toEqual(saved)
    // Changed on purpose: the log names the error code only. It used to print the raw error,
    // whose message carries the config file's path inside the user's home folder.
    expect(errors).toHaveBeenCalledOnce()
    expect(errors).toHaveBeenCalledWith(
      'Failed to save config:',
      expect.stringMatching(/^Couldn't write the settings file \([A-Z0-9_]+\)$/u)
    )
  })

  // Kept: switching live pre-ban off still takes effect in memory when its save fails, so
  // auto-ban stops; the other keys of that save no longer do (see the test above).
  it('a pre-ban switch-off that fails to save is kept in memory, the file keeps it on', () => {
    new ConfigStore().setSettings({ preban: { enabled: true, dryRun: false, rules: [] } })
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ preban: { enabled: false, dryRun: false, rules: [] } })
    expect(store.settings().preban.enabled).toBe(false)
    expect(new ConfigStore().settings().preban.enabled).toBe(true)
  })

  // Changed on purpose: the channel and visitor-data writes used to swallow and log a failed
  // write and keep the change in memory only; they now throw and leave memory as the file has
  // it, and their callers log the failure (writeOrLog), so the store itself logs nothing.
  it('the channel and visitor-data mutators throw on a failed write and change nothing', () => {
    const seed = new ConfigStore()
    seed.addChannel(TWITCH_CHANNEL)
    const store = new ConfigStore()
    breakWrites()
    expect(() => store.addChannel(OTHER_CHANNEL)).toThrow()
    expect(() =>
      store.updateChannel(TWITCH_CHANNEL.id, { streamerKey: 'tw:somechannel' })
    ).toThrow()
    expect(() => store.setVisitorData('visitor-token')).toThrow()
    expect(() => store.removeChannel(TWITCH_CHANNEL.id)).toThrow()
    expect(store.channels()).toEqual([TWITCH_CHANNEL])
    expect(store.visitorData()).toBeUndefined()
    const fresh = new ConfigStore()
    expect(fresh.channels()).toEqual([TWITCH_CHANNEL])
    expect(fresh.visitorData()).toBeUndefined()
    expect(errors).not.toHaveBeenCalled()
  })

  // Changed on purpose: memory no longer keeps a change whose save failed, so a later save
  // cannot write it either.
  it('a later successful save does not write the change whose own save failed', () => {
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ devMode: true })
    rmSync(TEMP, { recursive: true })
    store.setSettings({ fontSize: 16 })
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULT_SETTINGS, fontSize: 16 })
  })
})

describe('ConfigStore corrupt file (characterization)', () => {
  it('loads defaults, copies the corrupt bytes to config.json.bad, and keeps the original', () => {
    writeFileSync(CONFIG, '{ not json')
    const store = new ConfigStore()
    expect(store.settings()).toEqual(DEFAULT_SETTINGS)
    expect(store.channels()).toEqual([])
    expect(readFileSync(BACKUP, 'utf8')).toBe('{ not json')
    expect(readFileSync(CONFIG, 'utf8')).toBe('{ not json')
  })

  it('overwrites an earlier backup with the newest corrupt bytes', () => {
    writeFileSync(BACKUP, 'older corrupt bytes')
    writeFileSync(CONFIG, '[ also not a config')
    new ConfigStore()
    expect(readFileSync(BACKUP, 'utf8')).toBe('[ also not a config')
  })

  it('replaces the corrupt file on the first save', () => {
    writeFileSync(CONFIG, '{ not json')
    new ConfigStore().setSettings({ devMode: true })
    expect(new ConfigStore().settings().devMode).toBe(true)
    expect(readFileSync(BACKUP, 'utf8')).toBe('{ not json')
  })
})

describe.skipIf(!POSIX)('ConfigStore file modes on POSIX (characterization)', () => {
  // Changed on purpose: config files are now private (0600) rather than the process default.
  it('config.json is written private (0600)', () => {
    new ConfigStore().setSettings({ devMode: true })
    expect(statSync(CONFIG).mode & 0o777).toBe(0o600)
  })

  // Changed on purpose: the corrupt-config backup is now private (0600) rather than a copy of the
  // corrupt file's own mode.
  it('config.json.bad is private (0600) whatever the corrupt file’s mode', () => {
    writeFileSync(CONFIG, '{ not json')
    chmodSync(CONFIG, 0o644)
    new ConfigStore()
    expect(statSync(BACKUP).mode & 0o777).toBe(0o600)
  })

  // Changed on purpose: a save replaces a world-readable config with a private (0600) one.
  it('a save over a world-readable config leaves the new file private (0600)', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: {} }))
    chmodSync(CONFIG, 0o644)
    new ConfigStore().setSettings({ devMode: true })
    expect(statSync(CONFIG).mode & 0o777).toBe(0o600)
  })
})
