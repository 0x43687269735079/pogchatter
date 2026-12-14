import type { Dispatcher } from 'undici'
import { isLoopbackUrl } from '@main/net/origin'
import { currentRequestSignal } from '@main/net/requestSignal'

let dispatcherPromise: Promise<Dispatcher> | undefined

/** The configured proxy URL, or undefined when none is set. */
export function proxyUrl(): string | undefined {
  const url = process.env['PROXY_URL']?.trim()
  return url !== undefined && url !== '' ? url : undefined
}

/**
 * The configured proxy URL reduced to `protocol//host` for logging, or undefined when none is set.
 * Credentials, path, query and fragment never reach a log line; an unparseable value logs as
 * `'[invalid-proxy-url]'` rather than verbatim.
 */
export function redactedProxyUrl(): string | undefined {
  const url = proxyUrl()
  if (url === undefined) {
    return undefined
  }
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return '[invalid-proxy-url]'
  }
}

/**
 * Whether the TLS-verification bypass is active. Honored only for a loopback proxy, since
 * disabling cert checks for a remote proxy would let it MITM credentialed traffic.
 */
export function proxyIgnoresCert(): boolean {
  const url = proxyUrl()
  return url !== undefined && process.env['PROXY_IGNORE_CERT'] === 'true' && isLoopbackUrl(url)
}

/**
 * Build the upstream-proxy dispatcher, once.
 *
 * undici is imported lazily, only when `PROXY_URL` is set: merely importing the bundled copy
 * registers it as the process-wide dispatcher for Node's built-in fetch (a cross-version
 * global hijack of Electron's internal undici), which a normal launch must never trigger.
 *
 * `PROXY_URL` — e.g. `http://127.0.0.1:8080` — routes every outbound HTTP call
 * through a debugging proxy (Burp, mitmproxy, Charles) so requests and raw
 * responses can be inspected. `PROXY_IGNORE_CERT=true` accepts the proxy's
 * man-in-the-middle TLS certificate (required to read HTTPS bodies); it disables
 * upstream certificate verification, so it's restricted to a loopback proxy.
 */
function proxyDispatcher(url: string): Promise<Dispatcher> {
  if (dispatcherPromise === undefined) {
    dispatcherPromise = import('undici').then(({ ProxyAgent }) =>
      proxyIgnoresCert()
        ? new ProxyAgent({ uri: url, requestTls: { rejectUnauthorized: false } })
        : new ProxyAgent(url)
    )
  }
  return dispatcherPromise
}

/**
 * Drop-in `fetch` that routes through the configured upstream proxy when
 * `PROXY_URL` is set, and behaves exactly like the global `fetch` otherwise.
 * Every outbound HTTP call in the app goes through this so a single env var
 * makes all traffic (YouTube InnerTube, emote APIs, Twitch OAuth/Helix) visible
 * to a debugging proxy. (Twitch IRC runs over a WebSocket and isn't covered.)
 *
 * The request also follows the ambient request signal (see `withRequestSignal`), merged with its
 * own: aborting either rejects the fetch, or the body read once the response has arrived.
 */
export const proxiedFetch: typeof fetch = async (input, init) => {
  const signal = requestSignal(input, init)
  const signalled = signal === undefined ? init : { ...init, signal }
  const url = proxyUrl()
  if (url === undefined) {
    signal?.throwIfAborted()
    return fetch(input, signalled)
  }
  const agent = await proxyDispatcher(url)
  // The dispatcher may have taken a while to build: never dispatch for a caller already gone.
  signal?.throwIfAborted()
  // `dispatcher` is undici's RequestInit extension (it routes this request via the
  // proxy) and isn't part of the DOM RequestInit type, so assert through unknown.
  return fetch(input, { ...signalled, dispatcher: agent } as unknown as RequestInit)
}

/**
 * The ambient request signal merged with the request's own (`init.signal`, else the `Request`'s,
 * which `init.signal` would otherwise replace); undefined without an ambient signal, when the
 * request is passed on untouched.
 */
function requestSignal(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined
): AbortSignal | undefined {
  const ambient = currentRequestSignal()
  if (ambient === undefined) {
    return undefined
  }
  const own = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  return own === undefined ? ambient : AbortSignal.any([ambient, own])
}
