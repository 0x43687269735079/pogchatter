import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  type ChannelEmote,
  type ColumnEmotes,
  type Favourite,
  MAX_FAVOURITES,
  MAX_HIDDEN_SEVENTV_SETS
} from '@shared/model'
import {
  EmojiPicker,
  favouriteOutcome,
  focusAfterRemoval,
  hiddenSetOutcome,
  outcomeText,
  starKeyAction
} from '@renderer/components/EmojiPicker'

const MOSS = 'twitch:41000001'
const COLUMN_EMOTES: ColumnEmotes = {
  channel: MOSS,
  sources: [
    { key: MOSS, origin: 'channel', label: 'This channel', sevenTvHidden: false, hideKey: MOSS }
  ],
  emotes: [
    {
      code: 'mossWAVE',
      url: 'https://cdn.7tv.app/emote/01HMOSSWAVE000000000000000/1x.webp',
      provider: '7tv',
      animated: false,
      origin: 'channel',
      source: MOSS
    }
  ]
}
const STARRED: Favourite = {
  kind: 'emote',
  code: 'mossWAVE',
  provider: '7tv',
  url: 'https://cdn.7tv.app/emote/01HMOSSWAVE000000000000000/1x.webp',
  animated: false
}

/** The picker's markup, opened on the Favourites tab when `favourites` holds any. */
function markup(
  onPick: ((insert: string) => void) | undefined,
  favourites: Favourite[],
  columnEmotes: ColumnEmotes = COLUMN_EMOTES
): string {
  return renderToStaticMarkup(
    createElement(EmojiPicker, {
      catalog: undefined,
      columnEmotes,
      favourites,
      emoteProviders: { sevenTv: true, bttv: true, ffz: true },
      onToggleFavourite: () => {},
      hiddenSetCount: 0,
      onToggleHiddenSet: () => {},
      onPick,
      onClose: () => {}
    })
  )
}

/** Each picker cell's opening tag. */
function cells(html: string): string[] {
  return html.match(/<button[^>]*class="pc-picker-cell[^"]*"[^>]*>/g) ?? []
}

describe('EmojiPicker without a place to insert', () => {
  it('marks every cell as inserting nothing and says why, without greying it', () => {
    for (const favourites of [[], [STARRED]]) {
      const found = cells(markup(undefined, favourites))
      expect(found).toHaveLength(1)
      for (const cell of found) {
        expect(cell).toContain('aria-disabled="true"')
        expect(cell).toContain('title="mossWAVE (read-only column: a click inserts nothing)"')
        expect(cell).not.toContain('pc-picker-cell off')
      }
    }
  })

  it('still offers to hide the 7TV set', () => {
    expect(markup(undefined, [])).toMatch(/<button type="button" class="pc-x">Hide<\/button>/)
  })

  it('leaves the cells of a picker that can insert as they were', () => {
    const insert = (): void => {}
    for (const favourites of [[], [STARRED]]) {
      const found = cells(markup(insert, favourites))
      expect(found).toHaveLength(1)
      for (const cell of found) {
        expect(cell).not.toContain('aria-disabled')
        expect(cell).toContain('title="mossWAVE"')
      }
    }
  })
})

describe('EmojiPicker 7TV set headers', () => {
  const ACCOUNT_EMOTE: ChannelEmote = {
    code: 'accWAVE',
    url: 'https://cdn.7tv.app/emote/01HACCWAVE0000000000000000/1x.webp',
    provider: '7tv',
    animated: false,
    origin: 'user',
    source: 'user'
  }

  /** Each 7TV set header's label, count and button, in order. */
  function sevenTvHeads(columnEmotes: ColumnEmotes): string[] {
    const html = markup(undefined, [], columnEmotes)
    return (html.match(/<div class="pc-picker-sethead">7TV[^]*?<\/div>/g) ?? []).map((head) =>
      head
        .replaceAll(/<[^>]*>/g, ' ')
        .replaceAll(/\s+/g, ' ')
        .trim()
    )
  }

  it('shows one Show on your own channel, where your emotes are the channel set', () => {
    const hidden = { sevenTvHidden: true, hideKey: MOSS, showKeys: [MOSS] }
    const own: ColumnEmotes = {
      channel: MOSS,
      sources: [
        { key: MOSS, origin: 'channel', label: 'This channel', ...hidden },
        { key: 'user', origin: 'user', label: 'Your emotes', ...hidden }
      ],
      emotes: []
    }
    expect(sevenTvHeads(own)).toEqual(['7TV · This channel hidden Show'])
  })

  it('shows one Show for a set hidden by two stored accounts that share it', () => {
    const MOSS_YOUTUBE = 'youtube:UCmossflowerAAAAAAAAAAAA'
    const hidden = { sevenTvHidden: true, showKeys: [MOSS, MOSS_YOUTUBE] }
    const twins: ColumnEmotes = {
      channel: MOSS,
      sources: [
        { key: MOSS, origin: 'channel', label: 'This channel', hideKey: MOSS, ...hidden },
        {
          key: MOSS_YOUTUBE,
          origin: 'linked',
          label: 'Moss Flower (YouTube)',
          hideKey: MOSS_YOUTUBE,
          ...hidden
        }
      ],
      emotes: []
    }
    expect(sevenTvHeads(twins)).toEqual(['7TV · This channel hidden Show'])
  })

  it('offers no button for a set without a hide key, even in a column with a channel', () => {
    const withGlobal: ColumnEmotes = {
      channel: MOSS,
      sources: [
        { key: 'user', origin: 'user', label: 'Your emotes', sevenTvHidden: false },
        { key: 'global', origin: 'global', label: 'Global', sevenTvHidden: false }
      ],
      emotes: [
        ACCOUNT_EMOTE,
        { ...ACCOUNT_EMOTE, code: 'globWAVE', origin: 'global', source: 'global' }
      ]
    }
    expect(sevenTvHeads(withGlobal)).toEqual(['7TV · Your emotes 1', '7TV · Global 1'])
  })
})

describe('EmojiPicker status line', () => {
  it('sits after the grid, outside it, empty until something happens, with no in-grid notice', () => {
    for (const favourites of [[], [STARRED]]) {
      const html = markup(() => {}, favourites)
      expect(html.endsWith('<div class="pc-picker-status" role="status"></div></div>')).toBe(true)
      expect(html).not.toContain('role="alert"')
    }
  })
})

describe('favouriteOutcome', () => {
  const WAVE: Favourite = { kind: 'emoji', native: '👋' }

  it('names what was starred or unstarred: an emote by its code, an emoji by itself', () => {
    expect(favouriteOutcome(STARRED, false, 0)).toEqual({ kind: 'starred', label: 'mossWAVE' })
    expect(favouriteOutcome(WAVE, true, 3)).toEqual({ kind: 'unstarred', label: '👋' })
  })

  it('refuses a star at the cap, but never an unstar', () => {
    expect(favouriteOutcome(STARRED, false, MAX_FAVOURITES)).toEqual({ kind: 'favourites-full' })
    expect(favouriteOutcome(STARRED, false, MAX_FAVOURITES - 1)).toEqual({
      kind: 'starred',
      label: 'mossWAVE'
    })
    expect(favouriteOutcome(STARRED, true, MAX_FAVOURITES)).toEqual({
      kind: 'unstarred',
      label: 'mossWAVE'
    })
  })
})

describe('hiddenSetOutcome', () => {
  it('refuses a hide at the cap, and lets a show or a hide below it through unreported', () => {
    expect(hiddenSetOutcome(false, MAX_HIDDEN_SEVENTV_SETS)).toEqual({ kind: 'hidden-sets-full' })
    expect(hiddenSetOutcome(false, MAX_HIDDEN_SEVENTV_SETS - 1)).toBeUndefined()
    expect(hiddenSetOutcome(true, MAX_HIDDEN_SEVENTV_SETS)).toBeUndefined()
  })
})

describe('outcomeText', () => {
  it('says what the last toggle did, and nothing before one', () => {
    expect(outcomeText(undefined)).toBe('')
    expect(outcomeText({ kind: 'starred', label: 'mossWAVE' })).toBe('Starred mossWAVE.')
    expect(outcomeText({ kind: 'unstarred', label: '👋' })).toBe('Unstarred 👋.')
    expect(outcomeText({ kind: 'favourites-full' })).toBe(
      `${MAX_FAVOURITES} favourites already. Unstar one to star another.`
    )
    expect(outcomeText({ kind: 'hidden-sets-full' })).toBe(
      `${MAX_HIDDEN_SEVENTV_SETS} 7TV sets are hidden already. Show one to hide another.`
    )
  })
})

describe('starKeyAction', () => {
  it('toggles on Shift+Enter, and swallows its auto-repeat so holding it toggles once', () => {
    expect(starKeyAction({ key: 'Enter', shiftKey: true, repeat: false })).toBe('toggle')
    expect(starKeyAction({ key: 'Enter', shiftKey: true, repeat: true })).toBe('swallow')
  })

  it('swallows every repeated Enter, so a held Enter never inserts', () => {
    expect(starKeyAction({ key: 'Enter', shiftKey: false, repeat: true })).toBe('swallow')
  })

  it('swallows the repeats a neighbour receives after Shift is released mid-repeat', () => {
    const held = [
      { key: 'Enter', shiftKey: true, repeat: false },
      { key: 'Enter', shiftKey: true, repeat: true },
      { key: 'Enter', shiftKey: false, repeat: true },
      { key: 'Enter', shiftKey: false, repeat: true }
    ]
    expect(held.map(starKeyAction)).toEqual(['toggle', 'swallow', 'swallow', 'swallow'])
  })

  it('leaves a fresh Enter to insert, and other keys and their repeats to the grid', () => {
    expect(starKeyAction({ key: 'Enter', shiftKey: false, repeat: false })).toBeUndefined()
    expect(starKeyAction({ key: 'ArrowDown', shiftKey: true, repeat: false })).toBeUndefined()
    expect(starKeyAction({ key: 'ArrowDown', shiftKey: false, repeat: true })).toBeUndefined()
  })
})

describe('focusAfterRemoval', () => {
  it('moves to the next tile, or the previous one for the last, or the search for the only one', () => {
    expect(focusAfterRemoval(3, 1)).toBe(2)
    expect(focusAfterRemoval(3, 0)).toBe(1)
    expect(focusAfterRemoval(3, 2)).toBe(1)
    expect(focusAfterRemoval(1, 0)).toBeUndefined()
  })
})
