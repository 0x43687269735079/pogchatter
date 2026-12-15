import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ColumnEmotes, HiddenSevenTvSet } from '@shared/model'

import { hookRuntime as runtime } from '@renderer/__fixtures__/hookRuntime'

// The hook runs under a stand-in for React's hook runtime (see the fixture).
vi.mock('react', async () => (await import('@renderer/__fixtures__/hookRuntime')).reactHooks)

const { autocompleteAction, useEmojiInput } = await import('@renderer/useEmojiInput')

describe('autocompleteAction', () => {
  it('maps the list keys', () => {
    expect(autocompleteAction('ArrowDown', false)).toBe('next')
    expect(autocompleteAction('ArrowUp', false)).toBe('previous')
    expect(autocompleteAction('Enter', false)).toBe('choose')
    expect(autocompleteAction('Tab', false)).toBe('choose')
    expect(autocompleteAction('Escape', false)).toBe('close')
  })

  it('leaves every key to the input method mid-composition', () => {
    for (const key of ['Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'Escape']) {
      expect(autocompleteAction(key, true)).toBeUndefined()
    }
  })

  it('leaves ordinary typing alone', () => {
    expect(autocompleteAction('a', false)).toBeUndefined()
    expect(autocompleteAction(' ', false)).toBeUndefined()
  })
})

describe('useEmojiInput emote fetch', () => {
  const COLUMN = 'twitch:mossflower'
  const MOSS = 'twitch:41000001'
  const HIDE_OWN: HiddenSevenTvSet = { channel: MOSS, source: MOSS }
  const inputRef = { current: null }
  const setDraft = (): void => {}

  /** What main answers with the set shown, and with it hidden. */
  function answer(sevenTvHidden: boolean): ColumnEmotes {
    return {
      channel: MOSS,
      sources: [
        {
          key: MOSS,
          origin: 'channel',
          label: 'This channel',
          sevenTvHidden,
          hideKey: MOSS,
          ...(sevenTvHidden ? { showKeys: [MOSS] } : {})
        }
      ],
      emotes: sevenTvHidden
        ? []
        : [
            {
              code: 'mossWAVE',
              url: 'https://cdn.7tv.app/emote/mossWAVE/2x.webp',
              provider: '7tv',
              animated: false,
              origin: 'channel',
              source: MOSS
            }
          ]
    }
  }

  const getEmotes = vi.fn<(channelId: string) => Promise<ColumnEmotes>>()

  /** Render the hook as a column does, or as a caller that knows no hidden sets (the thread). */
  function render(hidden?: readonly HiddenSevenTvSet[]): ReturnType<typeof useEmojiInput> {
    return runtime.render(() =>
      hidden === undefined
        ? useEmojiInput(COLUMN, inputRef, setDraft)
        : useEmojiInput(COLUMN, inputRef, setDraft, undefined, hidden)
    )
  }

  /** Let the answers of the fetches made so far arrive. */
  async function settle(): Promise<void> {
    await Promise.all(getEmotes.mock.results.map((result) => result.value as Promise<unknown>))
    await Promise.resolve()
  }

  beforeEach(() => {
    getEmotes.mockReset().mockResolvedValue(answer(false))
    vi.stubGlobal('window', { chat: { getEmotes } })
  })
  afterEach(() => {
    runtime.unmount()
    vi.unstubAllGlobals()
  })

  it('fetches the column emotes on mount, and not again while the hidden sets are the same', async () => {
    const hidden = [HIDE_OWN]
    render(hidden)
    render(hidden)
    await settle()

    expect(getEmotes).toHaveBeenCalledTimes(1)
    expect(getEmotes).toHaveBeenCalledWith(COLUMN)
    expect(render(hidden).columnEmotes).toEqual(answer(false))
    expect(getEmotes).toHaveBeenCalledTimes(1)
  })

  it('fetches again when a set is hidden and when it is shown, holding each new answer', async () => {
    const none: HiddenSevenTvSet[] = []
    render(none)
    await settle()
    expect(render(none).columnEmotes).toEqual(answer(false))

    getEmotes.mockResolvedValue(answer(true))
    const hidden = [HIDE_OWN]
    render(hidden)
    expect(getEmotes).toHaveBeenCalledTimes(2)
    await settle()
    expect(render(hidden).columnEmotes).toEqual(answer(true))
    expect(getEmotes).toHaveBeenCalledTimes(2)

    getEmotes.mockResolvedValue(answer(false))
    const shown: HiddenSevenTvSet[] = []
    render(shown)
    expect(getEmotes).toHaveBeenCalledTimes(3)
    await settle()
    expect(render(shown).columnEmotes).toEqual(answer(false))
  })

  it('fetches again only when the hidden sets of its own channel change', async () => {
    const FERN = 'twitch:41000002'
    const none: HiddenSevenTvSet[] = []
    render(none)
    await settle()
    render(none)
    expect(getEmotes).toHaveBeenCalledTimes(1)

    // A hide in another channel's columns leaves this column's answer as it was.
    const elsewhere: HiddenSevenTvSet[] = [{ channel: FERN, source: FERN }]
    render(elsewhere)
    // A new list holding the same entries (any settings change hands one over) is no change.
    render([...elsewhere])
    expect(getEmotes).toHaveBeenCalledTimes(1)

    // A hide in this column's channel is.
    const hidden = [...elsewhere, HIDE_OWN]
    render(hidden)
    expect(getEmotes).toHaveBeenCalledTimes(2)
    await settle()

    // The same entries in another order are still no change.
    render([HIDE_OWN, ...elsewhere])
    expect(getEmotes).toHaveBeenCalledTimes(2)
  })

  it('fetches once for a caller that passes no hidden sets, however often it renders', async () => {
    render()
    render()
    render()
    await settle()

    expect(getEmotes).toHaveBeenCalledTimes(1)
  })
})
