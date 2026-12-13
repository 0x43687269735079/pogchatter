import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ConfigStore reads/writes a real config.json under Electron's userData dir; point that at a temp
// dir (cross-platform via os.tmpdir — imported dynamically because hoisted code runs before the
// static imports are initialized) and exercise the real file I/O (only Electron's `app` is mocked).
const userData = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return `${tmpdir()}/pogchatter-cfg-${process.pid}`
})
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { ConfigStore, sanitizeAccountAge } = await import('@main/ConfigStore')
const CONFIG = join(userData, 'config.json')

beforeEach(() => {
  mkdirSync(userData, { recursive: true })
  if (existsSync(CONFIG)) {
    rmSync(CONFIG)
  }
})
afterEach(() => {
  if (existsSync(CONFIG)) {
    rmSync(CONFIG)
  }
})

const DEFAULTS = {
  devMode: false,
  bufferSize: 500,
  highlights: [],
  monitors: [],
  moderation: { rules: [], sound: true, notify: false },
  preban: { enabled: false, dryRun: true, rules: [] },
  accountAge: { enabled: false, underDays: 7 },
  monitoredUsers: [],
  theme: 'ice',
  fontSize: 13,
  emoteProviders: { sevenTv: true, bttv: true, ffz: true },
  columnOrder: [],
  layout: 'scroll',
  chatLog: { enabled: false, directory: '' },
  baseCurrency: '',
  showConvertedAmounts: true,
  allowPlaintextCredentials: false,
  keepAwake: true,
  twitchHistory: true,
  spelling: 'en-US',
  rawLog: { enabled: false },
  embedGifs: true,
  donationsPanel: true,
  donationStreamers: [],
  chatterStats: true,
  alwaysShowModerationPanel: false
}

describe('ConfigStore settings', () => {
  it('returns the defaults when no config exists', () => {
    expect(new ConfigStore().settings()).toEqual(DEFAULTS)
  })

  it('persists a setting and a fresh instance reads it back', () => {
    expect(new ConfigStore().setSettings({ devMode: true })).toEqual({ ...DEFAULTS, devMode: true })
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULTS, devMode: true })
  })

  it('clamps the buffer size to the supported range and rounds it', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ bufferSize: 999999 }).bufferSize).toBe(5000)
    expect(store.setSettings({ bufferSize: 1 }).bufferSize).toBe(100)
    expect(store.setSettings({ bufferSize: 750.6 }).bufferSize).toBe(751)
    expect(store.setSettings({ bufferSize: Number.NaN } as never).bufferSize).toBe(751)
  })

  it('ignores unknown keys and wrong types (renderer cannot inject arbitrary config)', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ devMode: 'yes', secret: 'x' } as never)).toEqual(DEFAULTS)
    expect(store.setSettings({ devMode: true })).toEqual({ ...DEFAULTS, devMode: true })
  })

  it('accepts the two chat layouts and the active tab id, rejecting anything else', () => {
    const store = new ConfigStore()
    // Default is the side-by-side layout, with no remembered tab.
    expect(store.settings().layout).toBe('scroll')
    expect(store.settings().activeTabId).toBeUndefined()
    expect(store.setSettings({ layout: 'tabs' }).layout).toBe('tabs')
    expect(store.setSettings({ layout: 'scroll' }).layout).toBe('scroll')
    // An unknown value is dropped from the patch, so the prior value is kept (merge semantics).
    expect(store.setSettings({ layout: 'grid' } as never).layout).toBe('scroll')
    expect(store.setSettings({ activeTabId: 'youtube:@foo' }).activeTabId).toBe('youtube:@foo')
    // Empty / wrong-typed active tab ids are ignored, leaving the last valid one in place.
    expect(store.setSettings({ activeTabId: '' }).activeTabId).toBe('youtube:@foo')
    expect(store.setSettings({ activeTabId: 42 } as never).activeTabId).toBe('youtube:@foo')
  })

  it('keeps only valid highlight rules', () => {
    const result = new ConfigStore().setSettings({
      highlights: [
        { pattern: 'alice', isRegex: false, target: 'user', sound: true, notify: true },
        { pattern: 'bob', isRegex: false, target: 'user', notify: 'yes' }, // bad notify → dropped key
        { pattern: '', isRegex: false, target: 'user' }, // empty pattern → dropped
        { pattern: 'x', isRegex: false, target: 'nope' }, // bad target → dropped
        'garbage'
      ]
    } as never)
    expect(result.highlights).toEqual([
      { pattern: 'alice', isRegex: false, target: 'user', sound: true, notify: true },
      { pattern: 'bob', isRegex: false, target: 'user' }
    ])
  })

  it('keeps only valid monitor views and filters non-string members', () => {
    const result = new ConfigStore().setSettings({
      monitors: [
        { id: 'm1', label: 'Watch', members: ['youtube:aaa', 42, 'youtube:bbb'] },
        { id: '', label: 'no id', members: [] }, // empty id → dropped
        { id: 'm2', label: 'bad members', members: 'nope' }, // members not an array → dropped
        'garbage'
      ]
    } as never)
    expect(result.monitors).toEqual([
      { id: 'm1', label: 'Watch', members: ['youtube:aaa', 'youtube:bbb'] }
    ])
  })

  it('keeps valid moderation terms, drops empties, and defaults the alert toggles', () => {
    const result = new ConfigStore().setSettings({
      moderation: {
        rules: [
          { pattern: 'scam', isRegex: false },
          { pattern: '', isRegex: false }, // empty → dropped
          'garbage'
        ],
        notify: true
      }
    } as never)
    expect(result.moderation).toEqual({
      rules: [{ pattern: 'scam', isRegex: false }],
      sound: true, // missing → default on
      notify: true
    })
  })

  it('sanitizes chat-log settings, coercing types', () => {
    const result = new ConfigStore().setSettings({
      chatLog: { enabled: 'yes', directory: 42 }
    } as never)
    expect(result.chatLog).toEqual({ enabled: false, directory: '' })
  })

  it('falls back to defaults for a garbage settings value in the file', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: 'nope' }))
    expect(new ConfigStore().settings()).toEqual(DEFAULTS)
  })
})

describe('ConfigStore channels', () => {
  it('round-trips a channel with an optional label', () => {
    const store = new ConfigStore()
    store.addChannel({
      platform: 'youtube',
      target: 'aaaaaaaaaaa',
      id: 'youtube:aaaaaaaaaaa',
      label: 'Live now'
    })
    expect(new ConfigStore().channels()).toEqual([
      { platform: 'youtube', target: 'aaaaaaaaaaa', id: 'youtube:aaaaaaaaaaa', label: 'Live now' }
    ])
  })

  it('drops a persisted channel whose label is the wrong type', () => {
    writeFileSync(
      CONFIG,
      JSON.stringify({
        channels: [{ platform: 'youtube', target: 'a', id: 'youtube:a', label: 5 }],
        settings: {}
      })
    )
    expect(new ConfigStore().channels()).toEqual([])
  })

  it('recomputes a stale persisted id from the target (older normalization scheme)', () => {
    const url = 'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa'
    writeFileSync(
      CONFIG,
      JSON.stringify({
        channels: [{ platform: 'youtube', target: url, id: `youtube:${url}` }],
        settings: {}
      })
    )
    expect(new ConfigStore().channels()).toEqual([
      { platform: 'youtube', target: url, id: 'youtube:UCaaaaaaaaaaaaaaaaaaaaaa' }
    ])
  })

  it('collapses persisted entries whose targets normalize to one id, keeping the first', () => {
    writeFileSync(
      CONFIG,
      JSON.stringify({
        channels: [
          {
            platform: 'youtube',
            target: '@PixelGardener',
            id: 'youtube:@pixelgardener',
            label: 'first'
          },
          {
            platform: 'youtube',
            target: 'pixelgardener',
            id: 'youtube:@pixelgardener',
            label: 'second'
          }
        ],
        settings: {}
      })
    )
    expect(new ConfigStore().channels()).toEqual([
      {
        platform: 'youtube',
        target: '@PixelGardener',
        id: 'youtube:@pixelgardener',
        label: 'first'
      }
    ])
  })
})

describe('ConfigStore channel identity', () => {
  it('updateChannel persists streamerKey and creatorId, and a fresh instance reloads them', () => {
    const store = new ConfigStore()
    store.addChannel({ platform: 'youtube', target: 'aaaaaaaaaaa', id: 'youtube:aaaaaaaaaaa' })

    store.updateChannel('youtube:aaaaaaaaaaa', {
      streamerKey: 'mossflower',
      creatorId: 'UCmade-up'
    })

    expect(new ConfigStore().channels()).toEqual([
      {
        platform: 'youtube',
        target: 'aaaaaaaaaaa',
        id: 'youtube:aaaaaaaaaaa',
        streamerKey: 'mossflower',
        creatorId: 'UCmade-up'
      }
    ])
  })

  it('ignores updateChannel for an unknown id', () => {
    const store = new ConfigStore()
    store.addChannel({ platform: 'youtube', target: 'aaaaaaaaaaa', id: 'youtube:aaaaaaaaaaa' })

    store.updateChannel('youtube:does-not-exist', { streamerKey: 'x' })

    expect(new ConfigStore().channels()).toEqual([
      { platform: 'youtube', target: 'aaaaaaaaaaa', id: 'youtube:aaaaaaaaaaa' }
    ])
  })

  it('drops an empty-string streamerKey found in the file on load', () => {
    writeFileSync(
      CONFIG,
      JSON.stringify({
        channels: [
          {
            platform: 'youtube',
            target: 'aaaaaaaaaaa',
            id: 'youtube:aaaaaaaaaaa',
            streamerKey: '',
            creatorId: 'UC1'
          }
        ],
        settings: {}
      })
    )
    expect(new ConfigStore().channels()).toEqual([
      { platform: 'youtube', target: 'aaaaaaaaaaa', id: 'youtube:aaaaaaaaaaa', creatorId: 'UC1' }
    ])
  })
})

describe('ConfigStore donation settings', () => {
  it('accepts an ISO code, normalises its case, and keeps empty as "follow the system"', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ baseCurrency: 'gbp' }).baseCurrency).toBe('GBP')
    expect(store.setSettings({ baseCurrency: '' }).baseCurrency).toBe('')
  })

  it('rejects a currency that is not a three-letter code', () => {
    const store = new ConfigStore()
    store.setSettings({ baseCurrency: 'GBP' })
    // A garbage value must never reach the rate request — the previous good value stands.
    expect(store.setSettings({ baseCurrency: 'pounds' } as never).baseCurrency).toBe('GBP')
    expect(store.setSettings({ baseCurrency: 42 } as never).baseCurrency).toBe('GBP')
  })
})

describe('ConfigStore spelling and raw-log settings', () => {
  it('accepts a known dialect and rejects anything else, leaving the default in place', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ spelling: 'fr' } as never).spelling).toBe('en-US')
    expect(store.setSettings({ spelling: 'en-GB' }).spelling).toBe('en-GB')
  })

  it('sanitizes raw-log settings, coercing types', () => {
    const result = new ConfigStore().setSettings({ rawLog: { enabled: 'yes' } } as never)
    expect(result.rawLog).toEqual({ enabled: false })
  })

  it('embeds GIFs unless told otherwise, and only by a boolean', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: {} }))
    const store = new ConfigStore()
    expect(store.settings().embedGifs).toBe(true)
    expect(store.setSettings({ embedGifs: 'no' } as never).embedGifs).toBe(true)
    expect(store.setSettings({ embedGifs: false }).embedGifs).toBe(false)
  })

  it('records chatter stats unless switched off, ignoring a non-boolean', () => {
    const store = new ConfigStore()
    expect(store.settings().chatterStats).toBe(true)
    expect(store.setSettings({ chatterStats: 'no' } as never).chatterStats).toBe(true)
    expect(store.setSettings({ chatterStats: false }).chatterStats).toBe(false)
  })

  it('keeps the moderation panel to its usual rule unless switched on, ignoring a non-boolean', () => {
    const store = new ConfigStore()
    expect(store.settings().alwaysShowModerationPanel).toBe(false)
    expect(
      store.setSettings({ alwaysShowModerationPanel: 'yes' } as never).alwaysShowModerationPanel
    ).toBe(false)
    expect(store.setSettings({ alwaysShowModerationPanel: true }).alwaysShowModerationPanel).toBe(
      true
    )
  })

  it('shows the donations panel unless told otherwise, and keeps its streamer list to distinct keys', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ donationsPanel: 'no' } as never).donationsPanel).toBe(true)
    expect(store.setSettings({ donationsPanel: false }).donationsPanel).toBe(false)
    expect(
      store.setSettings({ donationStreamers: ['some_one', 'someone', 7, ''] } as never)
        .donationStreamers
    ).toEqual(['someone'])
  })

  it('defaults spelling and raw-log when the settings file omits them', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: {} }))
    const settings = new ConfigStore().settings()
    expect(settings.spelling).toBe('en-US')
    expect(settings.rawLog).toEqual({ enabled: false })
  })
})

describe('sanitizeAccountAge', () => {
  // The earlier rule-list shape did nothing when its list was empty; switched on with an empty
  // list it must not wake up as 7-day flagging.
  it('keeps an earlier rule-list setting off unless it had rules', () => {
    expect(sanitizeAccountAge({ enabled: true, dryRun: true, rules: [] })).toEqual({
      enabled: false,
      underDays: 7
    })
    expect(
      sanitizeAccountAge({ enabled: true, rules: [{ underDays: 1, action: 'ban' }] })?.enabled
    ).toBe(true)
  })

  it('is off unless explicitly on, with the default threshold', () => {
    expect(sanitizeAccountAge({})).toEqual({ enabled: false, underDays: 7 })
    expect(sanitizeAccountAge({ enabled: 'yes' })).toEqual({ enabled: false, underDays: 7 })
    expect(sanitizeAccountAge(null)).toBeUndefined()
    expect(sanitizeAccountAge('x')).toBeUndefined()
  })

  it('keeps a whole number of days in 1–365 and replaces anything else with the default', () => {
    expect(sanitizeAccountAge({ enabled: true, underDays: 3 })).toEqual({
      enabled: true,
      underDays: 3
    })
    expect(sanitizeAccountAge({ enabled: true, underDays: 365 })?.underDays).toBe(365)
    for (const bad of [0, 366, 1.5, '4', Number.NaN, -1, null]) {
      expect(sanitizeAccountAge({ enabled: true, underDays: bad })?.underDays).toBe(7)
    }
  })

  it('drops fields from the old rule-list shape', () => {
    expect(
      sanitizeAccountAge({
        enabled: true,
        dryRun: false,
        rules: [{ underDays: 1, action: { kind: 'ban' } }]
      })
    ).toEqual({ enabled: true, underDays: 7 })
  })

  it('is persisted and restored with the settings', () => {
    new ConfigStore().setSettings({ accountAge: { enabled: true, underDays: 3 } })
    expect(new ConfigStore().settings().accountAge).toEqual({ enabled: true, underDays: 3 })
  })
})

describe('ConfigStore — monitored users', () => {
  // An entry saved before ids were checked stays (dropping it on load would lose it silently); only
  // a newly added one must be an account id.
  it('adds only accounts with a real id; one already monitored is kept as it is', () => {
    const kept = { platform: 'youtube' as const, userId: 'name:Some Viewer', addedAt: 1 }
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: { monitoredUsers: [kept] } }))
    const reloaded = new ConfigStore()
    expect(reloaded.settings().monitoredUsers).toEqual([kept])
    const next = reloaded.setSettings({
      monitoredUsers: [
        kept,
        { platform: 'twitch', userId: '123456789', addedAt: 2 },
        { platform: 'twitch', userId: 'Unknown', addedAt: 3 },
        { platform: 'youtube', userId: 'name:Another', addedAt: 4 }
      ]
    })
    expect(next.monitoredUsers.map((user) => user.userId)).toEqual([
      'name:Some Viewer',
      '123456789'
    ])
  })
})
