import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Pins EmoteEngine's behaviour through its public API only. It was written before two changes:
// column scoping (each column resolves only its own and linked channels' emotes) and source tags
// on listed emotes. Assertions those two change carry one of three tags, and say what they pinned
// before once changed:
// - "library behaviour, changes with column scoping": one channel's emote rendering in another
//   channel's column, and the `library` tag.
// - "notification, changes with column scoping": the literal name 'shared' (name only), and
//   'shared' firing on a channel load or a channel's 7TV live update (this firing stops).
// - "list shape, changes with source tags": assertions on what `list` returns.
// Every other assertion holds unchanged across both.

// Keep the real `resolveActiveEmote` (SevenTvEvents uses it); fake only the fetchers.
vi.mock('@main/emotes/providers/sevenTv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/emotes/providers/sevenTv')>()
  return { ...actual, fetchSevenTvGlobal: vi.fn(), fetchSevenTvChannel: vi.fn() }
})
vi.mock('@main/emotes/providers/bttv', () => ({
  fetchBttvGlobal: vi.fn(),
  fetchBttvChannel: vi.fn()
}))
vi.mock('@main/emotes/providers/ffz', () => ({
  fetchFfzGlobal: vi.fn(),
  fetchFfzChannel: vi.fn()
}))
vi.mock('@main/debugLog', () => ({ debugLog: vi.fn() }))

import type { EmoteProvider, EmoteProviderSettings } from '@shared/model'
import { EmoteEngine, type EmoteScope, type IndexChange } from '@main/emotes/EmoteEngine'
import type { EventsSocket } from '@main/emotes/SevenTvEvents'
import { fetchBttvChannel, fetchBttvGlobal } from '@main/emotes/providers/bttv'
import { fetchFfzChannel, fetchFfzGlobal } from '@main/emotes/providers/ffz'
import { fetchSevenTvChannel, fetchSevenTvGlobal } from '@main/emotes/providers/sevenTv'
import type { ResolvedEmote } from '@main/emotes/types'

const OWN: EmoteScope = { platform: 'twitch', channelId: '41000001' }
const OTHER: EmoteScope = { platform: 'twitch', channelId: '41000002' }
const PEER: EmoteScope = { platform: 'youtube', channelId: 'UCpeerChannel0000000000a' }
const VIEWER: EmoteScope = { platform: 'youtube', channelId: 'UCviewerColumn000000000b' }
/** The account's own Twitch identity, as `loadUserEmotes` receives it. */
const USER: EmoteScope = { platform: 'twitch', channelId: '41000009' }

// notification, changed by column scoping (name only): 'shared' is now 'all'
const SHARED = 'all'
const SHARED_WINDOW_MS = 250

/** What one fake provider endpoint serves for a scope. */
interface Catalog {
  ffz?: ResolvedEmote[]
  bttv?: ResolvedEmote[]
  sevenTv?: ResolvedEmote[]
  sevenTvSetId?: string
}

const channelCatalogs = new Map<string, Catalog>()
let globalCatalog: Catalog = {}
const engines: EmoteEngine[] = []

function keyOf(scope: EmoteScope): string {
  return `${scope.platform}:${scope.channelId}`
}

function serve(scope: EmoteScope, catalog: Catalog): void {
  channelCatalogs.set(keyOf(scope), catalog)
}

/** An emote whose url names its provider and the layer it came from, so a lookup shows its winner. */
function emote(provider: EmoteProvider, code: string, origin: string): ResolvedEmote {
  return {
    code,
    provider,
    url: `https://cdn.example/${provider}/${origin}/${code}`,
    zeroWidth: false,
    animated: false
  }
}

function newEngine(
  providers?: () => EmoteProviderSettings,
  createSocket?: (url: string) => EventsSocket
): EmoteEngine {
  const engine = new EmoteEngine(createSocket, providers)
  engines.push(engine)
  return engine
}

/** The url `code` renders with when typed alone in `column`, or undefined when it stays text. */
function rendered(engine: EmoteEngine, code: string, column: EmoteScope): string | undefined {
  const [fragment] = engine.tokenize(
    [{ type: 'text', text: code }],
    column.platform,
    column.channelId
  )
  return fragment?.type === 'emote' ? fragment.url : undefined
}

interface Listed {
  code: string
  url: string
  tag: string
}

// list shape, changed with source tags: `list` answers `{ emotes, sources }`, and each emote's
// tag is its origin (`channel`, `linked`, `user` or `global`) where it was the scope tag.
function listed(engine: EmoteEngine, scope?: EmoteScope): Listed[] {
  return engine
    .list(scope)
    .emotes.map((entry) => ({ code: entry.code, url: entry.url, tag: entry.origin }))
}

function listedCodes(engine: EmoteEngine, scope?: EmoteScope): string[] {
  return listed(engine, scope).map((entry) => entry.code)
}

async function ensureLoaded(engine: EmoteEngine, scope: EmoteScope): Promise<void> {
  engine.ensureChannel(scope.platform, scope.channelId)
  await engine.whenChannelLoaded(scope)
}

function record(engine: EmoteEngine): IndexChange[] {
  const changes: IndexChange[] = []
  engine.onIndexChanged((changed) => {
    changes.push(changed)
  })
  return changes
}

function scopeChanges(changes: IndexChange[]): IndexChange[] {
  return changes.filter((changed) => changed !== SHARED)
}

function sharedCount(changes: IndexChange[]): number {
  return changes.filter((changed) => changed === SHARED).length
}

/** Let any queued 'shared' window close, then forget what was recorded so far. */
async function drain(changes: IndexChange[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
  changes.length = 0
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

type Listener = (event: { data?: unknown }) => void

class FakeSocket implements EventsSocket {
  closed = false
  readonly #listeners = new Map<string, Listener[]>()

  addEventListener(type: 'message' | 'close' | 'error', listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }

  send(): void {}

  close(): void {
    this.closed = true
  }

  frame(payload: unknown): void {
    for (const listener of this.#listeners.get('message') ?? []) {
      listener({ data: JSON.stringify(payload) })
    }
  }

  hello(): void {
    this.frame({ op: 1, t: 1, d: { heartbeat_interval: 30_000, session_id: 'session-1' } })
  }

  /** A live `emote_set.update` that adds one active emote to `setId`. */
  pushEmote(setId: string, emoteId: string, name: string): void {
    this.frame({
      op: 0,
      t: 2,
      d: {
        type: 'emote_set.update',
        body: {
          id: setId,
          kind: 2,
          pushed: [{ key: 'emotes', index: 0, value: { id: emoteId, name } }]
        }
      }
    })
  }
}

function sevenTvLiveUrl(emoteId: string): string {
  return `https://cdn.7tv.app/emote/${emoteId}/2x.webp`
}

function socketTracker(): { sockets: FakeSocket[]; create: () => FakeSocket } {
  const sockets: FakeSocket[] = []
  return {
    sockets,
    create: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  channelCatalogs.clear()
  globalCatalog = {}
  const catalogFor = (platform: string, id: string): Catalog =>
    channelCatalogs.get(`${platform}:${id}`) ?? {}
  vi.mocked(fetchFfzChannel)
    .mockReset()
    .mockImplementation((platform, id) => Promise.resolve(catalogFor(platform, id).ffz ?? []))
  vi.mocked(fetchBttvChannel)
    .mockReset()
    .mockImplementation((platform, id) => Promise.resolve(catalogFor(platform, id).bttv ?? []))
  vi.mocked(fetchSevenTvChannel)
    .mockReset()
    .mockImplementation((platform, id) => {
      const catalog = catalogFor(platform, id)
      return Promise.resolve({ setId: catalog.sevenTvSetId, emotes: catalog.sevenTv ?? [] })
    })
  vi.mocked(fetchFfzGlobal)
    .mockReset()
    .mockImplementation(() => Promise.resolve(globalCatalog.ffz ?? []))
  vi.mocked(fetchBttvGlobal)
    .mockReset()
    .mockImplementation(() => Promise.resolve(globalCatalog.bttv ?? []))
  vi.mocked(fetchSevenTvGlobal)
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ setId: globalCatalog.sevenTvSetId, emotes: globalCatalog.sevenTv ?? [] })
    )
})

afterEach(() => {
  for (const engine of engines.splice(0)) {
    engine.dispose()
  }
  vi.useRealTimers()
})

describe('EmoteEngine lookup precedence', () => {
  it("renders a column's own third-party emote over every other layer", async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'Clash', 'own')] })
    serve(PEER, { bttv: [emote('bttv', 'Clash', 'peer')] })
    globalCatalog = { bttv: [emote('bttv', 'Clash', 'global')] }
    await engine.loadGlobals()
    await ensureLoaded(engine, PEER)
    await ensureLoaded(engine, OWN)
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'Clash', 'twitch-channel')])
    engine.setTwitchGlobal([emote('twitch', 'Clash', 'twitch-global')])

    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/own/Clash')
  })

  it("leaves another channel's emote out of a column, which falls to global", async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'Clash', 'peer')] })
    globalCatalog = { bttv: [emote('bttv', 'Clash', 'global')] }
    await engine.loadGlobals()
    await ensureLoaded(engine, PEER)
    await ensureLoaded(engine, OWN)
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'Clash', 'twitch-channel')])
    engine.setTwitchGlobal([emote('twitch', 'Clash', 'twitch-global')])

    // library behaviour, changed by column scoping: was the peer channel's emote
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/global/Clash')
    // library behaviour, changed by column scoping: was the peer channel's emote
    expect(rendered(engine, 'Clash', VIEWER)).toBe('https://cdn.example/bttv/global/Clash')
  })

  it('renders third-party global over the Twitch channel and Twitch global layers', async () => {
    const engine = newEngine()
    globalCatalog = { sevenTv: [emote('7tv', 'Clash', 'global')] }
    await engine.loadGlobals()
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'Clash', 'twitch-channel')])
    engine.setTwitchGlobal([emote('twitch', 'Clash', 'twitch-global')])

    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/7tv/global/Clash')
  })

  it('renders the Twitch channel layer over Twitch global, in that Twitch room only', () => {
    const engine = newEngine()
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'Clash', 'twitch-channel')])
    engine.setTwitchGlobal([emote('twitch', 'Clash', 'twitch-global')])

    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/twitch/twitch-channel/Clash')
    expect(rendered(engine, 'Clash', OTHER)).toBe('https://cdn.example/twitch/twitch-global/Clash')
    expect(rendered(engine, 'Clash', VIEWER)).toBe('https://cdn.example/twitch/twitch-global/Clash')
  })

  it('ranks FFZ below BTTV below 7TV within a channel scope', async () => {
    const engine = newEngine()
    serve(OWN, {
      ffz: [
        emote('ffz', 'All3', 'own'),
        emote('ffz', 'FfzBttv', 'own'),
        emote('ffz', 'FfzOnly', 'own')
      ],
      bttv: [emote('bttv', 'All3', 'own'), emote('bttv', 'FfzBttv', 'own')],
      sevenTv: [emote('7tv', 'All3', 'own')]
    })
    await ensureLoaded(engine, OWN)

    expect(rendered(engine, 'All3', OWN)).toBe('https://cdn.example/7tv/own/All3')
    expect(rendered(engine, 'FfzBttv', OWN)).toBe('https://cdn.example/bttv/own/FfzBttv')
    expect(rendered(engine, 'FfzOnly', OWN)).toBe('https://cdn.example/ffz/own/FfzOnly')
  })

  it('ranks FFZ below BTTV below 7TV within the third-party global scope', async () => {
    const engine = newEngine()
    globalCatalog = {
      ffz: [emote('ffz', 'All3', 'global'), emote('ffz', 'FfzBttv', 'global')],
      bttv: [emote('bttv', 'All3', 'global'), emote('bttv', 'FfzBttv', 'global')],
      sevenTv: [emote('7tv', 'All3', 'global')]
    }
    await engine.loadGlobals()

    expect(rendered(engine, 'All3', VIEWER)).toBe('https://cdn.example/7tv/global/All3')
    expect(rendered(engine, 'FfzBttv', VIEWER)).toBe('https://cdn.example/bttv/global/FfzBttv')
  })

  it("ranks the account's own emotes over every loaded channel's in other columns", async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'Clash', 'peer')] })
    serve(USER, { bttv: [emote('bttv', 'Clash', 'user')] })
    await ensureLoaded(engine, PEER)
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    expect(rendered(engine, 'Clash', VIEWER)).toBe('https://cdn.example/bttv/user/Clash')
    // The column's own emote still wins in its own column.
    expect(rendered(engine, 'Clash', PEER)).toBe('https://cdn.example/bttv/peer/Clash')
  })

  it("ranks the account's own emotes over third-party global", async () => {
    const engine = newEngine()
    globalCatalog = { sevenTv: [emote('7tv', 'Clash', 'global')] }
    serve(USER, { bttv: [emote('bttv', 'Clash', 'user')] })
    await engine.loadGlobals()
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    expect(rendered(engine, 'Clash', VIEWER)).toBe('https://cdn.example/bttv/user/Clash')
  })

  it('renders neither of two other channels that define one code in a third column', async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'Clash', 'peer')] })
    serve(OTHER, { bttv: [emote('bttv', 'Clash', 'other')] })
    await ensureLoaded(engine, PEER)
    await ensureLoaded(engine, OTHER)

    // library behaviour, changed by column scoping: was the channel loaded last
    expect(rendered(engine, 'Clash', VIEWER)).toBeUndefined()
    // Both loaded: each channel's own column renders and lists its own Clash.
    expect(rendered(engine, 'Clash', PEER)).toBe('https://cdn.example/bttv/peer/Clash')
    expect(rendered(engine, 'Clash', OTHER)).toBe('https://cdn.example/bttv/other/Clash')
    expect(listedCodes(engine, PEER)).toEqual(['Clash'])
    expect(listedCodes(engine, OTHER)).toEqual(['Clash'])
  })
})

describe('EmoteEngine list', () => {
  it('lists own emotes as channel then the global layers as global, each code once', async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'OwnOnly', 'own'), emote('bttv', 'Clash', 'own')] })
    globalCatalog = {
      sevenTv: [emote('7tv', 'Clash', 'global'), emote('7tv', 'GlobalOnly', 'global')]
    }
    await engine.loadGlobals()
    await ensureLoaded(engine, OWN)
    engine.setTwitchGlobal([
      emote('twitch', 'Clash', 'twitch-global'),
      emote('twitch', 'Kappa', 'tg')
    ])

    // list shape, changes with source tags
    expect(listed(engine, OWN)).toEqual([
      { code: 'OwnOnly', url: 'https://cdn.example/bttv/own/OwnOnly', tag: 'channel' },
      { code: 'Clash', url: 'https://cdn.example/bttv/own/Clash', tag: 'channel' },
      { code: 'GlobalOnly', url: 'https://cdn.example/7tv/global/GlobalOnly', tag: 'global' },
      { code: 'Kappa', url: 'https://cdn.example/twitch/tg/Kappa', tag: 'global' }
    ])
  })

  it("lists no other channel's emotes in a column, only the global one of that code", async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'Clash', 'peer')] })
    globalCatalog = { bttv: [emote('bttv', 'Clash', 'global')] }
    await engine.loadGlobals()
    await ensureLoaded(engine, PEER)

    // library behaviour, changed by column scoping: was the peer channel's emote, tagged library
    expect(listed(engine, VIEWER)).toEqual([
      { code: 'Clash', url: 'https://cdn.example/bttv/global/Clash', tag: 'global' }
    ])
    // library behaviour, changed by column scoping: was the peer channel's emote, tagged library
    expect(listed(engine, OWN)).toEqual([
      { code: 'Clash', url: 'https://cdn.example/bttv/global/Clash', tag: 'global' }
    ])
  })

  it("lists the account's own emotes tagged user", async () => {
    const engine = newEngine()
    serve(USER, { sevenTv: [emote('7tv', 'MyEmote', 'user')] })
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    // library behaviour, changes with column scoping
    // list shape, changed with source tags: the tag is the `user` origin, where it was `library`.
    expect(listed(engine, VIEWER)).toEqual([
      { code: 'MyEmote', url: 'https://cdn.example/7tv/user/MyEmote', tag: 'user' }
    ])
  })

  it('lists third-party global ahead of the Twitch channel emote of that code, as tokenize ranks them', async () => {
    const engine = newEngine()
    globalCatalog = { bttv: [emote('bttv', 'Clash', 'global')] }
    await engine.loadGlobals()
    engine.setTwitchChannel(OWN.channelId, [
      emote('twitch', 'Clash', 'twitch-channel'),
      emote('twitch', 'SubOnly', 'twitch-channel')
    ])

    // list order, changed: the list follows the order chat resolves a word in. It used to put the
    // Twitch channel's emote ahead of third-party global, so the picker offered an image the word
    // did not render as. A Twitch channel emote nothing outranks is still listed, as channel.
    expect(listed(engine, OWN)).toEqual([
      { code: 'Clash', url: 'https://cdn.example/bttv/global/Clash', tag: 'global' },
      { code: 'SubOnly', url: 'https://cdn.example/twitch/twitch-channel/SubOnly', tag: 'channel' }
    ])
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/global/Clash')
    expect(rendered(engine, 'SubOnly', OWN)).toBe(
      'https://cdn.example/twitch/twitch-channel/SubOnly'
    )
  })

  it("lists a YouTube channel's member emoji in that column only, without tokenizing them", () => {
    const engine = newEngine()
    engine.setYouTubeEmojis(VIEWER.channelId, [emote('youtube', ':member:', 'yt')])

    // list shape, changes with source tags
    expect(listed(engine, VIEWER)).toEqual([
      { code: ':member:', url: 'https://cdn.example/youtube/yt/:member:', tag: 'channel' }
    ])
    expect(listedCodes(engine, PEER)).toEqual([])
    expect(rendered(engine, ':member:', VIEWER)).toBeUndefined()
  })

  it('lists no loaded channel, only the globals, when given no scope', async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'OwnOnly', 'own')] })
    globalCatalog = { bttv: [emote('bttv', 'GlobalOnly', 'global')] }
    await engine.loadGlobals()
    await ensureLoaded(engine, OWN)
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'SubOnly', 'twitch-channel')])
    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])

    // library behaviour, changed by column scoping: was the loaded channel's emote as library
    // list shape, changed with source tags: the `library` tag is gone; a channel's emote would be
    // tagged `channel` or `linked`, so every tag but `global` is checked here.
    expect(listed(engine).filter((entry) => entry.tag !== 'global')).toEqual([])
    // list shape, changes with source tags
    expect(listed(engine).filter((entry) => entry.tag === 'global')).toEqual([
      { code: 'GlobalOnly', url: 'https://cdn.example/bttv/global/GlobalOnly', tag: 'global' },
      { code: 'Kappa', url: 'https://cdn.example/twitch/tg/Kappa', tag: 'global' }
    ])
  })
})

describe('EmoteEngine index-change notifications', () => {
  it("reports a channel load's own scope at once and nothing for every column", async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'OwnOnly', 'own')] })
    const changes = record(engine)

    await ensureLoaded(engine, OWN)
    expect(scopeChanges(changes)).toEqual([OWN])
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(0)

    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS - 1)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    // notification, changed by column scoping: a channel load no longer fires it (was 1)
    expect(sharedCount(changes)).toBe(0)
    expect(scopeChanges(changes)).toEqual([OWN])
  })

  const sharedOnly: Array<[string, (engine: EmoteEngine) => Promise<void> | void]> = [
    ['loadGlobals', (engine) => engine.loadGlobals()],
    ['loadUserEmotes', (engine) => engine.loadUserEmotes(USER.platform, USER.channelId)],
    ['clearUserEmotes', (engine) => engine.clearUserEmotes()],
    ['setTwitchGlobal', (engine) => engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])],
    ['clearTwitch', (engine) => engine.clearTwitch()],
    ['applyProviderSettings', (engine) => engine.applyProviderSettings()]
  ]

  it.each(sharedOnly)('%s reports only the shared layer, once', async (_name, act) => {
    const engine = newEngine()
    serve(USER, { bttv: [emote('bttv', 'MyEmote', 'user')] })
    const changes = record(engine)

    await act(engine)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(0)
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(1)
    expect(scopeChanges(changes)).toEqual([])
  })

  it('coalesces every shared change inside one window into one notification', async () => {
    const engine = newEngine()
    const changes = record(engine)

    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])
    engine.clearUserEmotes()
    engine.clearTwitch()
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(1)

    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(2)
  })

  it('reports a Twitch channel catalog synchronously as its scope, without the shared layer', async () => {
    const engine = newEngine()
    const changes = record(engine)

    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'SubOnly', 'twitch-channel')])
    expect(changes).toEqual([OWN])
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([OWN])
  })

  it('reports nothing for a YouTube member-emoji catalog', async () => {
    const engine = newEngine()
    const changes = record(engine)

    engine.setYouTubeEmojis(VIEWER.channelId, [emote('youtube', ':member:', 'yt')])
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([])
  })

  it('reports nothing when an ensured, already-loaded channel is ensured again', async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'OwnOnly', 'own')] })
    const changes = record(engine)
    await ensureLoaded(engine, OWN)
    await drain(changes)

    await ensureLoaded(engine, OWN)
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([])
  })

  it('drops a queued shared notification on dispose', async () => {
    const engine = newEngine()
    const changes = record(engine)

    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])
    engine.dispose()
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([])
  })

  it("reports a channel's 7TV live update as its scope at once and nothing more", async () => {
    const tracker = socketTracker()
    const engine = newEngine(undefined, tracker.create)
    serve(OWN, { sevenTv: [emote('7tv', 'OwnOnly', 'own')], sevenTvSetId: 'set-own' })
    const changes = record(engine)
    await ensureLoaded(engine, OWN)
    await drain(changes)
    const [socket] = tracker.sockets
    socket?.hello()

    socket?.pushEmote('set-own', 'emote-live-1', 'LiveEmote')
    expect(scopeChanges(changes)).toEqual([OWN])
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changed by column scoping: a channel's live update stops firing it (was 1)
    expect(sharedCount(changes)).toBe(0)
    expect(rendered(engine, 'LiveEmote', OWN)).toBe(sevenTvLiveUrl('emote-live-1'))
    // library behaviour, changed by column scoping: was the channel's live emote
    expect(rendered(engine, 'LiveEmote', VIEWER)).toBeUndefined()
  })

  it('reports a 7TV live update to the global set as the shared layer only', async () => {
    const tracker = socketTracker()
    const engine = newEngine(undefined, tracker.create)
    globalCatalog = { sevenTv: [emote('7tv', 'GlobalOnly', 'global')], sevenTvSetId: 'set-global' }
    const changes = record(engine)
    await engine.loadGlobals()
    await drain(changes)
    const [socket] = tracker.sockets
    socket?.hello()

    socket?.pushEmote('set-global', 'emote-live-2', 'LiveGlobal')
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(1)
    expect(scopeChanges(changes)).toEqual([])
    expect(rendered(engine, 'LiveGlobal', VIEWER)).toBe(sevenTvLiveUrl('emote-live-2'))
  })

  it("reports a 7TV live update to the account's own set as the shared layer only", async () => {
    const tracker = socketTracker()
    const engine = newEngine(undefined, tracker.create)
    serve(USER, { sevenTv: [emote('7tv', 'MyEmote', 'user')], sevenTvSetId: 'set-user' })
    const changes = record(engine)
    await engine.loadUserEmotes(USER.platform, USER.channelId)
    await drain(changes)
    const [socket] = tracker.sockets
    socket?.hello()

    socket?.pushEmote('set-user', 'emote-live-3', 'LiveMine')
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(1)
    expect(scopeChanges(changes)).toEqual([])
    expect(rendered(engine, 'LiveMine', VIEWER)).toBe(sevenTvLiveUrl('emote-live-3'))
  })
})

describe('EmoteEngine releaseChannel and late loads', () => {
  it('stops a released channel rendering anywhere and reports the shared layer, not its scope', async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'PeerOnly', 'peer')] })
    const changes = record(engine)
    await ensureLoaded(engine, PEER)
    // library behaviour, changed by column scoping: was the peer channel's emote
    expect(rendered(engine, 'PeerOnly', VIEWER)).toBeUndefined()
    await drain(changes)

    engine.releaseChannel(PEER.platform, PEER.channelId)
    expect(rendered(engine, 'PeerOnly', PEER)).toBeUndefined()
    expect(rendered(engine, 'PeerOnly', VIEWER)).toBeUndefined()
    expect(listedCodes(engine, PEER)).toEqual([])
    expect(listedCodes(engine)).toEqual([])
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    // notification, changes with column scoping (name only)
    expect(sharedCount(changes)).toBe(1)
    expect(scopeChanges(changes)).toEqual([])
  })

  it('keeps the other loaded channels in other columns when one is released', async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'PeerOnly', 'peer')] })
    serve(OTHER, { bttv: [emote('bttv', 'OtherOnly', 'other')] })
    await ensureLoaded(engine, PEER)
    await ensureLoaded(engine, OTHER)

    engine.releaseChannel(OTHER.platform, OTHER.channelId)
    expect(rendered(engine, 'OtherOnly', VIEWER)).toBeUndefined()
    // library behaviour, changed by column scoping: was the peer channel's emote
    expect(rendered(engine, 'PeerOnly', VIEWER)).toBeUndefined()
    // The survivor is still loaded: its own column renders and lists its emote.
    expect(rendered(engine, 'PeerOnly', PEER)).toBe('https://cdn.example/bttv/peer/PeerOnly')
    expect(listedCodes(engine, PEER)).toEqual(['PeerOnly'])
    expect(listedCodes(engine, OTHER)).toEqual([])
  })

  it('reports nothing when releasing a channel that never loaded', async () => {
    const engine = newEngine()
    const changes = record(engine)

    engine.releaseChannel(OWN.platform, OWN.channelId)
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([])
  })

  it('applies and reports nothing for a load that lands after its channel was released', async () => {
    const engine = newEngine()
    const gate = deferred<ResolvedEmote[]>()
    vi.mocked(fetchBttvChannel).mockImplementationOnce(() => gate.promise)
    const changes = record(engine)

    engine.ensureChannel(PEER.platform, PEER.channelId)
    engine.releaseChannel(PEER.platform, PEER.channelId)
    gate.resolve([emote('bttv', 'PeerOnly', 'peer')])
    await engine.whenChannelLoaded(PEER)
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)

    expect(rendered(engine, 'PeerOnly', PEER)).toBeUndefined()
    expect(rendered(engine, 'PeerOnly', VIEWER)).toBeUndefined()
    expect(listedCodes(engine)).toEqual([])
    expect(changes).toEqual([])
  })

  it('loads a released channel afresh when it is ensured again', async () => {
    const engine = newEngine()
    serve(PEER, { bttv: [emote('bttv', 'PeerOnly', 'peer')] })
    await ensureLoaded(engine, PEER)
    engine.releaseChannel(PEER.platform, PEER.channelId)

    await ensureLoaded(engine, PEER)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    expect(rendered(engine, 'PeerOnly', PEER)).toBe('https://cdn.example/bttv/peer/PeerOnly')
  })

  it("ignores a 7TV live update for a released channel's set", async () => {
    const tracker = socketTracker()
    const engine = newEngine(undefined, tracker.create)
    serve(PEER, { sevenTv: [emote('7tv', 'PeerOnly', 'peer')], sevenTvSetId: 'set-peer' })
    const changes = record(engine)
    await ensureLoaded(engine, PEER)
    const [socket] = tracker.sockets
    socket?.hello()
    engine.releaseChannel(PEER.platform, PEER.channelId)
    await drain(changes)

    socket?.pushEmote('set-peer', 'emote-live-4', 'LateLive')
    await vi.advanceTimersByTimeAsync(SHARED_WINDOW_MS)
    expect(changes).toEqual([])
    expect(rendered(engine, 'LateLive', PEER)).toBeUndefined()
  })
})

describe('EmoteEngine user layer', () => {
  it("renders the account's own emotes in every column, below a column's own", async () => {
    const engine = newEngine()
    serve(USER, { sevenTv: [emote('7tv', 'MyEmote', 'user'), emote('7tv', 'Clash', 'user')] })
    serve(OWN, { bttv: [emote('bttv', 'Clash', 'own')] })
    await ensureLoaded(engine, OWN)
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    expect(rendered(engine, 'MyEmote', VIEWER)).toBe('https://cdn.example/7tv/user/MyEmote')
    expect(rendered(engine, 'MyEmote', OWN)).toBe('https://cdn.example/7tv/user/MyEmote')
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/own/Clash')
  })

  it("replaces the previous identity's emotes when loaded for a new identity", async () => {
    const engine = newEngine()
    serve(USER, { bttv: [emote('bttv', 'FirstMine', 'user')] })
    serve(OTHER, { bttv: [emote('bttv', 'SecondMine', 'other')] })
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    await engine.loadUserEmotes(OTHER.platform, OTHER.channelId)
    expect(rendered(engine, 'FirstMine', VIEWER)).toBeUndefined()
    expect(rendered(engine, 'SecondMine', VIEWER)).toBe('https://cdn.example/bttv/other/SecondMine')
  })

  it("keeps the newer identity when an older identity's load lands last", async () => {
    const engine = newEngine()
    const gate = deferred<ResolvedEmote[]>()
    vi.mocked(fetchBttvChannel).mockImplementationOnce(() => gate.promise)
    serve(OTHER, { bttv: [emote('bttv', 'SecondMine', 'other')] })

    const first = engine.loadUserEmotes(USER.platform, USER.channelId)
    await engine.loadUserEmotes(OTHER.platform, OTHER.channelId)
    gate.resolve([emote('bttv', 'FirstMine', 'user')])
    await first

    expect(rendered(engine, 'FirstMine', VIEWER)).toBeUndefined()
    expect(rendered(engine, 'SecondMine', VIEWER)).toBe('https://cdn.example/bttv/other/SecondMine')
  })

  it("clearUserEmotes removes the account's emotes and uncovers the layer below", async () => {
    const engine = newEngine()
    globalCatalog = { bttv: [emote('bttv', 'Clash', 'global')] }
    serve(USER, { bttv: [emote('bttv', 'Clash', 'user'), emote('bttv', 'MyEmote', 'user')] })
    await engine.loadGlobals()
    await engine.loadUserEmotes(USER.platform, USER.channelId)

    engine.clearUserEmotes()
    expect(rendered(engine, 'MyEmote', VIEWER)).toBeUndefined()
    expect(rendered(engine, 'Clash', VIEWER)).toBe('https://cdn.example/bttv/global/Clash')
    expect(listedCodes(engine, VIEWER)).toEqual(['Clash'])
  })

  it('applies nothing from a user load still in flight when clearUserEmotes runs', async () => {
    const engine = newEngine()
    const gate = deferred<ResolvedEmote[]>()
    vi.mocked(fetchBttvChannel).mockImplementationOnce(() => gate.promise)

    const loading = engine.loadUserEmotes(USER.platform, USER.channelId)
    engine.clearUserEmotes()
    gate.resolve([emote('bttv', 'MyEmote', 'user')])
    await loading

    expect(rendered(engine, 'MyEmote', VIEWER)).toBeUndefined()
  })
})

describe('EmoteEngine Twitch native catalogs', () => {
  it('setTwitchGlobal replaces the whole Twitch global catalog', () => {
    const engine = newEngine()
    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])

    engine.setTwitchGlobal([emote('twitch', 'PogChamp', 'tg')])
    expect(rendered(engine, 'Kappa', VIEWER)).toBeUndefined()
    expect(rendered(engine, 'PogChamp', VIEWER)).toBe('https://cdn.example/twitch/tg/PogChamp')
  })

  it("setTwitchChannel replaces only that room's catalog", () => {
    const engine = newEngine()
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'OwnSub', 'twitch-channel')])
    engine.setTwitchChannel(OTHER.channelId, [emote('twitch', 'OtherSub', 'twitch-channel')])

    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'NewSub', 'twitch-channel')])
    expect(rendered(engine, 'OwnSub', OWN)).toBeUndefined()
    expect(rendered(engine, 'NewSub', OWN)).toBe('https://cdn.example/twitch/twitch-channel/NewSub')
    expect(rendered(engine, 'OtherSub', OTHER)).toBe(
      'https://cdn.example/twitch/twitch-channel/OtherSub'
    )
  })

  it('clearTwitch drops Twitch global and every Twitch channel catalog, nothing else', async () => {
    const engine = newEngine()
    globalCatalog = { bttv: [emote('bttv', 'GlobalOnly', 'global')] }
    await engine.loadGlobals()
    engine.setTwitchGlobal([emote('twitch', 'Kappa', 'tg')])
    engine.setTwitchChannel(OWN.channelId, [emote('twitch', 'OwnSub', 'twitch-channel')])
    engine.setTwitchChannel(OTHER.channelId, [emote('twitch', 'OtherSub', 'twitch-channel')])

    engine.clearTwitch()
    expect(rendered(engine, 'Kappa', OWN)).toBeUndefined()
    expect(rendered(engine, 'OwnSub', OWN)).toBeUndefined()
    expect(rendered(engine, 'OtherSub', OTHER)).toBeUndefined()
    expect(rendered(engine, 'GlobalOnly', OWN)).toBe('https://cdn.example/bttv/global/GlobalOnly')
    expect(listedCodes(engine, OWN)).toEqual(['GlobalOnly'])
  })
})

describe('EmoteEngine applyProviderSettings', () => {
  it('drops a disabled provider from every layer before the re-fetch settles', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }
    const engine = newEngine(() => providers)
    globalCatalog = { sevenTv: [emote('7tv', 'GlobalSeven', 'global')] }
    serve(OWN, { bttv: [emote('bttv', 'Clash', 'own')], sevenTv: [emote('7tv', 'Clash', 'own')] })
    serve(USER, { sevenTv: [emote('7tv', 'MySeven', 'user')] })
    await engine.loadGlobals()
    await ensureLoaded(engine, OWN)
    await engine.loadUserEmotes(USER.platform, USER.channelId)
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/7tv/own/Clash')

    providers.sevenTv = false
    const applying = engine.applyProviderSettings()
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/own/Clash')
    expect(rendered(engine, 'GlobalSeven', OWN)).toBeUndefined()
    expect(rendered(engine, 'MySeven', OWN)).toBeUndefined()
    await applying
    expect(rendered(engine, 'Clash', OWN)).toBe('https://cdn.example/bttv/own/Clash')
  })

  it('re-fetches the globals, every ensured channel and the account scope once each', async () => {
    const engine = newEngine()
    await engine.loadGlobals()
    await ensureLoaded(engine, OWN)
    await ensureLoaded(engine, PEER)
    await engine.loadUserEmotes(USER.platform, USER.channelId)
    vi.mocked(fetchBttvGlobal).mockClear()
    vi.mocked(fetchBttvChannel).mockClear()

    await engine.applyProviderSettings()
    expect(fetchBttvGlobal).toHaveBeenCalledTimes(1)
    expect(
      vi
        .mocked(fetchBttvChannel)
        .mock.calls.map(([platform, id]) => `${platform}:${id}`)
        .sort()
    ).toEqual([keyOf(OWN), keyOf(PEER), keyOf(USER)].sort())
  })

  it('fetches nothing for scopes never loaded, and skips disabled providers', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: false, ffz: true }
    const engine = newEngine(() => providers)
    await ensureLoaded(engine, OWN)
    vi.mocked(fetchFfzChannel).mockClear()

    await engine.applyProviderSettings()
    expect(fetchFfzGlobal).not.toHaveBeenCalled()
    expect(fetchBttvChannel).not.toHaveBeenCalled()
    expect(fetchFfzChannel).toHaveBeenCalledTimes(1)
  })

  it("keeps a provider's previous list for a scope when its re-fetch fails", async () => {
    const engine = newEngine()
    serve(OWN, { bttv: [emote('bttv', 'OwnOnly', 'own')] })
    await ensureLoaded(engine, OWN)
    vi.mocked(fetchBttvChannel).mockRejectedValueOnce(new Error('offline'))

    await engine.applyProviderSettings()
    expect(rendered(engine, 'OwnOnly', OWN)).toBe('https://cdn.example/bttv/own/OwnOnly')
  })

  it('closes the 7TV socket when 7TV is disabled and opens a fresh one when re-enabled', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }
    const tracker = socketTracker()
    const engine = newEngine(() => providers, tracker.create)
    serve(OWN, { sevenTv: [emote('7tv', 'OwnSeven', 'own')], sevenTvSetId: 'set-own' })
    await ensureLoaded(engine, OWN)
    expect(tracker.sockets).toHaveLength(1)

    providers.sevenTv = false
    await engine.applyProviderSettings()
    expect(tracker.sockets[0]?.closed).toBe(true)
    expect(tracker.sockets).toHaveLength(1)

    providers.sevenTv = true
    await engine.applyProviderSettings()
    expect(tracker.sockets).toHaveLength(2)
    expect(rendered(engine, 'OwnSeven', OWN)).toBe('https://cdn.example/7tv/own/OwnSeven')
  })
})
