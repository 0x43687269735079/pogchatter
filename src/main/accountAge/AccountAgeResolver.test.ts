import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountAgeResolver,
  type AccountAgeResolverDeps
} from '@main/accountAge/AccountAgeResolver'
import type { JoinedTextResult } from '@main/accountAge/ageEvidence'

const NOW = Date.parse('2026-12-13T20:00:00Z')
const YT_A = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const YT_B = 'UCbbbbbbbbbbbbbbbbbbbbbb'

function setup(over: Partial<AccountAgeResolverDeps> = {}): {
  resolver: AccountAgeResolver
  twitchUsers: ReturnType<typeof vi.fn>
  youtubeJoinedText: ReturnType<typeof vi.fn>
  onUnrecognized: ReturnType<typeof vi.fn>
} {
  const twitchUsers = vi.fn(async (ids: string[]) =>
    ids.filter((id) => id !== '404').map((id) => ({ id, createdAt: NOW - Number(id) * 1000 }))
  )
  const youtubeJoinedText = vi.fn(
    async (_channelId: string, _userId: string): Promise<JoinedTextResult> => ({
      kind: 'text',
      text: 'Joined 3 days ago'
    })
  )
  const onUnrecognized = vi.fn()
  const resolver = new AccountAgeResolver({
    twitchUsers,
    twitchLoggedIn: () => true,
    youtubeLoggedIn: () => true,
    columnOpen: () => true,
    youtubeJoinedText,
    onUnrecognized,
    now: () => Date.now(),
    ...over
  })
  return { resolver, twitchUsers, youtubeJoinedText, onUnrecognized }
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
    expect(twitchUsers).toHaveBeenCalledWith(['60', '120'])
    await expect(a).resolves.toEqual({
      ok: true,
      created: { earliestMs: NOW - 60_000, latestMs: NOW - 60_000 }
    })
    await expect(b).resolves.toMatchObject({ ok: true })
  })

  it('shares one request between concurrent lookups of an account, and caches the answer', async () => {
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
    await expect(failed).resolves.toEqual({ ok: false, reason: 'transient' })
    // Remembered for 30 s, then asked again.
    await expect(resolver.lookup('twitch', 'twitch:x', '77')).resolves.toEqual({
      ok: false,
      reason: 'transient'
    })
    await vi.advanceTimersByTimeAsync(31_000)
    const retried = resolver.lookup('twitch', 'twitch:x', '77')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(retried).resolves.toMatchObject({ ok: true })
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
      (ids: string[]) =>
        new Promise((resolve) => {
          release = () => resolve(ids.map((id) => ({ id, createdAt: NOW })))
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

  it('answers a slow call’s waiters after 15 s, but sends no second call until it ends', async () => {
    const { resolver, twitchUsers } = setup()
    let finish: (() => void) | undefined
    twitchUsers.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([])
        })
    )
    const slow = resolver.lookup('twitch', 'twitch:x', '60')
    await vi.advanceTimersByTimeAsync(2000)
    const later = resolver.lookup('twitch', 'twitch:x', '61')
    await vi.advanceTimersByTimeAsync(15_000)
    await expect(slow).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(twitchUsers).toHaveBeenCalledTimes(1)
    finish?.()
    await vi.advanceTimersByTimeAsync(2000)
    await expect(later).resolves.toMatchObject({ ok: true })
    expect(twitchUsers).toHaveBeenCalledTimes(2)
  })
})

describe('AccountAgeResolver — YouTube', () => {
  const text = (t: string): JoinedTextResult => ({ kind: 'text', text: t })

  it('reads the panel’s join text into a creation window', async () => {
    const { resolver, youtubeJoinedText } = setup()
    const lookup = resolver.lookup('youtube', 'youtube:@somecreator', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledWith('youtube:@somecreator', YT_A)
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
    await expect(notMod[0]).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await vi.advanceTimersByTimeAsync(4000)
    // The nine backed-off jobs were settled without requests; the healthy one went next.
    await expect(healthy).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
    await expect(Promise.all(notMod)).resolves.toHaveLength(10)
  })

  it('asks nothing while signed out of YouTube, and says so', async () => {
    const { resolver, youtubeJoinedText } = setup({ youtubeLoggedIn: () => false })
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
    await expect(first).resolves.toEqual({ ok: false, reason: 'transient' })
    const other = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(other).resolves.toMatchObject({ ok: true })
  })

  // The 15 s deadline answers the waiters; it doesn't stop the request. Starting the next one then
  // would put two requests in flight, so the slot stays taken until the slow one really ends
  // (undici gives up on a silent server after 300 s at most).
  it('answers a slow request’s waiters after 15 s, but asks nothing more until it ends', async () => {
    const { resolver, youtubeJoinedText } = setup()
    let finish: (() => void) | undefined
    youtubeJoinedText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: 'transient' })
        })
    )
    const stuck = resolver.lookup('youtube', 'youtube:c', YT_A)
    const next = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(15_000)
    await expect(stuck).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    finish?.()
    await vi.advanceTimersByTimeAsync(0)
    await expect(next).resolves.toMatchObject({ ok: true })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('keeps a failure in one column from answering for another', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockImplementation(async (channelId) =>
      channelId === 'youtube:starting' ? { kind: 'transient' } : text('Joined 3 days ago')
    )
    const viaStarting = resolver.lookup('youtube', 'youtube:starting', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(viaStarting).resolves.toEqual({ ok: false, reason: 'transient' })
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
      await expect(lookup).resolves.toEqual({ ok: false, reason: 'transient' })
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
    const lookups = [YT_A, YT_B, 'UCcccccccccccccccccccccc'].map((id) =>
      resolver.lookup('youtube', 'youtube:c', id)
    )
    await vi.advanceTimersByTimeAsync(0)
    resolver.resetPlatform('youtube')
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(Promise.all(lookups.slice(1))).resolves.toEqual([
      { ok: false, reason: 'transient' },
      { ok: false, reason: 'transient' }
    ])
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
  })

  it('drops every queued job when flagging is switched off', async () => {
    const { resolver, youtubeJoinedText, twitchUsers } = setup()
    const youtube = [YT_A, YT_B].map((id) => resolver.lookup('youtube', 'youtube:c', id))
    const twitch = resolver.lookup('twitch', 'twitch:c', '61')
    await vi.advanceTimersByTimeAsync(0)
    resolver.cancelQueued()
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(youtube[1]).resolves.toEqual({ ok: false, reason: 'transient' })
    await expect(twitch).resolves.toEqual({ ok: false, reason: 'transient' })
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
    resolver.resetPlatform('youtube')
    answer?.({ kind: 'unavailable' })
    await expect(before).resolves.toEqual({ ok: false, reason: 'transient' })
    // The old answer neither backed the column off nor was cached.
    const after = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(after).resolves.toMatchObject({ ok: true })
  })
})

describe('AccountAgeResolver — dispose', () => {
  it('settles waiting lookups and asks nothing more', async () => {
    const { resolver, twitchUsers } = setup()
    const waiting = resolver.lookup('twitch', 'twitch:x', '60')
    resolver.dispose()
    await expect(waiting).resolves.toEqual({ ok: false, reason: 'transient' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(twitchUsers).not.toHaveBeenCalled()
  })
})
