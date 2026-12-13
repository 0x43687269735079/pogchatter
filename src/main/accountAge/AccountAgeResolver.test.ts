import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountAgeResolver,
  type AccountAgeResolverDeps
} from '@main/accountAge/AccountAgeResolver'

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
  const youtubeJoinedText = vi.fn(async () => 'Joined 3 days ago')
  const onUnrecognized = vi.fn()
  const resolver = new AccountAgeResolver({
    twitchUsers,
    twitchLoggedIn: () => true,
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
})

describe('AccountAgeResolver — YouTube', () => {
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

  it('asks one at a time, at least 1.5 s apart', async () => {
    const { resolver, youtubeJoinedText } = setup()
    void resolver.lookup('youtube', 'youtube:c', YT_A)
    void resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(0)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1499)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(youtubeJoinedText).toHaveBeenCalledTimes(2)
  })

  it('stops asking a column whose panel gives nothing for 5 minutes', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce(undefined)
    const first = resolver.lookup('youtube', 'youtube:notmod', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'unavailable' })
    await expect(resolver.lookup('youtube', 'youtube:notmod', YT_B)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
    expect(youtubeJoinedText).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const later = resolver.lookup('youtube', 'youtube:notmod', YT_B)
    await vi.advanceTimersByTimeAsync(0)
    await expect(later).resolves.toMatchObject({ ok: true })
  })

  it('never acts on wording it doesn’t understand, and reports its shape once', async () => {
    const { resolver, youtubeJoinedText, onUnrecognized } = setup()
    youtubeJoinedText.mockResolvedValue('Joined today')
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).resolves.toEqual({ ok: false, reason: 'unrecognized' })
    const second = resolver.lookup('youtube', 'youtube:c', YT_B)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(second).resolves.toEqual({ ok: false, reason: 'unrecognized' })
    expect(onUnrecognized).toHaveBeenCalledTimes(1)
    expect(onUnrecognized).toHaveBeenCalledWith('Joined today')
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

  it('forgets unavailable columns when the YouTube login changes', async () => {
    const { resolver, youtubeJoinedText } = setup()
    youtubeJoinedText.mockResolvedValueOnce(undefined)
    const first = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(0)
    await first
    resolver.resetPlatform('youtube')
    const again = resolver.lookup('youtube', 'youtube:c', YT_A)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(again).resolves.toMatchObject({ ok: true })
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
