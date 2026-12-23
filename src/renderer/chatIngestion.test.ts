import { describe, expect, it } from 'vitest'
import {
  type AppSettings,
  type AuthState,
  type ChannelInfo,
  type ChatEvent,
  type ChatMessage,
  DEFAULT_SETTINGS,
  MIN_BUFFER_SIZE
} from '@shared/model'
import { type IngestContext, type IngestResult, ingestChatBatch } from '@renderer/chatIngestion'
import { type MessageMap, PAUSED_TRIM_HEADROOM } from '@renderer/chatState'
import type { UnreadLevel } from '@renderer/unread'

const CHAT = 'youtube:Qx7bLm2Rk9A'
const OTHER = 'youtube:Hn3vTq8Wp0Z'
const TWITCH = 'twitch:mossyfernstream'
const FLAGGED = '__flagged__'
const HERON = 'UCa1B2c3D4e5F6g7H8i9J0kL'
const OTTER = 'UCz9Y8x7W6v5U4t3S2r1Q0pM'
const REASON = 'account under 7 days old'
const AGE_NOTICE = { title: '⚑ New account flagged', body: REASON }
const HELD: Pick<ChatMessage, 'held'> = { held: { actions: [] } }

function msg(id: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    platform: 'youtube',
    channelId: CHAT,
    timestamp: 1_000,
    author: {
      id: HERON,
      name: '@quietheron',
      displayName: 'Quiet Heron',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hello there' }],
    ...over
  }
}

function otter(): ChatMessage['author'] {
  return { ...msg('x').author, id: OTTER, name: '@riverotter', displayName: 'River Otter' }
}

function added(message: ChatMessage): ChatEvent {
  return { kind: 'message', channelId: message.channelId, message }
}

function replaced(message: ChatMessage): ChatEvent {
  return { kind: 'replace', channelId: message.channelId, message }
}

function ageFlag(channelId: string, authorId: string): ChatEvent {
  return { kind: 'authorFlag', channelId, authorId, reason: REASON }
}

function channel(id: string): ChannelInfo {
  return { id, platform: 'youtube', label: id, status: { state: 'connected' }, streamerKey: id }
}

function settingsWith(over: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    layout: 'tabs',
    accountAge: { ...DEFAULT_SETTINGS.accountAge, enabled: true },
    ...over
  }
}

const BASE = settingsWith()
const LOUD_FLAGS = settingsWith({ moderation: { rules: [], sound: true, notify: true } })
const HERON_HIGHLIGHT = settingsWith({
  highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user' }]
})
const HERON_NOTIFY = settingsWith({
  highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user', notify: true }]
})
const SCAM_WATCHLIST = settingsWith({
  moderation: { rules: [{ pattern: 'scam', isRegex: false }], sound: true, notify: true }
})

function context(over: Partial<IngestContext> = {}): IngestContext {
  return {
    settings: BASE,
    paused: new Set(),
    prevUnread: new Map(),
    activeId: OTHER,
    flaggedColumnId: FLAGGED,
    wasFlaggedVisible: false,
    ageAlerted: new Set(),
    ...over
  }
}

/** Buffers holding `rows`, built by a replay so nothing about them counts as an alert. */
function buffered(rows: ChatMessage[], settings: AppSettings = BASE): MessageMap {
  return ingestChatBatch({}, rows.map(added), context({ settings, suppressSideEffects: true }))
    .messages
}

function ingest(
  events: ChatEvent[],
  over: Partial<IngestContext> = {},
  prev: MessageMap = {}
): IngestResult {
  return ingestChatBatch(prev, events, context(over))
}

function expectNoAlert(result: IngestResult): void {
  expect(result.added).toBe(0)
  expect(result.sound).toBe(false)
  expect(result.flashed).toEqual(new Set())
  expect(result.notify).toBeUndefined()
}

const BOTH_TABS = new Map<string, UnreadLevel>([
  [CHAT, 'alert'],
  [FLAGGED, 'alert']
])

describe('a live message', () => {
  it('is buffered and counted, raising its inactive tab to activity and nothing else', () => {
    const result = ingest([added(msg('m1'))])
    expect(result.messages[CHAT]?.map((row) => row.id)).toEqual(['m1'])
    expect(result.added).toBe(1)
    expect(result.sound).toBe(false)
    expect(result.flashed).toEqual(new Set())
    expect(result.notify).toBeUndefined()
    expect(result.unread).toEqual(new Map([[CHAT, 'activity']]))
    expect(result.latchReviewPanel).toBe(false)
  })

  it('alerts a highlight with the rule defaults: tag, flash, sound, its own tab only', () => {
    const line = msg('m1')
    const result = ingest([added(line), added(msg('m2'))], { settings: HERON_HIGHLIGHT })
    expect(line.ping).toEqual({ color: '#e8b339' })
    expect(result.added).toBe(2)
    expect(result.sound).toBe(true)
    expect(result.flashed).toEqual(new Set([CHAT]))
    expect(result.notify).toBeUndefined()
    expect(result.unread).toEqual(new Map([[CHAT, 'alert']]))
  })

  it('honours a rule that unticks flash and sound: the tag still applies', () => {
    const settings = settingsWith({
      highlights: [
        { pattern: 'quietheron', isRegex: false, target: 'user', flash: false, sound: false }
      ]
    })
    const line = msg('m1')
    const result = ingest([added(line)], { settings })
    expect(line.ping).toBeDefined()
    expect(result.sound).toBe(false)
    expect(result.flashed).toEqual(new Set())
  })

  it('notifies as ★ for the last notifying highlight in the batch', () => {
    const second = msg('m2', {
      author: { ...msg('x').author, displayName: 'Heron Again' },
      fragments: [{ type: 'text', text: 'hi again' }]
    })
    const result = ingest([added(msg('m1')), added(second)], { settings: HERON_NOTIFY })
    expect(result.notify).toEqual({ title: '★ Heron Again', body: 'hi again' })
  })

  it('alerts a watchlist hit: flag, flash, sound, ⚑ notification, chat and flagged tabs', () => {
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'free scam link' }] })
    const result = ingest([added(hit)], { settings: SCAM_WATCHLIST, wasFlaggedVisible: true })
    expect(hit.flagged).toBe(true)
    expect(hit.termMatch).toBe(true)
    expect(result.sound).toBe(true)
    expect(result.flashed).toEqual(new Set([CHAT]))
    expect(result.notify).toEqual({ title: '⚑ Quiet Heron', body: 'free scam link' })
    expect(result.unread).toEqual(BOTH_TABS)
    // A watchlist hit shows the view through its rule; it is not a review-panel latch.
    expect(result.latchReviewPanel).toBe(false)
  })

  it('flashes a watchlist hit without sound or notification when those are off', () => {
    const settings = settingsWith({
      moderation: { rules: [{ pattern: 'scam', isRegex: false }], sound: false, notify: false }
    })
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'scam' }] })
    const result = ingest([added(hit)], { settings })
    expect(result.flashed).toEqual(new Set([CHAT]))
    expect(result.sound).toBe(false)
    expect(result.notify).toBeUndefined()
  })

  it('notifies a line hitting a notifying highlight and the watchlist once, as ⚑', () => {
    const settings: AppSettings = { ...SCAM_WATCHLIST, highlights: HERON_NOTIFY.highlights }
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'scam' }] })
    const result = ingest([added(hit)], { settings })
    expect(result.notify).toEqual({ title: '⚑ Quiet Heron', body: 'scam' })
  })

  it('counts a system line without tagging or alerting it', () => {
    const settings: AppSettings = { ...SCAM_WATCHLIST, highlights: HERON_HIGHLIGHT.highlights }
    const line = msg('m1', { system: true, fragments: [{ type: 'text', text: 'scam' }] })
    const result = ingest([added(line)], { settings })
    expect(line.ping).toBeUndefined()
    expect(line.flagged).toBeUndefined()
    expect(result.added).toBe(1)
    expect(result.sound).toBe(false)
    expect(result.flashed).toEqual(new Set())
  })

  it('latches a held line and raises both tabs in the same batch, silently', () => {
    const result = ingest([added(msg('h1', HELD))])
    expect(result.latchReviewPanel).toBe(true)
    expect(result.unread).toEqual(BOTH_TABS)
    expect(result.added).toBe(1)
    expect(result.sound).toBe(false)
    expect(result.flashed).toEqual(new Set())
    expect(result.notify).toBeUndefined()
  })

  it('does not count or alert an id already in the buffer: nothing was committed', () => {
    const prev = buffered([msg('m1')], HERON_HIGHLIGHT)
    const result = ingest([added(msg('m1'))], { settings: HERON_HIGHLIGHT }, prev)
    expect(result.messages).toBe(prev)
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
  })
})

describe('history in a live batch', () => {
  it.each([
    ['a fetched backlog line', { platform: 'twitch', channelId: TWITCH, backlog: true }],
    ['an opening-snapshot line', { snapshot: true }]
  ] as const)('tags %s but never counts, alerts or raises a tab for it', (_name, history) => {
    const settings: AppSettings = { ...SCAM_WATCHLIST, highlights: HERON_HIGHLIGHT.highlights }
    const line = msg('s1', { ...history, fragments: [{ type: 'text', text: 'scam' }] })
    const result = ingest([added(line)], { settings, wasFlaggedVisible: true })
    expect(line.ping).toEqual({ color: '#e8b339' })
    expect(line.flagged).toBe(true)
    expect(result.messages[line.channelId]?.map((row) => row.id)).toEqual(['s1'])
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(false)
  })

  it('raises both tabs for a history held item but nothing for a history ping', () => {
    const held = msg('s1', { snapshot: true, ...HELD })
    const ping = msg('t1', { platform: 'twitch', channelId: TWITCH, backlog: true })
    const result = ingest([added(held), added(ping)], { settings: HERON_HIGHLIGHT })
    expect(result.unread).toEqual(BOTH_TABS)
    expect(result.latchReviewPanel).toBe(true)
    expectNoAlert(result)
  })

  it('does not alert or record a history line that arrives age-flagged', () => {
    const line = msg('s1', { snapshot: true, flagged: true, flagReason: REASON })
    const result = ingest([added(line)], { settings: LOUD_FLAGS })
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.ageAlerted.size).toBe(0)
    // The row is on screen and wants review, so the panel still shows.
    expect(result.latchReviewPanel).toBe(true)
  })
})

describe('an account-age flag', () => {
  it('that marks a buffered row alerts in full and records the author', () => {
    const prev = buffered([msg('m1'), msg('m2', { author: otter() })])
    const ctx = context({ settings: LOUD_FLAGS })
    const result = ingestChatBatch(prev, [ageFlag(CHAT, HERON)], ctx)
    expect(result.messages[CHAT]?.map((row) => [row.id, row.flagged, row.flagReason])).toEqual([
      ['m1', true, REASON],
      ['m2', undefined, undefined]
    ])
    expect(result.latchReviewPanel).toBe(true)
    expect(result.unread).toEqual(BOTH_TABS)
    expect(result.flashed).toEqual(new Set([CHAT]))
    expect(result.sound).toBe(true)
    expect(result.notify).toEqual(AGE_NOTICE)
    expect(result.added).toBe(0)
    expect(result.ageAlerted).toEqual(new Set([`${CHAT}|${HERON}`]))
    expect(ctx.ageAlerted.size).toBe(0)
  })

  it('follows the moderation sound and notify settings', () => {
    const settings = settingsWith({ moderation: { rules: [], sound: false, notify: false } })
    const result = ingest([ageFlag(CHAT, HERON)], { settings }, buffered([msg('m1')]))
    expect(result.flashed).toEqual(new Set([CHAT]))
    expect(result.sound).toBe(false)
    expect(result.notify).toBeUndefined()
  })

  it('raises only the flagged tab when the flagged chat is the active tab', () => {
    const result = ingest([ageFlag(CHAT, HERON)], { activeId: CHAT }, buffered([msg('m1')]))
    expect(result.unread).toEqual(new Map([[FLAGGED, 'alert']]))
  })

  it.each([
    ['the chat has no buffer', []],
    ['the author has no row left in the buffer', [msg('m2', { author: otter() })]],
    ['the rows already carry the reason', [msg('m1', { flagged: true, flagReason: REASON })]],
    ['the author only has a system line', [msg('m1', { system: true })]]
  ])('that marks no row has no effect at all when %s', (_name, rows) => {
    const prev = buffered(rows)
    const ctx = context({ settings: LOUD_FLAGS, wasFlaggedVisible: true })
    const result = ingestChatBatch(prev, [ageFlag(CHAT, HERON)], ctx)
    expect(result.messages).toBe(prev)
    expect(result.unread).toBe(ctx.prevUnread)
    expect(result.ageAlerted).toBe(ctx.ageAlerted)
    expect(result.latchReviewPanel).toBe(false)
    expectNoAlert(result)
  })

  it('that marked no row leaves the alert to the author’s next live flagged line, once', () => {
    const settings = LOUD_FLAGS
    const missed = ingest([ageFlag(CHAT, HERON)], { settings })
    const stamped = (id: string): ChatEvent => added(msg(id, { flagged: true, flagReason: REASON }))

    const first = ingest([stamped('m1')], { settings, ageAlerted: missed.ageAlerted })
    expect(first.sound).toBe(true)
    expect(first.flashed).toEqual(new Set([CHAT]))
    expect(first.notify).toEqual(AGE_NOTICE)
    expect(first.unread).toEqual(BOTH_TABS)
    expect(first.latchReviewPanel).toBe(true)
    expect(first.ageAlerted).toEqual(new Set([`${CHAT}|${HERON}`]))

    const second = ingest(
      [stamped('m2')],
      { settings, ageAlerted: first.ageAlerted, wasFlaggedVisible: true },
      first.messages
    )
    expect(second.added).toBe(1)
    expect(second.sound).toBe(false)
    expect(second.flashed).toEqual(new Set())
    expect(second.notify).toBeUndefined()
    expect(second.ageAlerted).toBe(first.ageAlerted)
    // Still a flagged row arriving: the tabs show it, without the sound.
    expect(second.unread).toEqual(BOTH_TABS)
  })

  it('that marked a row is not alerted again by the author’s later flagged lines', () => {
    const settings = LOUD_FLAGS
    const flagged = ingest([ageFlag(CHAT, HERON)], { settings }, buffered([msg('m1')]))
    const later = ingest(
      [added(msg('m2', { flagged: true, flagReason: REASON }))],
      { settings, ageAlerted: flagged.ageAlerted },
      flagged.messages
    )
    expect(later.sound).toBe(false)
    expect(later.flashed).toEqual(new Set())
    expect(later.notify).toBeUndefined()
  })

  it('alerts each chat and each author separately', () => {
    const settings = LOUD_FLAGS
    const seen = new Set([`${CHAT}|${HERON}`])
    const otherAuthor = msg('m1', { author: otter(), flagged: true, flagReason: REASON })
    const otherChat = msg('m2', { channelId: TWITCH, flagged: true, flagReason: REASON })
    const result = ingest([added(otherAuthor), added(otherChat)], { settings, ageAlerted: seen })
    expect(result.flashed).toEqual(new Set([CHAT, TWITCH]))
    expect(result.ageAlerted).toEqual(
      new Set([`${CHAT}|${HERON}`, `${CHAT}|${OTTER}`, `${TWITCH}|${HERON}`])
    )
    expect(seen.size).toBe(1)
  })

  it('applies in arrival order: a flag after the row in the same batch marks and alerts it', () => {
    const result = ingest([added(msg('m1')), ageFlag(CHAT, HERON)], { settings: LOUD_FLAGS })
    expect(result.messages[CHAT]?.[0]?.flagReason).toBe(REASON)
    expect(result.sound).toBe(true)
    expect(result.latchReviewPanel).toBe(true)
  })
})

describe('the age-alert record', () => {
  const recorded = new Set([`${CHAT}|${HERON}`, `${TWITCH}|${OTTER}`])

  it('drops the entries of chats a channels event removed and keeps the rest', () => {
    const result = ingest([{ kind: 'channels', channels: [channel(TWITCH)] }], {
      ageAlerted: recorded
    })
    expect(result.ageAlerted).toEqual(new Set([`${TWITCH}|${OTTER}`]))
    expect(recorded.size).toBe(2)
  })

  it('is handed back untouched when every recorded chat is still open', () => {
    const result = ingest([{ kind: 'channels', channels: [channel(CHAT), channel(TWITCH)] }], {
      ageAlerted: recorded
    })
    expect(result.ageAlerted).toBe(recorded)
  })

  it('alerts a removed chat’s author again once the chat is re-added', () => {
    const settings = LOUD_FLAGS
    const removed = ingest([{ kind: 'channels', channels: [] }], { ageAlerted: recorded })
    const result = ingest([added(msg('m1', { flagged: true, flagReason: REASON }))], {
      settings,
      ageAlerted: removed.ageAlerted
    })
    expect(result.sound).toBe(true)
  })

  it('is empty while account-age flagging is off, and nothing is recorded', () => {
    const off = settingsWith({
      accountAge: { ...DEFAULT_SETTINGS.accountAge, enabled: false },
      moderation: { rules: [], sound: true, notify: true }
    })
    const idle = ingest([], { settings: off, ageAlerted: recorded })
    expect(idle.ageAlerted.size).toBe(0)
    expect(recorded.size).toBe(2)

    const stamped = msg('m1', { flagged: true, flagReason: REASON })
    const flaggedRow = ingest(
      [added(stamped), ageFlag(CHAT, OTTER)],
      { settings: off, ageAlerted: recorded },
      buffered([msg('m0', { author: otter() })])
    )
    expect(flaggedRow.ageAlerted.size).toBe(0)
    // The flagged rows are on screen all the same, so they still alert.
    expect(flaggedRow.sound).toBe(true)
  })
})

describe('a replacement', () => {
  it('re-tags a buffered row in place without counting, alerting or raising a tab', () => {
    const prev = buffered([msg('m0'), msg('m1'), msg('m2')], HERON_HIGHLIGHT)
    const edited = msg('m1', { fragments: [{ type: 'text', text: 'edited' }] })
    const result = ingest([replaced(edited)], { settings: HERON_HIGHLIGHT }, prev)
    expect(result.messages[CHAT]?.map((row) => row.id)).toEqual(['m0', 'm1', 'm2'])
    expect(result.messages[CHAT]?.[1]).toEqual({ ...edited, ping: { color: '#e8b339' } })
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(false)
  })

  it('that newly holds a buffered row latches and raises both tabs, silently', () => {
    const prev = buffered([msg('m1')])
    const result = ingest([replaced(msg('m1', HELD))], { settings: LOUD_FLAGS }, prev)
    expect(result.messages[CHAT]?.[0]?.held).toEqual({ actions: [] })
    expect(result.latchReviewPanel).toBe(true)
    expect(result.unread).toEqual(BOTH_TABS)
    expectNoAlert(result)
  })

  it('that holds a row never buffered inserts it, latches and raises both tabs', () => {
    const prev = buffered([msg('m1', { timestamp: 2_000 })])
    const held = msg('h1', { timestamp: 1_500, ...HELD })
    const result = ingest([replaced(held)], { settings: LOUD_FLAGS }, prev)
    expect(result.messages[CHAT]?.map((row) => row.id)).toEqual(['h1', 'm1'])
    expect(result.latchReviewPanel).toBe(true)
    expect(result.unread).toEqual(BOTH_TABS)
    expectNoAlert(result)
  })

  it('of a row already held is not a second review arrival', () => {
    const first = ingest([replaced(msg('h1', HELD))])
    expect(first.unread).toEqual(BOTH_TABS)
    const again = msg('h1', { ...HELD, fragments: [{ type: 'text', text: 're-tokenised' }] })
    const second = ingest([replaced(again)], { wasFlaggedVisible: true }, first.messages)
    expect(second.messages[CHAT]?.[0]?.fragments).toEqual(again.fragments)
    expect(second.latchReviewPanel).toBe(false)
    expect(second.unread.size).toBe(0)
  })

  it('that releases a held row, or surfaces a hidden one, is not a review arrival', () => {
    const prev = buffered([msg('h1', HELD)])
    const approved = ingest([replaced(msg('h1'))], {}, prev)
    expect(approved.messages[CHAT]?.[0]?.held).toBeUndefined()
    expect(approved.latchReviewPanel).toBe(false)
    expect(approved.unread.size).toBe(0)

    const hidden = ingest([replaced(msg('d1', { deleted: true }))])
    expect(hidden.messages[CHAT]?.[0]?.deleted).toBe(true)
    expect(hidden.latchReviewPanel).toBe(false)
    expect(hidden.unread.size).toBe(0)
  })

  it('that is plain and was never buffered changes nothing', () => {
    const prev = buffered([msg('m1')])
    const result = ingest([replaced(msg('m9'))], {}, prev)
    expect(result.messages).toBe(prev)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(false)
  })

  it('that holds a deleted row stays deleted and is not a review arrival', () => {
    const cleared = ingest(
      [{ kind: 'clear', channelId: CHAT, target: { messageId: 'm1' } }],
      {},
      buffered([msg('m1')])
    )
    const result = ingest([replaced(msg('m1', HELD))], {}, cleared.messages)
    expect(result.messages[CHAT]?.[0]?.deleted).toBe(true)
    expect(result.messages[CHAT]?.[0]?.held).toBeUndefined()
    expect(result.latchReviewPanel).toBe(false)
    expect(result.unread.size).toBe(0)
  })
})

describe('a fragment refresh', () => {
  /** New fragments for rows of `CHAT`, each one text run reading `text`. */
  function refreshed(
    ...rows: Array<[id: string, text: string]>
  ): Extract<ChatEvent, { kind: 'fragments' }> {
    return {
      kind: 'fragments',
      channelId: CHAT,
      rows: rows.map(([id, text]) => ({ id, fragments: [{ type: 'text', text }] }))
    }
  }

  // Rules that would tag, flag and alert every refreshed row below, were it treated as a message.
  const EVERY_RULE = settingsWith({
    highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user', notify: true }],
    moderation: { rules: [{ pattern: 'scam', isRegex: false }], sound: true, notify: true }
  })

  it('gives the rows it names their new fragments and changes nothing else about them', () => {
    const cleared = ingest(
      [{ kind: 'clear', channelId: CHAT, target: { messageId: 'gone' } }],
      {},
      buffered([msg('plain'), msg('held', HELD), msg('gone'), msg('other')])
    ).messages
    const [plain, held, gone, other] = cleared[CHAT] ?? []

    const result = ingest(
      [refreshed(['plain', 'a scam'], ['held', 'a scam'], ['gone', 'a scam'])],
      { settings: EVERY_RULE, wasFlaggedVisible: true },
      cleared
    )

    const scam = [{ type: 'text', text: 'a scam' }]
    expect(result.messages[CHAT]).toEqual([
      { ...plain, fragments: scam },
      { ...held, fragments: scam },
      { ...gone, fragments: scam },
      other
    ])
    expect(result.messages[CHAT]?.[1]?.held).toEqual({ actions: [] })
    expect(result.messages[CHAT]?.[2]?.deleted).toBe(true)
    expect(result.messages[CHAT]?.[3]).toBe(other)
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(false)
  })

  it('skips an id that is not buffered, and inserts nothing for it', () => {
    const prev = buffered([msg('m1'), msg('m2')])
    const result = ingest([refreshed(['m9', 'unseen'], ['m2', 'seen'])], {}, prev)
    expect(result.messages[CHAT]?.map((row) => row.id)).toEqual(['m1', 'm2'])
    expect(result.messages[CHAT]?.[0]).toBe(prev[CHAT]?.[0])
    expect(result.messages[CHAT]?.[1]?.fragments).toEqual([{ type: 'text', text: 'seen' }])
  })

  it('hands the buffers back unchanged when it names no buffered row', () => {
    const prev = buffered([msg('m1')])
    expect(ingest([refreshed(['m9', 'unseen'])], {}, prev).messages).toBe(prev)
    expect(ingest([refreshed()], {}, prev).messages).toBe(prev)
    expect(
      ingest([{ ...refreshed(['m1', 'elsewhere']), channelId: OTHER }], {}, prev).messages
    ).toBe(prev)
  })

  it('applies in arrival order, after a row that arrived in the same batch', () => {
    const result = ingest([added(msg('m1')), refreshed(['m1', 'refreshed'])])
    expect(result.messages[CHAT]?.map((row) => row.fragments)).toEqual([
      [{ type: 'text', text: 'refreshed' }]
    ])
    expect(result.added).toBe(1)
  })
})

describe('tab levels', () => {
  it('never accumulate on the active tab', () => {
    const result = ingest([added(msg('m1'))], { settings: HERON_HIGHLIGHT, activeId: CHAT })
    expect(result.unread.size).toBe(0)
  })

  it('are not raised for the flagged view by a plain highlight', () => {
    const result = ingest([added(msg('m1'))], {
      settings: HERON_HIGHLIGHT,
      wasFlaggedVisible: true
    })
    expect(result.unread).toEqual(new Map([[CHAT, 'alert']]))
  })

  it('are not raised for the flagged view while it is the active tab', () => {
    const result = ingest([added(msg('h1', HELD))], { activeId: FLAGGED })
    expect(result.unread).toEqual(new Map([[CHAT, 'alert']]))
  })

  it('are not raised for a flagged view that is hidden and that this batch does not latch', () => {
    const result = ingest([added(msg('m1', { flagged: true }))])
    expect(result.unread).toEqual(new Map([[CHAT, 'alert']]))
    expect(result.latchReviewPanel).toBe(false)
  })

  it('do not let a later plain message downgrade an alert', () => {
    const prevUnread = new Map<string, UnreadLevel>([[CHAT, 'alert']])
    const result = ingest([added(msg('m1'))], { prevUnread })
    expect(result.unread).toBe(prevUnread)
  })

  it('come back as the same map when nothing was raised', () => {
    const prevUnread = BOTH_TABS
    const result = ingest([added(msg('h1', HELD))], { prevUnread, wasFlaggedVisible: true })
    expect(result.unread).toBe(prevUnread)
  })

  it('leave the previous map unmodified when something was raised', () => {
    const prevUnread = new Map<string, UnreadLevel>([[TWITCH, 'activity']])
    const result = ingest([added(msg('m1'))], { prevUnread })
    expect(result.unread).toEqual(
      new Map([
        [TWITCH, 'activity'],
        [CHAT, 'activity']
      ])
    )
    expect(prevUnread).toEqual(new Map([[TWITCH, 'activity']]))
  })

  it('are left alone outside the tabs layout, while the alerts still fire', () => {
    const settings: AppSettings = { ...HERON_HIGHLIGHT, layout: 'scroll' }
    const prevUnread = new Map<string, UnreadLevel>()
    const result = ingest([added(msg('m1')), added(msg('h1', HELD))], { settings, prevUnread })
    expect(result.unread).toBe(prevUnread)
    expect(result.sound).toBe(true)
    expect(result.latchReviewPanel).toBe(true)
  })

  it('do not depend on where in the batch the review item sits', () => {
    const flagged = (): ChatEvent => added(msg('m1', { channelId: TWITCH, flagged: true }))
    const held = (): ChatEvent => added(msg('h1', HELD))
    const plain = (): ChatEvent => added(msg('m2'))
    const expected = new Map<string, UnreadLevel>([
      [CHAT, 'alert'],
      [TWITCH, 'alert'],
      [FLAGGED, 'alert']
    ])
    for (const events of [
      [flagged(), held(), plain()],
      [held(), plain(), flagged()],
      [plain(), flagged(), held()]
    ]) {
      const result = ingest(events)
      expect(result.unread).toEqual(expected)
      expect(result.latchReviewPanel).toBe(true)
      expect(result.added).toBe(3)
    }
  })
})

describe('clearing an author’s flags', () => {
  const clearFlags = (authorId: string, channelId = CHAT): ChatEvent => ({
    kind: 'authorFlagsCleared',
    channelId,
    authorId
  })
  const AGE = { flagged: true, flagReason: REASON }
  const up = { prevUnread: BOTH_TABS, wasFlaggedVisible: true }

  it('lowers the flagged tab with the last row to review, alerting nothing', () => {
    const result = ingest([clearFlags(HERON)], up, buffered([msg('m1', AGE)]))
    expect(result.messages[CHAT]?.map((row) => row.flagged)).toEqual([undefined])
    expect(result.unread).toEqual(new Map([[CHAT, 'alert']]))
    expectNoAlert(result)
  })

  it.each([
    ['another flagged author', msg('m2', { ...AGE, author: otter() })],
    ['a held message of the same author', msg('h1', HELD)],
    ['a flagged row in another chat', msg('m2', { ...AGE, channelId: OTHER })]
  ])('leaves the flagged tab raised for %s', (_name, row) => {
    const result = ingest([clearFlags(HERON)], up, buffered([msg('m1', AGE), row]))
    expect(result.unread).toEqual(BOTH_TABS)
  })

  it('stays cleared through a replay, though the watchlist still matches the line', () => {
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'scam' }] })
    const cleared = ingest(
      [clearFlags(HERON)],
      { settings: SCAM_WATCHLIST },
      buffered([hit], SCAM_WATCHLIST)
    )
    const replayed = buffered(cleared.messages[CHAT] ?? [], SCAM_WATCHLIST)
    expect(replayed[CHAT]?.map((row) => [row.id, row.flagged])).toEqual([['m1', undefined]])
  })

  // Flagged rows outlive the history limit; a clear must not make the app forget it was reviewed.
  it('stays cleared when the message is hidden after the chat has moved far past it', () => {
    const settings: AppSettings = { ...SCAM_WATCHLIST, bufferSize: 100 }
    const scam: Partial<ChatMessage> = { fragments: [{ type: 'text', text: 'scam' }] }
    const chatter = (from: number): ChatEvent[] =>
      Array.from({ length: 150 }, (_, i) =>
        added(msg(`x${from + i}`, { author: otter(), timestamp: 5_000 + from + i }))
      )
    let { messages } = ingest([added(msg('m1', scam)), ...chatter(0)], { settings })
    messages = ingest([clearFlags(HERON)], { settings }, messages).messages
    messages = ingest(chatter(150), { settings }, messages).messages
    const hidden = replaced(msg('m1', { ...scam, deleted: true }))
    messages = ingest([hidden], { settings }, messages).messages
    const rows = messages[CHAT]?.filter((row) => row.id === 'm1')
    expect(rows?.map((row) => [row.deleted, row.flagged])).toEqual([[true, undefined]])
  })

  // Sent before the clear but delivered after it: nobody has seen it.
  it('still flags an unseen message of the author that arrives already hidden', () => {
    const settings = SCAM_WATCHLIST
    const scam: Partial<ChatMessage> = { fragments: [{ type: 'text', text: 'scam' }] }
    const cleared = ingest([clearFlags(HERON)], { settings }, buffered([msg('m1', scam)], settings))
    const unseen = replaced(msg('m2', { ...scam, deleted: true }))
    const next = ingest([unseen], { settings }, cleared.messages)
    expect(next.messages[CHAT]?.map((row) => [row.id, row.flagged])).toEqual([
      ['m1', undefined],
      ['m2', true]
    ])
  })

  it('still flags the author’s next watchlist hit', () => {
    const hit = (id: string): ChatMessage =>
      msg(id, { fragments: [{ type: 'text', text: 'scam' }] })
    const settings = SCAM_WATCHLIST
    const cleared = ingest([clearFlags(HERON)], { settings }, buffered([hit('m1')], settings))
    const next = ingest([added(hit('m2'))], { settings }, cleared.messages)
    expect(next.messages[CHAT]?.map((row) => row.flagged)).toEqual([undefined, true])
  })
})

describe('a replay', () => {
  it('restores rows, tags, the latch and the age record, and alerts nothing', () => {
    const settings: AppSettings = { ...LOUD_FLAGS, highlights: HERON_HIGHLIGHT.highlights }
    const ping = msg('m1')
    const result = ingest(
      [
        added(ping),
        added(msg('m2', { author: otter() })),
        ageFlag(CHAT, OTTER),
        added(msg('h1', { timestamp: 500, ...HELD }))
      ],
      { settings, suppressSideEffects: true, wasFlaggedVisible: true }
    )
    expect(ping.ping).toEqual({ color: '#e8b339' })
    expect(result.messages[CHAT]?.map((row) => [row.id, row.flagReason])).toEqual([
      ['h1', undefined],
      ['m1', undefined],
      ['m2', REASON]
    ])
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(true)
    expect(result.ageAlerted).toEqual(new Set([`${CHAT}|${OTTER}`]))
  })

  it.each([
    ['a held row', msg('h1', HELD)],
    ['an age-flagged row', msg('m1', { flagged: true, flagReason: REASON })]
  ])('latches the review panel for %s', (_name, row) => {
    const result = ingest([added(row)], { suppressSideEffects: true })
    expect(result.latchReviewPanel).toBe(true)
    expect(result.unread.size).toBe(0)
  })

  it('does not latch for plain, highlighted or watchlist rows', () => {
    const settings: AppSettings = { ...SCAM_WATCHLIST, highlights: HERON_HIGHLIGHT.highlights }
    const hit = msg('m2', { fragments: [{ type: 'text', text: 'scam' }] })
    const result = ingest([added(msg('m1')), added(hit)], { settings, suppressSideEffects: true })
    expect(result.latchReviewPanel).toBe(false)
  })

  it('records a replayed age-flagged line, so its author’s next live line stays quiet', () => {
    const settings = LOUD_FLAGS
    const replayed = ingest([added(msg('m1', { flagged: true, flagReason: REASON }))], {
      settings,
      suppressSideEffects: true
    })
    const live = ingest(
      [added(msg('m2', { flagged: true, flagReason: REASON }))],
      { settings, ageAlerted: replayed.ageAlerted },
      replayed.messages
    )
    expect(live.added).toBe(1)
    expect(live.sound).toBe(false)
    expect(live.notify).toBeUndefined()
  })
})

describe('the rest of a batch', () => {
  const AUTH: AuthState = {
    twitch: { configured: true, loggedIn: true, userName: 'mossyfern' },
    youtube: { loggedIn: false, channels: [] },
    credentialStorage: 'encrypted'
  }

  it('surfaces the last auth state and applies clears and channel removal, with no alert', () => {
    const twitchLine = msg('t1', { platform: 'twitch', channelId: TWITCH })
    const prev = buffered([msg('m1'), twitchLine])
    const result = ingest(
      [
        { kind: 'auth', auth: { ...AUTH, credentialStorage: 'memory' } },
        { kind: 'status', channelId: CHAT, status: { state: 'connected' } },
        { kind: 'clear', channelId: CHAT, target: { messageId: 'm1' } },
        { kind: 'auth', auth: AUTH },
        { kind: 'channels', channels: [channel(CHAT)] }
      ],
      {},
      prev
    )
    expect(result.auth).toBe(AUTH)
    expect(result.messages).toEqual({ [CHAT]: [{ ...msg('m1'), deleted: true }] })
    expectNoAlert(result)
    expect(result.unread.size).toBe(0)
    expect(result.latchReviewPanel).toBe(false)
  })

  it('hands everything back unchanged for an empty batch', () => {
    const prev = buffered([msg('m1')])
    const ctx = context()
    expect(ingestChatBatch(prev, [], ctx)).toEqual({
      messages: prev,
      unread: ctx.prevUnread,
      added: 0,
      flashed: new Set(),
      sound: false,
      notify: undefined,
      latchReviewPanel: false,
      ageAlerted: ctx.ageAlerted,
      auth: undefined
    })
    expect(ingestChatBatch(prev, [], ctx).messages).toBe(prev)
  })

  it('leaves the previous buffers unmodified', () => {
    const prev = buffered([msg('m1')])
    const before = structuredClone(prev)
    ingest([added(msg('m2')), ageFlag(CHAT, HERON), replaced(msg('m1', HELD))], {}, prev)
    expect(prev).toEqual(before)
  })

  it('trims to the configured buffer size, or to a paused chat’s higher ceiling', () => {
    const settings = settingsWith({ bufferSize: MIN_BUFFER_SIZE })
    const events = Array.from({ length: MIN_BUFFER_SIZE + 5 }, (_unused, index) =>
      added(msg(`m${index}`, { timestamp: index }))
    )
    const trimmed = ingest(events, { settings })
    expect(trimmed.messages[CHAT]).toHaveLength(MIN_BUFFER_SIZE)
    expect(trimmed.messages[CHAT]?.[0]?.id).toBe('m5')
    expect(trimmed.added).toBe(MIN_BUFFER_SIZE + 5)

    const paused = ingest(events, { settings, paused: new Set([CHAT]) })
    expect(paused.messages[CHAT]).toHaveLength(MIN_BUFFER_SIZE + 5)
    expect(MIN_BUFFER_SIZE + 5).toBeLessThan(MIN_BUFFER_SIZE + PAUSED_TRIM_HEADROOM)
  })
})
