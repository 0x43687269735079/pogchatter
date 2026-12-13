import { describe, expect, it, type Mock, vi } from 'vitest'
import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'
import { twitchCreatedAt } from '@main/accountAge/twitchUsers'

/** Helix `GET /users` as documented: `data[]` of user objects (only the fields read, plus a few). */
function helixReturning(status: number, body: unknown): Mock<HelixFetch> {
  return vi.fn<HelixFetch>(async () => new Response(JSON.stringify(body), { status }))
}

describe('twitchCreatedAt', () => {
  it('asks for every id in one request and reads each created_at', async () => {
    const helix = helixReturning(200, {
      data: [
        { id: '900000017', login: 'someviewer', created_at: '2019-03-04T05:06:07Z', type: '' },
        { id: '222', login: 'newviewer', created_at: '2026-12-13T19:00:00Z', type: '' }
      ]
    })
    const users = await twitchCreatedAt(
      helix,
      ['900000017', '222', '333'],
      Date.parse('2026-12-13T20:00:00Z')
    )
    expect(helix).toHaveBeenCalledWith(
      'https://api.twitch.tv/helix/users?id=900000017&id=222&id=333'
    )
    expect(users).toEqual([
      { id: '900000017', createdAt: Date.parse('2019-03-04T05:06:07Z') },
      { id: '222', createdAt: Date.parse('2026-12-13T19:00:00Z') }
    ])
  })

  it('ignores entries it did not ask for or cannot read', async () => {
    const helix = helixReturning(200, {
      data: [
        { id: '999', created_at: '2020-01-01T00:00:00Z' },
        { id: '1', created_at: 'yesterday' },
        { id: 2, created_at: '2020-01-01T00:00:00Z' },
        null
      ]
    })
    expect(await twitchCreatedAt(helix, ['1', '2'])).toEqual([])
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
    expect(await twitchCreatedAt(helix, [])).toEqual([])
  })
})

describe('twitchCreatedAt — strict creation times', () => {
  it('leaves out an account whose created_at is not in Helix’s format or is in the future', async () => {
    const now = Date.parse('2026-12-13T20:00:00Z')
    const helix = vi.fn<HelixFetch>(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: '1', created_at: '2099-01-01T00:00:00Z' },
              { id: '2', created_at: '2020-01-01' },
              { id: '3', created_at: 'Wed, 01 Jan 2020 00:00:00 GMT' },
              { id: '4', created_at: '2020-02-30T00:00:00Z' },
              { id: '5', created_at: '2020-01-01T00:00:00.123Z' }
            ]
          }),
          { status: 200 }
        )
    )
    expect(await twitchCreatedAt(helix, ['1', '2', '3', '4', '5'], now)).toEqual([
      { id: '5', createdAt: Date.parse('2020-01-01T00:00:00.123Z') }
    ])
  })

  // A local clock a little behind Twitch's makes a brand-new account look created "in the future";
  // dropping it would hide exactly the account the flag is for.
  it('keeps an account created moments "ahead" of a slow local clock, as created now', async () => {
    const now = Date.parse('2026-12-13T20:00:00Z')
    const helix = helixReturning(200, {
      data: [
        { id: '1', created_at: '2026-12-13T20:01:30Z' },
        { id: '2', created_at: '2026-12-13T20:10:00Z' }
      ]
    })
    expect(await twitchCreatedAt(helix, ['1', '2'], now)).toEqual([{ id: '1', createdAt: now }])
  })
})
