import { describe, expect, it, type Mock, vi } from 'vitest'
import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'
import { twitchCreatedAt } from '@main/accountAge/twitchUsers'

/** Helix `GET /users` as documented: `data[]` of user objects (only the fields read, plus a few). */
function helixReturning(status: number, body: unknown): Mock<HelixFetch> {
  return vi.fn<HelixFetch>(async () => new Response(JSON.stringify(body), { status }))
}

const found = (time: string): { kind: 'found'; createdAt: number } => ({
  kind: 'found',
  createdAt: Date.parse(time)
})

describe('twitchCreatedAt', () => {
  // The result was a list of the accounts read; it is now a map saying, for each account Helix
  // returned, whether its creation time could be used, so "returned but unreadable" is no longer
  // the same as "not returned".
  it('asks for every id in one request and reads each created_at', async () => {
    const helix = helixReturning(200, {
      data: [
        { id: '900000017', login: 'someviewer', created_at: '2019-03-04T05:06:07Z', type: '' },
        { id: '222', login: 'newviewer', created_at: '2026-12-13T19:00:00Z', type: '' }
      ]
    })
    const users = await twitchCreatedAt(helix, ['900000017', '222', '333'], {
      now: Date.parse('2026-12-13T20:00:00Z')
    })
    expect(helix).toHaveBeenCalledWith(
      'https://api.twitch.tv/helix/users?id=900000017&id=222&id=333',
      undefined
    )
    expect([...users]).toEqual([
      ['900000017', found('2019-03-04T05:06:07Z')],
      ['222', found('2026-12-13T19:00:00Z')]
    ])
    // Absent from a well-formed answer: the only way an account counts as not found.
    expect(users.has('333')).toBe(false)
  })

  it('hands the caller’s signal to the request', async () => {
    const helix = helixReturning(200, { data: [] })
    const controller = new AbortController()
    await twitchCreatedAt(helix, ['1'], { signal: controller.signal })
    expect(helix).toHaveBeenCalledWith('https://api.twitch.tv/helix/users?id=1', controller.signal)
  })

  it('throws on a failed request, so a failure is not read as "not found"', async () => {
    await expect(twitchCreatedAt(helixReturning(503, {}), ['1'])).rejects.toThrow('HTTP 503')
    await expect(
      twitchCreatedAt(
        vi.fn<HelixFetch>(async () => undefined),
        ['1']
      )
    ).rejects.toThrow('Not signed in')
  })

  it('refuses ids that would change the query', async () => {
    const helix = helixReturning(200, { data: [] })
    await expect(twitchCreatedAt(helix, ['1&login=x'])).rejects.toThrow()
    await expect(
      twitchCreatedAt(
        helix,
        Array.from({ length: 101 }, (_, i) => String(i))
      )
    ).rejects.toThrow()
    expect(helix).not.toHaveBeenCalled()
    expect((await twitchCreatedAt(helix, [])).size).toBe(0)
  })
})

describe('twitchCreatedAt — answers that are not the documented shape', () => {
  // These used to read as an empty result, which the resolver remembered as "not found" for
  // every account asked about. An answer that isn't Helix's says nothing about any of them.
  it('throws on an answer without a data array', async () => {
    for (const body of [{}, { data: 'unexpected' }, { data: { id: '1' } }, null, [], 'ok', 7]) {
      await expect(twitchCreatedAt(helixReturning(200, body), ['1'])).rejects.toThrow(
        'without a data array'
      )
    }
  })

  it('throws on a body that is not JSON', async () => {
    const helix = vi.fn<HelixFetch>(async () => new Response('<html>', { status: 200 }))
    await expect(twitchCreatedAt(helix, ['1'])).rejects.toThrow()
  })

  // Entries that could not be attributed to an account used to be skipped, leaving the accounts
  // asked about to count as "not found".
  it('throws on an entry that is not a user with an id', async () => {
    const good = { id: '1', created_at: '2020-01-01T00:00:00Z' }
    for (const entry of [
      { id: 2, created_at: '2020-01-01T00:00:00Z' },
      { created_at: '2020-01-01T00:00:00Z' },
      null,
      'user',
      [good]
    ]) {
      await expect(
        twitchCreatedAt(helixReturning(200, { data: [good, entry] }), ['1', '2'])
      ).rejects.toThrow('not a user')
    }
  })

  it('leaves out users it did not ask for, judges the others, and says so once', async () => {
    const onUnexpected = vi.fn()
    const helix = helixReturning(200, {
      data: [
        { id: '999', created_at: '2020-01-01T00:00:00Z' },
        { id: '1', created_at: '2020-01-01T00:00:00Z' },
        { id: '998', created_at: 'yesterday' },
        { id: '2', created_at: 'yesterday' }
      ]
    })
    const users = await twitchCreatedAt(helix, ['1', '2', '3'], { onUnexpected })
    expect([...users]).toEqual([
      ['1', found('2020-01-01T00:00:00Z')],
      ['2', { kind: 'invalid-date' }]
    ])
    expect(onUnexpected).toHaveBeenCalledTimes(1)
    // The report counts them and names none.
    expect(onUnexpected.mock.calls[0]?.[0]).toContain('2 user(s)')
    expect(onUnexpected.mock.calls[0]?.[0]).not.toMatch(/99[89]/u)
  })

  it('reports nothing when every user returned was asked for', async () => {
    const onUnexpected = vi.fn()
    const helix = helixReturning(200, { data: [{ id: '1', created_at: '2020-01-01T00:00:00Z' }] })
    await twitchCreatedAt(helix, ['1'], { onUnexpected })
    expect(onUnexpected).not.toHaveBeenCalled()
  })

  it('reads an account listed twice alike once, and listed differently as unusable', async () => {
    const first = { id: '1', created_at: '2020-01-01T00:00:00Z' }
    const other = { id: '1', created_at: '2026-12-01T00:00:00Z' }
    const alike = await twitchCreatedAt(helixReturning(200, { data: [first, first] }), ['1'])
    expect(alike.get('1')).toEqual(found('2020-01-01T00:00:00Z'))
    // Whichever entry comes first, and however often the conflict repeats.
    for (const data of [
      [first, other],
      [other, first],
      [first, other, first],
      [other, first, first]
    ]) {
      const users = await twitchCreatedAt(helixReturning(200, { data }), ['1'])
      expect(users.get('1')).toEqual({ kind: 'invalid-date' })
    }
  })
})

describe('twitchCreatedAt — strict creation times', () => {
  // Such an account used to be left out, which read as "not found"; it is now reported as
  // returned with an unusable time.
  it('marks an account whose created_at is not in Helix’s format or is ahead', async () => {
    const now = Date.parse('2026-12-13T20:00:00Z')
    const helix = helixReturning(200, {
      data: [
        { id: '1', created_at: '2099-01-01T00:00:00Z' },
        { id: '2', created_at: '2020-01-01' },
        { id: '3', created_at: 'Wed, 01 Jan 2020 00:00:00 GMT' },
        { id: '4', created_at: '2020-02-30T00:00:00Z' },
        { id: '5', created_at: '2020-01-01T00:00:00.123Z' },
        { id: '6', created_at: 1_577_836_800 },
        { id: '7' }
      ]
    })
    const users = await twitchCreatedAt(helix, ['1', '2', '3', '4', '5', '6', '7'], { now })
    expect([...users]).toEqual([
      ['1', { kind: 'invalid-date' }],
      ['2', { kind: 'invalid-date' }],
      ['3', { kind: 'invalid-date' }],
      ['4', { kind: 'invalid-date' }],
      ['5', found('2020-01-01T00:00:00.123Z')],
      ['6', { kind: 'invalid-date' }],
      ['7', { kind: 'invalid-date' }]
    ])
  })

  // A local clock a little behind Twitch's makes a brand-new account look created "in the future";
  // dropping it would hide exactly the account the flag is for.
  it('keeps an account created moments "ahead" of a slow local clock, as created now', async () => {
    const now = Date.parse('2026-12-13T20:00:00Z')
    const helix = helixReturning(200, {
      data: [
        { id: '1', created_at: '2026-12-13T20:01:30Z' },
        { id: '2', created_at: '2026-12-13T20:05:00Z' },
        { id: '3', created_at: '2026-12-13T20:05:01Z' }
      ]
    })
    expect([...(await twitchCreatedAt(helix, ['1', '2', '3'], { now }))]).toEqual([
      ['1', { kind: 'found', createdAt: now }],
      ['2', { kind: 'found', createdAt: now }],
      ['3', { kind: 'invalid-date' }]
    ])
  })
})
