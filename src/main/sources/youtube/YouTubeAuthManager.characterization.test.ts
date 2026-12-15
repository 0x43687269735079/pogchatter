/**
 * `YouTubeAuthManager` session transitions, through public methods only: login, logout, channel
 * switch, startup restore, write recovery (send, moderation, held action), read recovery and its
 * cooldown, the live_chat bootstrap, the sign-in check and the channel-activity panel read.
 *
 * The rules these tests hold the manager to:
 * - The latest login, logout, channel switch or restore owns the session: one that was overtaken
 *   installs nothing, stores nothing and deletes nothing, in whichever order they finish.
 * - A write or read started as one identity never acts, rotates cookies, logs out or returns data
 *   once another identity is current.
 * - A network failure never deletes cookies or ends the login.
 * - A same-identity cookie refresh swaps the client without announcing an identity change.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance
} from 'vitest'

vi.mock('youtubei.js', () => ({
  Innertube: { create: vi.fn() }
}))

import { Innertube } from 'youtubei.js'
import { PanelScheduler } from '@main/accountAge/PanelScheduler'
import type { AuthStore } from '@main/auth/AuthStore'
import { withRequestSignal } from '@main/net/requestSignal'
import { YouTubeAuthManager, type SessionLease } from '@main/sources/youtube/YouTubeAuthManager'

const create = vi.mocked(Innertube.create)

const T0 = 1_800_000_000_000
const COOKIE_A = 'SAPISID=aaa; SID=aaa'
const COOKIE_B = 'SAPISID=bbb; SID=bbb'
const VIDEO = 'Xk3pQ9rT2wZ'
const CHANNEL = 'UCq0w1e2r3t4y5u6i7o8p9aA'
const AUTHOR = 'UCz9x8c7v6b5n4m3l2k1j0hH'
const PAGE_ID = '100000000000000000042'
const SENT = { data: { actions: [{ addChatItemAction: {} }] } }
const PANEL = { data: { panel: 1 } }
const BOOTSTRAP_HTML = '<script>window["ytInitialData"] = {"ok":true};</script>'
const ACCOUNT_MENU = '/account/account_menu'
/**
 * An account-menu answer for a signed-in session. What is established about the real answer is
 * that it holds an `accountName` key when signed in and none otherwise; the nesting here follows
 * the renderer youtubei.js reads that key from (its `ActiveAccountHeader` parser class).
 */
const SIGNED_IN_MENU = {
  data: {
    actions: [
      {
        openPopupAction: {
          popup: {
            multiPageMenuRenderer: {
              header: { activeAccountHeaderRenderer: { accountName: { simpleText: 'Me' } } }
            }
          }
        }
      }
    ]
  }
}
/** An account-menu answer for a session YouTube treats as a signed-out visitor. */
const SIGNED_OUT_MENU = { data: { responseContext: {} } }
const REMOVE_ITEM = {
  menuServiceItemRenderer: {
    text: { runs: [{ text: 'Remove' }] },
    icon: { iconType: 'DELETE' },
    serviceEndpoint: { moderateLiveChatEndpoint: { params: 'remove-params' } }
  }
}
const MENU = {
  data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: { items: [REMOVE_ITEM] } } }
}

class FakeStore {
  readonly #data = new Map<string, unknown>()
  get<T>(key: string): T | undefined {
    return this.#data.get(key) as T | undefined
  }
  set(key: string, value: unknown): void {
    this.#data.set(key, value)
  }
  delete(key: string): void {
    this.#data.delete(key)
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** The error youtubei.js raises for an HTTP failure on an InnerTube request. */
function httpError(status: number, path: string): Error {
  return new Error(
    `Request to https://www.youtube.com/youtubei/v1/${path} failed with status code ${status}`
  )
}

/** A fake account-switcher item exposing only the fields the manager reads. */
function accountItem(name: string, selected: boolean, pageId?: string): unknown {
  return {
    has_channel: true,
    is_selected: selected,
    account_name: { toString: () => name },
    channel_handle: { toString: () => '' },
    account_photo: [],
    endpoint:
      pageId === undefined
        ? { payload: {} }
        : { payload: { supportedTokens: [{ pageIdToken: { pageId } }] } }
  }
}

interface FakeClient {
  session: { logged_in: boolean }
  account: { getInfo: Mock }
  /** Every InnerTube call the manager makes on this client, the account menu included. */
  actions: { execute: Mock }
  /** Answers the account menu; every other path goes to the `execute` given to `fakeClient`. */
  accountMenu: Mock
  getInfo: Mock
}

function signedInMenu(): Mock {
  return vi.fn().mockResolvedValue(SIGNED_IN_MENU)
}

function signedOutMenu(): Mock {
  return vi.fn().mockResolvedValue(SIGNED_OUT_MENU)
}

/** An account menu that cannot be reached, so the session's sign-in stays unknown. */
function unreachableMenu(): Mock {
  return vi.fn().mockRejectedValue(new Error('fetch failed'))
}

/**
 * The answer an unlisted InnerTube path gets: `{ data: {} }`, except `live_chat/moderate`, which
 * answers as every captured success does, with `"success": true` in the body.
 */
function defaultAnswer(path: string): Promise<unknown> {
  return Promise.resolve(
    path === 'live_chat/moderate' ? { data: { actions: [], success: true } } : { data: {} }
  )
}

/**
 * An InnerTube stand-in. `execute` answers every InnerTube call except the account menu, which
 * `accountMenu` answers: as a signed-in session unless told otherwise.
 */
function fakeClient(
  execute: Mock = vi.fn(defaultAnswer),
  accounts: unknown[] = [],
  accountMenu: Mock = signedInMenu()
): FakeClient {
  return {
    session: { logged_in: true },
    account: { getInfo: vi.fn().mockResolvedValue(accounts) },
    actions: {
      execute: vi.fn((path: string, args?: unknown) =>
        path === ACCOUNT_MENU ? accountMenu() : execute(path, args)
      )
    },
    accountMenu,
    getInfo: vi.fn().mockResolvedValue({ livechat: {}, basic_info: { channel_id: CHANNEL } })
  }
}

/** A client whose every request is refused with `status` and that YouTube reports signed out. */
function staleClient(status = 401): FakeClient {
  return fakeClient(vi.fn().mockRejectedValue(httpError(status, 'request')), [], signedOutMenu())
}

/** An `execute` that answers by InnerTube path; unlisted paths get {@link defaultAnswer}. */
function routed(routes: Record<string, () => Promise<unknown>>): Mock {
  return vi.fn((path: string) => {
    const route = routes[path]
    return route === undefined ? defaultAnswer(path) : route()
  })
}

/** Queue the client the next `Innertube.create` resolves to. */
function queueClient(client: FakeClient): FakeClient {
  create.mockResolvedValueOnce(client as never)
  return client
}

/** Make the next `Innertube.create` wait until the returned deferred settles. */
function holdCreate(): Deferred<FakeClient> {
  const held = deferred<FakeClient>()
  create.mockImplementationOnce(() => held.promise as never)
  return held
}

/** The cookie string the n-th `Innertube.create` call was built from. */
function createdCookie(index: number): string | undefined {
  return (create.mock.calls[index]?.[0] as { cookie?: string } | undefined)?.cookie
}

/** The fetch the manager handed to the n-th `Innertube.create` call. */
function createdFetch(index: number): typeof fetch {
  const options = create.mock.calls[index]?.[0] as { fetch: typeof fetch } | undefined
  if (options === undefined) {
    throw new Error(`Innertube.create was not called ${index + 1} time(s)`)
  }
  return options.fetch
}

interface Network {
  /** Every URL fetched, in order. */
  urls: string[]
  /** The Cookie header of each RotateCookies POST (one entry per rotation). */
  rotations: Array<string | null>
  liveChatHits: () => number
}

/** How the RotateCookiesPage request ends: an HTTP status, or no answer at all. */
type RotatePage = number | 'network-failure'

/** Stub the global fetch behind `proxiedFetch`: the rotation endpoints and the live_chat page. */
function stubNetwork(
  options: {
    liveChat?: (hit: number) => Response | Promise<Response>
    rotatePage?: RotatePage
  } = {}
): Network {
  const network: Network = { urls: [], rotations: [], liveChatHits: () => hits }
  let hits = 0
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    network.urls.push(input)
    if (input.includes('RotateCookiesPage')) {
      const outcome = options.rotatePage ?? 200
      return outcome === 'network-failure'
        ? Promise.reject(new Error('fetch failed'))
        : Promise.resolve(new Response("init('-1', 0.0)", { status: outcome }))
    }
    if (input === 'https://accounts.youtube.com/RotateCookies') {
      network.rotations.push(new Headers(init?.headers).get('cookie'))
      return Promise.resolve(new Response('', { status: 200 }))
    }
    if (input.includes('/live_chat?') && options.liveChat !== undefined) {
      hits += 1
      return Promise.resolve(options.liveChat(hits))
    }
    return Promise.resolve(new Response('', { status: 200 }))
  })
  return network
}

/** A network whose RotateCookies answer sets a rotated `SID` cookie. */
function stubRotatingNetwork(): void {
  vi.stubGlobal('fetch', (input: string) => {
    const rotated = input === 'https://accounts.youtube.com/RotateCookies'
    const response = new Response(rotated ? '' : "init('-1', 0.0)", {
      headers: rotated ? { 'Set-Cookie': 'SID=rotated; Path=/; Secure' } : {}
    })
    Object.defineProperty(response, 'url', { value: 'https://www.youtube.com/rotated' })
    return Promise.resolve(response)
  })
}

/**
 * A network where the rotation does not go through: the token page answers, and sets a cookie,
 * but the RotateCookies request itself answers 500.
 */
function stubHalfRotation(): void {
  vi.stubGlobal('fetch', (input: string) => {
    const page = input.includes('RotateCookiesPage')
    const response = new Response(page ? "init('-1', 0.0)" : '', {
      status: page ? 200 : 500,
      headers: page ? { 'Set-Cookie': 'SID=half; Path=/; Secure' } : {}
    })
    Object.defineProperty(response, 'url', { value: 'https://www.youtube.com/rotate' })
    return Promise.resolve(response)
  })
}

/**
 * A network where each listed URL path answers 200 with that `Set-Cookie`, from its own YouTube
 * URL; the rotation token page answers with its token. Returns the Cookie header of every request,
 * in order. `gate`, when given, holds the answer to that path until it settles.
 */
function stubCookieTraffic(
  setCookie: Record<string, string>,
  gate?: { path: string; until: Promise<void> }
): Array<string | null> {
  const sent: Array<string | null> = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get('cookie'))
    const path = new URL(input).pathname
    if (gate?.path === path) {
      await gate.until
    }
    const cookie = setCookie[path]
    const response = new Response(
      path === '/RotateCookiesPage' ? "init('-1', 0.0)" : '',
      cookie === undefined ? {} : { headers: { 'Set-Cookie': cookie } }
    )
    Object.defineProperty(response, 'url', { value: input })
    return response
  })
  return sent
}

/** An account menu that goes out through `fetch` (so its `Set-Cookie` lands), then answers. */
function menuThroughFetch(fetch: () => typeof globalThis.fetch, answer: () => unknown): Mock {
  return vi.fn(async () => {
    await fetch()('https://www.youtube.com/youtubei/v1/account/account_menu')
    return answer()
  })
}

interface Harness {
  manager: YouTubeAuthManager
  /** The manager's identity-change listener. */
  onIdentityChange: Mock
  store: FakeStore
}

function harness(store = new FakeStore()): Harness {
  const onIdentityChange = vi.fn()
  const manager = new YouTubeAuthManager(
    store as unknown as AuthStore,
    'UA',
    () => undefined,
    onIdentityChange
  )
  return { manager, onIdentityChange, store }
}

/**
 * Paste `cookie` so that `client` becomes the session. A login is accepted only for a session
 * YouTube confirms as signed in, so the client's account menu says so for that one question,
 * whatever it answers afterwards; its call record then starts empty.
 */
async function logIn(
  manager: YouTubeAuthManager,
  client: FakeClient,
  cookie: string
): Promise<FakeClient> {
  client.accountMenu.mockResolvedValueOnce(SIGNED_IN_MENU)
  queueClient(client)
  await manager.setCookies(cookie)
  client.accountMenu.mockClear()
  client.actions.execute.mockClear()
  return client
}

/** A manager signed in with `client`; the listener is cleared after the login's own call. */
async function loggedIn(client: FakeClient = fakeClient(), cookie = COOKIE_A): Promise<Harness> {
  const h = harness()
  await logIn(h.manager, client, cookie)
  h.onIdentityChange.mockClear()
  return h
}

function leaseOf(manager: YouTubeAuthManager): SessionLease {
  const lease = manager.currentLease()
  if (lease === undefined) {
    throw new Error('expected a session')
  }
  return lease
}

let now: MockInstance<() => number>

function setNow(offsetMs: number): void {
  now.mockReturnValue(T0 + offsetMs)
}

beforeEach(() => {
  create.mockReset()
  vi.stubEnv('PROXY_URL', '')
  now = vi.spyOn(Date, 'now').mockReturnValue(T0)
})

afterEach(() => {
  now.mockRestore()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('characterization: login (setCookies)', () => {
  it('installs, persists and announces once on a valid paste', async () => {
    const { manager, onIdentityChange, store } = harness()
    queueClient(
      fakeClient(undefined, [accountItem('Me', true), accountItem('Brand', false, PAGE_ID)])
    )

    await manager.setCookies(COOKIE_A)

    expect(manager.isLoggedIn).toBe(true)
    expect(manager.phase).toBe('logged-in')
    expect(manager.getSelectedId()).toBe('default')
    expect(manager.getChannels().map((channel) => channel.id)).toEqual(['default', PAGE_ID])
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('keeps the previous session, stored cookies and readers when a new paste fails', async () => {
    const first = fakeClient()
    const { manager, onIdentityChange, store } = await loggedIn(first)
    const epoch = manager.identityEpoch
    create.mockResolvedValueOnce({ session: { logged_in: false } } as never)

    await expect(manager.setCookies(COOKIE_B)).rejects.toThrow(/not signed in/)

    expect(manager.readerInnertube()).toBe(first)
    expect(manager.identityEpoch).toBe(epoch)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('carries the stored brand-channel selection over to a new paste that offers it', async () => {
    const accounts = [accountItem('Me', true), accountItem('Brand', false, PAGE_ID)]
    const { manager, store } = await loggedIn(fakeClient(undefined, accounts))
    queueClient(fakeClient())
    await manager.selectChannel(PAGE_ID)

    queueClient(fakeClient(undefined, accounts))
    const delegated = queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    expect(manager.getSelectedId()).toBe(PAGE_ID)
    expect(manager.readerInnertube()).toBe(delegated)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B, channelId: PAGE_ID })
  })

  it.each([
    ['reports signed out', signedOutMenu, /not signed in/],
    ['cannot be reached', () => vi.fn().mockRejectedValue(new Error('fetch failed')), /try again/],
    [
      'answers 403',
      () => vi.fn().mockRejectedValue(httpError(403, 'account/account_menu')),
      /try again/
    ]
  ])('refuses a paste whose account menu %s, storing nothing', async (_label, menu, message) => {
    // Was: any cookies the library called logged in were accepted, dead ones included. YouTube's
    // own answer now decides.
    const { manager, onIdentityChange, store } = harness()
    queueClient(fakeClient(undefined, [], menu()))

    await expect(manager.setCookies(COOKIE_A)).rejects.toThrow(message)

    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it.each([
    ['reports signed out', signedOutMenu],
    ['cannot be reached', () => vi.fn().mockRejectedValue(new Error('fetch failed'))]
  ])('keeps the previous session when the new account menu %s', async (_label, menu) => {
    const first = fakeClient()
    const { manager, onIdentityChange, store } = await loggedIn(first)
    const before = leaseOf(manager)
    queueClient(fakeClient(undefined, [], menu()))

    await expect(manager.setCookies(COOKIE_B)).rejects.toThrow()

    expect(manager.readerInnertube()).toBe(first)
    expect(leaseOf(manager)).toEqual(before)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('installs nothing from a paste overtaken while its sign-in was confirmed', async () => {
    const answer = deferred<unknown>()
    const { manager, onIdentityChange, store } = harness()
    const pasted = queueClient(
      fakeClient(
        undefined,
        [],
        vi.fn(() => answer.promise)
      )
    )
    const login = manager.setCookies(COOKIE_A)
    await vi.waitFor(() => expect(pasted.accountMenu).toHaveBeenCalledTimes(1))

    manager.logout()
    answer.resolve(SIGNED_IN_MENU)

    await expect(login).rejects.toThrow(/login changed/)
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('installs nothing from a paste that finishes after a logout issued meanwhile', async () => {
    // Was: the paste installed and stored its session after the logout. The logout is the later
    // request, so it owns the outcome.
    const { manager, onIdentityChange, store } = harness()
    const held = holdCreate()
    const login = manager.setCookies(COOKIE_A)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))

    manager.logout()
    held.resolve(fakeClient())

    await expect(login).rejects.toThrow(/login changed/)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the later paste finishes first', 'later-first'],
    ['the earlier paste finishes first', 'earlier-first']
  ])('installs the later of two overlapping pastes when %s', async (_label, order) => {
    // Was: whichever paste finished last won. The later paste is the later request, so it wins in
    // either order and the earlier one reports that it was overtaken.
    const { manager, onIdentityChange, store } = harness()
    const earlier = holdCreate()
    const pasteA = manager.setCookies(COOKIE_A)
    const later = holdCreate()
    const pasteB = manager.setCookies(COOKIE_B)
    const overtaken = expect(pasteA).rejects.toThrow(/login changed/)
    const clientB = fakeClient()

    if (order === 'later-first') {
      later.resolve(clientB)
      await pasteB
      earlier.resolve(fakeClient())
    } else {
      earlier.resolve(fakeClient())
      await overtaken
      later.resolve(clientB)
      await pasteB
    }
    await overtaken

    expect(manager.readerInnertube()).toBe(clientB)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })
})

describe('characterization: logout', () => {
  it('drops the session, channels, selection and stored cookies, and announces once', async () => {
    const { manager, onIdentityChange, store } = await loggedIn(
      fakeClient(undefined, [accountItem('Me', true)])
    )
    const epoch = manager.identityEpoch

    manager.logout()

    expect(manager.isLoggedIn).toBe(false)
    expect(manager.readerInnertube()).toBeUndefined()
    expect(manager.clientForEpoch(epoch)).toBeUndefined()
    expect(manager.currentLease()).toBeUndefined()
    expect(manager.getChannels()).toEqual([])
    expect(manager.getSelectedId()).toBeUndefined()
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('announces even when there was no session', () => {
    const { manager, onIdentityChange } = harness()

    manager.logout()

    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })
})

describe('characterization: channel switch', () => {
  const ACCOUNTS = [accountItem('Me', true), accountItem('Brand', false, PAGE_ID)]

  it('installs the delegated client, persists the choice and announces once', async () => {
    const { manager, onIdentityChange, store } = await loggedIn(fakeClient(undefined, ACCOUNTS))
    const before = leaseOf(manager)
    const delegated = queueClient(fakeClient())

    await manager.selectChannel(PAGE_ID)

    expect(manager.getSelectedId()).toBe(PAGE_ID)
    expect(manager.readerInnertube()).toBe(delegated)
    expect(manager.clientForEpoch(before.identityEpoch)).toBeUndefined()
    expect(leaseOf(manager)).toEqual({
      identityEpoch: before.identityEpoch + 1,
      clientGen: before.clientGen + 1,
      selectedId: PAGE_ID
    })
    expect(create.mock.calls.at(-1)?.[0]).toMatchObject({ on_behalf_of_user: PAGE_ID })
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A, channelId: PAGE_ID })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the channel is already selected', async () => {
    const { manager, onIdentityChange } = await loggedIn(fakeClient(undefined, ACCOUNTS))

    await manager.selectChannel('default')

    expect(create).toHaveBeenCalledTimes(1)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('keeps the previous selection and client when the delegated build fails', async () => {
    const base = fakeClient(undefined, ACCOUNTS)
    const { manager, onIdentityChange, store } = await loggedIn(base)
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await expect(manager.selectChannel(PAGE_ID)).rejects.toThrow('fetch failed')

    expect(manager.getSelectedId()).toBe('default')
    expect(manager.readerInnertube()).toBe(base)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('refuses without a session', async () => {
    await expect(harness().manager.selectChannel(PAGE_ID)).rejects.toThrow(/Log in to YouTube/)
  })

  it('leaves a recovery in flight alone when the switch fails', async () => {
    stubNetwork()
    const stale = fakeClient(
      vi.fn().mockRejectedValue(httpError(401, 'request')),
      ACCOUNTS,
      signedOutMenu()
    )
    const { manager } = await loggedIn(stale)
    const rebuild = holdCreate()
    const read = manager.getMessageActions('menu-token')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    create.mockRejectedValueOnce(new Error('fetch failed'))
    await expect(manager.selectChannel(PAGE_ID)).rejects.toThrow('fetch failed')

    const rebuilt = fakeClient(vi.fn().mockResolvedValue(MENU))
    rebuild.resolve(rebuilt)

    await expect(read).resolves.toMatchObject([{ id: 'DELETE' }])
    expect(manager.readerInnertube()).toBe(rebuilt)
    expect(manager.getSelectedId()).toBe('default')
  })

  it('leaves a paste in flight alone when the switch fails', async () => {
    const { manager, store } = await loggedIn(fakeClient(undefined, ACCOUNTS))
    const paste = holdCreate()
    const pasting = manager.setCookies(COOKIE_B)
    create.mockRejectedValueOnce(new Error('fetch failed'))
    await expect(manager.selectChannel(PAGE_ID)).rejects.toThrow('fetch failed')

    const pasted = fakeClient()
    paste.resolve(pasted)
    await pasting

    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('gives way to a paste that started while the switch was building', async () => {
    const { manager, store } = await loggedIn(fakeClient(undefined, ACCOUNTS))
    const delegated = holdCreate()
    const switching = manager.selectChannel(PAGE_ID)
    const overtaken = expect(switching).rejects.toThrow(/login changed/)
    const paste = holdCreate()
    const pasting = manager.setCookies(COOKIE_B)

    delegated.resolve(fakeClient())
    await overtaken
    expect(manager.getSelectedId()).toBe('default')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })

    const pasted = fakeClient()
    paste.resolve(pasted)
    await pasting
    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it.each([
    ['the later switch finishes first', 'later-first'],
    ['the earlier switch finishes first', 'earlier-first']
  ])('installs the later of two overlapping switches when %s', async (_label, order) => {
    const OTHER_PAGE = '100000000000000000077'
    const accounts = [...ACCOUNTS, accountItem('Other', false, OTHER_PAGE)]
    const { manager, onIdentityChange, store } = await loggedIn(fakeClient(undefined, accounts))
    const earlier = holdCreate()
    const first = manager.selectChannel(PAGE_ID)
    const overtaken = expect(first).rejects.toThrow(/login changed/)
    const later = holdCreate()
    const second = manager.selectChannel(OTHER_PAGE)
    const delegated = fakeClient()

    if (order === 'later-first') {
      later.resolve(delegated)
      await second
      earlier.resolve(fakeClient())
    } else {
      earlier.resolve(fakeClient())
      await overtaken
      later.resolve(delegated)
      await second
    }
    await overtaken

    expect(manager.getSelectedId()).toBe(OTHER_PAGE)
    expect(manager.readerInnertube()).toBe(delegated)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A, channelId: OTHER_PAGE })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('installs and stores nothing when a logout lands while the switch is validating', async () => {
    // Was: the switch re-installed a session with no channels and stored an empty cookie after
    // the logout. The logout is the later request, so the switch is dropped.
    const { manager, onIdentityChange, store } = await loggedIn(fakeClient(undefined, ACCOUNTS))
    const held = holdCreate()
    const switching = manager.selectChannel(PAGE_ID)

    manager.logout()
    held.resolve(fakeClient())

    await expect(switching).rejects.toThrow(/login changed/)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.getSelectedId()).toBeUndefined()
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('keeps a new paste when an earlier switch finishes after it', async () => {
    const { manager, store } = await loggedIn(fakeClient(undefined, ACCOUNTS))
    const held = holdCreate()
    const switching = manager.selectChannel(PAGE_ID)
    const overtaken = expect(switching).rejects.toThrow(/login changed/)
    const pasted = queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    held.resolve(fakeClient())
    await overtaken

    expect(manager.readerInnertube()).toBe(pasted)
    expect(manager.getSelectedId()).toBe('default')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('drops a switch that finishes after a cookie refresh replaced its client', async () => {
    stubNetwork()
    const { manager, store } = await loggedIn(
      fakeClient(vi.fn().mockRejectedValue(httpError(401, 'request')), ACCOUNTS, signedOutMenu())
    )
    const held = holdCreate()
    const switching = manager.selectChannel(PAGE_ID)
    const overtaken = expect(switching).rejects.toThrow(/login changed/)
    const refreshed = queueClient(fakeClient(vi.fn().mockResolvedValue(MENU)))
    await expect(manager.getMessageActions('menu-token')).resolves.toMatchObject([{ id: 'DELETE' }])

    held.resolve(fakeClient())
    await overtaken

    expect(manager.readerInnertube()).toBe(refreshed)
    expect(manager.getSelectedId()).toBe('default')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })
})

describe('characterization: startup restore (init)', () => {
  function storedCookies(): FakeStore {
    const store = new FakeStore()
    store.set('youtube', { cookie: COOKIE_A })
    return store
  }

  it('does nothing without stored cookies', async () => {
    const { manager, onIdentityChange } = harness()

    await manager.init()

    expect(create).not.toHaveBeenCalled()
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('installs the stored session and announces it once, without rewriting the store', async () => {
    // Was: a restore installed its session without telling anyone, so chats opened meanwhile kept
    // the signed-out reader. The end of a restore is now an identity change like a login.
    const store = storedCookies()
    const set = vi.spyOn(store, 'set')
    const { manager, onIdentityChange } = harness(store)
    const epoch = manager.identityEpoch
    queueClient(fakeClient())

    await manager.init()

    expect(manager.isLoggedIn).toBe(true)
    expect(manager.phase).toBe('logged-in')
    expect(manager.identityEpoch).toBe(epoch + 1)
    expect(set).not.toHaveBeenCalled()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('reports the restoring phase, with no session yet, during the restore', async () => {
    // Was: indistinguishable from signed out. The phase now says the answer is still coming.
    const { manager } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()

    expect(manager.phase).toBe('restoring')
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.currentLease()).toBeUndefined()
    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'logged-out'
    })
    await expect(manager.sendMessage(VIDEO, CHANNEL, 'hi')).rejects.toThrow(/Log in to YouTube/)

    held.resolve(fakeClient())
    await restoring
    expect(manager.phase).toBe('logged-in')
    expect(manager.isLoggedIn).toBe(true)
  })

  it('rotates once on a refused channel list; keeps the cookies if refused again', async () => {
    // Was: silent, and the cookies were deleted. YouTube has just confirmed the session signed
    // in, so a refused channel list does not show the cookies dead; and the end of a restore is
    // announced, also when it ends signed out.
    const network = stubNetwork()
    const store = storedCookies()
    const { manager, onIdentityChange } = harness(store)
    const refused = fakeClient()
    refused.account.getInfo.mockRejectedValue(httpError(401, 'account/accounts_list'))
    create.mockResolvedValue(refused as never)

    await manager.init()

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('stores the rotated cookies, and the channel choice, of a restore that rotated', async () => {
    stubRotatingNetwork()
    const store = new FakeStore()
    store.set('youtube', { cookie: COOKIE_A, channelId: PAGE_ID })
    const { manager } = harness(store)
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    // The channel list fails for a passing reason, so the session comes up on the default
    // identity: the stored choice must survive the write all the same.
    const restored = queueClient(fakeClient())
    restored.account.getInfo.mockRejectedValue(new Error('fetch failed'))

    await manager.init()

    expect(manager.readerInnertube()).toBe(restored)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated', channelId: PAGE_ID })
  })

  it.each<[string, () => unknown, boolean]>([
    ['the session comes up', () => SIGNED_IN_MENU, true],
    ['the sign-in cannot be confirmed', () => Promise.reject(httpError(500, 'menu')), false]
  ])(
    'stores a cookie YouTube refreshed while the stored session was checked, when %s',
    async (_label, answer, loggedIn) => {
      stubCookieTraffic({
        '/youtubei/v1/account/account_menu': '__Secure-1PSIDTS=fresh; Path=/; Secure'
      })
      const store = new FakeStore()
      store.set('youtube', { cookie: COOKIE_A, channelId: PAGE_ID })
      const { manager } = harness(store)
      queueClient(
        fakeClient(
          undefined,
          [],
          menuThroughFetch(() => createdFetch(0), answer)
        )
      )

      await manager.init()

      expect(manager.isLoggedIn).toBe(loggedIn)
      expect(store.get('youtube')).toEqual({
        cookie: 'SAPISID=aaa; SID=aaa; __Secure-1PSIDTS=fresh',
        channelId: PAGE_ID
      })
    }
  )

  it.each<[string, () => void]>([
    ['cannot be confirmed', () => queueClient(fakeClient(undefined, [], unreachableMenu()))],
    ['cannot be built', () => create.mockRejectedValueOnce(new Error('fetch failed'))],
    [
      'has its channel list refused',
      () => {
        const refused = queueClient(fakeClient())
        refused.account.getInfo.mockRejectedValue(httpError(403, 'account/accounts_list'))
      }
    ]
  ])('stores the rotated cookies when the session rebuilt from them %s', async (_label, second) => {
    stubRotatingNetwork()
    const store = new FakeStore()
    store.set('youtube', { cookie: COOKIE_A, channelId: PAGE_ID })
    const { manager } = harness(store)
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    second()

    await manager.init()

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated', channelId: PAGE_ID })
  })

  it('stores what a rotation that did not go through set, with the session it restored', async () => {
    // Was: such cookies were left out of the store though the restored session sends them. The
    // stored cookies are now the restored session's own, as YouTube set them.
    stubHalfRotation()
    const store = storedCookies()
    const { manager } = harness(store)
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    const restored = queueClient(fakeClient())

    await manager.init()

    expect(manager.readerInnertube()).toBe(restored)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=half' })
  })

  it('deletes rotated cookies that YouTube still reports signed out', async () => {
    stubRotatingNetwork()
    const store = storedCookies()
    const { manager } = harness(store)
    create.mockImplementation(
      () => Promise.resolve(fakeClient(undefined, [], signedOutMenu())) as never
    )

    await manager.init()

    expect(store.get('youtube')).toBeUndefined()
  })

  it('writes no rotated cookies for a restore that a paste overtook', async () => {
    stubRotatingNetwork()
    const { manager, store } = harness(storedCookies())
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    const rebuild = holdCreate()
    const restoring = manager.init()
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    const paste = holdCreate()
    const pasting = manager.setCookies(COOKIE_B)
    const refused = expect(pasting).rejects.toThrow('fetch failed')

    rebuild.resolve(fakeClient())
    await restoring
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })

    paste.reject(new Error('fetch failed'))
    await refused
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it.each<[string, RotatePage]>([
    ['cannot be reached', 'network-failure'],
    ['answers 500', 500]
  ])('keeps the cookies when the rotation endpoint %s', async (_label, rotatePage) => {
    const network = stubNetwork({ rotatePage })
    const store = storedCookies()
    const { manager } = harness(store)
    const dead = fakeClient()
    dead.account.getInfo.mockRejectedValue(httpError(401, 'account/accounts_list'))
    create.mockResolvedValue(dead as never)

    await manager.init()

    expect(network.rotations).toHaveLength(0)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it('rotates once for cookies reported signed out, then deletes them', async () => {
    // Was: cookies the library called logged in were installed even when dead.
    const network = stubNetwork()
    const store = storedCookies()
    const { manager, onIdentityChange } = harness(store)
    create.mockImplementation(
      () => Promise.resolve(fakeClient(undefined, [], signedOutMenu())) as never
    )

    await manager.init()

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('restores cookies that YouTube reports signed in once they are rotated', async () => {
    const network = stubNetwork()
    const store = storedCookies()
    const { manager } = harness(store)
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    const rotated = queueClient(fakeClient())

    await manager.init()

    expect(network.rotations).toHaveLength(1)
    expect(manager.readerInnertube()).toBe(rotated)
    expect(manager.phase).toBe('logged-in')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it.each<[string, () => void]>([
    ['cannot be confirmed', () => queueClient(fakeClient(undefined, [], unreachableMenu()))],
    ['cannot be built', () => create.mockRejectedValueOnce(new Error('fetch failed'))]
  ])('keeps the cookies when the session rebuilt after the rotation %s', async (_label, second) => {
    const network = stubNetwork()
    const store = storedCookies()
    const { manager } = harness(store)
    queueClient(fakeClient(undefined, [], signedOutMenu()))
    second()

    await manager.init()

    expect(network.rotations).toHaveLength(1)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it('keeps cookies reported signed out when the rotation endpoint cannot be reached', async () => {
    stubNetwork({ rotatePage: 'network-failure' })
    const store = storedCookies()
    const { manager } = harness(store)
    create.mockImplementation(
      () => Promise.resolve(fakeClient(undefined, [], signedOutMenu())) as never
    )

    await manager.init()

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it.each([
    ['cannot be reached', () => Promise.reject(new Error('fetch failed'))],
    ['answers 500', () => Promise.reject(httpError(500, 'account/account_menu'))],
    ['answers 403', () => Promise.reject(httpError(403, 'account/account_menu'))]
  ])('keeps the cookies, signed out, when the account menu %s', async (_label, answer) => {
    const network = stubNetwork()
    const store = storedCookies()
    const { manager, onIdentityChange } = harness(store)
    queueClient(fakeClient(undefined, [], vi.fn(answer)))

    await manager.init()

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(1)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('deletes cookies that build a signed-out session, without rotating', async () => {
    const network = stubNetwork()
    const store = storedCookies()
    const { manager } = harness(store)
    create.mockResolvedValue({ session: { logged_in: false } } as never)

    await manager.init()

    expect(network.rotations).toHaveLength(0)
    expect(store.get('youtube')).toBeUndefined()
  })

  it('keeps the cookies after a transport failure, without rotating', async () => {
    const network = stubNetwork()
    const store = storedCookies()
    const { manager, onIdentityChange } = harness(store)
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await manager.init()

    expect(network.rotations).toHaveLength(0)
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('discards a restore that succeeds after a fresh paste', async () => {
    const { manager, onIdentityChange, store } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()
    const pasted = queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    held.resolve(fakeClient())
    await restoring

    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('does not rotate the stored cookies for a restore that a paste overtook', async () => {
    const network = stubNetwork()
    const { manager, store } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()
    queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)
    const stale = fakeClient()
    stale.account.getInfo.mockRejectedValue(httpError(401, 'account/accounts_list'))

    held.resolve(stale)
    await restoring

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(2)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('discards a restore that fails after a fresh paste, keeping the pasted cookies', async () => {
    stubNetwork()
    const { manager, store } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()
    const pasted = queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    held.resolve({ session: { logged_in: false } } as never)
    await restoring

    expect(manager.readerInnertube()).toBe(pasted)
    expect(manager.phase).toBe('logged-in')
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('installs nothing from a restore that finishes after a logout', async () => {
    const { manager, onIdentityChange, store } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()

    manager.logout()
    held.resolve(fakeClient())
    await restoring

    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('ends the restoring phase signed out when a paste that overtook it fails', async () => {
    const { manager, onIdentityChange, store } = harness(storedCookies())
    const held = holdCreate()
    const restoring = manager.init()
    create.mockResolvedValueOnce({ session: { logged_in: false } } as never)

    await expect(manager.setCookies(COOKIE_B)).rejects.toThrow(/not signed in/)
    held.resolve(fakeClient())
    await restoring

    expect(manager.phase).toBe('logged-out')
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })
})

describe('characterization: write recovery (send)', () => {
  it.each([
    [401, 'without asking the account menu', signedInMenu, 0],
    [403, 'once the account menu reports it signed out', signedOutMenu, 1]
  ])(
    'replays a send rejected with %i on a rebuilt client, %s',
    async (status, _how, menu, asked) => {
      // Was: the rebuild was announced like a login. The identity is the same, so the client is
      // swapped under the same epoch and nothing is announced. Was also: a 403 recovered without
      // asking; a 403 also refuses a signed-in account, so only a signed-out session recovers.
      const network = stubNetwork()
      const rejected = fakeClient(
        vi.fn().mockRejectedValue(httpError(status, 'send_message')),
        [],
        menu()
      )
      const { manager, onIdentityChange, store } = await loggedIn(rejected)
      const before = leaseOf(manager)
      const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(SENT)))

      await manager.sendMessage(VIDEO, CHANNEL, 'hello')

      expect(rejected.accountMenu).toHaveBeenCalledTimes(asked)
      expect(network.rotations).toEqual([expect.stringContaining('SID=aaa')])
      expect(createdCookie(1)).toBe(COOKIE_A)
      expect(rebuilt.accountMenu).toHaveBeenCalledTimes(1)
      expect(rebuilt.actions.execute).toHaveBeenCalledWith(
        '/live_chat/send_message',
        expect.objectContaining({ parse: false })
      )
      expect(manager.readerInnertube()).toBe(rebuilt)
      expect(manager.clientForEpoch(before.identityEpoch)).toBe(rebuilt)
      expect(leaseOf(manager)).toEqual({ ...before, clientGen: before.clientGen + 1 })
      expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
      expect(onIdentityChange).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['a network failure', new Error('fetch failed')],
    ['a 5xx', httpError(500, 'send_message')]
  ])('reports %s as delivery unknown, without retrying or rotating', async (_label, error) => {
    // Was: the raw error. The message may have been posted, so the caller is told delivery is
    // unknown; it is still never sent again.
    const network = stubNetwork()
    const execute = vi.fn().mockRejectedValue(error)
    const { manager, onIdentityChange } = await loggedIn(fakeClient(execute))

    const failure = await manager.sendMessage(VIDEO, CHANNEL, 'hello').catch((e: unknown) => e)

    expect(failure).toMatchObject({ name: 'DeliveryUnknownError', cause: error })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(network.rotations).toHaveLength(0)
    expect(create).toHaveBeenCalledTimes(1)
    expect(manager.isLoggedIn).toBe(true)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('passes a 4xx other than 401/403 through unchanged, without retrying', async () => {
    const error = httpError(400, 'send_message')
    const execute = vi.fn().mockRejectedValue(error)
    const { manager } = await loggedIn(fakeClient(execute))

    await expect(manager.sendMessage(VIDEO, CHANNEL, 'hello')).rejects.toBe(error)

    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('stays logged in and keeps the cookies when the rebuild fails on the network', async () => {
    // Was: logged out and deleted the cookies. A network failure says nothing about the session.
    stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, onIdentityChange, store } = await loggedIn(rejected)
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await expect(manager.sendMessage(VIDEO, CHANNEL, 'hello')).rejects.toThrow(
      /could not be refreshed/
    )

    expect(manager.isLoggedIn).toBe(true)
    expect(manager.readerInnertube()).toBe(rejected)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('stays logged in when the replay on a confirmed session is rejected again', async () => {
    // Was: logged out and deleted the cookies. YouTube just confirmed the rebuilt session is
    // signed in, so a second refusal is about the write, not the login.
    stubNetwork()
    const rejecting = (): FakeClient =>
      fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, store } = await loggedIn(rejecting())
    const rebuilt = queueClient(rejecting())

    await expect(manager.sendMessage(VIDEO, CHANNEL, 'hello')).rejects.toThrow(
      /could not be refreshed/
    )

    expect(manager.readerInnertube()).toBe(rebuilt)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it('logs out and deletes the cookies when the rotated session is signed out', async () => {
    stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, onIdentityChange, store } = await loggedIn(rejected)
    const epoch = manager.identityEpoch
    const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(SENT), [], signedOutMenu()))

    await expect(manager.sendMessage(VIDEO, CHANNEL, 'hello')).rejects.toThrow(/session expired/)

    expect(rebuilt.actions.execute).not.toHaveBeenCalledWith(
      '/live_chat/send_message',
      expect.anything()
    )
    expect(manager.isLoggedIn).toBe(false)
    expect(manager.phase).toBe('logged-out')
    expect(manager.identityEpoch).toBe(epoch + 1)
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('runs one rotation and one rebuild for two sends that fail together', async () => {
    // Was: each failing send rotated and rebuilt for itself. Every caller shares one recovery.
    const network = stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, onIdentityChange } = await loggedIn(rejected)
    const sent = vi.fn().mockResolvedValue(SENT)
    queueClient(fakeClient(sent))

    await Promise.all([
      manager.sendMessage(VIDEO, CHANNEL, 'one'),
      manager.sendMessage(VIDEO, CHANNEL, 'two')
    ])

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(sent).toHaveBeenCalledTimes(2)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('does not rotate again for a second rejected send a second later', async () => {
    // Was: writes rotated every time. The 60 s rotation cooldown now covers writes too.
    const network = stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager } = await loggedIn(rejected)
    const execute = vi
      .fn()
      .mockResolvedValueOnce(SENT)
      .mockRejectedValueOnce(httpError(401, 'send_message'))
    queueClient(fakeClient(execute))

    await manager.sendMessage(VIDEO, CHANNEL, 'one')
    setNow(1000)
    await expect(manager.sendMessage(VIDEO, CHANNEL, 'two')).rejects.toThrow(
      /could not be refreshed/
    )

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.isLoggedIn).toBe(true)
  })

  it('drops a send rejected after a fresh paste, leaving the new login alone', async () => {
    // Was: the send rotated the new login's cookies, was replayed as the new identity, and a
    // second rejection logged the new login out. A write belongs to the identity it started as.
    const network = stubNetwork()
    const pending = deferred<unknown>()
    const { manager, onIdentityChange, store } = await loggedIn(
      fakeClient(vi.fn(() => pending.promise))
    )
    const send = manager.sendMessage(VIDEO, CHANNEL, 'hello')
    const pasted = await logIn(manager, fakeClient(vi.fn().mockResolvedValue(SENT)), COOKIE_B)

    pending.reject(httpError(401, 'send_message'))

    await expect(send).rejects.toMatchObject({ name: 'SessionChangedError' })
    expect(network.rotations).toEqual([])
    expect(create).toHaveBeenCalledTimes(2)
    expect(pasted.actions.execute).not.toHaveBeenCalled()
    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('does not replay a send when a logout lands during its recovery', async () => {
    stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, onIdentityChange, store } = await loggedIn(rejected)
    const held = holdCreate()
    const send = manager.sendMessage(VIDEO, CHANNEL, 'hello')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))

    manager.logout()
    const retried = fakeClient(vi.fn().mockResolvedValue(SENT))
    held.resolve(retried)

    await expect(send).rejects.toThrow(/login changed/)
    expect(retried.actions.execute).not.toHaveBeenCalledWith(
      '/live_chat/send_message',
      expect.anything()
    )
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('does not install a recovery that finishes after a fresh paste', async () => {
    stubNetwork()
    const rejected = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'send_message')))
    const { manager, store } = await loggedIn(rejected)
    const held = holdCreate()
    const send = manager.sendMessage(VIDEO, CHANNEL, 'hello')
    const overtaken = expect(send).rejects.toThrow(/login changed/)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    const pasted = queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    held.resolve(fakeClient(vi.fn().mockResolvedValue(SENT)))
    await overtaken

    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('sends nothing, as either login, when a paste lands during the channel lookup', async () => {
    stubNetwork()
    const client = fakeClient(vi.fn().mockResolvedValue(SENT))
    const info = deferred<unknown>()
    client.getInfo.mockReturnValueOnce(info.promise)
    const { manager } = await loggedIn(client)
    const send = manager.sendMessage(VIDEO, undefined, 'hello')
    await vi.waitFor(() => expect(client.getInfo).toHaveBeenCalledTimes(1))
    const pasted = await logIn(manager, fakeClient(vi.fn().mockResolvedValue(SENT)), COOKIE_B)

    info.resolve({ livechat: {}, basic_info: { channel_id: CHANNEL } })

    await expect(send).rejects.toMatchObject({ name: 'SessionChangedError' })
    expect(client.actions.execute).not.toHaveBeenCalled()
    expect(pasted.actions.execute).not.toHaveBeenCalled()
  })

  it('retries a slow send on the client a recovery installed meanwhile', async () => {
    const network = stubNetwork()
    const pending = deferred<unknown>()
    const original = fakeClient(
      routed({
        '/live_chat/send_message': () => pending.promise,
        'live_chat/get_item_context_menu': () => Promise.reject(httpError(401, 'menu'))
      }),
      [],
      signedOutMenu()
    )
    const { manager } = await loggedIn(original)
    const send = manager.sendMessage(VIDEO, CHANNEL, 'hello')
    const rebuilt = queueClient(
      fakeClient(
        routed({
          '/live_chat/send_message': () => Promise.resolve(SENT),
          'live_chat/get_item_context_menu': () => Promise.resolve(MENU)
        })
      )
    )
    await manager.getMessageActions('menu-token')
    expect(manager.readerInnertube()).toBe(rebuilt)

    pending.reject(httpError(401, 'send_message'))
    await send

    expect(rebuilt.actions.execute).toHaveBeenCalledWith(
      '/live_chat/send_message',
      expect.objectContaining({ parse: false })
    )
    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('sends nothing when a logout lands while the stream channel is being looked up', async () => {
    // Was: the message was still sent after the logout. A write re-checks who is acting after
    // every wait and right before the request.
    stubNetwork()
    const client = fakeClient(vi.fn().mockResolvedValue(SENT))
    const info = deferred<unknown>()
    client.getInfo.mockReturnValueOnce(info.promise)
    const { manager } = await loggedIn(client)
    const send = manager.sendMessage(VIDEO, undefined, 'hello')
    await vi.waitFor(() => expect(client.getInfo).toHaveBeenCalledTimes(1))

    manager.logout()
    info.resolve({ livechat: {}, basic_info: { channel_id: CHANNEL } })

    await expect(send).rejects.toMatchObject({ name: 'SessionChangedError' })
    expect(manager.isLoggedIn).toBe(false)
    expect(client.actions.execute).not.toHaveBeenCalled()
  })
})

describe('characterization: write recovery (moderation and held actions)', () => {
  const heldToken = Buffer.from(
    JSON.stringify({ moderateLiveChatEndpoint: { params: 'approve-params' } })
  ).toString('base64')

  it('moderates nothing when a logout lands while the menu is being read', async () => {
    // Was: the moderation request still went out after the logout.
    stubNetwork()
    const menu = deferred<unknown>()
    const execute = routed({ 'live_chat/get_item_context_menu': () => menu.promise })
    const { manager } = await loggedIn(fakeClient(execute))
    const action = manager.runMessageAction('menu-token', 'DELETE')
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))

    manager.logout()
    menu.resolve(MENU)

    await expect(action).rejects.toMatchObject({ name: 'SessionChangedError' })
    expect(execute.mock.calls.map((call) => call[0])).toEqual(['live_chat/get_item_context_menu'])
  })

  it('re-reads the menu and re-posts on a rebuilt client after a rejected moderate', async () => {
    // Was: the rebuild was announced like a login. A refused (401/403) write is still retried
    // once after the same identity's session was refreshed.
    const network = stubNetwork()
    const first = routed({
      'live_chat/get_item_context_menu': () => Promise.resolve(MENU),
      'live_chat/moderate': () => Promise.reject(httpError(401, 'live_chat/moderate'))
    })
    const { manager, onIdentityChange } = await loggedIn(fakeClient(first))
    const retry = routed({ 'live_chat/get_item_context_menu': () => Promise.resolve(MENU) })
    queueClient(fakeClient(retry))

    await manager.runMessageAction('menu-token', 'DELETE')

    expect(network.rotations).toHaveLength(1)
    expect(retry.mock.calls.map((call) => call[0])).toEqual([
      'live_chat/get_item_context_menu',
      'live_chat/moderate'
    ])
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('reports an unanswered moderate request as delivery unknown, with no replay', async () => {
    const network = stubNetwork()
    const execute = routed({
      'live_chat/get_item_context_menu': () => Promise.resolve(MENU),
      'live_chat/moderate': () => Promise.reject(new Error('fetch failed'))
    })
    const { manager } = await loggedIn(fakeClient(execute))

    await expect(manager.runMessageAction('menu-token', 'DELETE')).rejects.toMatchObject({
      name: 'DeliveryUnknownError'
    })

    expect(execute.mock.calls.filter((call) => call[0] === 'live_chat/moderate')).toHaveLength(1)
    expect(network.rotations).toHaveLength(0)
  })

  it('passes a failed menu read through unchanged: nothing was dispatched', async () => {
    const error = new Error('fetch failed')
    const execute = routed({ 'live_chat/get_item_context_menu': () => Promise.reject(error) })
    const { manager } = await loggedIn(fakeClient(execute))

    await expect(manager.runMessageAction('menu-token', 'DELETE')).rejects.toBe(error)
  })

  it('replays a rejected held action on a rebuilt client', async () => {
    // Was: the rebuild was announced like a login. Was also: a 403 recovered without asking; only
    // a session the account menu reports signed out recovers now.
    const network = stubNetwork()
    const rejected = fakeClient(
      vi.fn().mockRejectedValue(httpError(403, 'live_chat/moderate')),
      [],
      signedOutMenu()
    )
    const { manager, onIdentityChange } = await loggedIn(rejected)
    const rebuilt = queueClient(fakeClient())

    await manager.runHeldAction(heldToken)

    expect(network.rotations).toHaveLength(1)
    expect(rebuilt.actions.execute).toHaveBeenCalledWith('live_chat/moderate', {
      params: 'approve-params',
      parse: false
    })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('reports a held action answered 5xx as delivery unknown, with no replay', async () => {
    const execute = vi.fn().mockRejectedValue(httpError(503, 'live_chat/moderate'))
    const { manager } = await loggedIn(fakeClient(execute))

    await expect(manager.runHeldAction(heldToken)).rejects.toMatchObject({
      name: 'DeliveryUnknownError'
    })

    expect(execute).toHaveBeenCalledTimes(1)
  })

  const HIDE_ITEM = {
    menuServiceItemRenderer: {
      text: { runs: [{ text: 'Hide user on this channel' }] },
      icon: { iconType: 'REMOVE_CIRCLE' },
      serviceEndpoint: { commandMetadata: {}, moderateLiveChatEndpoint: { params: 'hide-params' } }
    }
  }
  const ACTION_MENU = {
    data: {
      liveChatItemContextMenuSupportedRenderers: {
        menuRenderer: { items: [REMOVE_ITEM, HIDE_ITEM] }
      }
    }
  }
  const SEND = '/live_chat/send_message'
  const MODERATE = 'live_chat/moderate'
  /** Every write, with the request YouTube refuses for it. */
  const writes: Array<[string, (manager: YouTubeAuthManager) => Promise<unknown>, string]> = [
    ['a send', (manager) => manager.sendMessage(VIDEO, CHANNEL, 'hello'), SEND],
    [
      'a moderation action',
      (manager) => manager.runMessageAction('menu-token', 'DELETE'),
      MODERATE
    ],
    ['a held action', (manager) => manager.runHeldAction(heldToken), MODERATE],
    [
      'an unattended hide',
      (manager) => manager.runUnattendedHide('menu-token', () => true),
      MODERATE
    ]
  ]
  const answered = (): Mock =>
    routed({
      'live_chat/get_item_context_menu': () => Promise.resolve(ACTION_MENU),
      [SEND]: () => Promise.resolve(SENT)
    })
  const refusedAt = (path: string, refusal: Error): Mock =>
    routed({
      'live_chat/get_item_context_menu': () => Promise.resolve(ACTION_MENU),
      [path]: () => Promise.reject(refusal)
    })

  it.each(
    writes.flatMap(([label, write, path]) => [
      [label, 'reports it signed in', signedInMenu, write, path] as const,
      [label, 'cannot say', unreachableMenu, write, path] as const
    ])
  )(
    'reports %s refused with 403 as a refusal when the account menu %s, rotating nothing',
    async (_label, _menu, menu, write, path) => {
      // Was: every 403 rotated the cookies and replayed. A 403 also answers a signed-in account
      // that may not do this here, so it is checked first and a rotation is not spent on it.
      // Was also: the refusal was thrown as the library worded it ("Request to … failed with
      // status code 403"), which the user saw.
      const network = stubNetwork()
      const refusal = httpError(403, path)
      const execute = refusedAt(path, refusal)
      const client = fakeClient(execute, [], menu())
      const { manager, onIdentityChange, store } = await loggedIn(client)

      const thrown = await write(manager).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(thrown).toEqual(
        new Error('YouTube refused this — your account may not be able to do it here')
      )

      expect(client.accountMenu).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls.filter((call) => call[0] === path)).toHaveLength(1)
      expect(network.urls).toEqual([])
      expect(create).toHaveBeenCalledTimes(1)
      expect(manager.isLoggedIn).toBe(true)
      expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
      expect(onIdentityChange).not.toHaveBeenCalled()
    }
  )

  it.each(writes)(
    'recovers and replays %s refused with 403 once the account menu reports it signed out',
    async (_label, write, path) => {
      const network = stubNetwork()
      const original = fakeClient(refusedAt(path, httpError(403, path)), [], signedOutMenu())
      const { manager, onIdentityChange } = await loggedIn(original)
      const retry = answered()
      queueClient(fakeClient(retry))

      await write(manager)

      expect(original.accountMenu).toHaveBeenCalledTimes(1)
      expect(network.rotations).toHaveLength(1)
      expect(retry.mock.calls.filter((call) => call[0] === path)).toHaveLength(1)
      expect(onIdentityChange).not.toHaveBeenCalled()
    }
  )

  it.each(writes)(
    'recovers and replays %s refused with 401 without asking the account menu',
    async (_label, write, path) => {
      const network = stubNetwork()
      const original = fakeClient(refusedAt(path, httpError(401, path)))
      const { manager } = await loggedIn(original)
      const retry = answered()
      queueClient(fakeClient(retry))

      await write(manager)

      expect(original.accountMenu).not.toHaveBeenCalled()
      expect(network.rotations).toHaveLength(1)
      expect(retry.mock.calls.filter((call) => call[0] === path)).toHaveLength(1)
    }
  )
})

describe('characterization: read recovery and its cooldown', () => {
  /**
   * Clients for a session whose reads keep being refused: each is confirmed signed in once (when
   * a recovery validates it) and reported signed out from then on.
   */
  function keepRebuildingStale(): void {
    create.mockImplementation(() => {
      const menu = vi.fn().mockResolvedValueOnce(SIGNED_IN_MENU).mockResolvedValue(SIGNED_OUT_MENU)
      const client = fakeClient(vi.fn().mockRejectedValue(httpError(401, 'request')), [], menu)
      return Promise.resolve(client as never)
    })
  }

  it('recovers a refused menu read on a rebuilt client without announcing', async () => {
    // Was: the rebuild was announced like a login.
    const network = stubNetwork()
    const { manager, onIdentityChange } = await loggedIn(staleClient())
    const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(MENU)))

    await expect(manager.getMessageActions('menu-token')).resolves.toMatchObject([{ id: 'DELETE' }])

    expect(network.rotations).toHaveLength(1)
    expect(manager.readerInnertube()).toBe(rebuilt)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it.each([
    ['confirms the session is signed in', signedInMenu],
    ['cannot be reached', () => vi.fn().mockRejectedValue(new Error('fetch failed'))]
  ])('leaves the session alone when the account menu %s', async (_label, accountMenu) => {
    const network = stubNetwork()
    const refused = vi.fn().mockRejectedValue(httpError(403, 'get_item_context_menu'))
    const client = fakeClient(refused, [], accountMenu())
    const { manager } = await loggedIn(client)

    // A refused read is reported as unread (undefined), not as a menu without actions.
    await expect(manager.getMessageActions('menu-token')).resolves.toBeUndefined()

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(1)
    expect(refused).toHaveBeenCalledTimes(1)
    expect(manager.readerInnertube()).toBe(client)
  })

  it('shares one cooldown across menu, restriction and emoji reads', async () => {
    const network = stubNetwork()
    const { manager, onIdentityChange } = await loggedIn(staleClient())
    keepRebuildingStale()

    await expect(manager.getMessageActions('menu-token')).resolves.toBeUndefined()
    setNow(1000)
    await expect(manager.checkSendRestriction('cont-token')).resolves.toBeUndefined()
    await expect(manager.getEmojiCatalog('cont-token')).resolves.toEqual([])

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.isLoggedIn).toBe(true)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('allows the next rotation exactly 60 s after the previous one', async () => {
    const network = stubNetwork()
    const { manager, onIdentityChange } = await loggedIn(staleClient())
    keepRebuildingStale()

    await manager.getMessageActions('menu-token')
    setNow(59_999)
    await manager.getMessageActions('menu-token')
    expect(network.rotations).toHaveLength(1)

    setNow(60_000)
    await manager.getMessageActions('menu-token')
    expect(network.rotations).toHaveLength(2)
    expect(create).toHaveBeenCalledTimes(3)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('starts a new cooldown for a new login', async () => {
    // Was: one cooldown for the whole app, so a new login could not refresh its own cookies for
    // up to a minute after the previous login's rotation.
    const network = stubNetwork()
    const { manager } = await loggedIn(staleClient())
    queueClient(fakeClient())
    await manager.getMessageActions('menu-token')
    manager.logout()
    await logIn(manager, staleClient(), COOKIE_B)
    queueClient(fakeClient())
    setNow(1000)

    await manager.getMessageActions('menu-token')

    expect(network.rotations).toEqual([
      expect.stringContaining('SID=aaa'),
      expect.stringContaining('SID=bbb')
    ])
  })

  it('stays signed in and spends the cooldown when the rebuild fails', async () => {
    const network = stubNetwork()
    const original = staleClient()
    const { manager, onIdentityChange, store } = await loggedIn(original)
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await manager.getMessageActions('menu-token')
    setNow(1000)
    await manager.getMessageActions('menu-token')

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.readerInnertube()).toBe(original)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('returns nothing and rotates nothing for a menu read overtaken by a new login', async () => {
    // Was: the read rotated the new login's cookies and returned the menu read as the new
    // identity.
    const network = stubNetwork()
    const pending = deferred<unknown>()
    const { manager, onIdentityChange } = await loggedIn(fakeClient(vi.fn(() => pending.promise)))
    const read = manager.getMessageActions('menu-token')
    const pasted = await logIn(manager, fakeClient(vi.fn().mockResolvedValue(MENU)), COOKIE_B)

    pending.reject(httpError(401, 'get_item_context_menu'))

    await expect(read).resolves.toBeUndefined()
    expect(network.rotations).toEqual([])
    expect(create).toHaveBeenCalledTimes(2)
    expect(pasted.actions.execute).not.toHaveBeenCalled()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('withholds a menu that arrives after the login changed', async () => {
    const pending = deferred<unknown>()
    const { manager } = await loggedIn(fakeClient(vi.fn(() => pending.promise)))
    const read = manager.getMessageActions('menu-token')

    manager.logout()
    pending.resolve(MENU)

    await expect(read).resolves.toBeUndefined()
  })

  it('does not reinstall the session when a logout lands during a read recovery', async () => {
    stubNetwork()
    const { manager, onIdentityChange, store } = await loggedIn(staleClient())
    const held = holdCreate()
    const read = manager.getMessageActions('menu-token')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))

    manager.logout()
    held.resolve(fakeClient(vi.fn().mockResolvedValue(MENU)))

    await expect(read).resolves.toBeUndefined()
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
    expect(onIdentityChange).toHaveBeenCalledTimes(1)
  })

  it('answers the fallback without a session and asks nothing', async () => {
    const network = stubNetwork()
    const { manager, onIdentityChange } = harness()

    await expect(manager.getMessageActions('menu-token')).resolves.toBeUndefined()
    await expect(manager.checkSendRestriction('cont-token')).resolves.toBeUndefined()
    await expect(manager.getEmojiCatalog('cont-token')).resolves.toEqual([])

    expect(network.urls).toEqual([])
    expect(create).not.toHaveBeenCalled()
    expect(onIdentityChange).not.toHaveBeenCalled()
  })
})

describe('characterization: recovery asked for by a live-chat reader', () => {
  const refusedSend = (): Mock => vi.fn().mockRejectedValue(httpError(401, 'send_message'))

  it('runs one rotation and rebuild, shared with a send refused at the same time', async () => {
    const network = stubNetwork()
    const { manager, onIdentityChange } = await loggedIn(fakeClient(refusedSend()))
    const epoch = manager.identityEpoch
    const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(SENT)))

    await Promise.all([
      manager.recoverSession(epoch),
      manager.sendMessage(VIDEO, CHANNEL, 'hello'),
      manager.recoverSession(epoch)
    ])

    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.clientForEpoch(epoch)).toBe(rebuilt)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('refreshes the session without asking the old client whether it is signed in', async () => {
    const network = stubNetwork()
    const original = fakeClient()
    const { manager } = await loggedIn(original)
    const rebuilt = queueClient(fakeClient())

    await manager.recoverSession(manager.identityEpoch)

    expect(original.accountMenu).not.toHaveBeenCalled()
    expect(network.rotations).toHaveLength(1)
    expect(manager.readerInnertube()).toBe(rebuilt)
  })

  it('does nothing for an identity that a logout replaced', async () => {
    const network = stubNetwork()
    const { manager, onIdentityChange } = await loggedIn()
    const epoch = manager.identityEpoch
    manager.logout()
    onIdentityChange.mockClear()

    await manager.recoverSession(epoch)

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(1)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('does nothing for an identity that a new login replaced', async () => {
    const network = stubNetwork()
    const { manager, store } = await loggedIn()
    const epoch = manager.identityEpoch
    const pasted = await logIn(manager, fakeClient(), COOKIE_B)

    await manager.recoverSession(epoch)

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.readerInnertube()).toBe(pasted)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
  })

  it('does nothing without a session', async () => {
    const network = stubNetwork()
    const { manager } = harness()

    await manager.recoverSession(manager.identityEpoch)

    expect(network.urls).toEqual([])
    expect(create).not.toHaveBeenCalled()
  })

  it('rotates at most once per 60 s however often the reader is refused', async () => {
    const network = stubNetwork()
    const { manager } = await loggedIn()
    const epoch = manager.identityEpoch
    create.mockImplementation(() => Promise.resolve(fakeClient()) as never)

    await manager.recoverSession(epoch)
    setNow(59_999)
    await manager.recoverSession(epoch)
    expect(network.rotations).toHaveLength(1)

    setNow(60_000)
    await manager.recoverSession(epoch)
    expect(network.rotations).toHaveLength(2)
  })

  it.each<[string, RotatePage, boolean]>([
    ['ends the login when the rotated session is reported signed out', 200, false],
    ['keeps the login when the rotation endpoint cannot be reached', 'network-failure', true],
    ['keeps the login when the rotation endpoint answers 500', 500, true]
  ])('%s', async (_label, rotatePage, staysLoggedIn) => {
    stubNetwork({ rotatePage })
    const { manager, onIdentityChange, store } = await loggedIn()
    queueClient(fakeClient(undefined, [], signedOutMenu()))

    await manager.recoverSession(manager.identityEpoch)

    expect(manager.isLoggedIn).toBe(staysLoggedIn)
    expect(store.get('youtube')).toEqual(staysLoggedIn ? { cookie: COOKIE_A } : undefined)
    expect(onIdentityChange).toHaveBeenCalledTimes(staysLoggedIn ? 0 : 1)
  })

  it('keeps the login and never throws when the rebuild fails on the network', async () => {
    stubNetwork()
    const original = fakeClient()
    const { manager, store } = await loggedIn(original)
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await expect(manager.recoverSession(manager.identityEpoch)).resolves.toBeUndefined()

    expect(manager.readerInnertube()).toBe(original)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })
})

describe('characterization: live_chat bootstrap recovery', () => {
  const page = (hit: number): Response =>
    hit === 1 ? new Response('', { status: 401 }) : new Response(BOOTSTRAP_HTML, { status: 200 })

  it('returns undefined without a session and fetches nothing', async () => {
    const network = stubNetwork({ liveChat: page })
    const { manager } = harness()

    await expect(
      manager.fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)
    ).resolves.toBeUndefined()

    expect(network.urls).toEqual([])
  })

  it('returns undefined and fetches nothing for an identity no longer current', async () => {
    const network = stubNetwork({ liveChat: () => new Response(BOOTSTRAP_HTML) })
    const { manager } = await loggedIn()
    const epoch = manager.identityEpoch
    queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    await expect(manager.fetchLiveChatBootstrap('cont', epoch, VIDEO)).resolves.toBeUndefined()

    expect(network.liveChatHits()).toBe(0)
    await expect(
      manager.fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)
    ).resolves.toEqual({ ok: true })
  })

  it('withholds a page that arrives after the login changed', async () => {
    const response = deferred<Response>()
    stubNetwork({ liveChat: () => response.promise })
    const { manager } = await loggedIn()
    const bootstrap = manager.fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)

    manager.logout()
    response.resolve(new Response(BOOTSTRAP_HTML))

    await expect(bootstrap).resolves.toBeUndefined()
  })

  it('refreshes a stale session on a 401 and returns the retried page', async () => {
    // Was: the client was swapped without notice and readers kept the old one until a later
    // reader recovery announced it. Callers now get the current client per request.
    const network = stubNetwork({ liveChat: page })
    const { manager, onIdentityChange } = await loggedIn(staleClient())
    const epoch = manager.identityEpoch
    const rebuilt = queueClient(fakeClient())

    await expect(manager.fetchLiveChatBootstrap('cont', epoch, VIDEO)).resolves.toEqual({
      ok: true
    })

    expect(network.liveChatHits()).toBe(2)
    expect(network.rotations).toHaveLength(1)
    expect(manager.clientForEpoch(epoch)).toBe(rebuilt)
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it('gives up on a refused page without rotating when the session is signed in', async () => {
    const network = stubNetwork({ liveChat: () => new Response('', { status: 403 }) })
    const { manager } = await loggedIn()

    await expect(
      manager.fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)
    ).resolves.toBeUndefined()

    expect(network.liveChatHits()).toBe(1)
    expect(network.rotations).toHaveLength(0)
  })

  it('does not refetch a refused page while the rotation is in cooldown', async () => {
    // Was: the page was fetched a second time even though nothing had been refreshed.
    const network = stubNetwork({ liveChat: () => new Response('', { status: 403 }) })
    const { manager } = await loggedIn(staleClient())
    const epoch = manager.identityEpoch
    const menu = vi.fn().mockResolvedValueOnce(SIGNED_IN_MENU).mockResolvedValue(SIGNED_OUT_MENU)
    queueClient(fakeClient(undefined, [], menu))
    await expect(manager.fetchLiveChatBootstrap('cont', epoch, VIDEO)).resolves.toBeUndefined()
    expect(network.liveChatHits()).toBe(2)
    setNow(1000)

    await expect(manager.fetchLiveChatBootstrap('cont', epoch, VIDEO)).resolves.toBeUndefined()

    expect(network.liveChatHits()).toBe(3)
    expect(network.rotations).toHaveLength(1)
  })

  /** A page whose headers have arrived and whose body arrives when the test says. */
  function slowBody(): { response: Response; arrive: () => void } {
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        body = controller
      }
    })
    return {
      response: new Response(stream, { status: 200 }),
      arrive: () => {
        body.enqueue(new TextEncoder().encode(BOOTSTRAP_HTML))
        body.close()
      }
    }
  }

  it('gives up at the 6 s bound on a body that is still arriving', async () => {
    // Was: the bound stopped at the response headers, so a body that stalled was awaited without
    // limit and held back the reader's first poll. The bound now covers headers and body.
    const page = slowBody()
    const network = stubNetwork({ liveChat: () => page.response })
    const { manager } = await loggedIn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let settled = false
    const bootstrap = manager
      .fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)
      .finally(() => {
        settled = true
      })

    await vi.advanceTimersByTimeAsync(5999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(bootstrap).resolves.toBeUndefined()
    expect(network.liveChatHits()).toBe(1)

    // The body turning up afterwards changes nothing.
    page.arrive()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('returns a page whose body arrives within the 6 s bound', async () => {
    const page = slowBody()
    stubNetwork({ liveChat: () => page.response })
    const { manager } = await loggedIn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const bootstrap = manager.fetchLiveChatBootstrap('cont', manager.identityEpoch, VIDEO)

    await vi.advanceTimersByTimeAsync(5999)
    page.arrive()

    await expect(bootstrap).resolves.toEqual({ ok: true })
  })
})

describe('characterization: sign-in check', () => {
  it.each([
    ['an answer holding an accountName', () => Promise.resolve(SIGNED_IN_MENU), 'signed-in'],
    ['an answer without an accountName', () => Promise.resolve(SIGNED_OUT_MENU), 'signed-out'],
    ['an empty answer object', () => Promise.resolve({ data: {} }), 'signed-out'],
    ['HTTP 401', () => Promise.reject(httpError(401, 'account/account_menu')), 'unknown'],
    ['HTTP 403', () => Promise.reject(httpError(403, 'account/account_menu')), 'unknown'],
    ['HTTP 429', () => Promise.reject(httpError(429, 'account/account_menu')), 'unknown'],
    ['HTTP 500', () => Promise.reject(httpError(500, 'account/account_menu')), 'unknown'],
    ['a network failure', () => Promise.reject(new Error('fetch failed')), 'unknown'],
    ['an unparsable body', () => Promise.reject(new SyntaxError('Unexpected token <')), 'unknown'],
    ['a body that is a string', () => Promise.resolve({ data: 'accountName' }), 'unknown'],
    ['a body that is null', () => Promise.resolve({ data: null }), 'unknown'],
    ['a body that is an array', () => Promise.resolve({ data: [{ accountName: 1 }] }), 'unknown']
  ])('reads %s as %s', async (_label, answer, expected) => {
    const { manager } = await loggedIn(fakeClient(undefined, [], vi.fn(answer)))

    await expect(manager.checkSignIn(leaseOf(manager), true)).resolves.toBe(expected)
  })

  it('asks the account menu with the raw response', async () => {
    const client = fakeClient()
    const { manager } = await loggedIn(client)

    await manager.checkSignIn(leaseOf(manager), true)

    expect(client.actions.execute).toHaveBeenCalledWith(ACCOUNT_MENU, { parse: false })
  })

  it('reuses a signed-in answer for 30 s unless a fresh one is asked for', async () => {
    const client = fakeClient()
    const { manager } = await loggedIn(client)
    const lease = leaseOf(manager)

    await expect(manager.checkSignIn(lease, false)).resolves.toBe('signed-in')
    setNow(29_999)
    await expect(manager.checkSignIn(lease, false)).resolves.toBe('signed-in')
    expect(client.accountMenu).toHaveBeenCalledTimes(1)

    await expect(manager.checkSignIn(lease, true)).resolves.toBe('signed-in')
    expect(client.accountMenu).toHaveBeenCalledTimes(2)

    setNow(29_999 + 30_000)
    await manager.checkSignIn(lease, false)
    expect(client.accountMenu).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['signed-out', () => Promise.resolve(SIGNED_OUT_MENU)],
    ['unknown', () => Promise.reject(new Error('fetch failed'))]
  ])('asks again after a %s answer', async (expected, answer) => {
    const client = fakeClient(undefined, [], vi.fn(answer))
    const { manager } = await loggedIn(client)
    const lease = leaseOf(manager)

    await expect(manager.checkSignIn(lease, false)).resolves.toBe(expected)
    await expect(manager.checkSignIn(lease, false)).resolves.toBe(expected)

    expect(client.accountMenu).toHaveBeenCalledTimes(2)
  })

  it('shares one request between callers that ask together', async () => {
    const answer = deferred<unknown>()
    const client = fakeClient(
      undefined,
      [],
      vi.fn(() => answer.promise)
    )
    const { manager } = await loggedIn(client)
    const lease = leaseOf(manager)

    const checks = [manager.checkSignIn(lease, true), manager.checkSignIn(lease, false)]
    answer.resolve(SIGNED_IN_MENU)

    await expect(Promise.all(checks)).resolves.toEqual(['signed-in', 'signed-in'])
    expect(client.accountMenu).toHaveBeenCalledTimes(1)
  })

  it('does not reuse an answer given for a client that a refresh replaced', async () => {
    stubNetwork()
    const first = staleClient()
    first.accountMenu.mockResolvedValueOnce(SIGNED_IN_MENU)
    const { manager } = await loggedIn(first)
    await expect(manager.checkSignIn(leaseOf(manager), false)).resolves.toBe('signed-in')
    const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(MENU)))
    await manager.getMessageActions('menu-token')
    expect(rebuilt.accountMenu).toHaveBeenCalledTimes(1)

    await manager.checkSignIn(leaseOf(manager), false)

    expect(rebuilt.accountMenu).toHaveBeenCalledTimes(2)
  })

  it('answers unknown, asking nothing, for a lease of a replaced identity', async () => {
    const client = fakeClient()
    const { manager } = await loggedIn(client)
    const lease = leaseOf(manager)
    const pasted = await logIn(manager, fakeClient(), COOKIE_B)

    await expect(manager.checkSignIn(lease, true)).resolves.toBe('unknown')

    expect(client.accountMenu).not.toHaveBeenCalled()
    expect(pasted.accountMenu).not.toHaveBeenCalled()
  })

  it('asks the account itself, not the brand channel it acts as', async () => {
    const base = fakeClient(undefined, [
      accountItem('Me', true),
      accountItem('Brand', false, PAGE_ID)
    ])
    const { manager } = await loggedIn(base)
    const delegated = queueClient(fakeClient())
    await manager.selectChannel(PAGE_ID)

    await expect(manager.checkSignIn(leaseOf(manager), true)).resolves.toBe('signed-in')

    expect(base.accountMenu).toHaveBeenCalledTimes(1)
    expect(delegated.accountMenu).not.toHaveBeenCalled()
  })

  it('answers unknown when the account menu has not answered within 10 s', async () => {
    const client = fakeClient(
      undefined,
      [],
      vi.fn(() => new Promise<never>(() => {}))
    )
    const { manager } = await loggedIn(client)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const check = manager.checkSignIn(leaseOf(manager), true)

    await vi.advanceTimersByTimeAsync(9_999)
    let settled = false
    void check.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await expect(check).resolves.toBe('unknown')
  })
})

describe('characterization: channel-activity panel read', () => {
  const refusedPanel = (status = 403): Mock =>
    vi.fn().mockRejectedValue(httpError(status, 'get_panel'))

  it('answers logged-out without a session', async () => {
    await expect(harness().manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'logged-out'
    })
  })

  it.each([401, 403])(
    'answers refused on %i when YouTube confirms the session is signed in',
    async (status) => {
      // Was: refused without asking. The account menu now tells a moderator-only refusal from a
      // dead session.
      const network = stubNetwork()
      const client = fakeClient(refusedPanel(status))
      const { manager, onIdentityChange } = await loggedIn(client)

      await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
        kind: 'refused'
      })

      expect(client.accountMenu).toHaveBeenCalledTimes(1)
      expect(network.urls).toEqual([])
      expect(create).toHaveBeenCalledTimes(1)
      expect(onIdentityChange).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['cannot be reached', () => Promise.reject(new Error('fetch failed'))],
    ['answers 500', () => Promise.reject(httpError(500, 'account/account_menu'))],
    ['answers 403', () => Promise.reject(httpError(403, 'account/account_menu'))]
  ])('answers failed, rotating nothing, when the account menu %s', async (_label, answer) => {
    const network = stubNetwork()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], vi.fn(answer)))

    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'failed'
    })

    expect(network.urls).toEqual([])
    expect(create).toHaveBeenCalledTimes(1)
    expect(manager.isLoggedIn).toBe(true)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  interface SignedOutCase {
    label: string
    rotatePage: RotatePage
    /** What the rebuilt client does; undefined when the rebuild itself fails on the network. */
    rebuilt?: { menu: () => Mock; panel: () => Mock }
    expected: { kind: string; data?: unknown }
    loggedIn: boolean
    installed: boolean
    rotations: number
  }

  const panelAnswered = (): Mock => vi.fn().mockResolvedValue(PANEL)
  const menuUnreachable = (): Mock => vi.fn().mockRejectedValue(new Error('fetch failed'))
  const signedOutCases: SignedOutCase[] = [
    {
      label: 'rotation succeeded, rebuilt session signed in, panel answered',
      rotatePage: 200,
      rebuilt: { menu: signedInMenu, panel: panelAnswered },
      expected: { kind: 'panel', data: { panel: 1 } },
      loggedIn: true,
      installed: true,
      rotations: 1
    },
    {
      label: 'rotation succeeded, rebuilt session signed in, panel refused again',
      rotatePage: 200,
      rebuilt: { menu: signedInMenu, panel: refusedPanel },
      expected: { kind: 'refused' },
      loggedIn: true,
      installed: true,
      rotations: 1
    },
    {
      label: 'rotation succeeded, rebuilt session signed out',
      rotatePage: 200,
      rebuilt: { menu: signedOutMenu, panel: panelAnswered },
      expected: { kind: 'logged-out' },
      loggedIn: false,
      installed: false,
      rotations: 1
    },
    {
      label: 'rotation succeeded, rebuilt session unconfirmed',
      rotatePage: 200,
      rebuilt: { menu: menuUnreachable, panel: panelAnswered },
      expected: { kind: 'failed' },
      loggedIn: true,
      installed: false,
      rotations: 1
    },
    {
      label: 'rotation succeeded, rebuild failed on the network',
      rotatePage: 200,
      expected: { kind: 'failed' },
      loggedIn: true,
      installed: false,
      rotations: 1
    },
    {
      label: 'rotation refused, rebuilt session signed in',
      rotatePage: 403,
      rebuilt: { menu: signedInMenu, panel: panelAnswered },
      expected: { kind: 'panel', data: { panel: 1 } },
      loggedIn: true,
      installed: true,
      rotations: 0
    },
    {
      label: 'rotation refused, rebuilt session signed out',
      rotatePage: 403,
      rebuilt: { menu: signedOutMenu, panel: panelAnswered },
      expected: { kind: 'logged-out' },
      loggedIn: false,
      installed: false,
      rotations: 0
    },
    {
      label: 'rotation unreachable, rebuilt session signed in',
      rotatePage: 'network-failure',
      rebuilt: { menu: signedInMenu, panel: panelAnswered },
      expected: { kind: 'panel', data: { panel: 1 } },
      loggedIn: true,
      installed: true,
      rotations: 0
    },
    {
      label: 'rotation unreachable, rebuilt session signed out',
      rotatePage: 'network-failure',
      rebuilt: { menu: signedOutMenu, panel: panelAnswered },
      expected: { kind: 'failed' },
      loggedIn: true,
      installed: false,
      rotations: 0
    },
    {
      label: 'rotation answered 500, rebuilt session signed out',
      rotatePage: 500,
      rebuilt: { menu: signedOutMenu, panel: panelAnswered },
      expected: { kind: 'failed' },
      loggedIn: true,
      installed: false,
      rotations: 0
    },
    {
      label: 'rotation answered 500, rebuild failed on the network',
      rotatePage: 500,
      expected: { kind: 'failed' },
      loggedIn: true,
      installed: false,
      rotations: 0
    }
  ]

  it.each(signedOutCases)('signed out, $label → $expected.kind', async (scenario) => {
    // Was: every refusal answered `refused` and a dead session was never noticed here. A session
    // ends only when its rotated cookies are reported signed out and nothing failed on the way.
    const network = stubNetwork({ rotatePage: scenario.rotatePage })
    const original = fakeClient(refusedPanel(), [], signedOutMenu())
    const { manager, onIdentityChange, store } = await loggedIn(original)
    const before = leaseOf(manager)
    let rebuilt: FakeClient | undefined
    if (scenario.rebuilt === undefined) {
      create.mockRejectedValueOnce(new Error('fetch failed'))
    } else {
      rebuilt = queueClient(fakeClient(scenario.rebuilt.panel(), [], scenario.rebuilt.menu()))
    }

    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual(
      scenario.expected
    )

    expect(network.rotations).toHaveLength(scenario.rotations)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.isLoggedIn).toBe(scenario.loggedIn)
    expect(store.get('youtube')).toEqual(scenario.loggedIn ? { cookie: COOKIE_A } : undefined)
    expect(onIdentityChange).toHaveBeenCalledTimes(scenario.loggedIn ? 0 : 1)
    if (scenario.loggedIn) {
      expect(manager.readerInnertube()).toBe(scenario.installed ? rebuilt : original)
      expect(leaseOf(manager)).toEqual({
        ...before,
        clientGen: before.clientGen + (scenario.installed ? 1 : 0)
      })
    }
    if (rebuilt !== undefined && !scenario.installed) {
      expect(rebuilt.actions.execute).not.toHaveBeenCalledWith('get_panel', expect.anything())
    }
  })

  it('stores the rotated cookies of a recovered session', async () => {
    stubRotatingNetwork()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    queueClient(fakeClient(vi.fn().mockResolvedValue(PANEL)))

    await manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)

    expect(createdCookie(1)).toBe('SAPISID=aaa; SID=rotated')
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated' })
  })

  it('keeps a cookie the session received from other traffic while its recovery ran', async () => {
    const sent = stubCookieTraffic({
      '/RotateCookies': 'SID=rotated; Path=/; Secure',
      '/youtubei/v1/next': 'other=fresh; Path=/; Secure'
    })
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    const rebuild = holdCreate()
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    // A chat poll on the session's client is answered with a cookie refresh meanwhile.
    await createdFetch(0)('https://www.youtube.com/youtubei/v1/next')

    rebuild.resolve(fakeClient(vi.fn().mockResolvedValue(PANEL)))

    await expect(read).resolves.toEqual({ kind: 'panel', data: { panel: 1 } })
    const jar = 'SAPISID=aaa; SID=rotated; other=fresh'
    expect(store.get('youtube')).toEqual({ cookie: jar })
    sent.length = 0
    await createdFetch(1)('https://www.youtube.com/youtubei/v1/browse')
    expect(sent).toEqual([jar])
  })

  it('never gives a login that replaced the session the cookies its recovery rotated', async () => {
    const rotation = deferred<undefined>()
    const sent = stubCookieTraffic(
      { '/RotateCookies': 'SID=rotated; Path=/; Secure' },
      { path: '/RotateCookies', until: rotation.promise }
    )
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    queueClient(fakeClient())
    await manager.setCookies(COOKIE_B)

    rotation.resolve(undefined)

    await expect(read).resolves.toEqual({ kind: 'identity-changed' })
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_B })
    sent.length = 0
    await createdFetch(1)('https://www.youtube.com/youtubei/v1/browse')
    expect(sent).toEqual([COOKIE_B])
  })

  it('keeps the session when the rotated cookies no longer build a logged-in client', async () => {
    // The library's own logged-in flag is not YouTube's word on the session either way.
    stubNetwork()
    const original = fakeClient(refusedPanel(), [], signedOutMenu())
    const { manager, onIdentityChange, store } = await loggedIn(original)
    create.mockResolvedValueOnce({ session: { logged_in: false } } as never)

    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'failed'
    })

    expect(manager.readerInnertube()).toBe(original)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
    expect(onIdentityChange).not.toHaveBeenCalled()
  })

  it.each<[string, () => void]>([
    [
      'the rebuild fails on the network',
      () => create.mockRejectedValueOnce(new Error('fetch failed'))
    ],
    [
      'the rebuilt client is not logged in',
      () => create.mockResolvedValueOnce({ session: { logged_in: false } } as never)
    ],
    [
      'the rebuilt session cannot be confirmed',
      () =>
        queueClient(fakeClient(undefined, [], vi.fn().mockRejectedValue(new Error('fetch failed'))))
    ]
  ])(
    'keeps and stores the rotated cookies, on the old client, when %s',
    async (_label, rebuild) => {
      // The rotated cookies are the newest set and the ones they replaced may no longer be valid,
      // so a rotation that went through is not thrown away with the failed rebuild.
      stubRotatingNetwork()
      const original = fakeClient(refusedPanel(), [], signedOutMenu())
      const { manager, onIdentityChange, store } = await loggedIn(original)
      const before = leaseOf(manager)
      rebuild()

      await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
        kind: 'failed'
      })

      expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated' })
      expect(manager.readerInnertube()).toBe(original)
      expect(leaseOf(manager)).toEqual(before)
      expect(onIdentityChange).not.toHaveBeenCalled()
      // The old client keeps sending from the session's jar, which now holds the rotated cookies.
      const sent: Array<string | null> = []
      vi.stubGlobal('fetch', (_input: string, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('cookie'))
        return Promise.resolve(new Response(''))
      })
      await createdFetch(0)('https://www.youtube.com/youtubei/v1/next')
      expect(sent).toEqual(['SAPISID=aaa; SID=rotated'])
    }
  )

  it('keeps and stores what a rotation that did not go through set', async () => {
    // Was: dropped with the recovery's copy of the jar. The rotation now runs in the session's
    // own jar, which keeps the cookies as YouTube set them, as a browser does.
    stubHalfRotation()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'failed'
    })

    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=half' })
  })

  it('keeps the rotated cookies on the session that stays when a login started meanwhile fails', async () => {
    // Was: a rotation that went through was dropped once a login had started, though the session
    // that stayed had had its token rotated. It now lands in that session's own jar; a login that
    // replaces the session never receives it (see the test above).
    stubRotatingNetwork()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    const rebuild = holdCreate()
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    const paste = holdCreate()
    const pasting = manager.setCookies(COOKIE_B)
    const refused = expect(pasting).rejects.toThrow('fetch failed')

    rebuild.reject(new Error('fetch failed'))
    await expect(read).resolves.toEqual({ kind: 'failed' })
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated' })

    paste.reject(new Error('fetch failed'))
    await refused
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=aaa; SID=rotated' })
    expect(createdCookie(2)).toBe(COOKIE_B)
  })

  it('stores no rotated cookies after a logout', async () => {
    stubRotatingNetwork()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    const rebuild = holdCreate()
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))

    manager.logout()
    rebuild.reject(new Error('fetch failed'))

    await expect(read).resolves.toEqual({ kind: 'identity-changed' })
    expect(store.get('youtube')).toBeUndefined()
  })

  it('retries a slow panel read on the client a recovery installed meanwhile', async () => {
    const network = stubNetwork()
    const pending = deferred<unknown>()
    const original = fakeClient(
      routed({
        get_panel: () => pending.promise,
        '/live_chat/send_message': () => Promise.reject(httpError(401, 'send_message'))
      })
    )
    const { manager } = await loggedIn(original)
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    const rebuilt = queueClient(
      fakeClient(
        routed({
          get_panel: () => Promise.resolve(PANEL),
          '/live_chat/send_message': () => Promise.resolve(SENT)
        })
      )
    )
    await manager.sendMessage(VIDEO, CHANNEL, 'hello')

    pending.reject(httpError(403, 'get_panel'))

    await expect(read).resolves.toEqual({ kind: 'panel', data: { panel: 1 } })
    expect(original.accountMenu).not.toHaveBeenCalled()
    expect(rebuilt.accountMenu).toHaveBeenCalledTimes(1)
    expect(network.rotations).toHaveLength(1)
  })

  it('shares one recovery between a panel read and a send that are refused together', async () => {
    const network = stubNetwork()
    const original = fakeClient(vi.fn().mockRejectedValue(httpError(403, 'request')), [])
    original.accountMenu.mockResolvedValue(SIGNED_OUT_MENU)
    const { manager } = await loggedIn(original)
    const rebuilt = queueClient(
      fakeClient(
        routed({
          get_panel: () => Promise.resolve(PANEL),
          '/live_chat/send_message': () => Promise.resolve(SENT)
        })
      )
    )

    const [read] = await Promise.all([
      manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR),
      manager.sendMessage(VIDEO, CHANNEL, 'hello')
    ])

    expect(read).toEqual({ kind: 'panel', data: { panel: 1 } })
    expect(network.rotations).toHaveLength(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(manager.readerInnertube()).toBe(rebuilt)
  })

  it('keeps the session when a recovery step has not answered within 10 s', async () => {
    const network = stubNetwork()
    const { manager, store } = await loggedIn(fakeClient(refusedPanel(), [], signedOutMenu()))
    create.mockImplementationOnce(() => new Promise<never>(() => {}))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)

    await vi.advanceTimersByTimeAsync(10_000)

    await expect(read).resolves.toEqual({ kind: 'failed' })
    expect(network.rotations).toHaveLength(1)
    expect(manager.isLoggedIn).toBe(true)
    expect(store.get('youtube')).toEqual({ cookie: COOKIE_A })
  })

  it("runs the recovery to its end after the caller's own deadline has passed", async () => {
    const network = stubNetwork()
    const caller = new AbortController()
    const panel = vi
      .fn()
      .mockImplementationOnce(() => {
        caller.abort()
        return Promise.reject(httpError(403, 'get_panel'))
      })
      .mockResolvedValue(PANEL)
    const { manager } = await loggedIn(fakeClient(panel, [], signedOutMenu()))
    const rebuilt = queueClient(fakeClient(panel))

    await withRequestSignal(caller.signal, () =>
      manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)
    )

    expect(network.rotations).toHaveLength(1)
    expect(manager.readerInnertube()).toBe(rebuilt)
  })

  it('answers failed on a network error and panel with the raw data', async () => {
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce({ data: { panel: 1 } })
    const client = fakeClient(execute)
    const { manager } = await loggedIn(client)

    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'failed'
    })
    await expect(manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)).resolves.toEqual({
      kind: 'panel',
      data: { panel: 1 }
    })
    expect(execute).toHaveBeenLastCalledWith('get_panel', {
      panelId: 'PAlc_channel_activity',
      params: expect.any(String),
      parse: false
    })
    expect(client.accountMenu).not.toHaveBeenCalled()
  })

  it.each([
    ['answered', (pending: Deferred<unknown>) => pending.resolve(PANEL)],
    ['refused', (pending: Deferred<unknown>) => pending.reject(httpError(403, 'get_panel'))]
  ])('answers identity-changed when a logout lands before it is %s', async (_label, settle) => {
    // Was: the panel data was returned to whoever was signed in by then.
    const network = stubNetwork()
    const pending = deferred<unknown>()
    const client = fakeClient(vi.fn(() => pending.promise))
    const { manager } = await loggedIn(client)
    const read = manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR)

    manager.logout()
    settle(pending)

    await expect(read).resolves.toEqual({ kind: 'identity-changed' })
    expect(client.accountMenu).not.toHaveBeenCalled()
    expect(network.urls).toEqual([])
    expect(manager.isLoggedIn).toBe(false)
  })
})

describe('characterization: channel-activity panel read under the panel scheduler', () => {
  const OWNER = { channelId: 'youtube:@pixelgardener', columnEpoch: 1 }
  const panelCalls = (client: FakeClient): number =>
    client.actions.execute.mock.calls.filter((call) => call[0] === 'get_panel').length

  /** A session whose panel read is refused and that YouTube reports signed out, then its fix. */
  async function refusedThenRecovered(): Promise<{
    manager: YouTubeAuthManager
    original: FakeClient
    rebuilt: FakeClient
  }> {
    stubNetwork()
    const original = fakeClient(
      vi.fn().mockRejectedValue(httpError(403, 'get_panel')),
      [],
      signedOutMenu()
    )
    const { manager } = await loggedIn(original)
    const rebuilt = queueClient(fakeClient(vi.fn().mockResolvedValue(PANEL)))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    return { manager, original, rebuilt }
  }

  it('sends the retry after a recovery 4 s after the refused read, and the next 4 s later', async () => {
    // Was: the retry went out as soon as the recovery ended, inside the same spaced turn.
    const { manager, original, rebuilt } = await refusedThenRecovered()
    const panels = new PanelScheduler()
    const read = (): ReturnType<PanelScheduler['request']> =>
      panels.request(OWNER, () => manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR), 'background')
    const first = read()
    const second = read()

    await vi.advanceTimersByTimeAsync(3999)
    expect(panelCalls(original)).toBe(1)
    expect(rebuilt.accountMenu).toHaveBeenCalledTimes(1)
    expect(panelCalls(rebuilt)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(panelCalls(rebuilt)).toBe(1)
    await expect(first).resolves.toEqual({ ok: true, value: { kind: 'panel', data: PANEL.data } })

    await vi.advanceTimersByTimeAsync(3999)
    expect(panelCalls(rebuilt)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(panelCalls(rebuilt)).toBe(2)
    await expect(second).resolves.toEqual({ ok: true, value: { kind: 'panel', data: PANEL.data } })
  })

  it('makes no retry once its turn is revoked while it waits', async () => {
    const { manager, rebuilt } = await refusedThenRecovered()
    const panels = new PanelScheduler()
    const read = panels.request(
      OWNER,
      () => manager.readChannelActivity(CHANNEL, VIDEO, AUTHOR),
      'background'
    )
    await vi.advanceTimersByTimeAsync(1000)
    expect(rebuilt.accountMenu).toHaveBeenCalledTimes(1)

    panels.revoke(OWNER.channelId)
    await vi.advanceTimersByTimeAsync(5000)

    await expect(read).resolves.toMatchObject({ ok: false, reason: 'aborted' })
    expect(panelCalls(rebuilt)).toBe(0)
  })
})
