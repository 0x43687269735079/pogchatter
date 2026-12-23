import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthState } from '@shared/model'
import { Titlebar } from '@renderer/components/Titlebar'

const noop = (): void => undefined

function render(auth: Partial<AuthState>): string {
  return renderToStaticMarkup(
    createElement(Titlebar, {
      auth: {
        twitch: { configured: true, loggedIn: false },
        youtube: { loggedIn: false, channels: [] },
        credentialStorage: 'encrypted',
        ...auth
      },
      onAdd: noop,
      onSearch: noop,
      onSettings: noop,
      onTwitchLogin: noop,
      onTwitchLogout: noop,
      onYouTubeLogin: noop,
      onYouTubeLogout: noop,
      onYouTubePickChannel: noop
    })
  )
}

/** Every button's accessible name: what is left of it once a narrow window hides the words. */
const names = (html: string): string[] =>
  [...html.matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map((match) => match[1] ?? '')

describe('Titlebar', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { win: { platform: 'win32' } })
    vi.stubGlobal('__APP_VERSION__', '1.2.3')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('names each signed-in account on the one button that opens its actions', () => {
    const html = render({
      twitch: { configured: true, loggedIn: true, userName: 'quiet_otter' },
      youtube: {
        loggedIn: true,
        channels: [{ id: 'default', name: 'Loud Gecko' }],
        selectedChannelId: 'default'
      }
    })
    expect(names(html)).toEqual(
      expect.arrayContaining(['Twitch account: quiet_otter', 'YouTube account: Loud Gecko'])
    )
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(2)
  })

  it('names every button without its visible words, window controls included', () => {
    const html = render({})
    expect(names(html)).toEqual(
      expect.arrayContaining(['Log in to Twitch', 'Log in to YouTube', 'Add a channel', 'Settings'])
    )
    expect(html.match(/<button/g)).toHaveLength(names(html).length)
  })

  it('offers no Twitch login when no client is configured', () => {
    const html = render({ twitch: { configured: false, loggedIn: false } })
    expect(html).toContain('read-only')
    expect(names(html)).not.toContain('Log in to Twitch')
  })
})
