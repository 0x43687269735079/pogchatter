import { describe, expect, it } from 'vitest'
import type { ChatEvent, ChatMessage } from '@shared/model'
import { ADMITTED_IDS_PER_CHANNEL, EventAdmission } from '@main/EventAdmission'

const CHAT = 'youtube:Qz7mT2vLk9A'
const OTHER_CHAT = 'twitch:made_up_streamer'

function line(id: string, over: Partial<ChatMessage> = {}): ChatEvent {
  const message: ChatMessage = {
    id,
    platform: 'youtube',
    channelId: CHAT,
    timestamp: Date.parse('2026-12-13T20:00:00Z'),
    author: {
      id: 'UCq3fT8mZb2Lw9Xc4Ns7Vd1E',
      name: '@quiet_otter',
      displayName: 'quiet_otter',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hello' }],
    ...over
  }
  return { kind: 'message', channelId: CHAT, message }
}

/** The ids of the lines `admission` lets through, in order. */
function admittedIds(admission: EventAdmission, channelId: string, ids: string[]): string[] {
  return ids.filter((id) => admission.admit(channelId, line(id)))
}

/** Every ordering of `items`. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items]
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest
    ])
  )
}

describe('EventAdmission', () => {
  it('admits a chat line once per channel and drops its repeats', () => {
    const admission = new EventAdmission()
    expect(admission.admit(CHAT, line('a'))).toBe(true)
    expect(admission.admit(CHAT, line('a'))).toBe(false)
    expect(admission.admit(CHAT, line('a', { snapshot: true }))).toBe(false)
    expect(admission.admit(CHAT, line('b'))).toBe(true)
  })

  it('admits the same id in another channel', () => {
    const admission = new EventAdmission()
    expect(admission.admit(CHAT, line('a'))).toBe(true)
    expect(admission.admit(OTHER_CHAT, line('a'))).toBe(true)
    expect(admission.admit(OTHER_CHAT, line('a'))).toBe(false)
  })

  it('admits each id once whatever order the copies arrive in', () => {
    // An opening answer (a, b, c) and a reload repeating two of its lines, in every interleaving.
    const copies = ['a', 'b', 'c', 'a', 'c']
    for (const order of permutations(copies)) {
      const admitted = admittedIds(new EventAdmission(), CHAT, order)
      expect([...admitted].sort()).toEqual(['a', 'b', 'c'])
    }
  })

  it('drops the repeat of a line whose id was built from its content, like any other', () => {
    const admission = new EventAdmission()
    expect(admission.admit(CHAT, line('built', { syntheticId: true }))).toBe(true)
    expect(admission.admit(CHAT, line('built', { syntheticId: true }))).toBe(false)
  })

  it('always admits events that add no line, and they use up no id', () => {
    const admission = new EventAdmission()
    const { message } = line('a') as ChatEvent & { kind: 'message' }
    const others: ChatEvent[] = [
      { kind: 'replace', channelId: CHAT, message },
      { kind: 'clear', channelId: CHAT, target: { messageId: 'a' } },
      { kind: 'clear', channelId: CHAT, target: {} },
      { kind: 'status', channelId: CHAT, status: { state: 'connecting' } },
      { kind: 'authorFlag', channelId: CHAT, authorId: message.author.id, reason: 'new' },
      { kind: 'authorUpdate', channelId: CHAT, login: 'quiet_otter', avatarUrl: '' },
      { kind: 'sendRestriction', channelId: CHAT, reason: undefined }
    ]
    for (const event of [...others, ...others]) {
      expect(admission.admit(CHAT, event)).toBe(true)
    }
    expect(admission.admit(CHAT, line('a'))).toBe(true)
    for (const event of others) {
      expect(admission.admit(CHAT, event)).toBe(true)
    }
  })

  it.each([
    ['3 ids', 3, 10],
    ['the default 20,000 ids', ADMITTED_IDS_PER_CHANNEL, 3 * ADMITTED_IDS_PER_CHANNEL]
  ])('remembers at most %s per channel, forgetting the oldest first', (_, capacity, sent) => {
    const admission =
      capacity === ADMITTED_IDS_PER_CHANNEL ? new EventAdmission() : new EventAdmission(capacity)
    const ids = Array.from({ length: sent }, (_unused, n) => `id-${n}`)
    expect(admittedIds(admission, CHAT, ids)).toHaveLength(sent)
    // Exactly the newest `capacity` are still known; the one before them has been forgotten.
    expect(admittedIds(admission, CHAT, ids.slice(sent - capacity))).toEqual([])
    expect(admission.admit(CHAT, line(`id-${sent - capacity - 1}`))).toBe(true)
  })

  it('forgets by first arrival: a repeat does not keep an id alive', () => {
    const admission = new EventAdmission(2)
    admission.admit(CHAT, line('a'))
    admission.admit(CHAT, line('b'))
    expect(admission.admit(CHAT, line('a'))).toBe(false)
    admission.admit(CHAT, line('c'))
    // 'a' arrived first, so it went when 'c' came, although it was seen again after 'b'.
    expect(admission.admit(CHAT, line('b'))).toBe(false)
    expect(admission.admit(CHAT, line('a'))).toBe(true)
  })

  it('counts each channel apart', () => {
    const admission = new EventAdmission(2)
    admittedIds(admission, CHAT, ['a', 'b'])
    admittedIds(admission, OTHER_CHAT, ['x', 'y'])
    expect(admittedIds(admission, CHAT, ['a', 'b'])).toEqual([])
    expect(admittedIds(admission, OTHER_CHAT, ['x', 'y'])).toEqual([])
  })

  it('forgets a released channel and keeps the others', () => {
    const admission = new EventAdmission()
    admittedIds(admission, CHAT, ['a'])
    admittedIds(admission, OTHER_CHAT, ['a'])
    admission.release(CHAT)
    expect(admission.admit(CHAT, line('a'))).toBe(true)
    expect(admission.admit(OTHER_CHAT, line('a'))).toBe(false)
  })

  it('releasing a channel it never saw does nothing', () => {
    const admission = new EventAdmission()
    admission.release(CHAT)
    expect(admission.admit(CHAT, line('a'))).toBe(true)
  })

  it('releases every channel that is no longer open', () => {
    const admission = new EventAdmission()
    admittedIds(admission, CHAT, ['a'])
    admittedIds(admission, OTHER_CHAT, ['a'])
    admittedIds(admission, 'twitch:closed_too', ['a'])
    admission.retainChannels([OTHER_CHAT, 'twitch:never_seen'])
    expect(admission.admit(CHAT, line('a'))).toBe(true)
    expect(admission.admit('twitch:closed_too', line('a'))).toBe(true)
    expect(admission.admit(OTHER_CHAT, line('a'))).toBe(false)
  })
})
