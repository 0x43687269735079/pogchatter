/**
 * Characterization: what the main-process event sinks do with history, duplicates and clears —
 * the replay ring (`EventBacklog`), the chat log (`StreamLogger`, read back by `userHistoryScan`),
 * donation ingestion (`DonationStore` via `donationFrom`) and AutoMod.
 *
 * `index.ts` builds its sink as a closure inside `app.whenReady()` and cannot be imported in a unit
 * test, so {@link Sinks.emit} feeds the real components in the order `index.ts` uses: the
 * SourceManager callback calls `emitEvent`, which asks `EventAdmission` first and drops a repeated
 * chat line before any sink (chat log, ring, renderer batch, donations, chatter stats), and then
 * `autoMod.onMessage` for an admitted line. The renderer batch and chatter stats are left out.
 *
 * Where a test's comment says "changed on purpose", the behaviour it first pinned was replaced
 * deliberately and the comment says by what. Ids, handles and channel ids are made up and keep the
 * platforms' formats.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAction, ChatEvent, ChatMessage, PrebanSettings } from '@shared/model'
import { AutoMod } from '@main/AutoMod'
import { DonationStore } from '@main/DonationStore'
import { EventAdmission } from '@main/EventAdmission'
import { EventBacklog } from '@main/EventBacklog'
import { StreamLogger } from '@main/chatLog/StreamLogger'
import { type ColumnState, streamTargetFor } from '@main/chatLog/streamTarget'
import { type ScanResult, scanUserHistory } from '@main/chatLog/userHistoryScan'
import { normalizeAction } from '@main/sources/youtube/normalize'

const VIDEO = 'Qz7mT2vLk9A'
const SOURCE = `youtube:${VIDEO}`
const CREATOR = 'UCm4Rk8Tz1Hq6Wv3Yb9Ld2Xf'
const VIEWER = 'UCq3fT8mZb2Lw9Xc4Ns7Vd1E'
const OTHER_VIEWER = 'UCp7Gx2Nc5Js8Ka1Ve4Ht6Bm'
const STREAMER_KEY = `youtube:${CREATOR}`
const SERVER_NOW = Date.parse('2026-12-13T20:00:00Z')
const MINUTE = 60_000
const HIDE: ChatAction = {
  id: 'REMOVE_CIRCLE',
  label: 'Hide user on this channel',
  destructive: true,
  directModerate: true
}

function msgId(tag: string): string {
  return `ChwKGkN${tag}`.padEnd(40, 'Q')
}

function line(
  tag: string,
  over: Partial<ChatMessage> & { authorId?: string; handle?: string } = {}
): ChatMessage {
  const { authorId = VIEWER, handle = '@quiet_otter', ...rest } = over
  return {
    id: msgId(tag),
    platform: 'youtube',
    channelId: SOURCE,
    // A live line as the sources deliver it: its time is the platform's own.
    timestamp: SERVER_NOW,
    platformTimestamp: true,
    author: {
      id: authorId,
      name: handle,
      displayName: handle.slice(1),
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hello' }],
    menuToken: `menu-${tag}`,
    ...rest
  }
}

function superChat(tag: string, over: Parameters<typeof line>[1] = {}): ChatMessage {
  return line(tag, { highlight: { kind: 'superchat', displayAmount: '$5.00' }, ...over })
}

function message(m: ChatMessage): ChatEvent {
  return { kind: 'message', channelId: m.channelId, message: m }
}

let dir: string
let clock: number

const column: ColumnState = {
  channelId: SOURCE,
  platform: 'youtube',
  creatorId: CREATOR,
  stream: { key: VIDEO, title: 'A made-up stream', startedAt: SERVER_NOW - 60 * MINUTE }
}

class Sinks {
  readonly admission = new EventAdmission()
  readonly backlog = new EventBacklog(() => this.capacity)
  readonly logger = new StreamLogger(join(dir, 'logs'), (_, at) => streamTargetFor(column, at), {
    now: () => clock
  })
  readonly donations = new DonationStore({ dir: join(dir, 'donations'), writeFile: () => {} })
  // The ban is handed over with a permit that is asked right before sending, as the sources do.
  readonly run = vi.fn(async (_channelId: string, _menuToken: string, proceed: () => boolean) =>
    proceed() ? ('sent' as const) : ('abandoned' as const)
  )
  readonly autoMod: AutoMod
  readonly settings: PrebanSettings = {
    enabled: true,
    dryRun: false,
    rules: [{ pattern: '@loud_gecko', isRegex: false }]
  }
  capacity = 300
  pending: Promise<void>[] = []

  constructor() {
    this.autoMod = new AutoMod({
      settings: () => this.settings,
      getMessageActions: () => Promise.resolve([HIDE]),
      runUnattendedBan: this.run,
      emit: () => {}
    })
  }

  emit(event: ChatEvent): void {
    if ('channelId' in event && !this.admission.admit(event.channelId, event)) {
      return
    }
    this.logger.record(event)
    this.backlog.record(event)
    if (event.kind === 'clear') {
      this.donations.markRemovedByTarget(event.channelId, event.target)
    } else if (event.kind === 'message') {
      this.donations.record(event.message, event.channelId, { streamerKey: STREAMER_KEY })
      this.pending.push(this.autoMod.onMessage(event.channelId, event.message))
    }
  }

  async settle(): Promise<void> {
    await Promise.all(this.pending)
    await this.logger.close()
  }

  ring(): ChatMessage[] {
    return this.backlog.messagesFor(SOURCE)
  }
}

async function scanFor(userId: string): Promise<ScanResult & { ok: true }> {
  const result = await scanUserHistory({
    dir: join(dir, 'logs'),
    platform: 'youtube',
    userId,
    cap: 100,
    onProgress: () => {},
    cancelled: () => false
  })
  if (!result.ok) {
    throw new Error(`scan failed: ${result.error}`)
  }
  return result
}

function deletedById(result: ScanResult & { ok: true }): Record<string, boolean> {
  return Object.fromEntries(result.rows.map((r) => [r.message.id, r.message.deleted === true]))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pogchatter-sinks-'))
  clock = SERVER_NOW
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('a repeated addition reaching every sink', () => {
  it('keeps one copy in the ring, the log and donations', async () => {
    // Changed on purpose: the ring used to keep both copies. A chat line is now admitted once per
    // channel and message id, before any sink.
    const sinks = new Sinks()
    const paid = superChat('paid')
    sinks.emit(message(paid))
    sinks.emit(message({ ...paid }))
    await sinks.settle()
    expect(sinks.ring().map((m) => m.id)).toEqual([paid.id])
    expect(sinks.donations.list().map((d) => d.id)).toEqual([paid.id])
    expect((await scanFor(VIEWER)).rows.map((r) => r.message.id)).toEqual([paid.id])
  })

  it('takes no action when a history line is repeated without its history mark', async () => {
    // Changed on purpose: the repeat used to be pre-banned as a live line. It is the same line of
    // the same chat, so it is dropped before AutoMod sees it.
    const sinks = new Sinks()
    const old = line('repeat', { handle: '@loud_gecko', timestamp: SERVER_NOW - MINUTE })
    sinks.emit(message({ ...old, snapshot: true }))
    sinks.emit(message({ ...old }))
    await sinks.settle()
    expect(sinks.run).not.toHaveBeenCalled()
    expect(sinks.ring().map((m) => [m.id, m.snapshot])).toEqual([[old.id, true]])
  })

  it('acts once, from the live copy, when the live line precedes its history copy', async () => {
    // The other order of the pin above: one live and one history copy of the same paid line. The
    // first copy to arrive is the one every sink sees, so here the live one is moderated and
    // collected, and the history copy that follows is dropped.
    const sinks = new Sinks()
    const paid = superChat('both', { handle: '@loud_gecko' })
    sinks.emit(message({ ...paid }))
    sinks.emit(message({ ...paid, snapshot: true }))
    await sinks.settle()
    expect(sinks.run).toHaveBeenCalledTimes(1)
    expect(sinks.run).toHaveBeenCalledWith(SOURCE, paid.menuToken, expect.any(Function))
    expect(sinks.donations.list().map((d) => d.id)).toEqual([paid.id])
    expect(sinks.ring().map((m) => [m.id, m.snapshot])).toEqual([[paid.id, undefined]])
    expect((await scanFor(VIEWER)).rows.map((r) => r.message.id)).toEqual([paid.id])
  })

  it('gives every sink each line once, in any order of an opening and its reload', async () => {
    // The opening answer (two history lines, one paid) and a reload that repeats both and brings
    // two live lines (one paid, one by an author a pre-ban rule matches), each delivered twice.
    const events = [
      line('seen', { snapshot: true }),
      superChat('old-paid', { snapshot: true }),
      superChat('new-paid', { authorId: OTHER_VIEWER }),
      line('rule', { handle: '@loud_gecko' })
    ].map(message)
    const copies = [...events, ...events.map((e) => structuredClone(e))]
    const orders = [
      copies,
      [...copies].reverse(),
      copies.map((_, i) => copies[(i * 3) % copies.length]!),
      copies.map((_, i) => copies[(i * 5 + 2) % copies.length]!)
    ]
    for (const order of orders) {
      rmSync(dir, { recursive: true, force: true })
      const sinks = new Sinks()
      for (const event of order) {
        sinks.emit(event)
      }
      await sinks.settle()
      const ids = ['new-paid', 'old-paid', 'rule', 'seen'].map(msgId).sort()
      expect(order).toHaveLength(8)
      expect(new Set(order.map((e) => (e.kind === 'message' ? e.message.id : ''))).size).toBe(4)
      expect(
        sinks
          .ring()
          .map((m) => m.id)
          .sort()
      ).toEqual(ids)
      expect(sinks.donations.list().map((d) => d.id)).toEqual([msgId('new-paid')])
      expect(sinks.run).toHaveBeenCalledTimes(1)
      expect(sinks.run).toHaveBeenCalledWith(SOURCE, 'menu-rule', expect.any(Function))
      const logged = [...(await scanFor(VIEWER)).rows, ...(await scanFor(OTHER_VIEWER)).rows]
      expect(logged.map((r) => r.message.id).sort()).toEqual(ids)
    }
  })

  it('pre-bans a live author once however often the same line repeats', async () => {
    const sinks = new Sinks()
    const live = line('live', { handle: '@loud_gecko' })
    sinks.emit(message(live))
    sinks.emit(message({ ...live }))
    await sinks.settle()
    expect(sinks.run).toHaveBeenCalledTimes(1)
  })
})

describe('donation ingestion of history', () => {
  it('does not record a Super Chat from the opening snapshot; a live one is new', async () => {
    // Changed on purpose: the snapshot's Super Chat used to be recorded as a new donation. Only
    // live lines are collected now; the snapshot line is still shown and logged.
    const sinks = new Sinks()
    sinks.emit(message(superChat('old-paid', { snapshot: true })))
    sinks.emit(message(superChat('new-paid')))
    await sinks.settle()
    expect(sinks.donations.list().map((d) => [d.id, d.kind, d.read])).toEqual([
      [msgId('new-paid'), 'superchat', false]
    ])
    expect(sinks.ring().map((m) => m.id)).toEqual([msgId('old-paid'), msgId('new-paid')])
  })

  it('does not record a paid line from the Twitch recent-messages backlog', async () => {
    const sinks = new Sinks()
    const bits = line('bits', {
      platform: 'twitch',
      channelId: 'twitch:made_up_streamer',
      authorId: '123456789',
      highlight: { kind: 'bits', amount: 100 },
      backlog: true
    })
    sinks.emit(message(bits))
    await sinks.settle()
    expect(sinks.donations.list()).toEqual([])
  })

  it('does not record a gift purchase whose id the normalizer built from its content', async () => {
    // Changed on purpose: this gift used to be recorded under its built id. Two different lines
    // can share such an id, so it never creates a donation; the line is still shown.
    const { messages } = normalizeAction(SOURCE, {
      addChatItemAction: {
        item: {
          liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
            timestampUsec: String(SERVER_NOW * 1000),
            authorExternalChannelId: VIEWER,
            header: {
              liveChatSponsorshipsHeaderRenderer: {
                authorName: { simpleText: '@quiet_otter' },
                primaryText: { runs: [{ text: 'Gifted 5 memberships' }] }
              }
            }
          }
        }
      }
    })
    const sinks = new Sinks()
    const gift = messages[0]!
    sinks.emit(message(gift))
    await sinks.settle()
    expect(gift.id.startsWith(`${SOURCE}-gift-`)).toBe(true)
    expect(gift.syntheticId).toBe(true)
    expect(gift.highlight).toMatchObject({ kind: 'membership_gift', count: 5 })
    expect(sinks.donations.list()).toEqual([])
    expect(sinks.ring().map((m) => m.id)).toEqual([gift.id])
  })
})

describe('AutoMod eligibility', () => {
  it('takes no action on history: the YouTube snapshot or the Twitch backlog', async () => {
    const sinks = new Sinks()
    sinks.emit(message(line('snap', { handle: '@loud_gecko', snapshot: true })))
    sinks.emit(message(line('bl', { handle: '@loud_gecko', backlog: true })))
    await sinks.settle()
    expect(sinks.run).not.toHaveBeenCalled()
  })

  it('takes no action on a live line whose time is not the platform’s own', async () => {
    // Changed on purpose: this line used to be pre-banned. Without the platform's own time its
    // age can't be known, so AutoMod refuses it.
    const { messages } = normalizeAction(SOURCE, {
      addChatItemAction: {
        item: {
          liveChatTextMessageRenderer: {
            id: msgId('untimed'),
            authorName: { simpleText: '@loud_gecko' },
            authorExternalChannelId: OTHER_VIEWER,
            message: { runs: [{ text: 'hello' }] },
            contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'menu-untimed' } }
          }
        }
      }
    })
    const sinks = new Sinks()
    const untimed = messages[0]!
    sinks.emit(message(untimed))
    await sinks.settle()
    expect(untimed).toMatchObject({ id: msgId('untimed'), menuToken: 'menu-untimed' })
    expect(untimed).not.toHaveProperty('platformTimestamp')
    expect(sinks.run).not.toHaveBeenCalled()
  })

  it.each([
    ['fast', 60 * MINUTE],
    ['slow', -60 * MINUTE]
  ])(
    'takes no action on a line 10 minutes behind its chat’s newest, the local clock %s',
    async (_, skew) => {
      // Changed on purpose: this line used to be pre-banned. A line more than 120 s behind the
      // newest platform time its chat has shown is old chat delivered late; one within it is live.
      vi.useFakeTimers({ now: SERVER_NOW + skew, toFake: ['Date'] })
      try {
        const sinks = new Sinks()
        sinks.emit(message(line('newest', { authorId: OTHER_VIEWER })))
        sinks.emit(
          message(line('stale', { handle: '@loud_gecko', timestamp: SERVER_NOW - 10 * MINUTE }))
        )
        await sinks.settle()
        expect(sinks.run).not.toHaveBeenCalled()
        sinks.emit(
          message(line('recent', { handle: '@loud_gecko', timestamp: SERVER_NOW - 100_000 }))
        )
        await sinks.settle()
        expect(sinks.run).toHaveBeenCalledTimes(1)
        expect(sinks.run).toHaveBeenCalledWith(SOURCE, 'menu-recent', expect.any(Function))
      } finally {
        vi.useRealTimers()
      }
    }
  )
})

describe('clears in the replay ring and the donations panel', () => {
  it('marks a held row deleted and removes its held review', async () => {
    // Changed on purpose: the ring now uses the renderer's deletion rule, which removes `held`, so
    // a replay no longer shows a deleted row as a held card with live review controls.
    const sinks = new Sinks()
    const held = line('held', { held: { headerText: 'Held for review', actions: [] } })
    sinks.emit(message(held))
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: { messageId: held.id } })
    await sinks.settle()
    expect(sinks.ring()[0]?.deleted).toBe(true)
    expect(sinks.ring()[0]?.held).toBeUndefined()
  })

  it('keeps the deleted mark when a replacement arrives after the deletion', async () => {
    // Changed on purpose: a replacement now merges into the retained row and a deletion sticks, so
    // a late replacement built from an older copy can't bring a deleted line back.
    const sinks = new Sinks()
    const row = line('replaced')
    sinks.emit(message(row))
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: { messageId: row.id } })
    sinks.emit({ kind: 'replace', channelId: SOURCE, message: { ...row } })
    await sinks.settle()
    expect(sinks.ring()[0]?.deleted).toBe(true)
  })

  it('keeps the configured capacity on an unbuffered held replacement', async () => {
    // Changed on purpose: every insertion now trims to the configured capacity; this path used a
    // fixed 300 and shrank a 500-row ring to 300.
    const sinks = new Sinks()
    sinks.capacity = 500
    for (let i = 0; i < 500; i += 1) {
      sinks.backlog.record(message(line(`row${i}`)))
    }
    expect(sinks.ring()).toHaveLength(500)
    const held = line('late-held', { held: { actions: [] } })
    sinks.backlog.record({ kind: 'replace', channelId: SOURCE, message: held })
    expect(sinks.ring()).toHaveLength(500)
    expect(sinks.ring().at(-1)?.id).toBe(held.id)
  })

  it('applies a user clear to rows already kept, not to that user’s later lines', async () => {
    const sinks = new Sinks()
    sinks.emit(message(superChat('before')))
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: { userId: VIEWER } })
    sinks.emit(message(line('after')))
    await sinks.settle()
    expect(sinks.ring().map((m) => [m.id, m.deleted === true])).toEqual([
      [msgId('before'), true],
      [msgId('after'), false]
    ])
    expect(sinks.donations.list().map((d) => d.removed)).toEqual([true])
  })

  it('empties the ring on a whole-chat clear and leaves donations unremoved', async () => {
    const sinks = new Sinks()
    sinks.emit(message(superChat('paid')))
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: {} })
    await sinks.settle()
    expect(sinks.ring()).toEqual([])
    expect(sinks.donations.list().map((d) => d.removed)).toEqual([undefined])
  })
})

describe('clear lines in the logged history', () => {
  // The local clock stamps the clear, the platform stamps the lines: a clock ahead of the platform
  // or behind it must not decide which lines the clear removes. (The slow clock here stays after
  // the stream's start, an hour before SERVER_NOW: the logger files a clear by its time, and one
  // stamped before the stream began goes to a dated file apart from the stream's lines.)
  const CLOCKS: Array<[string, number]> = [
    ['a minute fast', MINUTE],
    ['a day fast', 24 * 60 * MINUTE],
    ['exact', 0],
    ['half an hour slow', -30 * MINUTE]
  ]

  it.each(CLOCKS)('keeps a live line that follows a user clear, the clock %s', async (_, skew) => {
    // Changed on purpose: with the clock a minute fast the later line used to be shown deleted,
    // because its time fell before the clear's local time. Clears now apply in logged order.
    const sinks = new Sinks()
    sinks.emit(message(line('before-clear', { timestamp: SERVER_NOW - 5000 })))
    clock = SERVER_NOW + skew
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: { userId: VIEWER } })
    sinks.emit(message(line('after-clear', { timestamp: SERVER_NOW + 2000 })))
    await sinks.settle()
    expect(deletedById(await scanFor(VIEWER))).toEqual({
      [msgId('before-clear')]: true,
      [msgId('after-clear')]: false
    })
  })

  it.each(CLOCKS)(
    'keeps a live line that follows a whole-chat clear, the clock %s',
    async (_, skew) => {
      // Changed on purpose, as above: the later line used to be shown deleted.
      const sinks = new Sinks()
      sinks.emit(message(line('before-clear-all', { timestamp: SERVER_NOW - 5000 })))
      clock = SERVER_NOW + skew
      sinks.emit({ kind: 'clear', channelId: SOURCE, target: {} })
      sinks.emit(message(line('after-clear-all', { timestamp: SERVER_NOW + 2000 })))
      await sinks.settle()
      expect(deletedById(await scanFor(VIEWER))).toEqual({
        [msgId('before-clear-all')]: true,
        [msgId('after-clear-all')]: false
      })
    }
  )

  it('deletes a backlog line logged after a user clear when it was sent before it', async () => {
    // Only a history line can be logged after the clear that covers it, so it still meets it.
    const sinks = new Sinks()
    sinks.emit({ kind: 'clear', channelId: SOURCE, target: { userId: VIEWER } })
    sinks.emit(message(line('late-backlog', { timestamp: SERVER_NOW - MINUTE, backlog: true })))
    sinks.emit(message(line('live-later', { timestamp: SERVER_NOW + 2000 })))
    await sinks.settle()
    expect(deletedById(await scanFor(VIEWER))).toEqual({
      [msgId('late-backlog')]: true,
      [msgId('live-later')]: false
    })
  })
})
