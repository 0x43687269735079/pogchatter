/**
 * Characterization of the account-age resolver's request timing: Twitch batching and spacing, the
 * YouTube panel spacing and queue cap, what the 15 s deadline does, how long a request keeps its
 * slot, and how long each answer is remembered.
 *
 * It was written against the resolver before its requests became cancellable and its lookups
 * owned by a column, a login and a period of flagging. A test whose pinned behaviour that change
 * altered on purpose says, in its own comment, what it used to pin and why it no longer holds;
 * the others pin behaviour that was kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountAgeResolver,
  type AccountAgeResolverDeps,
  type AgeLookup
} from '@main/accountAge/AccountAgeResolver'
import type { JoinedTextResult } from '@main/accountAge/ageEvidence'
import { PanelScheduler } from '@main/accountAge/PanelScheduler'
import type { TwitchUserAgeOutcome } from '@main/accountAge/twitchUsers'

const NOW = Date.parse('2026-12-13T20:00:00Z')
const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

const COLUMN = 'youtube:@pixelgardener'
const OTHER_COLUMN = 'youtube:@quietharbor'
const YT_A = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const YT_B = 'UCbbbbbbbbbbbbbbbbbbbbbb'

const youtubeId = (n: number): string => `UC${String(n).padStart(22, 'q')}`

interface Gate<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Whether a lookup has answered yet, without awaiting it. */
function watch(lookup: Promise<AgeLookup>): () => boolean {
  let settled = false
  void lookup.then(() => {
    settled = true
  })
  return () => settled
}

type TwitchAnswer = ReadonlyMap<string, TwitchUserAgeOutcome>

/** Helix's answer with each of these accounts found, created a day ago. */
function found(ids: readonly string[]): TwitchAnswer {
  return new Map(ids.map((id) => [id, { kind: 'found', createdAt: NOW - DAY }] as const))
}

/** A request that ends only when its signal aborts, as a transport that honours it does. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      reject(new Error('aborted'))
    })
  })
}

// The boundaries changed shape, not meaning: each request now gets an abort signal, Helix's
// answer is a map saying per returned account whether its creation time was usable (it was a
// list of the accounts read), the YouTube login is a phase (it was signed in or not), and the
// panel requests go through the scheduler the app shares with the user cards.
function setup(over: Partial<AccountAgeResolverDeps> = {}): {
  resolver: AccountAgeResolver
  twitchUsers: ReturnType<typeof vi.fn<AccountAgeResolverDeps['twitchUsers']>>
  youtubeJoinedText: ReturnType<typeof vi.fn<AccountAgeResolverDeps['youtubeJoinedText']>>
} {
  const twitchUsers = vi.fn<AccountAgeResolverDeps['twitchUsers']>(async (ids) => found(ids))
  const youtubeJoinedText = vi.fn<AccountAgeResolverDeps['youtubeJoinedText']>(async () => ({
    kind: 'text',
    text: 'Joined 3 days ago'
  }))
  const resolver = new AccountAgeResolver(
    {
      twitchUsers,
      twitchLoggedIn: () => true,
      youtubePhase: () => 'logged-in',
      columnOpen: () => true,
      // Every column is on one stream that never changes.
      youtubeTarget: () => ({
        videoId: 'vvvvvvvvvvv',
        broadcaster: 'UCvvvvvvvvvvvvvvvvvvvvvv',
        revision: 1
      }),
      youtubeJoinedText,
      now: () => Date.now(),
      ...over
    },
    new PanelScheduler()
  )
  return { resolver, twitchUsers, youtubeJoinedText }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('characterization: Twitch batching and spacing', () => {
  it('waits 2 s from the first queued id, not from the latest', async () => {
    const { resolver, twitchUsers } = setup()
    const first = resolver.lookup('twitch', 'twitch:x', '11')
    await vi.advanceTimersByTimeAsync(1500)
    const second = resolver.lookup('twitch', 'twitch:x', '12')
    await vi.advanceTimersByTimeAsync(499)
    expect(twitchUsers).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    expect(twitchUsers).toHaveBeenCalledWith(['11', '12'], expect.any(AbortSignal))
    await expect(first).resolves.toMatchObject({ ok: true })
    await expect(second).resolves.toMatchObject({ ok: true })
  })

  it('sends the next partial batch 2 s after a call ends, and a full one at once', async () => {
    const { resolver, twitchUsers } = setup()
    const call = gate<TwitchAnswer>()
    twitchUsers.mockImplementationOnce(() => call.promise)
    void resolver.lookup('twitch', 'twitch:x', '1')
    await vi.advanceTimersByTimeAsync(2000)
    void resolver.lookup('twitch', 'twitch:x', '2')
    await vi.advanceTimersByTimeAsync(5000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    call.resolve(found(['1']))
    await vi.advanceTimersByTimeAsync(1999)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(twitchUsers).toHaveBeenLastCalledWith(['2'], expect.any(AbortSignal))

    const hold = gate<TwitchAnswer>()
    twitchUsers.mockImplementationOnce(() => hold.promise)
    void resolver.lookup('twitch', 'twitch:x', '3')
    await vi.advanceTimersByTimeAsync(2000)
    for (let i = 0; i < 100; i += 1) {
      void resolver.lookup('twitch', 'twitch:x', String(1000 + i))
    }
    hold.resolve(found([]))
    await vi.advanceTimersByTimeAsync(0)
    expect(twitchUsers).toHaveBeenCalledTimes(4)
    expect(twitchUsers.mock.calls[3]?.[0]).toHaveLength(100)
  })

  // The joining lookup used to come through another column (`twitch:y`) and take no place. A
  // lookup now belongs to its column, so that the column closing can end it: through another
  // column the same account is a lookup of its own (it still costs no second id in the call).
  it('queues 1,000 lookups beside the call in flight; a joining one takes no place', async () => {
    const { resolver, twitchUsers } = setup()
    const call = gate<TwitchAnswer>()
    twitchUsers.mockImplementationOnce(() => call.promise)
    void resolver.lookup('twitch', 'twitch:x', '1')
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    const queued = Array.from({ length: 1000 }, (_, i) =>
      resolver.lookup('twitch', 'twitch:x', String(5000 + i))
    )
    const joining = resolver.lookup('twitch', 'twitch:x', '5000')
    await expect(resolver.lookup('twitch', 'twitch:x', '9999')).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    await expect(resolver.lookup('twitch', 'twitch:y', '5000')).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    call.resolve(found([]))
    await vi.runAllTimersAsync()
    expect(await joining).toEqual(await queued[0])
    expect((await Promise.all(queued)).every((lookup) => lookup.ok)).toBe(true)
    // An overloaded answer is not remembered.
    const retried = resolver.lookup('twitch', 'twitch:x', '9999')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(retried).resolves.toMatchObject({ ok: true })
  })
})

describe('characterization: Twitch deadline and slot', () => {
  // Used to pin that the deadline only answered the waiters, while the call kept the slot until
  // it ended by itself. The deadline now aborts the call: one that stops frees the slot at once.
  it('aborts the call at exactly 15 s, answers transient and frees the slot', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockImplementationOnce((_ids, signal) => untilAborted(signal))
    const slow = resolver.lookup('twitch', 'twitch:x', '21')
    const answered = watch(slow)
    await vi.advanceTimersByTimeAsync(2000 + 15_000 - 1)
    expect(answered()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(slow).resolves.toEqual({ ok: false, reason: 'transient' })

    const next = resolver.lookup('twitch', 'twitch:x', '22')
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(twitchUsers).toHaveBeenLastCalledWith(['22'], expect.any(AbortSignal))
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  // The part of the old test that still holds, for a call that does not stop when aborted: no
  // second call beside it, and its late answer reaches no waiter and no cache. Its waiters are
  // answered 2 s later than before (the time it is given to stop), and a lookup no longer waits
  // behind it without limit: after 30 s it is given up.
  it('keeps the slot of a call that ignores its abort; gives up what waits 30 s', async () => {
    const { resolver, twitchUsers } = setup()
    const call = gate<TwitchAnswer>()
    twitchUsers.mockImplementationOnce(() => call.promise)
    const slow = resolver.lookup('twitch', 'twitch:x', '21')
    const answered = watch(slow)
    await vi.advanceTimersByTimeAsync(2000 + 15_000 + 2000 - 1)
    expect(answered()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(slow).resolves.toEqual({ ok: false, reason: 'transient' })

    const waiting = resolver.lookup('twitch', 'twitch:x', '22')
    await vi.advanceTimersByTimeAsync(30 * SECOND + 1)
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'overloaded' })
    const next = resolver.lookup('twitch', 'twitch:x', '23')
    await vi.advanceTimersByTimeAsync(20 * SECOND)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    // The late answer is ignored: it reaches no waiter and no cache.
    call.resolve(found(['21']))
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(twitchUsers).toHaveBeenLastCalledWith(['23'], expect.any(AbortSignal))
    await expect(next).resolves.toMatchObject({ ok: true })
    const again = resolver.lookup('twitch', 'twitch:x', '21')
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenLastCalledWith(['21'], expect.any(AbortSignal))
    await expect(again).resolves.toMatchObject({ ok: true })
  })

  it('treats a rejected call as transient for every id in the batch', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockRejectedValueOnce(new Error('HTTP 503'))
    const a = resolver.lookup('twitch', 'twitch:x', '31')
    const b = resolver.lookup('twitch', 'twitch:x', '32')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(a).resolves.toEqual({ ok: false, reason: 'transient' })
    await expect(b).resolves.toEqual({ ok: false, reason: 'transient' })
  })
})

describe('characterization: Twitch answer lifetimes', () => {
  it('remembers a creation time indefinitely', async () => {
    const { resolver, twitchUsers } = setup()
    const first = resolver.lookup('twitch', 'twitch:x', '41')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(first).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(365 * DAY)
    await expect(resolver.lookup('twitch', 'twitch:x', '41')).resolves.toEqual({
      ok: true,
      created: { earliestMs: NOW - DAY, latestMs: NOW - DAY }
    })
    expect(twitchUsers).toHaveBeenCalledTimes(1)
  })

  it('remembers not found for 10 minutes', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockResolvedValueOnce(found([]))
    const first = resolver.lookup('twitch', 'twitch:x', '51')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(first).resolves.toEqual({ ok: false, reason: 'not-found' })
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
    await expect(resolver.lookup('twitch', 'twitch:x', '51')).resolves.toEqual({
      ok: false,
      reason: 'not-found'
    })
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('twitch', 'twitch:x', '51')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenCalledTimes(2)
  })

  it('remembers a failure for 30 seconds, for that account only', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockRejectedValueOnce(new Error('HTTP 500'))
    const first = resolver.lookup('twitch', 'twitch:x', '61')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(first).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(30 * SECOND - 1)
    await expect(resolver.lookup('twitch', 'twitch:y', '61')).resolves.toEqual({
      ok: false,
      reason: 'transient'
    })
    const other = resolver.lookup('twitch', 'twitch:x', '62')
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('twitch', 'twitch:x', '61')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(other).resolves.toMatchObject({ ok: true })
    await expect(again).resolves.toMatchObject({ ok: true })
  })
})

describe('characterization: YouTube spacing and queue', () => {
  it('spaces requests 4 s from the start of the previous one, not its end', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const slow = gate<JoinedTextResult>()
    youtubeJoinedText.mockImplementationOnce(() => slow.promise)
    void resolver.lookup('youtube', COLUMN, youtubeId(1))
    void resolver.lookup('youtube', COLUMN, youtubeId(2))
    void resolver.lookup('youtube', COLUMN, youtubeId(3))
    await vi.advanceTimersByTimeAsync(6000)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    slow.resolve({ kind: 'text', text: 'Joined 3 days ago' })
    // Started at 0 s and ended at 6 s: the next goes at once.
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    // That one answered at once, so the one after waits the full 4 s from its start.
    await vi.advanceTimersByTimeAsync(3999)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(3)
  })

  it('holds a lookup arriving within 4 s of the last request until the spacing has passed', async () => {
    const { resolver, youtubeJoinedText } = setup()
    void resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(2500)
    const late = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(1499)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(late).resolves.toMatchObject({ ok: true })
  })

  it('queues 30 beside the request in flight, refuses the next, and a joining lookup takes no place', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const first = gate<JoinedTextResult>()
    youtubeJoinedText.mockImplementationOnce(() => first.promise)
    void resolver.lookup('youtube', COLUMN, youtubeId(0))
    await vi.advanceTimersByTimeAsync(0)
    const queued = Array.from({ length: 30 }, (_, i) =>
      resolver.lookup('youtube', COLUMN, youtubeId(i + 1))
    )
    const joining = resolver.lookup('youtube', COLUMN, youtubeId(1))
    await expect(resolver.lookup('youtube', COLUMN, youtubeId(99))).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    // The same account through another column is its own job, so it is refused too.
    await expect(resolver.lookup('youtube', OTHER_COLUMN, youtubeId(1))).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    first.resolve({ kind: 'text', text: 'Joined 3 days ago' })
    await vi.runAllTimersAsync()
    expect(await joining).toEqual(await queued[0])
    expect((await Promise.all(queued)).every((lookup) => lookup.ok)).toBe(true)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(31)
  })
})

describe('characterization: YouTube deadline and slot', () => {
  // Used to pin that the deadline only answered the waiters, while the request kept the slot
  // until it ended by itself. The deadline now aborts the request: one that stops frees the slot.
  it('aborts the request at exactly 15 s, answers transient and asks the next', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => untilAborted(signal))
    const stuck = resolver.lookup('youtube', COLUMN, YT_A)
    const answered = watch(stuck)
    const next = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(15_000 - 1)
    expect(answered()).toBe(false)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(stuck).resolves.toEqual({ ok: false, reason: 'transient' })
    // The spacing has long passed, so the queued one goes as soon as the aborted one has stopped.
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  // The part of the old test that still holds, for a request that does not stop when aborted:
  // nothing is asked beside it. Its waiters are answered 2 s later than before (the time it is
  // given to stop), and a lookup no longer waits behind it without limit: after 120 s it is
  // given up.
  it('keeps the slot of a request that ignores its abort; gives up what waits 120 s', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const slow = gate<JoinedTextResult>()
    youtubeJoinedText.mockImplementationOnce(() => slow.promise)
    const stuck = resolver.lookup('youtube', COLUMN, YT_A)
    const answered = watch(stuck)
    const waiting = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(15_000 + 2000 - 1)
    expect(answered()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(stuck).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 17 * SECOND + 1)
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'overloaded' })
    const next = resolver.lookup('youtube', COLUMN, youtubeId(7))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    slow.resolve({ kind: 'text', text: 'Joined 3 days ago' })
    // The spacing has long passed, so the queued one goes as soon as the slow one ends.
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  // The stuck lookup is answered at 17 s, not 15 s: the request here ignores its abort, and is
  // given 2 s to stop before it is given up on.
  it('ignores a late answer: the account is asked again once the failure is forgotten', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const slow = gate<JoinedTextResult>()
    youtubeJoinedText.mockImplementationOnce(() => slow.promise)
    const stuck = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(17_000)
    await expect(stuck).resolves.toEqual({ ok: false, reason: 'transient' })
    slow.resolve({ kind: 'text', text: 'Joined 3 days ago' })
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    const again = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(again).resolves.toMatchObject({ ok: true })
  })

  it('treats a rejected request as transient', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockRejectedValueOnce(new Error('socket hang up'))
    await expect(resolver.lookup('youtube', COLUMN, YT_A)).resolves.toEqual({
      ok: false,
      reason: 'transient'
    })
  })

  // Used to pin that the old login's waiter was answered only when its request ended. A login
  // change now aborts that request and answers its waiter at once; here the request ignores the
  // abort, so the new login's lookup still waits for it to end, as before (`resetPlatform` is
  // now `onAuthChanged`).
  it('after a login change, answers the old request at once; asks again once it ends', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const old = gate<JoinedTextResult>()
    youtubeJoinedText.mockImplementationOnce(() => old.promise)
    const before = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    resolver.onAuthChanged('youtube')
    await expect(before).resolves.toEqual({ ok: false, reason: 'transient' })
    const after = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    old.resolve({ kind: 'text', text: 'Joined 3 days ago' })
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(after).resolves.toMatchObject({ ok: true })
  })

  // Used to pin that switching flagging off dropped only the queued jobs: the request in flight
  // still answered its waiters, a later lookup joined it, and its answer was remembered.
  // Switching flagging off (`cancelQueued` is now `disableFlagging`) now ends the request in
  // flight too, and a lookup made after it is new work that never joins the old request.
  it('aborts the request in flight when flagging goes off; no later lookup joins it', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const inFlight = gate<JoinedTextResult>()
    let aborted: AbortSignal | undefined
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      aborted = signal
      return inFlight.promise
    })
    const running = resolver.lookup('youtube', COLUMN, YT_A)
    const queued = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(0)
    resolver.disableFlagging()
    expect(aborted?.aborted).toBe(true)
    await expect(queued).resolves.toEqual({ ok: false, reason: 'transient' })
    await expect(running).resolves.toEqual({ ok: false, reason: 'transient' })
    const later = resolver.lookup('youtube', COLUMN, YT_A)
    const answered = watch(later)
    inFlight.resolve({ kind: 'no-text' })
    await vi.advanceTimersByTimeAsync(0)
    // The old request's answer is neither the later lookup's answer nor remembered.
    expect(answered()).toBe(false)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(later).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })
})

describe('characterization: YouTube answer lifetimes', () => {
  it('remembers a creation window indefinitely, for every column', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    const created = await first
    expect(created.ok).toBe(true)
    await vi.advanceTimersByTimeAsync(365 * DAY)
    await expect(resolver.lookup('youtube', OTHER_COLUMN, YT_A)).resolves.toEqual(created)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('remembers no join text as not found for 10 minutes, for every column', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'no-text' })
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'not-found' })
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
    await expect(resolver.lookup('youtube', OTHER_COLUMN, YT_A)).resolves.toEqual({
      ok: false,
      reason: 'not-found'
    })
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('youtube', OTHER_COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('remembers unreadable wording for 10 minutes', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'text', text: 'Beigetreten vor 3 Tagen' })
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'unrecognized' })
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
    await expect(resolver.lookup('youtube', COLUMN, YT_A)).resolves.toEqual({
      ok: false,
      reason: 'unrecognized'
    })
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(again).resolves.toMatchObject({ ok: true })
  })

  it('remembers a failure for 30 seconds, in that column only', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'transient' })
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(30 * SECOND - 1)
    await expect(resolver.lookup('youtube', COLUMN, YT_A)).resolves.toEqual({
      ok: false,
      reason: 'transient'
    })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    // Another account in the same column is asked.
    const sameColumn = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(0)
    await expect(sameColumn).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(3)
  })

  it('backs an unavailable column off for 5 minutes, without remembering it for the account', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'unavailable' })
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1)
    await expect(resolver.lookup('youtube', COLUMN, YT_B)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    const elsewhere = resolver.lookup('youtube', OTHER_COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(elsewhere).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('youtube', COLUMN, YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(3)
  })

  it('remembers nothing when the request finds the account signed out', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'logged-out' })
    const first = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'logged-out' })
    const again = resolver.lookup('youtube', COLUMN, YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })
})
