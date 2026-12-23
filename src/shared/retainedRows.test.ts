import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/model'
import {
  FLAGGED_RETENTION,
  markDeleted,
  mergeReplacement,
  refreshFragments,
  trimToCapacity
} from '@shared/retainedRows'

function row(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    platform: 'twitch',
    channelId: 'twitch:quiet_otter',
    timestamp: 1,
    author: {
      id: '41871204',
      name: 'loud_gecko',
      displayName: 'loud_gecko',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: id }],
    ...extra
  }
}

const HELD = { headerText: 'Held for review', actions: [] }

describe('markDeleted', () => {
  it('marks the row deleted and drops its held review', () => {
    const held = row('h', { held: HELD, flagged: true })
    const deleted = markDeleted(held)
    expect(deleted.deleted).toBe(true)
    expect(deleted).not.toHaveProperty('held')
    expect(deleted.flagged).toBe(true)
    expect(held.held).toEqual(HELD)
    expect(held.deleted).toBeUndefined()
  })
})

describe('mergeReplacement', () => {
  it('takes the replacement as is when no row is retained', () => {
    const incoming = row('a', { held: HELD })
    expect(mergeReplacement(undefined, incoming)).toBe(incoming)
  })

  it('takes the replacement’s own content and review state', () => {
    const existing = row('a', { held: HELD })
    const incoming = row('a', { fragments: [{ type: 'text', text: 'approved' }] })
    const merged = mergeReplacement(existing, incoming)
    expect(merged.fragments).toEqual([{ type: 'text', text: 'approved' }])
    expect(merged).not.toHaveProperty('held')
  })

  it('stays cleared when the replacement was built from the flagged copy', () => {
    const flags = { flagged: true, flagReason: 'new account', termMatch: true }
    const merged = mergeReplacement(row('a', { flagCleared: true }), row('a', flags))
    expect(merged).toEqual(row('a', { flagCleared: true }))
  })

  it('keeps a deletion, and drops the replacement’s held review', () => {
    const existing = row('a', { deleted: true })
    const merged = mergeReplacement(existing, row('a', { held: HELD }))
    expect(merged.deleted).toBe(true)
    expect(merged).not.toHaveProperty('held')
  })

  it('takes a deletion the replacement brings', () => {
    expect(mergeReplacement(row('a'), row('a', { deleted: true })).deleted).toBe(true)
  })

  it('drops the held review of a deleted replacement that merges into a live row', () => {
    const merged = mergeReplacement(row('a'), row('a', { deleted: true, held: HELD }))
    expect(merged.deleted).toBe(true)
    expect(merged).not.toHaveProperty('held')
  })

  it('drops the held review of a deleted replacement when no row is retained', () => {
    const incoming = row('a', { deleted: true, held: HELD })
    const merged = mergeReplacement(undefined, incoming)
    expect(merged.deleted).toBe(true)
    expect(merged).not.toHaveProperty('held')
    expect(incoming.held).toEqual(HELD)
  })

  it('keeps the avatar, age flag, watchlist match and highlight the retained row learnt', () => {
    const existing = row('a', {
      flagged: true,
      flagReason: 'account under 7 days old',
      termMatch: true,
      ping: { color: '#ff0000' }
    })
    existing.author = { ...existing.author, avatarUrl: 'https://a.example/gecko.png' }
    const incoming = row('a', { reward: { id: 'r1', name: 'Hydrate' } })
    const merged = mergeReplacement(existing, incoming)
    expect(merged).toMatchObject({
      reward: { id: 'r1', name: 'Hydrate' },
      author: { id: '41871204', avatarUrl: 'https://a.example/gecko.png' },
      flagged: true,
      flagReason: 'account under 7 days old',
      termMatch: true,
      ping: { color: '#ff0000' }
    })
  })

  it('marks the row flagged when only the age reason is kept', () => {
    const existing = row('a', { flagged: true, flagReason: 'new' })
    expect(mergeReplacement(existing, row('a')).flagged).toBe(true)
  })

  it('lets the replacement’s own avatar, reason and highlight win', () => {
    const existing = row('a', { flagReason: 'old', flagged: true, ping: { color: '#000000' } })
    existing.author = { ...existing.author, avatarUrl: 'https://a.example/old.png' }
    const incoming = row('a', { flagReason: 'new', flagged: true, ping: { color: '#ffffff' } })
    incoming.author = { ...incoming.author, avatarUrl: 'https://a.example/new.png' }
    expect(mergeReplacement(existing, incoming)).toMatchObject({
      author: { avatarUrl: 'https://a.example/new.png' },
      flagReason: 'new',
      ping: { color: '#ffffff' }
    })
  })

  it('adds no sticky field the retained row did not have', () => {
    const merged = mergeReplacement(row('a'), row('a'))
    expect(merged).toEqual(row('a'))
  })

  it('leaves both inputs unchanged', () => {
    const existing = row('a', { deleted: true, flagReason: 'new', flagged: true })
    const incoming = row('a', { held: HELD })
    const copies = [structuredClone(existing), structuredClone(incoming)]
    mergeReplacement(existing, incoming)
    expect([existing, incoming]).toEqual(copies)
  })
})

describe('refreshFragments', () => {
  const again = (text: string): ChatMessage['fragments'] => [{ type: 'text', text }]

  it('changes only the fragments of the named rows, in a new buffer', () => {
    const list = [
      row('a', { ping: { color: '#e8b339' } }),
      row('h', { held: HELD, flagged: true, termMatch: true }),
      row('d', { deleted: true }),
      row('z')
    ]
    const before = structuredClone(list)

    const refreshed = refreshFragments(list, [
      { id: 'd', fragments: again('d again') },
      { id: 'a', fragments: again('a again') },
      { id: 'h', fragments: again('h again') }
    ])

    expect(refreshed).toEqual([
      { ...before[0], fragments: again('a again') },
      { ...before[1], fragments: again('h again') },
      { ...before[2], fragments: again('d again') },
      before[3]
    ])
    expect(refreshed[3]).toBe(list[3])
    expect(list).toEqual(before)
  })

  it('returns the buffer itself when it holds none of the named rows', () => {
    const list = [row('a'), row('b')]
    expect(refreshFragments(list, [{ id: 'gone', fragments: again('unseen') }])).toBe(list)
    expect(refreshFragments(list, [])).toBe(list)
    expect(refreshFragments([], [{ id: 'a', fragments: again('unseen') }])).toEqual([])
  })

  it('skips an id that is not buffered and adds no row for it', () => {
    const list = [row('a'), row('b')]
    const refreshed = refreshFragments(list, [
      { id: 'gone', fragments: again('unseen') },
      { id: 'b', fragments: again('b again') }
    ])
    expect(refreshed).toEqual([list[0], { ...list[1], fragments: again('b again') }])
  })

  it('uses the later entry when a row is named twice', () => {
    const refreshed = refreshFragments(
      [row('a')],
      [
        { id: 'a', fragments: again('first') },
        { id: 'a', fragments: again('second') }
      ]
    )
    expect(refreshed[0]?.fragments).toEqual(again('second'))
  })
})

describe('trimToCapacity', () => {
  it('carries cleared rows on their own count, so they never push out a row to review', () => {
    const many = FLAGGED_RETENTION + 5
    const list = [
      ...Array.from({ length: many }, (_, i) => row(`r${i}`, { flagged: true })),
      ...Array.from({ length: many }, (_, i) => row(`c${i}`, { flagCleared: true })),
      row('plain'),
      row('tail')
    ]
    const ids = trimToCapacity(list, 1).map((m) => m.id)
    expect(ids).toHaveLength(2 * FLAGGED_RETENTION + 1)
    expect([ids[0], ids[FLAGGED_RETENTION], ids.at(-1)]).toEqual(['r5', 'c5', 'tail'])
  })

  const ids = (list: readonly ChatMessage[]): string[] => list.map((m) => m.id)

  it('returns a copy when the list is within capacity', () => {
    const list = [row('a'), row('b')]
    const trimmed = trimToCapacity(list, 2)
    expect(trimmed).not.toBe(list)
    expect(ids(trimmed)).toEqual(['a', 'b'])
  })

  it('keeps the newest rows', () => {
    const list = ['a', 'b', 'c', 'd'].map((id) => row(id))
    expect(ids(trimToCapacity(list, 2))).toEqual(['c', 'd'])
    expect(ids(list)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('carries flagged and held rows from the cut ahead of the kept tail', () => {
    const list = [
      row('f', { flagged: true }),
      row('x'),
      row('h', { held: HELD }),
      row('y'),
      row('z')
    ]
    expect(ids(trimToCapacity(list, 2))).toEqual(['f', 'h', 'y', 'z'])
  })

  it('does not carry a deleted row that is no longer held', () => {
    const list = [markDeleted(row('h', { held: HELD })), row('y'), row('z')]
    expect(ids(trimToCapacity(list, 2))).toEqual(['y', 'z'])
  })

  it('carries at most the newest FLAGGED_RETENTION review rows', () => {
    const review = Array.from({ length: FLAGGED_RETENTION + 3 }, (_, i) =>
      row(`f${i}`, { flagged: true })
    )
    const trimmed = trimToCapacity([...review, row('y')], 1)
    expect(trimmed).toHaveLength(FLAGGED_RETENTION + 1)
    expect(trimmed[0]?.id).toBe('f3')
    expect(trimmed.at(-1)?.id).toBe('y')
  })
})
