/**
 * Characterization: which YouTube chat lines the live-chat reader marks as history (`snapshot`)
 * for each kind of get_live_chat answer.
 *
 * Tests marked "Changed on purpose" pinned the earlier rule, which compared YouTube's timestamps
 * with the local clock at reader start. History is now decided from YouTube's timestamps alone:
 * every opening line is history, and a reload line is live only if YouTube timestamps it after the
 * newest opening line. Each such test says what it used to expect. The others are unchanged.
 *
 * Ids, handles and channel ids are made up; they keep YouTube's formats (40-character message ids
 * starting `ChwKGk`, `UC` + 22-character channel ids, 11-character video ids).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, ClearTarget } from '@shared/model'
import { LiveChatReader, type LiveChatHandlers } from '@main/sources/youtube/liveChatReader'

const SOURCE = 'youtube:Qz7mT2vLk9A'
const AUTHOR = 'UCq3fT8mZb2Lw9Xc4Ns7Vd1E'
/** The local clock when the reader starts. */
const START = Date.parse('2026-12-13T20:00:00Z')
const MINUTE = 60_000

/** A made-up message id in YouTube's format. */
function msgId(tag: string): string {
  return `ChwKGkN${tag}`.padEnd(40, 'Q')
}

/** A text line sent at `ms` (epoch ms, as YouTube's `timestampUsec`), or with no timestamp. */
function textItem(id: string, ms: number | undefined, extra: Record<string, unknown> = {}) {
  return {
    liveChatTextMessageRenderer: {
      id,
      authorName: { simpleText: '@quiet_otter' },
      authorExternalChannelId: AUTHOR,
      message: { runs: [{ text: 'hello' }] },
      ...(ms !== undefined ? { timestampUsec: String(ms * 1000) } : {}),
      ...extra
    }
  }
}

function add(item: unknown): unknown {
  return { addChatItemAction: { item } }
}

function textAt(tag: string, ms: number | undefined): unknown {
  return add(textItem(msgId(tag), ms))
}

/** An answer whose next continuation is `continuation` of the given kind. */
function answer(
  actions: unknown[],
  continuation: string,
  kind: 'timed' | 'invalidation' | 'reload' = 'timed'
): unknown {
  const key = `${kind}ContinuationData`
  return {
    continuationContents: {
      liveChatContinuation: {
        actions,
        continuations: [{ [key]: { continuation, timeoutMs: 5000 } }]
      }
    }
  }
}

/** A first answer on the default Top chat view, offering the Live chat view's reload continuation. */
function topChat(actions: unknown[]): unknown {
  const subMenuItems = [
    { selected: true, continuation: { reloadContinuationData: { continuation: 'top-reload' } } },
    { selected: false, continuation: { reloadContinuationData: { continuation: 'live-reload' } } }
  ]
  return {
    continuationContents: {
      liveChatContinuation: {
        actions,
        continuations: [{ timedContinuationData: { continuation: 'top-next', timeoutMs: 5000 } }],
        header: {
          liveChatHeaderRenderer: { viewSelector: { sortFilterSubMenuRenderer: { subMenuItems } } }
        }
      }
    }
  }
}

interface Run {
  messages: ChatMessage[][]
  replacements: ChatMessage[][]
  clears: ClearTarget[][]
  execute: ReturnType<typeof vi.fn>
}

/**
 * Start a reader whose polls get `answers` in order (then hang), optionally with a page snapshot,
 * and let every answer be handled.
 */
async function run(
  answers: unknown[],
  options: { page?: unknown; replay?: boolean } = {}
): Promise<Run> {
  const result: Run = { messages: [], replacements: [], clears: [], execute: vi.fn() }
  for (const data of answers) {
    result.execute.mockResolvedValueOnce({ data })
  }
  result.execute.mockReturnValue(new Promise(() => {}))
  const handlers: LiveChatHandlers = {
    onMessages: (batch) => result.messages.push(batch),
    onReplacements: (batch) => result.replacements.push(batch),
    onClears: (batch) => result.clears.push(batch),
    onEnd: () => {}
  }
  const reader = new LiveChatReader(
    // The reader now asks its owner for the client on every poll instead of being given one.
    (() => ({ execute: result.execute })) as never,
    SOURCE,
    'opening',
    options.replay ?? false,
    handlers
  )
  reader.start(options.page)
  await vi.advanceTimersByTimeAsync(60_000)
  reader.stop()
  return result
}

/** Each delivered message's `snapshot` flag, per delivery, keyed by its tag-derived id. */
function flags(batches: ChatMessage[][]): Array<[string, boolean]> {
  return batches.flat().map((m) => [m.id, m.snapshot === true])
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('opening answer (first poll, no page snapshot)', () => {
  it('marks lines sent before the reader started, and lines with no timestamp, as history', async () => {
    const { messages } = await run([
      answer([textAt('old', START - MINUTE), textAt('untimed', undefined)], 'next')
    ])
    expect(flags(messages)).toEqual([
      [msgId('old'), true],
      [msgId('untimed'), true]
    ])
  })

  it('marks a line YouTube timestamps at or after the local start time as history', async () => {
    // Changed on purpose: both lines used to be live, because their timestamps were not before the
    // local clock at start. Every opening line is history now, whatever the local clock says.
    const { messages } = await run([
      answer([textAt('at-start', START), textAt('after', START + 800)], 'next')
    ])
    expect(flags(messages)).toEqual([
      [msgId('at-start'), true],
      [msgId('after'), true]
    ])
  })

  it('with the local clock 10 minutes slow, marks pre-connection lines as history', async () => {
    // Changed on purpose: a slow local clock used to make these lines look newer than the start,
    // so they were live. The local clock is no longer consulted.
    // The server's now is START + 10 min; these lines were sent before the reader connected.
    const serverNow = START + 10 * MINUTE
    const { messages } = await run([
      answer([textAt('older', serverNow - 5 * MINUTE), textAt('recent', serverNow - 1000)], 'next')
    ])
    expect(flags(messages)).toEqual([
      [msgId('older'), true],
      [msgId('recent'), true]
    ])
  })
})

describe('page snapshot given to start()', () => {
  it('marks the page snapshot as history, then later polls are live', async () => {
    const page = answer([textAt('page-old', START - MINUTE)], 'after-page')
    const { messages } = await run([answer([textAt('next-old', START - 5 * MINUTE)], 'n2')], {
      page
    })
    expect(flags(messages)).toEqual([
      [msgId('page-old'), true],
      [msgId('next-old'), false]
    ])
  })

  it('marks a page-snapshot line timestamped after the local start as history', async () => {
    // Changed on purpose: this line used to be live because its timestamp was after the local
    // clock at start. The page snapshot is an opening answer, so all of it is history.
    const page = answer([textAt('page-new', START + 2000)], 'after-page')
    const { messages } = await run([], { page })
    expect(flags(messages)).toEqual([[msgId('page-new'), true]])
  })
})

describe('view-switch reload (Top chat → Live chat)', () => {
  it('polls the Live chat reload next and classifies it by the newest opening line', async () => {
    // The outcome is the one pinned before; only the rule behind it changed (it was the local
    // start time): `reload-new` is live because YouTube timestamps it after `top-old`.
    const { messages, execute } = await run([
      topChat([textAt('top-old', START - MINUTE)]),
      answer([textAt('reload-old', START - 2 * MINUTE), textAt('reload-new', START + 500)], 'n')
    ])
    expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'live-reload' })
    expect(flags(messages)).toEqual([
      [msgId('top-old'), true],
      [msgId('reload-old'), true],
      [msgId('reload-new'), false]
    ])
  })

  it('delivers a line once when the reload repeats an opening line', async () => {
    // Changed on purpose: the repeat used to be delivered a second time. The reader now drops a
    // reload's copy of a message it already passed on.
    const repeated = textAt('repeat', START - MINUTE)
    const { messages } = await run([topChat([repeated]), answer([repeated], 'n')])
    expect(messages).toHaveLength(1)
    expect(flags(messages)).toEqual([[msgId('repeat'), true]])
  })

  it('with the local clock 10 minutes fast, marks lines sent during connect as live', async () => {
    // Changed on purpose: a fast local clock used to make `during` look older than the start, so
    // it was history. It is live now: YouTube timestamps it after the newest opening line.
    // The server's now is START - 10 min; `during` was sent after the opening answer's newest line.
    const serverNow = START - 10 * MINUTE
    const { messages } = await run([
      topChat([textAt('fence', serverNow - MINUTE)]),
      answer([textAt('during', serverNow + 3000)], 'n')
    ])
    expect(flags(messages)).toEqual([
      [msgId('fence'), true],
      [msgId('during'), false]
    ])
  })
})

describe('repeated and later continuations', () => {
  it('keeps history marked when an unreadable answer makes the reader ask again', async () => {
    const unreadable = {
      continuationContents: {
        liveChatContinuation: { actions: [textAt('first-ask', START - MINUTE)] }
      }
    }
    const { messages, execute } = await run([
      unreadable,
      answer([textAt('second-ask', START - MINUTE)], 'n')
    ])
    expect(execute.mock.calls[1]?.[1]).toMatchObject({ continuation: 'opening' })
    expect(flags(messages)).toEqual([
      [msgId('first-ask'), true],
      [msgId('second-ask'), true]
    ])
  })

  it('marks every line of a later distinct continuation live, whatever its timestamp', async () => {
    const { messages } = await run([
      answer([], 'delta-1', 'invalidation'),
      answer([textAt('delta-old', START - 30 * MINUTE)], 'delta-2', 'invalidation')
    ])
    expect(flags(messages)).toEqual([[msgId('delta-old'), false]])
  })

  it('gives a live line with no timestamp the local clock time and no platform mark', async () => {
    // Unchanged. Automatic moderation separately refuses a line whose time is not YouTube's own.
    const { messages } = await run([
      answer([], 'delta-1', 'invalidation'),
      answer([textAt('untimed-live', undefined)], 'delta-2', 'invalidation')
    ])
    const [line] = messages.flat()
    expect(line?.snapshot).toBeUndefined()
    expect(line?.timestamp).toBeGreaterThanOrEqual(START)
    expect(line?.timestamp).toBeLessThanOrEqual(Date.now())
    expect(line).not.toHaveProperty('platformTimestamp')
  })

  it('treats the answer to a mid-session reload continuation as a reload', async () => {
    // Changed on purpose: that answer used to be all live, and its repeat of `before-reload` was
    // delivered again. It is now handled like the view-switch reload: the repeat is dropped, and
    // `reload-old` is history because YouTube timestamps it before the newest opening line.
    const old = textAt('before-reload', START - MINUTE)
    const { messages } = await run([
      answer([old], 'delta-1', 'invalidation'),
      answer([], 'mid-reload', 'reload'),
      answer([old, textAt('reload-old', START - 2 * MINUTE)], 'delta-2', 'invalidation')
    ])
    expect(flags(messages)).toEqual([
      [msgId('before-reload'), true],
      [msgId('reload-old'), true]
    ])
  })
})

describe('replay reader', () => {
  it('marks every line of every answer as history, whatever its timestamp', async () => {
    const { messages } = await run(
      [
        answer([textAt('replay-1', START + MINUTE)], 'r1'),
        answer([textAt('replay-2', undefined)], 'r2')
      ],
      { replay: true }
    )
    expect(flags(messages)).toEqual([
      [msgId('replay-1'), true],
      [msgId('replay-2'), true]
    ])
  })
})

describe('replacements, notices and clears in a history answer', () => {
  const heldId = msgId('held')

  function replace(target: string, item: unknown): unknown {
    return { replaceChatItemAction: { targetItemId: target, replacementItem: item } }
  }

  it('marks an opening replacement as history', async () => {
    // Changed on purpose: replacements used to carry no history mark at all. A replacement is now
    // classified like an added line, and everything in an opening answer is history.
    const { replacements } = await run([
      answer([replace(heldId, textItem(heldId, START - MINUTE))], 'next')
    ])
    expect(replacements.flat().map((m) => [m.id, m.snapshot])).toEqual([[heldId, true]])
  })

  it('marks the hide notice synthesized from an opening replacement as history', async () => {
    const hidden = textItem(heldId, START - MINUTE, {
      deletedStateMessage: { runs: [{ text: 'Message hidden by @calm_heron.' }] }
    })
    const { messages, replacements } = await run([answer([replace(heldId, hidden)], 'next')])
    expect(replacements.flat()[0]?.deleted).toBe(true)
    expect(messages.flat().map((m) => [m.moderationNotice, m.snapshot])).toEqual([[true, true]])
  })

  it('passes opening clears on as plain targets with no history mark', async () => {
    const removed = msgId('removed')
    const { clears } = await run([
      answer(
        [
          { removeChatItemAction: { targetItemId: removed } },
          { markChatItemsByAuthorAsDeletedAction: { externalChannelId: AUTHOR } }
        ],
        'next'
      )
    ])
    expect(clears).toEqual([[{ messageId: removed }, { userId: AUTHOR }]])
  })
})
