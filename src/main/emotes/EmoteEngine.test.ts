import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@main/emotes/providers/sevenTv', () => ({
  fetchSevenTvGlobal: vi.fn().mockResolvedValue({ setId: undefined, emotes: [] }),
  fetchSevenTvChannel: vi.fn().mockResolvedValue({ setId: undefined, emotes: [] })
}))
vi.mock('@main/emotes/providers/bttv', () => ({
  fetchBttvGlobal: vi.fn().mockResolvedValue([]),
  fetchBttvChannel: vi.fn().mockResolvedValue([])
}))
vi.mock('@main/emotes/providers/ffz', () => ({
  fetchFfzGlobal: vi.fn().mockResolvedValue([]),
  fetchFfzChannel: vi.fn().mockResolvedValue([])
}))
vi.mock('@main/debugLog', () => ({ debugLog: vi.fn() }))

import type { EmoteProviderSettings, Fragment, HiddenSevenTvSet } from '@shared/model'
import { debugLog } from '@main/debugLog'
import {
  EmoteEngine,
  type ColumnInputs,
  type EmoteScope,
  type IndexChange
} from '@main/emotes/EmoteEngine'
import type { EventsSocket } from '@main/emotes/SevenTvEvents'
import { fetchBttvChannel, fetchBttvGlobal } from '@main/emotes/providers/bttv'
import { fetchFfzChannel, fetchFfzGlobal } from '@main/emotes/providers/ffz'
import { fetchSevenTvChannel, fetchSevenTvGlobal } from '@main/emotes/providers/sevenTv'
import type { ResolvedEmote } from '@main/emotes/types'

function twitchEmote(code: string): ResolvedEmote {
  return { code, provider: 'twitch', url: `http://cdn/${code}`, zeroWidth: false, animated: false }
}

function sevenTvEmote(code: string): ResolvedEmote {
  return { code, provider: '7tv', url: `http://e/${code}`, zeroWidth: false, animated: false }
}

function bttvEmote(code: string): ResolvedEmote {
  return { code, provider: 'bttv', url: `http://b/${code}`, zeroWidth: false, animated: false }
}

/** Let queued microtasks run without letting any timer fire — "did it resolve this tick?". */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('EmoteEngine Twitch emotes', () => {
  it('tokenizes Twitch global emotes in any column (including YouTube)', () => {
    const engine = new EmoteEngine()
    engine.setTwitchGlobal([twitchEmote('Kappa')])

    const out = engine.tokenize(
      [{ type: 'text', text: 'hi Kappa' }],
      'youtube',
      'UCxyz0000000000000000000'
    )

    expect(out).toEqual([
      { type: 'text', text: 'hi ' },
      {
        type: 'emote',
        code: 'Kappa',
        url: 'http://cdn/Kappa',
        provider: 'twitch',
        zeroWidth: false,
        animated: false,
        matched: true
      }
    ])
  })

  it('leaves verbatim text fragments untouched even when they match an emote code', () => {
    const engine = new EmoteEngine()
    engine.setTwitchGlobal([twitchEmote('1984')])

    // A cheer's bits amount rides as verbatim text — a numeric emote code must not eat it.
    const out = engine.tokenize(
      [
        { type: 'text', text: '1984', verbatim: true },
        { type: 'text', text: ' 1984' }
      ],
      'twitch',
      '123'
    )

    expect(out[0]).toEqual({ type: 'text', text: '1984', verbatim: true })
    expect(out[2]).toMatchObject({ type: 'emote', code: '1984' })
  })

  it('applies Twitch channel emotes only in that Twitch room', () => {
    const engine = new EmoteEngine()
    engine.setTwitchChannel('123', [twitchEmote('subEmote')])

    const inRoom = engine.tokenize([{ type: 'text', text: 'subEmote' }], 'twitch', '123')
    const otherRoom = engine.tokenize([{ type: 'text', text: 'subEmote' }], 'twitch', '999')

    expect(inRoom[0]).toMatchObject({ type: 'emote', code: 'subEmote' })
    expect(otherRoom).toEqual([{ type: 'text', text: 'subEmote' }])
  })

  it('lists Twitch global emotes as global in every scope, channel ones only for that room', () => {
    const engine = new EmoteEngine()
    engine.setTwitchGlobal([twitchEmote('Kappa')])
    engine.setTwitchChannel('123', [twitchEmote('subEmote')])

    const twitchScope = engine.list({ platform: 'twitch', channelId: '123' }).emotes
    expect(twitchScope).toContainEqual(
      expect.objectContaining({ code: 'subEmote', origin: 'channel', source: 'twitch:123' })
    )
    expect(twitchScope).toContainEqual(
      expect.objectContaining({ code: 'Kappa', origin: 'global', source: 'global' })
    )

    const youtubeScope = engine.list({
      platform: 'youtube',
      channelId: 'UCxyz0000000000000000000'
    }).emotes
    expect(youtubeScope.map((e) => e.code)).toContain('Kappa')
    expect(youtubeScope.map((e) => e.code)).not.toContain('subEmote')
  })

  it('clearTwitch drops the Twitch catalog', () => {
    const engine = new EmoteEngine()
    engine.setTwitchGlobal([twitchEmote('Kappa')])
    engine.clearTwitch()

    expect(engine.tokenize([{ type: 'text', text: 'Kappa' }], 'twitch', '1')).toEqual([
      { type: 'text', text: 'Kappa' }
    ])
  })
})

// The account's own emotes are the one channel set that still applies in every column. The
// everywhere-library of every open channel's emotes is gone; `list` tags the account's emotes
// with the `user` origin and source.
describe("EmoteEngine account's own emotes", () => {
  it("renders the account's own 7TV emotes in every column, tagged user", async () => {
    vi.mocked(fetchSevenTvChannel).mockResolvedValueOnce({
      setId: undefined,
      emotes: [sevenTvEmote('glorpass')]
    })
    const engine = new EmoteEngine()
    await engine.loadUserEmotes('twitch', '578762718')

    // Used as text in a YouTube chat — still tokenized (the account's emotes apply everywhere).
    const out = engine.tokenize(
      [{ type: 'text', text: 'gg glorpass' }],
      'youtube',
      'UCxyz0000000000000000000'
    )
    expect(out).toContainEqual(expect.objectContaining({ type: 'emote', code: 'glorpass' }))

    // And it shows in the picker for any column, with or without a resolved scope.
    const fromUser = expect.objectContaining({ code: 'glorpass', origin: 'user', source: 'user' })
    const listed = engine.list({ platform: 'youtube', channelId: 'UCxyz0000000000000000000' })
    expect(listed.emotes).toContainEqual(fromUser)
    expect(engine.list().emotes).toContainEqual(fromUser)
  })

  it('clearUserEmotes removes them from every column', async () => {
    vi.mocked(fetchSevenTvChannel).mockResolvedValueOnce({
      setId: undefined,
      emotes: [sevenTvEmote('glorpass')]
    })
    const engine = new EmoteEngine()
    await engine.loadUserEmotes('twitch', '1')
    engine.clearUserEmotes()

    expect(
      engine.tokenize([{ type: 'text', text: 'glorpass' }], 'youtube', 'UCxyz0000000000000000000')
    ).toEqual([{ type: 'text', text: 'glorpass' }])
  })
})

describe('EmoteEngine provider toggles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(fetchBttvGlobal).mockResolvedValue([bttvEmote('catJAM')])
    vi.mocked(fetchBttvChannel).mockResolvedValue([bttvEmote('chanJAM')])
  })

  afterEach(() => {
    vi.mocked(fetchBttvGlobal).mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockResolvedValue([])
  })

  it('skips a disabled provider entirely: no fetches, nothing listed or tokenized', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: false, ffz: true }
    const engine = new EmoteEngine(undefined, () => providers)
    await engine.loadGlobals()
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))
    await engine.loadUserEmotes('twitch', '578762718')

    expect(fetchBttvGlobal).not.toHaveBeenCalled()
    expect(fetchBttvChannel).not.toHaveBeenCalled()
    expect(fetchFfzGlobal).toHaveBeenCalled()
    expect(engine.tokenize([{ type: 'text', text: 'catJAM chanJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'catJAM chanJAM' }
    ])
    expect(engine.list({ platform: 'twitch', channelId: '123' }).emotes).toEqual([])
  })

  it('applyProviderSettings drops a disabled provider from every scope immediately', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }
    const engine = new EmoteEngine(undefined, () => providers)
    await engine.loadGlobals()
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))
    expect(engine.tokenize([{ type: 'text', text: 'catJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'catJAM' })
    ])

    providers.bttv = false
    const applied = engine.applyProviderSettings()
    // The drop is synchronous — no waiting on the re-fetches.
    expect(engine.tokenize([{ type: 'text', text: 'catJAM chanJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'catJAM chanJAM' }
    ])
    await applied
    expect(engine.list({ platform: 'twitch', channelId: '123' }).emotes).toEqual([])
  })

  it('applyProviderSettings re-fetches every known scope when a provider comes back', async () => {
    const providers: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }
    const engine = new EmoteEngine(undefined, () => providers)
    await engine.loadGlobals()
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))

    providers.bttv = false
    await engine.applyProviderSettings()
    providers.bttv = true
    await engine.applyProviderSettings()

    expect(fetchBttvGlobal).toHaveBeenCalledTimes(2)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    expect(engine.tokenize([{ type: 'text', text: 'catJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'catJAM' })
    ])
    expect(engine.list({ platform: 'twitch', channelId: '123' }).emotes).toContainEqual(
      expect.objectContaining({ code: 'chanJAM', origin: 'channel', source: 'twitch:123' })
    )
  })

  it('refreshEmotes re-fetches globals and every channel scope on demand', async () => {
    const engine = new EmoteEngine(undefined, () => ({ sevenTv: true, bttv: true, ffz: true }))
    await engine.loadGlobals()
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchBttvGlobal).toHaveBeenCalledTimes(1)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

    await engine.refreshEmotes()

    expect(fetchBttvGlobal).toHaveBeenCalledTimes(2)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toContainEqual(
      expect.objectContaining({ type: 'emote', code: 'chanJAM' })
    )
  })
})

describe('EmoteEngine bootstrap failure retry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    vi.mocked(fetchFfzGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvGlobal).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries a failed channel bootstrap and starts the 7TV watch when the set id arrives', async () => {
    vi.mocked(fetchFfzChannel).mockRejectedValueOnce(new Error('offline'))
    vi.mocked(fetchBttvChannel).mockRejectedValueOnce(new Error('offline'))
    vi.mocked(fetchSevenTvChannel)
      .mockResolvedValue({ setId: 'set-late', emotes: [sevenTvEmote('LateEmote')] })
      .mockRejectedValueOnce(new Error('offline'))
    const sockets: EventsSocket[] = []
    const engine = new EmoteEngine(() => {
      const socket: EventsSocket = { send: () => {}, close: () => {}, addEventListener: () => {} }
      sockets.push(socket)
      return socket
    })

    engine.ensureChannel('twitch', '123')
    await vi.advanceTimersByTimeAsync(1)
    expect(engine.tokenize([{ type: 'text', text: 'LateEmote' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'LateEmote' }
    ])
    expect(sockets).toHaveLength(0) // no set id learned yet → no EventAPI watch

    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchSevenTvChannel).toHaveBeenCalledTimes(2)
    expect(engine.tokenize([{ type: 'text', text: 'LateEmote' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'LateEmote' })
    ])
    expect(sockets).toHaveLength(1) // the watch started as it would have at startup
    engine.dispose()
  })

  it('applies successful providers immediately and backs off retrying the failed one', async () => {
    vi.mocked(fetchSevenTvChannel).mockResolvedValue({
      setId: undefined,
      emotes: [sevenTvEmote('InstantEmote')]
    })
    vi.mocked(fetchBttvChannel)
      .mockResolvedValue([bttvEmote('catJAM')])
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
    const engine = new EmoteEngine()

    engine.ensureChannel('twitch', '123')
    await vi.advanceTimersByTimeAsync(1)
    expect(engine.tokenize([{ type: 'text', text: 'InstantEmote' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'InstantEmote' })
    ])
    expect(engine.tokenize([{ type: 'text', text: 'catJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'catJAM' }
    ])

    // First retry after 30s fails again…
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    // …so the next one is due 60s later, not 30.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(3)
    expect(engine.tokenize([{ type: 'text', text: 'catJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'catJAM' })
    ])
    expect(engine.tokenize([{ type: 'text', text: 'InstantEmote' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'InstantEmote' })
    ])

    // Recovered: the retry cycle ends.
    await vi.advanceTimersByTimeAsync(600_000)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(3)
  })

  it('retries failed global fetches until they succeed', async () => {
    vi.mocked(fetchBttvGlobal)
      .mockResolvedValue([bttvEmote('GlobalJAM')])
      .mockRejectedValueOnce(new Error('offline'))
    vi.mocked(fetchFfzGlobal).mockRejectedValueOnce(new Error('offline'))
    const engine = new EmoteEngine()

    await engine.loadGlobals()
    expect(engine.tokenize([{ type: 'text', text: 'GlobalJAM' }], 'twitch', undefined)).toEqual([
      { type: 'text', text: 'GlobalJAM' }
    ])

    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchBttvGlobal).toHaveBeenCalledTimes(2)
    expect(engine.tokenize([{ type: 'text', text: 'GlobalJAM' }], 'twitch', undefined)).toEqual([
      expect.objectContaining({ type: 'emote', code: 'GlobalJAM' })
    ])

    await vi.advanceTimersByTimeAsync(600_000)
    expect(fetchBttvGlobal).toHaveBeenCalledTimes(2)
  })

  it('caches a genuinely empty channel without retry back-off, re-checking only after five minutes', async () => {
    let now = 1_000_000
    const engine = new EmoteEngine(undefined, undefined, () => now)
    engine.ensureChannel('twitch', '123')
    await vi.advanceTimersByTimeAsync(1)
    now += 4 * 60_000
    await vi.advanceTimersByTimeAsync(4 * 60_000)

    // Four minutes of back-off-free quiet: an empty channel is not a failure to retry.
    expect(fetchFfzChannel).toHaveBeenCalledTimes(1)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(1)
    expect(fetchSevenTvChannel).toHaveBeenCalledTimes(1)

    // …but it is worth one look every five minutes, in case the channel signed up since.
    now += 60_000 + 1
    await vi.advanceTimersByTimeAsync(60_000 + 1)
    expect(fetchSevenTvChannel).toHaveBeenCalledTimes(2)
  })

  it('re-checks when the timer fires a millisecond before the wall clock agrees', async () => {
    // Node timers run on a monotonic clock and can fire before Date.now() shows the full delay; the
    // timer must not defer to a wall-clock due check that would swallow it with nothing left to fire.
    let now = 1_000_000
    const engine = new EmoteEngine(undefined, undefined, () => now)
    engine.ensureChannel('twitch', '123')
    await vi.advanceTimersByTimeAsync(1)
    now += 5 * 60_000 - 1
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(fetchSevenTvChannel).toHaveBeenCalledTimes(2)
  })
})

describe('EmoteEngine releaseChannel', () => {
  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel)
      .mockReset()
      .mockResolvedValue([bttvEmote('chanJAM')])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    vi.mocked(fetchFfzGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvGlobal).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  // A channel's emotes reach another column only through a link, so this test links the YouTube
  // column to the Twitch channel where it used to rely on the everywhere-library.
  it('drops the channel from its column, its linked column, and the re-fetch scopes', async () => {
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) =>
        scope.platform === 'youtube' ? [{ platform: 'twitch', channelId: '123' }] : []
    })
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))
    // The link applies the channel's emotes in the same streamer's YouTube column…
    expect(
      engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'youtube', 'UCxyz0000000000000000000')
    ).toEqual([expect.objectContaining({ type: 'emote', code: 'chanJAM' })])

    engine.releaseChannel('twitch', '123')
    // …until the channel is released, then they stop tokenizing there too, link or no link.
    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'chanJAM' }
    ])
    expect(
      engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'youtube', 'UCxyz0000000000000000000')
    ).toEqual([{ type: 'text', text: 'chanJAM' }])
    expect(engine.list({ platform: 'twitch', channelId: '123' }).emotes).toEqual([])
    expect(
      engine.list({ platform: 'youtube', channelId: 'UCxyz0000000000000000000' }).emotes
    ).toEqual([])

    // The scope is forgotten: a provider-toggle re-fetch no longer touches it.
    vi.mocked(fetchBttvChannel).mockClear()
    await engine.applyProviderSettings()
    expect(fetchBttvChannel).not.toHaveBeenCalled()
  })

  it('discards an in-flight load that finishes after the channel was released', async () => {
    let resolveBttv: ((value: ResolvedEmote[]) => void) | undefined
    vi.mocked(fetchBttvChannel).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBttv = resolve
        })
    )
    // The YouTube column still names the released channel as linked: a link alone must not bring a
    // late load into use.
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) =>
        scope.platform === 'youtube' ? [{ platform: 'twitch', channelId: '123' }] : []
    })
    engine.ensureChannel('twitch', '123')
    engine.releaseChannel('twitch', '123')
    resolveBttv?.([bttvEmote('chanJAM')])
    await new Promise((resolve) => setImmediate(resolve))

    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'chanJAM' }
    ])
    expect(
      engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'youtube', 'UCxyz0000000000000000000')
    ).toEqual([{ type: 'text', text: 'chanJAM' }])
    expect(
      engine.tokenizerFor(
        'youtube',
        'UCxyz0000000000000000000'
      )([{ type: 'text', text: 'chanJAM' }])
    ).toEqual([{ type: 'text', text: 'chanJAM' }])
    expect(
      engine.list({ platform: 'youtube', channelId: 'UCxyz0000000000000000000' }).emotes
    ).toEqual([])
  })

  it('keeps a channel re-ensured while its original load was still in flight', async () => {
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')
    engine.releaseChannel('twitch', '123')
    engine.ensureChannel('twitch', '123')
    await new Promise((resolve) => setImmediate(resolve))

    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'chanJAM' })
    ])
  })
})

describe('EmoteEngine load signal', () => {
  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  it('whenChannelLoaded waits for the first load to settle', async () => {
    let resolveBttv: ((value: ResolvedEmote[]) => void) | undefined
    vi.mocked(fetchBttvChannel).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBttv = resolve
        })
    )
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')

    let settled = false
    const waited = engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' }).then(() => {
      settled = true
    })
    await flushMicrotasks()
    expect(settled).toBe(false)
    // This is exactly the window a message backlog would be tokenized in without the signal.
    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      { type: 'text', text: 'chanJAM' }
    ])

    resolveBttv?.([bttvEmote('chanJAM')])
    await waited
    expect(settled).toBe(true)
    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'chanJAM' })
    ])
  })

  it('whenChannelLoaded resolves in the same tick once loaded, and for a scope never ensured', async () => {
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')
    await engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' })

    const resolved: string[] = []
    void engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' }).then(() => {
      resolved.push('loaded')
    })
    void engine
      .whenChannelLoaded({ platform: 'youtube', channelId: 'UCnever00000000000000000' })
      .then(() => {
        resolved.push('unknown')
      })
    // No timers advanced: both must already be settled.
    await flushMicrotasks()

    expect(resolved).toEqual(['loaded', 'unknown'])
  })

  it('whenChannelLoaded resolves rather than rejects when the first load fails', async () => {
    vi.mocked(fetchBttvChannel).mockRejectedValueOnce(new Error('offline'))
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')

    await expect(
      engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' })
    ).resolves.toBeUndefined()
    engine.dispose()
  })
})

describe('EmoteEngine index-change events', () => {
  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  // A channel load reports its own scope and nothing else; what a burst of columns opening
  // together coalesces is the 'all' each asks for as the column list changes.
  it('reports each scope once per load and coalesces a burst of all changes into one', async () => {
    vi.useFakeTimers()
    try {
      const engine = new EmoteEngine()
      const changes: IndexChange[] = []
      engine.onIndexChanged((changed) => {
        changes.push(changed)
      })

      engine.ensureChannel('twitch', '1')
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(250)
      expect(changes).toEqual([{ platform: 'twitch', channelId: '1' }])

      engine.resolutionInputsChanged()
      engine.ensureChannel('twitch', '2')
      engine.resolutionInputsChanged()
      engine.ensureChannel('youtube', 'UC3000000000000000000000')
      engine.resolutionInputsChanged()
      await vi.advanceTimersByTimeAsync(1)

      const scopes = changes.filter((changed) => changed !== 'all')
      expect(scopes).toHaveLength(3)
      expect(scopes).toContainEqual({ platform: 'twitch', channelId: '2' })
      expect(scopes).toContainEqual({ platform: 'youtube', channelId: 'UC3000000000000000000000' })
      // Three requests inside the window, still nothing emitted yet.
      expect(changes).not.toContain('all')

      await vi.advanceTimersByTimeAsync(250)
      expect(changes.filter((changed) => changed === 'all')).toEqual(['all'])

      // The window has closed: the next request opens a new one.
      engine.resolutionInputsChanged()
      await vi.advanceTimersByTimeAsync(250)
      expect(changes.filter((changed) => changed === 'all')).toEqual(['all', 'all'])
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops notifying once the subscription is released', async () => {
    const engine = new EmoteEngine()
    const changes: IndexChange[] = []
    const unsubscribe = engine.onIndexChanged((changed) => {
      changes.push(changed)
    })
    const scopes = (): IndexChange[] => changes.filter((changed) => changed !== 'all')

    engine.ensureChannel('twitch', '1')
    await engine.whenChannelLoaded({ platform: 'twitch', channelId: '1' })
    expect(scopes()).toEqual([{ platform: 'twitch', channelId: '1' }])

    unsubscribe()
    engine.ensureChannel('twitch', '2')
    await engine.whenChannelLoaded({ platform: 'twitch', channelId: '2' })

    expect(scopes()).toEqual([{ platform: 'twitch', channelId: '1' }])
    engine.dispose()
  })
})

describe('EmoteEngine not-found re-check', () => {
  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  it('re-checks a not-found scope on its own timer, without a second ensureChannel', async () => {
    // A Twitch source only calls ensureChannel when the room id first resolves, so the engine has to
    // own the five-minute re-check itself or a channel that adds a 7TV set later never gets it.
    vi.useFakeTimers()
    try {
      let now = 1_000_000
      const engine = new EmoteEngine(undefined, undefined, () => now)
      const scope = { platform: 'twitch', channelId: '123' } as const
      engine.ensureChannel(scope.platform, scope.channelId)
      await engine.whenChannelLoaded(scope)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

      vi.mocked(fetchBttvChannel).mockResolvedValue([bttvEmote('chanJAM')])
      now += 5 * 60_000 + 1
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1)
      await engine.whenChannelLoaded(scope)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
      expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
        expect.objectContaining({ type: 'emote', code: 'chanJAM' })
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not re-check a released scope', async () => {
    vi.useFakeTimers()
    try {
      let now = 1_000_000
      const engine = new EmoteEngine(undefined, undefined, () => now)
      engine.ensureChannel('twitch', '123')
      await engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' })
      engine.releaseChannel('twitch', '123')
      now += 6 * 60_000
      await vi.advanceTimersByTimeAsync(6 * 60_000)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('notifies when the native Twitch catalog changes, so buffered rows re-tokenise', async () => {
    vi.useFakeTimers()
    try {
      const engine = new EmoteEngine()
      const seen: IndexChange[] = []
      engine.onIndexChanged((changed) => seen.push(changed))
      engine.setTwitchGlobal([])
      await vi.advanceTimersByTimeAsync(300)
      // The every-column notification was named 'shared'.
      expect(seen).toContain('all')
      engine.setTwitchChannel('123', [])
      expect(seen).toContainEqual({ platform: 'twitch', channelId: '123' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-fetches a scope every provider 404d, but not before five minutes have passed', async () => {
    let now = 1_000_000
    const engine = new EmoteEngine(undefined, undefined, () => now)
    const scope = { platform: 'twitch', channelId: '123' } as const
    engine.ensureChannel(scope.platform, scope.channelId)
    await engine.whenChannelLoaded(scope)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

    now += 4 * 60_000
    engine.ensureChannel(scope.platform, scope.channelId)
    await engine.whenChannelLoaded(scope)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

    // The channel signed up to a provider in the meantime.
    vi.mocked(fetchBttvChannel).mockResolvedValue([bttvEmote('chanJAM')])
    now += 2 * 60_000
    engine.ensureChannel(scope.platform, scope.channelId)
    await engine.whenChannelLoaded(scope)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    expect(engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')).toEqual([
      expect.objectContaining({ type: 'emote', code: 'chanJAM' })
    ])

    // Now that the scope has emotes it is cached for good again.
    now += 10 * 60_000
    engine.ensureChannel(scope.platform, scope.channelId)
    await engine.whenChannelLoaded(scope)
    expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
    engine.dispose()
  })

  it('treats a provider failure as retryable, not as not-found', async () => {
    vi.useFakeTimers()
    try {
      let now = 1_000_000
      vi.mocked(fetchBttvChannel).mockRejectedValueOnce(new Error('offline'))
      const engine = new EmoteEngine(undefined, undefined, () => now)
      engine.ensureChannel('twitch', '123')
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

      // Well past the re-check window, a re-ensure is still a no-op: the back-off owns the retry.
      now += 6 * 60_000
      engine.ensureChannel('twitch', '123')
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchBttvChannel).toHaveBeenCalledTimes(2)
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EmoteEngine debug logging', () => {
  beforeEach(() => {
    vi.mocked(debugLog).mockClear()
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  it('logs one line per settled load with the per-provider counts', async () => {
    vi.mocked(fetchBttvChannel).mockResolvedValue([bttvEmote('chanJAM'), bttvEmote('pogJAM')])
    vi.mocked(fetchSevenTvChannel).mockResolvedValue({
      setId: undefined,
      emotes: [sevenTvEmote('glorpass')]
    })
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')
    await engine.whenChannelLoaded({ platform: 'twitch', channelId: '123' })

    expect(debugLog).toHaveBeenCalledTimes(1)
    expect(debugLog).toHaveBeenCalledWith('emotes', 'scope loaded', {
      scope: 'twitch:123',
      ffz: 0,
      bttv: 2,
      sevenTv: 1,
      complete: true,
      notFound: false
    })
    engine.dispose()
  })

  it('marks an all-empty settled load as not found, and a failed one as incomplete', async () => {
    vi.useFakeTimers()
    try {
      const engine = new EmoteEngine()
      engine.ensureChannel('twitch', '123')
      await vi.advanceTimersByTimeAsync(1)
      expect(debugLog).toHaveBeenLastCalledWith(
        'emotes',
        'scope loaded',
        expect.objectContaining({ scope: 'twitch:123', complete: true, notFound: true })
      )

      vi.mocked(fetchFfzChannel).mockRejectedValueOnce(new Error('offline'))
      engine.ensureChannel('youtube', 'UCxyz0000000000000000000')
      await vi.advanceTimersByTimeAsync(1)
      expect(debugLog).toHaveBeenLastCalledWith(
        'emotes',
        'scope loaded',
        expect.objectContaining({
          scope: 'youtube:UCxyz0000000000000000000',
          complete: false,
          notFound: false
        })
      )
      expect(debugLog).toHaveBeenCalledTimes(2)
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('EmoteEngine overlapping loads', () => {
  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    vi.mocked(fetchFfzGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvGlobal).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  it('keeps the newer catalogue when an older load finishes after a refresh', async () => {
    // The initial request stalls; a refresh (provider toggle, manual reload) completes first with
    // the channel's emotes. When the stalled request finally settles empty, it must not win.
    let settleInitial: (emotes: ResolvedEmote[]) => void = () => {}
    vi.mocked(fetchBttvChannel)
      .mockReturnValueOnce(
        new Promise<ResolvedEmote[]>((resolve) => {
          settleInitial = resolve
        })
      )
      .mockResolvedValueOnce([bttvEmote('chanJAM')])
    const engine = new EmoteEngine()
    engine.ensureChannel('twitch', '123')
    await flushMicrotasks()
    await engine.refreshEmotes()
    const tokenized = (): string | undefined =>
      engine.tokenize([{ type: 'text', text: 'chanJAM' }], 'twitch', '123')[0]?.type
    expect(tokenized()).toBe('emote')
    settleInitial([])
    await flushMicrotasks()
    expect(tokenized()).toBe('emote')
  })
})

describe('EmoteEngine column scoping', () => {
  const TWITCH_MOSS: EmoteScope = { platform: 'twitch', channelId: '41000001' }
  const YOUTUBE_MOSS: EmoteScope = { platform: 'youtube', channelId: 'UCmossflowerAAAAAAAAAAAA' }
  const YOUTUBE_MOSS_ALT: EmoteScope = {
    platform: 'youtube',
    channelId: 'UCmossflowerBBBBBBBBBBBB'
  }
  const TWITCH_FERN: EmoteScope = { platform: 'twitch', channelId: '41000002' }
  /** The account's own Twitch identity, as `loadUserEmotes` receives it. */
  const ACCOUNT: EmoteScope = { platform: 'twitch', channelId: '41000009' }

  const engines: EmoteEngine[] = []

  function keyOf(scope: EmoteScope): string {
    return `${scope.platform}:${scope.channelId}`
  }

  /** A BTTV emote whose url names the layer it came from, so a lookup shows which layer won. */
  function bttvFrom(layer: string, code: string): ResolvedEmote {
    return {
      code,
      provider: 'bttv',
      url: `http://b/${layer}/${code}`,
      zeroWidth: false,
      animated: false
    }
  }

  /** Serve each named scope's BTTV list; any other scope has none. */
  function serveBttv(catalogs: Array<[EmoteScope, ResolvedEmote[]]>): void {
    const byKey = new Map(catalogs.map(([scope, emotes]) => [keyOf(scope), emotes]))
    vi.mocked(fetchBttvChannel)
      .mockReset()
      .mockImplementation((platform, id) => Promise.resolve(byKey.get(`${platform}:${id}`) ?? []))
  }

  /**
   * Stands in for SourceManager.linkedEmoteScopes and the settings' hidden 7TV sets: a link table
   * and a hidden list a test can change mid-flight.
   */
  function linkTable(): {
    inputs: ColumnInputs
    set: (scope: EmoteScope, linked: EmoteScope[]) => void
    hide: (entries: HiddenSevenTvSet[]) => void
  } {
    const links = new Map<string, EmoteScope[]>()
    let hidden: HiddenSevenTvSet[] = []
    return {
      inputs: {
        linkedScopes: (scope) => links.get(keyOf(scope)) ?? [],
        hiddenSevenTvSets: () => hidden
      },
      set: (scope, linked) => {
        links.set(keyOf(scope), linked)
      },
      hide: (entries) => {
        hidden = entries
      }
    }
  }

  function engineWith(inputs: ColumnInputs): EmoteEngine {
    const engine = new EmoteEngine(undefined, undefined, undefined, inputs)
    engines.push(engine)
    return engine
  }

  async function load(engine: EmoteEngine, scope: EmoteScope): Promise<void> {
    engine.ensureChannel(scope.platform, scope.channelId)
    await engine.whenChannelLoaded(scope)
  }

  /** The url `code` renders with when typed alone in `column`, or undefined when it stays text. */
  function rendered(
    engine: EmoteEngine,
    code: string,
    column: EmoteScope | undefined
  ): string | undefined {
    const [fragment] = engine.tokenize(
      [{ type: 'text', text: code }],
      column?.platform ?? 'youtube',
      column?.channelId
    )
    return fragment?.type === 'emote' ? fragment.url : undefined
  }

  function listed(
    engine: EmoteEngine,
    column?: EmoteScope
  ): Array<{ code: string; url: string; origin: string; source: string }> {
    return engine
      .list(column)
      .emotes.map(({ code, url, origin, source }) => ({ code, url, origin, source }))
  }

  beforeEach(() => {
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    vi.mocked(fetchFfzGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvGlobal).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  afterEach(() => {
    for (const engine of engines.splice(0)) {
      engine.dispose()
    }
  })

  it("leaves an unlinked channel's emote as text in another column, out of its list", async () => {
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('moss', 'mossJAM')]],
      [TWITCH_FERN, [bttvFrom('fern', 'fernJAM')]]
    ])
    const engine = engineWith(linkTable().inputs)
    await load(engine, TWITCH_MOSS)
    await load(engine, TWITCH_FERN)

    expect(rendered(engine, 'mossJAM', TWITCH_FERN)).toBeUndefined()
    expect(listed(engine, TWITCH_FERN)).toEqual([
      {
        code: 'fernJAM',
        url: 'http://b/fern/fernJAM',
        origin: 'channel',
        source: keyOf(TWITCH_FERN)
      }
    ])
    // The column still renders its own: the text above is scoping, not an engine with nothing.
    expect(rendered(engine, 'fernJAM', TWITCH_FERN)).toBe('http://b/fern/fernJAM')
    // A column with no scope yet has no channel's emotes at all.
    expect(rendered(engine, 'mossJAM', undefined)).toBeUndefined()
    expect(listed(engine)).toEqual([])
  })

  it("renders and lists a linked channel's emotes in the peer column, both ways", async () => {
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('moss-twitch', 'twitchJAM')]],
      [YOUTUBE_MOSS, [bttvFrom('moss-youtube', 'youtubeJAM')]],
      [TWITCH_FERN, [bttvFrom('fern', 'fernJAM')]]
    ])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, TWITCH_MOSS)
    await load(engine, YOUTUBE_MOSS)
    await load(engine, TWITCH_FERN)

    expect(rendered(engine, 'youtubeJAM', TWITCH_MOSS)).toBe('http://b/moss-youtube/youtubeJAM')
    expect(rendered(engine, 'twitchJAM', YOUTUBE_MOSS)).toBe('http://b/moss-twitch/twitchJAM')
    expect(rendered(engine, 'fernJAM', TWITCH_MOSS)).toBeUndefined()
    expect(rendered(engine, 'youtubeJAM', TWITCH_FERN)).toBeUndefined()
    expect(listed(engine, TWITCH_MOSS)).toEqual([
      {
        code: 'twitchJAM',
        url: 'http://b/moss-twitch/twitchJAM',
        origin: 'channel',
        source: keyOf(TWITCH_MOSS)
      },
      {
        code: 'youtubeJAM',
        url: 'http://b/moss-youtube/youtubeJAM',
        origin: 'linked',
        source: keyOf(YOUTUBE_MOSS)
      }
    ])
    expect(listed(engine, YOUTUBE_MOSS)).toEqual([
      {
        code: 'youtubeJAM',
        url: 'http://b/moss-youtube/youtubeJAM',
        origin: 'channel',
        source: keyOf(YOUTUBE_MOSS)
      },
      {
        code: 'twitchJAM',
        url: 'http://b/moss-twitch/twitchJAM',
        origin: 'linked',
        source: keyOf(TWITCH_MOSS)
      }
    ])
  })

  it('resolves a code own over linked over the account over global', async () => {
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('own', 'OwnLinked')]],
      [
        YOUTUBE_MOSS,
        [
          bttvFrom('linked', 'OwnLinked'),
          bttvFrom('linked', 'LinkedUser'),
          bttvFrom('linked', 'Sub')
        ]
      ],
      [ACCOUNT, [bttvFrom('user', 'LinkedUser'), bttvFrom('user', 'UserGlobal')]]
    ])
    vi.mocked(fetchBttvGlobal).mockResolvedValue([bttvFrom('global', 'UserGlobal')])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await engine.loadGlobals()
    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
    await load(engine, YOUTUBE_MOSS)
    await load(engine, TWITCH_MOSS)
    engine.setTwitchChannel(TWITCH_MOSS.channelId, [twitchEmote('Sub')])

    expect(rendered(engine, 'OwnLinked', TWITCH_MOSS)).toBe('http://b/own/OwnLinked')
    expect(rendered(engine, 'LinkedUser', TWITCH_MOSS)).toBe('http://b/linked/LinkedUser')
    expect(rendered(engine, 'UserGlobal', TWITCH_MOSS)).toBe('http://b/user/UserGlobal')
    // A linked channel's third-party emote outranks the column's native Twitch one, like its own.
    expect(rendered(engine, 'Sub', TWITCH_MOSS)).toBe('http://b/linked/Sub')
  })

  it("keeps a Twitch channel's native emotes out of its linked column", async () => {
    const table = linkTable()
    table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, TWITCH_MOSS)
    engine.setTwitchChannel(TWITCH_MOSS.channelId, [twitchEmote('mossSub')])

    expect(rendered(engine, 'mossSub', TWITCH_MOSS)).toBe('http://cdn/mossSub')
    expect(rendered(engine, 'mossSub', YOUTUBE_MOSS)).toBeUndefined()
    expect(listed(engine, YOUTUBE_MOSS)).toEqual([])
  })

  it('gives a code two linked channels define to the smaller scope key in any order', async () => {
    const orders: Array<[EmoteScope, EmoteScope]> = [
      [YOUTUBE_MOSS, YOUTUBE_MOSS_ALT],
      [YOUTUBE_MOSS_ALT, YOUTUBE_MOSS]
    ]
    for (const ensureOrder of orders) {
      for (const settleOrder of orders) {
        for (const linkOrder of orders) {
          const settle = new Map<string, (emotes: ResolvedEmote[]) => void>()
          vi.mocked(fetchBttvChannel)
            .mockReset()
            .mockImplementation(
              (platform, id) =>
                new Promise<ResolvedEmote[]>((resolve) => {
                  settle.set(`${platform}:${id}`, resolve)
                })
            )
          const table = linkTable()
          table.set(TWITCH_MOSS, linkOrder)
          const engine = engineWith(table.inputs)
          for (const scope of ensureOrder) {
            engine.ensureChannel(scope.platform, scope.channelId)
          }
          const [first, second] = settleOrder
          settle.get(keyOf(first))?.([bttvFrom(first.channelId, 'Clash')])
          await engine.whenChannelLoaded(first)
          // Only one of the two has loaded: it is the only one that can answer.
          expect(rendered(engine, 'Clash', TWITCH_MOSS)).toBe(`http://b/${first.channelId}/Clash`)
          settle.get(keyOf(second))?.([bttvFrom(second.channelId, 'Clash')])
          await engine.whenChannelLoaded(second)

          const winner = `http://b/${YOUTUBE_MOSS.channelId}/Clash`
          expect(rendered(engine, 'Clash', TWITCH_MOSS)).toBe(winner)
          expect(listed(engine, TWITCH_MOSS)).toEqual([
            { code: 'Clash', url: winner, origin: 'linked', source: keyOf(YOUTUBE_MOSS) }
          ])
        }
      }
    }
  })

  it('follows a link that moves between two calls, keeping no copy of it', async () => {
    serveBttv([
      [YOUTUBE_MOSS, [bttvFrom('moss', 'mossJAM')]],
      [TWITCH_FERN, [bttvFrom('fern', 'fernJAM')]]
    ])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, YOUTUBE_MOSS)
    await load(engine, TWITCH_FERN)
    expect(rendered(engine, 'mossJAM', TWITCH_MOSS)).toBe('http://b/moss/mossJAM')

    table.set(TWITCH_MOSS, [TWITCH_FERN])
    expect(rendered(engine, 'mossJAM', TWITCH_MOSS)).toBeUndefined()
    expect(rendered(engine, 'fernJAM', TWITCH_MOSS)).toBe('http://b/fern/fernJAM')
    expect(listed(engine, TWITCH_MOSS)).toEqual([
      {
        code: 'fernJAM',
        url: 'http://b/fern/fernJAM',
        origin: 'linked',
        source: keyOf(TWITCH_FERN)
      }
    ])

    table.set(TWITCH_MOSS, [])
    expect(rendered(engine, 'fernJAM', TWITCH_MOSS)).toBeUndefined()
    expect(listed(engine, TWITCH_MOSS)).toEqual([])
  })

  it('tokenizes a batch through tokenizerFor as tokenize does message by message', async () => {
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('own', 'ownJAM')]],
      [YOUTUBE_MOSS, [bttvFrom('linked', 'linkedJAM')]]
    ])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, TWITCH_MOSS)
    await load(engine, YOUTUBE_MOSS)
    const batch: Fragment[][] = [
      [{ type: 'text', text: 'hi ownJAM and linkedJAM' }],
      [{ type: 'text', text: 'nothing here' }],
      [
        { type: 'text', text: 'ownJAM', verbatim: true },
        { type: 'text', text: ' linkedJAM' }
      ]
    ]

    const tokenizer = engine.tokenizerFor(TWITCH_MOSS.platform, TWITCH_MOSS.channelId)
    expect(batch.map((fragments) => tokenizer(fragments))).toEqual(
      batch.map((fragments) =>
        engine.tokenize(fragments, TWITCH_MOSS.platform, TWITCH_MOSS.channelId)
      )
    )
    expect(tokenizer([{ type: 'text', text: 'hi ownJAM and linkedJAM' }])).toEqual([
      { type: 'text', text: 'hi ' },
      expect.objectContaining({ type: 'emote', code: 'ownJAM', url: 'http://b/own/ownJAM' }),
      { type: 'text', text: ' and ' },
      expect.objectContaining({
        type: 'emote',
        code: 'linkedJAM',
        url: 'http://b/linked/linkedJAM'
      })
    ])
  })

  it('says a change reaches every column for all, else the scope’s column and its links', () => {
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
    const engine = engineWith(table.inputs)

    expect(engine.affects('all', TWITCH_FERN)).toBe(true)
    expect(engine.affects('all', undefined)).toBe(true)
    expect(engine.affects(TWITCH_MOSS, TWITCH_MOSS)).toBe(true)
    expect(engine.affects({ ...TWITCH_MOSS }, YOUTUBE_MOSS)).toBe(true)
    expect(engine.affects(YOUTUBE_MOSS, TWITCH_MOSS)).toBe(true)
    expect(engine.affects(TWITCH_MOSS, TWITCH_FERN)).toBe(false)
    expect(engine.affects(TWITCH_FERN, TWITCH_MOSS)).toBe(false)
    expect(engine.affects(TWITCH_MOSS, undefined)).toBe(false)
    // The same channel id on the other platform is another scope.
    expect(
      engine.affects({ platform: 'youtube', channelId: TWITCH_MOSS.channelId }, TWITCH_MOSS)
    ).toBe(false)
  })

  it("lists a linked 7TV emote, as chat renders it, over the Twitch channel's of that name", async () => {
    vi.mocked(fetchSevenTvChannel).mockImplementation((platform, id) =>
      Promise.resolve({
        setId: undefined,
        emotes: `${platform}:${id}` === keyOf(YOUTUBE_MOSS) ? [sevenTvEmote('mossSub')] : []
      })
    )
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, TWITCH_MOSS)
    await load(engine, YOUTUBE_MOSS)
    engine.setTwitchChannel(TWITCH_MOSS.channelId, [twitchEmote('mossSub')])

    expect(rendered(engine, 'mossSub', TWITCH_MOSS)).toBe('http://e/mossSub')
    // The picker offers the emote the word will render as, under the linked channel's 7TV set.
    expect(listed(engine, TWITCH_MOSS)).toEqual([
      { code: 'mossSub', url: 'http://e/mossSub', origin: 'linked', source: keyOf(YOUTUBE_MOSS) }
    ])
  })

  it('lists every code with the emote chat renders for it, whichever layers share it', async () => {
    // The Twitch channel's own emotes collide with every third-party source and with Twitch
    // global; each third-party source also collides with Twitch global.
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('own', 'inOwn'), bttvFrom('own', 'ownOnly')]],
      [YOUTUBE_MOSS, [bttvFrom('linked', 'inLinked'), bttvFrom('linked', 'linkedGlobal')]],
      [ACCOUNT, [bttvFrom('user', 'inUser'), bttvFrom('user', 'userGlobal')]]
    ])
    vi.mocked(fetchBttvGlobal).mockResolvedValue([
      bttvFrom('global', 'inGlobal'),
      bttvFrom('global', 'globalGlobal')
    ])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await engine.loadGlobals()
    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
    await load(engine, TWITCH_MOSS)
    await load(engine, YOUTUBE_MOSS)
    engine.setTwitchChannel(TWITCH_MOSS.channelId, [
      twitchEmote('inOwn'),
      twitchEmote('inLinked'),
      twitchEmote('inUser'),
      twitchEmote('inGlobal'),
      twitchEmote('inTwitchGlobal'),
      twitchEmote('channelOnly')
    ])
    engine.setTwitchGlobal([
      twitchEmote('linkedGlobal'),
      twitchEmote('userGlobal'),
      twitchEmote('globalGlobal'),
      twitchEmote('inTwitchGlobal'),
      twitchEmote('Kappa')
    ])

    const list = listed(engine, TWITCH_MOSS)
    expect(list.map((entry) => entry.code).sort()).toEqual(
      [
        'inOwn',
        'ownOnly',
        'inLinked',
        'linkedGlobal',
        'inUser',
        'userGlobal',
        'inGlobal',
        'globalGlobal',
        'inTwitchGlobal',
        'channelOnly',
        'Kappa'
      ].sort()
    )
    expect(list.map(({ code, url }) => [code, url])).toEqual(
      list.map(({ code }) => [code, rendered(engine, code, TWITCH_MOSS)])
    )
  })

  it('lists each code once, from own, linked, user, global, Twitch channel, then Twitch global', async () => {
    serveBttv([
      [TWITCH_MOSS, [bttvFrom('own', 'ownJAM'), bttvFrom('own', 'Clash')]],
      [YOUTUBE_MOSS, [bttvFrom('linked', 'Shared1'), bttvFrom('linked', 'linkedJAM')]],
      [ACCOUNT, [bttvFrom('user', 'Shared2'), bttvFrom('user', 'userJAM')]]
    ])
    vi.mocked(fetchBttvGlobal).mockResolvedValue([
      bttvFrom('global', 'Shared3'),
      bttvFrom('global', 'globalJAM')
    ])
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    await engine.loadGlobals()
    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
    await load(engine, TWITCH_MOSS)
    await load(engine, YOUTUBE_MOSS)
    engine.setTwitchChannel(TWITCH_MOSS.channelId, [
      twitchEmote('Clash'),
      twitchEmote('Sub'),
      twitchEmote('Shared1')
    ])
    engine.setTwitchGlobal([twitchEmote('Shared2'), twitchEmote('Shared3'), twitchEmote('Kappa')])

    const own = keyOf(TWITCH_MOSS)
    const linked = keyOf(YOUTUBE_MOSS)
    expect(listed(engine, TWITCH_MOSS)).toEqual([
      { code: 'ownJAM', url: 'http://b/own/ownJAM', origin: 'channel', source: own },
      { code: 'Clash', url: 'http://b/own/Clash', origin: 'channel', source: own },
      // The linked channel's emote outranks the Twitch channel's of the same name, as in chat.
      { code: 'Shared1', url: 'http://b/linked/Shared1', origin: 'linked', source: linked },
      { code: 'linkedJAM', url: 'http://b/linked/linkedJAM', origin: 'linked', source: linked },
      { code: 'Shared2', url: 'http://b/user/Shared2', origin: 'user', source: 'user' },
      { code: 'userJAM', url: 'http://b/user/userJAM', origin: 'user', source: 'user' },
      { code: 'Shared3', url: 'http://b/global/Shared3', origin: 'global', source: 'global' },
      { code: 'globalJAM', url: 'http://b/global/globalJAM', origin: 'global', source: 'global' },
      // The Twitch channel's own emotes come after every third-party source, still as the channel's.
      { code: 'Sub', url: 'http://cdn/Sub', origin: 'channel', source: own },
      { code: 'Kappa', url: 'http://cdn/Kappa', origin: 'global', source: 'global' }
    ])
  })

  it("lists a YouTube column's member emoji as its own, ahead of a linked channel's", async () => {
    serveBttv([[TWITCH_MOSS, [bttvFrom('linked', ':moss:')]]])
    const table = linkTable()
    table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
    const engine = engineWith(table.inputs)
    await load(engine, TWITCH_MOSS)
    engine.setYouTubeEmojis(YOUTUBE_MOSS.channelId, [
      {
        code: ':moss:',
        provider: 'youtube',
        url: 'http://yt/moss',
        zeroWidth: false,
        animated: false
      }
    ])

    expect(listed(engine, YOUTUBE_MOSS)).toEqual([
      { code: ':moss:', url: 'http://yt/moss', origin: 'channel', source: keyOf(YOUTUBE_MOSS) }
    ])
  })

  it('names every source in the column, emotes or not: own, linked by key, user, global', async () => {
    const table = linkTable()
    table.set(TWITCH_MOSS, [YOUTUBE_MOSS_ALT, YOUTUBE_MOSS])
    const engine = engineWith(table.inputs)
    // Each channel source, loaded or not, is hidden and shown under its own scope key.
    const channelSources = [TWITCH_MOSS, YOUTUBE_MOSS, YOUTUBE_MOSS_ALT].map((scope, position) => ({
      key: keyOf(scope),
      origin: position === 0 ? 'channel' : 'linked',
      sevenTvHidden: false,
      hideKey: keyOf(scope)
    }))
    expect(engine.list(TWITCH_MOSS).sources).toEqual([
      ...channelSources,
      { key: 'global', origin: 'global', sevenTvHidden: false }
    ])

    await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
    // The account's source keeps the key 'user', and is hidden and shown under the account's key.
    expect(engine.list(TWITCH_MOSS).sources).toEqual([
      ...channelSources,
      { key: 'user', origin: 'user', sevenTvHidden: false, hideKey: keyOf(ACCOUNT) },
      { key: 'global', origin: 'global', sevenTvHidden: false }
    ])
    // A column whose scope has not resolved has only the sources every column has, and none of
    // them can be hidden there.
    expect(engine.list().sources).toEqual([
      { key: 'user', origin: 'user', sevenTvHidden: false },
      { key: 'global', origin: 'global', sevenTvHidden: false }
    ])

    engine.clearUserEmotes()
    expect(engine.list().sources).toEqual([
      { key: 'global', origin: 'global', sevenTvHidden: false }
    ])
  })

  describe('hidden 7TV sets', () => {
    /** A 7TV emote whose url names the layer it came from. */
    function sevenTvFrom(layer: string, code: string): ResolvedEmote {
      return {
        code,
        provider: '7tv',
        url: `http://e/${layer}/${code}`,
        zeroWidth: false,
        animated: false
      }
    }

    /** Serve each named scope's 7TV set; any other scope has none. */
    function serveSevenTv(catalogs: Array<[EmoteScope, ResolvedEmote[]]>): void {
      const byKey = new Map(catalogs.map(([scope, emotes]) => [keyOf(scope), emotes]))
      vi.mocked(fetchSevenTvChannel)
        .mockReset()
        .mockImplementation((platform, id) =>
          Promise.resolve({ setId: undefined, emotes: byKey.get(`${platform}:${id}`) ?? [] })
        )
    }

    function hiddenFlags(engine: EmoteEngine, column?: EmoteScope): Array<[string, boolean]> {
      return engine.list(column).sources.map((source) => [source.key, source.sevenTvHidden])
    }

    /** Serve each named scope's 7TV set under its set id; any other scope has none. */
    function serveSevenTvSets(
      catalogs: Array<[EmoteScope, string | undefined, ResolvedEmote[]]>
    ): void {
      const byKey = new Map(
        catalogs.map(([scope, setId, emotes]) => [keyOf(scope), { setId, emotes }])
      )
      vi.mocked(fetchSevenTvChannel)
        .mockReset()
        .mockImplementation((platform, id) =>
          Promise.resolve(byKey.get(`${platform}:${id}`) ?? { setId: undefined, emotes: [] })
        )
    }

    /** An engine for sets served with an id: its 7TV live-update socket goes nowhere. */
    function engineWithSets(inputs: ColumnInputs): EmoteEngine {
      const socket: EventsSocket = { send: () => {}, close: () => {}, addEventListener: () => {} }
      const engine = new EmoteEngine(() => socket, undefined, undefined, inputs)
      engines.push(engine)
      return engine
    }

    /** Each source's key, whether its 7TV set is hidden, and the account that hiding it stores. */
    function sourceHides(
      engine: EmoteEngine,
      column?: EmoteScope
    ): Array<[string, boolean, string | undefined]> {
      return engine
        .list(column)
        .sources.map((source) => [source.key, source.sevenTvHidden, source.hideKey])
    }

    /** Each source's key and the stored accounts that showing its hidden 7TV set removes. */
    function sourceShowKeys(
      engine: EmoteEngine,
      column?: EmoteScope
    ): Array<[string, string[] | undefined]> {
      return engine.list(column).sources.map((source) => [source.key, source.showKeys])
    }

    /** The codes among `codes` that render as emotes in `column`, typed together in one message. */
    function renderedCodes(engine: EmoteEngine, codes: string[], column: EmoteScope): string[] {
      return engine
        .tokenize([{ type: 'text', text: codes.join(' ') }], column.platform, column.channelId)
        .flatMap((fragment) => (fragment.type === 'emote' ? [fragment.code] : []))
    }

    it("leaves a hidden source's 7TV code as text and unlisted, its BTTV emote still resolving", async () => {
      serveSevenTv([[TWITCH_MOSS, [sevenTvFrom('moss', 'mossWAVE'), sevenTvFrom('moss', 'Clash')]]])
      serveBttv([[TWITCH_MOSS, [bttvFrom('moss', 'mossJAM'), bttvFrom('moss', 'Clash')]]])
      const table = linkTable()
      const engine = engineWith(table.inputs)
      await load(engine, TWITCH_MOSS)
      const own = keyOf(TWITCH_MOSS)
      // Shown: the set resolves, and outranks BTTV for a code both have.
      expect(rendered(engine, 'mossWAVE', TWITCH_MOSS)).toBe('http://e/moss/mossWAVE')
      expect(rendered(engine, 'Clash', TWITCH_MOSS)).toBe('http://e/moss/Clash')
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [own, false],
        ['global', false]
      ])

      table.hide([{ channel: own, source: own }])

      expect(rendered(engine, 'mossWAVE', TWITCH_MOSS)).toBeUndefined()
      const tokenizer = engine.tokenizerFor(TWITCH_MOSS.platform, TWITCH_MOSS.channelId)
      expect(tokenizer([{ type: 'text', text: 'hi mossWAVE mossJAM' }])).toEqual([
        { type: 'text', text: 'hi mossWAVE ' },
        expect.objectContaining({ type: 'emote', code: 'mossJAM', url: 'http://b/moss/mossJAM' })
      ])
      // The same source's BTTV emotes are untouched, and show through where 7TV had the code.
      expect(rendered(engine, 'mossJAM', TWITCH_MOSS)).toBe('http://b/moss/mossJAM')
      expect(rendered(engine, 'Clash', TWITCH_MOSS)).toBe('http://b/moss/Clash')
      expect(listed(engine, TWITCH_MOSS)).toEqual([
        { code: 'mossJAM', url: 'http://b/moss/mossJAM', origin: 'channel', source: own },
        { code: 'Clash', url: 'http://b/moss/Clash', origin: 'channel', source: own }
      ])
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [own, true],
        ['global', false]
      ])
    })

    it('hides a set in the one channel only, and shows it again when the entry goes', async () => {
      serveSevenTv([
        [YOUTUBE_MOSS, [sevenTvFrom('moss-youtube', 'youtubeWAVE')]],
        [TWITCH_FERN, [sevenTvFrom('fern', 'fernWAVE')]]
      ])
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
      table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
      const engine = engineWith(table.inputs)
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      table.hide([{ channel: twitch, source: youtube }])
      // The source says it is hidden before it has loaded.
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [twitch, false],
        [youtube, true],
        ['global', false]
      ])
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)
      await load(engine, TWITCH_FERN)

      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(listed(engine, TWITCH_MOSS)).toEqual([])
      // The channel the set belongs to still has it, and so does an unrelated channel its own.
      expect(rendered(engine, 'youtubeWAVE', YOUTUBE_MOSS)).toBe(
        'http://e/moss-youtube/youtubeWAVE'
      )
      expect(hiddenFlags(engine, YOUTUBE_MOSS)).toEqual([
        [youtube, false],
        [twitch, false],
        ['global', false]
      ])
      expect(rendered(engine, 'fernWAVE', TWITCH_FERN)).toBe('http://e/fern/fernWAVE')

      table.hide([])
      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBe('http://e/moss-youtube/youtubeWAVE')
      expect(listed(engine, TWITCH_MOSS)).toEqual([
        {
          code: 'youtubeWAVE',
          url: 'http://e/moss-youtube/youtubeWAVE',
          origin: 'linked',
          source: youtube
        }
      ])
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [twitch, false],
        [youtube, false],
        ['global', false]
      ])
    })

    it("hides the account's own set per channel, and never the global one", async () => {
      serveSevenTv([[ACCOUNT, [sevenTvFrom('user', 'userWAVE')]]])
      vi.mocked(fetchSevenTvGlobal).mockResolvedValue({
        setId: undefined,
        emotes: [sevenTvFrom('global', 'globalWAVE')]
      })
      const table = linkTable()
      const engine = engineWith(table.inputs)
      await engine.loadGlobals()
      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      await load(engine, TWITCH_MOSS)
      const moss = keyOf(TWITCH_MOSS)
      // The account's set is hidden under the account's scope key, not under its role.
      table.hide([
        { channel: moss, source: keyOf(ACCOUNT) },
        { channel: moss, source: 'global' }
      ])

      expect(rendered(engine, 'userWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(rendered(engine, 'globalWAVE', TWITCH_MOSS)).toBe('http://e/global/globalWAVE')
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [moss, false],
        ['user', true],
        ['global', false]
      ])
      expect(listed(engine, TWITCH_MOSS).map((emote) => emote.code)).toEqual(['globalWAVE'])
      // Another channel, and a column with no channel yet, still have the account's set.
      expect(rendered(engine, 'userWAVE', TWITCH_FERN)).toBe('http://e/user/userWAVE')
      expect(rendered(engine, 'userWAVE', undefined)).toBe('http://e/user/userWAVE')
      expect(hiddenFlags(engine)).toEqual([
        ['user', false],
        ['global', false]
      ])

      // An entry naming the role rather than an account hides nothing.
      table.hide([{ channel: moss, source: 'user' }])
      expect(rendered(engine, 'userWAVE', TWITCH_MOSS)).toBe('http://e/user/userWAVE')
      expect(hiddenFlags(engine, TWITCH_MOSS)).toEqual([
        [moss, false],
        ['user', false],
        ['global', false]
      ])
    })

    it("hides the account's set in its own channel through one entry, both ways it arrives", async () => {
      // On the account's own channel its set arrives as the channel's and as the account's.
      serveSevenTvSets([[ACCOUNT, 'set-account', [sevenTvFrom('account', 'accountWAVE')]]])
      serveBttv([[ACCOUNT, [bttvFrom('account', 'accountJAM')]]])
      const table = linkTable()
      const engine = engineWithSets(table.inputs)
      await load(engine, ACCOUNT)
      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      const account = keyOf(ACCOUNT)
      expect(rendered(engine, 'accountWAVE', ACCOUNT)).toBe('http://e/account/accountWAVE')

      table.hide([{ channel: account, source: account }])

      expect(rendered(engine, 'accountWAVE', ACCOUNT)).toBeUndefined()
      const tokenizer = engine.tokenizerFor(ACCOUNT.platform, ACCOUNT.channelId)
      expect(tokenizer([{ type: 'text', text: 'accountWAVE accountJAM' }])).toEqual([
        { type: 'text', text: 'accountWAVE ' },
        expect.objectContaining({ type: 'emote', url: 'http://b/account/accountJAM' })
      ])
      expect(listed(engine, ACCOUNT)).toEqual([
        {
          code: 'accountJAM',
          url: 'http://b/account/accountJAM',
          origin: 'channel',
          source: account
        }
      ])
      expect(sourceHides(engine, ACCOUNT)).toEqual([
        [account, true, account],
        ['user', true, account],
        ['global', false, undefined]
      ])
      // The entry is for that channel alone: the account's set still renders in another.
      expect(rendered(engine, 'accountWAVE', TWITCH_MOSS)).toBe('http://e/account/accountWAVE')
    })

    it("hides the account's set in its own channel while the channel's own 7TV fetch has failed", async () => {
      // The channel's load fails at 7TV, so its set id is unknown; the account's load succeeds.
      vi.mocked(fetchSevenTvChannel)
        .mockReset()
        .mockResolvedValue({
          setId: 'set-account',
          emotes: [sevenTvFrom('account', 'accountWAVE')]
        })
        .mockRejectedValueOnce(new Error('offline'))
      const table = linkTable()
      const engine = engineWithSets(table.inputs)
      await load(engine, ACCOUNT)
      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      const account = keyOf(ACCOUNT)
      expect(rendered(engine, 'accountWAVE', ACCOUNT)).toBe('http://e/account/accountWAVE')

      table.hide([{ channel: account, source: account }])

      expect(rendered(engine, 'accountWAVE', ACCOUNT)).toBeUndefined()
      expect(listed(engine, ACCOUNT)).toEqual([])
      expect(sourceHides(engine, ACCOUNT)).toEqual([
        [account, true, account],
        ['user', true, account],
        ['global', false, undefined]
      ])
      // One stored entry hides both, so both name it alone as what showing them removes.
      expect(sourceShowKeys(engine, ACCOUNT)).toEqual([
        [account, [account]],
        ['user', [account]],
        ['global', undefined]
      ])
    })

    it('hides a linked channel that has the hidden set, and not one with another set', async () => {
      serveSevenTvSets([
        [TWITCH_MOSS, 'set-moss', [sevenTvFrom('moss-twitch', 'twitchWAVE')]],
        [YOUTUBE_MOSS, 'set-moss', [sevenTvFrom('moss-youtube', 'youtubeWAVE')]],
        [YOUTUBE_MOSS_ALT, 'set-alt', [sevenTvFrom('alt', 'altWAVE')]]
      ])
      serveBttv([[YOUTUBE_MOSS, [bttvFrom('moss-youtube', 'youtubeJAM')]]])
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS, YOUTUBE_MOSS_ALT])
      const engine = engineWithSets(table.inputs)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)
      await load(engine, YOUTUBE_MOSS_ALT)
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      const alt = keyOf(YOUTUBE_MOSS_ALT)
      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBe('http://e/moss-youtube/youtubeWAVE')

      table.hide([{ channel: twitch, source: twitch }])

      expect(rendered(engine, 'twitchWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(rendered(engine, 'altWAVE', TWITCH_MOSS)).toBe('http://e/alt/altWAVE')
      // The twin's other emotes are untouched.
      expect(rendered(engine, 'youtubeJAM', TWITCH_MOSS)).toBe('http://b/moss-youtube/youtubeJAM')
      expect(listed(engine, TWITCH_MOSS).map((emote) => emote.code)).toEqual([
        'youtubeJAM',
        'altWAVE'
      ])
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
        [twitch, true, twitch],
        [youtube, true, youtube],
        [alt, false, alt],
        ['global', false, undefined]
      ])
      // The twin's own account is not stored: showing it removes the entry of the one that is.
      expect(sourceShowKeys(engine, TWITCH_MOSS)).toEqual([
        [twitch, [twitch]],
        [youtube, [twitch]],
        [alt, undefined],
        ['global', undefined]
      ])
    })

    it('does not take two sources with no 7TV set id for the same set', async () => {
      serveSevenTv([
        [TWITCH_MOSS, [sevenTvFrom('moss-twitch', 'twitchWAVE')]],
        [YOUTUBE_MOSS, [sevenTvFrom('moss-youtube', 'youtubeWAVE')]]
      ])
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
      const engine = engineWith(table.inputs)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)

      table.hide([{ channel: twitch, source: twitch }])

      expect(rendered(engine, 'twitchWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBe('http://e/moss-youtube/youtubeWAVE')
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
        [twitch, true, twitch],
        [youtube, false, youtube],
        ['global', false, undefined]
      ])
    })

    it('hides the same sources whichever account of a shared set is stored, and shows them by that one', async () => {
      serveSevenTvSets([
        [TWITCH_MOSS, 'set-moss', [sevenTvFrom('moss-twitch', 'twitchWAVE')]],
        [YOUTUBE_MOSS, 'set-moss', [sevenTvFrom('moss-youtube', 'youtubeWAVE')]]
      ])
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
      const engine = engineWithSets(table.inputs)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)

      for (const stored of [twitch, youtube]) {
        table.hide([{ channel: twitch, source: stored }])

        expect(renderedCodes(engine, ['twitchWAVE', 'youtubeWAVE'], TWITCH_MOSS)).toEqual([])
        expect(listed(engine, TWITCH_MOSS)).toEqual([])
        // Hiding a source would store its own account, whichever one hides it now.
        expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
          [twitch, true, twitch],
          [youtube, true, youtube],
          ['global', false, undefined]
        ])
        // Showing either source again means removing the one stored entry.
        expect(sourceShowKeys(engine, TWITCH_MOSS)).toEqual([
          [twitch, [stored]],
          [youtube, [stored]],
          ['global', undefined]
        ])
      }
    })

    it('names both stored accounts of a shared set on every source it hides, in one order', async () => {
      // In the column's order its own channel comes first, and its key is the larger of the two.
      serveSevenTvSets([
        [YOUTUBE_MOSS, 'set-moss', [sevenTvFrom('moss-youtube', 'youtubeWAVE')]],
        [TWITCH_MOSS, 'set-moss', [sevenTvFrom('moss-twitch', 'twitchWAVE')]],
        [YOUTUBE_MOSS_ALT, 'set-moss', [sevenTvFrom('alt', 'altWAVE')]]
      ])
      const table = linkTable()
      table.set(YOUTUBE_MOSS, [TWITCH_MOSS, YOUTUBE_MOSS_ALT])
      const engine = engineWithSets(table.inputs)
      await load(engine, YOUTUBE_MOSS)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS_ALT)
      const youtube = keyOf(YOUTUBE_MOSS)
      const twitch = keyOf(TWITCH_MOSS)
      const alt = keyOf(YOUTUBE_MOSS_ALT)
      const stored: HiddenSevenTvSet[] = [
        { channel: youtube, source: youtube },
        { channel: youtube, source: twitch }
      ]

      for (const entries of [stored, stored.toReversed()]) {
        table.hide(entries)

        expect(
          renderedCodes(engine, ['youtubeWAVE', 'twitchWAVE', 'altWAVE'], YOUTUBE_MOSS)
        ).toEqual([])
        expect(sourceHides(engine, YOUTUBE_MOSS)).toEqual([
          [youtube, true, youtube],
          [twitch, true, twitch],
          [alt, true, alt],
          ['global', false, undefined]
        ])
        // One list for the whole set, sorted by code units: removing it shows all three.
        expect(sourceShowKeys(engine, YOUTUBE_MOSS)).toEqual([
          [youtube, [twitch, youtube]],
          [twitch, [twitch, youtube]],
          [alt, [twitch, youtube]],
          ['global', undefined]
        ])
      }
    })

    it('ends with one list for a set hidden twice, once before its own channel had loaded it', async () => {
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      const twitchSet: [EmoteScope, string, ResolvedEmote[]] = [
        TWITCH_MOSS,
        'set-moss',
        [sevenTvFrom('moss-twitch', 'twitchWAVE')]
      ]
      const twinSet: [EmoteScope, string, ResolvedEmote[]] = [
        YOUTUBE_MOSS,
        'set-moss',
        [sevenTvFrom('moss-youtube', 'youtubeWAVE')]
      ]
      // The channel's own 7TV fetch fails, so its set id is unknown; its twin's succeeds.
      serveSevenTvSets([twinSet])
      vi.mocked(fetchSevenTvChannel).mockRejectedValueOnce(new Error('offline'))
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
      const engine = engineWithSets(table.inputs)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)

      // Hidden on its own account, the channel's set is not yet known to be its twin's.
      const hideOwn: HiddenSevenTvSet = { channel: twitch, source: twitch }
      table.hide([hideOwn])
      expect(sourceShowKeys(engine, TWITCH_MOSS)).toEqual([
        [twitch, [twitch]],
        [youtube, undefined],
        ['global', undefined]
      ])
      // So the twin still shows, and hiding it stores a second entry.
      expect(rendered(engine, 'youtubeWAVE', TWITCH_MOSS)).toBe('http://e/moss-youtube/youtubeWAVE')
      const stored: HiddenSevenTvSet[] = [hideOwn, { channel: twitch, source: youtube }]
      table.hide(stored)
      expect(sourceShowKeys(engine, TWITCH_MOSS)).toEqual([
        [twitch, [twitch]],
        [youtube, [youtube]],
        ['global', undefined]
      ])

      // The channel's own fetch now succeeds: both entries hide the one set.
      serveSevenTvSets([twitchSet, twinSet])
      await engine.refreshEmotes()
      expect(renderedCodes(engine, ['twitchWAVE', 'youtubeWAVE'], TWITCH_MOSS)).toEqual([])
      const hidden = sourceShowKeys(engine, TWITCH_MOSS)
      expect(hidden).toEqual([
        [twitch, [twitch, youtube]],
        [youtube, [twitch, youtube]],
        ['global', undefined]
      ])

      // Removing the entries either source names shows the set again.
      const [, named = []] = hidden[0] ?? []
      table.hide(stored.filter((entry) => !named.includes(entry.source)))
      expect(renderedCodes(engine, ['twitchWAVE', 'youtubeWAVE'], TWITCH_MOSS)).toEqual([
        'twitchWAVE',
        'youtubeWAVE'
      ])
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
        [twitch, false, twitch],
        [youtube, false, youtube],
        ['global', false, undefined]
      ])
    })

    /**
     * A column on the signed-in account's own channel, where its set arrives as the channel's and
     * as the account's, with its YouTube twin, which has the same set, linked. One of the two
     * fetches for the account fails, so that copy's set id is unknown.
     */
    async function accountSeenTwice(
      failed: 'channel' | 'account'
    ): Promise<{ engine: EmoteEngine; hide: (entries: HiddenSevenTvSet[]) => void }> {
      serveSevenTvSets([
        [ACCOUNT, 'set-account', [sevenTvFrom('account', 'accountWAVE')]],
        [YOUTUBE_MOSS, 'set-account', [sevenTvFrom('twin', 'twinWAVE')]]
      ])
      const table = linkTable()
      table.set(ACCOUNT, [YOUTUBE_MOSS])
      const engine = engineWithSets(table.inputs)
      await load(engine, YOUTUBE_MOSS)
      if (failed === 'channel') {
        vi.mocked(fetchSevenTvChannel).mockRejectedValueOnce(new Error('offline'))
      }
      await load(engine, ACCOUNT)
      if (failed === 'account') {
        vi.mocked(fetchSevenTvChannel).mockRejectedValueOnce(new Error('offline'))
      }
      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      expect(renderedCodes(engine, ['accountWAVE', 'twinWAVE'], ACCOUNT)).toEqual([
        'accountWAVE',
        'twinWAVE'
      ])
      return { engine, hide: table.hide }
    }

    const FAILED_COPIES = [
      ["the channel's", 'channel'],
      ["the account's", 'account']
    ] as const

    it.each(FAILED_COPIES)(
      "hides an account both ways it arrives through its twin's entry when %s 7TV fetch has failed",
      async (_whose, failed) => {
        const account = keyOf(ACCOUNT)
        const twin = keyOf(YOUTUBE_MOSS)
        const { engine, hide } = await accountSeenTwice(failed)

        hide([{ channel: account, source: twin }])

        expect(renderedCodes(engine, ['accountWAVE', 'twinWAVE'], ACCOUNT)).toEqual([])
        expect(sourceHides(engine, ACCOUNT)).toEqual([
          [account, true, account],
          [twin, true, twin],
          ['user', true, account],
          ['global', false, undefined]
        ])
        expect(sourceShowKeys(engine, ACCOUNT)).toEqual([
          [account, [twin]],
          [twin, [twin]],
          ['user', [twin]],
          ['global', undefined]
        ])
      }
    )

    it.each(FAILED_COPIES)(
      "gives an account's set one list both ways it arrives when %s 7TV fetch has failed",
      async (_whose, failed) => {
        const account = keyOf(ACCOUNT)
        const twin = keyOf(YOUTUBE_MOSS)
        const codes = ['accountWAVE', 'twinWAVE']
        const { engine, hide } = await accountSeenTwice(failed)
        const stored: HiddenSevenTvSet[] = [
          { channel: account, source: account },
          { channel: account, source: twin }
        ]

        for (const entries of [stored, stored.toReversed()]) {
          hide(entries)
          expect(renderedCodes(engine, codes, ACCOUNT)).toEqual([])
          expect(sourceShowKeys(engine, ACCOUNT)).toEqual([
            [account, [account, twin]],
            [twin, [account, twin]],
            ['user', [account, twin]],
            ['global', undefined]
          ])
        }

        // Removing the entries any one of the three names shows the set again.
        const hidden = sourceShowKeys(engine, ACCOUNT).slice(0, 3)
        for (const [, named = []] of hidden) {
          hide(stored)
          expect(renderedCodes(engine, codes, ACCOUNT)).toEqual([])
          hide(stored.filter((entry) => !named.includes(entry.source)))
          expect(renderedCodes(engine, codes, ACCOUNT)).toEqual(codes)
          expect(sourceHides(engine, ACCOUNT)).toEqual([
            [account, false, account],
            [twin, false, twin],
            ['user', false, account],
            ['global', false, undefined]
          ])
        }
      }
    )

    it('gives the same output whatever order the scopes load, link and are stored in', async () => {
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      const alt = keyOf(YOUTUBE_MOSS_ALT)
      serveSevenTvSets([
        [TWITCH_MOSS, 'set-moss', [sevenTvFrom('moss-twitch', 'twitchWAVE')]],
        [YOUTUBE_MOSS, 'set-moss', [sevenTvFrom('moss-youtube', 'youtubeWAVE')]],
        [YOUTUBE_MOSS_ALT, 'set-moss', [sevenTvFrom('alt', 'altWAVE')]]
      ])
      serveBttv([
        [TWITCH_MOSS, [bttvFrom('moss-twitch', 'twitchJAM')]],
        [YOUTUBE_MOSS, [bttvFrom('moss-youtube', 'youtubeJAM')]],
        [YOUTUBE_MOSS_ALT, [bttvFrom('alt', 'altJAM')]]
      ])
      const stored: HiddenSevenTvSet[] = [
        { channel: twitch, source: alt },
        { channel: twitch, source: youtube }
      ]
      const loadOrders = [
        [TWITCH_MOSS, YOUTUBE_MOSS, YOUTUBE_MOSS_ALT],
        [YOUTUBE_MOSS_ALT, YOUTUBE_MOSS, TWITCH_MOSS],
        [YOUTUBE_MOSS, YOUTUBE_MOSS_ALT, TWITCH_MOSS]
      ]
      const linkOrders = [
        [YOUTUBE_MOSS, YOUTUBE_MOSS_ALT],
        [YOUTUBE_MOSS_ALT, YOUTUBE_MOSS]
      ]
      const codes = ['twitchWAVE', 'youtubeWAVE', 'altWAVE', 'twitchJAM', 'youtubeJAM', 'altJAM']
      const outputs: Array<{ tokens: Fragment[]; list: ReturnType<EmoteEngine['list']> }> = []
      for (const loadOrder of loadOrders) {
        for (const linkOrder of linkOrders) {
          for (const entries of [stored, stored.toReversed()]) {
            const table = linkTable()
            table.set(TWITCH_MOSS, linkOrder)
            table.hide(entries)
            const engine = engineWithSets(table.inputs)
            for (const scope of loadOrder) {
              await load(engine, scope)
            }
            outputs.push({
              tokens: engine.tokenize(
                [{ type: 'text', text: codes.join(' ') }],
                TWITCH_MOSS.platform,
                TWITCH_MOSS.channelId
              ),
              list: engine.list(TWITCH_MOSS)
            })
          }
        }
      }

      const [first] = outputs
      expect(first?.tokens).toEqual([
        { type: 'text', text: 'twitchWAVE youtubeWAVE altWAVE ' },
        expect.objectContaining({ type: 'emote', url: 'http://b/moss-twitch/twitchJAM' }),
        { type: 'text', text: ' ' },
        expect.objectContaining({ type: 'emote', url: 'http://b/moss-youtube/youtubeJAM' }),
        { type: 'text', text: ' ' },
        expect.objectContaining({ type: 'emote', url: 'http://b/alt/altJAM' })
      ])
      expect(first?.list.emotes.map((emote) => emote.code)).toEqual([
        'twitchJAM',
        'youtubeJAM',
        'altJAM'
      ])
      // The column's own source is hidden only through the set. All three name both stored
      // accounts, smaller first.
      const showKeys = [youtube, alt]
      expect(first?.list.sources).toEqual([
        { key: twitch, origin: 'channel', sevenTvHidden: true, hideKey: twitch, showKeys },
        { key: youtube, origin: 'linked', sevenTvHidden: true, hideKey: youtube, showKeys },
        { key: alt, origin: 'linked', sevenTvHidden: true, hideKey: alt, showKeys },
        { key: 'global', origin: 'global', sevenTvHidden: false }
      ])
      expect(outputs).toHaveLength(12)
      for (const output of outputs) {
        expect(output).toEqual(first)
      }
    })

    it('keeps a twin hidden through a reload whose 7TV fetch fails, until its set changes', async () => {
      const twitchSet: [EmoteScope, string, ResolvedEmote[]] = [
        TWITCH_MOSS,
        'set-moss',
        [sevenTvFrom('moss-twitch', 'twitchWAVE')]
      ]
      const twinEmotes = [sevenTvFrom('moss-youtube', 'youtubeWAVE')]
      serveSevenTvSets([twitchSet, [YOUTUBE_MOSS, 'set-moss', twinEmotes]])
      const table = linkTable()
      table.set(TWITCH_MOSS, [YOUTUBE_MOSS])
      const engine = engineWithSets(table.inputs)
      await load(engine, TWITCH_MOSS)
      await load(engine, YOUTUBE_MOSS)
      const twitch = keyOf(TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      table.hide([{ channel: twitch, source: twitch }])
      const bothHidden = [
        [twitch, [twitch]],
        [youtube, [twitch]],
        ['global', undefined]
      ]
      const expectBothHidden = (): void => {
        expect(renderedCodes(engine, ['twitchWAVE', 'youtubeWAVE'], TWITCH_MOSS)).toEqual([])
        expect(listed(engine, TWITCH_MOSS)).toEqual([])
        expect(sourceShowKeys(engine, TWITCH_MOSS)).toEqual(bothHidden)
      }
      expectBothHidden()

      const failFetch: Array<(reason: Error) => void> = []
      vi.mocked(fetchSevenTvChannel)
        .mockReset()
        .mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              failFetch.push(reject)
            })
        )
      const reload = engine.refreshEmotes()
      expect(failFetch).toHaveLength(2)
      // While the reload is in flight.
      expectBothHidden()
      for (const fail of failFetch) {
        fail(new Error('offline'))
      }
      await reload
      // And once it has failed: both scopes keep the set id they last fetched.
      expectBothHidden()

      // The twin's account now has another set.
      serveSevenTvSets([twitchSet, [YOUTUBE_MOSS, 'set-other', twinEmotes]])
      await engine.refreshEmotes()
      expect(renderedCodes(engine, ['twitchWAVE', 'youtubeWAVE'], TWITCH_MOSS)).toEqual([
        'youtubeWAVE'
      ])
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
        [twitch, true, twitch],
        [youtube, false, youtube],
        ['global', false, undefined]
      ])
    })

    it('keeps a hide of one account for that account when another signs in', async () => {
      const OTHER_ACCOUNT: EmoteScope = { platform: 'twitch', channelId: '41000010' }
      serveSevenTv([
        [ACCOUNT, [sevenTvFrom('account', 'accountWAVE')]],
        [OTHER_ACCOUNT, [sevenTvFrom('other', 'otherWAVE')]]
      ])
      const table = linkTable()
      const engine = engineWith(table.inputs)
      await load(engine, TWITCH_MOSS)
      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      const moss = keyOf(TWITCH_MOSS)
      table.hide([{ channel: moss, source: keyOf(ACCOUNT) }])
      const accountHidden = [
        [moss, false, moss],
        ['user', true, keyOf(ACCOUNT)],
        ['global', false, undefined]
      ]
      expect(rendered(engine, 'accountWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual(accountHidden)

      await engine.loadUserEmotes(OTHER_ACCOUNT.platform, OTHER_ACCOUNT.channelId)
      expect(rendered(engine, 'otherWAVE', TWITCH_MOSS)).toBe('http://e/other/otherWAVE')
      expect(listed(engine, TWITCH_MOSS)).toEqual([
        { code: 'otherWAVE', url: 'http://e/other/otherWAVE', origin: 'user', source: 'user' }
      ])
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual([
        [moss, false, moss],
        ['user', false, keyOf(OTHER_ACCOUNT)],
        ['global', false, undefined]
      ])

      await engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
      expect(rendered(engine, 'accountWAVE', TWITCH_MOSS)).toBeUndefined()
      expect(listed(engine, TWITCH_MOSS)).toEqual([])
      expect(sourceHides(engine, TWITCH_MOSS)).toEqual(accountHidden)
    })

    it('leaves an entry unused once its column is on another channel', async () => {
      serveSevenTv([
        [YOUTUBE_MOSS, [sevenTvFrom('moss-youtube', 'youtubeWAVE')]],
        [YOUTUBE_MOSS_ALT, [sevenTvFrom('alt', 'altWAVE')]],
        [TWITCH_MOSS, [sevenTvFrom('moss-twitch', 'twitchWAVE')]]
      ])
      const table = linkTable()
      table.set(YOUTUBE_MOSS, [TWITCH_MOSS])
      table.set(YOUTUBE_MOSS_ALT, [TWITCH_MOSS, YOUTUBE_MOSS])
      const engine = engineWith(table.inputs)
      await load(engine, YOUTUBE_MOSS)
      await load(engine, YOUTUBE_MOSS_ALT)
      await load(engine, TWITCH_MOSS)
      const youtube = keyOf(YOUTUBE_MOSS)
      const twitch = keyOf(TWITCH_MOSS)
      // Made while the column was on the first YouTube channel: its own set and its Twitch peer's.
      table.hide([
        { channel: youtube, source: youtube },
        { channel: youtube, source: twitch }
      ])
      expect(rendered(engine, 'youtubeWAVE', YOUTUBE_MOSS)).toBeUndefined()
      expect(rendered(engine, 'twitchWAVE', YOUTUBE_MOSS)).toBeUndefined()

      // The column now resolves on another broadcaster's channel, with the same sources in reach.
      expect(rendered(engine, 'altWAVE', YOUTUBE_MOSS_ALT)).toBe('http://e/alt/altWAVE')
      expect(rendered(engine, 'youtubeWAVE', YOUTUBE_MOSS_ALT)).toBe(
        'http://e/moss-youtube/youtubeWAVE'
      )
      expect(rendered(engine, 'twitchWAVE', YOUTUBE_MOSS_ALT)).toBe(
        'http://e/moss-twitch/twitchWAVE'
      )
      expect(hiddenFlags(engine, YOUTUBE_MOSS_ALT)).toEqual([
        [keyOf(YOUTUBE_MOSS_ALT), false],
        [twitch, false],
        [youtube, false],
        ['global', false]
      ])
    })
  })
})

describe('EmoteEngine account change', () => {
  const FIRST: EmoteScope = { platform: 'twitch', channelId: '41000009' }
  const SECOND: EmoteScope = { platform: 'twitch', channelId: '41000010' }
  const COLUMN: EmoteScope = { platform: 'twitch', channelId: '41000001' }

  let engine: EmoteEngine

  /** Whether `code` renders as an emote when typed alone in the column. */
  function renders(code: string): boolean {
    const [fragment] = engine.tokenize(
      [{ type: 'text', text: code }],
      COLUMN.platform,
      COLUMN.channelId
    )
    return fragment?.type === 'emote'
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchBttvChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    engine = new EmoteEngine()
  })

  afterEach(() => {
    engine.dispose()
    vi.useRealTimers()
  })

  it("drops the previous account's emotes while the next account loads, and when that fails", async () => {
    const failSecond: Array<(reason: Error) => void> = []
    const pendingForSecond = <T>(id: string, first: T): Promise<T> =>
      id === FIRST.channelId
        ? Promise.resolve(first)
        : new Promise<T>((_resolve, reject) => {
            failSecond.push(reject)
          })
    vi.mocked(fetchBttvChannel).mockImplementation((_platform, id) =>
      pendingForSecond(id, [bttvEmote('firstJAM')])
    )
    vi.mocked(fetchSevenTvChannel).mockImplementation((_platform, id) =>
      pendingForSecond(id, { setId: undefined, emotes: [sevenTvEmote('firstWAVE')] })
    )
    await engine.loadUserEmotes(FIRST.platform, FIRST.channelId)
    expect([renders('firstJAM'), renders('firstWAVE')]).toEqual([true, true])
    await vi.advanceTimersByTimeAsync(250)
    const changes: IndexChange[] = []
    engine.onIndexChanged((changed) => changes.push(changed))

    // Signed in as another account with no logout in between.
    const loading = engine.loadUserEmotes(SECOND.platform, SECOND.channelId)

    expect([renders('firstJAM'), renders('firstWAVE')]).toEqual([false, false])
    expect(engine.list(COLUMN).emotes).toEqual([])
    // Every column is told to resolve its rows again, before the new account's load settles.
    await vi.advanceTimersByTimeAsync(250)
    expect(changes).toEqual(['all'])

    expect(failSecond).toHaveLength(2)
    for (const fail of failSecond) {
      fail(new Error('offline'))
    }
    await loading
    // A provider that fails for the new account does not fall back to the previous account's list.
    expect([renders('firstJAM'), renders('firstWAVE')]).toEqual([false, false])
    expect(engine.list(COLUMN).emotes).toEqual([])
  })

  it("retries the new account's failed provider when the previous account had a retry pending", async () => {
    vi.mocked(fetchBttvChannel).mockImplementation((_platform, id) =>
      id === FIRST.channelId
        ? Promise.reject(new Error('offline'))
        : Promise.resolve([bttvEmote('secondJAM')])
    )
    let secondSevenTvFetches = 0
    vi.mocked(fetchSevenTvChannel).mockImplementation((_platform, id) => {
      if (id === FIRST.channelId) {
        return Promise.resolve({ setId: undefined, emotes: [] })
      }
      secondSevenTvFetches += 1
      return secondSevenTvFetches === 1
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ setId: undefined, emotes: [sevenTvEmote('secondWAVE')] })
    })
    // The first account's load is incomplete, so its retry is due in thirty seconds.
    await engine.loadUserEmotes(FIRST.platform, FIRST.channelId)
    await vi.advanceTimersByTimeAsync(10_000)

    await engine.loadUserEmotes(SECOND.platform, SECOND.channelId)
    expect([renders('secondJAM'), renders('secondWAVE')]).toEqual([true, false])

    // Thirty seconds after its own failed load, the second account's 7TV set is fetched again.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(secondSevenTvFetches).toBe(2)
    expect([renders('secondJAM'), renders('secondWAVE')]).toEqual([true, true])
  })
})
