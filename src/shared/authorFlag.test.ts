import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/model'
import { clearAuthorFlags, flagAuthorMessages } from '@shared/authorFlag'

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

describe('clearAuthorFlags', () => {
  it('clears both kinds of flag from that author’s rows and from nobody else’s', () => {
    const list = [
      message('age', '1', { flagged: true, flagReason: 'x', deleted: true }),
      message('term', '1', { flagged: true, termMatch: true }),
      message('other', '2', { flagged: true, flagReason: 'x' })
    ]
    const next = clearAuthorFlags(list, '1')
    expect(next).toEqual([
      message('age', '1', { deleted: true, flagCleared: true }),
      message('term', '1', { flagCleared: true }),
      list[2]
    ])
    expect(next[2]).toBe(list[2])
  })

  it('keeps a held review, which only the platform’s own buttons decide', () => {
    const held = { headerText: 'held for review', actions: [] }
    const [row] = clearAuthorFlags([message('h', '1', { held, flagged: true })], '1')
    expect(row).toEqual(message('h', '1', { held, flagCleared: true }))
  })

  // Main's ring holds no watchlist match, so it must mark the plain row for the replay to stay clear.
  it('marks the author’s unflagged rows too, but no system line', () => {
    const list = [message('a', '1'), message('s', '1', { system: true })]
    expect(clearAuthorFlags(list, '1').map((m) => m.flagCleared)).toEqual([true, undefined])
  })

  it('returns the same list when there is nothing to clear', () => {
    const cleared = [message('a', '1', { flagCleared: true }), message('b', '2', { flagged: true })]
    expect(clearAuthorFlags(cleared, '1')).toBe(cleared)
    const none: ChatMessage[] = []
    expect(clearAuthorFlags(none, '1')).toBe(none)
  })

  it('leaves a cleared row alone when its author is flagged again, but flags a new one', () => {
    const list = [message('old', '1', { flagCleared: true }), message('new', '1')]
    expect(flagAuthorMessages(list, '1', 'x').map((m) => m.flagged)).toEqual([undefined, true])
  })
})
