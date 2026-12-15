import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PANEL_BACKGROUND_QUEUE_CAP,
  PanelQueueFullError,
  PanelRequestSkipped,
  PanelScheduler
} from '@main/accountAge/PanelScheduler'
import { currentRequestSignal } from '@main/net/requestSignal'
import type { SlotOutcome } from '@main/RequestSlot'

const NOW = Date.parse('2026-12-13T20:00:00Z')
const COLUMN = { channelId: 'youtube:@pixelgardener', columnEpoch: 1 }
const OTHER = { channelId: 'youtube:@quietharbor', columnEpoch: 2 }

interface Gate<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** A request that ends only when its signal aborts, as a well-behaved transport does. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    })
  })
}

/** The outcome so far of a request, without awaiting it. */
function watch<T>(request: Promise<SlotOutcome<T>>): () => SlotOutcome<T> | undefined {
  let outcome: SlotOutcome<T> | undefined
  void request.then((value) => {
    outcome = value
  })
  return () => outcome
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('PanelScheduler — one request at a time, spaced', () => {
  it('runs a request at once when nothing is in the way, and answers with its value', async () => {
    const panels = new PanelScheduler()
    const run = vi.fn(async () => 'panel')
    const request = panels.request(COLUMN, run, 'background')
    expect(run).toHaveBeenCalledTimes(1)
    await expect(request).resolves.toEqual({ ok: true, value: 'panel' })
  })

  it('never has two requests out, and starts them 4 s apart from start to start', async () => {
    const panels = new PanelScheduler()
    const starts: number[] = []
    let out = 0
    let mostOut = 0
    const slow = gate<string>()
    const run = vi.fn(async () => {
      starts.push(Date.now() - NOW)
      out += 1
      mostOut = Math.max(mostOut, out)
      const value = starts.length === 1 ? await slow.promise : 'quick'
      out -= 1
      return value
    })
    const requests = [1, 2, 3].map(() => panels.request(COLUMN, run, 'background'))
    await vi.advanceTimersByTimeAsync(6000)
    // The first is still out: nothing else has started, however long the spacing has passed.
    expect(starts).toEqual([0])
    slow.resolve('slow')
    await vi.advanceTimersByTimeAsync(0)
    // It started 6 s ago, so the second goes at once; the third waits 4 s from the second's start.
    expect(starts).toEqual([0, 6000])
    await vi.advanceTimersByTimeAsync(3999)
    expect(starts).toEqual([0, 6000])
    await vi.advanceTimersByTimeAsync(1)
    expect(starts).toEqual([0, 6000, 10_000])
    await expect(Promise.all(requests)).resolves.toEqual([
      { ok: true, value: 'slow' },
      { ok: true, value: 'quick' },
      { ok: true, value: 'quick' }
    ])
    expect(mostOut).toBe(1)
  })

  it('holds a request arriving within 4 s of the last start until 4 s have passed', async () => {
    const panels = new PanelScheduler()
    const run = vi.fn(async () => 'panel')
    await panels.request(COLUMN, run, 'interactive')
    await vi.advanceTimersByTimeAsync(2500)
    void panels.request(COLUMN, run, 'interactive')
    await vi.advanceTimersByTimeAsync(1499)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('waits no longer than the spacing when the clock is set back', async () => {
    const panels = new PanelScheduler()
    const run = vi.fn(async () => 'panel')
    await panels.request(COLUMN, run, 'background')
    vi.setSystemTime(NOW - 3_600_000)
    void panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(3999)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('runs each request inside its own request signal', async () => {
    const panels = new PanelScheduler()
    const seen: Array<[AbortSignal | undefined, AbortSignal]> = []
    const run = async (signal: AbortSignal): Promise<void> => {
      await Promise.resolve()
      seen.push([currentRequestSignal(), signal])
    }
    await panels.request(COLUMN, run, 'background')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.[0]).toBe(seen[0]?.[1])
    expect(currentRequestSignal()).toBeUndefined()
  })

  it('answers a request that throws with the error and goes on to the next', async () => {
    const panels = new PanelScheduler()
    const failed = panels.request(
      COLUMN,
      () => {
        throw new Error('socket hang up')
      },
      'background'
    )
    const next = panels.request(COLUMN, async () => 'panel', 'background')
    await expect(failed).resolves.toMatchObject({ ok: false, reason: 'error' })
    await vi.advanceTimersByTimeAsync(4000)
    await expect(next).resolves.toEqual({ ok: true, value: 'panel' })
  })
})

describe('PanelScheduler — priorities and the background queue', () => {
  it('serves interactive requests before waiting background ones, each in order', async () => {
    const panels = new PanelScheduler()
    const order: string[] = []
    const named = (name: string) => async (): Promise<void> => {
      order.push(name)
    }
    void panels.request(COLUMN, named('age-1'), 'background')
    void panels.request(COLUMN, named('age-2'), 'background')
    void panels.request(OTHER, named('age-3'), 'background')
    void panels.request(OTHER, named('card-1'), 'interactive')
    void panels.request(COLUMN, named('card-2'), 'interactive')
    await vi.advanceTimersByTimeAsync(16_000)
    expect(order).toEqual(['age-1', 'card-1', 'card-2', 'age-2', 'age-3'])
  })

  it('lets 30 background requests wait beside the one out and refuses the next', async () => {
    const panels = new PanelScheduler()
    const first = gate<string>()
    const run = vi.fn(async () => 'panel')
    void panels.request(COLUMN, () => first.promise, 'background')
    const waiting = Array.from({ length: PANEL_BACKGROUND_QUEUE_CAP }, () =>
      panels.request(COLUMN, run, 'background')
    )
    const refused = await panels.request(COLUMN, run, 'background')
    expect(refused).toMatchObject({ ok: false, reason: 'error' })
    expect(!refused.ok && refused.error).toBeInstanceOf(PanelQueueFullError)
    // Interactive requests aren't counted against the background queue, and go first.
    const card = panels.request(COLUMN, async () => 'card', 'interactive')
    first.resolve('first')
    await vi.advanceTimersByTimeAsync(4000)
    await expect(card).resolves.toEqual({ ok: true, value: 'card' })
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(PANEL_BACKGROUND_QUEUE_CAP * 4000)
    expect(run).toHaveBeenCalledTimes(PANEL_BACKGROUND_QUEUE_CAP)
    expect((await Promise.all(waiting)).every((outcome) => outcome.ok)).toBe(true)
  })
})

describe('PanelScheduler — revoke', () => {
  it('answers a column’s waiting requests aborted without running them', async () => {
    const panels = new PanelScheduler()
    const first = gate<string>()
    void panels.request(OTHER, () => first.promise, 'background')
    const run = vi.fn(async () => 'panel')
    const revoked = [
      panels.request(COLUMN, run, 'background'),
      panels.request(COLUMN, run, 'interactive')
    ]
    const kept = panels.request(OTHER, async () => 'kept', 'background')
    panels.revoke(COLUMN.channelId)
    await expect(Promise.all(revoked)).resolves.toEqual([
      { ok: false, reason: 'aborted' },
      { ok: false, reason: 'aborted' }
    ])
    first.resolve('first')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).not.toHaveBeenCalled()
    await expect(kept).resolves.toEqual({ ok: true, value: 'kept' })
  })

  it('frees the revoked requests’ places in the background queue at once', async () => {
    const panels = new PanelScheduler()
    const first = gate<string>()
    void panels.request(OTHER, () => first.promise, 'background')
    for (let i = 0; i < PANEL_BACKGROUND_QUEUE_CAP; i += 1) {
      void panels.request(COLUMN, async () => 'panel', 'background')
    }
    panels.revoke(COLUMN.channelId)
    const admitted = watch(panels.request(OTHER, async () => 'admitted', 'background'))
    await vi.advanceTimersByTimeAsync(0)
    // Not refused: it waits behind the request still out.
    expect(admitted()).toBeUndefined()
    first.resolve('first')
    await vi.advanceTimersByTimeAsync(4000)
    expect(admitted()).toEqual({ ok: true, value: 'admitted' })
  })

  it('aborts the column’s request in flight and leaves another column’s alone', async () => {
    const panels = new PanelScheduler()
    let signalOut: AbortSignal | undefined
    const inFlight = panels.request(
      COLUMN,
      (signal) => {
        signalOut = signal
        return untilAborted(signal)
      },
      'background'
    )
    panels.revoke(OTHER.channelId)
    expect(signalOut?.aborted).toBe(false)
    panels.revoke(COLUMN.channelId)
    expect(signalOut?.aborted).toBe(true)
    await expect(inFlight).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    // The spacing still counts from the aborted request's start: it was sent.
    const run = vi.fn(async () => 'panel')
    void panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(3999)
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('PanelScheduler — revoke scoped to background', () => {
  it('stops the column’s background requests and leaves its interactive ones', async () => {
    const panels = new PanelScheduler()
    let cardSignal: AbortSignal | undefined
    const cardOut = gate<string>()
    const inFlight = panels.request(
      COLUMN,
      (signal) => {
        cardSignal = signal
        return cardOut.promise
      },
      'interactive'
    )
    const lookup = vi.fn(async () => 'lookup')
    const queuedLookup = panels.request(COLUMN, lookup, 'background')
    const queuedCard = panels.request(COLUMN, async () => 'card-2', 'interactive')
    panels.revoke(COLUMN.channelId, 'background')
    expect(cardSignal?.aborted).toBe(false)
    await expect(queuedLookup).resolves.toEqual({ ok: false, reason: 'aborted' })
    cardOut.resolve('card-1')
    await vi.advanceTimersByTimeAsync(4000)
    await expect(inFlight).resolves.toEqual({ ok: true, value: 'card-1' })
    await expect(queuedCard).resolves.toEqual({ ok: true, value: 'card-2' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('aborts the column’s background request in flight', async () => {
    const panels = new PanelScheduler()
    let signalOut: AbortSignal | undefined
    const inFlight = panels.request(
      COLUMN,
      (signal) => {
        signalOut = signal
        return untilAborted(signal)
      },
      'background'
    )
    panels.revoke(COLUMN.channelId, 'background')
    expect(signalOut?.aborted).toBe(true)
    await expect(inFlight).resolves.toMatchObject({ ok: false, reason: 'aborted' })
  })

  it('stops interactive requests too when the whole column is revoked', async () => {
    const panels = new PanelScheduler()
    let cardSignal: AbortSignal | undefined
    const inFlight = panels.request(
      COLUMN,
      (signal) => {
        cardSignal = signal
        return untilAborted(signal)
      },
      'interactive'
    )
    const queuedCard = panels.request(COLUMN, async () => 'card-2', 'interactive')
    panels.revoke(COLUMN.channelId)
    expect(cardSignal?.aborted).toBe(true)
    await expect(inFlight).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    await expect(queuedCard).resolves.toEqual({ ok: false, reason: 'aborted' })
  })
})

describe('PanelScheduler — withdraw', () => {
  it('takes one owner’s waiting requests out at once, and nobody else’s', async () => {
    const panels = new PanelScheduler()
    const first = gate<string>()
    void panels.request(OTHER, () => first.promise, 'background')
    const mine = { ...COLUMN }
    // Same column and opening, but another owner object: not mine.
    const alike = { ...COLUMN }
    const run = vi.fn(async () => 'mine')
    const withdrawn = panels.request(mine, run, 'background')
    const kept = panels.request(alike, async () => 'alike', 'background')
    for (let i = 0; i < PANEL_BACKGROUND_QUEUE_CAP - 2; i += 1) {
      void panels.request(OTHER, async () => 'filler', 'background')
    }
    expect(await panels.request(OTHER, async () => 'late', 'background')).toMatchObject({
      ok: false,
      reason: 'error'
    })
    panels.withdraw(mine)
    await expect(withdrawn).resolves.toEqual({ ok: false, reason: 'aborted' })
    // Its place is free while the first request still holds the slot.
    const admitted = watch(panels.request(OTHER, async () => 'admitted', 'background'))
    await vi.advanceTimersByTimeAsync(0)
    expect(admitted()).toBeUndefined()
    first.resolve('first')
    await vi.advanceTimersByTimeAsync(PANEL_BACKGROUND_QUEUE_CAP * 4000)
    expect(run).not.toHaveBeenCalled()
    await expect(kept).resolves.toEqual({ ok: true, value: 'alike' })
    expect(admitted()).toEqual({ ok: true, value: 'admitted' })
  })

  it('leaves a request that has started to finish', async () => {
    const panels = new PanelScheduler()
    const out = gate<string>()
    const mine = { ...COLUMN }
    let signalOut: AbortSignal | undefined
    const started = panels.request(
      mine,
      (signal) => {
        signalOut = signal
        return out.promise
      },
      'background'
    )
    panels.withdraw(mine)
    expect(signalOut?.aborted).toBe(false)
    out.resolve('done')
    await expect(started).resolves.toEqual({ ok: true, value: 'done' })
  })
})

describe('PanelScheduler — deadline and a request that will not stop', () => {
  it('aborts a request at 15 s, answers timeout, and starts the next', async () => {
    const panels = new PanelScheduler()
    const stuck = watch(panels.request(COLUMN, untilAborted, 'background'))
    const run = vi.fn(async () => 'panel')
    const next = panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(14_999)
    expect(stuck()).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(stuck()).toMatchObject({ ok: false, reason: 'timeout' })
    expect(run).toHaveBeenCalledTimes(1)
    await expect(next).resolves.toEqual({ ok: true, value: 'panel' })
  })

  // The request waiting behind was interactive; it is a background one now, since an interactive
  // request is given up after 30 s of waiting (tested below) and this one waits ten minutes.
  it('answers quarantined 2 s after an ignored abort; nothing starts until it ends', async () => {
    const faults: string[] = []
    const panels = new PanelScheduler({ onFault: (why) => faults.push(why) })
    const hung = gate<string>()
    const stuck = watch(panels.request(COLUMN, () => hung.promise, 'background'))
    const run = vi.fn(async () => 'panel')
    const next = panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(16_999)
    expect(stuck()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(stuck()).toMatchObject({ ok: false, reason: 'quarantined' })
    expect(faults).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(run).not.toHaveBeenCalled()
    hung.resolve('late')
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(1)
    await expect(next).resolves.toEqual({ ok: true, value: 'panel' })
  })
})

describe('PanelScheduler — how long an interactive request waits', () => {
  it('gives an interactive request up after 30 s of waiting, and never sends it', async () => {
    const panels = new PanelScheduler()
    const hung = gate<string>()
    void panels.request(OTHER, () => hung.promise, 'background')
    const run = vi.fn(async () => 'card')
    const card = watch(panels.request(COLUMN, run, 'interactive'))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(card()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(card()).toMatchObject({ ok: false, reason: 'timeout' })
    // A card asked for later gets its own 30 s, however long the slot has been held.
    const later = watch(panels.request(COLUMN, run, 'interactive'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(later()).toMatchObject({ ok: false, reason: 'timeout' })
    hung.resolve('late')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).not.toHaveBeenCalled()
  })

  it('does not give up a request that started within its 30 s', async () => {
    const panels = new PanelScheduler()
    const first = gate<string>()
    void panels.request(OTHER, () => first.promise, 'background')
    const out = gate<string>()
    const card = watch(panels.request(COLUMN, () => out.promise, 'interactive'))
    await vi.advanceTimersByTimeAsync(20_000)
    first.resolve('first')
    // Started at 20 s; still out when 30 s have passed since it was asked for.
    await vi.advanceTimersByTimeAsync(12_000)
    expect(card()).toBeUndefined()
    out.resolve('card')
    await vi.advanceTimersByTimeAsync(0)
    expect(card()).toEqual({ ok: true, value: 'card' })
  })

  it('answers a revoked waiting request once: aborted, not also given up', async () => {
    const panels = new PanelScheduler()
    void panels.request(OTHER, () => new Promise(() => undefined), 'background')
    const answers: unknown[] = []
    void panels
      .request(COLUMN, async () => 'card', 'interactive')
      .then((outcome) => answers.push(outcome))
    panels.revoke(COLUMN.channelId)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(answers).toEqual([{ ok: false, reason: 'aborted' }])
  })
})

describe('PanelScheduler — a turn that sends nothing', () => {
  it('does not count a skipped turn towards the spacing', async () => {
    const panels = new PanelScheduler()
    const run = vi.fn(async () => 'panel')
    await panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(4000)
    const skip = async (): Promise<never> => {
      await Promise.resolve()
      throw new PanelRequestSkipped()
    }
    const skipped = [
      panels.request(COLUMN, skip, 'background'),
      panels.request(COLUMN, skip, 'background')
    ]
    const sent = panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(0)
    // Both skipped turns and the request after them happened without any further wait.
    expect(run).toHaveBeenCalledTimes(2)
    for (const outcome of await Promise.all(skipped)) {
      expect(outcome).toMatchObject({ ok: false, reason: 'error' })
      expect(!outcome.ok && outcome.error).toBeInstanceOf(PanelRequestSkipped)
    }
    await expect(sent).resolves.toEqual({ ok: true, value: 'panel' })
    // The request that was sent does count.
    void panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(3999)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('keeps the wait left over from the last request sent when a turn is skipped', async () => {
    const panels = new PanelScheduler()
    const run = vi.fn(async () => 'panel')
    await panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(4000)
    await panels.request(COLUMN, run, 'background')
    const skipped = panels.request(
      COLUMN,
      () => {
        throw new PanelRequestSkipped()
      },
      'background'
    )
    void panels.request(COLUMN, run, 'background')
    await vi.advanceTimersByTimeAsync(4000)
    await skipped
    // The skipped turn came at 8 s; the request behind it went in that same turn, not at 12 s.
    expect(run).toHaveBeenCalledTimes(3)
  })
})
