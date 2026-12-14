/**
 * Characterization of the YouTube live-metadata poll (`/updated_metadata`): when the next request
 * is scheduled after a success, a failure and the 15 s deadline; how long a request keeps the
 * source's slot; what a reconnect and a video change do.
 *
 * A source has one cancellable request slot for its whole life, not one per connection: a request
 * is aborted at its deadline, on a disconnect and when the source moves to another video, and the
 * slot is free again when the request has really ended. The tests that pinned the earlier
 * behaviour (the deadline only stopped waiting, a reconnect asked beside a request still out, a
 * video change kept the old video's timer) were rewritten for this and say what changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmoteEngine } from '@main/emotes/EmoteEngine'
import { currentRequestSignal } from '@main/net/requestSignal'
import type { Fragment } from '@shared/model'
import type { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'
import { YouTubeSource } from '@main/sources/youtube/YouTubeSource'

const VIDEO = 'aaaaaaaaaaa'
const NEXT_VIDEO = 'eeeeeeeeeee'
const FIRST_VIDEO = 'ddddddddddd'
/** With `Math.random` pinned to 0.5, the jitter adds 1.5 s to the 30 s floor. */
const FLOOR_DELAY_MS = 31_500
const RETRY_MS = 60_000

const emotes = {
  ensureChannel: vi.fn(),
  tokenize: (fragments: Fragment[]): Fragment[] => fragments
} as unknown as EmoteEngine

const auth = {
  // Nobody is signed in: the source asks who is acting before each open, and reads anonymously.
  identityEpoch: 0,
  clientForEpoch: (): undefined => undefined,
  sendMessage: vi.fn(),
  checkSendRestriction: vi.fn().mockResolvedValue(undefined),
  getEmojiCatalog: vi.fn().mockResolvedValue([]),
  fetchLiveChatBootstrap: vi.fn().mockResolvedValue(undefined)
} as unknown as YouTubeAuthManager

// The signaler's negotiation hangs harmlessly on a fetch that never answers.
const idleFetch = (() => new Promise<never>(() => {})) as unknown as typeof fetch

function liveInfo(): unknown {
  return {
    basic_info: { is_live: true, channel_id: 'UCcccccccccccccccccccccc' },
    livechat: { continuation: 'c0', is_replay: false }
  }
}

function emptyChatResponse(): unknown {
  return {
    data: {
      continuationContents: {
        liveChatContinuation: {
          actions: [],
          continuations: [{ timedContinuationData: { continuation: 'c1', timeoutMs: 5000 } }]
        }
      }
    }
  }
}

/** A `/updated_metadata` response in the captured shape (synthetic values). */
function metadata(viewers: string, timeoutMs = 5000): unknown {
  return {
    data: {
      continuation: { timedContinuationData: { timeoutMs, continuation: `m-${viewers}` } },
      actions: [
        {
          updateViewershipAction: {
            viewCount: { videoViewCountRenderer: { originalViewCount: viewers, isLive: true } }
          }
        }
      ]
    }
  }
}

interface Gate {
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

function gate(): Gate {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * A request that never answers and, like a real fetch, fails when the request signal it was
 * started under aborts. Started under no signal it would hang for good.
 */
function untilAborted(): Promise<never> {
  const signal = currentRequestSignal()
  return new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => {
      reject(signal.reason as Error)
    })
  })
}

/**
 * A fixed-video source that is live, whose metadata requests are answered by `answer` in order
 * (the request's index, from 0) and whose status polls answer with `basicInfo`. `peak` is the
 * largest number of metadata requests that were out at the same time.
 */
function liveSource(
  answer: (index: number) => Promise<unknown>,
  basicInfo: () => unknown = () => ({ basic_info: { is_live: true } })
): { source: YouTubeSource; requests: unknown[]; peak: () => number } {
  const requests: unknown[] = []
  let out = 0
  let peak = 0
  const ended = (): void => {
    out -= 1
  }
  const execute = vi.fn((endpoint: string, args: unknown) => {
    if (endpoint !== '/updated_metadata') {
      return Promise.resolve(emptyChatResponse())
    }
    requests.push(args)
    out += 1
    peak = Math.max(peak, out)
    const answered = answer(requests.length - 1)
    answered.then(ended, ended)
    return answered
  })
  const yt = {
    getInfo: vi.fn().mockResolvedValue(liveInfo()),
    getBasicInfo: vi.fn(() => Promise.resolve(basicInfo())),
    actions: { execute }
  }
  const source = new YouTubeSource(
    VIDEO,
    () => Promise.resolve(yt as never),
    idleFetch,
    emotes,
    auth
  )
  return { source, requests, peak: () => peak }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('characterization: metadata reschedule', () => {
  it('asks at once on going live, then 30 s plus jitter after each answer', async () => {
    const { source, requests } = liveSource(() => Promise.resolve(metadata('10')))
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS - 1)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ continuation: 'm-10', parse: false })
    await source.disconnect()
  })

  it('follows a server-suggested wait above the floor, plus jitter', async () => {
    const { source, requests } = liveSource(() => Promise.resolve(metadata('10', 45_000)))
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(46_500 - 1)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    await source.disconnect()
  })

  it('waits 60 s after a failed request and starts again from the video', async () => {
    const { source, requests } = liveSource((index) =>
      index === 1 ? Promise.reject(new Error('HTTP 500')) : Promise.resolve(metadata('10'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual({ videoId: VIDEO, parse: false })
    await source.disconnect()
  })

  it('moves no request earlier when a status poll confirms live while one is scheduled', async () => {
    const { source, requests } = liveSource(() => Promise.resolve(metadata('10', 120_000)))
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    // Status polls every 30 s say live; the next metadata request still waits its 121.5 s.
    await vi.advanceTimersByTimeAsync(121_500 - 1)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    await source.disconnect()
  })

  it('stops asking while the stream is not live, and asks at once when it is live again', async () => {
    let statusPolls = 0
    const { source, requests } = liveSource(
      () => Promise.resolve(metadata('10')),
      () => {
        statusPolls += 1
        return statusPolls === 1
          ? { basic_info: { is_upcoming: true } }
          : { basic_info: { is_live: true } }
      }
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    // The 30 s status poll says waiting; the metadata timer at 31.5 s finds it not live.
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS)
    expect(source.status().state).toBe('waiting')
    expect(requests).toHaveLength(1)
    // The 60 s status poll says live again and schedules a request with no delay; the fake
    // clock runs a zero-delay timer made during a tick 1 ms later.
    await vi.advanceTimersByTimeAsync(60_000 - FLOOR_DELAY_MS)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ continuation: 'm-10', parse: false })
    await source.disconnect()
  })
})

describe('characterization: metadata deadline and slot', () => {
  // Added with the cancellable slot: the deadline now aborts the request instead of only giving up
  // on it, so a request that stops when aborted frees the slot at 15 s and the 60 s retry counts
  // from there.
  it('aborts a silent request at 15 s and asks again 60 s after it stopped', async () => {
    const { source, requests, peak } = liveSource((index) =>
      index === 0 ? untilAborted() : Promise.resolve(metadata('20'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(15_000 + RETRY_MS - 1)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ videoId: VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 20 })
    expect(peak()).toBe(1)
    await source.disconnect()
  })

  // Unchanged in outcome, for a request that ignores its abort (a transport fault): it keeps the
  // slot until it ends by itself, and the 60 s retry counts from that end.
  it('gives up at 15 s, keeps the slot until the request ends, then waits 60 s from its end', async () => {
    const slow = gate()
    const { source, requests } = liveSource((index) =>
      index === 0 ? slow.promise : Promise.resolve(metadata('20'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(requests).toHaveLength(1)
    slow.reject(new Error('headers timeout'))
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(2)
    await source.disconnect()
  })

  it('ignores an answer that arrives after the deadline, and drops the continuation', async () => {
    const slow = gate()
    const { source, requests } = liveSource((index) => {
      if (index === 1) {
        return slow.promise
      }
      return Promise.resolve(metadata(index === 0 ? '10' : '30'))
    })
    await source.connect()
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(15_000)
    slow.resolve(metadata('99'))
    await vi.advanceTimersByTimeAsync(0)
    expect(source.status()).toMatchObject({ state: 'live', viewers: 10 })
    await vi.advanceTimersByTimeAsync(RETRY_MS)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual({ videoId: VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 30 })
    await source.disconnect()
  })

  // Changed with the cancellable slot: the slot belongs to the source, not to one connection, and
  // a disconnect aborts the request that is out. This test used to pin a reconnected source
  // asking at once beside the previous connection's request; now the old request is stopped
  // first, and the two are never out together.
  it('stops the request that is out on a disconnect, so a reconnected source asks alone', async () => {
    const { source, requests, peak } = liveSource((index) =>
      index === 0 ? untilAborted() : Promise.resolve(metadata('40'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    await source.disconnect()
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ videoId: VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 40 })
    expect(peak()).toBe(1)
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS - 1)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(3)
    await source.disconnect()
  })

  // The same reconnect when the old request ignores its abort: the reconnected source waits for
  // it to end, however long that takes, then asks at once.
  it('makes a reconnected source wait for a previous request that will not stop', async () => {
    const old = gate()
    const { source, requests, peak } = liveSource((index) =>
      index === 0 ? old.promise : Promise.resolve(metadata('40'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    await source.disconnect()
    await source.connect()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(requests).toHaveLength(1)
    // The old connection's late answer is not shown; it frees the slot for the new connection.
    old.resolve(metadata('77'))
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ videoId: VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 40 })
    expect(peak()).toBe(1)
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS - 1)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(3)
    await source.disconnect()
  })
})

describe('characterization: metadata across a video change', () => {
  /**
   * A handle source that resolves `FIRST_VIDEO` with its chat not yet open (so it re-resolves
   * after 60 s) and `NEXT_VIDEO` from then on.
   */
  function rollingSource(answer: (index: number) => Promise<unknown>): {
    source: YouTubeSource
    requests: unknown[]
  } {
    const requests: unknown[] = []
    const execute = vi.fn((endpoint: string, args: unknown) => {
      if (endpoint !== '/updated_metadata') {
        return Promise.resolve(emptyChatResponse())
      }
      requests.push(args)
      return answer(requests.length - 1)
    })
    const chatNotOpenYet = { basic_info: { is_live: true, channel_id: 'UCcccccccccccccccccccccc' } }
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
      .mockResolvedValueOnce(page(FIRST_VIDEO))
      .mockResolvedValue(page(NEXT_VIDEO))
    const source = new YouTubeSource(
      '@pixelgardener',
      () => Promise.resolve(yt as never),
      pageFetch as unknown as typeof fetch,
      emotes,
      auth
    )
    return { source, requests }
  }

  it('asks about the new video at once when the answer for the old one comes back', async () => {
    const out = gate()
    const { source, requests } = rollingSource((index) =>
      index === 0 ? out.promise : Promise.resolve(metadata('50'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toEqual([{ videoId: FIRST_VIDEO, parse: false }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests).toHaveLength(1)
    // The old video's answer is not shown for the new one.
    out.resolve(metadata('5'))
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ videoId: NEXT_VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 50 })
    await source.disconnect()
  })

  it('also asks at once when the old video’s request failed', async () => {
    const out = gate()
    const { source, requests } = rollingSource((index) =>
      index === 0 ? out.promise : Promise.resolve(metadata('50'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(60_000)
    out.reject(new Error('HTTP 500'))
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ videoId: NEXT_VIDEO, parse: false })
    await source.disconnect()
  })

  // Changed with the cancellable slot: moving to another video now cancels the request scheduled
  // for the old one. This test used to pin the new video waiting for that old timer (63 s); now
  // the new video is asked about as soon as it is taken up, and the old timer's moment passes
  // without a request.
  it('drops the request scheduled for the old video and asks about the new one at once', async () => {
    const { source, requests } = rollingSource((index) =>
      Promise.resolve(metadata(index === 0 ? '5' : '60'))
    )
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(source.status()).toMatchObject({ state: 'live', viewers: 5 })
    // Second request at 31.5 s (old video), third scheduled at 63 s; the video changes at 60 s.
    // The fake clock runs the zero-delay timer made during that tick 1 ms later.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests).toHaveLength(2)
    expect(source.status()).toEqual({ state: 'live' })
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual({ videoId: NEXT_VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 60 })
    await vi.advanceTimersByTimeAsync(FLOOR_DELAY_MS - 1)
    expect(requests).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(requests).toHaveLength(4)
    await source.disconnect()
  })

  // Added with the cancellable slot: the request that is out for the old video is aborted when
  // the source moves on, instead of being left to run to its deadline.
  it('aborts the old video’s request when the video changes, and asks about the new one', async () => {
    const { source, requests } = rollingSource((index) => {
      if (index === 1) {
        return untilAborted()
      }
      return Promise.resolve(index === 0 ? metadata('5', 50_000) : metadata('60'))
    })
    await source.connect()
    await vi.advanceTimersByTimeAsync(0)
    // The old video's second request goes out at 51.5 s and would run to its deadline at 66.5 s;
    // the video changes at 60 s.
    await vi.advanceTimersByTimeAsync(60_000 - 1)
    expect(requests).toEqual([
      { videoId: FIRST_VIDEO, parse: false },
      { continuation: 'm-5', parse: false }
    ])
    await vi.advanceTimersByTimeAsync(2)
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual({ videoId: NEXT_VIDEO, parse: false })
    expect(source.status()).toMatchObject({ state: 'live', viewers: 60 })
    await source.disconnect()
  })
})
