import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage, Highlight } from '@shared/model'
import { MessageContextMenu } from '@renderer/components/MessageContextMenu'
import { MessageRow } from '@renderer/components/MessageRow'
import { type RenderPrefs, RenderPrefsContext } from '@renderer/renderPrefs'
import { noteKey } from '@renderer/userNotes'

function message(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    platform: 'youtube',
    channelId: 'youtube:c',
    timestamp: Date.parse('2026-12-13T20:00:00Z'),
    author: {
      id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      name: '@someviewer',
      displayName: 'Some Viewer',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hi' }],
    ...over
  }
}

const render = (m: ChatMessage): string =>
  renderToStaticMarkup(createElement(MessageRow, { message: m, palette: ['#888888'] }))

/** The review marker's tooltip in rendered markup, or undefined when there is no marker. */
function flagTitle(html: string): string | undefined {
  return /class="pc-flag-tag" title="([^"]*)"/.exec(html)?.[1]
}

describe('review markers on every kind of row', () => {
  const cards: Array<[string, Highlight]> = [
    ['Super Chat', { kind: 'superchat', displayAmount: '$5.00', color: '#1e88e5' }],
    ['Super Sticker', { kind: 'supersticker', displayAmount: '$2.00', color: '#1e88e5' }],
    ['membership', { kind: 'membership' }],
    ['gifted memberships', { kind: 'membership_gift', count: 5 }],
    ['subscription', { kind: 'subscription' }]
  ]
  for (const [label, highlight] of cards) {
    it(`shows the flag on a flagged ${label} card`, () => {
      const html = render(
        message({ highlight, flagged: true, flagReason: 'account under 7 days old' })
      )
      expect(flagTitle(html)).toBe('Flagged for review: account under 7 days old')
    })
  }
})

/** Every kind of row that renders as a card, and a plain row for comparison. */
const CARD_ROWS: Array<[string, Partial<ChatMessage>]> = [
  ['Super Chat', { highlight: { kind: 'superchat', displayAmount: '$5.00', color: '#ffca28' } }],
  ['Super Sticker', { highlight: { kind: 'supersticker', displayAmount: '$2.00' } }],
  ['membership', { highlight: { kind: 'membership', headerText: 'Welcome!' } }],
  ['milestone with text', { highlight: { kind: 'membership', notAPurchase: true } }],
  ['gifted memberships', { highlight: { kind: 'membership_gift', count: 5 }, fragments: [] }],
  ['subscription', { highlight: { kind: 'subscription' }, fragments: [] }],
  ['resub with text', { highlight: { kind: 'subscription', months: 3 } }],
  ['bits', { highlight: { kind: 'bits', amount: 100 } }],
  ['held', { held: { headerText: 'held for review', actions: [] } }]
]
const MONITORED = new Set(['youtube:UCaaaaaaaaaaaaaaaaaaaaaa'])

/** The class list of the element carrying the row's message id. */
function rowClasses(html: string): string[] {
  const tag = /<div[^>]*data-msgid="m1"[^>]*>/.exec(html)?.[0] ?? ''
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ')
}

const MARKER_CLASS = /class="(pc-(?:origin|fm-tag|mon-tag|note-tag|flag-tag|del-tag))"/g

/** The markup of the card's own marker group (its matching close found by nesting depth). */
function cardMarkerGroup(html: string): string {
  const open = '<span class="pc-card-tags">'
  const start = html.indexOf(open)
  if (start === -1) {
    throw new Error('the row has no card marker group')
  }
  let depth = 0
  for (const tag of html.slice(start).matchAll(/<span\b|<\/span>/g)) {
    depth += tag[0] === '</span>' ? -1 : 1
    if (depth === 0) {
      return html.slice(start + open.length, start + tag.index)
    }
  }
  throw new Error('the card marker group is never closed')
}

/** The markers inside the card's marker group, by class, in order; none may sit outside it. */
function cardMarkers(html: string): string[] {
  const inside = [...cardMarkerGroup(html).matchAll(MARKER_CLASS)].map((match) => match[1] ?? '')
  expect([...html.matchAll(MARKER_CLASS)]).toHaveLength(inside.length)
  return inside
}

describe('the markers every card shares', () => {
  for (const [label, over] of CARD_ROWS) {
    it(`a ${label} card shows origin, monitored, flag and removed markers together`, () => {
      const row = message({ ...over, flagged: true, deleted: true })
      const html = renderToStaticMarkup(
        createElement(MessageRow, {
          message: row,
          palette: ['#888888'],
          monitoredKeys: MONITORED,
          originLabel: 'somechannel',
          originColor: '#bf616a'
        })
      )
      expect(cardMarkers(html)).toEqual(['pc-origin', 'pc-mon-tag', 'pc-flag-tag', 'pc-del-tag'])
      expect(html).toContain('From somechannel')
      expect(rowClasses(html)).toEqual(expect.arrayContaining(['mon', 'del']))
    })

    it(`a ${label} card without anything to mark carries no marker and no accent`, () => {
      const html = renderToStaticMarkup(
        createElement(MessageRow, {
          message: message(over),
          palette: ['#888888'],
          monitoredKeys: new Set(['youtube:UCbbbbbbbbbbbbbbbbbbbbbb'])
        })
      )
      expect(cardMarkers(html)).toEqual([])
      expect(rowClasses(html)).not.toContain('mon')
      expect(rowClasses(html)).not.toContain('del')
    })
  }

  it('a plain row shows the same markers, without the card backing', () => {
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: message({ flagged: true, deleted: true }),
        palette: ['#888888'],
        monitoredKeys: MONITORED,
        originLabel: 'somechannel',
        originColor: '#bf616a'
      })
    )
    expect(html).not.toContain('pc-card-tags')
    for (const marker of ['pc-origin', 'pc-mon-tag', 'pc-flag-tag', 'pc-del-tag']) {
      expect(html).toContain(`class="${marker}"`)
    }
  })

  it('draws the origin label in a colour corrected for the theme, not the raw one', () => {
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: message({ highlight: { kind: 'membership' } }),
        palette: ['#888888'],
        originLabel: 'somechannel',
        // 3.56:1 on the default theme's background as it stands.
        originColor: '#bf616a'
      })
    )
    const shown = /class="pc-origin" style="color:(#[0-9a-f]{6})/.exec(html)?.[1]
    expect(shown).toBeDefined()
    expect(shown).not.toBe('#bf616a')
  })
})

// The shape `normalizeAction` gives a YouTube new-member card (pinned in normalize.test.ts and
// identity.characterization.test.ts): an ordinary line with the member as author, no `system`.
const MEMBER_CARD = message({
  id: 'm1',
  fragments: [],
  highlight: { kind: 'membership', headerText: 'Welcome to Synthetic Members!' },
  menuToken: 'menu-params-1'
})

describe('a YouTube membership card as a line with an author', () => {
  it('shows the flag and the moderator note of its member', () => {
    const prefs: RenderPrefs = {
      embedGifs: true,
      theme: 'ice',
      notes: new Map([
        [
          noteKey('youtube', MEMBER_CARD.author.id),
          { platform: 'youtube', userId: MEMBER_CARD.author.id, text: 'watch', updatedAt: 1 }
        ]
      ]),
      notesStatus: 'ready',
      retryNotes: () => undefined
    }
    const html = renderToStaticMarkup(
      createElement(
        RenderPrefsContext.Provider,
        { value: prefs },
        createElement(MessageRow, {
          message: { ...MEMBER_CARD, flagged: true, flagReason: 'account under 7 days old' },
          palette: ['#888888']
        })
      )
    )
    expect(cardMarkers(html)).toEqual(['pc-note-tag', 'pc-flag-tag'])
    expect(flagTitle(html)).toBe('Flagged for review: account under 7 days old')
  })

  const menu = (target: ChatMessage): string =>
    renderToStaticMarkup(
      createElement(MessageContextMenu, {
        message: target,
        x: 0,
        y: 0,
        onClose: () => undefined,
        onReply: () => undefined,
        onUserActivity: () => undefined
      })
    )

  it('offers the user card from its menu, which a system line does not', () => {
    expect(menu(MEMBER_CARD)).toContain('>user activity</button>')
    expect(menu({ ...MEMBER_CARD, system: true })).not.toContain('user activity')
  })
})

describe('the reply item of the message menu', () => {
  const twitch = (over: Partial<ChatMessage> = {}): ChatMessage =>
    message({ platform: 'twitch', channelId: 'twitch:somechannel', ...over })
  const offersReply = (target: ChatMessage): boolean =>
    renderToStaticMarkup(
      createElement(MessageContextMenu, {
        message: target,
        x: 0,
        y: 0,
        onClose: () => undefined,
        onReply: () => undefined
      })
    ).includes('>reply</button>')

  it('is offered on an ordinary live line', () => {
    expect(offersReply(twitch())).toBe(true)
  })

  it('is not offered on a removed line, a self echo, a system line or a sub card', () => {
    expect(offersReply(twitch({ deleted: true }))).toBe(false)
    expect(offersReply(twitch({ self: true }))).toBe(false)
    expect(offersReply(twitch({ system: true }))).toBe(false)
    expect(offersReply(twitch({ highlight: { kind: 'subscription' } }))).toBe(false)
  })

  it('is never offered on a Twitch history row', () => {
    expect(offersReply(twitch({ backlog: true }))).toBe(false)
  })
})

describe('review marker reasons', () => {
  it('names both a watchlist term and an account-age flag on the same row', () => {
    const html = render(
      message({ flagged: true, termMatch: true, flagReason: 'account under 7 days old' })
    )
    expect(flagTitle(html)).toBe(
      'Flagged for review: matched a moderation term; account under 7 days old'
    )
  })

  it('names a watchlist term alone', () => {
    expect(flagTitle(render(message({ flagged: true, termMatch: true })))).toBe(
      'Flagged for review: matched a moderation term'
    )
  })

  it('shows no marker on an unflagged row', () => {
    expect(flagTitle(render(message()))).toBeUndefined()
  })
})

describe('clearing a user’s flags', () => {
  const FLAGGED = { flagged: true, flagReason: 'account under 7 days old' }
  const HELD = { held: { headerText: 'held for review', actions: [] } }
  const offersClear = (over: Partial<ChatMessage>, clearable = true): boolean =>
    renderToStaticMarkup(
      createElement(MessageRow, { message: message(over), palette: ['#888888'], clearable })
    ).includes('class="pc-flag-clear"')

  it('is offered in the flagged view on a flagged row, removed or not, and on a card', () => {
    expect(offersClear(FLAGGED)).toBe(true)
    expect(offersClear({ ...FLAGGED, deleted: true })).toBe(true)
    expect(offersClear({ ...FLAGGED, highlight: { kind: 'membership' } })).toBe(true)
  })

  it('is not offered in a chat column, on an unflagged row or on a held card', () => {
    expect(offersClear(FLAGGED, false)).toBe(false)
    expect(offersClear({})).toBe(false)
    expect(offersClear({ ...FLAGGED, ...HELD })).toBe(false)
  })

  it('is in the right-click menu of a flagged row only', () => {
    const menu = (over: Partial<ChatMessage>): string =>
      renderToStaticMarkup(
        createElement(MessageContextMenu, {
          message: message(over),
          x: 0,
          y: 0,
          onClose: () => undefined
        })
      )
    expect(menu(FLAGGED)).toContain('clear this user’s flags')
    expect(menu({})).not.toContain('clear this user’s flags')
  })
})
