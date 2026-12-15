import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The tests queue fake clients on `create`; `Innertube.create` passes each through
// `answeringAccountMenu` (below) on its way to the manager.
const create = vi.hoisted(() => vi.fn())
vi.mock('youtubei.js', () => ({
  Innertube: {
    create: async (options: unknown): Promise<unknown> =>
      answeringAccountMenu(await create(options))
  }
}))

// Send tracing is a development-only flag: it asks electron whether the build is packaged.
vi.mock('electron', () => ({ app: { isPackaged: false } }))

import type { AuthStore } from '@main/auth/AuthStore'
import { withRequestSignal } from '@main/net/requestSignal'
import { extractYtInitialData, YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'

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

function session(loggedIn: boolean): unknown {
  return { session: { logged_in: loggedIn } }
}

/** A fake account-switcher item exposing only the fields the manager reads. */
function accountItem(opts: {
  name: string
  handle?: string
  selected: boolean
  pageId?: string
}): unknown {
  return {
    has_channel: true,
    is_selected: opts.selected,
    account_name: { toString: () => opts.name },
    channel_handle: { toString: () => opts.handle ?? '' },
    account_photo: [{ url: `http://img/${opts.name}`, width: 88 }],
    endpoint:
      opts.pageId !== undefined
        ? { payload: { supportedTokens: [{ pageIdToken: { pageId: opts.pageId } }] } }
        : { payload: {} }
  }
}

/** A logged-in instance whose account switcher returns `accounts`. */
function instanceWith(accounts: unknown[]): unknown {
  return {
    session: { logged_in: true },
    account: { getInfo: vi.fn().mockResolvedValue(accounts) }
  }
}

function lastCreateOptions(): { on_behalf_of_user?: string } {
  return (create.mock.calls.at(-1)?.[0] ?? {}) as { on_behalf_of_user?: string }
}

function newManager(store: FakeStore): YouTubeAuthManager {
  return new YouTubeAuthManager(
    store as unknown as AuthStore,
    'UA',
    () => undefined,
    () => {}
  )
}

/** A manager with an observable identity-change listener (login, logout, switch, expiry). */
function newManagerWith(store: FakeStore, onChange: () => void): YouTubeAuthManager {
  return new YouTubeAuthManager(store as unknown as AuthStore, 'UA', () => undefined, onChange)
}

/** An account-menu answer for a signed-in session: it holds an `accountName` key. */
const SIGNED_IN_MENU = {
  data: { header: { activeAccountHeaderRenderer: { accountName: { simpleText: 'Me' } } } }
}
/** An account-menu answer for a session YouTube treats as a signed-out visitor. */
const SIGNED_OUT_MENU = { data: { responseContext: {} } }
/**
 * A `live_chat/moderate` answer as raw `execute` returns it. Every captured success (hide and
 * unhide user, remove, approve a held message) carries `"success": true` in the body.
 */
const MODERATED = { success: true, status_code: 200, data: { actions: [], success: true } }
/** A 2xx `live_chat/moderate` answer without YouTube's success marker. */
const UNCONFIRMED = { success: true, status_code: 200, data: { actions: [] } }

const answersAccountMenu = new WeakSet<object>()

/**
 * Make a fake client answer the account menu, as the real one does: with `answers` in turn, the
 * last one from then on (signed in when none is given). Every other call still goes to the fake's
 * own `execute`, if it has one.
 */
function withAccountMenu<T>(instance: T, ...answers: unknown[]): T {
  const client = instance as { actions?: { execute?: (...args: unknown[]) => unknown } }
  const execute = client.actions?.execute
  const queue = answers.length === 0 ? [SIGNED_IN_MENU] : [...answers]
  client.actions = {
    execute: (path: unknown, ...rest: unknown[]) =>
      path === '/account/account_menu'
        ? Promise.resolve(queue.length > 1 ? queue.shift() : queue[0])
        : (execute?.(path, ...rest) ?? Promise.resolve({ data: {} }))
  }
  answersAccountMenu.add(instance as object)
  return instance
}

/**
 * A fake for a session whose cookies have gone stale: YouTube confirmed it signed in when it was
 * logged in, and reports it signed out from then on.
 */
function staleSession<T>(instance: T): T {
  return withAccountMenu(instance, SIGNED_IN_MENU, SIGNED_OUT_MENU)
}

/**
 * What the mocked `Innertube.create` hands back: the fake the test queued, answering the account
 * menu as a signed-in session unless the test already said how it answers. A login is accepted
 * only for a session YouTube confirms as signed in, so every logged-in fake needs an answer.
 */
function answeringAccountMenu(instance: unknown): unknown {
  const loggedIn =
    typeof instance === 'object' &&
    instance !== null &&
    (instance as { session?: { logged_in?: boolean } }).session?.logged_in === true
  return loggedIn && !answersAccountMenu.has(instance) ? withAccountMenu(instance) : instance
}

describe('YouTubeAuthManager transactional cookie updates', () => {
  beforeEach(() => {
    create.mockReset()
  })

  it('logs in and persists cookies on a valid paste', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(session(true) as never)

    await manager.setCookies('SAPISID=abc; SID=xyz')

    expect(manager.isLoggedIn).toBe(true)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=abc; SID=xyz' })
  })

  it('strips a pasted "Cookie:" header prefix so the first cookie is not mangled', () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(session(true) as never)

    // Pasting the whole header (with "Cookie: ") must not turn the first cookie into a "Cookie: YSC"
    // entry — the stored jar should be clean.
    return manager.setCookies('Cookie: YSC=abc; SID=xyz').then(() => {
      expect(store.get('youtube')).toEqual({ cookie: 'YSC=abc; SID=xyz' })
    })
  })

  it('keeps the working session and stored cookies when an update fails validation', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(session(true) as never)
    await manager.setCookies('SAPISID=good; SID=good')
    const stored = store.get('youtube')

    create.mockResolvedValueOnce(session(false) as never)
    await expect(manager.setCookies('SID=bad')).rejects.toThrow()

    expect(manager.isLoggedIn).toBe(true)
    expect(store.get('youtube')).toEqual(stored)
  })

  it('rejects an empty cookie blob without creating a session', async () => {
    const store = new FakeStore()
    const manager = newManager(store)

    await expect(manager.setCookies('   ')).rejects.toThrow()

    expect(manager.isLoggedIn).toBe(false)
    expect(create).not.toHaveBeenCalled()
  })

  it('attaches the cookie jar only to YouTube hosts', async () => {
    const store = new FakeStore()
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(store).setCookies('SAPISID=abc; SID=xyz')

    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }

    const seen: Array<{ url: string; cookie: string | null }> = []
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), cookie: new Headers(init?.headers).get('cookie') })
      return Promise.resolve(new Response('', { status: 200 }))
    })
    try {
      await wrappedFetch('https://www.youtube.com/youtubei/v1/next')
      await wrappedFetch('https://evil.example.com/collect')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(seen[0]?.cookie).toContain('SAPISID=abc')
    expect(seen[1]?.cookie).toBeNull()
  })

  it('sends and traces nothing for a caller whose request signal is already aborted', async () => {
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(new FakeStore()).setCookies('SAPISID=abc; SID=xyz')
    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }
    const send = (): Promise<Response> =>
      wrappedFetch('https://www.youtube.com/youtubei/v1/live_chat/send_message', {
        method: 'POST',
        body: JSON.stringify({ richMessage: { textSegments: [{ text: 'hi' }] } })
      })
    const network = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    vi.stubGlobal('fetch', network)
    // Send tracing prints a line before the request goes out: with it on, "nothing happened" is
    // observable beyond the network.
    vi.stubEnv('POGCHATTER_SEND_DEBUG', '1')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const gone = AbortSignal.abort(new Error('deadline passed'))
      await expect(withRequestSignal(gone, send)).rejects.toThrow('deadline passed')
      expect(network).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()

      // The same request under a live signal goes out and is traced.
      await withRequestSignal(new AbortController().signal, send)
      expect(network).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalled()
    } finally {
      log.mockRestore()
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  })

  it('does not merge Set-Cookie when the final response host is not YouTube', async () => {
    const store = new FakeStore()
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(store).setCookies('SAPISID=abc; SID=xyz')
    const before = store.get('youtube')

    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }
    // A YouTube request that redirects to a non-YouTube final URL returning Set-Cookie.
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        url: 'https://evil.example.com/landing',
        headers: { getSetCookie: () => ['INJECT=1; Path=/'] }
      } as never)
    )
    try {
      await wrappedFetch('https://www.youtube.com/youtubei/v1/next')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(store.get('youtube')).toEqual(before)
  })

  it('does not attach the cookie jar to an http (non-https) YouTube URL', async () => {
    const store = new FakeStore()
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(store).setCookies('SAPISID=abc; SID=xyz')

    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }
    let cookie: string | null = 'unset'
    vi.stubGlobal('fetch', (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      cookie = new Headers(init?.headers).get('cookie')
      return Promise.resolve(new Response('', { status: 200 }))
    })
    try {
      // Same host, but cleartext — the cookie jar must not ride along over http.
      await wrappedFetch('http://www.youtube.com/youtubei/v1/next')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(cookie).toBeNull()
  })

  it('does not attach the cookie jar to youtu.be or youtube-nocookie.com (S2-7)', async () => {
    const store = new FakeStore()
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(store).setCookies('SAPISID=abc; SID=xyz')

    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }

    const seen: Array<{ url: string; cookie: string | null }> = []
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), cookie: new Headers(init?.headers).get('cookie') })
      return Promise.resolve(new Response('', { status: 200 }))
    })
    try {
      // A browser never sends youtube.com cookies to these domains, so neither may carry the jar.
      await wrappedFetch('https://youtu.be/abc')
      await wrappedFetch('https://www.youtube-nocookie.com/embed/abc')
      // accounts.youtube.com (cookie rotation) still receives the jar — it's a youtube.com subdomain.
      await wrappedFetch('https://accounts.youtube.com/RotateCookies')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(seen[0]?.cookie).toBeNull()
    expect(seen[1]?.cookie).toBeNull()
    expect(seen[2]?.cookie).toContain('SAPISID=abc')
  })

  it('does not merge Set-Cookie when the final response URL downgrades to http', async () => {
    const store = new FakeStore()
    let captured: typeof fetch | undefined
    create.mockImplementationOnce((options) => {
      captured = (options as { fetch: typeof fetch }).fetch
      return Promise.resolve(session(true) as never)
    })
    await newManager(store).setCookies('SAPISID=abc; SID=xyz')
    const before = store.get('youtube')

    const wrappedFetch = captured
    if (wrappedFetch === undefined) {
      throw new Error('Innertube.create was not given a fetch implementation')
    }
    // An https YouTube request whose final response URL is http (a downgrade) returning Set-Cookie.
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        url: 'http://www.youtube.com/landing',
        headers: { getSetCookie: () => ['INJECT=1; Path=/'] }
      } as never)
    )
    try {
      await wrappedFetch('https://www.youtube.com/youtubei/v1/next')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(store.get('youtube')).toEqual(before)
  })
})

describe('YouTubeAuthManager channel selection', () => {
  beforeEach(() => {
    create.mockReset()
    // selectChannel/setCookies never reach the network here, but stub fetch defensively.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('enumerates the account channels and defaults to the selected identity', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(
      instanceWith([
        accountItem({ name: 'Me', handle: '@me', selected: true }),
        accountItem({ name: 'Brand', handle: '@brand', selected: false, pageId: 'PAGE123' })
      ]) as never
    )

    await manager.setCookies('SAPISID=abc; SID=xyz')

    expect(manager.getChannels()).toEqual([
      { id: 'default', name: 'Me', handle: '@me', avatarUrl: 'http://img/Me' },
      { id: 'PAGE123', name: 'Brand', handle: '@brand', avatarUrl: 'http://img/Brand' }
    ])
    expect(manager.getSelectedId()).toBe('default')
    // The default identity needs no delegation.
    expect(lastCreateOptions().on_behalf_of_user).toBeUndefined()
  })

  it('switches to a brand channel via on_behalf_of_user and persists the choice', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(
      instanceWith([
        accountItem({ name: 'Me', selected: true }),
        accountItem({ name: 'Brand', selected: false, pageId: 'PAGE123' })
      ]) as never
    )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    create.mockResolvedValueOnce(session(true) as never)
    await manager.selectChannel('PAGE123')

    expect(manager.getSelectedId()).toBe('PAGE123')
    expect(lastCreateOptions().on_behalf_of_user).toBe('PAGE123')
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=abc; SID=xyz', channelId: 'PAGE123' })
  })

  it('rejects selecting a channel that is not on the account', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create.mockResolvedValueOnce(
      instanceWith([accountItem({ name: 'Me', selected: true })]) as never
    )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.selectChannel('NOPE')).rejects.toThrow()
    expect(manager.getSelectedId()).toBe('default')
  })

  it('restores the persisted channel selection on init', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz', channelId: 'PAGE123' })
    const manager = newManager(store)
    create
      .mockResolvedValueOnce(
        instanceWith([
          accountItem({ name: 'Me', selected: true }),
          accountItem({ name: 'Brand', selected: false, pageId: 'PAGE123' })
        ]) as never
      )
      .mockResolvedValueOnce(session(true) as never)

    await manager.init()

    expect(manager.getSelectedId()).toBe('PAGE123')
    expect(lastCreateOptions().on_behalf_of_user).toBe('PAGE123')
  })
})

/** A logged-in instance whose live-chat send resolves or rejects as given. */
function sendInstance(send: () => Promise<unknown>): unknown {
  return {
    session: { logged_in: true },
    account: { getInfo: vi.fn().mockResolvedValue([]) },
    getInfo: vi.fn().mockResolvedValue({
      livechat: { continuation: 'c' },
      basic_info: { channel_id: 'UCfallback00000000000000' }
    }),
    actions: { execute: vi.fn(send) }
  }
}

/** A raw (parse: false) send_message response delivering `data`. */
function rawResponse(data: unknown): unknown {
  return { success: true, status_code: 200, data }
}

const AUTH_401 = new Error(
  'Request to https://www.youtube.com/youtubei/v1/live_chat/send_message failed with status code 401'
)

describe('YouTubeAuthManager send resilience', () => {
  beforeEach(() => {
    create.mockReset()
    // #recoverSend rotates cookies on a 401; stub fetch so it never hits the network.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends via the live-chat endpoint without getInfo when the channel id is known', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    const getInfo = vi.fn()
    const execute = vi.fn().mockResolvedValue(rawResponse({ actions: [{ addChatItemAction: {} }] }))
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      getInfo,
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')

    expect(getInfo).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith(
      '/live_chat/send_message',
      expect.objectContaining({
        richMessage: { textSegments: [{ text: 'hello' }] },
        client: 'WEB',
        parse: false
      })
    )
  })

  it('reports a held (dimmed) message as not posted instead of faking success', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    // YouTube held the message: instead of the add-chat-item echo it dims the optimistic copy.
    const execute = vi
      .fn()
      .mockResolvedValue(rawResponse({ actions: [{ dimChatItemAction: { itemId: 'x' } }] }))
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(
      manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')
    ).rejects.toThrow(/held your message/)
    // A held message is not an auth failure → no rebuild/retry.
    expect(execute).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('treats an unrecognized but error-free response as posted (no duplicate-inviting failure)', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    // Response-shape drift: no recognizable echo, but no hold and no error either.
    const execute = vi
      .fn()
      .mockResolvedValue(rawResponse({ actions: [{ someNewExperimentCommand: {} }] }))
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(
      manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')
    ).resolves.toBeUndefined()
  })

  it("surfaces an explicit error payload with YouTube's own message", async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    const execute = vi
      .fn()
      .mockResolvedValue(rawResponse({ error: { code: 403, message: 'Slow mode is enabled' } }))
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(
      manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')
    ).rejects.toThrow(/Slow mode is enabled/)
  })

  it('reports a message-less error payload as unconfirmed delivery, warning before a resend', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    const execute = vi.fn().mockResolvedValue(rawResponse({ error: {} }))
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(
      manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')
    ).rejects.toThrow(/unconfirmed.*check the chat/)
  })

  it('rebuilds the session and retries once when a send is rejected with 401', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create
      .mockResolvedValueOnce(sendInstance(() => Promise.reject(AUTH_401)) as never)
      .mockResolvedValueOnce(
        withAccountMenu(
          sendInstance(() => Promise.resolve(rawResponse({ actions: [{ addChatItemAction: {} }] })))
        ) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.sendMessage('vid12345678', undefined, 'hello')).resolves.toBeUndefined()
    // One create for login, one for the post-401 rebuild.
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('announces no identity change when a send recovers from a 401', async () => {
    const onChange = vi.fn()
    const manager = newManagerWith(new FakeStore(), onChange)
    const rebuilt = withAccountMenu(
      sendInstance(() => Promise.resolve(rawResponse({ actions: [{ addChatItemAction: {} }] })))
    )
    create
      .mockResolvedValueOnce(sendInstance(() => Promise.reject(AUTH_401)) as never)
      .mockResolvedValueOnce(rebuilt as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    const epoch = manager.identityEpoch
    onChange.mockClear() // setCookies announced the login

    await manager.sendMessage('vid12345678', undefined, 'hello')

    // The same account is still acting: holders of the epoch get the rebuilt client from
    // clientForEpoch instead of being told to reconnect.
    expect(onChange).not.toHaveBeenCalled()
    expect(manager.clientForEpoch(epoch)).toBe(rebuilt)
  })

  it('does not reconnect readers when a send succeeds without recovery', async () => {
    const onChange = vi.fn()
    const manager = newManagerWith(new FakeStore(), onChange)
    create.mockResolvedValueOnce(
      sendInstance(() =>
        Promise.resolve(rawResponse({ actions: [{ addChatItemAction: {} }] }))
      ) as never
    )
    await manager.setCookies('SAPISID=abc; SID=xyz')
    onChange.mockClear()

    await manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')

    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps the rebuilt session when the retried send is held', async () => {
    const onChange = vi.fn()
    const manager = newManagerWith(new FakeStore(), onChange)
    // After the rebuild, the retry reaches YouTube but is held (a non-auth application failure).
    const rebuilt = withAccountMenu(
      sendInstance(() =>
        Promise.resolve(rawResponse({ actions: [{ dimChatItemAction: { itemId: 'x' } }] }))
      )
    )
    create
      .mockResolvedValueOnce(sendInstance(() => Promise.reject(AUTH_401)) as never)
      .mockResolvedValueOnce(rebuilt as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    onChange.mockClear()

    await expect(manager.sendMessage('vid12345678', undefined, 'hello')).rejects.toThrow(
      /held your message/
    )
    // The rebuilt client stays in use under the same identity; nothing is announced.
    expect(manager.readerInnertube()).toBe(rebuilt)
    expect(onChange).not.toHaveBeenCalled()
    expect(manager.isLoggedIn).toBe(true)
  })

  it('does not retry a send that got no answer, and reports its delivery as unknown', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    const boom = new Error('boom')
    const send = vi.fn(() => Promise.reject(boom))
    create.mockResolvedValueOnce(sendInstance(send) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    // The request may have reached YouTube, so the caller is told delivery is unknown.
    await expect(
      manager.sendMessage('vid12345678', 'UCxyz0000000000000000000', 'hello')
    ).rejects.toMatchObject({
      name: 'DeliveryUnknownError',
      cause: boom
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('logs out when the rebuilt session is signed out (session expired)', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create
      .mockResolvedValueOnce(sendInstance(() => Promise.reject(AUTH_401)) as never)
      .mockResolvedValueOnce(
        withAccountMenu(
          sendInstance(() => Promise.reject(AUTH_401)),
          SIGNED_OUT_MENU
        ) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.sendMessage('vid12345678', undefined, 'hello')).rejects.toThrow(
      /log in to YouTube/
    )
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
  })

  it('discards a restored session that YouTube reports signed out, also once rotated', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const manager = newManager(store)
    // Restore validates, is told the session is signed out, rotates once, and is told so again.
    create.mockImplementation(() =>
      Promise.resolve(withAccountMenu(session(true), SIGNED_OUT_MENU))
    )

    await manager.init()

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
  })

  it('keeps stored cookies whose channel list is refused though signed in', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const manager = newManager(store)
    // Was: deleted. A refused channel list is not YouTube saying the session is signed out.
    create.mockImplementation(() =>
      Promise.resolve({
        session: { logged_in: true },
        account: { getInfo: vi.fn().mockRejectedValue(AUTH_401) }
      })
    )

    await manager.init()

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=abc; SID=xyz' })
  })

  it('discards stored cookies when restore builds a session that is not logged in (S2-8)', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const manager = newManager(store)
    // The cookies build a session but it isn't signed in (incomplete/expired identity cookies) —
    // no rotating-token to refresh, so restore must discard rather than keep retrying every launch.
    create.mockResolvedValue(session(false) as never)

    await manager.init()

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
  })

  it('keeps the stored cookies when restore fails transiently, so a later launch can log in', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const offline = newManager(store)
    // App starts without network: the session build itself fails, not the auth.
    create.mockRejectedValueOnce(new Error('fetch failed'))

    await offline.init()

    expect(offline.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=abc; SID=xyz' })

    // Next launch with the network back: the same stored cookies restore the session.
    const relaunched = newManager(store)
    create.mockResolvedValueOnce(
      instanceWith([accountItem({ name: 'Me', selected: true })]) as never
    )
    await relaunched.init()
    expect(relaunched.isLoggedIn).toBe(true)
  })
})

describe('YouTubeAuthManager.runMessageAction', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function menuResponse(items: unknown[]): unknown {
    return { data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: { items } } } }
  }

  /** A viewer Block item shaped like the real capture: the action sits on the dialog's confirm button. */
  function blockItem(dialog: unknown): unknown {
    return {
      menuNavigationItemRenderer: {
        text: { runs: [{ text: 'Block' }] },
        icon: { iconType: 'NOT_INTERESTED' },
        navigationEndpoint: { commandMetadata: {}, confirmDialogEndpoint: dialog }
      }
    }
  }

  async function managerWith(execute: ReturnType<typeof vi.fn>): Promise<YouTubeAuthManager> {
    const manager = newManager(new FakeStore())
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    return manager
  }

  it("runs Block via the confirm dialog's confirm button endpoint (live_chat/moderate)", async () => {
    const dialog = {
      content: {
        confirmDialogRenderer: {
          confirmButton: {
            buttonRenderer: {
              serviceEndpoint: { moderateLiveChatEndpoint: { params: 'block-token' } }
            }
          }
        }
      }
    }
    const execute = vi
      .fn()
      .mockResolvedValueOnce(menuResponse([blockItem(dialog)]))
      .mockResolvedValueOnce(MODERATED)
    const manager = await managerWith(execute)

    await manager.runMessageAction('menu-token', 'NOT_INTERESTED')

    expect(execute).toHaveBeenCalledWith('live_chat/moderate', {
      params: 'block-token',
      parse: false
    })

    // The same action answered without YouTube's success marker is reported unconfirmed.
    execute
      .mockResolvedValueOnce(menuResponse([blockItem(dialog)]))
      .mockResolvedValueOnce(UNCONFIRMED)
    await expect(manager.runMessageAction('menu-token', 'NOT_INTERESTED')).rejects.toThrow(
      'YouTube did not confirm this — check the chat before trying again'
    )
    expect(execute).toHaveBeenCalledTimes(4)
  })

  it('refuses with a clear error when the confirm dialog has no confirm button', async () => {
    const execute = vi.fn().mockResolvedValue(menuResponse([blockItem({ content: {} })]))
    const manager = await managerWith(execute)

    await expect(manager.runMessageAction('menu-token', 'NOT_INTERESTED')).rejects.toThrow(
      /changed how this action works/
    )
    // Only the menu fetch ran — the broken endpoint was never executed.
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rebuilds the session and retries once when a moderation action is rejected with 401', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    const dialog = {
      content: {
        confirmDialogRenderer: {
          confirmButton: {
            buttonRenderer: {
              serviceEndpoint: { moderateLiveChatEndpoint: { params: 'block-token' } }
            }
          }
        }
      }
    }
    // Stale rotating token → the first menu fetch 401s; after rotate+rebuild the retry succeeds.
    const retryExecute = vi
      .fn()
      .mockResolvedValueOnce(menuResponse([blockItem(dialog)]))
      .mockResolvedValueOnce(MODERATED)
    create
      .mockResolvedValueOnce({
        session: { logged_in: true },
        account: { getInfo: vi.fn().mockResolvedValue([]) },
        actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
      } as never)
      .mockResolvedValueOnce(
        withAccountMenu({
          session: { logged_in: true },
          account: { getInfo: vi.fn().mockResolvedValue([]) },
          actions: { execute: retryExecute }
        }) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.runMessageAction('menu-token', 'NOT_INTERESTED')).resolves.toBeUndefined()
    // One create for login, one for the post-401 rebuild.
    expect(create).toHaveBeenCalledTimes(2)
    expect(retryExecute).toHaveBeenCalledWith('live_chat/moderate', {
      params: 'block-token',
      parse: false
    })
  })

  it('logs out when the session rebuilt for a moderation action is signed out', async () => {
    const store = new FakeStore()
    const manager = newManager(store)
    create
      .mockResolvedValueOnce({
        session: { logged_in: true },
        account: { getInfo: vi.fn().mockResolvedValue([]) },
        actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
      } as never)
      .mockResolvedValueOnce(
        withAccountMenu(
          {
            session: { logged_in: true },
            account: { getInfo: vi.fn().mockResolvedValue([]) },
            actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
          },
          SIGNED_OUT_MENU
        ) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.runMessageAction('menu-token', 'NOT_INTERESTED')).rejects.toThrow(
      /log in to YouTube/
    )
    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
  })
})

describe('YouTubeAuthManager.runUnattendedHide', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const MENU = 'live_chat/get_item_context_menu'
  const MODERATE = 'live_chat/moderate'

  function menuResponse(items: unknown[]): unknown {
    return { data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: { items } } } }
  }

  /** A moderator-menu item carried as one direct moderation call. */
  function directItem(iconType: string, label: string, params: string): unknown {
    return {
      menuServiceItemRenderer: {
        text: { runs: [{ text: label }] },
        icon: { iconType },
        serviceEndpoint: { commandMetadata: {}, moderateLiveChatEndpoint: { params } }
      }
    }
  }

  const HIDE = directItem('REMOVE_CIRCLE', 'Hide user on this channel', 'hide-token')
  const REMOVE = directItem('DELETE', 'Remove', 'remove-token')

  /** A manager whose client answers the menu read with `items` and confirms the moderation. */
  async function managerWithMenu(
    items: unknown[],
    moderated: unknown = MODERATED
  ): Promise<{ manager: YouTubeAuthManager; execute: ReturnType<typeof vi.fn> }> {
    const execute = vi.fn(async (endpoint: string) =>
      endpoint === MENU ? menuResponse(items) : moderated
    )
    const manager = newManager(new FakeStore())
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    return { manager, execute }
  }

  const endpointsCalled = (execute: ReturnType<typeof vi.fn>): unknown[] =>
    execute.mock.calls.map((call) => call[0])

  it('posts only the hide-user item’s own token, after asking the permit once', async () => {
    const { manager, execute } = await managerWithMenu([REMOVE, HIDE])
    const proceed = vi.fn(() => true)

    await expect(manager.runUnattendedHide('menu-token', proceed)).resolves.toBe('sent')

    expect(proceed).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls).toEqual([
      [MENU, { params: 'menu-token', parse: false }],
      [MODERATE, { params: 'hide-token', parse: false }]
    ])
  })

  it('reports a hide YouTube answered without its success marker as unconfirmed', async () => {
    const { manager, execute } = await managerWithMenu([HIDE], UNCONFIRMED)

    await expect(manager.runUnattendedHide('menu-token', () => true)).resolves.toBe('unconfirmed')
    expect(endpointsCalled(execute)).toEqual([MENU, MODERATE])
  })

  it('reports a hide YouTube answered with "success": false as unconfirmed', async () => {
    const refused = { success: true, status_code: 200, data: { success: false } }
    const { manager } = await managerWithMenu([HIDE], refused)

    await expect(manager.runUnattendedHide('menu-token', () => true)).resolves.toBe('unconfirmed')
  })

  const refusedMenus: Record<string, unknown[]> = {
    'two hide-user items': [
      HIDE,
      directItem('REMOVE_CIRCLE', 'Hide user on this channel', 'other-token')
    ],
    'a hide-user item behind a confirm dialog': [
      {
        menuServiceItemRenderer: {
          text: { runs: [{ text: 'Hide user on this channel' }] },
          icon: { iconType: 'REMOVE_CIRCLE' },
          serviceEndpoint: {
            confirmDialogEndpoint: {
              content: {
                confirmDialogRenderer: {
                  confirmButton: {
                    buttonRenderer: {
                      serviceEndpoint: { moderateLiveChatEndpoint: { params: 'hide-token' } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    ],
    'an item labelled as the undo': [
      directItem('REMOVE_CIRCLE', 'Unhide user on this channel', 'unhide-token')
    ],
    'only Remove': [REMOVE],
    'an empty menu': []
  }

  for (const [name, items] of Object.entries(refusedMenus)) {
    it(`sends nothing on ${name}, and does not ask the permit`, async () => {
      const { manager, execute } = await managerWithMenu(items)
      const proceed = vi.fn(() => true)

      await expect(manager.runUnattendedHide('menu-token', proceed)).resolves.toBe('refused')

      expect(proceed).not.toHaveBeenCalled()
      expect(endpointsCalled(execute)).toEqual([MENU])
    })
  }

  it('sends nothing when the permit is withdrawn while the menu is read again', async () => {
    let answerMenu: (response: unknown) => void = () => {}
    const { manager, execute } = await managerWithMenu([HIDE])
    execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerMenu = resolve
        })
    )
    let wanted = true
    const running = manager.runUnattendedHide('menu-token', () => wanted)
    await vi.waitFor(() => expect(endpointsCalled(execute)).toEqual([MENU]))

    wanted = false
    answerMenu(menuResponse([HIDE]))

    await expect(running).resolves.toBe('abandoned')
    expect(endpointsCalled(execute)).toEqual([MENU])
  })

  it('refuses when logged out, without asking the permit', async () => {
    const manager = newManager(new FakeStore())
    const proceed = vi.fn(() => true)
    await expect(manager.runUnattendedHide('menu-token', proceed)).rejects.toThrow(
      /Log in to YouTube/
    )
    expect(proceed).not.toHaveBeenCalled()
  })
})

describe('YouTubeAuthManager.getMessageActions', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function menuResponse(items: unknown[]): unknown {
    return { data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: { items } } } }
  }
  const removeItem = {
    menuServiceItemRenderer: {
      text: { runs: [{ text: 'Remove' }] },
      icon: { iconType: 'DELETE' },
      serviceEndpoint: { moderateLiveChatEndpoint: { params: 'p' } }
    }
  }

  function instanceExecuting(execute: ReturnType<typeof vi.fn>): unknown {
    return {
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    }
  }

  it('recovers from a stale-session 401 on the menu fetch and returns the parsed actions', async () => {
    const manager = newManager(new FakeStore())
    // The refused session is one YouTube reports signed out; the rebuilt one is signed in.
    create
      .mockResolvedValueOnce(
        staleSession(instanceExecuting(vi.fn().mockRejectedValue(AUTH_401))) as never
      )
      .mockResolvedValueOnce(
        withAccountMenu(
          instanceExecuting(vi.fn().mockResolvedValue(menuResponse([removeItem])))
        ) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.getMessageActions('menu-token')).resolves.toMatchObject([{ id: 'DELETE' }])
    // One create for login, one for the post-401 rebuild.
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('reports an unread menu without logging out when the menu stays 401 after a rebuild', async () => {
    const manager = newManager(new FakeStore())
    create.mockResolvedValue(instanceExecuting(vi.fn().mockRejectedValue(AUTH_401)) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')

    // A best-effort background read degrades to unread (undefined), told apart from a menu without
    // actions — it must never sign the moderator out.
    await expect(manager.getMessageActions('menu-token')).resolves.toBeUndefined()
    expect(manager.isLoggedIn).toBe(true)
  })

  it('reports an unread menu when logged out', async () => {
    await expect(
      newManager(new FakeStore()).getMessageActions('menu-token')
    ).resolves.toBeUndefined()
  })

  it('makes the rebuilt client current without announcing an identity change', async () => {
    const onChange = vi.fn()
    const manager = newManagerWith(new FakeStore(), onChange)
    const rebuilt = withAccountMenu(
      instanceExecuting(vi.fn().mockResolvedValue(menuResponse([removeItem])))
    )
    create
      .mockResolvedValueOnce(
        staleSession(instanceExecuting(vi.fn().mockRejectedValue(AUTH_401))) as never
      )
      .mockResolvedValueOnce(rebuilt as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    const epoch = manager.identityEpoch
    onChange.mockClear()

    await manager.getMessageActions('menu-token')

    // Open readers hold the epoch, not the client: their next request gets the rebuilt one.
    expect(manager.clientForEpoch(epoch)).toBe(rebuilt)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('YouTubeAuthManager.fetchLiveChatBootstrap', () => {
  beforeEach(() => {
    create.mockReset()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function loggedInManager(): Promise<YouTubeAuthManager> {
    const manager = newManager(new FakeStore())
    create.mockResolvedValueOnce(session(true) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    return manager
  }

  it('resolves to undefined instead of hanging when the bootstrap GET stalls past the timeout', async () => {
    const manager = await loggedInManager()
    vi.useFakeTimers()
    // A black-hole connection: never settles on its own, but honors the abort signal.
    vi.stubGlobal('fetch', (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'))
        })
      })
    })
    try {
      const pending = manager.fetchLiveChatBootstrap(
        'cont-token',
        manager.identityEpoch,
        'vid12345678'
      )
      await vi.advanceTimersByTimeAsync(6000)
      await expect(pending).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns the parsed page snapshot, unaffected by the debug-gated held count', async () => {
    const manager = await loggedInManager()
    const html =
      '<script>window["ytInitialData"] = {"x":1,"r":"liveChatAutoModMessageRenderer"};</script>'
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(html, { status: 200 })))

    await expect(
      manager.fetchLiveChatBootstrap('cont-token', manager.identityEpoch, 'vid12345678')
    ).resolves.toEqual({
      x: 1,
      r: 'liveChatAutoModMessageRenderer'
    })
  })

  it('recovers from a 401 on the bootstrap GET, then returns the retried snapshot', async () => {
    const manager = newManager(new FakeStore())
    // The refused session is one YouTube reports signed out; the rebuilt one is signed in.
    create
      .mockResolvedValueOnce(staleSession(session(true)) as never) // login
      .mockResolvedValueOnce(withAccountMenu(session(true)) as never) // rebuild after the rotate
    await manager.setCookies('SAPISID=abc; SID=xyz')

    const html = '<script>window["ytInitialData"] = {"ok":true};</script>'
    let liveChatHits = 0
    vi.stubGlobal('fetch', (input: unknown) => {
      const url = String(input)
      if (url.includes('/live_chat?')) {
        liveChatHits += 1
        // First GET is rejected by a stale rotating cookie; after the rotate the retry succeeds.
        return Promise.resolve(
          liveChatHits === 1
            ? new Response('', { status: 401 })
            : new Response(html, { status: 200 })
        )
      }
      if (url.includes('RotateCookiesPage')) {
        return Promise.resolve(new Response("init('-1', 0.0)", { status: 200 }))
      }
      return Promise.resolve(new Response('', { status: 200 }))
    })

    await expect(
      manager.fetchLiveChatBootstrap('cont-token', manager.identityEpoch, 'vid12345678')
    ).resolves.toEqual({
      ok: true
    })
    expect(liveChatHits).toBe(2)
  })
})

describe('YouTubeAuthManager.runHeldAction', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const encodeToken = (endpoint: unknown): string =>
    Buffer.from(JSON.stringify(endpoint), 'utf8').toString('base64')

  async function loggedIn(execute: ReturnType<typeof vi.fn>): Promise<YouTubeAuthManager> {
    const manager = newManager(new FakeStore())
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    return manager
  }

  it('replays a moderation held token via live_chat/moderate', async () => {
    const execute = vi.fn().mockResolvedValue(MODERATED)
    const manager = await loggedIn(execute)

    await manager.runHeldAction(encodeToken({ moderateLiveChatEndpoint: { params: 'SHOW' } }))

    expect(execute).toHaveBeenCalledWith('live_chat/moderate', { params: 'SHOW', parse: false })
  })

  it('says a held action YouTube answered without its success marker is unconfirmed', async () => {
    const execute = vi.fn().mockResolvedValue(UNCONFIRMED)
    const manager = await loggedIn(execute)

    await expect(
      manager.runHeldAction(encodeToken({ moderateLiveChatEndpoint: { params: 'SHOW' } }))
    ).rejects.toThrow('YouTube did not confirm this — check the chat before trying again')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rejects a held token that is not a moderation action, executing nothing (S2-6)', async () => {
    const execute = vi.fn()
    const manager = await loggedIn(execute)

    await expect(
      manager.runHeldAction(encodeToken({ urlEndpoint: { url: 'https://evil/' } }))
    ).rejects.toThrow(/no longer available/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a malformed token', async () => {
    const execute = vi.fn()
    const manager = await loggedIn(execute)

    await expect(manager.runHeldAction('@@not-base64-json@@')).rejects.toThrow(
      /no longer available/
    )
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('YouTubeAuthManager cookie rotation', () => {
  beforeEach(() => {
    create.mockReset()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rotates the session via RotateCookies only after a restore fails auth, then recovers', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const url = String(input)
        calls.push({ url, init })
        const body = url.includes('RotateCookiesPage')
          ? "init('-987654321', 0.0, 1.0, 0.0, 600.0)"
          : ''
        return Promise.resolve(new Response(body, { status: 200 }))
      })
    )

    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const manager = newManager(store)
    create
      // First validation fails auth (stale rotating token); after rotation it succeeds.
      .mockResolvedValueOnce({
        session: { logged_in: true },
        account: { getInfo: vi.fn().mockRejectedValue(AUTH_401) }
      } as never)
      .mockResolvedValueOnce(instanceWith([accountItem({ name: 'Me', selected: true })]) as never)

    await manager.init()

    const post = calls.find((call) => call.url === 'https://accounts.youtube.com/RotateCookies')
    expect(post?.init?.method).toBe('POST')
    expect(String(post?.init?.body)).toContain('-987654321')
    expect(manager.isLoggedIn).toBe(true)
  })

  it('does not rotate when the restored session still authenticates', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        calls.push(String(input))
        return Promise.resolve(new Response('', { status: 200 }))
      })
    )

    const store = new FakeStore()
    store.set('youtube', { cookie: 'SAPISID=abc; SID=xyz' })
    const manager = newManager(store)
    create.mockResolvedValueOnce(
      instanceWith([accountItem({ name: 'Me', selected: true })]) as never
    )

    await manager.init()

    expect(calls.some((url) => url.includes('RotateCookies'))).toBe(false)
    expect(manager.isLoggedIn).toBe(true)
  })
})

describe('YouTubeAuthManager.checkSendRestriction', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function loggedInManager(execute: ReturnType<typeof vi.fn>): Promise<YouTubeAuthManager> {
    const manager = newManager(new FakeStore())
    create.mockResolvedValueOnce({
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    } as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    return manager
  }

  function chatResponse(actionPanel: unknown): unknown {
    return { data: { continuationContents: { liveChatContinuation: { actionPanel } } } }
  }

  it('reports the reason when chat participation is restricted', async () => {
    const execute = vi.fn().mockResolvedValue(
      chatResponse({
        liveChatRestrictedParticipationRenderer: {
          message: { runs: [{ text: 'Subscribers-only mode' }] }
        }
      })
    )
    const manager = await loggedInManager(execute)

    await expect(manager.checkSendRestriction('cont-token')).resolves.toBe('Subscribers-only mode')
    expect(execute).toHaveBeenCalledWith('live_chat/get_live_chat', {
      continuation: 'cont-token',
      parse: false
    })
  })

  it('returns undefined when the user can chat (message input present)', async () => {
    const execute = vi.fn().mockResolvedValue(chatResponse({ liveChatMessageInputRenderer: {} }))
    const manager = await loggedInManager(execute)

    await expect(manager.checkSendRestriction('cont-token')).resolves.toBeUndefined()
  })

  it('returns undefined when the probe fails, so sending is never blocked', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('network'))
    const manager = await loggedInManager(execute)

    await expect(manager.checkSendRestriction('cont-token')).resolves.toBeUndefined()
  })

  it('returns undefined when not logged in', async () => {
    const manager = newManager(new FakeStore())
    await expect(manager.checkSendRestriction('cont-token')).resolves.toBeUndefined()
  })

  it('recovers from a stale-auth 401 and reports the restriction after the rebuild', async () => {
    const manager = newManager(new FakeStore())
    // The refused session is one YouTube reports signed out; the rebuilt one is signed in.
    create
      .mockResolvedValueOnce(
        staleSession({
          session: { logged_in: true },
          account: { getInfo: vi.fn().mockResolvedValue([]) },
          actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
        }) as never
      )
      .mockResolvedValueOnce(
        withAccountMenu({
          session: { logged_in: true },
          account: { getInfo: vi.fn().mockResolvedValue([]) },
          actions: {
            execute: vi.fn().mockResolvedValue(
              chatResponse({
                liveChatRestrictedParticipationRenderer: {
                  message: { runs: [{ text: 'Members-only mode' }] }
                }
              })
            )
          }
        }) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    await expect(manager.checkSendRestriction('cont-token')).resolves.toBe('Members-only mode')
    expect(create).toHaveBeenCalledTimes(2)
  })
})

describe('YouTubeAuthManager.getEmojiCatalog', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('recovers from a stale-auth 401 and returns the catalog after the rebuild', async () => {
    const manager = newManager(new FakeStore())
    const emojiResponse = {
      data: {
        continuationContents: {
          liveChatContinuation: {
            actionPanel: {
              liveChatMessageInputRenderer: {
                emojiPickerRenderer: {
                  categories: [
                    {
                      emojiPickerCategoryRenderer: {
                        emojiIds: ['x'],
                        categoryId: 'c',
                        emoji: [
                          {
                            emojiId: 'room/abc',
                            shortcuts: [':kappa:'],
                            image: { thumbnails: [{ url: 'http://e/kappa.png' }] }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      }
    }
    // The refused session is one YouTube reports signed out; the rebuilt one is signed in.
    create
      .mockResolvedValueOnce(
        staleSession({
          session: { logged_in: true },
          account: { getInfo: vi.fn().mockResolvedValue([]) },
          actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
        }) as never
      )
      .mockResolvedValueOnce(
        withAccountMenu({
          session: { logged_in: true },
          account: { getInfo: vi.fn().mockResolvedValue([]) },
          actions: { execute: vi.fn().mockResolvedValue(emojiResponse) }
        }) as never
      )
    await manager.setCookies('SAPISID=abc; SID=xyz')

    const emojis = await manager.getEmojiCatalog('cont-token')
    expect(emojis.length).toBeGreaterThan(0)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('returns [] when logged out', async () => {
    await expect(newManager(new FakeStore()).getEmojiCatalog('cont-token')).resolves.toEqual([])
  })
})

describe('YouTubeAuthManager init/auth-change races', () => {
  beforeEach(() => {
    create.mockReset()
  })

  it('a slow failing restore cannot wipe the cookies a fresh login just persisted', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SID=stale' })
    const manager = newManager(store)

    let rejectRestore!: (error: Error) => void
    create.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRestore = reject
        }) as never
    )
    const restoring = manager.init()

    // The user pastes fresh cookies while the restore crawls along on a bad network.
    create.mockResolvedValueOnce(session(true) as never)
    await manager.setCookies('SAPISID=new; SID=new')
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=new; SID=new' })

    // The original restore now fails auth — its cleanup must be a stale no-op.
    rejectRestore(new Error('Request failed with status code 401'))
    await restoring

    expect(manager.isLoggedIn).toBe(true)
    expect(store.get('youtube')).toEqual({ cookie: 'SAPISID=new; SID=new' })
  })

  it('a restore that completes after logout cannot resurrect the session', async () => {
    const store = new FakeStore()
    store.set('youtube', { cookie: 'SID=stale' })
    const manager = newManager(store)

    let resolveRestore!: (value: unknown) => void
    create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRestore = resolve
        }) as never
    )
    const restoring = manager.init()

    manager.logout()
    resolveRestore(instanceWith([]))
    await restoring

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
  })
})

describe('extractYtInitialData (live_chat page bootstrap)', () => {
  it('extracts the embedded ytInitialData object', () => {
    const html = `<html><script>var ytInitialData = {"a":1,"b":{"c":"x"}};</script></html>`
    expect(extractYtInitialData(html)).toEqual({ a: 1, b: { c: 'x' } })
  })

  it('is not unbalanced by braces inside a message string', () => {
    // A chat message containing braces must not end the object scan early.
    const html = `window["ytInitialData"] = {"msg":"a } b { c","ok":true};\n</script>`
    expect(extractYtInitialData(html)).toEqual({ msg: 'a } b { c', ok: true })
  })

  it('handles an escaped quote inside a string', () => {
    const html = `ytInitialData = {"t":"say \\"hi\\" }","n":2};`
    expect(extractYtInitialData(html)).toEqual({ t: 'say "hi" }', n: 2 })
  })

  it('returns undefined when the marker is absent or the slice is not JSON', () => {
    expect(extractYtInitialData('<html>no data here</html>')).toBeUndefined()
    expect(extractYtInitialData('ytInitialData = {not valid json}')).toBeUndefined()
  })
})

const PANEL_403 = new Error(
  'Request to https://www.youtube.com/youtubei/v1/get_panel?prettyPrint=false&alt=json failed with status code 403'
)

describe('YouTubeAuthManager channel-activity panel', () => {
  const CHANNEL = 'UCcccccccccccccccccccccc'
  const AUTHOR = 'UCaaaaaaaaaaaaaaaaaaaaaa'
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    create.mockReset()
    fetchSpy = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function panelInstance(execute: ReturnType<typeof vi.fn>): unknown {
    return {
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute }
    }
  }

  // YouTube answers this panel with HTTP 403 to every account that doesn't moderate the chat,
  // signed in or not (owner-run probe, same request builder as the app). For a session the
  // account menu confirms as signed in that is a refusal, not an aged-out cookie: it must not
  // rotate the cookies or announce an identity change.
  it('reports a panel refused to a signed-in session without rotating or rebuilding', async () => {
    const onChange = vi.fn()
    const manager = newManagerWith(new FakeStore(), onChange)
    create.mockResolvedValue(
      withAccountMenu(panelInstance(vi.fn().mockRejectedValue(PANEL_403))) as never
    )
    await manager.setCookies('SAPISID=abc; SID=xyz')
    onChange.mockClear()
    fetchSpy.mockClear()

    await expect(manager.readChannelActivity(CHANNEL, 'aaaaaaaaaaa', AUTHOR)).resolves.toEqual({
      kind: 'refused'
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('tells signed out, failed and answered apart', async () => {
    const manager = newManager(new FakeStore())
    await expect(manager.readChannelActivity(CHANNEL, 'aaaaaaaaaaa', AUTHOR)).resolves.toEqual({
      kind: 'logged-out'
    })
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce({ data: { ok: 1 } })
    create.mockResolvedValue(panelInstance(execute) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    await expect(manager.readChannelActivity(CHANNEL, 'aaaaaaaaaaa', AUTHOR)).resolves.toEqual({
      kind: 'failed'
    })
    await expect(manager.readChannelActivity(CHANNEL, 'aaaaaaaaaaa', AUTHOR)).resolves.toEqual({
      kind: 'panel',
      data: { ok: 1 }
    })
  })
})

describe('YouTubeAuthManager rebuild after the login changed', () => {
  beforeEach(() => {
    create.mockReset()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** A create that stays pending until `release` is called. */
  function heldCreate(instance: unknown): { release: () => void } {
    let release: () => void = () => {}
    create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(instance as never)
        })
    )
    return { release: () => release() }
  }

  it('does not reinstall a session when the user logs out during a read recovery', async () => {
    const onChange = vi.fn()
    const store = new FakeStore()
    const manager = newManagerWith(store, onChange)
    // A session whose reads are refused and that YouTube reports signed out: a read recovers it.
    const stale = {
      session: { logged_in: true },
      account: { getInfo: vi.fn().mockResolvedValue([]) },
      actions: { execute: vi.fn().mockRejectedValue(AUTH_401) }
    }
    create.mockResolvedValueOnce(staleSession(stale) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    const held = heldCreate(withAccountMenu(session(true)))
    onChange.mockClear()

    const recovery = manager.getMessageActions('menu-token')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    manager.logout()
    held.release()
    await recovery

    expect(manager.isLoggedIn).toBe(false)
    expect(store.get('youtube')).toBeUndefined()
    // Only logout's own notification: the stale rebuild must not reconnect readers as signed in.
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('does not send after the user logs out during a send’s recovery', async () => {
    const manager = newManager(new FakeStore())
    const retried = vi.fn(() =>
      Promise.resolve(rawResponse({ actions: [{ addChatItemAction: {} }] }))
    )
    create.mockResolvedValueOnce(sendInstance(() => Promise.reject(AUTH_401)) as never)
    await manager.setCookies('SAPISID=abc; SID=xyz')
    const held = heldCreate(withAccountMenu(sendInstance(retried)))

    const send = manager.sendMessage('vid12345678', undefined, 'hello')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    manager.logout()
    held.release()

    await expect(send).rejects.toThrow(/changed/)
    expect(retried).not.toHaveBeenCalled()
    expect(manager.isLoggedIn).toBe(false)
  })
})
