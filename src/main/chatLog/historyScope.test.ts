import { describe, expect, it } from 'vitest'
import {
  historyOwners,
  type HistoryScopeLookup,
  parseHistoryScope
} from '@main/chatLog/historyScope'
import { safeSegment } from '@main/chatLog/StreamLogger'

const CREATOR = 'UCabcdefghijklmnopqrstuv'
const OTHER = 'UCzyxwvutsrqponmlkjihgfe'

function lookup(
  open: Record<string, string> = {},
  saved: Array<{ id: string; creatorId?: string }> = []
): HistoryScopeLookup {
  return { creatorIdOf: (id) => open[id], channels: () => saved }
}

describe('historyOwners', () => {
  it('scopes a Twitch chat to its login directory alone', () => {
    expect([...historyOwners('twitch', 'twitch:somestreamer', lookup())]).toEqual(['somestreamer'])
  })

  it('takes a YouTube chat’s own, its creator’s and its sibling columns’ directories', () => {
    const owners = historyOwners(
      'youtube',
      'youtube:@somecreator',
      lookup({ 'youtube:@somecreator': CREATOR }, [
        { id: 'youtube:@somecreator', creatorId: CREATOR },
        { id: 'youtube:dQw4w9WgXcQ', creatorId: CREATOR },
        { id: 'youtube:@someoneelse', creatorId: OTHER },
        { id: 'twitch:somecreator' }
      ])
    )
    expect([...owners].sort()).toEqual(['@somecreator', CREATOR, 'dQw4w9WgXcQ'].sort())
  })

  it('falls back to the saved creator id while the column is closed or unresolved', () => {
    const owners = historyOwners(
      'youtube',
      'youtube:@somecreator',
      lookup({}, [{ id: 'youtube:@somecreator', creatorId: CREATOR }])
    )
    expect([...owners].sort()).toEqual(['@somecreator', CREATOR].sort())
  })

  it('treats a column that is itself a channel id as its creator', () => {
    expect([...historyOwners('youtube', `youtube:${CREATOR}`, lookup())]).toEqual([CREATOR])
  })

  it('keeps an unresolved handle column to its own directory', () => {
    expect([...historyOwners('youtube', 'youtube:@newcreator', lookup())]).toEqual(['@newcreator'])
  })

  it('sanitizes names the way the logger names directories', () => {
    const [owner] = historyOwners('twitch', 'twitch:../../etc', lookup())
    expect(owner).toBe(safeSegment('../../etc'))
    expect(owner).not.toContain('/')
    expect(owner?.startsWith('.')).toBe(false)
  })
})

describe('parseHistoryScope', () => {
  it('accepts the two scope shapes for the searched platform', () => {
    expect(parseHistoryScope('twitch', { kind: 'all' })).toEqual({ kind: 'all' })
    expect(
      parseHistoryScope('twitch', { kind: 'channel', channelId: 'twitch:somestreamer' })
    ).toEqual({ kind: 'channel', channelId: 'twitch:somestreamer' })
  })

  it('refuses another platform’s chat, extra fields and malformed values', () => {
    const refused: unknown[] = [
      undefined,
      null,
      'all',
      [],
      {},
      { kind: 'channel' },
      { kind: 'channel', channelId: 'youtube:@somecreator' },
      { kind: 'channel', channelId: 'twitch:' },
      { kind: 'channel', channelId: 42 },
      { kind: 'channel', channelId: `twitch:${'x'.repeat(300)}` },
      { kind: 'all', path: '/etc' },
      { kind: 'channel', channelId: 'twitch:somestreamer', owners: ['..'] },
      { kind: 'everything' }
    ]
    for (const value of refused) {
      expect(parseHistoryScope('twitch', value)).toBeUndefined()
    }
  })
})
