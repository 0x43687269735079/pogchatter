import { describe, expect, it, vi } from 'vitest'

// Only the provider fetchers are faked, for the tests below that drive the real engine.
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

import { EmoteEngine } from '@main/emotes/EmoteEngine'
import { fetchBttvChannel } from '@main/emotes/providers/bttv'
import { BaseChatSource } from '@main/sources/ChatSource'
import { SourceManager } from '@main/SourceManager'
import type { Fragment, Platform, SourceStatus } from '@shared/model'
import type { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'
import { YouTubeSource } from '@main/sources/youtube/YouTubeSource'
import { PanelScheduler } from '@main/accountAge/PanelScheduler'
import { AccountAgeResolver } from '@main/accountAge/AccountAgeResolver'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const emotes = {
  ensureChannel: vi.fn(),
  tokenize: (fragments: Fragment[]): Fragment[] => fragments
} as unknown as EmoteEngine

/**
 * What the auth manager answers about the session while nobody is signed in: the source asks it
 * who is acting before every open, and then reads through the anonymous client it was given.
 */
const signedOut = {
  identityEpoch: 0,
  clientForEpoch: (): undefined => undefined,
  recoverSession: (): Promise<void> => Promise.resolve()
}

/**
 * An auth manager signed in with `client` under identity epoch `epoch`. `rotate` installs another
 * client for the same login (a cookie refresh), `changeLogin` moves the epoch on with another.
 */
function signedIn(client: unknown, epoch = 3) {
  const session = { epoch, client }
  const manager = {
    get identityEpoch(): number {
      return session.epoch
    },
    clientForEpoch: (asked: number): unknown =>
      asked === session.epoch ? session.client : undefined,
    recoverSession: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn(),
    checkSendRestriction: vi.fn().mockResolvedValue(undefined),
    getEmojiCatalog: vi.fn().mockResolvedValue([]),
    fetchLiveChatBootstrap: vi.fn().mockResolvedValue(undefined)
  }
  return {
    manager,
    auth: manager as unknown as YouTubeAuthManager,
    rotate: (next: unknown): void => {
      session.client = next
    },
    changeLogin: (next: unknown): void => {
      session.epoch += 1
      session.client = next
    }
  }
}

const auth = {
  ...signedOut,
  sendMessage: vi.fn(),
  checkSendRestriction: vi.fn().mockResolvedValue(undefined),
  getEmojiCatalog: vi.fn().mockResolvedValue([]),
  fetchLiveChatBootstrap: vi.fn().mockResolvedValue(undefined)
} as unknown as YouTubeAuthManager

// The signaler starts by default for a live chat; give it a fetch that never resolves so its
// negotiation hangs harmlessly instead of churning while these lifecycle tests run.
const idleFetch = (() => new Promise<never>(() => {})) as unknown as typeof fetch

function liveInfo(continuation = 'c0'): unknown {
  return {
    basic_info: { is_live: true, channel_id: 'UC1000000000000000000000' },
    livechat: { continuation, is_replay: false }
  }
}

function emptyChatResponse(continuation = 'c1'): unknown {
  return {
    data: {
      continuationContents: {
        liveChatContinuation: {
          actions: [],
          continuations: [{ timedContinuationData: { continuation, timeoutMs: 5000 } }]
        }
      }
    }
  }
}

/** A client whose stream is live with chat at `c0`; each request it answers continues at `next`. */
function fakeClient(next: string) {
  return {
    getInfo: vi.fn().mockResolvedValue(liveInfo()),
    getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
    actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse(next)) }
  }
}

describe('YouTubeSource unattended ban', () => {
  it('goes through the strict hide path with the permit, never the manual path', async () => {
    const runUnattendedHide = vi.fn().mockResolvedValue('refused')
    const runMessageAction = vi.fn()
    const strictAuth = {
      ...(auth as unknown as Record<string, unknown>),
      runUnattendedHide,
      runMessageAction
    } as unknown as YouTubeAuthManager
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(fakeClient('c1') as never),
      idleFetch,
      emotes,
      strictAuth
    )
    // A ban goes out only through a connected chat.
    await source.connect()
    const proceed = (): boolean => true

    await expect(source.runUnattendedBan('menu-token', proceed)).resolves.toBe('refused')

    expect(runUnattendedHide.mock.calls).toEqual([['menu-token', proceed]])
    expect(runMessageAction).not.toHaveBeenCalled()
    await source.disconnect()
  })
})

describe('YouTubeSource lifecycle cancellation', () => {
  it('does not resolve a video or start a reader if disconnected during reader bootstrap', async () => {
    const reader = deferred<unknown>()
    const getReader = (): Promise<never> => reader.promise as Promise<never>
    const pageFetch = vi.fn()
    const source = new YouTubeSource(
      '@foo',
      getReader,
      pageFetch as unknown as typeof fetch,
      emotes,
      auth
    )
    const statuses: SourceStatus[] = []
    source.on('status', (status) => statuses.push(status))

    const connecting = source.connect()
    await source.disconnect() // bumps the generation while getReader is pending
    reader.resolve({}) // reader resolves, but this connect generation is now stale
    await connecting

    // #open never ran: the /live page fetch was never attempted.
    expect(pageFetch).not.toHaveBeenCalled()
    expect(statuses.at(-1)).toEqual({ state: 'offline' })
  })

  it('uses a normalized, deduplicating source id', () => {
    const getReader = (): Promise<never> => new Promise(() => undefined) as Promise<never>
    const a = new YouTubeSource(
      '@PixelGardener',
      getReader,
      vi.fn() as unknown as typeof fetch,
      emotes,
      auth
    )
    const b = new YouTubeSource(
      'https://www.youtube.com/@pixelgardener/live',
      getReader,
      vi.fn() as unknown as typeof fetch,
      emotes,
      auth
    )
    expect(a.id).toBe('youtube:@pixelgardener')
    expect(b.id).toBe(a.id)
  })
})

describe('YouTubeSource reader bootstrap retry', () => {
  it('recovers when the initial Innertube creation fails and later succeeds', async () => {
    vi.useFakeTimers()
    try {
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const getReader = vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(new Error('still offline'))
        .mockResolvedValue(yt)
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        getReader as unknown as () => Promise<never>,
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'error', message: 'Could not reach YouTube' })

      await vi.advanceTimersByTimeAsync(60_000) // retry fails again → stays error, keeps trying
      expect(getReader).toHaveBeenCalledTimes(2)
      expect(source.status()).toEqual({ state: 'error', message: 'Could not reach YouTube' })

      await vi.advanceTimersByTimeAsync(60_000) // retry succeeds → the column comes up
      expect(getReader).toHaveBeenCalledTimes(3)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource refused before the reader exists', () => {
  it('re-acquires the reader when getInfo 401s before the reader exists', async () => {
    vi.useFakeTimers()
    try {
      const auth401 = new Error(
        'Request to https://www.youtube.com/youtubei/v1/next failed with status code 401'
      )
      const yt = {
        // First open's getInfo 401s; the next attempt succeeds.
        getInfo: vi.fn().mockRejectedValueOnce(auth401).mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const getReader = vi.fn().mockResolvedValue(yt)
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        getReader as unknown as () => Promise<never>,
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'offline' })

      await vi.advanceTimersByTimeAsync(60_000) // the rescheduled open re-acquires the reader
      // The refused anonymous client was dropped and built again (a second getReader), not reused.
      expect(getReader.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('signed in, asks for a session recovery and retries with the refreshed client', async () => {
    vi.useFakeTimers()
    try {
      const auth401 = new Error(
        'Request to https://www.youtube.com/youtubei/v1/next failed with status code 401'
      )
      const stale = fakeClient('cA')
      stale.getInfo.mockRejectedValue(auth401)
      const refreshed = fakeClient('cB')
      const session = signedIn(stale, 5)
      const getReader = vi.fn()
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        getReader as unknown as () => Promise<never>,
        idleFetch,
        emotes,
        session.auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'offline' })
      expect(session.manager.recoverSession.mock.calls).toEqual([[5]])

      session.rotate(refreshed) // the recovery installs a client for the same login
      await vi.advanceTimersByTimeAsync(60_000)

      expect(refreshed.getInfo).toHaveBeenCalledTimes(1)
      expect(stale.getInfo).toHaveBeenCalledTimes(1)
      expect(source.status()).toEqual({ state: 'live' })
      // Signed in, the anonymous client is never asked for.
      expect(getReader).not.toHaveBeenCalled()

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource live-chat poll refused', () => {
  it('asks for a session recovery as the identity the reader was opened under', async () => {
    vi.useFakeTimers()
    try {
      const pollUrl = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat'
      const auth401 = new Error(`Request to ${pollUrl} failed with status code 401`)
      const yt = fakeClient('cA')
      let refuse!: (error: Error) => void
      yt.actions.execute.mockReturnValue(
        new Promise((_resolve, reject) => {
          refuse = reject
        })
      )
      const session = signedIn(yt, 7)
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        vi.fn() as unknown as () => Promise<never>,
        idleFetch,
        emotes,
        session.auth
      )

      await source.connect()
      const { recoverSession } = session.manager
      expect(recoverSession).not.toHaveBeenCalled()
      // The login changes while a poll is out: its refusal still belongs to the old login.
      session.changeLogin(fakeClient('cB'))
      refuse(auth401)
      await vi.advanceTimersByTimeAsync(0)

      expect(recoverSession.mock.calls).toEqual([[7]])

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource reads as the login it was opened under', () => {
  const CHAT = 'live_chat/get_live_chat'
  const chatPolls = (client: ReturnType<typeof fakeClient>): unknown[][] =>
    client.actions.execute.mock.calls.filter((call) => call[0] === CHAT)

  function sourceFor(
    authManager: YouTubeAuthManager,
    getReader: () => Promise<unknown> = vi.fn()
  ): YouTubeSource {
    return new YouTubeSource(
      'aaaaaaaaaaa',
      getReader as unknown as () => Promise<never>,
      idleFetch,
      emotes,
      authManager
    )
  }

  it('keeps the reader across a cookie refresh; its next poll uses the new client', async () => {
    vi.useFakeTimers()
    try {
      const first = fakeClient('cA')
      const refreshed = fakeClient('cB')
      const session = signedIn(first)
      const source = sourceFor(session.auth)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      const pollsBefore = chatPolls(first).length
      expect(pollsBefore).toBeGreaterThan(0)

      session.rotate(refreshed)
      await vi.advanceTimersByTimeAsync(10_000)

      // The same reader carried on: its next poll continues from the old client's last answer.
      expect(chatPolls(first)).toHaveLength(pollsBefore)
      expect(chatPolls(refreshed)[0]?.[1]).toMatchObject({ continuation: 'cA' })
      expect(first.getInfo).toHaveBeenCalledTimes(1)
      expect(refreshed.getInfo).not.toHaveBeenCalled()
      expect(source.status()).toMatchObject({ state: 'live' })

      // The status and metadata polls moved to the new client too.
      const statusBefore = first.getBasicInfo.mock.calls.length
      const requestsBefore = first.actions.execute.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(first.getBasicInfo).toHaveBeenCalledTimes(statusBefore)
      expect(first.actions.execute).toHaveBeenCalledTimes(requestsBefore)
      expect(refreshed.getBasicInfo).toHaveBeenCalled()
      expect(refreshed.actions.execute.mock.calls.some((call) => call[0] !== CHAT)).toBe(true)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads as neither the old nor the new login until it is reconnected', async () => {
    vi.useFakeTimers()
    try {
      const old = fakeClient('cA')
      const next = fakeClient('cB')
      const session = signedIn(old)
      const source = sourceFor(session.auth)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      const oldRequests = old.actions.execute.mock.calls.length
      const oldStatus = old.getBasicInfo.mock.calls.length

      session.changeLogin(next)
      await vi.advanceTimersByTimeAsync(45_000)

      expect(old.actions.execute).toHaveBeenCalledTimes(oldRequests)
      expect(old.getBasicInfo).toHaveBeenCalledTimes(oldStatus)
      expect(next.actions.execute).not.toHaveBeenCalled()

      // The reconnect an identity change brings reads as the new login.
      await source.disconnect()
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(chatPolls(next)[0]?.[1]).toMatchObject({ continuation: 'c0' })
      expect(old.actions.execute).toHaveBeenCalledTimes(oldRequests)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('builds the reader only after the page snapshot, on the client current by then', async () => {
    vi.useFakeTimers()
    try {
      const stale = fakeClient('cA')
      const refreshed = fakeClient('cB')
      const session = signedIn(stale, 4)
      const page = deferred<unknown>()
      session.manager.fetchLiveChatBootstrap.mockReturnValue(page.promise)
      const source = sourceFor(session.auth)

      const connecting = source.connect()
      await vi.advanceTimersByTimeAsync(0)
      // The page is asked for as the login the open saw; no poll goes out meanwhile.
      expect(session.manager.fetchLiveChatBootstrap.mock.calls).toEqual([['c0', 4, 'aaaaaaaaaaa']])
      expect(chatPolls(stale)).toHaveLength(0)

      session.rotate(refreshed) // the refused page made the auth manager refresh the session
      page.resolve(undefined)
      await connecting
      await vi.advanceTimersByTimeAsync(10_000)

      expect(chatPolls(stale)).toHaveLength(0)
      expect(chatPolls(refreshed)[0]?.[1]).toMatchObject({ continuation: 'c0' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts no reader when disconnected while the page snapshot is being fetched', async () => {
    vi.useFakeTimers()
    try {
      const client = fakeClient('cA')
      const session = signedIn(client)
      const page = deferred<unknown>()
      session.manager.fetchLiveChatBootstrap.mockReturnValue(page.promise)
      const source = sourceFor(session.auth)

      const connecting = source.connect()
      await vi.advanceTimersByTimeAsync(0)
      await source.disconnect()
      page.resolve(undefined)
      await connecting
      await vi.advanceTimersByTimeAsync(60_000)

      expect(chatPolls(client)).toHaveLength(0)
      expect(source.status()).toEqual({ state: 'offline' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('decides again when someone signs in while the anonymous client is being built', async () => {
    vi.useFakeTimers()
    try {
      const anonymous = fakeClient('cA')
      const authed = fakeClient('cB')
      const session = signedIn(undefined, 0) // nobody signed in yet
      const building = deferred<unknown>()
      const source = sourceFor(session.auth, () => building.promise)

      const connecting = source.connect()
      await vi.advanceTimersByTimeAsync(0)
      session.changeLogin(authed)
      building.resolve(anonymous)
      await connecting
      await vi.advanceTimersByTimeAsync(0)

      expect(anonymous.getInfo).not.toHaveBeenCalled()
      expect(anonymous.actions.execute).not.toHaveBeenCalled()
      expect(authed.getInfo).toHaveBeenCalledTimes(1)
      expect(session.manager.fetchLiveChatBootstrap.mock.calls[0]?.[1]).toBe(1)
      expect(chatPolls(authed).length).toBeGreaterThan(0)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops reading anonymously once someone has signed in', async () => {
    vi.useFakeTimers()
    try {
      const anonymous = fakeClient('cA')
      const authed = fakeClient('cB')
      const session = signedIn(undefined, 0) // nobody signed in
      const source = sourceFor(session.auth, () => Promise.resolve(anonymous))
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      const requests = anonymous.actions.execute.mock.calls.length
      const statusPolls = anonymous.getBasicInfo.mock.calls.length
      expect(chatPolls(anonymous).length).toBeGreaterThan(0)

      session.changeLogin(authed)
      await vi.advanceTimersByTimeAsync(45_000)

      expect(anonymous.actions.execute).toHaveBeenCalledTimes(requests)
      expect(anonymous.getBasicInfo).toHaveBeenCalledTimes(statusPolls)
      expect(authed.actions.execute).not.toHaveBeenCalled()

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks for the page snapshot as the login the open saw, even if it changed', async () => {
    vi.useFakeTimers()
    try {
      const old = fakeClient('cA')
      const info = deferred<unknown>()
      old.getInfo.mockReturnValue(info.promise)
      const session = signedIn(old, 4)
      const source = sourceFor(session.auth)

      const connecting = source.connect()
      await vi.advanceTimersByTimeAsync(0)
      session.changeLogin(fakeClient('cB'))
      info.resolve(liveInfo())
      await connecting

      // The auth manager refuses a page asked for as a login that is over.
      expect(session.manager.fetchLiveChatBootstrap.mock.calls).toEqual([['c0', 4, 'aaaaaaaaaaa']])

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource post-live handling', () => {
  it('treats a channel target resolving to a post-live replay as ended and finds the next stream', async () => {
    vi.useFakeTimers()
    try {
      const replayInfo = {
        basic_info: {
          is_live: false,
          is_live_content: true,
          channel_id: 'UC1000000000000000000000'
        },
        livechat: { continuation: 'r0', is_replay: true }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValueOnce(replayInfo).mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const pageFetch = vi.fn().mockResolvedValue({
        ok: true,
        url: 'https://www.youtube.com/watch?v=ddddddddddd',
        text: () => Promise.resolve('')
      })
      const source = new YouTubeSource(
        '@foo',
        () => Promise.resolve(yt as never),
        pageFetch as unknown as typeof fetch,
        emotes,
        auth
      )

      await source.connect()
      // The just-ended stream's replay is never latched onto: no reader, status ENDED.
      expect(source.status()).toEqual({ state: 'ended' })
      expect(yt.actions.execute).not.toHaveBeenCalled()

      // The re-resolve loop keeps running and picks up the channel's next live stream.
      await vi.advanceTimersByTimeAsync(120_000)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps replay behavior for a fixed-video column', async () => {
    const replayInfo = {
      basic_info: {
        is_live: false,
        is_post_live_dvr: true,
        channel_id: 'UC1000000000000000000000'
      },
      livechat: { continuation: 'r0', is_replay: true }
    }
    const yt = {
      getInfo: vi.fn().mockResolvedValue(replayInfo),
      getBasicInfo: vi.fn(),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )

    await source.connect()
    expect(source.status()).toEqual({ state: 'replay' })
    await source.disconnect()
  })
})

describe('YouTubeSource waiting → live transition', () => {
  it('flips to live at the announced start time rather than on the slow poll', async () => {
    vi.useFakeTimers()
    try {
      const scheduledStart = Date.now() + 10_000
      const info = {
        basic_info: {
          is_upcoming: true,
          is_live: false,
          channel_id: 'UC1000000000000000000000',
          start_timestamp: new Date(scheduledStart)
        },
        livechat: { continuation: 'c0', is_replay: false }
      }
      const emptyChat = {
        data: {
          continuationContents: {
            liveChatContinuation: {
              actions: [],
              continuations: [{ timedContinuationData: { continuation: 'c1', timeoutMs: 5000 } }]
            }
          }
        }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValue(info),
        getBasicInfo: vi
          .fn()
          .mockResolvedValue({ basic_info: { is_live: true, is_upcoming: false } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChat) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'waiting', scheduledStart })
      expect(yt.getBasicInfo).not.toHaveBeenCalled()

      // The next status poll lands on the announced start time (~10s), not 30s later.
      await vi.advanceTimersByTimeAsync(11_000)
      expect(yt.getBasicInfo).toHaveBeenCalled()
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource chat stall surfacing', () => {
  it('keeps an error while chat polling fails even though video-status polling keeps succeeding', async () => {
    vi.useFakeTimers()
    try {
      const info = {
        basic_info: { is_live: true, channel_id: 'UC1000000000000000000000' },
        livechat: { continuation: 'c0', is_replay: false }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValue(info),
        // Video status keeps succeeding (live)…
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        // …while the chat poll keeps failing.
        actions: { execute: vi.fn().mockRejectedValue(new Error('chat endpoint down')) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(120_000)

      // A successful video-status poll must not mask the ongoing chat failure.
      expect(yt.getBasicInfo).toHaveBeenCalled()
      expect(source.status().state).toBe('error')

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource end-of-stream races', () => {
  it('an in-flight status poll cannot resurrect live after the chat ended', async () => {
    vi.useFakeTimers()
    try {
      let chatHealthy = true
      const execute = vi
        .fn()
        .mockImplementation(() => Promise.resolve(chatHealthy ? emptyChatResponse() : { data: {} }))
      const inflight = deferred<unknown>()
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockReturnValueOnce(inflight.promise),
        actions: { execute }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(30_000) // status poll 1 starts and stays in flight
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(1)

      chatHealthy = false // the chat ends: two unreadable responses confirm it
      await vi.advanceTimersByTimeAsync(30_000)
      expect(source.status()).toEqual({ state: 'ended' })

      inflight.resolve({ basic_info: { is_live: true } }) // the stale poll finally lands
      await vi.advanceTimersByTimeAsync(0)
      expect(source.status()).toEqual({ state: 'ended' })

      // …and it must not have restarted the status-poll loop either.
      await vi.advanceTimersByTimeAsync(300_000)
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(1)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource status-poll end confirmation', () => {
  it('does not end the stream on a single transient not-live status poll', async () => {
    vi.useFakeTimers()
    try {
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi
          .fn()
          .mockResolvedValueOnce({ basic_info: {} }) // transient glitch / parse drift
          .mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(30_000) // the glitch poll — must not end the column
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(30_000) // the next poll says live again
      expect(yt.getBasicInfo.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a live poll between two not-live polls resets the end confirmation', async () => {
    vi.useFakeTimers()
    try {
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi
          .fn()
          .mockResolvedValueOnce({ basic_info: {} }) // miss 1
          .mockResolvedValueOnce({ basic_info: { is_live: true } }) // recovers → reset
          .mockResolvedValueOnce({ basic_info: {} }) // miss 1 again — still not confirmed
          .mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      await vi.advanceTimersByTimeAsync(90_000)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource fixed-video waiting-room recovery', () => {
  it('re-opens a fixed video whose waiting-room chat closed, instead of ending it forever', async () => {
    vi.useFakeTimers()
    try {
      const waitingInfo = {
        basic_info: {
          is_upcoming: true,
          is_live: false,
          channel_id: 'UC1000000000000000000000'
        },
        livechat: { continuation: 'w0', is_replay: false }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValueOnce(waitingInfo).mockResolvedValue(liveInfo()),
        getBasicInfo: vi
          .fn()
          .mockResolvedValue({ basic_info: { is_upcoming: true, is_live: false } }),
        actions: {
          execute: vi
            .fn()
            // The waiting-room chat is closed/recreated: two unreadable 200s end the reader.
            .mockResolvedValueOnce({ data: {} })
            .mockResolvedValueOnce({ data: {} })
            .mockResolvedValue(emptyChatResponse())
        }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'waiting' })

      await vi.advanceTimersByTimeAsync(30_000) // the reader confirms the (waiting-room) end
      expect(source.status()).toEqual({ state: 'ended' })

      // …but the stream never started: the low-frequency re-open finds it live and recovers.
      await vi.advanceTimersByTimeAsync(120_000)
      expect(yt.getInfo).toHaveBeenCalledTimes(2)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays terminal for a fixed video that genuinely ended while live', async () => {
    vi.useFakeTimers()
    try {
      let chatHealthy = true
      const execute = vi
        .fn()
        .mockImplementation(() => Promise.resolve(chatHealthy ? emptyChatResponse() : { data: {} }))
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      chatHealthy = false
      await vi.advanceTimersByTimeAsync(30_000)
      expect(source.status()).toEqual({ state: 'ended' })

      // No re-resolve: a fixed video that ended live is over for good.
      await vi.advanceTimersByTimeAsync(600_000)
      expect(yt.getInfo).toHaveBeenCalledTimes(1)
      expect(source.status()).toEqual({ state: 'ended' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource imminent-poll decay', () => {
  it('falls back from the 5s cadence to the normal poll once the start is long overdue', async () => {
    vi.useFakeTimers()
    try {
      const scheduledStart = Date.now() + 5_000
      const stillWaiting = {
        basic_info: { is_upcoming: true, is_live: false, start_timestamp: new Date(scheduledStart) }
      }
      const info = {
        basic_info: {
          is_upcoming: true,
          is_live: false,
          channel_id: 'UC1000000000000000000000',
          start_timestamp: new Date(scheduledStart)
        },
        livechat: { continuation: 'c0', is_replay: false }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValue(info),
        getBasicInfo: vi.fn().mockResolvedValue(stillWaiting),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      await vi.advanceTimersByTimeAsync(5_000) // poll 1 lands on the announced start
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(10_000) // shortly past the start: imminent cadence
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(3)

      await vi.advanceTimersByTimeAsync(700_000) // sail well past the 10-minute grace window
      const settled = yt.getBasicInfo.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000) // the late premiere now polls at 30s, not 5s
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(settled + 2)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource poisoned continuation recovery', () => {
  it('re-bootstraps the chat with a fresh continuation after sustained poll failures', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockImplementation((_endpoint: string, payload: unknown) => {
        const { continuation } = payload as { continuation: string }
        return continuation === 'c-fresh'
          ? Promise.resolve(emptyChatResponse('c-fresh'))
          : Promise.reject(new Error('400'))
      })
      const yt = {
        getInfo: vi
          .fn()
          .mockResolvedValueOnce(liveInfo('c-poisoned'))
          .mockResolvedValue(liveInfo('c-fresh')),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(40_000) // a few failures in → stalled error surfaced
      expect(source.status()).toEqual({
        state: 'error',
        message: 'Live chat connection lost — retrying'
      })

      // After ~10 consecutive failures the source tears the chat down, re-runs getInfo for a
      // fresh continuation, and the new reader recovers.
      await vi.advanceTimersByTimeAsync(500_000)
      expect(yt.getInfo).toHaveBeenCalledTimes(2)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource re-bootstrap staleness', () => {
  it('a stale in-flight status poll cannot flip the state after an onBroken re-bootstrap', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockImplementation((_endpoint: string, payload: unknown) => {
        const { continuation } = payload as { continuation: string }
        return continuation === 'c-fresh'
          ? Promise.resolve(emptyChatResponse('c-fresh'))
          : Promise.reject(new Error('400'))
      })
      const inflight = deferred<unknown>()
      const yt = {
        getInfo: vi
          .fn()
          .mockResolvedValueOnce(liveInfo('c-poisoned'))
          .mockResolvedValue(liveInfo('c-fresh')),
        getBasicInfo: vi
          .fn()
          .mockReturnValueOnce(inflight.promise)
          .mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      await vi.advanceTimersByTimeAsync(30_000) // status poll 1 starts and stays in flight
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(1)

      // Sustained chat-poll failures hit BROKEN_THRESHOLD → re-bootstrap onto 'c-fresh'.
      await vi.advanceTimersByTimeAsync(500_000)
      expect(yt.getInfo).toHaveBeenCalledTimes(2)
      expect(source.status()).toEqual({ state: 'live' })

      // The pre-re-bootstrap poll finally lands claiming 'waiting' — it must be stale.
      inflight.resolve({ basic_info: { is_upcoming: true } })
      await vi.advanceTimersByTimeAsync(0)
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource send-restriction probe races', () => {
  it('a stale probe result cannot overwrite a newer one', async () => {
    const first = deferred<string | undefined>()
    const second = deferred<string | undefined>()
    const localAuth = {
      ...signedOut,
      sendMessage: vi.fn(),
      checkSendRestriction: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
      getEmojiCatalog: vi.fn().mockResolvedValue([]),
      fetchLiveChatBootstrap: vi.fn().mockResolvedValue(undefined)
    } as unknown as YouTubeAuthManager
    const yt = {
      getInfo: vi.fn().mockResolvedValue(liveInfo()),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      localAuth
    )

    await source.connect() // probe 1 (the old identity) is in flight
    source.refreshSendability() // identity switch → probe 2

    second.resolve(undefined) // the new identity may chat
    await new Promise((resolve) => setTimeout(resolve, 0))
    first.resolve('Members-only chat') // the old identity's slow result lands last
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The stale restriction must not leave the composer wrongly read-only.
    expect(source.sendRestriction()).toBeUndefined()

    await source.disconnect()
  })
})

describe('YouTubeSource send gating', () => {
  function authWith(sendMessage: ReturnType<typeof vi.fn>): YouTubeAuthManager {
    return {
      ...signedOut,
      sendMessage,
      checkSendRestriction: vi.fn().mockResolvedValue(undefined),
      getEmojiCatalog: vi.fn().mockResolvedValue([]),
      fetchLiveChatBootstrap: vi.fn().mockResolvedValue(undefined)
    } as unknown as YouTubeAuthManager
  }

  it('rejects sends once the stream has ended even though the video id is still known', async () => {
    vi.useFakeTimers()
    try {
      const sendMessage = vi.fn().mockResolvedValue(undefined)
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: false } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        authWith(sendMessage)
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })
      await source.send('hello')
      expect(sendMessage).toHaveBeenCalledTimes(1)

      // Two consecutive not-live status polls confirm the end (one alone could be a glitch).
      await vi.advanceTimersByTimeAsync(30_000)
      expect(source.status()).toEqual({ state: 'live' })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(source.status()).toEqual({ state: 'ended' })
      await expect(source.send('too late')).rejects.toThrow(
        'The stream has ended — no live chat to send to'
      )
      expect(sendMessage).toHaveBeenCalledTimes(1)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('while the chat is not connected', () => {
    const NOT_CONNECTED = 'Not connected to this chat — wait for it to reconnect'

    /** A live source whose second `getInfo` (the reconnect's) waits for `reopen`. */
    function reconnecting() {
      const reopen = deferred<unknown>()
      const writes = {
        sendMessage: vi.fn().mockResolvedValue(undefined),
        runMessageAction: vi.fn().mockResolvedValue(undefined),
        runUnattendedHide: vi.fn().mockResolvedValue('sent'),
        runHeldAction: vi.fn().mockResolvedValue(undefined)
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValueOnce(liveInfo()).mockReturnValue(reopen.promise),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        {
          ...(authWith(writes.sendMessage) as unknown as Record<string, unknown>),
          ...writes
        } as unknown as YouTubeAuthManager
      )
      return { source, writes, reopen }
    }

    it('refuses a send, a menu action and a pre-ban after a disconnect', async () => {
      const { source, writes } = reconnecting()
      await source.connect()
      await source.disconnect()

      await expect(source.send('hello')).rejects.toThrow(NOT_CONNECTED)
      await expect(source.runMessageAction('menu-token', 'ban')).rejects.toThrow(NOT_CONNECTED)
      await expect(source.runUnattendedBan('menu-token', () => true)).rejects.toThrow(NOT_CONNECTED)
      expect(writes.sendMessage).not.toHaveBeenCalled()
      expect(writes.runMessageAction).not.toHaveBeenCalled()
      expect(writes.runUnattendedHide).not.toHaveBeenCalled()
    })

    it('refuses a held-message action after a disconnect', async () => {
      const { source, writes } = reconnecting()
      await source.connect()
      await source.runHeldAction('held-token')
      expect(writes.runHeldAction).toHaveBeenCalledTimes(1)
      await source.disconnect()

      await expect(source.runHeldAction('held-token')).rejects.toThrow(NOT_CONNECTED)
      expect(writes.runHeldAction).toHaveBeenCalledTimes(1)
    })

    it('refuses writes while the chat reader is being restarted, until it has read the stream again', async () => {
      vi.useFakeTimers()
      try {
        const reread = deferred<unknown>()
        const writes = {
          sendMessage: vi.fn().mockResolvedValue(undefined),
          runMessageAction: vi.fn().mockResolvedValue(undefined)
        }
        const yt = {
          getInfo: vi
            .fn()
            .mockResolvedValueOnce(liveInfo('c-poisoned'))
            .mockReturnValue(reread.promise),
          getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
          actions: {
            execute: vi.fn((_endpoint: string, payload: unknown) =>
              (payload as { continuation: string }).continuation === 'c-fresh'
                ? Promise.resolve(emptyChatResponse('c-fresh'))
                : Promise.reject(new Error('400'))
            )
          }
        }
        const source = new YouTubeSource(
          'aaaaaaaaaaa',
          () => Promise.resolve(yt as never),
          idleFetch,
          emotes,
          {
            ...(authWith(writes.sendMessage) as unknown as Record<string, unknown>),
            ...writes
          } as unknown as YouTubeAuthManager
        )
        await source.connect()
        await vi.advanceTimersByTimeAsync(500_000) // the reader gives its continuation up
        expect(yt.getInfo).toHaveBeenCalledTimes(2)

        await expect(source.runMessageAction('menu-token', 'ban')).rejects.toThrow(NOT_CONNECTED)
        expect(writes.runMessageAction).not.toHaveBeenCalled()

        reread.resolve(liveInfo('c-fresh'))
        await vi.advanceTimersByTimeAsync(0)
        await source.runMessageAction('menu-token', 'ban')
        expect(writes.runMessageAction).toHaveBeenCalledTimes(1)
        await source.disconnect()
      } finally {
        vi.useRealTimers()
      }
    })

    it('says it is reconnecting, not that the stream ended, until the reconnect has read the stream', async () => {
      const { source, writes, reopen } = reconnecting()
      await source.connect()
      await source.disconnect()
      const reconnect = source.connect()

      await expect(source.send('hello')).rejects.toThrow(NOT_CONNECTED)
      expect(writes.sendMessage).not.toHaveBeenCalled()

      reopen.resolve(liveInfo())
      await reconnect
      await source.send('hello')
      expect(writes.sendMessage).toHaveBeenCalledTimes(1)
      await source.disconnect()
    })
  })

  it('rejects sends before any video has been resolved', async () => {
    const sendMessage = vi.fn()
    const source = new YouTubeSource(
      '@foo',
      () => new Promise(() => undefined) as Promise<never>,
      idleFetch,
      emotes,
      authWith(sendMessage)
    )
    await expect(source.send('hi')).rejects.toThrow('No live video to send to')
    expect(sendMessage).not.toHaveBeenCalled()
  })
})

describe('YouTubeSource status-poll backoff', () => {
  it('backs off the waiting-room cadence while status polls fail and resets on success', async () => {
    vi.useFakeTimers()
    try {
      const scheduledStart = Date.now() + 5_000
      const info = {
        basic_info: {
          is_upcoming: true,
          is_live: false,
          channel_id: 'UC1000000000000000000000',
          start_timestamp: new Date(scheduledStart)
        },
        livechat: { continuation: 'c0', is_replay: false }
      }
      const stillWaiting = {
        basic_info: { is_upcoming: true, is_live: false, start_timestamp: new Date(scheduledStart) }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValue(info),
        getBasicInfo: vi
          .fn()
          .mockResolvedValueOnce(stillWaiting) // poll 1 at the announced start
          .mockRejectedValueOnce(new Error('net')) // poll 2 fails → next in 10s
          .mockRejectedValueOnce(new Error('net')) // poll 3 fails → next in 20s
          .mockResolvedValue(stillWaiting), // poll 4 succeeds → back to the 5s cadence
        actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      await vi.advanceTimersByTimeAsync(5_000) // poll 1 lands on the announced start
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000) // imminent cadence → poll 2 (fails)
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(5_000) // 5s of the 10s backoff — no poll yet
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(5_000) // 10s reached → poll 3 (fails)
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(15_000) // 15s of the 20s backoff — still waiting
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(5_000) // 20s reached → poll 4 (succeeds)
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(5_000) // success resets the cadence to imminent
      expect(yt.getBasicInfo).toHaveBeenCalledTimes(5)

      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource degraded-chat surfacing', () => {
  it('stamps degraded onto the live status while the reader reports sustained unknowns', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const textAction = {
        addChatItemAction: {
          item: {
            liveChatTextMessageRenderer: {
              id: 'm1',
              authorName: { simpleText: 'Alice' },
              message: { runs: [{ text: 'hello' }] },
              timestampUsec: '1700000000000000'
            }
          }
        }
      }
      const chat = (actions: unknown[]): unknown => ({
        data: {
          continuationContents: {
            liveChatContinuation: {
              actions,
              continuations: [{ timedContinuationData: { continuation: 'c1', timeoutMs: 5000 } }]
            }
          }
        }
      })
      // One unknown per three actions (~33%) per poll: three in a row trip the reader's detector.
      const unhealthy = chat([{ someNewAction: {} }, textAction, textAction])
      const info = {
        basic_info: { is_live: true, channel_id: 'UC1000000000000000000000' },
        livechat: { continuation: 'c0', is_replay: false }
      }
      const chatPolls = vi
        .fn()
        .mockResolvedValueOnce(unhealthy)
        .mockResolvedValueOnce(unhealthy)
        .mockResolvedValueOnce(unhealthy)
        .mockResolvedValue(chat([textAction]))
      const yt = {
        getInfo: vi.fn().mockResolvedValue(info),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: {
          // InnerTube answers per endpoint: the live-metadata poll gets its own (empty) response
          // and must not consume the chat polls queued below.
          execute: vi.fn((endpoint: string) =>
            endpoint === '/updated_metadata' ? Promise.resolve({ data: {} }) : chatPolls()
          )
        }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )

      await source.connect()
      expect(source.status()).toEqual({ state: 'live' })

      await vi.advanceTimersByTimeAsync(0) // poll 1
      await vi.advanceTimersByTimeAsync(2000) // polls 2–3 → reader reports degraded
      expect(source.status()).toEqual({ state: 'live', degraded: true })

      await vi.advanceTimersByTimeAsync(3000) // three clean polls → recovered
      expect(source.status()).toEqual({ state: 'live' })

      await source.disconnect()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource emoji catalog refresh', () => {
  it('reloads the emoji catalog when sendability is refreshed after a login', async () => {
    const catalog = [
      { shortcut: ':hi:', emojiId: 'UC1000000000000000000000/abc', url: 'https://e/hi.png' }
    ]
    const localEmotes = {
      ensureChannel: vi.fn(),
      tokenize: (fragments: Fragment[]): Fragment[] => fragments,
      setYouTubeEmojis: vi.fn()
    } as unknown as EmoteEngine
    const localAuth = {
      ...signedOut,
      sendMessage: vi.fn(),
      checkSendRestriction: vi.fn().mockResolvedValue(undefined),
      // Logged out when the chat connects (empty catalog); the post-login refresh sees emojis.
      getEmojiCatalog: vi.fn().mockResolvedValueOnce([]).mockResolvedValue(catalog)
    } as unknown as YouTubeAuthManager
    const yt = {
      getInfo: vi.fn().mockResolvedValue(liveInfo()),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      localEmotes,
      localAuth
    )

    await source.connect()
    expect(localAuth.getEmojiCatalog).toHaveBeenCalledTimes(1)
    expect(localEmotes.setYouTubeEmojis).not.toHaveBeenCalled()

    source.refreshSendability()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(localAuth.getEmojiCatalog).toHaveBeenCalledTimes(2)
    expect(localEmotes.setYouTubeEmojis).toHaveBeenCalledWith('UC1000000000000000000000', [
      {
        code: ':hi:',
        provider: 'youtube',
        url: 'https://e/hi.png',
        zeroWidth: false,
        animated: false
      }
    ])

    await source.disconnect()
  })
})

describe('YouTubeSource user profile', () => {
  function sourceWith(yt: unknown): YouTubeSource {
    return new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )
  }

  it('builds a profile from the modern PageHeader channel shape', async () => {
    const channel = {
      metadata: {
        title: 'Lofi Girl',
        description: 'beats to relax/study to. '.repeat(20),
        avatar: [{ url: 'https://yt3.example/s88.jpg', width: 88, height: 88 }],
        vanity_channel_url: 'http://www.youtube.com/@PixelGardener'
      },
      header: {
        content: {
          title: { text: { text: 'Lofi Girl' } },
          image: {
            avatar: { image: [{ url: 'https://yt3.example/s160.jpg', width: 160, height: 160 }] }
          },
          metadata: {
            metadata_rows: [
              { metadata_parts: [{ text: { text: '@PixelGardener' } }] },
              {
                metadata_parts: [
                  { text: { text: '15.2M subscribers' } },
                  { text: { text: '441 videos' } }
                ]
              }
            ]
          }
        }
      }
    }
    const yt = { getChannel: vi.fn().mockResolvedValue(channel) }

    const profile = await sourceWith(yt).getUserProfile('UCaaaaaaaaaaaaaaaaaaaaaa')

    expect(yt.getChannel).toHaveBeenCalledWith('UCaaaaaaaaaaaaaaaaaaaaaa')
    expect(profile).toMatchObject({
      platform: 'youtube',
      userId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      displayName: 'Lofi Girl',
      handle: '@PixelGardener',
      // The largest avatar wins across the metadata + header thumbnail sets.
      avatarUrl: 'https://yt3.example/s160.jpg',
      audience: '15.2M subscribers',
      url: 'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa'
    })
    // The multi-page description is capped (with an ellipsis); the join date is not fetched.
    expect(profile?.description?.length).toBeLessThanOrEqual(300)
    expect(profile?.description?.endsWith('…')).toBe(true)
    expect(profile?.createdAt).toBeUndefined()
  })

  it('builds a profile from the classic C4TabbedHeader shape', async () => {
    const channel = {
      metadata: { title: 'Some Creator' },
      header: {
        author: {
          name: 'Some Creator',
          thumbnails: [{ url: 'https://yt3.example/a.jpg', width: 48, height: 48 }]
        },
        channel_handle: { text: '@somecreator' },
        subscribers: { text: '1.23K subscribers' }
      }
    }
    const yt = { getChannel: vi.fn().mockResolvedValue(channel) }

    const profile = await sourceWith(yt).getUserProfile('UCabc0000000000000000000')

    expect(profile).toEqual({
      platform: 'youtube',
      userId: 'UCabc0000000000000000000',
      displayName: 'Some Creator',
      handle: '@somecreator',
      avatarUrl: 'https://yt3.example/a.jpg',
      audience: '1.23K subscribers',
      url: 'https://www.youtube.com/channel/UCabc0000000000000000000'
    })
  })

  it('returns undefined when the channel fetch or the reader itself fails', async () => {
    const yt = { getChannel: vi.fn().mockRejectedValue(new Error('channel not found')) }
    expect(await sourceWith(yt).getUserProfile('UCabc0000000000000000000')).toBeUndefined()

    const noReader = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.reject(new Error('offline')),
      idleFetch,
      emotes,
      auth
    )
    expect(await noReader.getUserProfile('UCabc0000000000000000000')).toBeUndefined()
  })

  it('returns undefined when the page carries no usable title', async () => {
    const yt = { getChannel: vi.fn().mockResolvedValue({ metadata: {}, header: {} }) }
    expect(await sourceWith(yt).getUserProfile('UCabc0000000000000000000')).toBeUndefined()
  })
})

describe('YouTubeSource creator identity', () => {
  it('resolves the creator channel + name from basic_info and derives the streamer key', async () => {
    const yt = {
      getInfo: vi.fn().mockResolvedValue({
        basic_info: {
          is_live: true,
          channel_id: 'UCmade-up000000000000000',
          author: 'Moss Flower'
        },
        livechat: { continuation: 'c0', is_replay: false }
      }),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )

    await source.connect()
    expect(source.creator()).toEqual({
      channelId: 'UCmade-up000000000000000',
      name: 'Moss Flower'
    })
    expect(source.streamerKey()).toBe('mossflower')

    await source.disconnect()
  })

  it('reports the persisted streamer key even after the creator resolves', async () => {
    const yt = {
      getInfo: vi.fn().mockResolvedValue({
        basic_info: {
          is_live: true,
          channel_id: 'UCmade-up000000000000000',
          author: 'Moss Flower'
        },
        livechat: { continuation: 'c0', is_replay: false }
      }),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth,
      { persistedStreamerKey: 'other' }
    )

    await source.connect()
    expect(source.creator()).toEqual({
      channelId: 'UCmade-up000000000000000',
      name: 'Moss Flower'
    })
    expect(source.streamerKey()).toBe('other')

    await source.disconnect()
  })

  it('drops a stored key once the handle resolves to a different creator', async () => {
    // A handle can change hands; the new owner's income must not file under the old key.
    const yt = {
      getInfo: vi.fn().mockResolvedValue({
        basic_info: {
          is_live: true,
          channel_id: 'UCnew-owner0000000000000',
          author: 'New Owner'
        },
        livechat: { continuation: 'c0', is_replay: false }
      }),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth,
      { persistedStreamerKey: 'oldowner', persistedCreatorId: 'UCold-owner0000000000000' }
    )
    expect(source.streamerKey()).toBe('oldowner') // trusted until the video says otherwise
    await source.connect()
    expect(source.streamerKey()).toBe('newowner')
    await source.disconnect()
  })

  it("keys a column opened by video by the channel's handle, not its display name", async () => {
    // @Tidal_Fern displays as "Tidal Fern ch. Reef Collective"; the handle is the username a Twitch tab
    // would share, so it is the key.
    const yt = {
      getInfo: vi.fn().mockResolvedValue({
        basic_info: {
          is_live: true,
          channel_id: 'UCtidal00000000000000000',
          author: 'Tidal Fern ch. Reef Collective'
        },
        secondary_info: { owner: { author: { url: 'https://www.youtube.com/@Tidal_Fern' } } },
        livechat: { continuation: 'c0', is_replay: false }
      }),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )
    await source.connect()
    expect(source.streamerKey()).toBe('tidalfern')
    expect(source.creator()?.handle).toBe('@Tidal_Fern')
    await source.disconnect()
  })

  it('lets the handle replace a stored name-derived key, but keeps a key stored by association', async () => {
    const ytFor = () => ({
      getInfo: vi.fn().mockResolvedValue({
        basic_info: {
          is_live: true,
          channel_id: 'UCtidal00000000000000000',
          author: 'Tidal Fern ch. Reef Collective'
        },
        secondary_info: { owner: { author: { url: 'https://www.youtube.com/@Tidal_Fern' } } },
        livechat: { continuation: 'c0', is_replay: false }
      }),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    })
    // Stored by an earlier run from the display name alone: the handle is the better identity.
    const fromName = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(ytFor() as never),
      idleFetch,
      emotes,
      auth,
      {
        persistedStreamerKey: 'tidalfernchreefcollective',
        persistedCreatorId: 'UCtidal00000000000000000'
      }
    )
    await fromName.connect()
    expect(fromName.streamerKey()).toBe('tidalfern')
    await fromName.disconnect()
    // Stored because the user added this room from a Twitch tab's menu: their say-so stands.
    const associated = new YouTubeSource(
      'bbbbbbbbbbb',
      () => Promise.resolve(ytFor() as never),
      idleFetch,
      emotes,
      auth,
      { persistedStreamerKey: 'sometwitchlogin', persistedCreatorId: 'UCtidal00000000000000000' }
    )
    await associated.connect()
    expect(associated.streamerKey()).toBe('sometwitchlogin')
    await associated.disconnect()
  })

  it('falls back to a target-based key before the creator resolves', () => {
    const source = new YouTubeSource(
      '@MossFlower',
      () => new Promise(() => undefined) as Promise<never>,
      idleFetch,
      emotes,
      auth
    )
    expect(source.creator()).toBeUndefined()
    expect(source.streamerKey()).toBe('mossflower')
  })
})

describe('YouTubeSource raw action sink', () => {
  it('forwards rawSink into the reader, receiving each raw action', async () => {
    const yt = {
      getInfo: vi.fn().mockResolvedValue(liveInfo()),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: {
        execute: vi.fn().mockResolvedValue({
          data: {
            continuationContents: {
              liveChatContinuation: {
                actions: [{ someUnknownAction: {} }],
                continuations: [{ timedContinuationData: { continuation: 'c1', timeoutMs: 5000 } }]
              }
            }
          }
        })
      }
    }
    const rawSink = vi.fn()
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth,
      { rawSink }
    )

    await source.connect()
    // The reader's first poll runs after an intervening bootstrap-fetch microtask, not
    // synchronously within connect() — give it a tick.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rawSink).toHaveBeenCalledWith({ someUnknownAction: {} })

    await source.disconnect()
  })
})

describe('YouTubeSource channel URL resolution', () => {
  it('fetches the /live page for a /channel URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      url: 'https://www.youtube.com/watch?v=ddddddddddd',
      text: () => Promise.resolve('')
    })
    const yt = {
      getInfo: vi.fn().mockResolvedValue({
        basic_info: { is_live: true, channel_id: 'UC1000000000000000000000' },
        livechat: undefined
      }),
      getBasicInfo: vi.fn(),
      actions: { execute: vi.fn() }
    }
    const source = new YouTubeSource(
      'https://www.youtube.com/channel/UC123abcDEF0000000000000',
      () => Promise.resolve(yt as never),
      fetchMock as unknown as typeof fetch,
      emotes,
      auth
    )

    await source.connect()
    expect(fetchMock).toHaveBeenCalledWith(
      'https://www.youtube.com/channel/UC123abcDEF0000000000000/live'
    )

    await source.disconnect()
  })

  it('refuses to fetch a non-YouTube URL target (SSRF guard)', async () => {
    const fetchMock = vi.fn()
    const yt = { getInfo: vi.fn(), getBasicInfo: vi.fn(), actions: { execute: vi.fn() } }
    const source = new YouTubeSource(
      'https://evil.example.com/c/SomeName',
      () => Promise.resolve(yt as never),
      fetchMock as unknown as typeof fetch,
      emotes,
      auth
    )

    await source.connect()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(source.status()).toEqual({ state: 'offline' })

    await source.disconnect()
  })
})

describe('YouTubeSource live metadata', () => {
  /** A `/updated_metadata` response in the captured shape (synthetic values). */
  function metadata(viewers: string, likes: string, continuation = 'm1'): unknown {
    return {
      data: {
        continuation: { timedContinuationData: { timeoutMs: 5000, continuation } },
        actions: [
          {
            updateViewershipAction: {
              viewCount: { videoViewCountRenderer: { originalViewCount: viewers, isLive: true } }
            }
          }
        ],
        frameworkUpdates: {
          entityBatchUpdate: {
            mutations: [{ payload: { likeCountEntity: { likeCountIfIndifferentNumber: likes } } }]
          }
        }
      }
    }
  }

  function liveSource(metadataResponses: () => Promise<unknown>): {
    source: YouTubeSource
    execute: ReturnType<typeof vi.fn>
  } {
    const execute = vi.fn((endpoint: string) =>
      endpoint === '/updated_metadata' ? metadataResponses() : Promise.resolve(emptyChatResponse())
    )
    const yt = {
      getInfo: vi.fn().mockResolvedValue(liveInfo()),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )
    return { source, execute }
  }

  function metadataCalls(execute: ReturnType<typeof vi.fn>): unknown[] {
    return execute.mock.calls.filter(([endpoint]) => endpoint === '/updated_metadata')
  }

  it('shows viewers and likes on the live status, then follows the continuation', async () => {
    vi.useFakeTimers()
    try {
      const responses = vi
        .fn()
        .mockResolvedValueOnce(metadata('1500', '42', 'm1'))
        .mockResolvedValue(metadata('1600', '45', 'm2'))
      const { source, execute } = liveSource(responses)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(source.status()).toEqual({ state: 'live', viewers: 1500, likes: 42 })
      expect(metadataCalls(execute)[0]).toEqual([
        '/updated_metadata',
        { videoId: 'aaaaaaaaaaa', parse: false }
      ])

      await vi.advanceTimersByTimeAsync(34_000) // the 30s floor + at most 3s jitter
      expect(source.status()).toEqual({ state: 'live', viewers: 1600, likes: 45 })
      expect(metadataCalls(execute)[1]).toEqual([
        '/updated_metadata',
        { continuation: 'm1', parse: false }
      ])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the last values and the live state when a poll fails, and starts over from the video', async () => {
    vi.useFakeTimers()
    try {
      const responses = vi
        .fn()
        .mockResolvedValueOnce(metadata('1500', '42', 'm1'))
        .mockRejectedValueOnce(new Error('HTTP 500'))
        .mockResolvedValue(metadata('1700', '50', 'm3'))
      const { source, execute } = liveSource(responses)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(34_000) // second poll fails
      expect(source.status()).toEqual({ state: 'live', viewers: 1500, likes: 42 })

      await vi.advanceTimersByTimeAsync(60_000) // retry after the failure delay
      expect(metadataCalls(execute)[2]).toEqual([
        '/updated_metadata',
        { videoId: 'aaaaaaaaaaa', parse: false }
      ])
      expect(source.status()).toEqual({ state: 'live', viewers: 1700, likes: 50 })
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops polling once disconnected', async () => {
    vi.useFakeTimers()
    try {
      const { source, execute } = liveSource(() => Promise.resolve(metadata('10', '1')))
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      await source.disconnect()
      const calls = metadataCalls(execute).length
      await vi.advanceTimersByTimeAsync(300_000)
      expect(metadataCalls(execute).length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource channelJoinedText', () => {
  const CHANNEL = 'UCcccccccccccccccccccccc'
  const AUTHOR = 'UCaaaaaaaaaaaaaaaaaaaaaa'

  /** A connected live source whose signed-in panel read answers with `read`. */
  async function liveWith(read: unknown): Promise<{ source: YouTubeSource; calls: unknown[][] }> {
    const calls: unknown[][] = []
    const withPanel = {
      ...(auth as unknown as Record<string, unknown>),
      readChannelActivity: vi.fn(async (...args: unknown[]) => {
        calls.push(args)
        return read
      })
    } as unknown as YouTubeAuthManager
    const info = {
      basic_info: { is_live: true, channel_id: CHANNEL },
      livechat: { continuation: 'c0', is_replay: false }
    }
    const yt = {
      getInfo: vi.fn().mockResolvedValue(info),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      withPanel
    )
    await source.connect()
    return { source, calls }
  }

  const panel = (items: unknown[]): unknown => ({
    content: {
      engagementPanelSectionListRenderer: { content: { sectionListRenderer: { contents: items } } }
    }
  })

  it('reads the join text through the stream’s broadcaster and video', async () => {
    const { source, calls } = await liveWith({
      kind: 'panel',
      data: panel([
        {
          liveChatProfileIdentityViewModel: { channelCreateTime: { content: 'Joined 2 days ago' } }
        }
      ])
    })
    await expect(source.channelJoinedText(AUTHOR, source.streamTarget())).resolves.toEqual({
      kind: 'text',
      text: 'Joined 2 days ago'
    })
    expect(calls).toEqual([[CHANNEL, 'aaaaaaaaaaa', AUTHOR]])
    await source.disconnect()
  })

  it('tells signed out, refused, failed, changed login, not a panel, no text apart', async () => {
    for (const [read, expected] of [
      // Signed out is not "this account doesn't moderate here": it gets its own notice.
      [{ kind: 'logged-out' }, { kind: 'logged-out' }],
      // YouTube answers 403 to every account that doesn't moderate the chat.
      [{ kind: 'refused' }, { kind: 'unavailable' }],
      [{ kind: 'failed' }, { kind: 'transient' }],
      // Was `transient`, which is remembered for 30 s: a read made as a login that has since
      // changed is now told apart, so that nothing is remembered from it.
      [{ kind: 'identity-changed' }, { kind: 'identity-changed' }],
      // Was `unavailable`, which backs the whole column off for 5 minutes: a 200 that isn't the
      // moderator panel proves nothing about whether this account moderates the chat.
      [{ kind: 'panel', data: { error: 'not allowed' } }, { kind: 'unexpected-shape' }],
      // Was `no-text`, which is remembered as "not found" for the account: an empty panel list
      // doesn't show the author at all, so it says nothing about their join date.
      [{ kind: 'panel', data: panel([]) }, { kind: 'unexpected-shape' }],
      [
        {
          kind: 'panel',
          data: panel([
            { liveChatProfileIdentityViewModel: { channelName: { content: '@somechatter' } } }
          ])
        },
        { kind: 'no-text' }
      ]
    ] as const) {
      const { source } = await liveWith(read)
      await expect(source.channelJoinedText(AUTHOR, source.streamTarget())).resolves.toEqual(
        expected
      )
      await source.disconnect()
    }
  })
})

describe('YouTubeSource user card — panel requests share the scheduler', () => {
  const CHANNEL = 'UCcccccccccccccccccccccc'
  const AUTHOR = 'UCaaaaaaaaaaaaaaaaaaaaaa'

  /** A connected live source on `panels` whose panel reads are recorded and answer "refused". */
  async function liveOn(panels: PanelScheduler): Promise<{
    source: YouTubeSource
    reads: ReturnType<typeof vi.fn>
  }> {
    const reads = vi.fn(async (..._args: unknown[]) => ({ kind: 'refused' }))
    const withPanel = {
      ...(auth as unknown as Record<string, unknown>),
      readChannelActivity: reads
    } as unknown as YouTubeAuthManager
    const info = {
      basic_info: { is_live: true, channel_id: CHANNEL },
      livechat: { continuation: 'c0', is_replay: false }
    }
    const yt = {
      getInfo: vi.fn().mockResolvedValue(info),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute: vi.fn().mockResolvedValue(emptyChatResponse()) }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      withPanel,
      { panels }
    )
    await source.connect()
    return { source, reads }
  }

  it('asks for a user card behind the request in flight, ahead of waiting lookups', async () => {
    const panels = new PanelScheduler()
    const { source, reads } = await liveOn(panels)
    vi.useFakeTimers()
    try {
      const order: string[] = []
      let finishFirst: () => void = () => {}
      const lookup = (name: string) => async (): Promise<void> => {
        order.push(name)
      }
      void panels.request(
        { channelId: 'youtube:@other', columnEpoch: 1 },
        () => {
          order.push('lookup-1')
          return new Promise<void>((resolve) => {
            finishFirst = resolve
          })
        },
        'background'
      )
      void panels.request(
        { channelId: 'youtube:@other', columnEpoch: 1 },
        lookup('lookup-2'),
        'background'
      )
      reads.mockImplementationOnce(async () => {
        order.push('card')
        return { kind: 'refused' }
      })
      const card = source.getUserModerationHistory(AUTHOR)
      await vi.advanceTimersByTimeAsync(10_000)
      // One panel request at a time: the card waits for the lookup that is out.
      expect(order).toEqual(['lookup-1'])
      finishFirst()
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['lookup-1', 'card'])
      await expect(card).resolves.toBeUndefined()
      expect(reads).toHaveBeenCalledWith(CHANNEL, 'aaaaaaaaaaa', AUTHOR)
      // And spaced like any other panel request.
      await vi.advanceTimersByTimeAsync(3999)
      expect(order).toEqual(['lookup-1', 'card'])
      await vi.advanceTimersByTimeAsync(1)
      expect(order).toEqual(['lookup-1', 'card', 'lookup-2'])
    } finally {
      vi.useRealTimers()
      await source.disconnect()
    }
  })

  it('shows the card without the history when the column’s panel work is revoked', async () => {
    const panels = new PanelScheduler()
    const { source, reads } = await liveOn(panels)
    void panels.request(
      { channelId: 'youtube:@other', columnEpoch: 1 },
      () => new Promise(() => undefined),
      'background'
    )
    const card = source.getUserModerationHistory(AUTHOR)
    panels.revoke(source.id)
    await expect(card).resolves.toBeUndefined()
    expect(reads).not.toHaveBeenCalled()
    await source.disconnect()
  })
})

describe('YouTubeSource live metadata — one request at a time', () => {
  function metadata(viewers: string, timeoutMs = 5000, isLive = true): unknown {
    return {
      data: {
        continuation: { timedContinuationData: { timeoutMs, continuation: `m-${viewers}` } },
        actions: [
          {
            updateViewershipAction: {
              viewCount: { videoViewCountRenderer: { originalViewCount: viewers, isLive } }
            }
          }
        ]
      }
    }
  }

  function live(metadataResponses: () => Promise<unknown>): {
    source: YouTubeSource
    calls: () => number
  } {
    const execute = vi.fn((endpoint: string) =>
      endpoint === '/updated_metadata' ? metadataResponses() : Promise.resolve(emptyChatResponse())
    )
    const yt = {
      getInfo: vi.fn().mockResolvedValue(liveInfo()),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: { execute }
    }
    const source = new YouTubeSource(
      'aaaaaaaaaaa',
      () => Promise.resolve(yt as never),
      idleFetch,
      emotes,
      auth
    )
    return {
      source,
      calls: () =>
        execute.mock.calls.filter(([endpoint]) => endpoint === '/updated_metadata').length
    }
  }

  it('starts no second request while one is in flight, even when the status poll confirms live', async () => {
    vi.useFakeTimers()
    try {
      const held: Array<(value: unknown) => void> = []
      const { source, calls } = live(
        () =>
          new Promise((resolve) => {
            held.push(resolve)
          })
      )
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls()).toBe(1)
      await vi.advanceTimersByTimeAsync(31_000) // a status poll says live again, request still out
      expect(calls()).toBe(1)
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  // This request ignores the abort its 15 s deadline sends: the next one waits until it has
  // really ended (undici fails a silent request within 300 s), so two are never out at once.
  it('gives up on a slow request after 15 s, and asks again only once it has ended', async () => {
    vi.useFakeTimers()
    try {
      let fail: ((error: Error) => void) | undefined
      let first = true
      const { source, calls } = live(() => {
        if (first) {
          first = false
          return new Promise((_, reject) => {
            fail = reject
          })
        }
        return Promise.resolve(metadata('10'))
      })
      await source.connect()
      await vi.advanceTimersByTimeAsync(15_000 + 120_000)
      expect(calls()).toBe(1)
      fail?.(new Error('headers timeout'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(calls()).toBe(2)
      expect(source.status()).toMatchObject({ state: 'live', viewers: 10 })
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops showing viewers once a count says the stream is no longer live', async () => {
    vi.useFakeTimers()
    try {
      const ended = metadata('99999', 5000, false)
      const responses = vi.fn().mockResolvedValueOnce(metadata('1500')).mockResolvedValue(ended)
      const { source } = live(responses)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(source.status()).toMatchObject({ viewers: 1500 })
      await vi.advanceTimersByTimeAsync(34_000)
      expect(source.status()).not.toHaveProperty('viewers')
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps polling when the stream moves to a new video while a request is out', async () => {
    vi.useFakeTimers()
    try {
      const requests: unknown[] = []
      let release: ((value: unknown) => void) | undefined
      const execute = vi.fn((endpoint: string, args: unknown) => {
        if (endpoint !== '/updated_metadata') {
          return Promise.resolve(emptyChatResponse())
        }
        requests.push(args)
        if (requests.length === 1) {
          return new Promise((resolve) => {
            release = resolve
          })
        }
        return Promise.resolve(metadata('10'))
      })
      const chatNotOpenYet = {
        basic_info: { is_live: true, channel_id: 'UC1000000000000000000000' }
      }
      const yt = {
        getInfo: vi.fn().mockResolvedValueOnce(chatNotOpenYet).mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute }
      }
      const page = (videoId: string): unknown => ({
        ok: true,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        text: () => Promise.resolve('')
      })
      const pageFetch = vi
        .fn()
        .mockResolvedValueOnce(page('ddddddddddd'))
        .mockResolvedValue(page('eeeeeeeeeee'))
      const source = new YouTubeSource(
        '@foo',
        () => Promise.resolve(yt as never),
        pageFetch as unknown as typeof fetch,
        emotes,
        auth
      )
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(requests).toEqual([{ videoId: 'ddddddddddd', parse: false }])
      await vi.advanceTimersByTimeAsync(60_000) // the re-resolve finds the stream's new video
      release?.(metadata('5'))
      await vi.advanceTimersByTimeAsync(0)
      expect(requests.at(-1)).toEqual({ videoId: 'eeeeeeeeeee', parse: false })
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never waits less than 30 s or more than 5 minutes, whatever the server suggests', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const { source, calls } = live(() => Promise.resolve(metadata('10', 3_000_000_000)))
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls()).toBe(1)
      await vi.advanceTimersByTimeAsync(29_000)
      expect(calls()).toBe(1)
      // The ceiling holds with the jitter included.
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 29_000 - 1)
      expect(calls()).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls()).toBe(2)
      await source.disconnect()
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('starts a reconnected session from the video id, not the old continuation', async () => {
    vi.useFakeTimers()
    try {
      const requests: unknown[] = []
      const execute = vi.fn((endpoint: string, args: unknown) => {
        if (endpoint === '/updated_metadata') {
          requests.push(args)
          return Promise.resolve(metadata('10'))
        }
        return Promise.resolve(emptyChatResponse())
      })
      const yt = {
        getInfo: vi.fn().mockResolvedValue(liveInfo()),
        getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
        actions: { execute }
      }
      const source = new YouTubeSource(
        'aaaaaaaaaaa',
        () => Promise.resolve(yt as never),
        idleFetch,
        emotes,
        auth
      )
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      await source.disconnect()
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(requests).toEqual([
        { videoId: 'aaaaaaaaaaa', parse: false },
        { videoId: 'aaaaaaaaaaa', parse: false }
      ])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTubeSource stream target across a video change', () => {
  const FIRST_VIDEO = 'ddddddddddd'
  const NEXT_VIDEO = 'eeeeeeeeeee'
  const FIRST_BROADCASTER = 'UCdddddddddddddddddddddd'
  const NEXT_BROADCASTER = 'UCeeeeeeeeeeeeeeeeeeeeee'
  const AUTHOR = 'UCaaaaaaaaaaaaaaaaaaaaaa'

  /**
   * A handle source that resolves `FIRST_VIDEO` with its chat not yet open (so it re-resolves after
   * 60 s) and `NEXT_VIDEO` from then on; `nextInfo` answers the `getInfo` calls for `NEXT_VIDEO`.
   * Sends and panel reads are recorded with the video and broadcaster they were made for; a panel
   * read answers `answer()` (refused unless given), and panel requests take turns on `panels`.
   * An anonymous `get_panel` request answers `replyThread`.
   */
  function rollingSource(
    nextInfo: () => Promise<unknown>,
    options: {
      panels?: PanelScheduler
      answer?: () => Promise<unknown>
      firstInfo?: unknown
      engine?: EmoteEngine
      replyThread?: unknown
    } = {}
  ): {
    source: YouTubeSource
    sends: unknown[][]
    actions: string[]
    panelReads: unknown[][]
    resolved: Array<{ videoId: string; current: string | undefined; scope: string | undefined }>
  } {
    const sends: unknown[][] = []
    const actions: string[] = []
    const panelReads: unknown[][] = []
    const answer = options.answer ?? (() => Promise.resolve({ kind: 'refused' }))
    const recording = {
      ...(auth as unknown as Record<string, unknown>),
      sendMessage: vi.fn(async (videoId: string, broadcaster: string | undefined) => {
        sends.push([videoId, broadcaster])
      }),
      runMessageAction: vi.fn(async (menuToken: string) => {
        actions.push(menuToken)
      }),
      readChannelActivity: vi.fn(async (...args: unknown[]) => {
        panelReads.push(args)
        return answer()
      })
    } as unknown as YouTubeAuthManager
    const firstInfo = options.firstInfo ?? {
      basic_info: { is_live: true, channel_id: FIRST_BROADCASTER }
    }
    const yt = {
      getInfo: vi.fn((videoId: string) =>
        videoId === FIRST_VIDEO ? Promise.resolve(firstInfo) : nextInfo()
      ),
      getBasicInfo: vi.fn().mockResolvedValue({ basic_info: { is_live: true } }),
      actions: {
        execute: vi.fn((endpoint: string) => {
          if (endpoint === 'get_panel') {
            return Promise.resolve({ data: options.replyThread })
          }
          return Promise.resolve(
            endpoint === '/updated_metadata' ? { data: {} } : emptyChatResponse()
          )
        })
      }
    }
    const page = (videoId: string): unknown => ({
      ok: true,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      text: () => Promise.resolve('')
    })
    const pageFetch = vi
      .fn()
      .mockResolvedValueOnce(page(FIRST_VIDEO))
      .mockResolvedValue(page(NEXT_VIDEO))
    const source = new YouTubeSource(
      '@pixelgardener',
      () => Promise.resolve(yt as never),
      pageFetch as unknown as typeof fetch,
      options.engine ?? emotes,
      recording,
      options.panels === undefined ? undefined : { panels: options.panels }
    )
    const resolved: Array<{
      videoId: string
      current: string | undefined
      scope: string | undefined
    }> = []
    source.on('resolved', (videoId) => {
      resolved.push({
        videoId,
        current: source.resolvedVideoId(),
        scope: source.emoteScope()?.channelId
      })
    })
    return { source, sends, actions, panelReads, resolved }
  }

  const nextLiveInfo = {
    basic_info: { is_live: true, channel_id: NEXT_BROADCASTER },
    livechat: { continuation: 'c0', is_replay: false }
  }

  it('offers no target while the next video is being read, then the next video with its own broadcaster', async () => {
    vi.useFakeTimers()
    try {
      const reading = deferred<unknown>()
      const { source, sends, panelReads, resolved } = rollingSource(() => reading.promise)
      await source.connect()
      await vi.advanceTimersByTimeAsync(0)
      await source.send('hello')
      await source.channelJoinedText(AUTHOR, source.streamTarget())
      expect(sends).toEqual([[FIRST_VIDEO, FIRST_BROADCASTER]])
      expect(panelReads).toEqual([[FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR]])

      // The re-resolve found the next video; its getInfo answer is still out.
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(source.send('hello')).rejects.toThrow('No live video to send to')
      expect(source.streamTarget()).toBeUndefined()
      await expect(source.channelJoinedText(AUTHOR, source.streamTarget())).resolves.toEqual({
        kind: 'transient'
      })
      await expect(source.getUserModerationHistory(AUTHOR)).resolves.toBeUndefined()
      expect(source.resolvedVideoId()).toBeUndefined()
      expect(source.currentStream()).toBeUndefined()
      // The emote scope is the column's channel, not a write target: it holds through the roll.
      expect(source.emoteScope()).toEqual({ platform: 'youtube', channelId: FIRST_BROADCASTER })
      expect(sends).toHaveLength(1)
      expect(panelReads).toHaveLength(1)

      reading.resolve(nextLiveInfo)
      await vi.advanceTimersByTimeAsync(0)
      await source.send('hello')
      await source.channelJoinedText(AUTHOR, source.streamTarget())
      expect(sends).toEqual([
        [FIRST_VIDEO, FIRST_BROADCASTER],
        [NEXT_VIDEO, NEXT_BROADCASTER]
      ])
      expect(panelReads).toEqual([
        [FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR],
        [NEXT_BROADCASTER, NEXT_VIDEO, AUTHOR]
      ])
      // Each video is announced once, when the source already answers for it and its broadcaster.
      expect(resolved).toEqual([
        { videoId: FIRST_VIDEO, current: FIRST_VIDEO, scope: FIRST_BROADCASTER },
        { videoId: NEXT_VIDEO, current: NEXT_VIDEO, scope: NEXT_BROADCASTER }
      ])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A Twitch column of the same streamer, on its own room. */
  class TwitchPeer extends BaseChatSource {
    readonly id = 'twitch:pixelgardener'
    readonly platform = 'twitch' as const

    emoteScope(): { platform: 'twitch'; channelId: string } {
      return { platform: 'twitch', channelId: '42000001' }
    }

    streamerKey(): string {
      return 'pixelgardener'
    }

    async connect(): Promise<void> {}
    async disconnect(): Promise<void> {}
    async send(): Promise<void> {}
  }

  /**
   * The YouTube column and its Twitch peer on one manager and one real engine, wired as the app
   * wires them; the YouTube channel's BTTV set holds `gardenWave`. The next video's read fails.
   */
  async function linkedRoll(replyThread?: unknown): Promise<{
    source: YouTubeSource
    manager: SourceManager
    engine: EmoteEngine
    rendersIn: (platform: Platform, channelId: string) => boolean
  }> {
    vi.mocked(fetchBttvChannel).mockImplementation((platform, id) =>
      Promise.resolve(
        platform === 'youtube' && id === FIRST_BROADCASTER
          ? [
              {
                code: 'gardenWave',
                provider: 'bttv' as const,
                url: 'https://cdn.betterttv.net/emote/000000000000000000000001/1x',
                zeroWidth: false,
                animated: false
              }
            ]
          : []
      )
    )
    let manager: SourceManager | undefined
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) => manager?.linkedEmoteScopes(scope) ?? [],
      hiddenSevenTvSets: () => []
    })
    manager = new SourceManager(
      () => {},
      () => {},
      (scope) => engine.releaseChannel(scope.platform, scope.channelId)
    )
    const { source } = rollingSource(() => Promise.reject(new Error('network down')), {
      engine,
      replyThread
    })
    await manager.add(new TwitchPeer(), '#pixelgardener')
    await manager.add(source, source.id)
    await vi.advanceTimersByTimeAsync(0)
    await engine.whenChannelLoaded({ platform: 'youtube', channelId: FIRST_BROADCASTER })
    const rendersIn = (platform: Platform, channelId: string): boolean =>
      engine.tokenize([{ type: 'text', text: 'gardenWave' }], platform, channelId)[0]?.type ===
      'emote'
    return { source, manager, engine, rendersIn }
  }

  it("keeps rendering the column's emotes in a linked column while the next video fails to read", async () => {
    vi.useFakeTimers()
    try {
      const { source, manager, engine, rendersIn } = await linkedRoll()
      expect(rendersIn('twitch', '42000001')).toBe(true)

      await vi.advanceTimersByTimeAsync(60_000) // the next video's read fails
      expect(source.resolvedVideoId()).toBeUndefined()
      expect(rendersIn('twitch', '42000001')).toBe(true)
      await manager.disposeAll()
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("renders the column's emotes in a reply thread fetched while the next video fails to read", async () => {
    vi.useFakeTimers()
    try {
      const thread = {
        content: {
          engagementPanelSectionListRenderer: {
            content: {
              sectionListRenderer: {
                header: {
                  liveChatItemDisplayRenderer: {
                    item: {
                      liveChatPaidMessageRenderer: {
                        id: 'sc1',
                        authorName: { simpleText: '@leafwhistle' },
                        timestampUsec: '1780960616391332',
                        purchaseAmountText: { simpleText: '$5.00' },
                        message: { runs: [{ text: 'gardenWave' }] }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      const { source, manager, engine } = await linkedRoll(thread)
      const rendered = [
        [
          expect.objectContaining({
            type: 'emote',
            code: 'gardenWave',
            url: 'https://cdn.betterttv.net/emote/000000000000000000000001/1x'
          })
        ]
      ]
      const fetched = async (): Promise<unknown> =>
        (await source.getReplyThread('TOKEN')).map((message) => message.fragments)
      expect(await fetched()).toEqual(rendered)

      await vi.advanceTimersByTimeAsync(60_000) // the next video's read fails
      expect(source.resolvedVideoId()).toBeUndefined()
      expect(source.streamTarget()).toBeUndefined()
      expect(await fetched()).toEqual(rendered)
      await manager.disposeAll()
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("releases the column's emote scope when it is removed while the next video fails to read", async () => {
    vi.useFakeTimers()
    try {
      const { source, manager, engine, rendersIn } = await linkedRoll()

      await vi.advanceTimersByTimeAsync(60_000) // the next video's read fails
      expect(source.resolvedVideoId()).toBeUndefined()
      expect(rendersIn('youtube', FIRST_BROADCASTER)).toBe(true)
      await manager.remove(source.id)

      // Released: the channel's set is gone from the engine, not only unlinked from the peer.
      expect(rendersIn('youtube', FIRST_BROADCASTER)).toBe(false)
      expect(rendersIn('twitch', '42000001')).toBe(false)
      await manager.disposeAll()
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  /** An age-lookup resolver wired to `manager` as the app wires it. */
  function resolverOn(manager: SourceManager, panels: PanelScheduler): AccountAgeResolver {
    return new AccountAgeResolver(
      {
        twitchUsers: async () => new Map(),
        twitchLoggedIn: () => false,
        youtubePhase: () => 'logged-in',
        columnOpen: (channelId) => manager.has(channelId),
        youtubeTarget: (channelId) => manager.streamTargetOf(channelId),
        youtubeJoinedText: (channelId, userId, _signal, target) =>
          manager.channelJoinedText(channelId, userId, target)
      },
      panels
    )
  }

  /** A panel request that holds the scheduler's one slot, ignoring its abort, until released. */
  function holdPanels(panels: PanelScheduler): () => void {
    const held = deferred<undefined>()
    void panels.request(
      { channelId: 'youtube:@someoneelse', columnEpoch: 1 },
      () => held.promise,
      'background'
    )
    return () => held.resolve(undefined)
  }

  it('skips a user card queued before the column moved to the next video', async () => {
    vi.useFakeTimers()
    try {
      const panels = new PanelScheduler()
      const { source, panelReads } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        panels
      })
      await source.connect()
      await vi.advanceTimersByTimeAsync(44_000)
      const release = holdPanels(panels)
      await vi.advanceTimersByTimeAsync(1000)
      const card = source.getUserModerationHistory(AUTHOR)

      await vi.advanceTimersByTimeAsync(15_000) // the column moves to NEXT_VIDEO
      expect(source.resolvedVideoId()).toBe(NEXT_VIDEO)
      release()
      await vi.advanceTimersByTimeAsync(0)

      await expect(card).resolves.toBeUndefined()
      expect(panelReads).toEqual([])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips an age lookup queued before the column moved to the next video', async () => {
    vi.useFakeTimers()
    try {
      const panels = new PanelScheduler()
      const { source, panelReads } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        panels
      })
      const manager = new SourceManager(() => {})
      const resolver = resolverOn(manager, panels)
      await manager.add(source, source.id)
      await vi.advanceTimersByTimeAsync(0)
      const release = holdPanels(panels)
      const lookup = resolver.lookup('youtube', source.id, AUTHOR)

      await vi.advanceTimersByTimeAsync(60_000) // the column moves to NEXT_VIDEO
      expect(source.resolvedVideoId()).toBe(NEXT_VIDEO)
      const after = resolver.lookup('youtube', source.id, AUTHOR)
      release()
      await vi.advanceTimersByTimeAsync(0)

      await expect(lookup).resolves.toEqual({ ok: false, reason: 'transient' })
      // A lookup made after the move asks about the new video, unaffected by the skipped one.
      expect(panelReads).toEqual([[NEXT_BROADCASTER, NEXT_VIDEO, AUTHOR]])
      await expect(after).resolves.toEqual({ ok: false, reason: 'unavailable' })
      resolver.dispose()
      await manager.disposeAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not back the column off for a refusal about the video it has moved away from', async () => {
    vi.useFakeTimers()
    try {
      const OTHER_AUTHOR = 'UCbbbbbbbbbbbbbbbbbbbbbb'
      const panels = new PanelScheduler()
      const firstAnswer = deferred<unknown>()
      let reads = 0
      const { source, panelReads } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        panels,
        answer: () => {
          reads += 1
          return reads === 1 ? firstAnswer.promise : Promise.resolve({ kind: 'refused' })
        }
      })
      const manager = new SourceManager(() => {})
      const resolver = resolverOn(manager, panels)
      await manager.add(source, source.id)
      await vi.advanceTimersByTimeAsync(0)
      const first = resolver.lookup('youtube', source.id, AUTHOR)
      await vi.advanceTimersByTimeAsync(0)
      expect(panelReads).toEqual([[FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR]])

      await manager.reconnectAll() // reopens on NEXT_VIDEO while the read is out
      expect(source.resolvedVideoId()).toBe(NEXT_VIDEO)
      firstAnswer.resolve({ kind: 'refused' })
      await expect(first).resolves.toEqual({ ok: false, reason: 'transient' })

      const next = resolver.lookup('youtube', source.id, OTHER_AUTHOR)
      await vi.advanceTimersByTimeAsync(4000)
      expect(panelReads).toEqual([
        [FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR],
        [NEXT_BROADCASTER, NEXT_VIDEO, OTHER_AUTHOR]
      ])
      await expect(next).resolves.toEqual({ ok: false, reason: 'unavailable' })
      resolver.dispose()
      await manager.disposeAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a menu action while the next video is being read, then takes it on the next video', async () => {
    vi.useFakeTimers()
    try {
      const reading = deferred<unknown>()
      const { source, actions } = rollingSource(() => reading.promise)
      await source.connect()
      await source.runMessageAction('first-token', 'ban')

      await vi.advanceTimersByTimeAsync(60_000) // the next video's getInfo answer is still out
      await expect(source.runMessageAction('stale-token', 'ban')).rejects.toThrow(
        'Not connected to this chat — wait for it to reconnect'
      )

      reading.resolve(nextLiveInfo)
      await vi.advanceTimersByTimeAsync(0)
      await source.runMessageAction('next-token', 'ban')
      expect(actions).toEqual(['first-token', 'next-token'])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a panel refusal to the video it was refused on, not the column’s next video', async () => {
    vi.useFakeTimers()
    try {
      const OTHER_AUTHOR = 'UCbbbbbbbbbbbbbbbbbbbbbb'
      const panels = new PanelScheduler()
      const { source, panelReads } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        panels
      })
      const manager = new SourceManager(() => {})
      const resolver = resolverOn(manager, panels)
      await manager.add(source, source.id)
      await vi.advanceTimersByTimeAsync(0)
      await expect(resolver.lookup('youtube', source.id, AUTHOR)).resolves.toEqual({
        ok: false,
        reason: 'unavailable'
      })

      await manager.reconnectAll() // the creator starts a new stream within the backoff
      expect(source.resolvedVideoId()).toBe(NEXT_VIDEO)
      const next = resolver.lookup('youtube', source.id, OTHER_AUTHOR)
      await vi.advanceTimersByTimeAsync(4000)

      expect(panelReads).toEqual([
        [FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR],
        [NEXT_BROADCASTER, NEXT_VIDEO, OTHER_AUTHOR]
      ])
      await expect(next).resolves.toEqual({ ok: false, reason: 'unavailable' })
      resolver.dispose()
      await manager.disposeAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers nothing from a failed read that ends after the column moved on', async () => {
    vi.useFakeTimers()
    try {
      const panels = new PanelScheduler()
      const firstAnswer = deferred<unknown>()
      let reads = 0
      const { source, panelReads } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        panels,
        answer: () => {
          reads += 1
          return reads === 1 ? firstAnswer.promise : Promise.resolve({ kind: 'refused' })
        }
      })
      const manager = new SourceManager(() => {})
      const resolver = resolverOn(manager, panels)
      await manager.add(source, source.id)
      await vi.advanceTimersByTimeAsync(0)
      const first = resolver.lookup('youtube', source.id, AUTHOR)
      await vi.advanceTimersByTimeAsync(0)

      await manager.reconnectAll() // reopens on NEXT_VIDEO while the read is out
      firstAnswer.resolve({ kind: 'failed' })
      await expect(first).resolves.toEqual({ ok: false, reason: 'transient' })

      // The same author, asked on the new video, is asked about it.
      const again = resolver.lookup('youtube', source.id, AUTHOR)
      await vi.advanceTimersByTimeAsync(4000)
      expect(panelReads).toEqual([
        [FIRST_BROADCASTER, FIRST_VIDEO, AUTHOR],
        [NEXT_BROADCASTER, NEXT_VIDEO, AUTHOR]
      ])
      await expect(again).resolves.toEqual({ ok: false, reason: 'unavailable' })
      resolver.dispose()
      await manager.disposeAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('forgets the creator when the next video has another broadcaster and names nobody', async () => {
    vi.useFakeTimers()
    try {
      const { source } = rollingSource(() => Promise.resolve(nextLiveInfo), {
        firstInfo: {
          basic_info: { is_live: true, channel_id: FIRST_BROADCASTER, author: 'Pixel Gardener' }
        }
      })
      await source.connect()
      expect(source.creator()?.channelId).toBe(FIRST_BROADCASTER)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(source.resolvedVideoId()).toBe(NEXT_VIDEO)
      expect(source.creator()).toBeUndefined()
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the old target withdrawn while the next video cannot be read, and announces it only once read', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const { source, sends, resolved } = rollingSource(() => {
        attempts += 1
        return attempts === 1
          ? Promise.reject(new Error('HTTP 500'))
          : Promise.resolve(nextLiveInfo)
      })
      await source.connect()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(attempts).toBe(1)
      await expect(source.send('hello')).rejects.toThrow()
      expect(source.resolvedVideoId()).toBeUndefined()
      expect(sends).toEqual([])
      expect(resolved.map((entry) => entry.videoId)).toEqual([FIRST_VIDEO])

      await vi.advanceTimersByTimeAsync(60_000)
      await source.send('hello')
      expect(sends).toEqual([[NEXT_VIDEO, NEXT_BROADCASTER]])
      expect(resolved.map((entry) => entry.videoId)).toEqual([FIRST_VIDEO, NEXT_VIDEO])
      await source.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('YouTube sources reconnected by their manager after a login change', () => {
  const STALLED_VIDEO = 'aaaaaaaaaaa'
  const HEALTHY_VIDEO = 'bbbbbbbbbbb'

  it('leaves no chat polling the old login while another reconnect is stalled', async () => {
    vi.useFakeTimers()
    try {
      const old = fakeClient('old-next')
      const next = fakeClient('new-next')
      // As the new login, the first chat's stream info never arrives.
      next.getInfo.mockImplementation((videoId: string) =>
        videoId === STALLED_VIDEO ? new Promise(() => {}) : Promise.resolve(liveInfo('new-c0'))
      )
      const session = signedIn(old)
      const manager = new SourceManager(() => {})
      for (const videoId of [STALLED_VIDEO, HEALTHY_VIDEO]) {
        const source = new YouTubeSource(
          videoId,
          vi.fn() as unknown as () => Promise<never>,
          idleFetch,
          emotes,
          session.auth
        )
        await manager.add(source, videoId)
      }
      await vi.advanceTimersByTimeAsync(5000)
      const chatPolls = (client: ReturnType<typeof fakeClient>): string[] =>
        client.actions.execute.mock.calls
          .filter((call) => call[0] === 'live_chat/get_live_chat')
          .map((call) => (call[1] as { continuation: string }).continuation)
      expect(chatPolls(old).filter((continuation) => continuation === 'c0')).toHaveLength(2)
      const oldRequests = old.actions.execute.mock.calls.length
      const oldStatus = old.getBasicInfo.mock.calls.length

      // What the auth manager does on a login change: move the session, then tell its listener.
      session.changeLogin(next)
      void manager.reconnectByPlatform('youtube')
      // The second chat is back, as the new login, without waiting for the stalled first one.
      await vi.advanceTimersByTimeAsync(5000)
      expect(chatPolls(next)).toContain('new-c0')

      await vi.advanceTimersByTimeAsync(120_000)
      expect(old.actions.execute).toHaveBeenCalledTimes(oldRequests)
      expect(old.getBasicInfo).toHaveBeenCalledTimes(oldStatus)
      expect(next.getInfo.mock.calls.map((call) => call[0]).toSorted()).toEqual([
        STALLED_VIDEO,
        HEALTHY_VIDEO
      ])
      expect(chatPolls(next)).toContain('new-c0')

      await manager.disposeAll()
    } finally {
      vi.useRealTimers()
    }
  })
})
