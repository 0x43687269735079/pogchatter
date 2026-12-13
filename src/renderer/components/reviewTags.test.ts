import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage, Highlight } from '@shared/model'
import { MessageRow } from '@renderer/components/MessageRow'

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
