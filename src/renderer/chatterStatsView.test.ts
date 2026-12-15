import { describe, expect, it } from 'vitest'
import type { ChatterSummary } from '@shared/chatterStats'
import type { ChatMessage } from '@shared/model'
import { statsAuthor, viewChatters } from '@renderer/chatterStatsView'

const row = (id: string, name: string, streams: number, messages: number, lastSeen: number) =>
  ({ id, name, streams, messages, firstSeen: 0, lastSeen }) satisfies ChatterSummary

const ada = row('UCaaaaaaaaaaaaaaaaaaaaaa', '@ada', 5, 10, 300)
const bob = row('UCbbbbbbbbbbbbbbbbbbbbbb', '@Bobby', 2, 90, 100)
const cara = row('UCcccccccccccccccccccccc', '@cara', 5, 40, 200)
const all = [bob, ada, cara]

describe('viewChatters', () => {
  it('orders by streams, breaking ties by messages', () => {
    expect(viewChatters(all, 'streams', '').map((c) => c.name)).toEqual(['@cara', '@ada', '@Bobby'])
  })

  it('orders by messages or by last seen on request', () => {
    expect(viewChatters(all, 'messages', '').map((c) => c.name)).toEqual([
      '@Bobby',
      '@cara',
      '@ada'
    ])
    expect(viewChatters(all, 'lastSeen', '').map((c) => c.name)).toEqual([
      '@ada',
      '@cara',
      '@Bobby'
    ])
  })

  it('filters by name case-insensitively, or by exact channel id', () => {
    expect(viewChatters(all, 'streams', 'bob').map((c) => c.name)).toEqual(['@Bobby'])
    expect(viewChatters(all, 'streams', ` ${ada.id} `).map((c) => c.name)).toEqual(['@ada'])
    expect(viewChatters(all, 'streams', 'UCaaa')).toEqual([]) // invalid-id fixture: a prefix
  })

  it('caps the rows and leaves the input untouched', () => {
    expect(viewChatters(all, 'streams', '', 2)).toHaveLength(2)
    expect(all.map((c) => c.name)).toEqual(['@Bobby', '@ada', '@cara'])
  })

  it('shows nothing for no chatters', () => {
    expect(viewChatters([], 'streams', '')).toEqual([])
  })
})

describe('statsAuthor', () => {
  const message = (
    id: string,
    authorId: string,
    extra: Partial<ChatMessage> = {}
  ): ChatMessage => ({
    id,
    platform: 'youtube',
    channelId: 'youtube:@somecreator',
    timestamp: 1,
    author: {
      id: authorId,
      name: `@name-${id}`,
      displayName: `@name-${id}`,
      avatarUrl: `https://yt3.ggpht.com/${id}`,
      badges: [{ type: 'member', label: 'Member' }],
      roles: { broadcaster: false, moderator: true }
    },
    fragments: [{ type: 'text', text: 'hi' }],
    ...extra
  })

  it('reuses the newest buffered author for that chatter, with their badges and roles', () => {
    const buffered = [message('m1', ada.id), message('m2', bob.id), message('m3', ada.id)]
    expect(statsAuthor(ada, buffered)).toBe(buffered[2]?.author)
  })

  it('skips system lines that carry the chatter id', () => {
    const buffered = [message('m1', ada.id), message('m2', ada.id, { system: true })]
    expect(statsAuthor(ada, buffered)).toBe(buffered[0]?.author)
  })

  it('builds a plain author from the stats row when nothing is buffered', () => {
    expect(statsAuthor(cara, [message('m1', bob.id)])).toEqual({
      id: cara.id,
      name: '@cara',
      displayName: '@cara',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    })
    expect(statsAuthor(cara, []).id).toBe(cara.id)
  })
})
