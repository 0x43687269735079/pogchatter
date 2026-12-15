/**
 * POGCHATTER_SEND_DEBUG send tracing through the real send path: honoured only in a development
 * build, and even then it prints segment counts and timing, never the message text or the client
 * message id, and a proxy only as scheme://host.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

const electron = vi.hoisted(() => ({ packaged: false }))
vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return electron.packaged
    }
  }
}))
vi.mock('youtubei.js', () => ({ Innertube: { create: vi.fn() } }))
// proxiedFetch builds an undici ProxyAgent when PROXY_URL is set; keep it inert.
vi.mock('undici', () => ({ ProxyAgent: class {} }))

import { Innertube } from 'youtubei.js'
import type { AuthStore } from '@main/auth/AuthStore'
import { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'

const create = vi.mocked(Innertube.create)

const MESSAGE = 'a private sentence :wave: with an emoji'
const EMOJI_ID = 'UCsynthStreamer00000000A/synthEmojiId00000000000'
const SEND_URL = 'https://www.youtube.com/youtubei/v1/live_chat/send_message'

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

/**
 * A logged-in manager whose send_message `execute` posts the request body through the fetch the
 * manager handed to Innertube.create, as youtubei.js does. Returns the client message ids sent.
 * The login asks the account menu whether the session is signed in; the fake says it is.
 */
async function loggedInManager(): Promise<{ manager: YouTubeAuthManager; clientIds: string[] }> {
  const clientIds: string[] = []
  const execute = vi.fn(async (path: string, payload: Record<string, unknown>) => {
    if (path === '/account/account_menu') {
      return { success: true, status_code: 200, data: { accountName: { simpleText: 'Me' } } }
    }
    clientIds.push(String(payload['clientMessageId']))
    const options = create.mock.calls.at(-1)?.[0] as { fetch: typeof fetch }
    const body = JSON.stringify({
      richMessage: payload['richMessage'],
      clientMessageId: payload['clientMessageId']
    })
    await options.fetch(SEND_URL, { method: 'POST', body })
    return { success: true, status_code: 200, data: { actions: [{ addChatItemAction: {} }] } }
  })
  create.mockResolvedValueOnce({
    session: { logged_in: true },
    account: { getInfo: vi.fn().mockResolvedValue([]) },
    actions: { execute }
  } as never)
  const manager = new YouTubeAuthManager(
    new FakeStore() as unknown as AuthStore,
    'UA',
    () => undefined,
    () => {}
  )
  await manager.setCookies('SAPISID=abc; SID=xyz')
  return { manager, clientIds }
}

function sendLines(log: MockInstance<typeof console.log>): string[] {
  return log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[send]'))
}

describe('YouTube send tracing (POGCHATTER_SEND_DEBUG)', () => {
  let log: MockInstance<typeof console.log>

  beforeEach(() => {
    create.mockReset()
    electron.packaged = false
    vi.stubEnv('POGCHATTER_SEND_DEBUG', '1')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 200 })))
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('produces no send trace in a packaged build even with the flag set', async () => {
    electron.packaged = true
    const { manager } = await loggedInManager()

    await manager.sendMessage('synthVid00A', 'UCsynthStreamer00000000A', MESSAGE)

    expect(sendLines(log)).toEqual([])
  })

  it('traces counts and timing in a dev build, never the text, client id or proxy secrets', async () => {
    vi.stubEnv('PROXY_URL', 'http://user:hunter2@127.0.0.1:8080/path?token=abc#frag')
    const { manager, clientIds } = await loggedInManager()

    await manager.sendMessage(
      'synthVid00A',
      'UCsynthStreamer00000000A',
      MESSAGE,
      new Map([[':wave:', EMOJI_ID]])
    )

    const lines = sendLines(log)
    expect(lines).toContain('[send] youtube: send_message body segments=3 emoji=1')
    expect(lines.some((line) => line.endsWith('[via proxy http://127.0.0.1:8080]'))).toBe(true)
    expect(lines.some((line) => /send_message request \d+ms$/.test(line))).toBe(true)
    expect(clientIds).toHaveLength(1)
    const trace = lines.join('\n')
    const leaks = [
      'private sentence',
      'with an',
      'synthEmojiId',
      clientIds[0] ?? 'missing',
      'hunter2',
      'user:',
      'token',
      '/path',
      '#frag'
    ]
    for (const leak of leaks) {
      expect(trace).not.toContain(leak)
    }
  })
})
