import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestSlot } from '@main/RequestSlot'

const DEADLINE_MS = 15_000
const GRACE_MS = 2_000

/** Work that ends only when told to, or — like a real request — when its signal aborts. */
function request(options: { honoursAbort: boolean }): {
  work: (signal: AbortSignal) => Promise<string>
  calls: () => number
  signal: () => AbortSignal | undefined
  resolve: (value: string) => void
  reject: (error: Error) => void
} {
  let calls = 0
  let seen: AbortSignal | undefined
  let resolve!: (value: string) => void
  let reject!: (error: Error) => void
  const promise = new Promise<string>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {
    work: (signal) => {
      calls += 1
      seen = signal
      if (options.honoursAbort) {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error)
        })
      }
      return promise
    },
    calls: () => calls,
    signal: () => seen,
    resolve,
    reject
  }
}

function slot(onFault?: (why: string) => void): RequestSlot {
  return new RequestSlot({
    deadlineMs: DEADLINE_MS,
    abortGraceMs: GRACE_MS,
    ...(onFault !== undefined ? { onFault } : {})
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('RequestSlot outcomes', () => {
  it('answers with the value and is free again, leaving no timer behind', async () => {
    const requests = slot()
    const outcome = await requests.run(() => Promise.resolve('answer'))

    expect(outcome).toEqual({ ok: true, value: 'answer' })
    expect(requests.busy).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports a failed request with its error and is free again', async () => {
    const requests = slot()
    const failure = new Error('HTTP 500')
    const outcome = await requests.run(() => Promise.reject(failure))

    expect(outcome).toEqual({ ok: false, reason: 'error', error: failure })
    expect(requests.busy).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports work that throws before returning a promise as an error, never as a rejection', async () => {
    const requests = slot()
    const failure = new Error('could not build the request')
    const outcome = await requests.run(() => {
      throw failure
    })

    expect(outcome).toEqual({ ok: false, reason: 'error', error: failure })
    expect(requests.busy).toBe(false)
  })

  it('is busy exactly while the work is out', async () => {
    const requests = slot()
    const out = request({ honoursAbort: true })

    expect(requests.busy).toBe(false)
    const running = requests.run(out.work)
    expect(requests.busy).toBe(true)
    out.resolve('answer')
    await running
    expect(requests.busy).toBe(false)
  })
})

describe('RequestSlot refusing to start', () => {
  it('never calls the work when the parent signal is already aborted', async () => {
    const requests = slot()
    const out = request({ honoursAbort: true })
    const reason = new Error('column closed')

    const running = requests.run(out.work, AbortSignal.abort(reason))
    // Decided before run() returned, not on a later tick.
    expect(out.calls()).toBe(0)
    expect(requests.busy).toBe(false)
    expect(await running).toEqual({ ok: false, reason: 'aborted', error: reason })
    expect(out.calls()).toBe(0)
  })

  it('runs at most one piece of work at a time', async () => {
    const requests = slot()
    const first = request({ honoursAbort: true })
    const second = request({ honoursAbort: true })

    const running = requests.run(first.work)
    const refused = await requests.run(second.work)

    expect(refused).toMatchObject({ ok: false, reason: 'error' })
    expect(second.calls()).toBe(0)
    first.resolve('answer')
    expect(await running).toEqual({ ok: true, value: 'answer' })
    // Free again: the next one starts.
    second.resolve('next')
    expect(await requests.run(second.work)).toEqual({ ok: true, value: 'next' })
  })
})

describe('RequestSlot deadline', () => {
  it('aborts the work at the deadline, not before, and frees the slot when it stops', async () => {
    const onFault = vi.fn()
    const requests = slot(onFault)
    const out = request({ honoursAbort: true })

    const running = requests.run(out.work)
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1)
    expect(out.signal()?.aborted).toBe(false)
    expect(requests.busy).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(out.signal()?.aborted).toBe(true)

    expect(await running).toMatchObject({ ok: false, reason: 'timeout' })
    expect(requests.busy).toBe(false)
    expect(onFault).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not use an answer that arrives after the deadline', async () => {
    const requests = slot()
    const out = request({ honoursAbort: false })

    const running = requests.run(out.work)
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    out.resolve('too late')

    expect(await running).toMatchObject({ ok: false, reason: 'timeout' })
    expect(requests.busy).toBe(false)
  })

  it('keeps the slot and reports a fault when the work ignores its abort', async () => {
    const onFault = vi.fn()
    const requests = slot(onFault)
    const hung = request({ honoursAbort: false })
    const next = request({ honoursAbort: true })
    let outcome: unknown
    void requests.run(hung.work).then((value) => {
      outcome = value
    })

    await vi.advanceTimersByTimeAsync(DEADLINE_MS + GRACE_MS - 1)
    expect(outcome).toBeUndefined()
    expect(onFault).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toMatchObject({ ok: false, reason: 'quarantined' })
    expect(onFault).toHaveBeenCalledTimes(1)

    // Still held: nothing else starts beside the request that would not stop.
    expect(requests.busy).toBe(true)
    expect(await requests.run(next.work)).toEqual({ ok: false, reason: 'quarantined' })
    expect(next.calls()).toBe(0)

    // Released once the hung request really ends, however long that took.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(requests.busy).toBe(true)
    hung.reject(new Error('headers timeout'))
    await vi.advanceTimersByTimeAsync(0)
    expect(requests.busy).toBe(false)
    next.resolve('answer')
    expect(await requests.run(next.work)).toEqual({ ok: true, value: 'answer' })
    expect(onFault).toHaveBeenCalledTimes(1)
  })
})

describe('RequestSlot cancellation', () => {
  it('aborts the work when the parent signal aborts mid-flight', async () => {
    const requests = slot()
    const out = request({ honoursAbort: true })
    const parent = new AbortController()
    const reason = new Error('column closed')

    const running = requests.run(out.work, parent.signal)
    parent.abort(reason)

    expect(await running).toEqual({ ok: false, reason: 'aborted', error: reason })
    expect(out.signal()?.aborted).toBe(true)
    expect(requests.busy).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts the work in flight on abort(), and does nothing while free', async () => {
    const requests = slot()
    const out = request({ honoursAbort: true })
    const reason = new Error('reconnecting')

    requests.abort(reason)
    const running = requests.run(out.work)
    expect(out.calls()).toBe(1)
    requests.abort(reason)

    expect(await running).toEqual({ ok: false, reason: 'aborted', error: reason })
    expect(requests.busy).toBe(false)
  })

  it('quarantines work that ignores abort(), the grace counted from the abort', async () => {
    const onFault = vi.fn()
    const requests = slot(onFault)
    const hung = request({ honoursAbort: false })
    let outcome: unknown
    void requests.run(hung.work).then((value) => {
      outcome = value
    })

    await vi.advanceTimersByTimeAsync(1_000)
    requests.abort()
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1)
    expect(outcome).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toMatchObject({ ok: false, reason: 'quarantined' })
    expect(requests.busy).toBe(true)
    expect(onFault).toHaveBeenCalledTimes(1)
    // The deadline that would have come later adds no second fault.
    await vi.advanceTimersByTimeAsync(DEADLINE_MS + GRACE_MS)
    expect(onFault).toHaveBeenCalledTimes(1)
  })

  it('keeps the first reason when the deadline and an abort both fire', async () => {
    const requests = slot()
    const out = request({ honoursAbort: false })

    const running = requests.run(out.work)
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    requests.abort(new Error('reconnecting'))
    out.reject(new Error('socket closed'))

    expect(await running).toMatchObject({ ok: false, reason: 'timeout' })
  })
})
