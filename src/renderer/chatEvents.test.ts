import { describe, expect, it } from 'vitest'
import type { AppSettings, ChatEvent, ChatMessage } from '@shared/model'
import { BACKLOG_MESSAGES_PER_CHANNEL, DEFAULT_SETTINGS, MIN_BUFFER_SIZE } from '@shared/model'
import { seenIdCapacity, SeenMessageIds, tagMessage } from '@renderer/chatEvents'

function message(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm',
    platform: 'youtube',
    channelId: 'c',
    timestamp: 0,
    author: {
      id: 'u',
      name: '@alice',
      displayName: 'Alice',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hello world' }],
    ...over
  }
}

function messageEvent(over: Partial<ChatMessage> = {}): ChatEvent & { kind: 'message' } {
  const msg = message(over)
  return { kind: 'message', channelId: msg.channelId, message: msg }
}

function settings(over: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...over }
}

// The alerts a tagged message raises (count, sound, flash, notification, tab levels) are decided by
// ingestChatBatch from what the batch changed in the buffers; chatIngestion.test.ts covers them.
describe('tagMessage', () => {
  const highlightAlice = { pattern: 'alice', isRegex: false, target: 'user' as const }
  const watchWorld = {
    rules: [{ pattern: 'world', isRegex: false }],
    sound: true,
    notify: true
  }

  it('tags a highlighted message in place and reports the rule defaults (flash + sound on)', () => {
    const tagged = message()
    const hits = tagMessage(tagged, settings({ highlights: [highlightAlice] }))
    expect(tagged.ping).toEqual({ color: '#e8b339' })
    expect(tagged.flagged).toBeUndefined()
    expect(hits).toEqual({
      highlight: { color: '#e8b339', flash: true, sound: true, notify: false },
      watchlist: false
    })
  })

  it('reports a rule that unticks flash/sound and ticks notify — the tag still applies', () => {
    const tagged = message()
    const rule = { ...highlightAlice, color: '#f00', flash: false, sound: false, notify: true }
    const hits = tagMessage(tagged, settings({ highlights: [rule] }))
    expect(tagged.ping).toEqual({ color: '#f00' })
    expect(hits.highlight).toEqual({ color: '#f00', flash: false, sound: false, notify: true })
  })

  it('flags a watchlist hit in place', () => {
    const tagged = message()
    const hits = tagMessage(tagged, settings({ moderation: watchWorld }))
    expect(tagged.flagged).toBe(true)
    expect(tagged.termMatch).toBe(true)
    expect(tagged.ping).toBeUndefined()
    expect(hits).toEqual({ highlight: undefined, watchlist: true })
  })

  it('tags and reports both when a message hits a highlight and the watchlist', () => {
    const tagged = message()
    const hits = tagMessage(
      tagged,
      settings({ highlights: [highlightAlice], moderation: watchWorld })
    )
    expect(tagged.ping).toBeDefined()
    expect(tagged.flagged).toBe(true)
    expect(hits.highlight).toBeDefined()
    expect(hits.watchlist).toBe(true)
  })

  it('tags history like any other line: whether it alerts is not decided here', () => {
    for (const history of [{ backlog: true }, { snapshot: true }]) {
      const tagged = message(history)
      const hits = tagMessage(
        tagged,
        settings({ highlights: [highlightAlice], moderation: watchWorld })
      )
      expect(tagged.ping).toEqual({ color: '#e8b339' })
      expect(tagged.flagged).toBe(true)
      expect(hits.watchlist).toBe(true)
    }
  })

  it('never tags system lines', () => {
    const tagged = message({ system: true })
    const hits = tagMessage(
      tagged,
      settings({ highlights: [highlightAlice], moderation: watchWorld })
    )
    expect(tagged.ping).toBeUndefined()
    expect(tagged.flagged).toBeUndefined()
    expect(hits).toEqual({ highlight: undefined, watchlist: false })
  })

  it('leaves a message that matches nothing untouched, keeping a flag it arrived with', () => {
    const plain = message()
    expect(tagMessage(plain, settings())).toEqual({ highlight: undefined, watchlist: false })
    expect(plain).toEqual(message())

    const stamped = message({ flagged: true, flagReason: 'account under 7 days old' })
    tagMessage(stamped, settings())
    expect(stamped.flagged).toBe(true)
    expect(stamped.flagReason).toBe('account under 7 days old')
    expect(stamped.termMatch).toBeUndefined()
  })
})

describe('SeenMessageIds', () => {
  it('passes a first delivery through and drops the re-send before the alert policy runs', () => {
    const seen = new SeenMessageIds()
    expect(seen.filter([messageEvent()], 100)).toHaveLength(1)
    expect(seen.filter([messageEvent()], 100)).toEqual([])
  })

  it('records a held/hidden replacement id so a later same-id message is dropped', () => {
    const seen = new SeenMessageIds()
    // An unbuffered held replacement surfaces a visible row; its id must be remembered.
    const replace: ChatEvent = {
      kind: 'replace',
      channelId: 'c',
      message: message({ held: { actions: [] } })
    }
    expect(seen.filter([replace], 100)).toHaveLength(1) // the replace itself passes through
    // A later same-id message is dropped before the alert policy.
    expect(seen.filter([messageEvent()], 100)).toEqual([])
  })

  it('does not record a plain (approved/edited) replacement id', () => {
    const seen = new SeenMessageIds()
    // A plain replacement creates no row in the renderer, so it must not pre-empt a real message.
    seen.filter([{ kind: 'replace', channelId: 'c', message: message() }], 100)
    expect(seen.filter([messageEvent()], 100)).toHaveLength(1)
  })

  it('tracks channels independently and passes non-message events through', () => {
    const seen = new SeenMessageIds()
    seen.filter([messageEvent()], 100)
    const out = seen.filter(
      [
        messageEvent(), // duplicate in channel c
        messageEvent({ channelId: 'd' }), // same id, different channel — fresh
        { kind: 'status', channelId: 'c', status: { state: 'live' } }
      ],
      100
    )
    expect(out.map((event) => event.kind)).toEqual(['message', 'status'])
  })

  it('evicts the oldest ids first at capacity', () => {
    const seen = new SeenMessageIds()
    seen.filter([messageEvent({ id: 'a' }), messageEvent({ id: 'b' })], 2)
    seen.filter([messageEvent({ id: 'c' })], 2) // evicts 'a'
    expect(seen.filter([messageEvent({ id: 'a' })], 2)).toHaveLength(1) // 'a' re-enters, evicts 'b'
    expect(seen.filter([messageEvent({ id: 'c' })], 2)).toHaveLength(0) // 'c' still remembered
    expect(seen.filter([messageEvent({ id: 'b' })], 2)).toHaveLength(1)
  })

  it('forgets a channel on a whole-chat clear so a post-clear re-send can re-enter', () => {
    const seen = new SeenMessageIds()
    seen.filter([messageEvent()], 100)
    const out = seen.filter([{ kind: 'clear', channelId: 'c', target: {} }, messageEvent()], 100)
    expect(out.map((event) => event.kind)).toEqual(['clear', 'message'])
  })

  it('keeps remembering ids across per-message and per-user clears', () => {
    const seen = new SeenMessageIds()
    seen.filter([messageEvent()], 100)
    const out = seen.filter(
      [{ kind: 'clear', channelId: 'c', target: { messageId: 'm' } }, messageEvent()],
      100
    )
    expect(out.map((event) => event.kind)).toEqual(['clear'])
  })

  it('drops state for channels removed by a channels event', () => {
    const seen = new SeenMessageIds()
    seen.filter([messageEvent()], 100)
    seen.filter([{ kind: 'channels', channels: [] }], 100)
    expect(seen.filter([messageEvent()], 100)).toHaveLength(1)
  })
})

describe('seenIdCapacity', () => {
  it('floors the dedup window at the backlog replay size', () => {
    expect(seenIdCapacity(MIN_BUFFER_SIZE)).toBe(BACKLOG_MESSAGES_PER_CHANNEL * 2)
    expect(seenIdCapacity(5000)).toBe(10_000)
  })

  it('a full backlog replay never evicts its own ids, so dedup survives a crash-reload fold', () => {
    const seen = new SeenMessageIds()
    const capacity = seenIdCapacity(MIN_BUFFER_SIZE)
    const replay: ChatEvent[] = []
    for (let i = 0; i < BACKLOG_MESSAGES_PER_CHANNEL; i += 1) {
      replay.push(messageEvent({ id: `m${i}` }))
    }
    expect(seen.filter(replay, capacity)).toHaveLength(BACKLOG_MESSAGES_PER_CHANNEL)

    // A YouTube invalidation re-send of the OLDEST replayed message must still be deduped —
    // with a bufferSize*2 window (200 < 300) it would have been evicted within the fold.
    expect(seen.filter([messageEvent({ id: 'm0' })], capacity)).toHaveLength(0)
  })
})
