import { describe, expect, it } from 'vitest'
import type { ChannelInfo, ChatEvent, ChatMessage } from '@shared/model'
import {
  applyEventsToChannels,
  applyEventsToMessages,
  applyToBatch,
  closeBatch,
  type MessageMap,
  openBatch,
  PAUSED_TRIM_HEADROOM,
  resolveHeldMessage
} from '@renderer/chatState'
import { FLAGGED_RETENTION } from '@shared/retainedRows'
import { EventBacklog } from '@main/EventBacklog'

function message(id: string, channelId = 'youtube:c', authorId = 'u1'): ChatMessage {
  return {
    id,
    platform: 'youtube',
    channelId,
    timestamp: 0,
    author: {
      id: authorId,
      name: 'alice',
      displayName: 'Alice',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: id }]
  }
}

function messageEvent(id: string, channelId = 'youtube:c', authorId = 'u1'): ChatEvent {
  return { kind: 'message', channelId, message: message(id, channelId, authorId) }
}

function flaggedEvent(id: string, channelId = 'youtube:c'): ChatEvent {
  return { kind: 'message', channelId, message: { ...message(id, channelId), flagged: true } }
}

describe('applyToBatch reports what each event did to the rows', () => {
  const held = { held: { actions: [] } }
  const ageFlag: ChatEvent = {
    kind: 'authorFlag',
    channelId: 'youtube:c',
    authorId: 'u1',
    reason: 'account under 7 days old'
  }

  it('reports a new message as inserted, and a re-sent id as no change', () => {
    const batch = openBatch({})
    const event = messageEvent('a')
    expect(applyToBatch(batch, event)).toEqual({ kind: 'inserted', row: message('a') })
    expect(applyToBatch(batch, messageEvent('a'))).toEqual({ kind: 'none' })
    expect(closeBatch(batch)['youtube:c']).toHaveLength(1)
  })

  it('reports a replacement of a buffered row with the row before and the merged row', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b')])
    const batch = openBatch(prev)
    const change = applyToBatch(batch, {
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...message('b'), ...held }
    })
    expect(change).toEqual({
      kind: 'replaced',
      before: message('b'),
      row: { ...message('b'), ...held }
    })
    expect(change.kind === 'replaced' ? change.before : undefined).toBe(prev['youtube:c']?.[1])
    const next = closeBatch(batch)
    expect(next['youtube:c']?.[1]).toBe(change.kind === 'replaced' ? change.row : undefined)
    expect(next['youtube:c']?.[0]).toBe(prev['youtube:c']?.[0])
  })

  it('reports a held or hidden replacement of an unbuffered row as inserted', () => {
    const batch = openBatch({})
    const heldRow = { ...message('h'), ...held }
    expect(
      applyToBatch(batch, { kind: 'replace', channelId: 'youtube:c', message: heldRow })
    ).toEqual({ kind: 'inserted', row: heldRow })
    expect(
      applyToBatch(batch, {
        kind: 'replace',
        channelId: 'youtube:c',
        message: { ...message('d'), deleted: true }
      })
    ).toEqual({ kind: 'inserted', row: { ...message('d'), deleted: true } })
  })

  it('reports a plain replacement of an unbuffered row as no change', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a')])
    const batch = openBatch(prev)
    expect(
      applyToBatch(batch, { kind: 'replace', channelId: 'youtube:c', message: message('z') })
    ).toEqual({ kind: 'none' })
    expect(closeBatch(batch)).toBe(prev)
  })

  it('reports an age flag as flagged only when it marks a buffered row', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b', 'youtube:d')])
    const batch = openBatch(prev)
    expect(applyToBatch(batch, ageFlag)).toEqual({ kind: 'flagged' })
    // The same flag again marks nothing new; neither does one for an author with no row, or for a
    // chat with no buffer.
    expect(applyToBatch(batch, ageFlag)).toEqual({ kind: 'none' })
    expect(applyToBatch(batch, { ...ageFlag, authorId: 'u9' })).toEqual({ kind: 'none' })
    expect(applyToBatch(batch, { ...ageFlag, channelId: 'youtube:gone' })).toEqual({ kind: 'none' })
    expect(closeBatch(batch)['youtube:d']).toBe(prev['youtube:d'])
  })

  it('reports clears, avatar back-fills, channel lists and status as no row change', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a')])
    const batch = openBatch(prev)
    const others: ChatEvent[] = [
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'a' } },
      {
        kind: 'authorUpdate',
        channelId: 'youtube:c',
        login: 'alice',
        avatarUrl: 'https://x/a.png'
      },
      { kind: 'status', channelId: 'youtube:c', status: { state: 'connected' } },
      { kind: 'channels', channels: [] }
    ]
    for (const event of others) {
      expect(applyToBatch(batch, event)).toEqual({ kind: 'none' })
    }
    expect(closeBatch(batch)).toEqual({})
    expect(prev['youtube:c']).toEqual([message('a')])
  })
})

describe('applyEventsToMessages', () => {
  it('appends distinct messages in order', () => {
    const out = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b')])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'b'])
  })

  it('drops a message whose id is already present (re-send / replayed history)', () => {
    const first = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b')])
    const second = applyEventsToMessages(first, [messageEvent('b'), messageEvent('c')])
    expect(second['youtube:c']?.map((m) => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('slots a held-for-review message into chat order by its original timestamp', () => {
    // A live chat with messages at t=100 and t=300; a held-backlog item sent at t=200 must land
    // between them, not be appended to the bottom.
    const tsMessage = (id: string, timestamp: number): ChatEvent => ({
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message(id), timestamp }
    })
    const heldEvent: ChatEvent = {
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message('held-2'), timestamp: 200, held: { actions: [] } }
    }
    const seeded = applyEventsToMessages({}, [tsMessage('m1', 100), tsMessage('m3', 300)])
    const out = applyEventsToMessages(seeded, [heldEvent])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['m1', 'held-2', 'm3'])
  })

  it('slots a fetched backlog message into chat order by timestamp, even after live lines', () => {
    const tsMessage = (id: string, timestamp: number): ChatEvent => ({
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message(id), timestamp }
    })
    const backlogEvent: ChatEvent = {
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message('hist-2'), timestamp: 200, backlog: true }
    }
    const seeded = applyEventsToMessages({}, [tsMessage('m1', 100), tsMessage('m3', 300)])
    const out = applyEventsToMessages(seeded, [backlogEvent])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['m1', 'hist-2', 'm3'])
  })

  it('dedups duplicates within a single batch', () => {
    const out = applyEventsToMessages({}, [messageEvent('a'), messageEvent('a'), messageEvent('b')])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'b'])
  })

  it('returns the same reference when nothing changed (all duplicates)', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a')])
    const next = applyEventsToMessages(prev, [messageEvent('a')])
    expect(next).toBe(prev)
  })

  it('caps a channel buffer at 500 by default, keeping the newest', () => {
    const events = Array.from({ length: 600 }, (_, i) => messageEvent(`m${i}`))
    const out = applyEventsToMessages({}, events)
    const list = out['youtube:c'] ?? []
    expect(list).toHaveLength(500)
    expect(list[0]?.id).toBe('m100')
    expect(list.at(-1)?.id).toBe('m599')
  })

  it('caps a channel buffer at a custom size, keeping the newest', () => {
    const events = Array.from({ length: 250 }, (_, i) => messageEvent(`m${i}`))
    const list = applyEventsToMessages({}, events, 200)['youtube:c'] ?? []
    expect(list).toHaveLength(200)
    expect(list[0]?.id).toBe('m50')
    expect(list.at(-1)?.id).toBe('m249')
  })

  it('skips trimming a paused channel below the hard ceiling (scrolled-up reader)', () => {
    const events = Array.from({ length: 700 }, (_, i) => messageEvent(`m${i}`))
    const out = applyEventsToMessages({}, events, 500, new Set(['youtube:c']))
    expect(out['youtube:c']).toHaveLength(700)
  })

  it('trims a paused channel at cap + headroom, keeping the newest', () => {
    const total = 500 + PAUSED_TRIM_HEADROOM + 50
    const events = Array.from({ length: total }, (_, i) => messageEvent(`m${i}`))
    const list = applyEventsToMessages({}, events, 500, new Set(['youtube:c']))['youtube:c'] ?? []
    expect(list).toHaveLength(500 + PAUSED_TRIM_HEADROOM)
    expect(list[0]?.id).toBe('m50')
    expect(list.at(-1)?.id).toBe(`m${total - 1}`)
  })

  it('trims back to cap on the next batch once the channel is no longer paused', () => {
    const events = Array.from({ length: 700 }, (_, i) => messageEvent(`m${i}`))
    const paused = applyEventsToMessages({}, events, 500, new Set(['youtube:c']))
    const resumed = applyEventsToMessages(paused, [messageEvent('m700')], 500)
    const list = resumed['youtube:c'] ?? []
    expect(list).toHaveLength(500)
    expect(list[0]?.id).toBe('m201')
    expect(list.at(-1)?.id).toBe('m700')
  })

  it('retains flagged rows past the cap so the Flagged view keeps unreviewed hits', () => {
    const events = [
      flaggedEvent('f'),
      ...Array.from({ length: 600 }, (_, i) => messageEvent(`m${i}`))
    ]
    const list = applyEventsToMessages({}, events, 500)['youtube:c'] ?? []
    expect(list).toHaveLength(501)
    expect(list[0]?.id).toBe('f')
    expect(list[1]?.id).toBe('m100')
    expect(list.at(-1)?.id).toBe('m599')
  })

  it('keeps a retained flagged row across successive trims', () => {
    const seeded = applyEventsToMessages(
      {},
      [flaggedEvent('f'), ...Array.from({ length: 600 }, (_, i) => messageEvent(`m${i}`))],
      500
    )
    const next = applyEventsToMessages(
      seeded,
      Array.from({ length: 100 }, (_, i) => messageEvent(`n${i}`)),
      500
    )
    const list = next['youtube:c'] ?? []
    expect(list[0]?.id).toBe('f')
    expect(list).toHaveLength(501)
    expect(list.at(-1)?.id).toBe('n99')
  })

  it('bounds flagged retention, keeping the newest flagged rows', () => {
    const flagged = Array.from({ length: FLAGGED_RETENTION + 10 }, (_, i) => flaggedEvent(`f${i}`))
    const filler = Array.from({ length: 100 }, (_, i) => messageEvent(`m${i}`))
    const list = applyEventsToMessages({}, [...flagged, ...filler], 100)['youtube:c'] ?? []
    expect(list).toHaveLength(FLAGGED_RETENTION + 100)
    expect(list[0]?.id).toBe('f10')
    expect(list[FLAGGED_RETENTION - 1]?.id).toBe(`f${FLAGGED_RETENTION + 9}`)
    expect(list.at(-1)?.id).toBe('m99')
  })

  it('marks a message deleted by id without removing it', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b')])
    const out = applyEventsToMessages(seeded, [
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'a' } }
    ])
    expect(out['youtube:c']?.find((m) => m.id === 'a')?.deleted).toBe(true)
    expect(out['youtube:c']?.find((m) => m.id === 'b')?.deleted).toBeUndefined()
  })

  it('clears the held card when a held message is deleted', () => {
    // A held message that gets hidden/removed (its own id marked deleted) has been decided, so it
    // must stop rendering as an "awaiting review" card and become a struck line.
    const held: ChatMessage = { ...message('held-a'), held: { actions: [] } }
    const seeded: MessageMap = { 'youtube:c': [held] }
    const out = applyEventsToMessages(seeded, [
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'held-a' } }
    ])
    const row = out['youtube:c']?.find((m) => m.id === 'held-a')
    expect(row?.deleted).toBe(true)
    expect(row?.held).toBeUndefined()
  })

  it('marks every message from a user deleted', () => {
    const seeded = applyEventsToMessages({}, [
      messageEvent('a', 'youtube:c', 'spammer'),
      messageEvent('b', 'youtube:c', 'other'),
      messageEvent('c', 'youtube:c', 'spammer')
    ])
    const out = applyEventsToMessages(seeded, [
      { kind: 'clear', channelId: 'youtube:c', target: { userId: 'spammer' } }
    ])
    expect(out['youtube:c']?.filter((m) => m.deleted === true).map((m) => m.id)).toEqual(['a', 'c'])
  })

  it('empties the buffer on a whole-chat clear and lets later messages back in', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [
      { kind: 'clear', channelId: 'youtube:c', target: {} },
      messageEvent('a')
    ])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a'])
  })

  it('drops buffers for channels no longer present', () => {
    const seeded: MessageMap = {
      'youtube:c': [message('a')],
      'twitch:d': [message('x', 'twitch:d')]
    }
    const out = applyEventsToMessages(seeded, [
      { kind: 'channels', channels: [{ id: 'youtube:c' } as ChannelInfo] }
    ])
    expect(Object.keys(out)).toEqual(['youtube:c'])
  })

  it('takes a message again when its channel is removed and re-added in one batch', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [
      messageEvent('b'),
      { kind: 'channels', channels: [] },
      { kind: 'channels', channels: [{ id: 'youtube:c' } as ChannelInfo] },
      messageEvent('a')
    ])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a'])
  })

  it('returns prev for a flag on a chat with no buffer', () => {
    const prev = applyEventsToMessages({}, [messageEvent('a')])
    const next = applyEventsToMessages(prev, [
      { kind: 'authorFlag', channelId: 'youtube:none', authorId: 'u1', reason: 'x' }
    ])
    expect(next).toBe(prev)
    expect(Object.keys(next)).toEqual(['youtube:c'])
  })
})

describe('applyEventsToMessages replace', () => {
  function heldMessage(id: string, channelId = 'youtube:c'): ChatMessage {
    return { ...message(id, channelId), held: { actions: [] } }
  }
  function replaceEvent(msg: ChatMessage): ChatEvent {
    return { kind: 'replace', channelId: msg.channelId, message: msg }
  }

  it('updates a buffered row in place without moving it', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a'), messageEvent('b')])
    const out = applyEventsToMessages(seeded, [replaceEvent(heldMessage('a'))])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'b'])
    expect(out['youtube:c']?.find((m) => m.id === 'a')?.held).toBeDefined()
  })

  it('surfaces an unbuffered held replacement as a new row (standing backlog)', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [replaceEvent(heldMessage('held-x'))])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'held-x'])
    expect(out['youtube:c']?.find((m) => m.id === 'held-x')?.held).toBeDefined()
  })

  it('surfaces an unbuffered already-hidden replacement as a struck row', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [
      replaceEvent({ ...message('hidden-x'), deleted: true })
    ])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'hidden-x'])
    expect(out['youtube:c']?.find((m) => m.id === 'hidden-x')?.deleted).toBe(true)
  })

  it('ignores an unbuffered replacement that is neither held nor hidden', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [replaceEvent(message('approved-gone'))])
    expect(out).toBe(seeded)
  })

  it('does not double-add a held replacement that is already buffered', () => {
    const seeded = applyEventsToMessages({}, [replaceEvent(heldMessage('held-x'))])
    const out = applyEventsToMessages(seeded, [replaceEvent(heldMessage('held-x'))])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['held-x'])
  })

  it('inserts a surfaced backlog item at its send-time slot, not the end', () => {
    const tsMessage = (id: string, timestamp: number): ChatEvent => ({
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message(id), timestamp }
    })
    const seeded = applyEventsToMessages({}, [tsMessage('m1', 100), tsMessage('m3', 300)])
    // A held item sent at t=200 (its original predates this connection) must slot between m1 and m3.
    const backlog: ChatMessage = { ...message('held-2'), timestamp: 200, held: { actions: [] } }
    const out = applyEventsToMessages(seeded, [replaceEvent(backlog)])
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['m1', 'held-2', 'm3'])
  })

  it('keeps a deleted row deleted, without a held card, when a replacement follows', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'a' } },
      replaceEvent(heldMessage('a'))
    ])
    const row = out['youtube:c']?.[0]
    expect(row?.deleted).toBe(true)
    expect(row?.held).toBeUndefined()
  })

  it('keeps what the row learnt when a late back-fill replaces it from an older copy', () => {
    const original = message('a')
    const seeded = applyEventsToMessages({}, [
      {
        kind: 'message',
        channelId: 'youtube:c',
        message: { ...original, ping: { color: '#ff0000' }, flagged: true, termMatch: true }
      },
      {
        kind: 'authorUpdate',
        channelId: 'youtube:c',
        login: 'alice',
        avatarUrl: 'https://a.example/a.png'
      },
      {
        kind: 'authorFlag',
        channelId: 'youtube:c',
        authorId: 'u1',
        reason: 'account under 7 days old'
      }
    ])
    const backfill: ChatMessage = { ...original, reward: { id: 'r1', name: 'Hydrate' } }
    const row = applyEventsToMessages(seeded, [replaceEvent(backfill)])['youtube:c']?.[0]
    expect(row).toMatchObject({
      reward: { id: 'r1', name: 'Hydrate' },
      author: { avatarUrl: 'https://a.example/a.png' },
      ping: { color: '#ff0000' },
      flagged: true,
      termMatch: true,
      flagReason: 'account under 7 days old'
    })
  })

  it('keeps a full 500-row buffer at 500 after an unbuffered held replacement', () => {
    const seeded = applyEventsToMessages(
      {},
      Array.from({ length: 500 }, (_, i) => messageEvent(`m${i}`)),
      500
    )
    const out = applyEventsToMessages(seeded, [replaceEvent(heldMessage('late-held'))], 500)
    expect(out['youtube:c']).toHaveLength(500)
    expect(out['youtube:c']?.some((m) => m.id === 'late-held')).toBe(true)
  })

  it('surfaces an unbuffered replacement that is both hidden and held as a struck row only', () => {
    const seeded = applyEventsToMessages({}, [messageEvent('a')])
    const out = applyEventsToMessages(seeded, [
      replaceEvent({ ...heldMessage('hidden-held'), deleted: true })
    ])
    const row = out['youtube:c']?.find((m) => m.id === 'hidden-held')
    expect(row?.deleted).toBe(true)
    expect(row?.held).toBeUndefined()
  })

  it.each([3, 250])(
    'holds 500 rows plus at most 200 carried review rows (%i review rows in the cut)',
    (reviewCount) => {
      const review = Array.from({ length: reviewCount }, (_, i) =>
        i % 2 === 0 ? flaggedEvent(`r${i}`) : messageEventOf(heldMessage(`r${i}`))
      )
      const plain = Array.from({ length: 520 }, (_, i) => messageEvent(`m${i}`))
      const list = applyEventsToMessages({}, [...review, ...plain], 500)['youtube:c'] ?? []
      const carried = Math.min(reviewCount, 200)
      expect(list).toHaveLength(500 + carried)
      expect(list[0]?.id).toBe(`r${reviewCount - carried}`)
      expect(list[carried]?.id).toBe('m20')
    }
  )

  function messageEventOf(msg: ChatMessage): ChatEvent {
    return { kind: 'message', channelId: msg.channelId, message: msg }
  }
})

describe('the renderer buffer and main’s replay ring', () => {
  it('end in the same rows, order and sticky fields for the same events', () => {
    const held: ChatMessage = { ...message('h', 'youtube:c', 'u3'), held: { actions: [] } }
    const events: ChatEvent[] = [
      messageEvent('a', 'youtube:c', 'u1'),
      messageEvent('b', 'youtube:c', 'u2'),
      { kind: 'message', channelId: 'youtube:c', message: held },
      messageEvent('c', 'youtube:c', 'u1'),
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'h' } },
      { kind: 'replace', channelId: 'youtube:c', message: { ...held } },
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'b' } },
      { kind: 'replace', channelId: 'youtube:c', message: message('b', 'youtube:c', 'u2') },
      { kind: 'authorFlag', channelId: 'youtube:c', authorId: 'u1', reason: 'new account' },
      { kind: 'replace', channelId: 'youtube:c', message: message('a', 'youtube:c', 'u1') }
    ]
    const ring = new EventBacklog(() => 500)
    for (const event of structuredClone(events)) {
      ring.record(event)
    }
    const replay = ring
      .snapshot()
      .flatMap((event) => (event.kind === 'message' ? [event.message] : []))
    const buffer = applyEventsToMessages({}, structuredClone(events), 500)['youtube:c']
    expect(replay).toEqual(buffer)
    expect(replay.map((m) => [m.id, m.deleted, m.held, m.flagReason])).toEqual([
      ['a', undefined, undefined, 'new account'],
      ['b', true, undefined, undefined],
      ['h', true, undefined, undefined],
      ['c', undefined, undefined, 'new account']
    ])
  })

  it('end in the same rows once an author’s flags are cleared, late replacements included', () => {
    const flagged = { ...message('a'), flagged: true, flagReason: 'new account' }
    const events: ChatEvent[] = [
      { kind: 'message', channelId: 'youtube:c', message: flagged },
      messageEvent('b', 'youtube:c', 'u2'),
      { kind: 'authorFlagsCleared', channelId: 'youtube:c', authorId: 'u1' },
      { kind: 'replace', channelId: 'youtube:c', message: flagged },
      { kind: 'authorFlagsCleared', channelId: 'youtube:none', authorId: 'u1' }
    ]
    const ring = new EventBacklog(() => 500)
    for (const event of structuredClone(events)) {
      ring.record(event)
    }
    const buffer = applyEventsToMessages({}, structuredClone(events), 500)
    expect(ring.messagesFor('youtube:c')).toEqual(buffer['youtube:c'])
    expect(buffer).toEqual({
      'youtube:c': [{ ...message('a'), flagCleared: true }, message('b', 'youtube:c', 'u2')]
    })
  })

  it('end in the same rows after a fragment refresh, with only the fragments changed', () => {
    const held: ChatMessage = { ...message('h', 'youtube:c', 'u3'), held: { actions: [] } }
    const fresh = (text: string): ChatMessage['fragments'] => [{ type: 'text', text }]
    const events: ChatEvent[] = [
      messageEvent('a'),
      { kind: 'message', channelId: 'youtube:c', message: held },
      messageEvent('b'),
      messageEvent('c'),
      { kind: 'clear', channelId: 'youtube:c', target: { messageId: 'b' } },
      {
        kind: 'fragments',
        channelId: 'youtube:c',
        rows: [
          { id: 'gone', fragments: fresh('never shown') },
          { id: 'b', fragments: fresh('b again') },
          { id: 'h', fragments: fresh('h again') },
          { id: 'a', fragments: fresh('a again') }
        ]
      }
    ]
    const ring = new EventBacklog(() => 500)
    for (const event of structuredClone(events)) {
      ring.record(event)
    }
    const replay = ring
      .snapshot()
      .flatMap((event) => (event.kind === 'message' ? [event.message] : []))
    const buffer = applyEventsToMessages({}, structuredClone(events), 500)['youtube:c']
    expect(replay).toEqual(buffer)
    expect(buffer).toEqual([
      { ...message('a'), fragments: fresh('a again') },
      { ...held, fragments: fresh('h again') },
      { ...message('b'), fragments: fresh('b again'), deleted: true },
      message('c')
    ])
  })
})

describe('resolveHeldMessage', () => {
  const held = (id: string): ChatMessage => ({ ...message(id), held: { actions: [] } })

  it('resolves a hidden decision to a struck row and clears the held card', () => {
    const seeded: MessageMap = { 'youtube:c': [held('h1')] }
    const out = resolveHeldMessage(seeded, 'youtube:c', 'h1', true)
    const row = out['youtube:c']?.find((m) => m.id === 'h1')
    expect(row?.held).toBeUndefined()
    expect(row?.deleted).toBe(true)
  })

  it('resolves a shown decision to a regular row and clears the held card', () => {
    const seeded: MessageMap = { 'youtube:c': [held('h1')] }
    const out = resolveHeldMessage(seeded, 'youtube:c', 'h1', false)
    const row = out['youtube:c']?.find((m) => m.id === 'h1')
    expect(row?.held).toBeUndefined()
    expect(row?.deleted).toBe(false)
  })

  it('leaves other rows untouched and keeps position', () => {
    const seeded: MessageMap = { 'youtube:c': [message('a'), held('h1'), message('b')] }
    const out = resolveHeldMessage(seeded, 'youtube:c', 'h1', true)
    expect(out['youtube:c']?.map((m) => m.id)).toEqual(['a', 'h1', 'b'])
  })

  it('returns the same map when the message is not buffered or not held', () => {
    const seeded: MessageMap = { 'youtube:c': [message('a')] }
    expect(resolveHeldMessage(seeded, 'youtube:c', 'missing', true)).toBe(seeded)
    // A buffered-but-not-held id is a no-op too (nothing to resolve).
    expect(resolveHeldMessage(seeded, 'youtube:c', 'a', true)).toBe(seeded)
  })

  it('leaves the row pending (unchanged) when the decision is unclassifiable', () => {
    const seeded: MessageMap = { 'youtube:c': [held('h1')] }
    // An unclassifiable action (hides === undefined) must not optimistically flip the row — the held
    // card stays until the server echo resolves it.
    expect(resolveHeldMessage(seeded, 'youtube:c', 'h1', undefined)).toBe(seeded)
  })
})

describe('applyEventsToChannels', () => {
  const channel = (id: string): ChannelInfo => ({
    id,
    platform: 'youtube',
    label: id,
    status: { state: 'offline' },
    streamerKey: id
  })

  it('replaces the list on a channels event', () => {
    const out = applyEventsToChannels([], [{ kind: 'channels', channels: [channel('a')] }])
    expect(out.map((c) => c.id)).toEqual(['a'])
  })

  it('updates one channel status', () => {
    const out = applyEventsToChannels(
      [channel('a'), channel('b')],
      [{ kind: 'status', channelId: 'b', status: { state: 'live' } }]
    )
    expect(out.find((c) => c.id === 'b')?.status).toEqual({ state: 'live' })
    expect(out.find((c) => c.id === 'a')?.status).toEqual({ state: 'offline' })
  })

  it('sets and clears a send restriction', () => {
    const set = applyEventsToChannels(
      [channel('a')],
      [{ kind: 'sendRestriction', channelId: 'a', reason: 'Subscribers-only mode' }]
    )
    expect(set[0]?.sendRestriction).toBe('Subscribers-only mode')
    const cleared = applyEventsToChannels(set, [
      { kind: 'sendRestriction', channelId: 'a', reason: undefined }
    ])
    expect(cleared[0]?.sendRestriction).toBeUndefined()
  })
})

describe('applyEventsToMessages authorUpdate', () => {
  const update: ChatEvent = {
    kind: 'authorUpdate',
    channelId: 'youtube:c',
    login: 'alice',
    avatarUrl: 'https://a.example/alice.png'
  }

  it('back-fills buffered messages from the author that lack an avatar', () => {
    const prev: MessageMap = { 'youtube:c': [message('m1'), message('m2')] }
    const next = applyEventsToMessages(prev, [update])
    expect(
      next['youtube:c']?.every((m) => m.author.avatarUrl === 'https://a.example/alice.png')
    ).toBe(true)
  })

  it('leaves other authors and already-set avatars alone', () => {
    const other = message('m1')
    other.author = { ...other.author, name: 'bob' }
    const settled = message('m2')
    settled.author = { ...settled.author, avatarUrl: 'https://a.example/old.png' }
    const prev: MessageMap = { 'youtube:c': [other, settled] }
    const next = applyEventsToMessages(prev, [update])
    expect(next).toBe(prev)
    expect(next['youtube:c']?.[0]?.author.avatarUrl).toBeUndefined()
    expect(next['youtube:c']?.[1]?.author.avatarUrl).toBe('https://a.example/old.png')
  })

  it('returns prev unchanged for an unknown channel', () => {
    const prev: MessageMap = { 'youtube:other': [message('m1', 'youtube:other')] }
    expect(applyEventsToMessages(prev, [update])).toBe(prev)
  })
})

describe('applyEventsToMessages — account-age flags', () => {
  it('flags the author’s buffered rows in that chat only', () => {
    const before = applyEventsToMessages({}, [
      messageEvent('a', 'youtube:c', 'u1'),
      messageEvent('b', 'youtube:c', 'u2'),
      messageEvent('c', 'youtube:other', 'u1')
    ])
    const after = applyEventsToMessages(before, [
      {
        kind: 'authorFlag',
        channelId: 'youtube:c',
        authorId: 'u1',
        reason: 'account under 1 day old'
      }
    ])
    expect(after['youtube:c']?.map((m) => [m.id, m.flagReason])).toEqual([
      ['a', 'account under 1 day old'],
      ['b', undefined]
    ])
    expect(after['youtube:other']).toBe(before['youtube:other'])
  })
})

// Owner decision (2026-12-13): a flag marks only rows still shown; it never brings a row back.
describe('applyEventsToMessages — a flag after the author left the buffer', () => {
  it('changes nothing', () => {
    const before = applyEventsToMessages({}, [messageEvent('b', 'youtube:c', 'u2')])
    const after = applyEventsToMessages(before, [
      {
        kind: 'authorFlag',
        channelId: 'youtube:c',
        authorId: 'u1',
        reason: 'account under 7 days old'
      }
    ])
    expect(after).toBe(before)
  })
})
