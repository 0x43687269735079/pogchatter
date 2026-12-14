import { describe, expect, it } from 'vitest'
import { clearUnread, raiseUnread, type UnreadLevel } from '@renderer/unread'

// Which tabs a batch of chat events raises is decided by ingestChatBatch; chatIngestion.test.ts
// covers it.
describe('raiseUnread', () => {
  it('raises a tab with no level to activity or straight to alert', () => {
    const levels = new Map<string, UnreadLevel>()
    expect(raiseUnread(levels, 'tw:a', 'activity')).toBe(true)
    expect(raiseUnread(levels, 'tw:b', 'alert')).toBe(true)
    expect(levels).toEqual(
      new Map([
        ['tw:a', 'activity'],
        ['tw:b', 'alert']
      ])
    )
  })

  it('raises activity to alert', () => {
    const levels = new Map<string, UnreadLevel>([['tw:a', 'activity']])
    expect(raiseUnread(levels, 'tw:a', 'alert')).toBe(true)
    expect(levels.get('tw:a')).toBe('alert')
  })

  it('never downgrades an alert and reports no change', () => {
    const levels = new Map<string, UnreadLevel>([['tw:a', 'alert']])
    expect(raiseUnread(levels, 'tw:a', 'activity')).toBe(false)
    expect(raiseUnread(levels, 'tw:a', 'none')).toBe(false)
    expect(levels.get('tw:a')).toBe('alert')
  })

  it('reports no change when the tab is already at that level', () => {
    const levels = new Map<string, UnreadLevel>([['tw:a', 'activity']])
    expect(raiseUnread(levels, 'tw:a', 'activity')).toBe(false)
    expect(raiseUnread(levels, 'tw:b', 'none')).toBe(false)
    expect(levels).toEqual(new Map([['tw:a', 'activity']]))
  })
})

describe('clearUnread', () => {
  it('clears a column and returns a new map', () => {
    const prev = new Map<string, UnreadLevel>([['tw:a', 'alert']])
    const out = clearUnread(prev, 'tw:a')
    expect(out.get('tw:a')).toBeUndefined()
    expect(out).not.toBe(prev)
  })

  it('returns the same reference when the column is already clear', () => {
    const prev = new Map<string, UnreadLevel>([['tw:a', 'alert']])
    expect(clearUnread(prev, 'tw:b')).toBe(prev)
  })
})
