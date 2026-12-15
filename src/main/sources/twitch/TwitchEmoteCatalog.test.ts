import { afterEach, describe, expect, it } from 'vitest'
import { EmoteEngine } from '@main/emotes/EmoteEngine'
import { TwitchEmoteCatalog } from '@main/sources/twitch/TwitchEmoteCatalog'
import { TwitchEmoteProvider } from '@main/sources/twitch/TwitchEmoteProvider'

const TEMPLATE =
  'https://static-cdn.jtvnw.net/emoticons/v2/{{id}}/{{format}}/{{theme_mode}}/{{scale}}'
const ROOM = '42000001'
const FIRST_USER = '41000001'
const SECOND_USER = '41000002'
const GLOBAL_URL = 'https://api.twitch.tv/helix/chat/emotes/global'
const userUrl = (userId: string): string =>
  `https://api.twitch.tv/helix/chat/emotes/user?user_id=${userId}`

function helixEmote(id: string, name: string): Record<string, unknown> {
  return { id, name, format: ['static'], scale: ['1.0', '2.0'], theme_mode: ['light', 'dark'] }
}

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

const failed = (): Response => answer({ error: 'Internal Server Error', status: 500 }, 500)
const globals = (...names: string[]): (() => Response) => {
  return () =>
    answer({ data: names.map((name, i) => helixEmote(String(i + 1), name)), template: TEMPLATE })
}
const userPage = (names: string[], cursor?: string): (() => Response) => {
  return () =>
    answer({
      data: names.map((name, i) => helixEmote(`emotesv2_${name}${i}`, name)),
      template: TEMPLATE,
      pagination: cursor === undefined ? {} : { cursor }
    })
}

/**
 * The signed-in Twitch account as the catalogue reads it, answering Helix from `routes` (404 for
 * any other URL); `routes`, the account and the login can be changed between loads.
 */
function account(userId: string): {
  isLoggedIn: boolean
  clientId: string | undefined
  userId: string | undefined
  routes: Record<string, () => Response | undefined>
  helixFetch: (url: string) => Promise<Response | undefined>
} {
  const state = {
    isLoggedIn: true,
    clientId: 'clientid0000000000000000000000' as string | undefined,
    userId: userId as string | undefined,
    routes: {} as Record<string, () => Response | undefined>,
    helixFetch: (url: string): Promise<Response | undefined> =>
      Promise.resolve((state.routes[url] ?? (() => answer({}, 404)))())
  }
  return state
}

const engines: EmoteEngine[] = []
afterEach(() => {
  for (const engine of engines.splice(0)) {
    engine.dispose()
  }
})

function setup(): {
  catalog: TwitchEmoteCatalog
  shown: () => string[]
  imageOf: (code: string) => string | undefined
} {
  const engine = new EmoteEngine()
  engines.push(engine)
  const catalog = new TwitchEmoteCatalog(new TwitchEmoteProvider(), engine)
  const codes = ['Kappa', 'PogU', 'leafHi', 'leafBye', 'barkWave']
  // The image a Twitch chat row renders `code` with, or undefined when it stays text.
  const imageOf = (code: string): string | undefined => {
    const [fragment] = engine.tokenize([{ type: 'text', text: code }], 'twitch', ROOM)
    return fragment?.type === 'emote' ? fragment.url : undefined
  }
  // Which of the codes a Twitch chat row renders as an emote.
  const shown = (): string[] => codes.filter((code) => imageOf(code) !== undefined)
  return { catalog, shown, imageOf }
}

describe('TwitchEmoteCatalog', () => {
  it('shows the global emotes and every page of the account emotes', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: userPage(['leafBye'])
    }
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])
  })

  it('keeps the previous global emotes when the global fetch fails', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.routes[GLOBAL_URL] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi'])
  })

  it("keeps the previous account emotes when the account's fetch fails", async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.routes[userUrl(FIRST_USER)] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi'])
  })

  it('keeps the previous account emotes when a later page of them fails', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: userPage(['leafBye'])
    }
    await catalog.load(auth)

    auth.routes[`${userUrl(FIRST_USER)}&after=p2`] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])
  })

  it('keeps the whole list shown over a later partial load as long as it', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.routes[userUrl(FIRST_USER)] = userPage(['barkWave'], 'p2')
    auth.routes[`${userUrl(FIRST_USER)}&after=p2`] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi'])
  })

  it('shows the pages read when a later page fails on the first load', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi'])
  })

  it('shows more pages when a later load reads further before a page fails', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)

    auth.routes[`${userUrl(FIRST_USER)}&after=p2`] = userPage(['leafBye'], 'p3')
    auth.routes[`${userUrl(FIRST_USER)}&after=p3`] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])
  })

  it('adds a later partial load to the partial list shown, however many emotes it read', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)

    auth.routes[userUrl(FIRST_USER)] = userPage(['barkWave'], 'p2')
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'barkWave'])
  })

  it('keeps an emote shown when a new one moves it onto the page that fails again', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi', 'leafBye'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])

    // The account gains barkWave, which takes leafBye's place on the first page.
    auth.routes[userUrl(FIRST_USER)] = userPage(['leafHi', 'barkWave'], 'p2')
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye', 'barkWave'])
  })

  it('keeps adding partial loads until a whole list replaces them', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)
    auth.routes[userUrl(FIRST_USER)] = userPage(['barkWave'], 'p2')
    await catalog.load(auth)
    auth.routes[userUrl(FIRST_USER)] = userPage(['leafBye'], 'p2')
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye', 'barkWave'])

    auth.routes[userUrl(FIRST_USER)] = userPage(['leafBye'])
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafBye'])
  })

  it('shows the newer image for a code two partial loads both read', async () => {
    const { catalog, shown, imageOf } = setup()
    const auth = account(FIRST_USER)
    const page = (emotes: Array<[id: string, name: string]>): (() => Response) => {
      return () =>
        answer({
          data: emotes.map(([id, name]) => helixEmote(id, name)),
          template: TEMPLATE,
          pagination: { cursor: 'p2' }
        })
    }
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: page([
        ['emotesv2_leafhi_old', 'leafHi'],
        ['emotesv2_leafbye', 'leafBye']
      ]),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)

    auth.routes[userUrl(FIRST_USER)] = page([['emotesv2_leafhi_new', 'leafHi']])
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])
    expect(imageOf('leafHi')).toBe(
      'https://static-cdn.jtvnw.net/emoticons/v2/emotesv2_leafhi_new/static/dark/2.0'
    )
  })

  it('keeps the partial list shown when a later partial load read fewer emotes', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: userPage(['leafBye'], 'p3'),
      [`${userUrl(FIRST_USER)}&after=p3`]: failed
    }
    await catalog.load(auth)

    auth.routes[`${userUrl(FIRST_USER)}&after=p2`] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi', 'leafBye'])
  })

  it("keeps the partial list shown when the account's first page then fails", async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: userPage(['leafHi'], 'p2'),
      [`${userUrl(FIRST_USER)}&after=p2`]: failed
    }
    await catalog.load(auth)

    auth.routes[userUrl(FIRST_USER)] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'leafHi'])
  })

  it("shows the new account's pages read, not the old account's, when a later page fails", async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.userId = SECOND_USER
    auth.routes[userUrl(SECOND_USER)] = userPage(['barkWave'], 'p2')
    auth.routes[`${userUrl(SECOND_USER)}&after=p2`] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa', 'barkWave'])
  })

  it('takes what did load when only the other part fails', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.routes = { [GLOBAL_URL]: globals('PogU'), [userUrl(FIRST_USER)]: failed }
    await catalog.load(auth)
    expect(shown()).toEqual(['PogU', 'leafHi'])
  })

  it('clears the emotes Helix no longer lists', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.routes = { [GLOBAL_URL]: globals(), [userUrl(FIRST_USER)]: userPage([]) }
    await catalog.load(auth)
    expect(shown()).toEqual([])
  })

  it('clears the catalogue on logout', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.isLoggedIn = false
    auth.userId = undefined
    await catalog.load(auth)
    expect(shown()).toEqual([])
  })

  it("never keeps another account's emotes when the new account's fetch fails", async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    auth.routes = { [GLOBAL_URL]: globals('Kappa'), [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    await catalog.load(auth)

    auth.userId = SECOND_USER
    auth.routes[userUrl(SECOND_USER)] = failed
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa'])
  })

  it('shows the global emotes for a login that cannot list its own emotes', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    // A login granted before the app asked for user:read:emotes is refused that list.
    auth.routes = {
      [GLOBAL_URL]: globals('Kappa'),
      [userUrl(FIRST_USER)]: () => answer({ error: 'Unauthorized', status: 401 }, 401)
    }
    await catalog.load(auth)
    expect(shown()).toEqual(['Kappa'])
  })

  it('applies nothing from a load that finishes after a logout', async () => {
    const { catalog, shown } = setup()
    const auth = account(FIRST_USER)
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    auth.routes = { [userUrl(FIRST_USER)]: userPage(['leafHi']) }
    const helixFetch = auth.helixFetch
    auth.helixFetch = async (url) => {
      if (url === GLOBAL_URL) {
        await held
        return globals('Kappa')()
      }
      return helixFetch(url)
    }
    const late = catalog.load(auth)

    auth.isLoggedIn = false
    auth.userId = undefined
    await catalog.load(auth)
    release()
    await late
    expect(shown()).toEqual([])
  })
})
