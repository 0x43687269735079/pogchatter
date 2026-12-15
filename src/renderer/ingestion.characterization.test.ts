/**
 * Characterization of the renderer's ingestion and alert path. The harness below does what
 * App.tsx does with a batch (live batches in `applyLive`, main's backlog replay): filter re-sent
 * ids, fold the batch once with `ingestChatBatch`, commit the result, and record each side effect
 * App would fire: sound, column flash, OS notification, the msg/s counter, tab-bar unread levels
 * and the flagged-view latch.
 *
 * These tests were first written against the earlier path, where alerts were computed from the raw
 * events before the buffers were touched. Alerts now come from the rows a batch actually changed.
 * Each test whose pinned outcome changed with that says so, and why, in a comment; every other test
 * pins behaviour that stayed the same.
 */
import { describe, expect, it } from 'vitest'
import {
  type AppSettings,
  type AuthState,
  type ChatEvent,
  type ChatMessage,
  DEFAULT_SETTINGS
} from '@shared/model'
import { BacklogGate } from '@renderer/backlogGate'
import { seenIdCapacity, SeenMessageIds } from '@renderer/chatEvents'
import { ingestChatBatch, type IngestResult } from '@renderer/chatIngestion'
import type { MessageMap } from '@renderer/chatState'
import { FLAGGED_COLUMN_ID } from '@renderer/columnOrder'
import { flaggedViewVisible } from '@renderer/moderation'
import type { UnreadLevel } from '@renderer/unread'

const YT_A = 'youtube:Qx7bLm2Rk9A'
const YT_B = 'youtube:Hn3vTq8Wp0Z'
const TW = 'twitch:mossyfernstream'
const HERON_ID = 'UCa1B2c3D4e5F6g7H8i9J0kL'
const OTTER_ID = 'UCz9Y8x7W6v5U4t3S2r1Q0pM'
const AGE_REASON = 'account under 7 days old'

interface Notification {
  title: string
  body: string
}

/** Everything App keeps or fires for ingestion, as observed after each batch and render. */
interface Shell {
  readonly seen: SeenMessageIds
  messages: MessageMap
  unread: ReadonlyMap<string, UnreadLevel>
  ageAlerted: ReadonlySet<string>
  heldSeen: boolean
  flaggedVisible: boolean
  flashed: string[]
  sounds: number
  notifications: Notification[]
  added: number
  auth: AuthState | undefined
}

/** The App state `applyLive` reads through refs. */
interface View {
  settings: AppSettings
  activeId: string | undefined
}

function hasModerationRules(settings: AppSettings): boolean {
  return settings.moderation.rules.some((rule) => rule.pattern.trim() !== '')
}

/**
 * App's render: `flaggedViewVisible` into its ref. The latch itself is no longer found by scanning
 * the buffers after a render; the batch that commits a row to review sets it (see `ingest`).
 */
function render(shell: Shell, settings: AppSettings): void {
  shell.flaggedVisible = flaggedViewVisible({
    alwaysShow: settings.alwaysShowModerationPanel,
    hasRules: hasModerationRules(settings),
    heldSeen: shell.heldSeen
  })
}

function newShell(settings: AppSettings): Shell {
  const shell: Shell = {
    seen: new SeenMessageIds(),
    messages: {},
    unread: new Map(),
    ageAlerted: new Set(),
    heldSeen: false,
    flaggedVisible: false,
    flashed: [],
    sounds: 0,
    notifications: [],
    added: 0,
    auth: undefined
  }
  render(shell, settings)
  return shell
}

/** App's `ingest`: one fold per batch (no channel paused for scrollback), committed once. */
function ingest(shell: Shell, events: ChatEvent[], view: View, isReplay: boolean): IngestResult {
  const { settings } = view
  const fresh = shell.seen.filter(events, seenIdCapacity(settings.bufferSize))
  const result = ingestChatBatch(shell.messages, fresh, {
    settings,
    paused: new Set(),
    prevUnread: shell.unread,
    activeId: view.activeId,
    flaggedColumnId: FLAGGED_COLUMN_ID,
    wasFlaggedVisible: shell.flaggedVisible || shell.heldSeen,
    ageAlerted: shell.ageAlerted,
    suppressSideEffects: isReplay
  })
  shell.messages = result.messages
  shell.unread = result.unread
  shell.ageAlerted = result.ageAlerted
  if (result.latchReviewPanel) {
    shell.heldSeen = true
  }
  return result
}

/** App's `applyLive`: commit the batch, fire its effects, then the render that follows. */
function deliverLive(shell: Shell, events: ChatEvent[], view: View): void {
  const result = ingest(shell, events, view, false)
  if (result.auth !== undefined) {
    shell.auth = result.auth
  }
  shell.added += result.added
  shell.flashed.push(...result.flashed)
  if (result.sound) {
    shell.sounds += 1
  }
  if (result.notify !== undefined) {
    shell.notifications.push(result.notify)
  }
  render(shell, view.settings)
}

/** App's backlog fold: filtered, tagged and buffered, with no alert side effects. */
function replay(shell: Shell, events: ChatEvent[], settings: AppSettings): void {
  ingest(shell, events, { settings, activeId: undefined }, true)
  render(shell, settings)
}

/** App's event subscription: each delivered batch goes through the gate, as `onEvents` does. */
function gateInto(shell: Shell, gate: BacklogGate, view: View): (events: ChatEvent[]) => void {
  return (events) => {
    gate.deliver(
      events,
      (batch) => deliverLive(shell, batch, view),
      (replayed) => replay(shell, replayed, view.settings)
    )
  }
}

/** Main's replay ring as it arrives in the event stream. */
function replayOf(...events: ChatEvent[]): ChatEvent {
  return { kind: 'replay', events }
}

function msg(id: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    platform: 'youtube',
    channelId: YT_A,
    timestamp: 1_000,
    author: {
      id: HERON_ID,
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
  return {
    id: OTTER_ID,
    name: '@riverotter',
    displayName: 'River Otter',
    badges: [],
    roles: { broadcaster: false, moderator: false }
  }
}

function added(message: ChatMessage): ChatEvent {
  return { kind: 'message', channelId: message.channelId, message }
}

function replaced(message: ChatMessage): ChatEvent {
  return { kind: 'replace', channelId: message.channelId, message }
}

function authorFlag(channelId: string, authorId: string): ChatEvent {
  return { kind: 'authorFlag', channelId, authorId, reason: AGE_REASON }
}

function settingsWith(over: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, layout: 'tabs', ...over }
}

const HERON_HIGHLIGHT = settingsWith({
  highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user' }]
})
const SCAM_WATCHLIST = settingsWith({
  moderation: { rules: [{ pattern: 'scam', isRegex: false }], sound: true, notify: true }
})
// Account-age flagging is on here, as it is whenever main sends age flags: ingestion remembers who
// it alerted only while the feature is on.
const NOTIFY_FLAGS = settingsWith({
  moderation: { rules: [], sound: true, notify: true },
  accountAge: { ...DEFAULT_SETTINGS.accountAge, enabled: true }
})

function view(settings: AppSettings, activeId: string | undefined = YT_B): View {
  return { settings, activeId }
}

function ids(shell: Shell, channelId: string): string[] {
  return (shell.messages[channelId] ?? []).map((message) => message.id)
}

function heldForReview(): Pick<ChatMessage, 'held'> {
  return { held: { actions: [] } }
}

describe('live messages', () => {
  it('counts a plain line and raises its inactive tab to activity, with no alert', () => {
    const settings = settingsWith()
    const shell = newShell(settings)
    deliverLive(shell, [added(msg('m1'))], view(settings))
    expect(shell.added).toBe(1)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
    expect(shell.unread).toEqual(new Map([[YT_A, 'activity']]))
    expect(shell.heldSeen).toBe(false)
    expect(ids(shell, YT_A)).toEqual(['m1'])
  })

  it('leaves the active tab without an unread level', () => {
    const settings = settingsWith()
    const shell = newShell(settings)
    deliverLive(shell, [added(msg('m1'))], view(settings, YT_A))
    expect(shell.unread.size).toBe(0)
  })

  it('tags a highlight, flashes, sounds once per batch and alerts only its own tab', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    const first = msg('m1')
    deliverLive(shell, [added(first), added(msg('m2'))], view(HERON_HIGHLIGHT))
    expect(first.ping).toEqual({ color: '#e8b339' })
    expect(shell.added).toBe(2)
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toEqual([])
    expect(shell.unread).toEqual(new Map([[YT_A, 'alert']]))
  })

  it('notifies a highlight as ★ when its rule asks', () => {
    const settings = settingsWith({
      highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user', notify: true }]
    })
    const shell = newShell(settings)
    deliverLive(shell, [added(msg('m1'))], view(settings))
    expect(shell.notifications).toEqual([{ title: '★ Quiet Heron', body: 'hello there' }])
  })

  it('flags a watchlist hit: sound, flash, ⚑ notify, channel and flagged tabs', () => {
    const shell = newShell(SCAM_WATCHLIST)
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'free scam link' }] })
    deliverLive(shell, [added(hit)], view(SCAM_WATCHLIST))
    expect(hit.flagged).toBe(true)
    expect(hit.termMatch).toBe(true)
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toEqual([{ title: '⚑ Quiet Heron', body: 'free scam link' }])
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    // The view shows because a watchlist term exists; the held latch stays off.
    expect(shell.flaggedVisible).toBe(true)
    expect(shell.heldSeen).toBe(false)
  })

  it('notifies a line hitting both a notifying highlight and the watchlist once, as ⚑', () => {
    const settings: AppSettings = {
      ...SCAM_WATCHLIST,
      highlights: [{ pattern: 'quietheron', isRegex: false, target: 'user', notify: true }]
    }
    const shell = newShell(settings)
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'scam' }] })
    deliverLive(shell, [added(hit)], view(settings))
    expect(shell.notifications).toEqual([{ title: '⚑ Quiet Heron', body: 'scam' }])
    expect(shell.sounds).toBe(1)
  })

  it('flashes a watchlist hit without sound when moderation sound is off', () => {
    const settings = settingsWith({
      moderation: { rules: [{ pattern: 'scam', isRegex: false }], sound: false, notify: false }
    })
    const shell = newShell(settings)
    const hit = msg('m1', { fragments: [{ type: 'text', text: 'scam' }] })
    deliverLive(shell, [added(hit)], view(settings))
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toEqual([])
  })

  it('latches a live held line and alerts both tabs in the same batch, silently', () => {
    const settings = settingsWith()
    const shell = newShell(settings)
    deliverLive(shell, [added(msg('m1', { timestamp: 2_000 }))], view(settings))
    deliverLive(shell, [added(msg('h1', { timestamp: 1_500, ...heldForReview() }))], view(settings))
    expect(ids(shell, YT_A)).toEqual(['h1', 'm1'])
    expect(shell.heldSeen).toBe(true)
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.added).toBe(2)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
  })

  it('alerts once for a line that arrives age-flagged when its author was not alerted yet', () => {
    // Changed on purpose. This used to be silent, because the alert was tied to the authorFlag
    // event alone, which fired even when the author had no row on screen. That event now alerts
    // only when it marks a row, so when it marked none the alert is owed to the author's next live
    // flagged line: sound, flash and notification, once per author and chat. The flagged tab is
    // raised too, because the batch that latches the panel now shows it from that batch on.
    const shell = newShell(NOTIFY_FLAGS)
    deliverLive(shell, [authorFlag(YT_A, HERON_ID)], view(NOTIFY_FLAGS))
    expect(shell.sounds).toBe(0)
    const stamped = msg('m1', { flagged: true, flagReason: AGE_REASON })
    deliverLive(shell, [added(stamped)], view(NOTIFY_FLAGS))
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toEqual([{ title: '⚑ New account flagged', body: AGE_REASON }])
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.heldSeen).toBe(true)
    // The author's later flagged lines arrive quietly.
    const next = msg('m2', { flagged: true, flagReason: AGE_REASON })
    deliverLive(shell, [added(next)], view(NOTIFY_FLAGS))
    expect(shell.added).toBe(2)
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toHaveLength(1)
  })

  it('leaves unread untouched outside the tabs layout', () => {
    const settings: AppSettings = { ...HERON_HIGHLIGHT, layout: 'scroll' }
    const shell = newShell(settings)
    const before = shell.unread
    deliverLive(shell, [added(msg('m1'))], view(settings))
    expect(shell.unread).toBe(before)
    expect(shell.sounds).toBe(1)
  })

  it('drops a re-sent id before counting or alerting', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    deliverLive(shell, [added(msg('m1'))], view(HERON_HIGHLIGHT))
    deliverLive(shell, [added(msg('m1'))], view(HERON_HIGHLIGHT))
    expect(shell.added).toBe(1)
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(ids(shell, YT_A)).toEqual(['m1'])
  })
})

describe('history lines in a live batch', () => {
  it('tags a fetched backlog highlight without counting, alerting or raising a tab', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    const line = msg('t1', { platform: 'twitch', channelId: TW, backlog: true })
    deliverLive(shell, [added(line)], view(HERON_HIGHLIGHT))
    expect(line.ping).toEqual({ color: '#e8b339' })
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.unread.size).toBe(0)
    expect(ids(shell, TW)).toEqual(['t1'])
  })

  it('tags a snapshot watchlist hit without alerting or raising a tab', () => {
    const shell = newShell(SCAM_WATCHLIST)
    const line = msg('s1', { snapshot: true, fragments: [{ type: 'text', text: 'scam' }] })
    deliverLive(shell, [added(line)], view(SCAM_WATCHLIST))
    expect(line.flagged).toBe(true)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
    expect(shell.unread.size).toBe(0)
  })

  it('raises tabs for a history held item but not a history ping, never with sound', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    const held = msg('s1', { snapshot: true, ...heldForReview() })
    const ping = msg('t1', { platform: 'twitch', channelId: TW, backlog: true })
    deliverLive(shell, [added(held), added(ping)], view(HERON_HIGHLIGHT))
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.heldSeen).toBe(true)
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
  })
})

describe('replacements', () => {
  it('re-tags a buffered row in place without alerting or raising a tab', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    replay(shell, [added(msg('m0')), added(msg('m1')), added(msg('m2'))], HERON_HIGHLIGHT)
    const edited = msg('m1', { fragments: [{ type: 'text', text: 'edited' }] })
    deliverLive(shell, [replaced(edited)], view(HERON_HIGHLIGHT))
    expect(ids(shell, YT_A)).toEqual(['m0', 'm1', 'm2'])
    // Changed on purpose: a replacement is now merged into the buffered row (so a deletion, avatar
    // or flag the row already had survives it), which makes a new object with the same content.
    expect(shell.messages[YT_A]?.[1]).toEqual(edited)
    expect(edited.ping).toEqual({ color: '#e8b339' })
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.unread.size).toBe(0)
  })

  it('a replacement holding an unbuffered row raises the chat and flagged tabs, silently', () => {
    // Changed on purpose. A held replacement used to raise no tab, so a moderator in another tab
    // never saw the item waiting. A replacement that newly holds a row is now a review arrival,
    // like a held message: it latches the panel and raises both tabs, still without sound.
    const settings = settingsWith()
    const shell = newShell(settings)
    deliverLive(shell, [added(msg('m1', { timestamp: 2_000 }))], view(settings, YT_A))
    const held = msg('h1', { timestamp: 1_500, ...heldForReview() })
    deliverLive(shell, [replaced(held)], view(settings))
    expect(ids(shell, YT_A)).toEqual(['h1', 'm1'])
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.heldSeen).toBe(true)
  })

  it('a replacement holding a buffered row raises the chat and flagged tabs, silently', () => {
    // Changed on purpose, for the same reason as the unbuffered case above.
    const settings = settingsWith()
    const shell = newShell(settings)
    replay(shell, [added(msg('m1'))], settings)
    expect(shell.heldSeen).toBe(false)
    deliverLive(shell, [replaced(msg('m1', heldForReview()))], view(settings))
    expect(shell.messages[YT_A]?.[0]?.held).toEqual({ actions: [] })
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.heldSeen).toBe(true)
  })

  it('ignores a plain replacement of an unbuffered row', () => {
    const settings = settingsWith()
    const shell = newShell(settings)
    const before = shell.messages
    deliverLive(shell, [replaced(msg('m1'))], view(settings))
    expect(shell.messages).toBe(before)
    expect(shell.unread.size).toBe(0)
  })

  it('records a held replacement id so a later same-id line is dropped before alerting', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    deliverLive(shell, [replaced(msg('h1', heldForReview()))], view(HERON_HIGHLIGHT))
    deliverLive(shell, [added(msg('h1'))], view(HERON_HIGHLIGHT))
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(ids(shell, YT_A)).toEqual(['h1'])
    expect(shell.messages[YT_A]?.[0]?.held).toEqual({ actions: [] })
  })
})

describe('authorFlag', () => {
  it('flags buffered rows and alerts sound, flash, notify, both tabs and the latch', () => {
    const shell = newShell(NOTIFY_FLAGS)
    replay(shell, [added(msg('m1')), added(msg('m2', { author: otter() }))], NOTIFY_FLAGS)
    deliverLive(shell, [authorFlag(YT_A, HERON_ID)], view(NOTIFY_FLAGS))
    const rows = shell.messages[YT_A] ?? []
    expect(rows.map((row) => [row.id, row.flagged, row.flagReason])).toEqual([
      ['m1', true, AGE_REASON],
      ['m2', undefined, undefined]
    ])
    expect(shell.sounds).toBe(1)
    expect(shell.flashed).toEqual([YT_A])
    expect(shell.notifications).toEqual([{ title: '⚑ New account flagged', body: AGE_REASON }])
    expect(shell.unread).toEqual(
      new Map([
        [YT_A, 'alert'],
        [FLAGGED_COLUMN_ID, 'alert']
      ])
    )
    expect(shell.heldSeen).toBe(true)
    expect(shell.added).toBe(0)
  })

  it.each([
    ['the author has no buffered row', [] as ChatMessage[]],
    ['the rows already carry the reason', [msg('m1', { flagged: true, flagReason: AGE_REASON })]]
  ])('has no effect when %s', (_case, buffered) => {
    // Changed on purpose. This used to sound, flash, notify, raise both tabs and latch the panel
    // although the flag marked nothing a moderator could look at. A flag that changes no row on
    // screen now has no effect. (In the second case the row's own arrival latched the panel.)
    const shell = newShell(NOTIFY_FLAGS)
    replay(shell, buffered.map(added), NOTIFY_FLAGS)
    const before = shell.messages
    const latchedBefore = shell.heldSeen
    deliverLive(shell, [authorFlag(YT_A, HERON_ID)], view(NOTIFY_FLAGS))
    expect(shell.messages).toBe(before)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
    expect(shell.unread.size).toBe(0)
    expect(shell.heldSeen).toBe(latchedBefore)
    expect(latchedBefore).toBe(buffered.length > 0)
  })

  it('alerts only the flagged tab when the flagged chat is the active tab', () => {
    const shell = newShell(NOTIFY_FLAGS)
    replay(shell, [added(msg('m1'))], NOTIFY_FLAGS)
    deliverLive(shell, [authorFlag(YT_A, HERON_ID)], view(NOTIFY_FLAGS, YT_A))
    expect(shell.unread).toEqual(new Map([[FLAGGED_COLUMN_ID, 'alert']]))
  })
})

describe('non-message events', () => {
  it('surface auth, clear and drop buffers without any alert or unread', () => {
    const settings = settingsWith()
    const shell = newShell(settings)
    const twitchLine = msg('t1', { platform: 'twitch', channelId: TW })
    replay(shell, [added(msg('m1')), added(twitchLine)], settings)
    const auth: AuthState = {
      twitch: { configured: true, loggedIn: true, userName: 'mossyfern' },
      youtube: { loggedIn: false, channels: [] },
      credentialStorage: 'encrypted'
    }
    deliverLive(
      shell,
      [
        { kind: 'status', channelId: YT_A, status: { state: 'connected' } },
        { kind: 'clear', channelId: YT_A, target: { messageId: 'm1' } },
        { kind: 'auth', auth },
        { kind: 'channels', channels: [] }
      ],
      view(settings)
    )
    expect(shell.auth).toBe(auth)
    expect(shell.messages).toEqual({})
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
    expect(shell.unread.size).toBe(0)
  })
})

describe('backlog replay', () => {
  it('tags and buffers without any alert; a replayed held row latches on render', () => {
    const settings: AppSettings = { ...HERON_HIGHLIGHT, moderation: NOTIFY_FLAGS.moderation }
    const shell = newShell(settings)
    const ping = msg('m1')
    replay(
      shell,
      [
        added(ping),
        added(msg('m2', { author: otter() })),
        authorFlag(YT_A, OTTER_ID),
        added(msg('h1', { timestamp: 500, ...heldForReview() }))
      ],
      settings
    )
    expect(ping.ping).toEqual({ color: '#e8b339' })
    expect(shell.messages[YT_A]?.map((row) => [row.id, row.flagReason])).toEqual([
      ['h1', undefined],
      ['m1', undefined],
      ['m2', AGE_REASON]
    ])
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.flashed).toEqual([])
    expect(shell.notifications).toEqual([])
    expect(shell.unread.size).toBe(0)
    expect(shell.heldSeen).toBe(true)
  })

  it('drops a live re-send of a replayed id before alerting', () => {
    const shell = newShell(HERON_HIGHLIGHT)
    replay(shell, [added(msg('m1'))], HERON_HIGHLIGHT)
    deliverLive(shell, [added(msg('m1'))], view(HERON_HIGHLIGHT))
    expect(shell.added).toBe(0)
    expect(shell.sounds).toBe(0)
    expect(shell.unread.size).toBe(0)
  })

  it('holds early live batches until the stored settings are loaded, then applies them', () => {
    // Changed on purpose. The backlog fold and the release of held batches used to run as soon as
    // the backlog arrived, with the default settings if the stored ones were still loading, so an
    // early line missed its highlight and its alert. App now starts both only once the settings
    // load has settled; this mirrors that order (App.tsx itself is not exercised here).
    // Changed again: main now answers the backlog request by sending its replay through the event
    // stream, so the replay (here empty) ends the hold instead of a separate release.
    const stored = HERON_HIGHLIGHT
    const live: View = { settings: DEFAULT_SETTINGS, activeId: YT_B }
    const shell = newShell(live.settings)
    const gate = new BacklogGate()
    const deliver = gateInto(shell, gate, live)
    const early = msg('m1')
    deliver([added(early)])
    expect(shell.added).toBe(0)
    expect(early.ping).toBeUndefined()
    live.settings = stored
    deliver([replayOf()])
    expect(shell.added).toBe(1)
    expect(early.ping).toEqual({ color: '#e8b339' })
    expect(shell.sounds).toBe(1)
    deliver([added(msg('m2'))])
    expect(shell.sounds).toBe(2)
  })

  it('alerts once for a line received while the settings load, though the replay holds it', () => {
    const live: View = { settings: HERON_HIGHLIGHT, activeId: YT_B }
    const shell = newShell(live.settings)
    const deliver = gateInto(shell, new BacklogGate(), live)
    deliver([added(msg('m1'))])
    deliver([replayOf(added(msg('m0', { timestamp: 500 })), added(msg('m1')))])
    expect(shell.messages[YT_A]?.map((row) => row.id)).toEqual(['m0', 'm1'])
    expect(shell.added).toBe(1)
    expect(shell.sounds).toBe(1)
    expect(shell.unread.get(YT_A)).toBe('alert')
  })

  it('alerts once for a line still in main’s batcher when the replay was taken', () => {
    // Main flushes the replay behind every event it already recorded, so such a line arrives in
    // the replay's own batch, ahead of it.
    const live: View = { settings: HERON_HIGHLIGHT, activeId: YT_B }
    const shell = newShell(live.settings)
    const deliver = gateInto(shell, new BacklogGate(), live)
    deliver([added(msg('m1')), replayOf(added(msg('m1')))])
    expect(shell.messages[YT_A]?.map((row) => row.id)).toEqual(['m1'])
    expect(shell.added).toBe(1)
    expect(shell.sounds).toBe(1)
  })

  it('keeps chat order: history first, then the held lines as they arrived, then later ones', () => {
    const live: View = { settings: DEFAULT_SETTINGS, activeId: YT_B }
    const shell = newShell(live.settings)
    const deliver = gateInto(shell, new BacklogGate(), live)
    deliver([added(msg('m1', { timestamp: 1_001 }))])
    deliver([added(msg('m2', { timestamp: 1_002 }))])
    deliver([
      replayOf(
        added(msg('m0', { timestamp: 1_000 })),
        added(msg('m1', { timestamp: 1_001 })),
        added(msg('m2', { timestamp: 1_002 }))
      ),
      added(msg('m3', { timestamp: 1_003 }))
    ])
    expect(shell.messages[YT_A]?.map((row) => row.id)).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(shell.added).toBe(3)
  })
})
