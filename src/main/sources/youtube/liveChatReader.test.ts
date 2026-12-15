import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  findModerationActivityContinuation,
  LiveChatReader,
  type LiveChatHandlers
} from '@main/sources/youtube/liveChatReader'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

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

function liveResponse(actions: unknown[], continuation = 'next', timeoutMs = 5000): unknown {
  return {
    data: {
      continuationContents: {
        liveChatContinuation: {
          actions,
          continuations: [{ timedContinuationData: { continuation, timeoutMs } }]
        }
      }
    }
  }
}

function handlers(over: Partial<LiveChatHandlers> = {}): LiveChatHandlers {
  return {
    onMessages: vi.fn(),
    onReplacements: vi.fn(),
    onClears: vi.fn(),
    onEnd: vi.fn(),
    onStall: vi.fn(),
    onResume: vi.fn(),
    onDegraded: vi.fn(),
    ...over
  }
}

describe('LiveChatReader cancellation', () => {
  it('does not dispatch messages when stopped while a poll is in flight', async () => {
    const inflight = deferred<unknown>()
    const actions = { execute: vi.fn().mockReturnValue(inflight.promise) }
    const handler = handlers()
    const reader = new LiveChatReader((() => actions) as never, 'youtube:x', 'c0', false, handler)

    reader.start()
    reader.stop()
    inflight.resolve(liveResponse([textAction]))
    await Promise.resolve()
    await Promise.resolve()

    expect(handler.onMessages).not.toHaveBeenCalled()
  })

  it('dispatches messages from a normal poll', async () => {
    const inflight = deferred<unknown>()
    const actions = {
      execute: vi
        .fn()
        .mockReturnValueOnce(inflight.promise)
        .mockReturnValue(new Promise(() => {}))
    }
    const onMessages = vi.fn()
    const reader = new LiveChatReader(
      (() => actions) as never,
      'youtube:x',
      'c0',
      false,
      handlers({ onMessages })
    )

    reader.start()
    inflight.resolve(liveResponse([textAction]))
    await Promise.resolve()
    await Promise.resolve()

    expect(onMessages).toHaveBeenCalledTimes(1)
    expect(onMessages.mock.calls[0]?.[0]).toHaveLength(1)
    reader.stop()
  })
})

describe('LiveChatReader failure handling', () => {
  it('surfaces a stall after repeated failures and resumes on the next success', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi
        .fn()
        .mockRejectedValueOnce(new Error('net'))
        .mockRejectedValueOnce(new Error('net'))
        .mockRejectedValueOnce(new Error('net'))
        .mockResolvedValue(liveResponse([]))
      const handler = handlers()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handler
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(300_000)

      expect(handler.onStall).toHaveBeenCalledTimes(1)
      expect(handler.onResume).toHaveBeenCalledTimes(1)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds a hung poll (wedged socket after a wake) into the failure backoff instead of freezing', async () => {
    vi.useFakeTimers()
    try {
      // Every request hangs forever — the poll ceiling must turn each into a failure and retry.
      const execute = vi.fn().mockReturnValue(new Promise(() => {}))
      const handler = handlers()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handler
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(600_000)

      // It did not hang on the first request: the ceiling fired, failures accrued, a stall surfaced.
      expect(execute.mock.calls.length).toBeGreaterThan(1)
      expect(handler.onStall).toHaveBeenCalled()
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rebootstraps a wedged reader: a ceiling timeout fires onBroken instead of stacking polls', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockReturnValue(new Promise(() => {})) // every request hangs forever
      let reader: LiveChatReader | undefined
      // Mirror the real wiring: the owner tears the reader down on onBroken (re-bootstraps a fresh one).
      const onBroken = vi.fn(() => reader?.stop())
      reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onBroken })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(50_000) // the 45s poll ceiling elapses on the first request

      expect(onBroken).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1) // torn down — no second, overlapping poll
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends only after two consecutive unreadable responses, retrying the same continuation first', async () => {
    vi.useFakeTimers()
    try {
      const onEnd = vi.fn()
      const execute = vi.fn().mockResolvedValue({ data: { continuationContents: {} } })
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onEnd })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1: unreadable → treated as a failure, not the end
      expect(onEnd).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000) // backoff passes → poll 2: unreadable again → ended
      expect(onEnd).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(2)
      // The retry reused the continuation rather than skipping ahead.
      expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'c0' })
      await vi.advanceTimersByTimeAsync(120_000) // the reader stopped — no further polls
      expect(execute).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not end on lone unreadable responses between readable polls', async () => {
    vi.useFakeTimers()
    try {
      const onEnd = vi.fn()
      const onMessages = vi.fn()
      const unrecognizedContinuation = {
        data: {
          continuationContents: {
            liveChatContinuation: { actions: [], continuations: [{ someNewKind: {} }] }
          }
        }
      }
      const execute = vi
        .fn()
        .mockResolvedValueOnce({ data: {} }) // missing continuationContents entirely
        .mockResolvedValueOnce(liveResponse([textAction]))
        .mockResolvedValueOnce(unrecognizedContinuation) // continuation type drifted
        .mockResolvedValue(liveResponse([textAction]))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onEnd, onMessages })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(40_000)
      expect(onEnd).not.toHaveBeenCalled()
      expect(onMessages).toHaveBeenCalled()
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(4)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fires onAuthError on a 401 poll failure (distinct from onStall) so the owner can recover the session', async () => {
    vi.useFakeTimers()
    try {
      const auth401 = new Error(
        'Request to https://www.youtube.com/youtubei/v1/live_chat/get_live_chat failed with status code 401'
      )
      const execute = vi.fn().mockRejectedValue(auth401)
      const onAuthError = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onAuthError })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(onAuthError).toHaveBeenCalled()
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not fire onAuthError for an ordinary (non-auth) poll failure', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockRejectedValue(new Error('network'))
      const onAuthError = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onAuthError })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(onAuthError).not.toHaveBeenCalled()
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fires onBroken once after sustained consecutive failures so the owner can re-bootstrap', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockRejectedValue(new Error('400'))
      let reader: LiveChatReader | undefined
      const onStall = vi.fn()
      // Mirror the real wiring: the owner tears the reader down on onBroken.
      const onBroken = vi.fn(() => reader?.stop())
      reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onStall, onBroken })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(onStall).toHaveBeenCalledTimes(1)
      expect(onBroken).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(10)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('LiveChatReader cadence', () => {
  it('polls a live chat at the fast cadence while messages are flowing', async () => {
    vi.useFakeTimers()
    try {
      // Server suggests 10s, but each poll carries a message → poll at the 1s active cadence.
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(execute).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(execute).toHaveBeenCalledTimes(3)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off geometrically toward the server cadence while a live chat is quiet', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 (empty) → next in 2s
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000) // poll 2 (empty) → next in 4s
      expect(execute).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2000) // only 2s elapsed of the 4s gap → no poll yet
      expect(execute).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2000) // 4s reached → poll 3
      expect(execute).toHaveBeenCalledTimes(3)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('snaps back to the fast cadence when a message arrives after a quiet spell', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi
        .fn()
        .mockResolvedValueOnce(liveResponse([], 'next', 10_000)) // empty → backs off to 2s
        .mockResolvedValue(liveResponse([textAction], 'next', 10_000)) // messages → 1s again
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 (empty) → next in 2s
      await vi.advanceTimersByTimeAsync(2000) // poll 2 (message) → snaps to 1s
      expect(execute).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000) // poll 3 at the fast cadence
      expect(execute).toHaveBeenCalledTimes(3)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps replay at the server cadence even while active', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 5000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        true,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000) // < 5s → no fast poll for replay
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(3000) // 5s total → next poll
      expect(execute).toHaveBeenCalledTimes(2)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('LiveChatReader signaler integration', () => {
  it('polls immediately on a nudge instead of waiting out the timer', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 → next scheduled in 2s
      expect(execute).toHaveBeenCalledTimes(1)
      reader.nudge(undefined)
      await vi.advanceTimersByTimeAsync(0) // nudge polls now, not in 2s
      expect(execute).toHaveBeenCalledTimes(2)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a nudge defeat the failure backoff', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi
        .fn()
        .mockRejectedValueOnce(new Error('net'))
        .mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 fails → backoff of at least 5s scheduled
      expect(execute).toHaveBeenCalledTimes(1)
      reader.nudge('1780318288318227')
      await vi.advanceTimersByTimeAsync(0) // the nudge must not trigger an immediate retry
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000) // still inside the minimum backoff window
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(8000) // backoff elapsed → the timer polls, carrying the nudge
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(execute.mock.calls[1]?.[1]).toMatchObject({
        invalidationPayloadLastPublishAtUsec: '1780318288318227'
      })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a nudge landing during a failing poll waits out the backoff instead of re-polling at once', async () => {
    vi.useFakeTimers()
    try {
      let rejectFirst!: (error: Error) => void
      const firstPoll = new Promise<never>((_resolve, reject) => {
        rejectFirst = reject
      })
      const execute = vi
        .fn()
        .mockReturnValueOnce(firstPoll)
        .mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start() // poll 1 is in flight
      reader.nudge(undefined) // lands mid-poll
      rejectFirst(new Error('net'))
      await vi.advanceTimersByTimeAsync(0) // the poll failed — no immediate re-poll
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(4000) // still backing off
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(6000) // backoff elapsed → retry
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces a nudge that arrives during an in-flight poll into one re-poll', async () => {
    vi.useFakeTimers()
    try {
      const first = deferred<unknown>()
      const execute = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start() // poll 1 is in flight, awaiting `first`
      reader.nudge(undefined) // lands mid-poll → re-poll once after it finishes
      first.resolve(liveResponse([], 'next', 10_000))
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(2)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds the slow backstop cadence while signal-driven and the push keeps up', async () => {
    vi.useFakeTimers()
    try {
      // Empty polls: the push delivers via nudges, so the backstop only checks in periodically.
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.setSignalDriven(true)
      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000) // active cadence would poll here; backstop won't
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(7000) // 8s backstop → poll 2
      expect(execute).toHaveBeenCalledTimes(2)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('polls fast when a backstop poll finds messages the push never nudged for', async () => {
    vi.useFakeTimers()
    try {
      // Messages every poll but no nudges = a silently-stalled signaler; the backstop must catch up.
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.setSignalDriven(true)
      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1: signal-driven, not nudged, has messages → behind
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000) // now polling fast → poll 2
      expect(execute).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000) // still fast → poll 3
      expect(execute).toHaveBeenCalledTimes(3)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns to the backstop once a nudge shows the push is delivering again', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.setSignalDriven(true)
      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1: behind (messages, no nudge)
      await vi.advanceTimersByTimeAsync(1000) // poll 2: fast
      expect(execute).toHaveBeenCalledTimes(2)
      reader.nudge(undefined) // a real signal → poll 3, push is delivering again
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(1000) // fast cadence would poll; back on the backstop now → won't
      expect(execute).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(7000) // 8s backstop → poll 4
      expect(execute).toHaveBeenCalledTimes(4)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('LiveChatReader parse health', () => {
  it('warns once per distinct unknown action type — never per message or per batch', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const unknownAction = { someNewAction: { ignored: true } }
      const execute = vi
        .fn()
        // Batch 1: the same new type twice plus a known message → exactly one warning.
        .mockResolvedValueOnce(liveResponse([unknownAction, unknownAction, textAction]))
        // Batch 2: the already-warned type again → no new warning.
        .mockResolvedValueOnce(liveResponse([unknownAction]))
        // Batch 3: a different new type → one more warning.
        .mockResolvedValueOnce(liveResponse([{ anotherNewAction: {} }]))
        .mockReturnValue(new Promise(() => {}))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[1]).toEqual({
        newTypes: ['someNewAction'],
        knownActions: 1,
        unknownActions: 2
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(warn).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5000)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[1]?.[1]).toEqual({
        newTypes: ['anotherNewAction'],
        knownActions: 1,
        unknownActions: 4
      })
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('stays silent for batches of known actions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const actions = {
        execute: vi
          .fn()
          .mockResolvedValueOnce(liveResponse([textAction]))
          .mockReturnValue(new Promise(() => {}))
      }
      const reader = new LiveChatReader(
        (() => actions) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await Promise.resolve()
      await Promise.resolve()

      expect(warn).not.toHaveBeenCalled()
      reader.stop()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('LiveChatReader sustained degradation', () => {
  const unknownAction = { someNewAction: {} }
  // One unknown per three actions = ~33% unknown share, above the 25% entry threshold.
  const unhealthyBatch = [unknownAction, textAction, textAction]
  const cleanBatch = [textAction]

  it('enters degraded after three consecutive unknown-heavy polls, firing the transition once', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse(unhealthyBatch))
      const onDegraded = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onDegraded })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1
      await vi.advanceTimersByTimeAsync(1000) // poll 2 — two unhealthy polls aren't enough
      expect(onDegraded).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000) // poll 3 → degraded
      expect(onDegraded).toHaveBeenCalledTimes(1)
      expect(onDegraded).toHaveBeenCalledWith(true)
      await vi.advanceTimersByTimeAsync(1000) // poll 4: still unhealthy → no re-fire
      expect(onDegraded).toHaveBeenCalledTimes(1)
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not enter on a single mixed poll', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const execute = vi
        .fn()
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValue(liveResponse(cleanBatch))
      const onDegraded = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onDegraded })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1: mixed
      await vi.advanceTimersByTimeAsync(5000) // several clean polls follow
      expect(onDegraded).not.toHaveBeenCalled()
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not enter while unknowns stay a small share of the streak', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // One unknown per five actions = 20% share — persistent, but below the 25% threshold.
      const trickle = [unknownAction, textAction, textAction, textAction, textAction]
      const execute = vi.fn().mockResolvedValue(liveResponse(trickle))
      const onDegraded = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onDegraded })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(5000) // six trickle polls in total
      expect(onDegraded).not.toHaveBeenCalled()
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('ignores quiet polls — they neither advance nor reset the unhealthy streak', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const execute = vi
        .fn()
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValueOnce(liveResponse([])) // quiet poll mid-streak
        .mockResolvedValue(liveResponse(unhealthyBatch))
      const onDegraded = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onDegraded })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1
      await vi.advanceTimersByTimeAsync(1000) // poll 2
      await vi.advanceTimersByTimeAsync(1000) // poll 3: quiet → streak unchanged
      expect(onDegraded).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2000) // poll 4 (backed-off): third unhealthy → degraded
      expect(onDegraded).toHaveBeenCalledTimes(1)
      expect(onDegraded).toHaveBeenCalledWith(true)
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('exits after a comparable clean stretch, firing the transition once', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const execute = vi
        .fn()
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValueOnce(liveResponse(unhealthyBatch))
        .mockResolvedValue(liveResponse(cleanBatch))
      const onDegraded = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onDegraded })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1
      await vi.advanceTimersByTimeAsync(2000) // polls 2–3 → degraded
      expect(onDegraded).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000) // clean polls 4–5: not enough to exit
      expect(onDegraded).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000) // clean poll 6 → recovered
      expect(onDegraded).toHaveBeenCalledTimes(2)
      expect(onDegraded).toHaveBeenLastCalledWith(false)
      await vi.advanceTimersByTimeAsync(2000) // further clean polls → no re-fire
      expect(onDegraded).toHaveBeenCalledTimes(2)
      reader.stop()
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('LiveChatReader live-chat selection (CUB-7)', () => {
  function withViewSelector(actions: unknown[] = []): unknown {
    return {
      data: {
        continuationContents: {
          liveChatContinuation: {
            actions,
            continuations: [
              { timedContinuationData: { continuation: 'top-next', timeoutMs: 5000 } }
            ],
            header: {
              liveChatHeaderRenderer: {
                viewSelector: {
                  sortFilterSubMenuRenderer: {
                    subMenuItems: [
                      {
                        selected: true,
                        continuation: { reloadContinuationData: { continuation: 'top' } }
                      },
                      {
                        selected: false,
                        continuation: { reloadContinuationData: { continuation: 'live' } }
                      }
                    ]
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const heldAction = {
    addChatItemAction: {
      item: {
        liveChatAutoModMessageRenderer: {
          id: 'held-1',
          timestampUsec: '1700000000000000',
          headerText: { runs: [{ text: 'This message is held for review.' }] },
          autoModeratedItem: {
            liveChatTextMessageRenderer: {
              id: 'held-1',
              authorName: { simpleText: 'Mallory' },
              message: { runs: [{ text: 'sketchy' }] },
              timestampUsec: '1700000000000000'
            }
          },
          moderationButtons: [
            {
              buttonRenderer: {
                text: { simpleText: 'Show' },
                serviceEndpoint: { moderateLiveChatEndpoint: { params: 'show-token' } }
              }
            }
          ]
        }
      }
    }
  }

  it('switches from the default Top chat continuation to Live chat, then polls from it', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi
        .fn()
        .mockResolvedValueOnce(withViewSelector()) // first poll carries the view selector
        .mockResolvedValue(liveResponse([textAction], 'next', 5000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'top',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 (Top chat) → switch + immediate re-poll
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(2)
      // The re-poll used the Live chat continuation, not Top chat's "top-next".
      expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'live' })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces the switch snapshot actions (held-for-review backlog) before switching', async () => {
    vi.useFakeTimers()
    try {
      // The Top-chat snapshot that triggers the switch also carries the pending automod queue. It
      // must be dispatched, not discarded — the Live reload is not guaranteed to replay the backlog.
      const execute = vi
        .fn()
        .mockResolvedValueOnce(withViewSelector([heldAction]))
        .mockResolvedValue(liveResponse([], 'next', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'top',
        false,
        handlers({ onMessages })
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 (Top chat) → dispatch snapshot + switch
      expect(onMessages).toHaveBeenCalledTimes(1)
      const delivered = onMessages.mock.calls[0]?.[0] as Array<{ id: string; held?: unknown }>
      expect(delivered).toHaveLength(1)
      expect(delivered[0]?.id).toBe('held-1')
      expect(delivered[0]?.held).toBeDefined()
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the switch snapshot and the reload after it as history, then live polls not', async () => {
    vi.useFakeTimers()
    try {
      // YouTube's reload on the Live continuation repeats the chat's recent messages (captures):
      // both responses are history; only what arrives after them is live. Each response now has
      // its own line (they used to share one), because a reload's repeat of a line already passed
      // on is dropped; the reload's line is older than the newest opening line, so it is history.
      const execute = vi
        .fn()
        .mockResolvedValueOnce(withViewSelector([textAt('opening', START)]))
        .mockResolvedValueOnce(liveResponse([textAt('reloaded', START - 1000)], 'next', 5000))
        .mockResolvedValue(liveResponse([textAt('later', START - 5000)], 'after', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'top',
        false,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(0) // the Top-chat snapshot, then the switch
      await vi.advanceTimersByTimeAsync(0) // the reload on the Live continuation
      await vi.advanceTimersByTimeAsync(6000) // the first live poll
      const batches = onMessages.mock.calls.map((call) => call[0] as Array<{ snapshot?: boolean }>)
      expect(batches[0]?.[0]?.snapshot).toBe(true)
      expect(batches[1]?.[0]?.snapshot).toBe(true)
      expect(batches[2]?.[0]).not.toHaveProperty('snapshot')
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the first poll as history when there is no page snapshot or view switch', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(6000)
      const batches = onMessages.mock.calls.map((call) => call[0] as Array<{ snapshot?: boolean }>)
      expect(batches[0]?.[0]?.snapshot).toBe(true)
      expect(batches[1]?.[0]).not.toHaveProperty('snapshot')
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A chat line sent at `ms` (epoch milliseconds). */
  function textAt(id: string, ms: number): unknown {
    return {
      addChatItemAction: {
        item: {
          liveChatTextMessageRenderer: {
            id,
            authorName: { simpleText: 'Alice' },
            message: { runs: [{ text: 'hello' }] },
            timestampUsec: String(ms * 1000)
          }
        }
      }
    }
  }

  const START = Date.parse('2026-12-13T20:00:00Z')

  /** Whether each message id was history the first time it was delivered. */
  function snapshotFlags(onMessages: ReturnType<typeof vi.fn>): Record<string, boolean> {
    const flags: Record<string, boolean> = {}
    for (const [batch] of onMessages.mock.calls as Array<
      [Array<{ id: string; snapshot?: boolean }>]
    >) {
      for (const message of batch) {
        flags[message.id] ??= message.snapshot === true
      }
    }
    return flags
  }

  it('marks a first-answer line as history even when sent after the reader started', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    try {
      // Changed on purpose: `during` used to be live because YouTube's timestamp was after the
      // local clock at start. The local clock no longer decides; the whole first answer is history.
      const execute = vi
        .fn()
        .mockResolvedValue(
          liveResponse([textAt('before', START - 60_000), textAt('during', START + 800)], 'n', 5000)
        )
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotFlags(onMessages)).toEqual({ before: true, during: true })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks a late first answer’s lines as history after earlier polls failed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    try {
      // Changed on purpose: `meanwhile` used to be live because it was timestamped after the local
      // clock at start. A first answer is all history however late it comes.
      const execute = vi
        .fn()
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValue(
          liveResponse([textAt('before', START - 60_000), textAt('meanwhile', START + 20_000)])
        )
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(snapshotFlags(onMessages)).toMatchObject({ before: true, meanwhile: true })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps history marked when the history response is asked for again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    try {
      const noContinuation = {
        data: {
          continuationContents: {
            liveChatContinuation: { actions: [textAt('old', START - 60_000)] }
          }
        }
      }
      // The first answer has no readable continuation, so the same continuation is asked again and
      // YouTube repeats the same recent lines: still history.
      const execute = vi
        .fn()
        .mockResolvedValueOnce(noContinuation)
        .mockResolvedValue(liveResponse([textAt('old-again', START - 60_000)], 'n', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'c0' })
      expect(snapshotFlags(onMessages)).toMatchObject({ old: true, 'old-again': true })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks every message of a replay as history', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'next', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        true,
        handlers({ onMessages })
      )
      reader.start()
      await vi.advanceTimersByTimeAsync(20_000)
      const batches = onMessages.mock.calls.map((call) => call[0] as Array<{ snapshot?: boolean }>)
      expect(batches.length).toBeGreaterThan(1)
      expect(batches.every((batch) => batch.every((m) => m.snapshot === true))).toBe(true)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the messages of a page snapshot given to start()', async () => {
    vi.useFakeTimers()
    try {
      const bootstrap = (liveResponse([textAction], 'next', 5000) as { data: unknown }).data
      const execute = vi.fn().mockResolvedValue(liveResponse([textAction], 'after', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers({ onMessages })
      )
      reader.start(bootstrap)
      await vi.advanceTimersByTimeAsync(6000)
      const batches = onMessages.mock.calls.map((call) => call[0] as Array<{ snapshot?: boolean }>)
      expect(batches[0]?.[0]?.snapshot).toBe(true)
      expect(batches.length).toBeGreaterThan(1)
      expect(batches.at(-1)?.[0]).not.toHaveProperty('snapshot')
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispatches a bootstrap snapshot (held queue) on start, then polls its continuation', async () => {
    vi.useFakeTimers()
    try {
      // The live_chat page snapshot carries the standing held queue + the Top→Live view selector;
      // start() processes it like a poll, surfacing the held items before any API request.
      const bootstrap = (withViewSelector([heldAction]) as { data: unknown }).data
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'top',
        false,
        handlers({ onMessages })
      )

      reader.start(bootstrap)
      // The held item is surfaced from the snapshot synchronously, with no API call yet.
      expect(onMessages).toHaveBeenCalledTimes(1)
      const delivered = onMessages.mock.calls[0]?.[0] as Array<{ held?: unknown }>
      expect(delivered[0]?.held).toBeDefined()
      expect(execute).not.toHaveBeenCalled()
      // It then polls the Live continuation the snapshot switched to.
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0]?.[1]).toMatchObject({ continuation: 'live' })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  // The live_chat page's overflow menu carries the moderator "Moderation activity" toggle (icon
  // SHIELD_OVERFLOW); its "turn on" reload continuation is what makes get_live_chat keep delivering
  // the held queue. Inject it into a snapshot alongside the ordinary Top→Live view selector.
  function withModerationToggle(snapshot: unknown): unknown {
    const live = (
      snapshot as {
        data: { continuationContents: { liveChatContinuation: Record<string, unknown> } }
      }
    ).data.continuationContents.liveChatContinuation
    live['actionPanel'] = {
      menuRenderer: {
        items: [
          {
            toggleMenuServiceItemRenderer: {
              defaultIcon: { iconType: 'SHIELD_OVERFLOW' },
              defaultServiceEndpoint: {
                reloadLiveChatCommand: {
                  continuation: { reloadContinuationData: { continuation: 'mod-activity' } }
                }
              },
              toggledIcon: { iconType: 'SHIELD_OVERFLOW' },
              toggledServiceEndpoint: {
                forceLiveChatContinuationCommand: {
                  continuation: { timedContinuationData: { continuation: 'mod-off' } }
                }
              }
            }
          }
        ]
      }
    }
    return snapshot
  }

  it('prefers the Moderation activity continuation over Live when the page offers it', async () => {
    vi.useFakeTimers()
    try {
      // The page snapshot carries both the Top→Live view selector and the Moderation activity toggle;
      // the reader must poll the moderation continuation (held queue) rather than plain "live".
      const bootstrap = (withModerationToggle(withViewSelector([heldAction])) as { data: unknown })
        .data
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 5000))
      const onMessages = vi.fn()
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'top',
        false,
        handlers({ onMessages })
      )

      reader.start(bootstrap)
      // The held backlog is surfaced from the snapshot before any poll.
      expect(onMessages).toHaveBeenCalledTimes(1)
      const delivered = onMessages.mock.calls[0]?.[0] as Array<{ held?: unknown }>
      expect(delivered[0]?.held).toBeDefined()
      // Then it polls the moderation continuation — not "live".
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0]?.[1]).toMatchObject({ continuation: 'mod-activity' })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('forwards a nudge publish timestamp as invalidationPayloadLastPublishAtUsec', async () => {
    vi.useFakeTimers()
    try {
      const execute = vi.fn().mockResolvedValue(liveResponse([], 'next', 10_000))
      const reader = new LiveChatReader(
        (() => ({ execute })) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0) // poll 1 (no timestamp)
      reader.nudge('1780318288318227')
      await vi.advanceTimersByTimeAsync(0) // poll 2 from the nudge carries the timestamp
      expect(execute).toHaveBeenCalledTimes(2)
      expect(execute.mock.calls[1]?.[1]).toMatchObject({
        invalidationPayloadLastPublishAtUsec: '1780318288318227',
        // Must be false — `true` makes YouTube return held automod items as content-less placeholders.
        webClientInfo: { isDocumentHidden: false }
      })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('LiveChatReader rawSink', () => {
  it('receives every raw action, in order, before normalisation — including unknown shapes', async () => {
    const unknownAction = { someNewAction: {} }
    const execute = vi
      .fn()
      .mockResolvedValueOnce(liveResponse([textAction, unknownAction]))
      .mockReturnValue(new Promise(() => {}))
    const rawSink = vi.fn()
    const reader = new LiveChatReader(
      (() => ({ execute })) as never,
      'youtube:x',
      'c0',
      false,
      handlers({ rawSink })
    )

    reader.start()
    await Promise.resolve()
    await Promise.resolve()

    expect(rawSink).toHaveBeenNthCalledWith(1, textAction)
    expect(rawSink).toHaveBeenNthCalledWith(2, unknownAction)
    reader.stop()
  })
})

describe('LiveChatReader client per poll', () => {
  it('asks its owner for the client before every poll and uses the one it gets', async () => {
    vi.useFakeTimers()
    try {
      const first = { execute: vi.fn().mockResolvedValue(liveResponse([], 'from-first')) }
      const second = { execute: vi.fn().mockResolvedValue(liveResponse([], 'from-second')) }
      let current = first
      const reader = new LiveChatReader(
        (() => current) as never,
        'youtube:x',
        'c0',
        false,
        handlers()
      )

      reader.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(first.execute).toHaveBeenCalledTimes(1)

      current = second
      await vi.advanceTimersByTimeAsync(10_000)

      expect(first.execute).toHaveBeenCalledTimes(1)
      expect(second.execute.mock.calls[0]?.[1]).toMatchObject({ continuation: 'from-first' })
      expect(second.execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'from-second' })
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends nothing while there is no client, counts failed polls, then resumes', async () => {
    vi.useFakeTimers()
    try {
      const client = { execute: vi.fn().mockResolvedValue(liveResponse([], 'next')) }
      let current: typeof client | undefined
      const handler = handlers({ onAuthError: vi.fn(), onBroken: vi.fn() })
      const reader = new LiveChatReader((() => current) as never, 'youtube:x', 'c0', false, handler)

      reader.start()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(client.execute).not.toHaveBeenCalled()
      expect(handler.onStall).toHaveBeenCalledTimes(1)
      expect(handler.onAuthError).not.toHaveBeenCalled()

      // Enough of them in a row and the owner is asked to open the chat again.
      await vi.advanceTimersByTimeAsync(600_000)
      expect(handler.onBroken).toHaveBeenCalledTimes(1)
      expect(client.execute).not.toHaveBeenCalled()

      current = client
      await vi.advanceTimersByTimeAsync(60_000)
      expect(client.execute.mock.calls[0]?.[1]).toMatchObject({ continuation: 'c0' })
      expect(handler.onResume).toHaveBeenCalledTimes(1)
      reader.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('findModerationActivityContinuation', () => {
  const toggle = (defaultEndpoint: unknown, toggledEndpoint: unknown): unknown => ({
    continuationContents: {
      liveChatContinuation: {
        actionPanel: {
          menuRenderer: {
            items: [
              { menuServiceItemRenderer: { icon: { iconType: 'PERSON' } } },
              {
                toggleMenuServiceItemRenderer: {
                  defaultIcon: { iconType: 'SHIELD_OVERFLOW' },
                  defaultServiceEndpoint: defaultEndpoint,
                  toggledIcon: { iconType: 'SHIELD_OVERFLOW' },
                  toggledServiceEndpoint: toggledEndpoint
                }
              }
            ]
          }
        }
      }
    }
  })

  it('returns the SHIELD toggle reload continuation (turn-on action)', () => {
    const snapshot = toggle(
      {
        reloadLiveChatCommand: {
          continuation: { reloadContinuationData: { continuation: 'mod-on' } }
        }
      },
      {
        forceLiveChatContinuationCommand: {
          continuation: { timedContinuationData: { continuation: 'mod-off' } }
        }
      }
    )
    expect(findModerationActivityContinuation(snapshot)).toBe('mod-on')
  })

  it('returns undefined when there is no moderation toggle (non-moderator page)', () => {
    const snapshot = {
      continuationContents: {
        liveChatContinuation: {
          actionPanel: {
            menuRenderer: { items: [{ menuServiceItemRenderer: { icon: { iconType: 'PERSON' } } }] }
          }
        }
      }
    }
    expect(findModerationActivityContinuation(snapshot)).toBeUndefined()
  })

  it('ignores a malformed snapshot without throwing', () => {
    expect(findModerationActivityContinuation(undefined)).toBeUndefined()
    expect(findModerationActivityContinuation({})).toBeUndefined()
    expect(findModerationActivityContinuation(null)).toBeUndefined()
  })
})

/**
 * Which lines are history is decided from YouTube's own timestamps only. Ids, handles and channel
 * ids are made up in YouTube's formats (40-character message ids starting `ChwKGk`, `UC` +
 * 22-character channel ids, 11-character video ids).
 */
describe('LiveChatReader history from YouTube timestamps', () => {
  const SOURCE = 'youtube:Rk4pW8nHs2B'
  const AUTHOR = 'UCw5nJ2xYt8Lq3Zb6Mf1Kc9D'
  /** YouTube's time when the chat is opened (epoch ms). */
  const T = Date.parse('2026-12-13T20:00:00Z')
  const DAY = 24 * 60 * 60_000

  function msgId(tag: string): string {
    return `ChwKGkN${tag}`.padEnd(40, 'Q')
  }

  /** A text item YouTube timestamps at `ms`, or leaves untimed. */
  function textItem(tag: string, ms: number | undefined): unknown {
    return {
      liveChatTextMessageRenderer: {
        id: msgId(tag),
        authorName: { simpleText: '@brisk_marten' },
        authorExternalChannelId: AUTHOR,
        message: { runs: [{ text: 'hello' }] },
        ...(ms !== undefined ? { timestampUsec: String(ms * 1000) } : {})
      }
    }
  }

  /** A held-for-review item: the outer renderer and the wrapped message each carry a time. */
  function heldItem(tag: string, outerMs: number | undefined, innerMs: number | undefined) {
    return {
      liveChatAutoModMessageRenderer: {
        id: msgId(tag),
        headerText: { runs: [{ text: 'This message is held for review.' }] },
        autoModeratedItem: textItem(tag, innerMs),
        ...(outerMs !== undefined ? { timestampUsec: String(outerMs * 1000) } : {})
      }
    }
  }

  function add(item: unknown): unknown {
    return { addChatItemAction: { item } }
  }

  function line(tag: string, ms: number | undefined): unknown {
    return add(textItem(tag, ms))
  }

  function replace(tag: string, item: unknown): unknown {
    return { replaceChatItemAction: { targetItemId: msgId(tag), replacementItem: item } }
  }

  /** An answer whose next continuation is `continuation`, offered as the given kind. */
  function answer(
    actions: unknown[],
    continuation: string,
    kind: 'timed' | 'invalidation' | 'reload' = 'invalidation'
  ): unknown {
    const data = { continuation, timeoutMs: 5000 }
    return {
      continuationContents: {
        liveChatContinuation: { actions, continuations: [{ [`${kind}ContinuationData`]: data }] }
      }
    }
  }

  /**
   * A first answer on the default Top chat view, offering the Live chat view's reload — the reader
   * asks `live-reload` next. `protoCreationMs` sits where captures show it, on the invalidation id.
   */
  function topChat(actions: unknown[], protoCreationMs?: number): unknown {
    const subMenuItems = [
      { selected: true, continuation: { reloadContinuationData: { continuation: 'top-reload' } } },
      { selected: false, continuation: { reloadContinuationData: { continuation: 'live-reload' } } }
    ]
    const invalidationId =
      protoCreationMs === undefined ? {} : { protoCreationTimestampMs: String(protoCreationMs) }
    const next = { continuation: 'top-next', timeoutMs: 5000, invalidationId }
    return {
      continuationContents: {
        liveChatContinuation: {
          actions,
          continuations: [{ invalidationContinuationData: next }],
          header: {
            liveChatHeaderRenderer: {
              viewSelector: { sortFilterSubMenuRenderer: { subMenuItems } }
            }
          }
        }
      }
    }
  }

  /** Each delivered message or replacement, in order, as `[id, is history]`. */
  type Marks = Array<[string, boolean]>

  /** Poll `answers` in order (then hang) and return what the reader passed on. */
  async function read(
    answers: unknown[],
    options: { page?: unknown; replay?: boolean } = {}
  ): Promise<{ messages: Marks; replacements: Marks; execute: ReturnType<typeof vi.fn> }> {
    const messages: Marks = []
    const replacements: Marks = []
    const execute = vi.fn()
    for (const data of answers) {
      // An Error stands for a poll that fails outright instead of answering.
      if (data instanceof Error) {
        execute.mockRejectedValueOnce(data)
      } else {
        execute.mockResolvedValueOnce({ data })
      }
    }
    execute.mockReturnValue(new Promise(() => {}))
    const reader = new LiveChatReader(
      (() => ({ execute })) as never,
      SOURCE,
      'opening',
      options.replay ?? false,
      handlers({
        onMessages: (batch) => messages.push(...batch.map(mark)),
        onReplacements: (batch) => replacements.push(...batch.map(mark))
      })
    )
    reader.start(options.page)
    await vi.advanceTimersByTimeAsync(60_000)
    reader.stop()
    return { messages, replacements, execute }
  }

  function mark(message: { id: string; snapshot?: boolean }): [string, boolean] {
    return [message.id, message.snapshot === true]
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives the same history marks with the local clock a day slow or a day fast', async () => {
    const session = (): unknown[] => [
      topChat([line('first', T - 60_000), line('newest', T - 1000)]),
      answer(
        [
          line('newest', T - 1000),
          line('older', T - 30_000),
          line('untimed', undefined),
          line('newer', T + 2000)
        ],
        'delta-1'
      ),
      answer([line('later', T - 600_000)], 'delta-2')
    ]
    const expected: Marks = [
      [msgId('first'), true],
      [msgId('newest'), true],
      [msgId('older'), true],
      [msgId('untimed'), true],
      [msgId('newer'), false],
      [msgId('later'), false]
    ]
    for (const localClock of [T - DAY, T, T + DAY]) {
      vi.setSystemTime(localClock)
      const { messages } = await read(session())
      expect(messages, `local clock ${localClock - T} ms from YouTube's`).toEqual(expected)
    }
  })

  it('marks every opening line as history, from a first poll or a page snapshot', async () => {
    const opening = (): unknown => answer([line('past', T - 1000), line('ahead', T + DAY)], 'd1')
    const expected: Marks = [
      [msgId('past'), true],
      [msgId('ahead'), true]
    ]
    expect((await read([opening()])).messages).toEqual(expected)
    expect((await read([], { page: opening() })).messages).toEqual(expected)
  })

  it('in a reload, only a line newer than the newest opening line is live', async () => {
    const { messages, execute } = await read([
      topChat([line('fence', T)]),
      answer([line('newer', T + 1), line('older', T - 1), line('untimed', undefined)], 'delta-1')
    ])
    expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'live-reload' })
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('newer'), false],
      [msgId('older'), true],
      [msgId('untimed'), true]
    ])
  })

  it('keeps a reload line timestamped exactly at the newest opening line as history', async () => {
    const { messages } = await read([
      topChat([line('fence', T)]),
      answer([line('same-instant', T)], 'delta-1')
    ])
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('same-instant'), true]
    ])
  })

  it('takes the newest opening line whatever order the opening lines come in', async () => {
    const opening = [line('a', T - 60_000), line('b', T), line('c', T - 30_000)]
    const orders = [
      [0, 1, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ]
    for (const order of orders) {
      const { messages } = await read([
        topChat(order.map((index) => opening[index])),
        answer([line('between', T - 1000), line('after', T + 1000)], 'delta-1')
      ])
      expect(messages.slice(3), `opening order ${order.join()}`).toEqual([
        [msgId('between'), true],
        [msgId('after'), false]
      ])
    }
  })

  it('does not pass on a reload’s repeat of a line already passed on', async () => {
    const repeat = line('repeat', T)
    const { messages } = await read([
      topChat([repeat]),
      answer([repeat, line('fresh', T + 1000), line('fresh', T + 1000), repeat], 'delta-1')
    ])
    expect(messages).toEqual([
      [msgId('repeat'), true],
      [msgId('fresh'), false]
    ])
  })

  it('marks the whole reload as history when no opening line carried a timestamp', async () => {
    // The untimed opening line gets the local clock as its time; that must not become the fence.
    const { messages } = await read([
      topChat([line('untimed', undefined)]),
      answer([line('timed', T + DAY)], 'delta-1'),
      answer([line('later', T)], 'delta-2')
    ])
    expect(messages).toEqual([
      [msgId('untimed'), true],
      [msgId('timed'), true],
      [msgId('later'), false]
    ])
  })

  it('does not use the continuation’s creation time as the fence', async () => {
    // A creation time an hour ahead of every line would make `during` history if it were the fence.
    const { messages } = await read([
      topChat([line('fence', T)], T + 3_600_000),
      answer([line('during', T + 3000)], 'delta-1')
    ])
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('during'), false]
    ])
  })

  it('stays in the opening while YouTube hands the opening continuation back', async () => {
    const { messages, execute } = await read([
      answer([line('one', T)], 'opening'),
      answer([line('two', T + 5000)], 'delta-1'),
      answer([line('three', T - 5000)], 'delta-2')
    ])
    expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'opening' })
    expect(messages).toEqual([
      [msgId('one'), true],
      [msgId('two'), true],
      [msgId('three'), false]
    ])
  })

  it('stays in the reload while YouTube hands the reload continuation back', async () => {
    const { messages, execute } = await read([
      topChat([line('fence', T)]),
      answer([line('seen', T + 1000)], 'live-reload'),
      answer([line('seen', T + 1000), line('old', T - 5000), line('new', T + 2000)], 'delta-1'),
      answer([line('delta', T - 5000)], 'delta-2')
    ])
    expect(execute.mock.calls[2]?.[1]).toMatchObject({ continuation: 'live-reload' })
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('seen'), false],
      [msgId('old'), true],
      [msgId('new'), false],
      [msgId('delta'), false]
    ])
  })

  it('still treats the reload as a reload after the poll for it failed first', async () => {
    const unreadable = { continuationContents: { liveChatContinuation: { actions: [] } } }
    const failures: Array<[string, unknown]> = [
      ['a rejected poll', new Error('fetch failed')],
      ['an answer with no continuation', unreadable]
    ]
    for (const [name, failure] of failures) {
      const { messages, execute } = await read([
        topChat([line('fence', T)]),
        failure,
        answer([line('fence', T), line('newer', T + 2000), line('older', T - 2000)], 'delta-1')
      ])
      expect(execute.mock.calls[2]?.[1], name).toMatchObject({ continuation: 'live-reload' })
      expect(messages, name).toEqual([
        [msgId('fence'), true],
        [msgId('newer'), false],
        [msgId('older'), true]
      ])
    }
  })

  it('treats the answer to a reload continuation offered mid-session as a reload', async () => {
    const { messages } = await read([
      answer([line('fence', T)], 'delta-1'),
      answer([line('live', T - 5000)], 'mid-reload', 'reload'),
      answer(
        [line('live', T - 5000), line('missed', T + 3000), line('stale', T - 3000)],
        'delta-2'
      ),
      answer([line('after', T - 9000)], 'delta-3')
    ])
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('live'), false],
      [msgId('missed'), false],
      [msgId('stale'), true],
      [msgId('after'), false]
    ])
  })

  it('marks every line and replacement of a replay as history', async () => {
    const { messages, replacements } = await read(
      [
        answer([line('one', T + DAY)], 'r1', 'timed'),
        answer([line('two', T + DAY), replace('one', textItem('one', T + DAY))], 'r2', 'timed')
      ],
      { replay: true }
    )
    expect(messages).toEqual([
      [msgId('one'), true],
      [msgId('two'), true]
    ])
    expect(replacements).toEqual([[msgId('one'), true]])
  })

  it('classifies a replacement like an added line, by its item’s timestamp', async () => {
    const { replacements } = await read([
      topChat([line('fence', T), replace('opening', textItem('opening', T - 1000))]),
      answer(
        [
          replace('newer', textItem('newer', T + 2000)),
          replace('older', textItem('older', T - 2000)),
          replace('equal', textItem('equal', T)),
          replace('untimed', textItem('untimed', undefined)),
          // A replacement for a line already passed on is an update, not a repeat: still passed on.
          replace('fence', textItem('fence', T + 2000))
        ],
        'delta-1'
      ),
      answer([replace('delta', textItem('delta', T - 9000))], 'delta-2')
    ])
    expect(replacements).toEqual([
      [msgId('opening'), true],
      [msgId('newer'), false],
      [msgId('older'), true],
      [msgId('equal'), true],
      [msgId('untimed'), true],
      [msgId('fence'), false],
      [msgId('delta'), false]
    ])
  })

  it('reads a held message’s time from the wrapped item too, needing both newer', async () => {
    const { messages } = await read([
      topChat([line('fence', T)]),
      answer(
        [
          add(heldItem('both', T + 2000, T + 2000)),
          add(heldItem('inner-only', undefined, T + 2000)),
          // The row's time comes from the wrapped message; without one it is the local clock's.
          add(heldItem('outer-only', T + 2000, undefined)),
          add(heldItem('conflict', T + 2000, T - 2000)),
          add(heldItem('untimed', undefined, undefined))
        ],
        'delta-1'
      )
    ])
    expect(messages).toEqual([
      [msgId('fence'), true],
      [msgId('both'), false],
      [msgId('inner-only'), false],
      [msgId('outer-only'), true],
      [msgId('conflict'), true],
      [msgId('untimed'), true]
    ])
  })

  it('raises the fence from an opening replacement and an opening held message', async () => {
    const reload = (): unknown => answer([line('between', T + 3000)], 'delta-1')
    const plain = await read([topChat([line('first', T)]), reload()])
    expect(plain.messages.at(-1)).toEqual([msgId('between'), false])

    const replaced = await read([
      topChat([line('first', T), replace('swap', textItem('swap', T + 5000))]),
      reload()
    ])
    expect(replaced.messages.at(-1)).toEqual([msgId('between'), true])

    const held = await read([
      topChat([line('first', T), add(heldItem('held', undefined, T + 5000))]),
      reload()
    ])
    expect(held.messages.at(-1)).toEqual([msgId('between'), true])
  })

  it('remembers a bounded number of passed-on ids, forgetting the oldest first', async () => {
    const opening = Array.from({ length: 20_001 }, (_, index) => line(`n${index}`, T))
    const { messages } = await read([
      topChat(opening),
      answer([line('n20000', T), line('n2', T), line('n0', T)], 'delta-1')
    ])
    // 20,000 ids are remembered: only the very first line is forgotten and passed on again.
    expect(messages).toHaveLength(20_002)
    expect(messages.at(-1)).toEqual([msgId('n0'), true])
  })
})
