import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/model'
import { flagAuthorMessages } from '@shared/authorFlag'

function message(id: string, authorId: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    platform: 'twitch',
    channelId: 'twitch:c',
    timestamp: 1,
    author: {
      id: authorId,
      name: authorId,
      displayName: authorId,
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hi' }],
    ...extra
  }
}

describe('flagAuthorMessages', () => {
  it('flags only that author’s chat lines, with the reason', () => {
    const list = [message('a', '1'), message('b', '2'), message('c', '1')]
    const next = flagAuthorMessages(list, '1', 'account under 7 days old')
    expect(next.map((m) => [m.id, m.flagged, m.flagReason])).toEqual([
      ['a', true, 'account under 7 days old'],
      ['b', undefined, undefined],
      ['c', true, 'account under 7 days old']
    ])
    expect(next[1]).toBe(list[1])
  })

  it('leaves system lines alone', () => {
    const list = [message('s', '1', { system: true })]
    expect(flagAuthorMessages(list, '1', 'x')).toBe(list)
  })

  // A row can be flagged for both reasons; neither may hide the other. This used to leave a
  // watchlist hit without the age reason.
  it('adds the reason to a watchlist hit, keeping its term match', () => {
    const list = [message('w', '1', { flagged: true, termMatch: true })]
    expect(flagAuthorMessages(list, '1', 'account under 7 days old')).toEqual([
      message('w', '1', { flagged: true, termMatch: true, flagReason: 'account under 7 days old' })
    ])
  })

  it('returns the same list when the rows already carry the reason', () => {
    const list = [message('a', '1', { flagged: true, flagReason: 'x' })]
    expect(flagAuthorMessages(list, '1', 'x')).toBe(list)
  })

  it('returns the same list when the author has nothing buffered', () => {
    const list = [message('a', '2')]
    expect(flagAuthorMessages(list, '1', 'x')).toBe(list)
  })

  it('returns the same list when it is empty', () => {
    const list: ChatMessage[] = []
    expect(flagAuthorMessages(list, '1', 'x')).toBe(list)
  })

  it('keeps every row, in order, when the first change comes late', () => {
    const list = [message('a', '2'), message('b', '2'), message('c', '1'), message('d', '2')]
    const before = list.map((m) => ({ ...m }))
    const next = flagAuthorMessages(list, '1', 'x')
    expect(next).not.toBe(list)
    expect(next.map((m) => [m.id, m.flagReason])).toEqual([
      ['a', undefined],
      ['b', undefined],
      ['c', 'x'],
      ['d', undefined]
    ])
    expect(next[0]).toBe(list[0])
    expect(next[1]).toBe(list[1])
    expect(next[3]).toBe(list[3])
    expect(list).toEqual(before)
  })
})
