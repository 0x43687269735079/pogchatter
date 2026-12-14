import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Track ProxyAgent construction: building one is what registers the bundled undici's global
// dispatcher machinery, so a normal (proxyless) run must never reach it.
const proxyAgent = vi.hoisted(() => ({ count: 0, args: [] as unknown[] }))
vi.mock('undici', () => ({
  ProxyAgent: class {
    constructor(arg: unknown) {
      proxyAgent.count += 1
      proxyAgent.args.push(arg)
    }
  }
}))

/**
 * `withRequestSignal` from the module graph of the proxy module loaded last: a fresh proxy module
 * reads the ambient signal from its own fresh copy of the request-signal module.
 */
let withRequestSignal: typeof import('@main/net/requestSignal').withRequestSignal

/** Fresh module per test: the dispatcher is memoized at module scope. */
async function loadProxy(): Promise<typeof import('@main/net/proxy')> {
  vi.resetModules()
  ;({ withRequestSignal } = await import('@main/net/requestSignal'))
  return await import('@main/net/proxy')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  proxyAgent.count = 0
  proxyAgent.args.length = 0
})

describe('redactedProxyUrl', () => {
  it('reduces a proxy URL to scheme://host, dropping credentials, path, query and hash', async () => {
    vi.stubEnv('PROXY_URL', 'http://user:hunter2@proxy.example.com:8080/path?token=abc#frag')
    const { redactedProxyUrl } = await loadProxy()

    expect(redactedProxyUrl()).toBe('http://proxy.example.com:8080')
  })

  it('drops a username-only credential and keeps a host without a port', async () => {
    vi.stubEnv('PROXY_URL', 'https://apikey-0123456789@proxy.example.com/')
    const { redactedProxyUrl } = await loadProxy()

    expect(redactedProxyUrl()).toBe('https://proxy.example.com')
  })

  it('keeps a legitimate loopback proxy readable', async () => {
    vi.stubEnv('PROXY_URL', 'http://127.0.0.1:8080')
    const { redactedProxyUrl } = await loadProxy()

    expect(redactedProxyUrl()).toBe('http://127.0.0.1:8080')
  })

  it('logs an unparseable value as a placeholder, never verbatim', async () => {
    vi.stubEnv('PROXY_URL', 'http://user:hunter2@[not-a-host/')
    const { redactedProxyUrl } = await loadProxy()

    expect(redactedProxyUrl()).toBe('[invalid-proxy-url]')
  })

  it('is undefined when no proxy is configured', async () => {
    vi.stubEnv('PROXY_URL', '  ')
    const { redactedProxyUrl } = await loadProxy()

    expect(redactedProxyUrl()).toBeUndefined()
  })
})

describe('proxiedFetch', () => {
  it('passes straight through to global fetch — and never touches undici — without PROXY_URL', async () => {
    vi.stubEnv('PROXY_URL', '')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()

    const response = await proxiedFetch('https://example.com/', { method: 'GET' })

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/', { method: 'GET' })
    expect(proxyAgent.count).toBe(0)
  })

  it('builds the ProxyAgent lazily and once, passing it as the request dispatcher', async () => {
    vi.stubEnv('PROXY_URL', 'http://127.0.0.1:8080')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()

    expect(proxyAgent.count).toBe(0) // importing the module constructs nothing

    await proxiedFetch('https://example.com/')
    await proxiedFetch('https://example.com/2')

    expect(proxyAgent.count).toBe(1)
    expect(proxyAgent.args[0]).toBe('http://127.0.0.1:8080')
    const init = fetchMock.mock.calls[0]?.[1] as { dispatcher?: unknown } | undefined
    expect(init?.dispatcher).toBeDefined()
  })

  it('disables upstream TLS verification only for a loopback proxy with PROXY_IGNORE_CERT', async () => {
    vi.stubEnv('PROXY_URL', 'http://127.0.0.1:8080')
    vi.stubEnv('PROXY_IGNORE_CERT', 'true')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
    const { proxiedFetch, proxyIgnoresCert } = await loadProxy()

    expect(proxyIgnoresCert()).toBe(true)
    await proxiedFetch('https://example.com/')

    expect(proxyAgent.args[0]).toEqual({
      uri: 'http://127.0.0.1:8080',
      requestTls: { rejectUnauthorized: false }
    })
  })

  it('refuses the TLS bypass for a non-loopback proxy', async () => {
    vi.stubEnv('PROXY_URL', 'http://proxy.example.com:8080')
    vi.stubEnv('PROXY_IGNORE_CERT', 'true')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
    const { proxiedFetch, proxyIgnoresCert } = await loadProxy()

    expect(proxyIgnoresCert()).toBe(false)
    await proxiedFetch('https://example.com/')

    expect(proxyAgent.args[0]).toBe('http://proxy.example.com:8080')
  })
})

describe('proxiedFetch under an ambient request signal', () => {
  /** The signal the mocked global fetch was given for its only call. */
  function dispatchedSignal(fetchMock: ReturnType<typeof vi.fn>): AbortSignal | undefined {
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0] as [unknown, RequestInit | undefined]
    return init?.signal ?? (input instanceof Request ? input.signal : undefined)
  }

  it('gives the request the ambient signal when it has none of its own', async () => {
    vi.stubEnv('PROXY_URL', '')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()
    const ambient = new AbortController()

    await withRequestSignal(ambient.signal, () => proxiedFetch('https://example.com/'))

    const signal = dispatchedSignal(fetchMock)
    expect(signal?.aborted).toBe(false)
    const reason = new Error('deadline')
    ambient.abort(reason)
    expect(signal?.aborted).toBe(true)
    expect(signal?.reason).toBe(reason)
  })

  it.each(['ambient', 'own'] as const)(
    'aborts a request that has its own signal when the %s one aborts',
    async (which) => {
      vi.stubEnv('PROXY_URL', '')
      const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
      vi.stubGlobal('fetch', fetchMock)
      const { proxiedFetch } = await loadProxy()
      const controllers = { ambient: new AbortController(), own: new AbortController() }

      await withRequestSignal(controllers.ambient.signal, () =>
        proxiedFetch('https://example.com/', { method: 'POST', signal: controllers.own.signal })
      )

      const signal = dispatchedSignal(fetchMock)
      expect(signal?.aborted).toBe(false)
      controllers[which].abort(new Error(which))
      expect(signal?.aborted).toBe(true)
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })
    }
  )

  it.each(['ambient', 'own'] as const)(
    'keeps a Request’s own signal working beside the ambient one (%s aborts)',
    async (which) => {
      vi.stubEnv('PROXY_URL', '')
      const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
      vi.stubGlobal('fetch', fetchMock)
      const { proxiedFetch } = await loadProxy()
      const controllers = { ambient: new AbortController(), own: new AbortController() }
      const request = new Request('https://example.com/', { signal: controllers.own.signal })

      await withRequestSignal(controllers.ambient.signal, () => proxiedFetch(request))

      const signal = dispatchedSignal(fetchMock)
      expect(signal?.aborted).toBe(false)
      controllers[which].abort(new Error(which))
      expect(signal?.aborted).toBe(true)
    }
  )

  it('sends nothing for a caller whose signal is already aborted', async () => {
    vi.stubEnv('PROXY_URL', '')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()
    const reason = new Error('deadline')

    await expect(
      withRequestSignal(AbortSignal.abort(reason), () => proxiedFetch('https://example.com/'))
    ).rejects.toBe(reason)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends nothing when the caller is aborted while the proxy dispatcher is being built', async () => {
    vi.stubEnv('PROXY_URL', 'http://127.0.0.1:8080')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()
    const ambient = new AbortController()
    const reason = new Error('deadline')

    const pending = withRequestSignal(ambient.signal, () => proxiedFetch('https://example.com/'))
    ambient.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('routes through the proxy with the merged signal', async () => {
    vi.stubEnv('PROXY_URL', 'http://127.0.0.1:8080')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
    const { proxiedFetch } = await loadProxy()
    const ambient = new AbortController()

    await withRequestSignal(ambient.signal, () => proxiedFetch('https://example.com/'))

    const init = fetchMock.mock.calls[0]?.[1] as { dispatcher?: unknown } | undefined
    expect(init?.dispatcher).toBeDefined()
    const signal = dispatchedSignal(fetchMock)
    ambient.abort()
    expect(signal?.aborted).toBe(true)
  })
})

describe('proxiedFetch against a server that hangs', () => {
  let server: Server | undefined

  /** Serve every request with `handler` on a loopback port; resolves with the base URL. */
  async function listen(
    handler: (request: IncomingMessage, response: ServerResponse) => void
  ): Promise<string> {
    const created = createServer(handler)
    server = created
    await new Promise<void>((resolve, reject) => {
      created.once('error', reject)
      created.listen(0, '127.0.0.1', resolve)
    })
    return `http://127.0.0.1:${(created.address() as AddressInfo).port}/`
  }

  afterEach(async () => {
    const created = server
    server = undefined
    if (created !== undefined) {
      created.closeAllConnections()
      await new Promise<void>((resolve) => {
        created.close(() => {
          resolve()
        })
      })
    }
  })

  it('rejects on abort when the response headers never arrive', async () => {
    vi.stubEnv('PROXY_URL', '')
    let received = 0
    const url = await listen(() => {
      received += 1
    })
    const { proxiedFetch } = await loadProxy()
    const ambient = new AbortController()
    const reason = new Error('deadline')

    const pending = withRequestSignal(ambient.signal, () => proxiedFetch(url))
    const settled = vi.fn()
    pending.then(settled, settled)
    await vi.waitFor(() => {
      expect(received).toBe(1)
    })
    expect(settled).not.toHaveBeenCalled()
    ambient.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  it('rejects the body read on abort when the body never ends', async () => {
    vi.stubEnv('PROXY_URL', '')
    const url = await listen((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' })
      response.write('first part, and then nothing')
    })
    const { proxiedFetch } = await loadProxy()
    const ambient = new AbortController()
    const reason = new Error('deadline')
    let status: number | undefined

    // The library reads the body itself: the caller only ever holds the outer promise.
    const pending = withRequestSignal(ambient.signal, async () => {
      const response = await proxiedFetch(url)
      status = response.status
      return await response.text()
    })
    const settled = vi.fn()
    pending.then(settled, settled)
    await vi.waitFor(() => {
      expect(status).toBe(200)
    })
    expect(settled).not.toHaveBeenCalled()
    ambient.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })
})
