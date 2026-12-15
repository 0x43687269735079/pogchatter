import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AppSettings,
  MAX_EMOTE_LINKS,
  MAX_FAVOURITES,
  MAX_HIDDEN_SEVENTV_SETS,
  PREBAN_RESTART_NOTE
} from '@shared/model'

// ConfigStore reads/writes a real config.json under Electron's userData dir; point that at a temp
// dir (cross-platform via os.tmpdir — imported dynamically because hoisted code runs before the
// static imports are initialized) and exercise the real file I/O (only Electron's `app` is mocked).
const userData = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return `${tmpdir()}/pogchatter-cfg-${process.pid}`
})
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { ConfigStore, sanitizeAccountAge, writeOrLog } = await import('@main/ConfigStore')
const CONFIG = join(userData, 'config.json')
const TEMP = `${CONFIG}.tmp`
const BACKUP = `${CONFIG}.bad`
const POSIX = process.platform !== 'win32'

// The write-failure tests leave directories where files go, so each test starts from an empty
// folder.
beforeEach(() => {
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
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
  alwaysShowModerationPanel: false,
  favourites: [],
  hiddenSevenTvSets: [],
  emoteLinks: []
}

// setSettings now answers with a save result (written, or why not) around the settings it holds;
// the tests below that read the merged settings read them from `.settings`.
describe('ConfigStore settings', () => {
  it('returns the defaults when no config exists', () => {
    expect(new ConfigStore().settings()).toEqual(DEFAULTS)
  })

  it('persists a setting and a fresh instance reads it back', () => {
    expect(new ConfigStore().setSettings({ devMode: true })).toEqual({
      ok: true,
      settings: { ...DEFAULTS, devMode: true }
    })
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULTS, devMode: true })
  })

  it('clamps the buffer size to the supported range and rounds it', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ bufferSize: 999999 }).settings.bufferSize).toBe(5000)
    expect(store.setSettings({ bufferSize: 1 }).settings.bufferSize).toBe(100)
    expect(store.setSettings({ bufferSize: 750.6 }).settings.bufferSize).toBe(751)
    expect(store.setSettings({ bufferSize: Number.NaN } as never).settings.bufferSize).toBe(751)
  })

  it('ignores unknown keys and wrong types (renderer cannot inject arbitrary config)', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ devMode: 'yes', secret: 'x' } as never).settings).toEqual(DEFAULTS)
    expect(store.setSettings({ devMode: true }).settings).toEqual({ ...DEFAULTS, devMode: true })
  })

  it('accepts the two chat layouts and the active tab id, rejecting anything else', () => {
    const store = new ConfigStore()
    // Default is the side-by-side layout, with no remembered tab.
    expect(store.settings().layout).toBe('scroll')
    expect(store.settings().activeTabId).toBeUndefined()
    expect(store.setSettings({ layout: 'tabs' }).settings.layout).toBe('tabs')
    expect(store.setSettings({ layout: 'scroll' }).settings.layout).toBe('scroll')
    // An unknown value is dropped from the patch, so the prior value is kept (merge semantics).
    expect(store.setSettings({ layout: 'grid' } as never).settings.layout).toBe('scroll')
    expect(store.setSettings({ activeTabId: 'youtube:@foo' }).settings.activeTabId).toBe(
      'youtube:@foo'
    )
    // Empty / wrong-typed active tab ids are ignored, leaving the last valid one in place.
    expect(store.setSettings({ activeTabId: '' }).settings.activeTabId).toBe('youtube:@foo')
    expect(store.setSettings({ activeTabId: 42 } as never).settings.activeTabId).toBe(
      'youtube:@foo'
    )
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
    } as never).settings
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
    } as never).settings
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
    } as never).settings
    expect(result.moderation).toEqual({
      rules: [{ pattern: 'scam', isRegex: false }],
      sound: true, // missing → default on
      notify: true
    })
  })

  it('sanitizes chat-log settings, coercing types', () => {
    const result = new ConfigStore().setSettings({
      chatLog: { enabled: 'yes', directory: 42 }
    } as never).settings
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
      creatorId: 'UCmade-up000000000000000'
    })

    expect(new ConfigStore().channels()).toEqual([
      {
        platform: 'youtube',
        target: 'aaaaaaaaaaa',
        id: 'youtube:aaaaaaaaaaa',
        streamerKey: 'mossflower',
        creatorId: 'UCmade-up000000000000000'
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
            creatorId: 'UC1000000000000000000000'
          }
        ],
        settings: {}
      })
    )
    expect(new ConfigStore().channels()).toEqual([
      {
        platform: 'youtube',
        target: 'aaaaaaaaaaa',
        id: 'youtube:aaaaaaaaaaa',
        creatorId: 'UC1000000000000000000000'
      }
    ])
  })
})

describe('ConfigStore donation settings', () => {
  it('accepts an ISO code, normalises its case, and keeps empty as "follow the system"', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ baseCurrency: 'gbp' }).settings.baseCurrency).toBe('GBP')
    expect(store.setSettings({ baseCurrency: '' }).settings.baseCurrency).toBe('')
  })

  it('rejects a currency that is not a three-letter code', () => {
    const store = new ConfigStore()
    store.setSettings({ baseCurrency: 'GBP' })
    // A garbage value must never reach the rate request — the previous good value stands.
    expect(store.setSettings({ baseCurrency: 'pounds' } as never).settings.baseCurrency).toBe('GBP')
    expect(store.setSettings({ baseCurrency: 42 } as never).settings.baseCurrency).toBe('GBP')
  })
})

/** The settings a fresh store reads from a config file holding `settings`. */
function loadedFrom(settings: unknown): AppSettings {
  writeFileSync(CONFIG, JSON.stringify({ channels: [], settings }))
  return new ConfigStore().settings()
}

/** The settings a store with no config file holds after `patch` is saved. */
function savedFrom(patch: unknown): AppSettings {
  rmSync(CONFIG, { force: true })
  return new ConfigStore().setSettings(patch as never).settings
}

const EMOJI = { kind: 'emoji', native: '😀' } as const
const EMOTE = {
  kind: 'emote',
  code: 'PogBlob',
  provider: '7tv',
  url: 'https://cdn.7tv.app/emote/01J0000000000000000000000A/1x.webp',
  animated: true
} as const
const TWITCH_EMOTE = {
  kind: 'emote',
  code: 'TestKappa',
  provider: 'twitch',
  url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0',
  animated: false
} as const
const HTTPS_PREFIX = 'https://cdn.7tv.app/'

describe('ConfigStore favourites', () => {
  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', '😀'],
    ['an object', EMOJI]
  ])('ignores a favourites value that is %s', (_label, value) => {
    expect(loadedFrom({ favourites: value }).favourites).toEqual([])
    const store = new ConfigStore()
    store.setSettings({ favourites: [EMOJI] })
    expect(store.setSettings({ favourites: value } as never).settings.favourites).toEqual([EMOJI])
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', 'PogBlob'],
    ['a nested array', [EMOJI]],
    ['an unknown kind', { ...EMOJI, kind: 'sticker' }],
    ['an empty emoji', { kind: 'emoji', native: '' }],
    ['an emoji of 33 code units', { kind: 'emoji', native: `${'😀'.repeat(16)}a` }],
    ['an emoji with a space', { kind: 'emoji', native: '😀 😀' }],
    ['an emoji with a no-break space', { kind: 'emoji', native: '😀 ' }],
    ['a non-string emoji', { kind: 'emoji', native: 128_512 }],
    ['an empty code', { ...EMOTE, code: '' }],
    ['a code with a space', { ...EMOTE, code: 'Pog Blob' }],
    ['a code with a tab', { ...EMOTE, code: 'Pog\tBlob' }],
    ['a code with a newline', { ...EMOTE, code: 'PogBlob\n' }],
    ['a code of 101 characters', { ...EMOTE, code: 'a'.repeat(101) }],
    ['an unknown provider', { ...EMOTE, provider: 'kick' }],
    ['a missing provider', { ...EMOTE, provider: undefined }],
    ['an http url', { ...EMOTE, url: 'http://cdn.7tv.app/emote/x/1x.webp' }],
    ['a url with a username', { ...EMOTE, url: 'https://user@cdn.7tv.app/emote/x/1x.webp' }],
    ['a url with a password', { ...EMOTE, url: 'https://:secret@cdn.7tv.app/emote/x/1x.webp' }],
    ['a credentialed url', { ...EMOTE, url: 'https://user:secret@cdn.7tv.app/x.webp' }],
    ['a data url', { ...EMOTE, url: 'data:image/png;base64,AAAA' }],
    ['a relative url', { ...EMOTE, url: '/emote/x/1x.webp' }],
    ['an https url on another host', { ...EMOTE, url: 'https://images.example.com/x.webp' }],
    ['an https url on a look-alike host', { ...EMOTE, url: 'https://cdn.7tv.app.example.com/x' }],
    [
      'an https url on a name ending in an approved host',
      { ...EMOTE, url: 'https://xcdn.7tv.app/x' }
    ],
    ['a url of 2,049 characters', { ...EMOTE, url: HTTPS_PREFIX.padEnd(2049, 'a') }],
    ['a non-boolean animated', { ...EMOTE, animated: 'true' }],
    ['a missing animated', { ...EMOTE, animated: undefined }]
  ])('drops a favourite that is %s and keeps the valid ones', (_label, bad) => {
    const list = [EMOJI, bad, EMOTE]
    expect(loadedFrom({ favourites: list }).favourites).toEqual([EMOJI, EMOTE])
    expect(savedFrom({ favourites: list }).favourites).toEqual([EMOJI, EMOTE])
  })

  it('keeps an emote whose url is on an approved emote host or a subdomain of one', () => {
    const list = [
      EMOTE,
      TWITCH_EMOTE,
      { ...EMOTE, code: 'TestBttv', provider: 'bttv', url: 'https://cdn.betterttv.net/emote/x/1x' },
      { ...EMOTE, code: 'TestFfz', provider: 'ffz', url: 'https://cdn.frankerfacez.com/emote/1/1' },
      { ...EMOTE, code: ':test:', provider: 'youtube', url: 'https://yt3.ggpht.com/x=w24-h24' }
    ]
    expect(loadedFrom({ favourites: list }).favourites).toEqual(list)
    expect(savedFrom({ favourites: list }).favourites).toEqual(list)
  })

  it('keeps entries at the length limits', () => {
    const list = [
      { kind: 'emoji', native: '😀'.repeat(16) },
      { kind: 'emoji', native: '👩‍💻' },
      { ...EMOTE, code: 'a'.repeat(100) },
      { ...EMOTE, code: '😀'.repeat(100) },
      { ...TWITCH_EMOTE, url: HTTPS_PREFIX.padEnd(2048, 'a') }
    ]
    expect(loadedFrom({ favourites: list }).favourites).toEqual(list)
    expect(savedFrom({ favourites: list }).favourites).toEqual(list)
  })

  it('rebuilds an entry with __proto__ keys from its known fields only', () => {
    const list = JSON.parse(
      '[{"__proto__": {"kind": "emoji", "native": "x"}},' +
        ' {"kind": "emoji", "native": "😀", "__proto__": {"polluted": true}, "extra": 1}]'
    ) as unknown[]
    for (const favourites of [
      loadedFrom({ favourites: list }),
      savedFrom({ favourites: list })
    ].map((settings) => settings.favourites)) {
      expect(favourites).toEqual([EMOJI])
      expect(Object.getPrototypeOf(favourites[0])).toBe(Object.prototype)
      expect(Object.keys(favourites[0] ?? {})).toEqual(['kind', 'native'])
    }
  })

  it('keeps the first of each key, in the order added', () => {
    const list = [
      EMOTE,
      EMOJI,
      { ...EMOTE, provider: 'bttv', url: 'https://cdn.betterttv.net/emote/x/1x', animated: false },
      TWITCH_EMOTE,
      { ...EMOJI },
      { kind: 'emoji', native: 'PogBlob' }
    ]
    const expected = [EMOTE, EMOJI, TWITCH_EMOTE, { kind: 'emoji', native: 'PogBlob' }]
    expect(loadedFrom({ favourites: list }).favourites).toEqual(expected)
    expect(savedFrom({ favourites: list }).favourites).toEqual(expected)
  })

  it(`keeps the first ${MAX_FAVOURITES} distinct favourites, after dropping repeats`, () => {
    const distinct = Array.from({ length: MAX_FAVOURITES + 50 }, (_, index) => ({
      ...EMOTE,
      code: `Emote${index}`
    }))
    const list = distinct.flatMap((entry) => [entry, entry])
    const expected = distinct.slice(0, MAX_FAVOURITES)
    expect(loadedFrom({ favourites: list }).favourites).toEqual(expected)
    expect(savedFrom({ favourites: list }).favourites).toEqual(expected)
  })
})

const TWITCH_A = 'twitch:123456789'
const TWITCH_B = 'twitch:98765'
// A signed-in account; sorts between TWITCH_A and TWITCH_B by code unit.
const ACCOUNT = 'twitch:24680'
const YOUTUBE_A = 'youtube:UCaBcDeFgHiJkLmNoPqRsTuV'
// Sorts before YOUTUBE_A by code unit ('Z' < 'a'), after it by localeCompare.
const YOUTUBE_Z = 'youtube:UCZyXwVuTsRqPoNmLkJiHgFe'

describe('ConfigStore hidden 7TV sets', () => {
  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', TWITCH_A],
    ['an object', { channel: TWITCH_A, source: ACCOUNT }]
  ])('ignores a hiddenSevenTvSets value that is %s', (_label, value) => {
    expect(loadedFrom({ hiddenSevenTvSets: value }).hiddenSevenTvSets).toEqual([])
    const store = new ConfigStore()
    const saved = [{ channel: TWITCH_A, source: ACCOUNT }]
    store.setSettings({ hiddenSevenTvSets: saved })
    const result = store.setSettings({ hiddenSevenTvSets: value } as never)
    expect(result.settings.hiddenSevenTvSets).toEqual(saved)
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', `${TWITCH_A}|user`],
    ['a nested array', [{ channel: TWITCH_A, source: ACCOUNT }]],
    ['a login-shaped channel', { channel: 'twitch:somestreamer', source: ACCOUNT }],
    ['a handle-shaped channel', { channel: 'youtube:@somestreamer', source: ACCOUNT }],
    [
      'a channel with a YouTube id on Twitch',
      { channel: 'twitch:UCaBcDeFgHiJkLmNoPqRsTuV', source: ACCOUNT }
    ],
    ['a capitalised platform', { channel: 'Twitch:123456789', source: ACCOUNT }],
    ['an unknown platform', { channel: 'kick:123456789', source: ACCOUNT }],
    ['a channel with no platform', { channel: ':123456789', source: ACCOUNT }],
    ['a channel with no colon', { channel: 'twitch123456789', source: ACCOUNT }],
    ['a channel with no id', { channel: 'twitch:', source: ACCOUNT }],
    ['a channel split on its second colon', { channel: 'twitch:123:456', source: ACCOUNT }],
    ['a non-string channel', { channel: 123_456_789, source: ACCOUNT }],
    ['a missing source', { channel: TWITCH_A }],
    // A role, not an account: it would hide the set of whichever account signs in next.
    ['a user source', { channel: TWITCH_A, source: 'user' }],
    ['a capitalised user source', { channel: TWITCH_A, source: 'User' }],
    ['a login-shaped source', { channel: TWITCH_A, source: 'twitch:somestreamer' }],
    ['an empty source', { channel: TWITCH_A, source: '' }]
  ])('drops an entry that is %s and keeps the valid ones', (_label, bad) => {
    const list = [
      { channel: TWITCH_A, source: ACCOUNT },
      bad,
      { channel: YOUTUBE_A, source: TWITCH_A }
    ]
    const expected = [
      { channel: TWITCH_A, source: ACCOUNT },
      { channel: YOUTUBE_A, source: TWITCH_A }
    ]
    expect(loadedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
    expect(savedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
  })

  it('rebuilds an entry with __proto__ keys from its known fields only', () => {
    const list = JSON.parse(
      `[{"__proto__": {"channel": "${TWITCH_A}", "source": "${ACCOUNT}"}},` +
        ` {"channel": "${TWITCH_A}", "source": "${ACCOUNT}", "__proto__": {"x": 1}, "extra": 1}]`
    ) as unknown[]
    for (const sets of [
      loadedFrom({ hiddenSevenTvSets: list }),
      savedFrom({ hiddenSevenTvSets: list })
    ].map((settings) => settings.hiddenSevenTvSets)) {
      expect(sets).toEqual([{ channel: TWITCH_A, source: ACCOUNT }])
      expect(Object.getPrototypeOf(sets[0])).toBe(Object.prototype)
      expect(Object.keys(sets[0] ?? {})).toEqual(['channel', 'source'])
    }
  })

  it('sorts by channel then source in code-unit order, one per pair', () => {
    const list = [
      { channel: YOUTUBE_A, source: ACCOUNT },
      { channel: TWITCH_B, source: YOUTUBE_A },
      { channel: YOUTUBE_Z, source: YOUTUBE_Z },
      { channel: TWITCH_A, source: YOUTUBE_A },
      { channel: TWITCH_B, source: TWITCH_B },
      { channel: TWITCH_A, source: ACCOUNT },
      { channel: YOUTUBE_A, source: ACCOUNT },
      { channel: TWITCH_B, source: ACCOUNT }
    ]
    const expected = [
      { channel: TWITCH_A, source: ACCOUNT },
      { channel: TWITCH_A, source: YOUTUBE_A },
      { channel: TWITCH_B, source: ACCOUNT },
      { channel: TWITCH_B, source: TWITCH_B },
      { channel: TWITCH_B, source: YOUTUBE_A },
      { channel: YOUTUBE_Z, source: YOUTUBE_Z },
      { channel: YOUTUBE_A, source: ACCOUNT }
    ]
    expect(loadedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
    expect(savedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
    const reversed = list.toReversed()
    expect(savedFrom({ hiddenSevenTvSets: reversed }).hiddenSevenTvSets).toEqual(expected)
  })

  it(`keeps the first ${MAX_HIDDEN_SEVENTV_SETS} of the sorted order, after dropping repeats`, () => {
    // Ids of one length, so code-unit order is numeric order.
    const distinct = Array.from({ length: MAX_HIDDEN_SEVENTV_SETS + 100 }, (_, index) => ({
      channel: `twitch:${10_000 + index}`,
      source: ACCOUNT
    }))
    const list = distinct.toReversed().flatMap((entry) => [entry, { ...entry }])
    const expected = distinct.slice(0, MAX_HIDDEN_SEVENTV_SETS)
    expect(loadedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
    expect(savedFrom({ hiddenSevenTvSets: list }).hiddenSevenTvSets).toEqual(expected)
  })
})

describe('ConfigStore favourites and hidden sets round trip', () => {
  it('saves valid entries and reads them back unchanged, from memory and from the file', () => {
    const favourites = [EMOTE, EMOJI, TWITCH_EMOTE]
    const hiddenSevenTvSets = [
      { channel: TWITCH_A, source: ACCOUNT },
      { channel: TWITCH_A, source: YOUTUBE_A },
      { channel: YOUTUBE_A, source: YOUTUBE_A }
    ]
    const result = new ConfigStore().setSettings({ favourites, hiddenSevenTvSets })
    expect(result).toEqual({ ok: true, settings: { ...DEFAULTS, favourites, hiddenSevenTvSets } })
    const file = JSON.parse(readFileSync(CONFIG, 'utf8')) as { settings: AppSettings }
    expect(file.settings.favourites).toEqual(favourites)
    expect(file.settings.hiddenSevenTvSets).toEqual(hiddenSevenTvSets)
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULTS, favourites, hiddenSevenTvSets })
  })
})

/** Every ordering of `items`. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items]
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest
    ])
  )
}

describe('ConfigStore emote links', () => {
  const MOSS = { a: TWITCH_A, b: YOUTUBE_A }
  const FERN = { a: TWITCH_B, b: YOUTUBE_Z }

  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', `${TWITCH_A}|${YOUTUBE_A}`],
    ['an object', MOSS]
  ])('ignores an emoteLinks value that is %s', (_label, value) => {
    expect(loadedFrom({ emoteLinks: value }).emoteLinks).toEqual([])
    const store = new ConfigStore()
    store.setSettings({ emoteLinks: [MOSS] })
    expect(store.setSettings({ emoteLinks: value } as never).settings.emoteLinks).toEqual([MOSS])
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a number', 7],
    ['a string', `${TWITCH_A}|${YOUTUBE_A}`],
    ['a nested array', [MOSS]],
    ['a login-shaped key', { a: 'twitch:somestreamer', b: YOUTUBE_A }],
    ['a handle-shaped key', { a: TWITCH_A, b: 'youtube:@somestreamer' }],
    ['a YouTube id on Twitch', { a: 'twitch:UCaBcDeFgHiJkLmNoPqRsTuV', b: YOUTUBE_A }],
    ['an unknown platform', { a: 'kick:123456789', b: YOUTUBE_A }],
    ['a key with no colon', { a: 'twitch123456789', b: YOUTUBE_A }],
    ['one key twice', { a: TWITCH_A, b: TWITCH_A }],
    ['two Twitch channels', { a: TWITCH_A, b: TWITCH_B }],
    ['two YouTube channels', { a: YOUTUBE_Z, b: YOUTUBE_A }],
    ['a missing side', { a: TWITCH_A }],
    ['a non-string side', { a: TWITCH_A, b: 123_456_789 }]
  ])('drops a link that is %s and keeps the valid ones', (_label, bad) => {
    const list = [MOSS, bad, FERN]
    expect(loadedFrom({ emoteLinks: list }).emoteLinks).toEqual([MOSS, FERN])
    expect(savedFrom({ emoteLinks: list }).emoteLinks).toEqual([MOSS, FERN])
  })

  it('stores a reversed pair in key order, once beside its duplicate', () => {
    const list = [{ a: YOUTUBE_A, b: TWITCH_A }, MOSS, { b: TWITCH_A, a: YOUTUBE_A }]
    for (const links of [loadedFrom({ emoteLinks: list }), savedFrom({ emoteLinks: list })].map(
      (settings) => settings.emoteLinks
    )) {
      expect(links).toEqual([MOSS])
      expect(Object.keys(links[0] ?? {})).toEqual(['a', 'b'])
    }
  })

  it('rebuilds a link with __proto__ keys from its known fields only', () => {
    const list = JSON.parse(
      `[{"__proto__": {"a": "${TWITCH_A}", "b": "${YOUTUBE_A}"}},` +
        ` {"a": "${TWITCH_A}", "b": "${YOUTUBE_A}", "__proto__": {"x": 1}, "extra": 1}]`
    ) as unknown[]
    for (const links of [loadedFrom({ emoteLinks: list }), savedFrom({ emoteLinks: list })].map(
      (settings) => settings.emoteLinks
    )) {
      expect(links).toEqual([MOSS])
      expect(Object.getPrototypeOf(links[0])).toBe(Object.prototype)
      expect(Object.keys(links[0] ?? {})).toEqual(['a', 'b'])
    }
  })

  it('stores the same list, sorted by a then b in code-unit order, whatever the input order', () => {
    const list = [
      { a: YOUTUBE_A, b: TWITCH_B },
      MOSS,
      { a: TWITCH_A, b: YOUTUBE_Z },
      { a: YOUTUBE_A, b: TWITCH_A },
      FERN
    ]
    const expected = [{ a: TWITCH_A, b: YOUTUBE_Z }, MOSS, FERN, { a: TWITCH_B, b: YOUTUBE_A }]
    for (const order of permutations(list)) {
      expect(savedFrom({ emoteLinks: order }).emoteLinks).toEqual(expected)
    }
    expect(loadedFrom({ emoteLinks: list }).emoteLinks).toEqual(expected)
  })

  it(`keeps the first ${MAX_EMOTE_LINKS} of the sorted order, after dropping repeats`, () => {
    // Ids of one length, so code-unit order is numeric order.
    const distinct = Array.from({ length: MAX_EMOTE_LINKS + 20 }, (_, index) => ({
      a: `twitch:${10_000 + index}`,
      b: YOUTUBE_A
    }))
    const list = distinct.toReversed().flatMap((link) => [link, { a: link.b, b: link.a }])
    const expected = distinct.slice(0, MAX_EMOTE_LINKS)
    expect(loadedFrom({ emoteLinks: list }).emoteLinks).toEqual(expected)
    expect(savedFrom({ emoteLinks: list }).emoteLinks).toEqual(expected)
  })

  it('saves valid links and reads them back unchanged, from memory and from the file', () => {
    const emoteLinks = [{ a: TWITCH_A, b: YOUTUBE_Z }, MOSS, FERN]
    const result = new ConfigStore().setSettings({ emoteLinks })
    expect(result).toEqual({ ok: true, settings: { ...DEFAULTS, emoteLinks } })
    const file = JSON.parse(readFileSync(CONFIG, 'utf8')) as { settings: AppSettings }
    expect(file.settings.emoteLinks).toEqual(emoteLinks)
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULTS, emoteLinks })
  })
})

describe('ConfigStore spelling and raw-log settings', () => {
  it('accepts a known dialect and rejects anything else, leaving the default in place', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ spelling: 'fr' } as never).settings.spelling).toBe('en-US')
    expect(store.setSettings({ spelling: 'en-GB' }).settings.spelling).toBe('en-GB')
  })

  it('sanitizes raw-log settings, coercing types', () => {
    const result = new ConfigStore().setSettings({ rawLog: { enabled: 'yes' } } as never).settings
    expect(result.rawLog).toEqual({ enabled: false })
  })

  it('embeds GIFs unless told otherwise, and only by a boolean', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: {} }))
    const store = new ConfigStore()
    expect(store.settings().embedGifs).toBe(true)
    expect(store.setSettings({ embedGifs: 'no' } as never).settings.embedGifs).toBe(true)
    expect(store.setSettings({ embedGifs: false }).settings.embedGifs).toBe(false)
  })

  it('records chatter stats unless switched off, ignoring a non-boolean', () => {
    const store = new ConfigStore()
    expect(store.settings().chatterStats).toBe(true)
    expect(store.setSettings({ chatterStats: 'no' } as never).settings.chatterStats).toBe(true)
    expect(store.setSettings({ chatterStats: false }).settings.chatterStats).toBe(false)
  })

  it('keeps the moderation panel to its usual rule unless switched on, ignoring a non-boolean', () => {
    const store = new ConfigStore()
    expect(store.settings().alwaysShowModerationPanel).toBe(false)
    expect(
      store.setSettings({ alwaysShowModerationPanel: 'yes' } as never).settings
        .alwaysShowModerationPanel
    ).toBe(false)
    expect(
      store.setSettings({ alwaysShowModerationPanel: true }).settings.alwaysShowModerationPanel
    ).toBe(true)
  })

  it('shows the donations panel unless told otherwise, and keeps its streamer list to distinct keys', () => {
    const store = new ConfigStore()
    expect(store.setSettings({ donationsPanel: 'no' } as never).settings.donationsPanel).toBe(true)
    expect(store.setSettings({ donationsPanel: false }).settings.donationsPanel).toBe(false)
    expect(
      store.setSettings({ donationStreamers: ['some_one', 'someone', 7, ''] } as never).settings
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
  // The earlier shape listed rules (with their own thresholds, actions and a dry run) instead of
  // one threshold. A list with rules used to stay switched on, as 7-day flagging its owner never
  // chose; no setting of that shape switches lookups on now, with rules or without.
  it('turns every earlier rule-list setting into flagging off at the default threshold', () => {
    for (const earlier of [
      { enabled: true, dryRun: true, rules: [] },
      { enabled: true, rules: [{ underDays: 1, action: 'ban' }] },
      { enabled: true, dryRun: false, rules: [{ underDays: 1, action: { kind: 'ban' } }] },
      { enabled: true, rules: 'all' }
    ]) {
      expect(sanitizeAccountAge(earlier)).toEqual({ enabled: false, underDays: 7 })
    }
  })

  it('is off unless explicitly on, with the default threshold', () => {
    expect(sanitizeAccountAge({})).toEqual({ enabled: false, underDays: 7 })
    expect(sanitizeAccountAge({ enabled: 'yes' })).toEqual({ enabled: false, underDays: 7 })
  })

  // `null` and a string used to count as "no setting", which left whatever was set before in
  // place; a value that is there but isn't these settings is now flagging off.
  it('reads anything that is not these settings as off; a missing value as nothing', () => {
    for (const malformed of [null, 'x', 7, true, [], [{ enabled: true, underDays: 3 }]]) {
      expect(sanitizeAccountAge(malformed)).toEqual({ enabled: false, underDays: 7 })
    }
    expect(sanitizeAccountAge(undefined)).toBeUndefined()
  })

  it('keeps the setting when a save leaves it out; a malformed one switches it off', () => {
    const store = new ConfigStore()
    store.setSettings({ accountAge: { enabled: true, underDays: 3 } })
    store.setSettings({ devMode: true })
    expect(store.settings().accountAge).toEqual({ enabled: true, underDays: 3 })
    store.setSettings({ accountAge: [] as never })
    expect(store.settings().accountAge).toEqual({ enabled: false, underDays: 7 })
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

  it('keeps a setting that has a threshold, dropping fields it does not know', () => {
    expect(
      sanitizeAccountAge({ enabled: true, underDays: 3, dryRun: false, rules: [], extra: 1 })
    ).toEqual({ enabled: true, underDays: 3 })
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
    expect(next.settings.monitoredUsers.map((user) => user.userId)).toEqual([
      'name:Some Viewer',
      '123456789'
    ])
  })

  type Stored = { platform: string; userId: string; addedAt: number; handle?: string }
  function loaded(monitoredUsers: Stored[]): Stored[] {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: { monitoredUsers } }))
    return new ConfigStore().settings().monitoredUsers
  }
  const ACCOUNT = 'UCviewer000000000000001a'

  it('loads a YouTube user saved under a bare name under their `name:` key', () => {
    expect(
      loaded([
        { platform: 'youtube', userId: 'Some Viewer', addedAt: 1, handle: '@someviewer' },
        { platform: 'youtube', userId: ACCOUNT, addedAt: 2 },
        { platform: 'twitch', userId: 'somelogin', addedAt: 3 },
        { platform: 'twitch', userId: '123456789', addedAt: 4 }
      ])
    ).toEqual([
      { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 1, handle: '@someviewer' },
      { platform: 'youtube', userId: ACCOUNT, addedAt: 2 },
      { platform: 'twitch', userId: 'somelogin', addedAt: 3 },
      { platform: 'twitch', userId: '123456789', addedAt: 4 }
    ])
  })

  it('loads two entries for one user as the one added first, in any stored order', () => {
    const bare = { platform: 'youtube', userId: 'Some Viewer', addedAt: 7, handle: 'later' }
    const named = { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 3, handle: 'first' }
    const other = { platform: 'youtube', userId: ACCOUNT, addedAt: 5 }
    const repeat = { ...other, addedAt: 9 }
    for (const stored of [
      [bare, named, other, repeat],
      [repeat, other, named, bare],
      [named, repeat, bare, other]
    ]) {
      const users = loaded(stored)
      expect(users).toHaveLength(2)
      expect(users).toEqual(expect.arrayContaining([named, other]))
    }
  })

  it('at the same add time keeps the same entry in any stored order', () => {
    const plain = { platform: 'youtube', userId: 'Some Viewer', addedAt: 3 }
    const handled = { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 3, handle: '@sv' }
    expect(loaded([plain, handled])).toEqual([handled])
    expect(loaded([handled, plain])).toEqual([handled])
  })

  it('a bare-name monitor loaded under its key is saved under it, and stays removable', () => {
    loaded([{ platform: 'youtube', userId: 'Some Viewer', addedAt: 1 }])
    const store = new ConfigStore()
    const kept = store.settings().monitoredUsers
    // A save that echoes the list back (as any settings change does) keeps it, once.
    expect(store.setSettings({ monitoredUsers: kept }).settings.monitoredUsers).toEqual([
      { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 1 }
    ])
    expect(store.setSettings({ monitoredUsers: [] }).settings.monitoredUsers).toEqual([])
    expect(new ConfigStore().settings().monitoredUsers).toEqual([])
  })

  it('a bare YouTube name is no way to add a new monitor', () => {
    const next = new ConfigStore().setSettings({
      monitoredUsers: [
        { platform: 'youtube', userId: 'Some Viewer', addedAt: 1 },
        { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 2 }
      ]
    })
    expect(next.settings.monitoredUsers).toEqual([])
  })
})

const CHANNEL = { platform: 'twitch' as const, target: 'somechannel', id: 'twitch:somechannel' }
const OTHER = { platform: 'twitch' as const, target: 'otherchannel', id: 'twitch:otherchannel' }
const LIVE_PREBAN = {
  enabled: true,
  dryRun: false,
  rules: [{ pattern: 'spammer', isRegex: false }]
}

/** Make every later write fail: the temp path is a directory, which a save can't replace. */
function breakWrites(): void {
  mkdirSync(TEMP)
}

/** Make every later rename fail after the temp file is written: the config is a directory. */
function breakRenames(): void {
  mkdirSync(join(CONFIG, 'occupied'), { recursive: true })
}

function silenceErrors(): void {
  vi.spyOn(console, 'error').mockImplementation(() => {})
}

describe('ConfigStore saves to disk before memory', () => {
  it('holds exactly what a fresh load reads after every successful save', () => {
    const store = new ConfigStore()
    const patches = [
      { devMode: true },
      { bufferSize: 750.6, fontSize: 99 },
      { highlights: [{ pattern: 'x', isRegex: false, target: 'nope' }] },
      { layout: 'tabs', activeTabId: 'youtube:@foo' },
      { accountAge: { enabled: true, underDays: 3 } },
      { preban: LIVE_PREBAN },
      { monitoredUsers: [{ platform: 'twitch', userId: 'Unknown', addedAt: 1 }] }
    ]
    for (const patch of patches) {
      const result = store.setSettings(patch as never)
      const fresh = new ConfigStore().settings()
      expect(result).toEqual({ ok: true, settings: fresh })
      expect(store.settings()).toEqual(fresh)
    }
  })

  it('on a failed write answers with the error and the last saved settings, unchanged', () => {
    silenceErrors()
    new ConfigStore().setSettings({ fontSize: 15 })
    const store = new ConfigStore()
    breakWrites()
    const result = store.setSettings({ devMode: true, fontSize: 14 })
    const saved = { ...DEFAULTS, fontSize: 15 }
    expect(result).toEqual({ ok: false, error: expect.any(String), settings: saved })
    expect(store.settings()).toEqual(saved)
    expect(new ConfigStore().settings()).toEqual(saved)
  })

  it('names the error code but never the file path in the error the renderer sees', () => {
    silenceErrors()
    const store = new ConfigStore()
    breakRenames()
    const result = store.setSettings({ devMode: true })
    expect(result.ok).toBe(false)
    const error = result.ok ? '' : result.error
    expect(error).toMatch(/^Couldn't write the settings file \([A-Z0-9_]+\); /u)
    expect(error).toContain('the last saved settings are back')
    expect(error).not.toContain(userData)
    expect(error).not.toContain('config.json')
  })

  it('removes its temp file when the rename fails', () => {
    silenceErrors()
    const store = new ConfigStore()
    breakRenames()
    store.setSettings({ devMode: true })
    expect(existsSync(TEMP)).toBe(false)
  })

  it('a later successful save does not carry an earlier change whose own save failed', () => {
    silenceErrors()
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ devMode: true })
    rmSync(TEMP, { recursive: true })
    expect(store.setSettings({ fontSize: 16 })).toEqual({
      ok: true,
      settings: { ...DEFAULTS, fontSize: 16 }
    })
    expect(new ConfigStore().settings()).toEqual({ ...DEFAULTS, fontSize: 16 })
  })
})

describe('ConfigStore pre-ban switch-off when the save fails', () => {
  for (const [label, wanted] of [
    ['disabled', { ...LIVE_PREBAN, enabled: false }],
    ['dry run', { ...LIVE_PREBAN, dryRun: true }]
  ] as const) {
    it(`keeps pre-ban switched off (${label}) in memory and says a restart may undo it`, () => {
      silenceErrors()
      new ConfigStore().setSettings({ preban: LIVE_PREBAN })
      const store = new ConfigStore()
      breakWrites()
      const result = store.setSettings({ preban: wanted, devMode: true })
      const suspended = { ...DEFAULTS, preban: wanted }
      expect(result).toEqual({
        ok: false,
        error: expect.stringContaining('a restart may turn it back on'),
        settings: suspended
      })
      expect(store.settings()).toEqual(suspended)
      expect(new ConfigStore().settings().preban).toEqual(LIVE_PREBAN)
    })
  }

  it('repeats the restart warning on every failed save while the file still has it live', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: LIVE_PREBAN })
    const store = new ConfigStore()
    breakWrites()
    const first = store.setSettings({ preban: { ...LIVE_PREBAN, enabled: false } })
    const second = store.setSettings({ fontSize: 15 })
    const third = store.setSettings({ preban: LIVE_PREBAN })
    for (const result of [first, second, third]) {
      expect(result.ok).toBe(false)
      expect(result.ok ? '' : result.error).toContain(PREBAN_RESTART_NOTE)
      expect(result.ok ? '' : result.error).toContain('the last saved settings are back')
    }
    expect(store.settings().preban).toEqual({ ...LIVE_PREBAN, enabled: false })
    expect(new ConfigStore().settings().preban).toEqual(LIVE_PREBAN)
  })

  it('stops warning once any later save writes the switch-off to the file', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: LIVE_PREBAN })
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ preban: { ...LIVE_PREBAN, dryRun: true } })
    rmSync(TEMP, { recursive: true })
    expect(store.setSettings({ activeTabId: 'youtube:@somechannel' }).ok).toBe(true)
    expect(new ConfigStore().settings().preban).toEqual({ ...LIVE_PREBAN, dryRun: true })
    breakWrites()
    const later = store.setSettings({ fontSize: 15 })
    expect(later.ok).toBe(false)
    expect(later.ok ? '' : later.error).not.toContain('restart')
  })

  it('a channel write after a failed switch-off also saves the switch-off', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: LIVE_PREBAN })
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ preban: { ...LIVE_PREBAN, enabled: false } })
    rmSync(TEMP, { recursive: true })
    store.addChannel(CHANNEL)
    expect(new ConfigStore().settings().preban).toEqual({ ...LIVE_PREBAN, enabled: false })
    breakWrites()
    const later = store.setSettings({ devMode: true })
    expect(later.ok ? '' : later.error).not.toContain('restart')
  })

  it('applies only the switch-off from a failed save, not its rule changes', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: LIVE_PREBAN })
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ preban: { enabled: false, dryRun: false, rules: [] } })
    expect(store.settings().preban).toEqual({ ...LIVE_PREBAN, enabled: false })
  })

  it('never switches pre-ban on, or out of dry run, from a failed save', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: { ...LIVE_PREBAN, enabled: false, dryRun: true } })
    const store = new ConfigStore()
    breakWrites()
    const result = store.setSettings({ preban: LIVE_PREBAN })
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).not.toContain('restart')
    expect(store.settings().preban).toEqual({ ...LIVE_PREBAN, enabled: false, dryRun: true })
  })

  it('a failed save that leaves pre-ban as it was says nothing about a restart', () => {
    silenceErrors()
    new ConfigStore().setSettings({ preban: LIVE_PREBAN })
    const store = new ConfigStore()
    breakWrites()
    const result = store.setSettings({ preban: LIVE_PREBAN, devMode: true })
    expect(result.ok ? '' : result.error).not.toContain('restart')
    expect(store.settings()).toEqual(new ConfigStore().settings())
  })

  // Pre-ban that wasn't acting for real has nothing to stop: memory stays equal to the file.
  for (const [label, before, wanted] of [
    [
      'off, then dry run',
      { ...LIVE_PREBAN, enabled: false },
      { ...LIVE_PREBAN, enabled: false, dryRun: true }
    ],
    [
      'dry run, then off',
      { ...LIVE_PREBAN, dryRun: true },
      { ...LIVE_PREBAN, enabled: false, dryRun: true }
    ]
  ] as const) {
    it(`a failed save of pre-ban that was not live (${label}) changes nothing`, () => {
      silenceErrors()
      new ConfigStore().setSettings({ preban: before })
      const store = new ConfigStore()
      breakWrites()
      const result = store.setSettings({ preban: wanted })
      expect(result.ok ? '' : result.error).not.toContain('restart')
      expect(store.settings().preban).toEqual(before)
      expect(store.settings()).toEqual(new ConfigStore().settings())
    })
  }
})

describe('ConfigStore channel and visitor-data writes', () => {
  it('throws on a failed write and keeps the channels and visitor data as saved', () => {
    silenceErrors()
    const seed = new ConfigStore()
    seed.addChannel(CHANNEL)
    seed.setVisitorData('visitor-token')
    const store = new ConfigStore()
    breakWrites()
    expect(() => store.addChannel(OTHER)).toThrow(/^Couldn't write the settings file/u)
    expect(() => store.updateChannel(CHANNEL.id, { streamerKey: 'somechannel' })).toThrow()
    expect(() => store.removeChannel(CHANNEL.id)).toThrow()
    expect(() => store.setVisitorData('other-token')).toThrow()
    expect(store.channels()).toEqual([CHANNEL])
    expect(store.visitorData()).toBe('visitor-token')
    const fresh = new ConfigStore()
    expect(fresh.channels()).toEqual(store.channels())
    expect(fresh.visitorData()).toBe('visitor-token')
  })

  it('a later save does not carry a channel change whose own save failed', () => {
    silenceErrors()
    const store = new ConfigStore()
    breakWrites()
    expect(() => store.addChannel(OTHER)).toThrow()
    rmSync(TEMP, { recursive: true })
    store.setSettings({ devMode: true })
    expect(new ConfigStore().channels()).toEqual([])
  })
})

// The composition root's channel add/remove, identity callback and visitor-data capture run their
// writes through writeOrLog, so a failed write is logged there and never escapes to the caller.
describe('writeOrLog', () => {
  it('logs a failed write with its operation and error code, and lets the caller carry on', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    store.setSettings({ preban: LIVE_PREBAN })
    breakWrites()
    errors.mockClear()
    let after = false
    expect(() => {
      writeOrLog(`add channel ${OTHER.id}`, () => {
        store.addChannel(OTHER)
      })
      writeOrLog(`streamer key for ${OTHER.id}`, () => {
        store.updateChannel(OTHER.id, { streamerKey: 'otherchannel' })
      })
      after = true
    }).not.toThrow()
    expect(after).toBe(true)
    expect(store.channels()).toEqual([])
    // One line for the one failed write (the streamer key of a channel that isn't stored writes
    // nothing), with no path and no settings anywhere in what was logged.
    const logged = errors.mock.calls.map((call) => call.map(String).join(' '))
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatch(
      /^Config not saved \(add channel twitch:otherchannel\): .*\([A-Z0-9_]+\)$/u
    )
    expect(logged[0]).not.toContain(userData)
    expect(logged[0]).not.toContain('spammer')
  })

  it('a failed settings save logs one line, without the file path', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    breakWrites()
    store.setSettings({ devMode: true })
    expect(errors).toHaveBeenCalledOnce()
    expect(errors.mock.calls.flat().map(String).join(' ')).not.toContain(userData)
  })

  it('answers the reason it logged for a failed write, and nothing for a write that worked', () => {
    silenceErrors()
    const store = new ConfigStore()
    store.addChannel(CHANNEL)
    expect(
      writeOrLog(`add channel ${OTHER.id}`, () => {
        store.addChannel(OTHER)
      })
    ).toBeUndefined()
    breakWrites()
    const reason = writeOrLog(`remove channel ${CHANNEL.id}`, () => {
      store.removeChannel(CHANNEL.id)
    })
    expect(reason).toMatch(/^Couldn't write the settings file \([A-Z0-9_]+\)$/u)
    expect(reason).not.toContain(userData)
    expect(store.channels()).toEqual([CHANNEL, OTHER])
  })

  it('writes and logs nothing when the write succeeds', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new ConfigStore()
    writeOrLog(`add channel ${CHANNEL.id}`, () => {
      store.addChannel(CHANNEL)
    })
    expect(new ConfigStore().channels()).toEqual([CHANNEL])
    expect(errors).not.toHaveBeenCalled()
  })
})

describe.skipIf(!POSIX)('ConfigStore file modes on POSIX', () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777

  it('writes config.json private (0600), even over a world-readable file', () => {
    writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: {} }))
    chmodSync(CONFIG, 0o644)
    new ConfigStore().setSettings({ devMode: true })
    expect(modeOf(CONFIG)).toBe(0o600)
  })

  it('replaces a stale temp file instead of reusing its mode', () => {
    writeFileSync(TEMP, 'half-written junk')
    chmodSync(TEMP, 0o644)
    new ConfigStore().addChannel(CHANNEL)
    expect(modeOf(CONFIG)).toBe(0o600)
    expect(readdirSync(userData)).toEqual(['config.json'])
  })

  it('backs up a corrupt config private (0600), replacing an older world-readable copy', () => {
    writeFileSync(BACKUP, 'older corrupt bytes')
    chmodSync(BACKUP, 0o644)
    writeFileSync(CONFIG, '{ not json')
    chmodSync(CONFIG, 0o644)
    new ConfigStore()
    expect(readFileSync(BACKUP, 'utf8')).toBe('{ not json')
    expect(modeOf(BACKUP)).toBe(0o600)
  })
})
