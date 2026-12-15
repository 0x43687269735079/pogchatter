import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hookRuntime } from '@renderer/__fixtures__/hookRuntime'
import { emoteRetryBus } from '@renderer/emoteRetry'

// The component runs under a stand-in for React's hook runtime (see the fixture).
vi.mock('react', async () => (await import('@renderer/__fixtures__/hookRuntime')).reactHooks)

const { EmoteImg } = await import('@renderer/components/EmoteImg')

interface ImgProps {
  onLoad: () => void
  onError: () => void
}

/** Render the emote and give back its `<img>` element (the fragment's first child). */
function render(): ReactElement<ImgProps> {
  const output = hookRuntime.render(() =>
    EmoteImg({
      url: 'https://cdn.7tv.app/emote/01HMOSSHOP0000000000000000/1x.webp',
      code: 'mossHop',
      className: 'pc-emote'
    })
  ) as ReactElement<{ children: [ReactElement<ImgProps>, unknown] }>
  return output.props.children[0]
}

describe('EmoteImg retry signal', () => {
  afterEach(() => {
    hookRuntime.unmount()
    vi.useRealTimers()
  })

  it('leaves a loaded image as it is when the retry signal fires', () => {
    const before = render()
    before.props.onLoad()
    render()

    emoteRetryBus.signalRefresh()
    expect(render().key).toBe(before.key)
  })

  it('loads a broken image again when the retry signal fires', () => {
    vi.useFakeTimers()
    const before = render()
    before.props.onError()
    render()

    emoteRetryBus.signalRefresh()
    expect(render().key).not.toBe(before.key)
  })

  it('stops reloading on the signal once the image has loaded again', () => {
    vi.useFakeTimers()
    render().props.onError()
    render()
    emoteRetryBus.signalRefresh()
    const recovered = render()
    recovered.props.onLoad()
    render()

    emoteRetryBus.signalRefresh()
    expect(render().key).toBe(recovered.key)
  })
})
