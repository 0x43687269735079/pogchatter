import { describe, expect, it } from 'vitest'
import { BACKLOG_MESSAGES_PER_CHANNEL } from '@shared/model'
import type { ChannelInfo, ChatEvent, ChatMessage } from '@shared/model'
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

function snapshotMessages(backlog: EventBacklog): Array<{ channelId: string; id: string }> {
  return backlog.snapshot().flatMap((event) => {
    return event.kind === 'message' ? [{ channelId: event.channelId, id: event.message.id }] : []
  })
}

describe('EventBacklog', () => {
  it('replays recorded messages per channel in arrival order', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record(messageEvent('x', 'twitch:d'))
    backlog.record(messageEvent('b'))
    expect(snapshotMessages(backlog)).toEqual([
      { channelId: 'youtube:c', id: 'a' },
      { channelId: 'youtube:c', id: 'b' },
      { channelId: 'twitch:d', id: 'x' }
    ])
  })

  it('keeps as many messages as the configured buffer', () => {
    // The renderer shows `bufferSize` rows; a catalogue change must be able to re-tokenise them all.
    const backlog = new EventBacklog(() => 5)
    for (let i = 0; i < 8; i += 1) {
      backlog.record(messageEvent(`m${i}`))
    }
    const ids = snapshotMessages(backlog).map((entry) => entry.id)
    expect(ids).toEqual(['m3', 'm4', 'm5', 'm6', 'm7'])
  })

  it('caps each channel at the ring size, dropping the oldest', () => {
    const backlog = new EventBacklog()
    for (let i = 0; i < BACKLOG_MESSAGES_PER_CHANNEL + 50; i += 1) {
      backlog.record(messageEvent(`m${i}`))
    }
    const ids = snapshotMessages(backlog).map((entry) => entry.id)
    expect(ids).toHaveLength(BACKLOG_MESSAGES_PER_CHANNEL)
    expect(ids[0]).toBe('m50')
    expect(ids.at(-1)).toBe(`m${BACKLOG_MESSAGES_PER_CHANNEL + 49}`)
  })

  it('marks a deletion by message id so the replay reflects it', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record(messageEvent('b'))
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { messageId: 'a' } })
    const replayed = backlog
      .snapshot()
      .flatMap((event) => (event.kind === 'message' ? [event.message] : []))
    expect(replayed.find((m) => m.id === 'a')?.deleted).toBe(true)
    expect(replayed.find((m) => m.id === 'b')?.deleted).toBeUndefined()
  })

  it("marks all of a user's messages deleted in the replay", () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a', 'youtube:c', 'spammer'))
    backlog.record(messageEvent('b', 'youtube:c', 'other'))
    backlog.record(messageEvent('c', 'youtube:c', 'spammer'))
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { userId: 'spammer' } })
    const deleted = backlog
      .snapshot()
      .flatMap((event) =>
        event.kind === 'message' && event.message.deleted === true ? [event.message.id] : []
      )
    expect(deleted).toEqual(['a', 'c'])
  })

  it('forgets a channel on a whole-chat clear', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: {} })
    expect(backlog.snapshot()).toEqual([])
  })

  it('prunes channels missing from a channels event', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record(messageEvent('x', 'twitch:d'))
    backlog.record({ kind: 'channels', channels: [{ id: 'twitch:d' } as ChannelInfo] })
    expect(snapshotMessages(backlog)).toEqual([{ channelId: 'twitch:d', id: 'x' }])
  })

  it('messagesFor returns a channel’s buffered messages oldest-first, excluding non-message events', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record({ kind: 'status', channelId: 'youtube:c', status: { state: 'live' } })
    backlog.record(messageEvent('b'))
    backlog.record(messageEvent('c'))
    expect(backlog.messagesFor('youtube:c').map((m) => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('messagesFor returns an empty array for an unknown channel', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    expect(backlog.messagesFor('twitch:unknown')).toEqual([])
  })

  it('gives the rows a fragment refresh names their new fragments, so the replay shows them', () => {
    const backlog = new EventBacklog()
    const held: ChatMessage = { ...message('h'), held: { actions: [] } }
    backlog.record(messageEvent('a'))
    backlog.record({ kind: 'message', channelId: 'youtube:c', message: held })
    backlog.record(messageEvent('b'))
    backlog.record(messageEvent('d'))
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { messageId: 'd' } })
    const edited: ChatMessage['fragments'] = [{ type: 'text', text: 'edited' }]

    backlog.record({
      kind: 'fragments',
      channelId: 'youtube:c',
      rows: ['a', 'h', 'd'].map((id) => ({ id, fragments: edited }))
    })

    // Only the fragments change: the held row is still held and the deleted row still deleted.
    expect(backlog.snapshot()).toEqual([
      { kind: 'message', channelId: 'youtube:c', message: { ...message('a'), fragments: edited } },
      { kind: 'message', channelId: 'youtube:c', message: { ...held, fragments: edited } },
      messageEvent('b'),
      {
        kind: 'message',
        channelId: 'youtube:c',
        message: { ...message('d'), fragments: edited, deleted: true }
      }
    ])
  })

  it('leaves the ring as it was for a fragment refresh of an unknown id or channel', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    const fragments: ChatMessage['fragments'] = [{ type: 'text', text: 'edited' }]

    backlog.record({ kind: 'fragments', channelId: 'youtube:c', rows: [{ id: 'gone', fragments }] })
    backlog.record({ kind: 'fragments', channelId: 'twitch:d', rows: [{ id: 'a', fragments }] })

    expect(backlog.snapshot()).toEqual([messageEvent('a')])
  })

  it('ignores status and auth events', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record({ kind: 'status', channelId: 'youtube:c', status: { state: 'live' } })
    backlog.record({ kind: 'sendRestriction', channelId: 'youtube:c', reason: undefined })
    expect(snapshotMessages(backlog).map((entry) => entry.id)).toEqual(['a'])
  })

  it('replaces a buffered row in place so a decided held card does not resurrect', () => {
    const backlog = new EventBacklog()
    backlog.record({
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message('a'), held: { actions: [] } }
    })
    // The held card is decided (hidden) — the ring must show the decided state on replay.
    backlog.record({
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...message('a'), deleted: true }
    })
    const replayed = backlog
      .snapshot()
      .flatMap((event) => (event.kind === 'message' ? [event.message] : []))
    expect(replayed).toHaveLength(1)
    expect(replayed[0]?.held).toBeUndefined()
    expect(replayed[0]?.deleted).toBe(true)
  })

  it('retains an unbuffered held replacement so the moderation backlog survives a reload', () => {
    const backlog = new EventBacklog()
    backlog.record({
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...message('held-1'), held: { actions: [] } }
    })
    const replayed = backlog
      .snapshot()
      .flatMap((event) => (event.kind === 'message' ? [event.message] : []))
    expect(replayed.map((m) => m.id)).toEqual(['held-1'])
    expect(replayed[0]?.held).toBeDefined()
  })

  it('retains an unbuffered hidden replacement, and ignores a plain approved one', () => {
    const backlog = new EventBacklog()
    backlog.record({
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...message('rm-1'), deleted: true }
    })
    // A plain unbuffered approved/edited replacement is nothing to moderate — dropped.
    backlog.record({ kind: 'replace', channelId: 'youtube:c', message: message('appr-1') })
    expect(snapshotMessages(backlog).map((entry) => entry.id)).toEqual(['rm-1'])
  })
})

describe('EventBacklog — the retained-row rules the renderer shares', () => {
  function replayed(backlog: EventBacklog): ChatMessage[] {
    return backlog.snapshot().flatMap((event) => (event.kind === 'message' ? [event.message] : []))
  }
  const held = (id: string, authorId = 'u1'): ChatMessage => ({
    ...message(id, 'youtube:c', authorId),
    held: { headerText: 'Held for review', actions: [] }
  })

  it('replays a held row cleared by id without its review controls', () => {
    const backlog = new EventBacklog()
    backlog.record({ kind: 'message', channelId: 'youtube:c', message: held('h') })
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { messageId: 'h' } })
    expect(replayed(backlog)).toMatchObject([{ id: 'h', deleted: true }])
    expect(replayed(backlog)[0]?.held).toBeUndefined()
  })

  it("replays a held row cleared with its author's messages without its review controls", () => {
    const backlog = new EventBacklog()
    backlog.record({ kind: 'message', channelId: 'youtube:c', message: held('h', 'spammer') })
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { userId: 'spammer' } })
    expect(replayed(backlog)[0]?.deleted).toBe(true)
    expect(replayed(backlog)[0]?.held).toBeUndefined()
  })

  it('keeps a deleted row deleted when a replacement arrives after the deletion', () => {
    const backlog = new EventBacklog()
    backlog.record(messageEvent('a'))
    backlog.record({ kind: 'clear', channelId: 'youtube:c', target: { messageId: 'a' } })
    backlog.record({ kind: 'replace', channelId: 'youtube:c', message: held('a') })
    expect(replayed(backlog)[0]?.deleted).toBe(true)
    expect(replayed(backlog)[0]?.held).toBeUndefined()
  })

  it('keeps the avatar and age flag when a late back-fill replaces a row', () => {
    const backlog = new EventBacklog()
    const original = message('a')
    backlog.record({ kind: 'message', channelId: 'youtube:c', message: original })
    backlog.record({
      kind: 'authorUpdate',
      channelId: 'youtube:c',
      login: 'alice',
      avatarUrl: 'https://a.example/alice.png'
    })
    backlog.record({ kind: 'authorFlag', channelId: 'youtube:c', authorId: 'u1', reason: 'new' })
    backlog.record({
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...original, reward: { id: 'r1', name: 'Hydrate' } }
    })
    expect(replayed(backlog)[0]).toMatchObject({
      reward: { id: 'r1', name: 'Hydrate' },
      author: { avatarUrl: 'https://a.example/alice.png' },
      flagged: true,
      flagReason: 'new'
    })
  })

  it('keeps a full 500-row ring at 500 after an unbuffered held replacement', () => {
    const backlog = new EventBacklog(() => 500)
    for (let i = 0; i < 500; i += 1) {
      backlog.record(messageEvent(`m${i}`))
    }
    backlog.record({ kind: 'replace', channelId: 'youtube:c', message: held('late-held') })
    const ids = replayed(backlog).map((m) => m.id)
    expect(ids).toHaveLength(500)
    expect(ids[0]).toBe('m1')
    expect(ids.at(-1)).toBe('late-held')
  })

  it('carries a flagged row across the trim, as the renderer does', () => {
    const backlog = new EventBacklog(() => 5)
    backlog.record({
      kind: 'message',
      channelId: 'youtube:c',
      message: { ...message('f'), flagged: true, termMatch: true }
    })
    for (let i = 0; i < 8; i += 1) {
      backlog.record(messageEvent(`m${i}`))
    }
    expect(replayed(backlog).map((m) => m.id)).toEqual(['f', 'm3', 'm4', 'm5', 'm6', 'm7'])
  })

  it.each([3, 250])(
    'holds 500 rows plus at most 200 carried review rows (%i review rows in the cut)',
    (reviewCount) => {
      const backlog = new EventBacklog(() => 500)
      for (let i = 0; i < reviewCount; i += 1) {
        const row = i % 2 === 0 ? { ...message(`r${i}`), flagged: true } : held(`r${i}`)
        backlog.record({ kind: 'message', channelId: 'youtube:c', message: row })
      }
      for (let i = 0; i < 520; i += 1) {
        backlog.record(messageEvent(`m${i}`))
      }
      const ids = replayed(backlog).map((m) => m.id)
      const carried = Math.min(reviewCount, 200)
      expect(ids).toHaveLength(500 + carried)
      expect(ids[0]).toBe(`r${reviewCount - carried}`)
      expect(ids[carried]).toBe('m20')
    }
  )

  it('retains an unbuffered replacement that is both hidden and held as a deleted row only', () => {
    const backlog = new EventBacklog()
    backlog.record({
      kind: 'replace',
      channelId: 'youtube:c',
      message: { ...held('hidden-held'), deleted: true }
    })
    expect(replayed(backlog)).toMatchObject([{ id: 'hidden-held', deleted: true }])
    expect(replayed(backlog)[0]?.held).toBeUndefined()
  })
})

it('back-fills retained messages when an author update arrives', () => {
  const backlog = new EventBacklog()
  backlog.record(messageEvent('m1'))
  backlog.record(messageEvent('m2'))
  backlog.record({
    kind: 'authorUpdate',
    channelId: 'youtube:c',
    login: 'alice',
    avatarUrl: 'https://a.example/alice.png'
  })
  const replayed = backlog.snapshot()
  expect(replayed).toHaveLength(2)
  for (const event of replayed) {
    if (event.kind === 'message') {
      expect(event.message.author.avatarUrl).toBe('https://a.example/alice.png')
    }
  }
})

describe('EventBacklog — account-age flags', () => {
  it('keeps a flag in the replay, so a reloaded renderer still shows it', () => {
    const backlog = new EventBacklog()
    const msg = (id: string, authorId: string): ChatEvent => ({
      kind: 'message',
      channelId: 'twitch:c',
      message: {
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
        fragments: [{ type: 'text', text: 'hi' }]
      }
    })
    backlog.record(msg('a', '111'))
    backlog.record(msg('b', '222'))
    backlog.record({
      kind: 'authorFlag',
      channelId: 'twitch:c',
      authorId: '111',
      reason: 'account under 7 days old'
    })
    const replay = backlog.snapshot()
    expect(
      replay.map((event) => (event.kind === 'message' ? event.message.flagReason : 'x'))
    ).toEqual(['account under 7 days old', undefined])
  })

  // Owner decision (2026-12-13): a flag marks only rows still shown; one whose author has left the
  // buffer adds nothing back.
  it('adds nothing when the author has no row left', () => {
    const backlog = new EventBacklog()
    const other: ChatEvent = {
      kind: 'message',
      channelId: 'twitch:c',
      message: {
        id: 'b',
        platform: 'twitch',
        channelId: 'twitch:c',
        timestamp: 2,
        author: {
          id: '222',
          name: 'x',
          displayName: 'x',
          badges: [],
          roles: { broadcaster: false, moderator: false }
        },
        fragments: [{ type: 'text', text: 'hi' }]
      }
    }
    backlog.record(other)
    backlog.record({
      kind: 'authorFlag',
      channelId: 'twitch:c',
      authorId: '111',
      reason: 'account under 7 days old'
    })
    expect(backlog.messagesFor('twitch:c').map((m) => [m.id, m.flagReason])).toEqual([
      ['b', undefined]
    ])
  })
})
