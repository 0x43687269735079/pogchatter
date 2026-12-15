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
const YT_A = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const YT_B = 'UCbbbbbbbbbbbbbbbbbbbbbb'
const YT_C = 'UCcccccccccccccccccccccc'
/** The stream every column is on: none of these tests moves a column to another stream. */
const STREAM = { videoId: 'vvvvvvvvvvv', broadcaster: 'UCvvvvvvvvvvvvvvvvvvvvvv', revision: 1 }

type TwitchAnswer = ReadonlyMap<string, TwitchUserAgeOutcome>

const TRANSIENT: AgeLookup = { ok: false, reason: 'transient' }

/** Helix's answer for these ids: every one found, created `id` seconds ago. */
function foundAll(ids: readonly string[]): TwitchAnswer {
  return new Map(
    ids.map((id) => [id, { kind: 'found', createdAt: NOW - Number(id) * 1000 }] as const)
  )
}

/** A request that ends only when its signal aborts, as a transport that honours it does. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      reject(new Error('aborted'))
    })
  })
}

/** Whether a lookup has answered yet, without awaiting it. */
function watch(lookup: Promise<AgeLookup>): () => AgeLookup | undefined {
  let answer: AgeLookup | undefined
  void lookup.then((value) => {
    answer = value
  })
  return () => answer
}

function setup(over: Partial<AccountAgeResolverDeps> = {}): {
  resolver: AccountAgeResolver
  panels: PanelScheduler
  twitchUsers: ReturnType<typeof vi.fn<AccountAgeResolverDeps['twitchUsers']>>
  youtubeJoinedText: ReturnType<typeof vi.fn<AccountAgeResolverDeps['youtubeJoinedText']>>
  onUnrecognized: ReturnType<typeof vi.fn>
} {
  // The deps now get the request's abort signal, and Helix's answer says per returned account
  // whether its creation time was usable; an account it didn't return ("404" here) is absent.
  const twitchUsers = vi.fn<AccountAgeResolverDeps['twitchUsers']>(async (ids) =>
    foundAll(ids.filter((id) => id !== '404'))
  )
  const youtubeJoinedText = vi.fn<AccountAgeResolverDeps['youtubeJoinedText']>(async () => ({
    kind: 'text',
    text: 'Joined 3 days ago'
  }))
  const onUnrecognized = vi.fn()
  const panels = new PanelScheduler()
  const resolver = new AccountAgeResolver(
    {
      twitchUsers,
      twitchLoggedIn: () => true,
      youtubePhase: () => 'logged-in',
      columnOpen: () => true,
      youtubeTarget: () => STREAM,
      youtubeJoinedText,
      onUnrecognized,
      now: () => Date.now(),
      ...over
    },
    panels
  )
  return { resolver, panels, twitchUsers, youtubeJoinedText, onUnrecognized }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('AccountAgeResolver — Twitch', () => {
  it('batches unseen ids into one Helix call and reads exact creation times', async () => {
    const { resolver, twitchUsers } = setup()
    const a = resolver.lookup('twitch', 'twitch:somechan', '60')
    const b = resolver.lookup('twitch', 'twitch:somechan', '120')
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    expect(twitchUsers).toHaveBeenCalledWith(['60', '120'], expect.any(AbortSignal))
    await expect(a).resolves.toEqual({
      ok: true,
      created: { earliestMs: NOW - 60_000, latestMs: NOW - 60_000 }
    })
    await expect(b).resolves.toMatchObject({ ok: true })
  })

  it('asks once for an account looked up through two columns; caches the answer', async () => {
    const { resolver, twitchUsers } = setup()
    const first = resolver.lookup('twitch', 'twitch:x', '60')
    const second = resolver.lookup('twitch', 'twitch:y', '60')
    await vi.advanceTimersByTimeAsync(2000)
    expect(await first).toEqual(await second)
    await expect(resolver.lookup('twitch', 'twitch:x', '60')).resolves.toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    expect(twitchUsers.mock.calls[0]?.[0]).toEqual(['60'])
  })

  it('sends at most 100 ids per call, at once when 100 are waiting', async () => {
    const { resolver, twitchUsers } = setup()
    const lookups = Array.from({ length: 150 }, (_, i) =>
      resolver.lookup('twitch', 'twitch:x', String(i + 1))
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    expect(twitchUsers.mock.calls[0]?.[0]).toHaveLength(100)
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(twitchUsers.mock.calls[1]?.[0]).toHaveLength(50)
    expect((await Promise.all(lookups)).every((lookup) => lookup.ok)).toBe(true)
  })

  it('reports a missing account as not found and a failed call as transient', async () => {
    const { resolver, twitchUsers } = setup()
    const missing = resolver.lookup('twitch', 'twitch:x', '404')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(missing).resolves.toEqual({ ok: false, reason: 'not-found' })
    twitchUsers.mockRejectedValueOnce(new Error('HTTP 503'))
    const failed = resolver.lookup('twitch', 'twitch:x', '77')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(failed).resolves.toEqual(TRANSIENT)
    // Remembered for 30 s, then asked again.
    await expect(resolver.lookup('twitch', 'twitch:x', '77')).resolves.toEqual(TRANSIENT)
    await vi.advanceTimersByTimeAsync(31_000)
    const retried = resolver.lookup('twitch', 'twitch:x', '77')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(retried).resolves.toMatchObject({ ok: true })
  })

  it('never remembers an account with an unusable creation time as not found', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockResolvedValueOnce(
      new Map<string, TwitchUserAgeOutcome>([
        ['60', { kind: 'invalid-date' }],
        ['61', { kind: 'found', createdAt: NOW - 61_000 }]
      ])
    )
    const unusable = resolver.lookup('twitch', 'twitch:x', '60')
    const fine = resolver.lookup('twitch', 'twitch:x', '61')
    const absent = resolver.lookup('twitch', 'twitch:x', '62')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(unusable).resolves.toEqual(TRANSIENT)
    await expect(fine).resolves.toMatchObject({ ok: true })
    await expect(absent).resolves.toEqual({ ok: false, reason: 'not-found' })
    // Inconclusive for 30 s, for that account only; then it is asked again.
    await vi.advanceTimersByTimeAsync(29_999)
    await expect(resolver.lookup('twitch', 'twitch:y', '60')).resolves.toEqual(TRANSIENT)
    await vi.advanceTimersByTimeAsync(1)
    const again = resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenLastCalledWith(['60'], expect.any(AbortSignal))
  })

  it('asks nothing while logged out', async () => {
    const { resolver, twitchUsers } = setup({ twitchLoggedIn: () => false })
    await expect(resolver.lookup('twitch', 'twitch:x', '60')).resolves.toEqual({
      ok: false,
      reason: 'logged-out'
    })
    expect(twitchUsers).not.toHaveBeenCalled()
  })

  it('keeps one Helix call in flight and refuses past the queue cap', async () => {
    const { resolver, twitchUsers } = setup()
    let release: (() => void) | undefined
    twitchUsers.mockImplementationOnce(
      (ids) =>
        new Promise((resolve) => {
          release = () => resolve(foundAll(ids))
        })
    )
    const first = Array.from({ length: 100 }, (_, i) =>
      resolver.lookup('twitch', 'twitch:x', String(100_000 + i))
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    // While that call hangs, 1,000 more may wait; the next is refused.
    const queued = Array.from({ length: 1000 }, (_, i) =>
      resolver.lookup('twitch', 'twitch:x', String(200_000 + i))
    )
    await expect(resolver.lookup('twitch', 'twitch:x', '999999')).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    release?.()
    await vi.advanceTimersByTimeAsync(0)
    expect((await Promise.all(first)).every((lookup) => lookup.ok)).toBe(true)
    await vi.runAllTimersAsync()
    expect((await Promise.all(queued)).every((lookup) => lookup.ok)).toBe(true)
    expect(twitchUsers).toHaveBeenCalledTimes(11)
  })

  // Was: the waiters were answered at 15 s while the call kept its slot until it ended by itself
  // (up to minutes). The deadline now aborts the call, which frees the slot when it stops.
  it('aborts a slow call at 15 s, answers transient and sends the next batch', async () => {
    const { resolver, twitchUsers } = setup()
    let aborted: AbortSignal | undefined
    twitchUsers.mockImplementationOnce((_ids, signal) => {
      aborted = signal
      return untilAborted(signal)
    })
    const slow = watch(resolver.lookup('twitch', 'twitch:x', '60'))
    await vi.advanceTimersByTimeAsync(2000)
    const later = resolver.lookup('twitch', 'twitch:x', '61')
    await vi.advanceTimersByTimeAsync(14_999)
    expect(slow()).toBeUndefined()
    expect(aborted?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted?.aborted).toBe(true)
    expect(slow()).toEqual(TRANSIENT)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(twitchUsers).toHaveBeenLastCalledWith(['61'], expect.any(AbortSignal))
    await expect(later).resolves.toMatchObject({ ok: true })
  })

  it('never sends a second call beside one that ignores its abort, and says so', async () => {
    const onFault = vi.fn()
    const { resolver, twitchUsers } = setup({ onFault })
    let finish: (() => void) | undefined
    twitchUsers.mockImplementationOnce(
      (ids) =>
        new Promise((resolve) => {
          finish = () => resolve(foundAll(ids))
        })
    )
    const hung = watch(resolver.lookup('twitch', 'twitch:x', '60'))
    await vi.advanceTimersByTimeAsync(2000)
    // Answered at the deadline plus the grace it was given to stop, not before.
    await vi.advanceTimersByTimeAsync(16_999)
    expect(hung()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(hung()).toEqual(TRANSIENT)
    expect(onFault).toHaveBeenCalledTimes(1)
    const behind = resolver.lookup('twitch', 'twitch:x', '61')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    finish?.()
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    await expect(behind).resolves.toMatchObject({ ok: true })
    // The late answer of the call that was given up reached no cache: once the failure is
    // forgotten, the account is asked again.
    await vi.advanceTimersByTimeAsync(30_000)
    const again = resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenCalledTimes(3)
  })

  it('gives a lookup up as overloaded once it has waited over 30 s for its call', async () => {
    const { resolver, twitchUsers } = setup()
    twitchUsers.mockImplementationOnce(() => new Promise(() => undefined))
    void resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(2000)
    const waiting = watch(resolver.lookup('twitch', 'twitch:x', '61'))
    const later = watch(resolver.lookup('twitch', 'twitch:x', '62'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(waiting()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(waiting()).toEqual({ ok: false, reason: 'overloaded' })
    expect(later()).toEqual({ ok: false, reason: 'overloaded' })
    // Not remembered, and their places are free again.
    const retried = watch(resolver.lookup('twitch', 'twitch:x', '61'))
    await vi.advanceTimersByTimeAsync(0)
    expect(retried()).toBeUndefined()
    expect(twitchUsers).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a lookup whose column closed while it waited for its batch', async () => {
    const open = new Set(['twitch:kept', 'twitch:closing'])
    const { resolver, twitchUsers } = setup({ columnOpen: (id) => open.has(id) })
    const closing = resolver.lookup('twitch', 'twitch:closing', '60')
    const kept = resolver.lookup('twitch', 'twitch:kept', '61')
    open.delete('twitch:closing')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(closing).resolves.toEqual(TRANSIENT)
    await expect(kept).resolves.toMatchObject({ ok: true })
    expect(twitchUsers.mock.calls.map(([ids]) => ids)).toEqual([['61']])
    await expect(resolver.lookup('twitch', 'twitch:closing', '61')).resolves.toMatchObject({
      ok: true
    })
  })
})

describe('AccountAgeResolver — YouTube', () => {
  const text = (t: string): JoinedTextResult => ({ kind: 'text', text: t })

  it('reads the panel’s join text into a creation window', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const lookup = resolver.lookup('youtube', 'youtube:@somecreator', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledWith(
      'youtube:@somecreator',
      YT_A,
      expect.any(AbortSignal),
      STREAM
    )
    const result = await lookup
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(NOW - result.created.latestMs).toBe(2.5 * 86_400_000)
      expect(NOW - result.created.earliestMs).toBe(4 * 86_400_000)
    }
  })

  it('asks one at a time, at least 4 s apart, and queues at most 30', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const ids = Array.from({ length: 32 }, (_, i) => `UC${String(i).padStart(22, 'x')}`)
    const lookups = ids.map((id) => resolver.lookup('youtube', 'youtube:c', id))
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3999)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    // 1 started at once + 30 queued; the 32nd was refused.
    await expect(lookups[31]).resolves.toEqual({ ok: false, reason: 'overloaded' })
  })

  it('backs a column off when its panel is unavailable, without spending spacing on its queued jobs', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementation(async (channelId) =>
      channelId === 'youtube:notmod' ? { kind: 'unavailable' } : text('Joined 3 days ago')
    )
    const notMod = Array.from({ length: 10 }, (_, i) =>
      resolver.lookup('youtube', 'youtube:notmod', `UC${String(i).padStart(22, 'n')}`)
    )
    const healthy = resolver.lookup('youtube', 'youtube:mod', YT_B)
    await vi.advanceTimersByTimeAsync(0)
    // All ten are answered as soon as the first is refused, not one per turn.
    await expect(Promise.all(notMod)).resolves.toEqual(
      Array.from({ length: 10 }, () => ({ ok: false, reason: 'unavailable' }))
    )
    await vi.advanceTimersByTimeAsync(4000)
    // The nine backed-off jobs were settled without requests; the healthy one went next.
    await expect(healthy).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('asks nothing while signed out of YouTube, and says so', async () => {
    const { resolver, youtubeJoinedText } = setup({ youtubePhase: () => 'logged-out' })
    const lookups = Array.from({ length: 40 }, (_, i) =>
      resolver.lookup('youtube', 'youtube:c', `UC${String(i).padStart(22, 'o')}`)
    )
    await vi.advanceTimersByTimeAsync(0)
    // Every one answered at once: none queued behind the spacing, none refused as overloaded.
    for (const lookup of lookups) {
      await expect(lookup).resolves.toEqual({ ok: false, reason: 'logged-out' })
    }
    expect(youtubeJoinedText).not.toHaveBeenCalled()
  })

  it('passes on a sign-out found when the request is made, without backing the column off', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'logged-out' })
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({
      ok: false,
      reason: 'logged-out'
    })
    const next = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  it('keeps a failed request from backing off the column', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'transient' })
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual(TRANSIENT)
    const other = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(other).resolves.toMatchObject({ ok: true })
  })

  it('treats an answer that is not the panel as inconclusive, per account and column', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'unexpected-shape' })
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual(TRANSIENT)
    // Not "not found", and remembered for 30 s only.
    await vi.advanceTimersByTimeAsync(4000)
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toEqual(TRANSIENT)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    // The column is not backed off: another account there is asked.
    await expect(resolver.lookup('youtube', 'youtube:c', YT_B)).resolves.toMatchObject({
      ok: true
    })
    // Nor is it remembered for the account: another column asks about it.
    const elsewhere = resolver.lookup('youtube', 'youtube:d', YT_C)
    const sameAccount = resolver.lookup('youtube', 'youtube:d', YT_A)
    await vi.advanceTimersByTimeAsync(8000)
    await expect(elsewhere).resolves.toMatchObject({ ok: true })
    await expect(sameAccount).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenLastCalledWith(
      'youtube:d',
      YT_A,
      expect.any(AbortSignal),
      STREAM
    )
  })

  it('settles a read made as a login that changed as transient, remembering nothing', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'identity-changed' })
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual(TRANSIENT)
    // Asked again on the very next lookup: no 30 s memory, no backoff.
    const again = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  // Was: the waiters were answered at 15 s while the request kept the slot until it ended by
  // itself. The deadline now aborts the request, which frees the slot when it stops.
  it('aborts a slow request at 15 s, answers its waiters transient and asks the next', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let aborted: AbortSignal | undefined
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      aborted = signal
      return untilAborted(signal)
    })
    const stuck = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    const next = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(stuck()).toBeUndefined()
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted?.aborted).toBe(true)
    expect(stuck()).toEqual(TRANSIENT)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  it('never asks beside a request that ignores its abort', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let finish: (() => void) | undefined
    youtubeJoinedText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: 'text', text: 'Joined 3 days ago' })
        })
    )
    const stuck = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    const next = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(16_999)
    expect(stuck()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(stuck()).toEqual(TRANSIENT)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    finish?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(next).resolves.toMatchObject({ ok: true })
    // The late answer was not remembered: once the failure is forgotten the account is asked.
    const again = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(again).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(3)
  })

  it('gives a lookup up as overloaded once it has waited over 120 s for its turn', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementationOnce(() => new Promise(() => undefined))
    void resolver.lookup('youtube', 'youtube:c', YT_A)
    const waiting = watch(resolver.lookup('youtube', 'youtube:c', YT_B))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(waiting()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(waiting()).toEqual({ ok: false, reason: 'overloaded' })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('keeps a failure in one column from answering for another', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementation(async (channelId) =>
      channelId === 'youtube:starting' ? { kind: 'transient' } : text('Joined 3 days ago')
    )
    const viaStarting = resolver.lookup('youtube', 'youtube:starting', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(viaStarting).resolves.toEqual(TRANSIENT)
    const viaLive = resolver.lookup('youtube', 'youtube:live', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(viaLive).resolves.toMatchObject({ ok: true })
  })

  it('drops queued jobs of a closed column without spending spacing on them', async () => {
    const open = new Set(['youtube:kept'])
    const { resolver, youtubeJoinedText } = setup({ columnOpen: (id) => open.has(id) })
    open.add('youtube:closing')
    const first = resolver.lookup('youtube', 'youtube:kept', YT_A)
    const closing = Array.from({ length: 3 }, (_, i) =>
      resolver.lookup('youtube', 'youtube:closing', `UC${String(i).padStart(22, 'z')}`)
    )
    const kept = resolver.lookup('youtube', 'youtube:kept', YT_B)
    await vi.advanceTimersByTimeAsync(0)
    open.delete('youtube:closing')
    await vi.advanceTimersByTimeAsync(4000)
    for (const lookup of closing) {
      await expect(lookup).resolves.toEqual(TRANSIENT)
    }
    await expect(first).resolves.toMatchObject({ ok: true })
    await expect(kept).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText.mock.calls.map(([channelId]) => channelId)).toEqual([
      'youtube:kept',
      'youtube:kept'
    ])
  })

  it('drops the queued jobs of a login that changed, sending none of them', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const lookups = [YT_A, YT_B, YT_C].map((id) => resolver.lookup('youtube', 'youtube:c', id))
    await vi.advanceTimersByTimeAsync(0)
    resolver.onAuthChanged('youtube')
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(Promise.all(lookups.slice(1))).resolves.toEqual([TRANSIENT, TRANSIENT])
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('drops every queued job when flagging is switched off', async () => {
    const { resolver, youtubeJoinedText, twitchUsers } = setup()
    const youtube = [YT_A, YT_B].map((id) => resolver.lookup('youtube', 'youtube:c', id))
    const twitch = resolver.lookup('twitch', 'twitch:c', '61')
    await vi.advanceTimersByTimeAsync(0)
    resolver.disableFlagging()
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(youtube[1]).resolves.toEqual(TRANSIENT)
    await expect(twitch).resolves.toEqual(TRANSIENT)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    expect(twitchUsers).not.toHaveBeenCalled()
  })

  it('remembers an author with no join text as not found', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'no-text' })
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'not-found' })
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toEqual({
      ok: false,
      reason: 'not-found'
    })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('asks each column separately: one column’s missing panel never answers for another', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementation(async (channelId) =>
      channelId === 'youtube:notmod' ? { kind: 'unavailable' } : text('Joined 3 days ago')
    )
    const viaNotMod = resolver.lookup('youtube', 'youtube:notmod', YT_A)
    const viaMod = resolver.lookup('youtube', 'youtube:mod', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(viaNotMod).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await expect(viaMod).resolves.toMatchObject({ ok: true })
  })

  it('never acts on wording it doesn’t understand, and reports its masked shape once', async () => {
    const { resolver, youtubeJoinedText, onUnrecognized } = setup()
    youtubeJoinedText.mockResolvedValue(text('Joined today, said SomeName'))
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'unrecognized' })
    const second = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(second).resolves.toEqual({ ok: false, reason: 'unrecognized' })
    expect(onUnrecognized).toHaveBeenCalledTimes(1)
    expect(onUnrecognized).toHaveBeenCalledWith('w w. w w')
  })

  it('refuses a display name in place of a channel id without asking', async () => {
    const { resolver, youtubeJoinedText } = setup()
    await expect(resolver.lookup('youtube', 'youtube:c', 'Some Viewer')).resolves.toEqual({
      ok: false,
      reason: 'invalid-id'
    })
    await expect(resolver.lookup('twitch', 'twitch:c', 'someviewer')).resolves.toEqual({
      ok: false,
      reason: 'invalid-id'
    })
    expect(youtubeJoinedText).not.toHaveBeenCalled()
  })

  it('after a login change, ignores answers to earlier requests and asks afresh', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let answer: ((result: JoinedTextResult) => void) | undefined
    youtubeJoinedText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    const before = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    resolver.onAuthChanged('youtube')
    answer?.({ kind: 'unavailable' })
    await expect(before).resolves.toEqual(TRANSIENT)
    // The old answer neither backed the column off nor was cached.
    const after = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(after).resolves.toMatchObject({ ok: true })
  })

  it('holds lookups made during the login restore, and answers them when it ends', async () => {
    let phase: 'restoring' | 'logged-in' = 'restoring'
    const { resolver, youtubeJoinedText } = setup({ youtubePhase: () => phase })
    const during = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    const joining = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    await vi.advanceTimersByTimeAsync(60_000)
    // Neither "signed out" nor a request as nobody: it waits.
    expect(during()).toBeUndefined()
    expect(youtubeJoinedText).not.toHaveBeenCalled()
    phase = 'logged-in'
    resolver.onAuthChanged('youtube')
    await vi.advanceTimersByTimeAsync(0)
    expect(during()).toEqual(TRANSIENT)
    expect(joining()).toEqual(TRANSIENT)
    expect(youtubeJoinedText).not.toHaveBeenCalled()
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toMatchObject({
      ok: true
    })
  })

  it('bounds what waits for a restore: 30 lookups, 120 s, then transient', async () => {
    const { resolver, youtubeJoinedText } = setup({ youtubePhase: () => 'restoring' })
    const held = Array.from({ length: 30 }, (_, i) =>
      watch(resolver.lookup('youtube', 'youtube:c', `UC${String(i).padStart(22, 'r')}`))
    )
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(held.every((lookup) => lookup() === undefined)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(held.map((lookup) => lookup())).toEqual(Array.from({ length: 30 }, () => TRANSIENT))
    expect(youtubeJoinedText).not.toHaveBeenCalled()
  })
})

describe('AccountAgeResolver — what is checked before the caches', () => {
  it('answers signed out before a known creation time or a remembered "not found"', async () => {
    let twitch = true
    let youtube: 'logged-in' | 'logged-out' = 'logged-in'
    const { resolver, twitchUsers, youtubeJoinedText } = setup({
      twitchLoggedIn: () => twitch,
      youtubePhase: () => youtube
    })
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'no-text' })
    const known = resolver.lookup('twitch', 'twitch:x', '60')
    const missing = resolver.lookup('twitch', 'twitch:x', '404')
    const noText = resolver.lookup('youtube', 'youtube:c', YT_A)
    const joined = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(known).resolves.toMatchObject({ ok: true })
    await expect(missing).resolves.toEqual({ ok: false, reason: 'not-found' })
    await expect(noText).resolves.toEqual({ ok: false, reason: 'not-found' })
    await expect(joined).resolves.toMatchObject({ ok: true })
    twitch = false
    youtube = 'logged-out'
    for (const lookup of [
      resolver.lookup('twitch', 'twitch:x', '60'),
      resolver.lookup('twitch', 'twitch:x', '404'),
      resolver.lookup('youtube', 'youtube:c', YT_A),
      resolver.lookup('youtube', 'youtube:c', YT_B)
    ]) {
      await expect(lookup).resolves.toEqual({ ok: false, reason: 'logged-out' })
    }
    // Signed in again, what was known still is.
    twitch = true
    youtube = 'logged-in'
    await expect(resolver.lookup('twitch', 'twitch:x', '60')).resolves.toMatchObject({ ok: true })
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toEqual({
      ok: false,
      reason: 'not-found'
    })
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('answers a backed-off column after a known time, before a "not found"', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText
      .mockResolvedValueOnce({ kind: 'no-text' })
      .mockResolvedValueOnce({ kind: 'text', text: 'Joined 3 days ago' })
      .mockResolvedValueOnce({ kind: 'unavailable' })
    const noText = resolver.lookup('youtube', 'youtube:other', YT_A)
    const known = resolver.lookup('youtube', 'youtube:other', YT_B)
    const refused = resolver.lookup('youtube', 'youtube:c', YT_C)
    await vi.advanceTimersByTimeAsync(8000)
    await expect(noText).resolves.toEqual({ ok: false, reason: 'not-found' })
    await expect(known).resolves.toMatchObject({ ok: true })
    await expect(refused).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await expect(resolver.lookup('youtube', 'youtube:c', YT_A)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
    await expect(resolver.lookup('youtube', 'youtube:c', YT_B)).resolves.toMatchObject({
      ok: true
    })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(3)
  })

  it('answers transient once disposed, whatever is cached', async () => {
    const { resolver } = setup()
    const first = resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(first).resolves.toMatchObject({ ok: true })
    resolver.dispose()
    await expect(resolver.lookup('twitch', 'twitch:x', '60')).resolves.toEqual(TRANSIENT)
  })
})

describe('AccountAgeResolver — a closed column', () => {
  it('answers a closed column’s lookups at once, sends none, aborts its request', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let aborted: AbortSignal | undefined
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      aborted = signal
      return untilAborted(signal)
    })
    const inFlight = watch(resolver.lookup('youtube', 'youtube:closing', YT_A))
    const queued = watch(resolver.lookup('youtube', 'youtube:closing', YT_B))
    const kept = resolver.lookup('youtube', 'youtube:kept', YT_C)
    await vi.advanceTimersByTimeAsync(0)
    resolver.onColumnsRetained(['youtube:kept'])
    expect(aborted?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(inFlight()).toEqual(TRANSIENT)
    expect(queued()).toEqual(TRANSIENT)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(kept).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText.mock.calls.map(([channelId]) => channelId)).toEqual([
      'youtube:closing',
      'youtube:kept'
    ])
  })

  it('stops a closed column’s other panel work when no lookup is waiting there', async () => {
    const { resolver, panels } = setup()
    const looked = resolver.lookup('youtube', 'youtube:closing', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(looked).resolves.toMatchObject({ ok: true })
    // A user card's request for that column, waiting for the spacing.
    const card = vi.fn(async () => 'card')
    const request = panels.request(
      { channelId: 'youtube:closing', columnEpoch: 0 },
      card,
      'interactive'
    )
    resolver.onColumnsRetained(['youtube:kept'])
    await vi.advanceTimersByTimeAsync(4000)
    await expect(request).resolves.toEqual({ ok: false, reason: 'aborted' })
    expect(card).not.toHaveBeenCalled()
  })

  it('stops a user card’s request when its column closes, lookups there or not', async () => {
    const { resolver, panels } = setup()
    resolver.onColumnsRetained(['youtube:closing', 'youtube:kept'])
    const signals = new Map<string, AbortSignal>()
    const card = (name: string) => (signal: AbortSignal) => {
      signals.set(name, signal)
      return untilAborted(signal)
    }
    const inFlight = panels.request(
      { channelId: 'youtube:closing', columnEpoch: 0 },
      card('closing'),
      'interactive'
    )
    const waiting = panels.request(
      { channelId: 'youtube:kept', columnEpoch: 0 },
      card('kept'),
      'interactive'
    )
    resolver.onColumnsRetained(['youtube:kept'])
    expect(signals.get('closing')?.aborted).toBe(true)
    await expect(inFlight).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    // The kept column's card is untouched: it takes its turn and runs.
    await vi.advanceTimersByTimeAsync(4000)
    expect(signals.get('kept')?.aborted).toBe(false)
    resolver.onColumnsRetained([])
    await expect(waiting).resolves.toMatchObject({ ok: false, reason: 'aborted' })
  })

  it('never lets a reopened column join the work of the closed one', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let answerOld: ((result: JoinedTextResult) => void) | undefined
    youtubeJoinedText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerOld = resolve
        })
    )
    const before = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    await vi.advanceTimersByTimeAsync(0)
    resolver.onColumnsRetained([])
    resolver.onColumnsRetained(['youtube:c'])
    const after = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    await vi.advanceTimersByTimeAsync(0)
    expect(before()).toEqual(TRANSIENT)
    // The reopened column's lookup is its own job: the old request's answer is not its answer.
    answerOld?.({ kind: 'no-text' })
    await vi.advanceTimersByTimeAsync(0)
    expect(after()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(4000)
    expect(after()).toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('aborts a Helix call only when no open column is left waiting for it', async () => {
    const { resolver, twitchUsers } = setup()
    const signals: AbortSignal[] = []
    let answer: ((users: TwitchAnswer) => void) | undefined
    twitchUsers.mockImplementation((_ids, signal) => {
      signals.push(signal)
      return new Promise((resolve) => {
        answer = resolve
      })
    })
    const closing = watch(resolver.lookup('twitch', 'twitch:closing', '60'))
    const kept = watch(resolver.lookup('twitch', 'twitch:kept', '61'))
    await vi.advanceTimersByTimeAsync(2000)
    resolver.onColumnsRetained(['twitch:kept'])
    await vi.advanceTimersByTimeAsync(0)
    expect(closing()).toEqual(TRANSIENT)
    expect(signals[0]?.aborted).toBe(false)
    answer?.(foundAll(['60', '61']))
    await vi.advanceTimersByTimeAsync(0)
    expect(kept()).toMatchObject({ ok: true })
    // The answer for the closed column's account was not remembered.
    const again = watch(resolver.lookup('twitch', 'twitch:kept', '60'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    resolver.onColumnsRetained([])
    expect(signals[1]?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(again()).toEqual(TRANSIENT)
  })
})

describe('AccountAgeResolver — revoked work', () => {
  it('aborts both requests in flight when flagging goes off; remembers neither', async () => {
    const { resolver, twitchUsers, youtubeJoinedText } = setup()
    const signals: AbortSignal[] = []
    let answerHelix: ((users: TwitchAnswer) => void) | undefined
    let answerPanel: ((result: JoinedTextResult) => void) | undefined
    twitchUsers.mockImplementationOnce((_ids, signal) => {
      signals.push(signal)
      return new Promise((resolve) => {
        answerHelix = resolve
      })
    })
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      signals.push(signal)
      return new Promise((resolve) => {
        answerPanel = resolve
      })
    })
    const twitch = watch(resolver.lookup('twitch', 'twitch:x', '60'))
    const youtube = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    await vi.advanceTimersByTimeAsync(2000)
    expect(signals).toHaveLength(2)
    resolver.disableFlagging()
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    await vi.advanceTimersByTimeAsync(0)
    expect(twitch()).toEqual(TRANSIENT)
    expect(youtube()).toEqual(TRANSIENT)
    // Flagging is on again: the same accounts are new work, not the aborted requests.
    const twitchAgain = watch(resolver.lookup('twitch', 'twitch:x', '60'))
    const youtubeAgain = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    answerHelix?.(foundAll(['60']))
    answerPanel?.({ kind: 'no-text' })
    await vi.advanceTimersByTimeAsync(0)
    expect(twitchAgain()).toBeUndefined()
    expect(youtubeAgain()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(4000)
    expect(twitchAgain()).toMatchObject({ ok: true })
    expect(youtubeAgain()).toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenCalledTimes(2)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  /** A user card's panel request for a column: in flight until answered or aborted. */
  function userCard(
    panels: PanelScheduler,
    channelId: string
  ): { signal: () => AbortSignal | undefined; outcome: Promise<unknown>; answer: () => void } {
    let signal: AbortSignal | undefined
    let answer: () => void = () => {}
    const outcome = panels.request(
      { channelId, columnEpoch: 0 },
      (requestSignal) => {
        signal = requestSignal
        return new Promise<string>((resolve, reject) => {
          answer = () => resolve('card')
          requestSignal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
      'interactive'
    )
    return { signal: () => signal, outcome, answer: () => answer() }
  }

  it('leaves a user card’s request running when flagging is switched off', async () => {
    const { resolver, panels, youtubeJoinedText } = setup()
    const card = userCard(panels, 'youtube:c')
    const queuedCard = panels.request(
      { channelId: 'youtube:c', columnEpoch: 0 },
      async () => 'second card',
      'interactive'
    )
    const lookup = resolver.lookup('youtube', 'youtube:c', YT_A)
    resolver.disableFlagging()
    await expect(lookup).resolves.toEqual(TRANSIENT)
    expect(card.signal()?.aborted).toBe(false)
    card.answer()
    await expect(card.outcome).resolves.toEqual({ ok: true, value: 'card' })
    await vi.advanceTimersByTimeAsync(4000)
    await expect(queuedCard).resolves.toEqual({ ok: true, value: 'second card' })
    expect(youtubeJoinedText).not.toHaveBeenCalled()
  })

  it('leaves a user card’s request running when its column is backed off', async () => {
    const { resolver, panels, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'unavailable' })
    const refused = resolver.lookup('youtube', 'youtube:c', YT_A)
    const behind = resolver.lookup('youtube', 'youtube:c', YT_B)
    const queuedCard = panels.request(
      { channelId: 'youtube:c', columnEpoch: 0 },
      async () => 'card',
      'interactive'
    )
    await vi.advanceTimersByTimeAsync(0)
    await expect(refused).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await expect(behind).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await vi.advanceTimersByTimeAsync(4000)
    await expect(queuedCard).resolves.toEqual({ ok: true, value: 'card' })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('stops every column’s user-card requests on a YouTube login change', async () => {
    const { resolver, panels } = setup()
    const card = userCard(panels, 'youtube:c')
    const lookup = resolver.lookup('youtube', 'youtube:c', YT_A)
    resolver.onAuthChanged('youtube')
    expect(card.signal()?.aborted).toBe(true)
    await expect(lookup).resolves.toEqual(TRANSIENT)
    await expect(card.outcome).resolves.toMatchObject({ ok: false, reason: 'aborted' })
  })

  /** A user card in flight in one open column and one waiting in another; no lookups anywhere. */
  function cardsWithoutLookups(): {
    resolver: AccountAgeResolver
    inFlight: ReturnType<typeof userCard>
    waiting: Promise<unknown>
    waitingRun: ReturnType<typeof vi.fn>
  } {
    const { resolver, panels } = setup()
    resolver.onColumnsRetained(['youtube:c', 'youtube:d'])
    const inFlight = userCard(panels, 'youtube:c')
    const waitingRun = vi.fn(async () => 'second card')
    const waiting = panels.request(
      { channelId: 'youtube:d', columnEpoch: 0 },
      waitingRun,
      'interactive'
    )
    return { resolver, inFlight, waiting, waitingRun }
  }

  it('stops user-card requests in columns without lookups on a YouTube login change', async () => {
    const { resolver, inFlight, waiting, waitingRun } = cardsWithoutLookups()
    // Another platform's login is no reason to stop them.
    resolver.onAuthChanged('twitch')
    expect(inFlight.signal()?.aborted).toBe(false)
    resolver.onAuthChanged('youtube')
    expect(inFlight.signal()?.aborted).toBe(true)
    await expect(inFlight.outcome).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'aborted' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitingRun).not.toHaveBeenCalled()
  })

  it('stops user-card requests in columns without lookups when disposed', async () => {
    const { resolver, inFlight, waiting, waitingRun } = cardsWithoutLookups()
    resolver.dispose()
    expect(inFlight.signal()?.aborted).toBe(true)
    await expect(inFlight.outcome).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'aborted' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitingRun).not.toHaveBeenCalled()
  })

  it('answers transient and reports a fault when a panel answer cannot be processed', async () => {
    const onFault = vi.fn()
    const onUnrecognized = vi.fn(() => {
      throw new TypeError('log sink closed while writing "w w"')
    })
    const { resolver, youtubeJoinedText } = setup({ onFault, onUnrecognized })
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'text', text: 'Joined today' })
    const lookup = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(lookup).resolves.toEqual(TRANSIENT)
    // Reported by kind only: the error's own text is not passed on.
    expect(onFault.mock.calls).toEqual([['a panel answer could not be processed (TypeError)']])
    // The next lookup is served as usual.
    const next = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(next).resolves.toMatchObject({ ok: true })
  })

  it('still answers the lookup when the fault report itself throws', async () => {
    const { resolver, youtubeJoinedText } = setup({
      onFault: () => {
        throw new Error('fault sink closed')
      },
      onUnrecognized: () => {
        throw new Error('log sink closed')
      }
    })
    youtubeJoinedText.mockResolvedValueOnce({ kind: 'text', text: 'Joined today' })
    const lookup = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(lookup).resolves.toEqual(TRANSIENT)
  })

  it('frees the place of a lookup given up for waiting while the slot is held', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let finish: () => void = () => {}
    youtubeJoinedText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: 'transient' })
        })
    )
    // The first request ignores its abort and keeps the slot; 30 lookups wait behind it.
    void resolver.lookup('youtube', 'youtube:c', YT_A)
    const waiting = Array.from({ length: 30 }, (_, i) =>
      watch(resolver.lookup('youtube', 'youtube:c', `UC${String(i).padStart(22, 'w')}`))
    )
    await vi.advanceTimersByTimeAsync(120_001)
    expect(waiting.map((lookup) => lookup())).toEqual(
      Array.from({ length: 30 }, () => ({ ok: false, reason: 'overloaded' }))
    )
    // All 30 places are free again: 30 new lookups wait, none is refused.
    const admitted = Array.from({ length: 30 }, (_, i) =>
      watch(resolver.lookup('youtube', 'youtube:c', `UC${String(i).padStart(22, 'v')}`))
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(admitted.every((lookup) => lookup() === undefined)).toBe(true)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    // The given-up lookups were never sent; the first of the new ones goes at once.
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    expect(youtubeJoinedText.mock.calls[1]?.[1]).toBe(`UC${'0'.padStart(22, 'v')}`)
    expect(admitted[0]?.()).toMatchObject({ ok: true })
  })

  it('aborts only that platform’s request in flight on a login change', async () => {
    const { resolver, twitchUsers, youtubeJoinedText } = setup()
    let helix: AbortSignal | undefined
    let panel: AbortSignal | undefined
    twitchUsers.mockImplementationOnce((_ids, signal) => {
      helix = signal
      return untilAborted(signal)
    })
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      panel = signal
      return untilAborted(signal)
    })
    const twitch = watch(resolver.lookup('twitch', 'twitch:x', '60'))
    const youtube = watch(resolver.lookup('youtube', 'youtube:c', YT_A))
    await vi.advanceTimersByTimeAsync(2000)
    resolver.onAuthChanged('twitch')
    await vi.advanceTimersByTimeAsync(0)
    expect(helix?.aborted).toBe(true)
    expect(panel?.aborted).toBe(false)
    expect(twitch()).toEqual(TRANSIENT)
    expect(youtube()).toBeUndefined()
    resolver.onAuthChanged('youtube')
    await vi.advanceTimersByTimeAsync(0)
    expect(panel?.aborted).toBe(true)
    expect(youtube()).toEqual(TRANSIENT)
  })

  it('sends nothing for a YouTube lookup revoked in the turn it was made in', async () => {
    for (const revoke of [
      (resolver: AccountAgeResolver) => resolver.onColumnsRetained([]),
      (resolver: AccountAgeResolver) => resolver.disableFlagging(),
      (resolver: AccountAgeResolver) => resolver.onAuthChanged('youtube'),
      (resolver: AccountAgeResolver) => resolver.dispose()
    ]) {
      const { resolver, youtubeJoinedText } = setup()
      const lookup = resolver.lookup('youtube', 'youtube:c', YT_A)
      revoke(resolver)
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(lookup).resolves.toEqual(TRANSIENT)
      expect(youtubeJoinedText).not.toHaveBeenCalled()
    }
  })

  it('gives the turn of a lookup revoked unsent to the next one, with no wait', async () => {
    const { resolver, youtubeJoinedText } = setup()
    void resolver.lookup('youtube', 'youtube:closing', YT_A)
    resolver.onColumnsRetained(['youtube:kept'])
    const kept = resolver.lookup('youtube', 'youtube:kept', YT_B)
    await vi.advanceTimersByTimeAsync(0)
    await expect(kept).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText.mock.calls).toEqual([
      ['youtube:kept', YT_B, expect.any(AbortSignal), STREAM]
    ])
  })

  it('sends nothing for a full Twitch batch revoked in the turn it filled in', async () => {
    for (const revoke of [
      (resolver: AccountAgeResolver) => resolver.onColumnsRetained([]),
      (resolver: AccountAgeResolver) => resolver.disableFlagging(),
      (resolver: AccountAgeResolver) => resolver.onAuthChanged('twitch'),
      (resolver: AccountAgeResolver) => resolver.dispose()
    ]) {
      const { resolver, twitchUsers } = setup()
      const lookups = Array.from({ length: 100 }, (_, i) =>
        resolver.lookup('twitch', 'twitch:x', String(i + 1))
      )
      revoke(resolver)
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(Promise.all(lookups)).resolves.toEqual(
        Array.from({ length: 100 }, () => TRANSIENT)
      )
      expect(twitchUsers).not.toHaveBeenCalled()
    }
  })

  it('frees a revoked lookup’s place in the queue at once', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementationOnce(() => new Promise(() => undefined))
    void resolver.lookup('youtube', 'youtube:kept', YT_A)
    for (let i = 0; i < 30; i += 1) {
      void resolver.lookup('youtube', 'youtube:closing', `UC${String(i).padStart(22, 'q')}`)
    }
    await expect(resolver.lookup('youtube', 'youtube:kept', YT_B)).resolves.toEqual({
      ok: false,
      reason: 'overloaded'
    })
    resolver.onColumnsRetained(['youtube:kept'])
    const admitted = watch(resolver.lookup('youtube', 'youtube:kept', YT_B))
    await vi.advanceTimersByTimeAsync(0)
    expect(admitted()).toBeUndefined()
  })
})

describe('AccountAgeResolver — dispose', () => {
  it('settles waiting lookups, aborts the request in flight and asks nothing more', async () => {
    const { resolver, twitchUsers, youtubeJoinedText } = setup()
    let panel: AbortSignal | undefined
    youtubeJoinedText.mockImplementationOnce((_channelId, _userId, signal) => {
      panel = signal
      return untilAborted(signal)
    })
    const inFlight = resolver.lookup('youtube', 'youtube:c', YT_A)
    const waiting = resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(0)
    resolver.dispose()
    expect(panel?.aborted).toBe(true)
    await expect(waiting).resolves.toEqual(TRANSIENT)
    await expect(inFlight).resolves.toEqual(TRANSIENT)
    await vi.advanceTimersByTimeAsync(5000)
    expect(twitchUsers).not.toHaveBeenCalled()
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })
})
