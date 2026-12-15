import { describe, expect, it } from 'vitest'
import { emoteFromHelix, TwitchEmoteProvider } from '@main/sources/twitch/TwitchEmoteProvider'

const TEMPLATE =
  'https://static-cdn.jtvnw.net/emoticons/v2/{{id}}/{{format}}/{{theme_mode}}/{{scale}}'

describe('emoteFromHelix', () => {
  it('builds a static dark 2x URL', () => {
    const emote = emoteFromHelix(
      {
        id: 'emotesv2_abc',
        name: 'Kappa',
        format: ['static'],
        scale: ['1.0', '2.0', '3.0'],
        theme_mode: ['light', 'dark']
      },
      TEMPLATE
    )
    expect(emote).toEqual({
      code: 'Kappa',
      provider: 'twitch',
      url: 'https://static-cdn.jtvnw.net/emoticons/v2/emotesv2_abc/static/dark/2.0',
      zeroWidth: false,
      animated: false
    })
  })

  it('prefers the animated format and flags it', () => {
    const emote = emoteFromHelix(
      {
        id: 'x',
        name: 'pphop',
        format: ['static', 'animated'],
        scale: ['1.0'],
        theme_mode: ['light']
      },
      TEMPLATE
    )
    expect(emote.url).toBe('https://static-cdn.jtvnw.net/emoticons/v2/x/animated/light/1.0')
    expect(emote.animated).toBe(true)
  })
})

const USER_ID = '41000001'
const GLOBAL_URL = 'https://api.twitch.tv/helix/chat/emotes/global'
const USER_URL = `https://api.twitch.tv/helix/chat/emotes/user?user_id=${USER_ID}`

/** One Helix emote as Get Global Emotes and Get User Emotes list it. */
function helixEmote(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    format: ['static'],
    scale: ['1.0', '2.0', '3.0'],
    theme_mode: ['light', 'dark']
  }
}

/** A Helix answer: 200 with a JSON body, or the given error status. */
function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/** A Helix fetch that answers each URL from `routes`, and 404 for any other. */
function helixFrom(
  routes: Record<string, () => Response | undefined>
): (url: string) => Promise<Response | undefined> {
  return (url) => Promise.resolve((routes[url] ?? (() => answer({}, 404)))())
}

describe('TwitchEmoteProvider.fetchGlobal', () => {
  const provider = new TwitchEmoteProvider()

  it('lists the global emotes', async () => {
    const helix = helixFrom({
      [GLOBAL_URL]: () => answer({ data: [helixEmote('25', 'Kappa')], template: TEMPLATE })
    })
    expect((await provider.fetchGlobal(helix))?.map((emote) => emote.code)).toEqual(['Kappa'])
  })

  it('answers an empty list when Helix lists no global emotes', async () => {
    const helix = helixFrom({ [GLOBAL_URL]: () => answer({ data: [], template: TEMPLATE }) })
    expect(await provider.fetchGlobal(helix)).toEqual([])
  })

  it('answers undefined, not an empty list, when the fetch fails', async () => {
    const refused = helixFrom({ [GLOBAL_URL]: () => answer({ error: 'Server Error' }, 500) })
    const unreachable = helixFrom({ [GLOBAL_URL]: () => undefined })
    expect(await provider.fetchGlobal(refused)).toBeUndefined()
    expect(await provider.fetchGlobal(unreachable)).toBeUndefined()
  })
})

describe('TwitchEmoteProvider.fetchUser', () => {
  const provider = new TwitchEmoteProvider()
  const firstPage = (): Response =>
    answer({
      data: [helixEmote('emotesv2_a1', 'leafHi')],
      template: TEMPLATE,
      pagination: { cursor: 'page2' }
    })

  it('lists every page of the emotes the account can use', async () => {
    const helix = helixFrom({
      [USER_URL]: firstPage,
      [`${USER_URL}&after=page2`]: () =>
        answer({ data: [helixEmote('emotesv2_a2', 'leafBye')], template: TEMPLATE, pagination: {} })
    })
    const fetched = await provider.fetchUser(USER_ID, helix)
    expect(fetched?.emotes.map((emote) => emote.code)).toEqual(['leafHi', 'leafBye'])
    expect(fetched?.complete).toBe(true)
  })

  it('answers a complete empty list when the account has no emotes', async () => {
    const helix = helixFrom({
      [USER_URL]: () => answer({ data: [], template: TEMPLATE, pagination: {} })
    })
    expect(await provider.fetchUser(USER_ID, helix)).toEqual({ emotes: [], complete: true })
  })

  it('answers undefined when the first page fails', async () => {
    const helix = helixFrom({ [USER_URL]: () => answer({ error: 'Forbidden' }, 403) })
    expect(await provider.fetchUser(USER_ID, helix)).toBeUndefined()
  })

  it('answers the pages read so far, marked incomplete, when a later page fails', async () => {
    const helix = helixFrom({
      [USER_URL]: firstPage,
      [`${USER_URL}&after=page2`]: () => answer({ error: 'Server Error' }, 500)
    })
    const fetched = await provider.fetchUser(USER_ID, helix)
    expect(fetched?.emotes.map((emote) => emote.code)).toEqual(['leafHi'])
    expect(fetched?.complete).toBe(false)
  })
})
