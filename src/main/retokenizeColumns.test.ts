import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Only the provider fetchers are faked, for the tests below that drive the real engine.
vi.mock('@main/emotes/providers/sevenTv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/emotes/providers/sevenTv')>()
  return { ...actual, fetchSevenTvGlobal: vi.fn(), fetchSevenTvChannel: vi.fn() }
})
vi.mock('@main/emotes/providers/bttv', () => ({
  fetchBttvGlobal: vi.fn(),
  fetchBttvChannel: vi.fn()
}))
vi.mock('@main/emotes/providers/ffz', () => ({
  fetchFfzGlobal: vi.fn(),
  fetchFfzChannel: vi.fn()
}))
vi.mock('@main/debugLog', () => ({ debugLog: vi.fn() }))

import {
  type AppSettings,
  DEFAULT_SETTINGS,
  MAX_BUFFER_SIZE,
  MIN_BUFFER_SIZE,
  type ChatEvent,
  type ChatMessage,
  type Fragment,
  type HiddenSevenTvSet,
  type Platform
} from '@shared/model'
import { EmoteEngine, type EmoteScope, type IndexChange } from '@main/emotes/EmoteEngine'
import { fetchBttvChannel, fetchBttvGlobal } from '@main/emotes/providers/bttv'
import { fetchFfzChannel, fetchFfzGlobal } from '@main/emotes/providers/ffz'
import { fetchSevenTvChannel, fetchSevenTvGlobal } from '@main/emotes/providers/sevenTv'
import type { ResolvedEmote } from '@main/emotes/types'
import { EventBacklog } from '@main/EventBacklog'
import { retokenizeColumns } from '@main/retokenizeColumns'
import { type IngestContext, ingestChatBatch } from '@renderer/chatIngestion'
import { type MessageMap, resolveHeldMessage } from '@renderer/chatState'

const TWITCH_SCOPE: EmoteScope = { platform: 'twitch', channelId: '41000001' }
const YOUTUBE_SCOPE: EmoteScope = { platform: 'youtube', channelId: 'UCquietHarbor0000000000a' }

type Column = { id: string; platform: Platform; scope: EmoteScope | undefined }

const TWITCH_COLUMN: Column = {
  id: 'twitch:pixelgardener',
  platform: 'twitch',
  scope: TWITCH_SCOPE
}
const YOUTUBE_COLUMN: Column = {
  id: 'youtube:@quietharbor',
  platform: 'youtube',
  scope: YOUTUBE_SCOPE
}
const UNRESOLVED_COLUMN: Column = {
  id: 'youtube:@stillloading',
  platform: 'youtube',
  scope: undefined
}

function message(id: string, channelId: string, text: string): ChatMessage {
  return {
    id,
    platform: 'twitch',
    channelId,
    timestamp: 1_700_000_000_000,
    author: {
      id: 'u-42',
      name: 'mossflower',
      displayName: 'Mossflower',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text }]
  }
}

/**
 * Stands in for an engine in which no two columns are linked. A change reaches every column for
 * `'all'` and otherwise only the column on the changed scope. A column's tokenizer turns a
 * whitespace-delimited word into an emote when the code is known to the scope it was made for
 * (`channelId`, or `undefined` for a column with no scope yet), and re-joins everything else into
 * text runs. `calls` records each column a tokenizer was made for.
 */
function engineKnowing(codesByChannel: Map<string | undefined, string[]>) {
  const calls: Array<{ platform: Platform; channelId: string | undefined }> = []
  const affects = (changed: IndexChange, column: EmoteScope | undefined): boolean =>
    changed === 'all' ||
    (column?.platform === changed.platform && column.channelId === changed.channelId)
  const tokenizerFor = (
    platform: Platform,
    channelId: string | undefined
  ): ((fragments: Fragment[]) => Fragment[]) => {
    calls.push({ platform, channelId })
    const known = codesByChannel.get(channelId) ?? []
    return (fragments) => {
      const out: Fragment[] = []
      let buffer = ''
      for (const fragment of fragments) {
        if (fragment.type !== 'text') {
          out.push(fragment)
          continue
        }
        for (const piece of fragment.text.split(/(\s+)/)) {
          if (!known.includes(piece)) {
            buffer += piece
            continue
          }
          if (buffer !== '') {
            out.push({ type: 'text', text: buffer })
            buffer = ''
          }
          out.push({
            type: 'emote',
            code: piece,
            url: `https://emotes.example/${piece}.webp`,
            provider: '7tv',
            matched: true
          })
        }
      }
      if (buffer !== '') {
        out.push({ type: 'text', text: buffer })
      }
      return out
    }
  }
  return { affects, tokenizerFor, calls }
}

/**
 * The ring, counting each call that is not the read of a column's rows. It counts by what is
 * called rather than by a method's name, so the count means the same whichever method writes.
 */
function countingWrites(backlog: EventBacklog): { ring: EventBacklog; writes: () => number } {
  let writes = 0
  const ring = new Proxy(backlog, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target)
      if (typeof member !== 'function') {
        return member
      }
      return (...args: unknown[]): unknown => {
        if (property !== 'messagesFor') {
          writes += 1
        }
        return Reflect.apply(member, target, args)
      }
    }
  })
  return { ring, writes: () => writes }
}

/** Each column buffers `rowsPerColumn` rows of plain text that names the emote `catJam`. */
function setUp(
  columns: Column[],
  codesByChannel: Map<string | undefined, string[]>,
  rowsPerColumn = 1
) {
  const backlog = new EventBacklog(() => MAX_BUFFER_SIZE)
  for (const column of columns) {
    for (let row = 1; row <= rowsPerColumn; row += 1) {
      backlog.record({
        kind: 'message',
        channelId: column.id,
        message: message(`${column.id}-${row}`, column.id, 'hello catJam there')
      })
    }
  }
  const pushed: ChatEvent[] = []
  const engine = engineKnowing(codesByChannel)
  const counted = countingWrites(backlog)
  const deps = {
    columns: () => columns,
    engine,
    backlog: counted.ring,
    push: (event: ChatEvent) => {
      pushed.push(event)
    }
  }
  return { backlog, writes: counted.writes, pushed, calls: engine.calls, deps }
}

/** The rows a run pushed new fragments for, by column, in the order they were pushed. */
function refreshedRows(pushed: ChatEvent[]): Array<{ channelId: string; id: string }> {
  return pushed.flatMap((event) =>
    event.kind === 'fragments'
      ? event.rows.map((row) => ({ channelId: event.channelId, id: row.id }))
      : []
  )
}

function fragmentTypes(backlog: EventBacklog, channelId: string): string[] {
  return backlog.messagesFor(channelId).flatMap((row) => row.fragments.map((f) => f.type))
}

describe('retokenizeColumns', () => {
  // The every-column change was named 'shared'.
  it('re-tokenizes every column on an all change, each against its own scope', () => {
    const everywhere = ['catJam']
    const { backlog, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN],
      new Map<string | undefined, string[]>([
        [TWITCH_SCOPE.channelId, everywhere],
        [YOUTUBE_SCOPE.channelId, everywhere],
        [undefined, everywhere]
      ])
    )

    retokenizeColumns('all', deps)

    expect(calls).toEqual([
      { platform: 'twitch', channelId: TWITCH_SCOPE.channelId },
      { platform: 'youtube', channelId: YOUTUBE_SCOPE.channelId },
      { platform: 'youtube', channelId: undefined }
    ])
    expect(pushed.map((event) => ('channelId' in event ? event.channelId : event.kind))).toEqual([
      TWITCH_COLUMN.id,
      YOUTUBE_COLUMN.id,
      UNRESOLVED_COLUMN.id
    ])
    for (const column of [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN]) {
      expect(fragmentTypes(backlog, column.id)).toEqual(['text', 'emote', 'text'])
    }
  })

  it('re-tokenizes only the column on the changed scope', () => {
    const everywhere = ['catJam']
    const { backlog, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN],
      new Map<string | undefined, string[]>([
        [TWITCH_SCOPE.channelId, everywhere],
        [YOUTUBE_SCOPE.channelId, everywhere],
        [undefined, everywhere]
      ])
    )

    retokenizeColumns(YOUTUBE_SCOPE, deps)

    expect(calls).toEqual([{ platform: 'youtube', channelId: YOUTUBE_SCOPE.channelId }])
    expect(refreshedRows(pushed)).toEqual([
      { channelId: YOUTUBE_COLUMN.id, id: `${YOUTUBE_COLUMN.id}-1` }
    ])
    expect(pushed).toHaveLength(1)
    expect(fragmentTypes(backlog, YOUTUBE_COLUMN.id)).toEqual(['text', 'emote', 'text'])
    expect(fragmentTypes(backlog, TWITCH_COLUMN.id)).toEqual(['text'])
    expect(fragmentTypes(backlog, UNRESOLVED_COLUMN.id)).toEqual(['text'])
  })

  it('touches no column when the scope matches a channel id on another platform', () => {
    const { writes, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['catJam']]])
    )

    retokenizeColumns({ platform: 'youtube', channelId: TWITCH_SCOPE.channelId }, deps)

    expect(calls).toEqual([])
    expect(writes()).toBe(0)
    expect(pushed).toEqual([])
  })

  it('neither writes nor pushes a row that tokenizes the same', () => {
    const { backlog, writes, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['notInThisMessage']]])
    )
    const before = backlog.messagesFor(TWITCH_COLUMN.id)

    retokenizeColumns(TWITCH_SCOPE, deps)

    expect(calls).toHaveLength(1)
    expect(writes()).toBe(0)
    expect(pushed).toEqual([])
    expect(backlog.messagesFor(TWITCH_COLUMN.id)).toEqual(before)
  })

  it('gives a changed row its new fragments in the ring and pushes them once', () => {
    const { backlog, pushed, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['catJam']]])
    )

    retokenizeColumns(TWITCH_SCOPE, deps)

    const [row] = backlog.messagesFor(TWITCH_COLUMN.id)
    expect(row?.fragments).toEqual([
      { type: 'text', text: 'hello ' },
      {
        type: 'emote',
        code: 'catJam',
        url: 'https://emotes.example/catJam.webp',
        provider: '7tv',
        matched: true
      },
      { type: 'text', text: ' there' }
    ])
    expect(pushed).toEqual([
      {
        kind: 'fragments',
        channelId: TWITCH_COLUMN.id,
        rows: [{ id: `${TWITCH_COLUMN.id}-1`, fragments: row?.fragments }]
      }
    ])
  })
})

describe('a refresh as the renderer applies it', () => {
  const CATJAM = new Map<string | undefined, string[]>([
    [TWITCH_SCOPE.channelId, ['catJam']],
    [YOUTUBE_SCOPE.channelId, ['catJam']]
  ])
  const TABS: AppSettings = { ...DEFAULT_SETTINGS, layout: 'tabs' }
  const WATCHING_HELLO: AppSettings = {
    ...TABS,
    moderation: { rules: [{ pattern: 'hello', isRegex: false }], sound: true, notify: true }
  }

  /** A renderer with the flagged view showing, so a review item would raise that view's tab. */
  function renderer(settings: AppSettings): IngestContext {
    return {
      settings,
      paused: new Set(),
      prevUnread: new Map(),
      activeId: undefined,
      flaggedColumnId: '__flagged__',
      wasFlaggedVisible: true,
      ageAlerted: new Set()
    }
  }

  /** Events as the renderer receives them: copies, as they cross the process boundary. */
  function received(events: ChatEvent[]): ChatEvent[] {
    return structuredClone(events)
  }

  /** The buffers of a renderer that opened on the ring as it stands. */
  function opened(backlog: EventBacklog, settings: AppSettings): MessageMap {
    return ingestChatBatch({}, received(backlog.snapshot()), {
      ...renderer(settings),
      suppressSideEffects: true
    }).messages
  }

  function fragmentTypesOf(row: ChatMessage | undefined): string[] | undefined {
    return row?.fragments.map((fragment) => fragment.type)
  }

  it('leaves a row the moderator has approved without its review controls', () => {
    const { backlog, pushed, deps } = setUp([YOUTUBE_COLUMN], CATJAM)
    backlog.record({
      kind: 'message',
      channelId: YOUTUBE_COLUMN.id,
      message: {
        ...message('held-1', YOUTUBE_COLUMN.id, 'look catJam'),
        platform: 'youtube',
        held: { actions: [] }
      }
    })
    // The moderator approves the held row: the renderer shows it published at once, while the ring
    // keeps it held until the platform sends the outcome.
    const approved = resolveHeldMessage(opened(backlog, TABS), YOUTUBE_COLUMN.id, 'held-1', false)
    const context = renderer(TABS)

    retokenizeColumns(YOUTUBE_SCOPE, deps)
    const result = ingestChatBatch(approved, received(pushed), context)

    const row = result.messages[YOUTUBE_COLUMN.id]?.find((shown) => shown.id === 'held-1')
    expect(fragmentTypesOf(row)).toEqual(['text', 'emote'])
    expect(row?.held).toBeUndefined()
    expect(row?.deleted).toBe(false)
    expect(result.latchReviewPanel).toBe(false)
    expect(result.unread).toBe(context.prevUnread)
  })

  it('does not flag a row for a watchlist rule added after the row arrived', () => {
    const { backlog, pushed, deps } = setUp([TWITCH_COLUMN], CATJAM)
    const shown = opened(backlog, TABS)
    const context = renderer(WATCHING_HELLO)
    // The rule is live: a line arriving now that matches it is flagged.
    const arriving = message('late-1', TWITCH_COLUMN.id, 'hello again')
    const live = ingestChatBatch(
      shown,
      [{ kind: 'message', channelId: TWITCH_COLUMN.id, message: arriving }],
      context
    )
    expect(live.messages[TWITCH_COLUMN.id]?.at(-1)?.flagged).toBe(true)

    retokenizeColumns(TWITCH_SCOPE, deps)
    const result = ingestChatBatch(shown, received(pushed), context)

    const [row] = result.messages[TWITCH_COLUMN.id] ?? []
    expect(fragmentTypesOf(row)).toEqual(['text', 'emote', 'text'])
    expect(row?.flagged).toBeUndefined()
    expect(row?.termMatch).toBeUndefined()
    expect(result.unread).toBe(context.prevUnread)
    expect(result.latchReviewPanel).toBe(false)
    expect(result.flashed.size).toBe(0)
    expect(result.sound).toBe(false)
    expect(result.notify).toBeUndefined()
  })

  it.each([MIN_BUFFER_SIZE, MAX_BUFFER_SIZE])(
    'writes the ring once and pushes once per column when %i rows change in each',
    (size) => {
      const columns = [TWITCH_COLUMN, YOUTUBE_COLUMN]
      const { backlog, writes, pushed, deps } = setUp(columns, CATJAM, size)

      retokenizeColumns('all', deps)

      // Every row changed in both columns.
      for (const column of columns) {
        const rows = backlog.messagesFor(column.id)
        expect(rows).toHaveLength(size)
        expect(rows.every((row) => row.fragments.some((f) => f.type === 'emote'))).toBe(true)
      }
      expect(writes()).toBe(columns.length)
      expect(pushed).toHaveLength(columns.length)
    }
  )

  it('shows the new fragments, and nothing else new, in a snapshot taken afterwards', () => {
    const { backlog, pushed, deps } = setUp([TWITCH_COLUMN], CATJAM)
    const [before] = backlog.messagesFor(TWITCH_COLUMN.id)
    const refreshed: Fragment[] = [
      { type: 'text', text: 'hello ' },
      {
        type: 'emote',
        code: 'catJam',
        url: 'https://emotes.example/catJam.webp',
        provider: '7tv',
        matched: true
      },
      { type: 'text', text: ' there' }
    ]

    retokenizeColumns(TWITCH_SCOPE, deps)
    expect(pushed).toHaveLength(1)

    expect(backlog.snapshot()).toEqual([
      { kind: 'message', channelId: TWITCH_COLUMN.id, message: { ...before, fragments: refreshed } }
    ])
    // A renderer opening now starts from the refreshed row.
    const [row] = opened(backlog, TABS)[TWITCH_COLUMN.id] ?? []
    expect(row?.fragments).toEqual(refreshed)
  })
})

describe('retokenizeColumns with the engine', () => {
  const TWITCH_FERN: EmoteScope = { platform: 'twitch', channelId: '41000002' }
  const FERN_COLUMN: Column = { id: 'twitch:tidalfern', platform: 'twitch', scope: TWITCH_FERN }
  /** The account's own Twitch identity, as `loadUserEmotes` receives it. */
  const ACCOUNT: EmoteScope = { platform: 'twitch', channelId: '41000009' }
  const WINDOW_MS = 250

  /** What the fake BTTV endpoint serves per scope key; a key in `held` answers when settled. */
  const catalogs = new Map<string, ResolvedEmote[]>()
  const held = new Map<string, Promise<ResolvedEmote[]>>()
  const engines: EmoteEngine[] = []

  function keyOf(scope: EmoteScope): string {
    return `${scope.platform}:${scope.channelId}`
  }

  function bttv(code: string): ResolvedEmote {
    return {
      code,
      provider: 'bttv',
      url: `https://emotes.example/${code}.webp`,
      zeroWidth: false,
      animated: false
    }
  }

  /**
   * The engine wired as the app wires it: links read from a table the test can change (standing in
   * for SourceManager), and every index change re-tokenizing the open columns' buffered rows.
   */
  function wire(columns: Column[], capacity = 500) {
    const links = new Map<string, EmoteScope[]>()
    const hidden: HiddenSevenTvSet[] = []
    const counts = { linkReads: 0 }
    const engine = new EmoteEngine(undefined, undefined, undefined, {
      linkedScopes: (scope) => {
        counts.linkReads += 1
        return links.get(keyOf(scope)) ?? []
      },
      hiddenSevenTvSets: () => hidden
    })
    engines.push(engine)
    const backlog = new EventBacklog(() => capacity)
    const pushed: ChatEvent[] = []
    const changes: IndexChange[] = []
    const deps = {
      columns: () => columns,
      engine,
      backlog,
      push: (event: ChatEvent) => {
        pushed.push(event)
      }
    }
    engine.onIndexChanged((changed) => {
      changes.push(changed)
      retokenizeColumns(changed, deps)
    })
    return {
      engine,
      backlog,
      pushed,
      changes,
      counts,
      deps,
      link: (a: EmoteScope, b: EmoteScope): void => {
        links.set(keyOf(a), [b])
        links.set(keyOf(b), [a])
      },
      unlink: (): void => {
        links.clear()
      },
      /** The hidden 7TV sets as the settings now hold them, announced as a settings change is. */
      hide: (entries: HiddenSevenTvSet[]): void => {
        hidden.splice(0, hidden.length, ...entries)
        engine.resolutionInputsChanged()
      },
      /** A column's buffered emote fragments, in order, as `[code, url]`. */
      emotes: (column: Column): Array<[string, string]> =>
        backlog
          .messagesFor(column.id)
          .flatMap((row) =>
            row.fragments.flatMap(
              (f): Array<[string, string]> => (f.type === 'emote' ? [[f.code, f.url]] : [])
            )
          ),
      /** A chat line arriving in a column: tokenized against it as it stands, then buffered. */
      say: (column: Column, id: string, text: string): void => {
        const fragments = engine.tokenize(
          [{ type: 'text', text }],
          column.platform,
          column.scope?.channelId
        )
        backlog.record({
          kind: 'message',
          channelId: column.id,
          message: { ...message(id, column.id, text), fragments }
        })
      },
      load: async (scope: EmoteScope): Promise<void> => {
        engine.ensureChannel(scope.platform, scope.channelId)
        await engine.whenChannelLoaded(scope)
      },
      /**
       * A column's buffered rows as a reader sees them: text as written, each emote as `<code>`.
       * Where one text run ends and the next begins is not part of that (a reverted emote is a
       * text fragment of its own).
       */
      rows: (column: Column): string[] =>
        backlog
          .messagesFor(column.id)
          .map((row) =>
            row.fragments.map((f) => (f.type === 'emote' ? `<${f.code}>` : f.text)).join('')
          )
    }
  }

  function refreshedColumns(pushed: ChatEvent[]): string[] {
    return pushed.map((event) => (event.kind === 'fragments' ? event.channelId : event.kind))
  }

  /** A Twitch column whose row uses its YouTube peer's emote, rendered through the link. */
  async function linkedAndRendered() {
    catalogs.set(keyOf(YOUTUBE_SCOPE), [bttv('catJam')])
    const columns = [TWITCH_COLUMN, YOUTUBE_COLUMN, FERN_COLUMN]
    const wired = wire(columns)
    wired.link(TWITCH_SCOPE, YOUTUBE_SCOPE)
    await wired.load(TWITCH_SCOPE)
    await wired.load(TWITCH_FERN)
    wired.say(TWITCH_COLUMN, 'moss-1', 'hello catJam there')
    wired.say(FERN_COLUMN, 'fern-1', 'hello catJam there')
    await wired.load(YOUTUBE_SCOPE)
    return { ...wired, columns }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    catalogs.clear()
    held.clear()
    vi.mocked(fetchBttvChannel)
      .mockReset()
      .mockImplementation((platform, id) => {
        const key = `${platform}:${id}`
        return held.get(key) ?? Promise.resolve(catalogs.get(key) ?? [])
      })
    vi.mocked(fetchFfzChannel).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvChannel).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
    vi.mocked(fetchBttvGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchFfzGlobal).mockReset().mockResolvedValue([])
    vi.mocked(fetchSevenTvGlobal).mockReset().mockResolvedValue({ setId: undefined, emotes: [] })
  })

  afterEach(() => {
    for (const engine of engines.splice(0)) {
      engine.dispose()
    }
    vi.useRealTimers()
  })

  it("refreshes a linked column's row when the peer's emotes load, and no stranger's", async () => {
    catalogs.set(keyOf(YOUTUBE_SCOPE), [bttv('catJam')])
    const wired = wire([TWITCH_COLUMN, YOUTUBE_COLUMN, FERN_COLUMN])
    wired.link(TWITCH_SCOPE, YOUTUBE_SCOPE)
    await wired.load(TWITCH_SCOPE)
    await wired.load(TWITCH_FERN)
    wired.say(TWITCH_COLUMN, 'moss-1', 'hello catJam there')
    wired.say(FERN_COLUMN, 'fern-1', 'hello catJam there')
    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello catJam there'])
    expect(wired.pushed).toEqual([])

    await wired.load(YOUTUBE_SCOPE)

    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello <catJam> there'])
    const [row] = wired.backlog.messagesFor(TWITCH_COLUMN.id)
    expect(wired.pushed).toEqual([
      {
        kind: 'fragments',
        channelId: TWITCH_COLUMN.id,
        rows: [{ id: 'moss-1', fragments: row?.fragments }]
      }
    ])
    expect(wired.rows(FERN_COLUMN)).toEqual(['hello catJam there'])
  })

  it('reverts the row to text when the peer column closes and its scope is released', async () => {
    const wired = await linkedAndRendered()
    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello <catJam> there'])
    wired.pushed.length = 0

    // The link table is left naming the closed peer: the release alone has to reach the row.
    wired.columns.splice(wired.columns.indexOf(YOUTUBE_COLUMN), 1)
    wired.engine.releaseChannel(YOUTUBE_SCOPE.platform, YOUTUBE_SCOPE.channelId)
    await vi.advanceTimersByTimeAsync(WINDOW_MS)

    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello catJam there'])
    expect(refreshedColumns(wired.pushed)).toEqual([TWITCH_COLUMN.id])
  })

  it('reverts the row to text when the streamer key changes, until the link returns', async () => {
    const wired = await linkedAndRendered()
    wired.pushed.length = 0

    // Both scopes stay loaded; only the link goes, announced as SourceManager announces columns.
    wired.unlink()
    wired.engine.resolutionInputsChanged()
    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello <catJam> there'])
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello catJam there'])
    expect(refreshedColumns(wired.pushed)).toEqual([TWITCH_COLUMN.id])

    wired.link(TWITCH_SCOPE, YOUTUBE_SCOPE)
    wired.engine.resolutionInputsChanged()
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.rows(TWITCH_COLUMN)).toEqual(['hello <catJam> there'])
    expect(refreshedColumns(wired.pushed)).toEqual([TWITCH_COLUMN.id, TWITCH_COLUMN.id])
    expect(wired.rows(FERN_COLUMN)).toEqual(['hello catJam there'])
  })

  it('re-renders a YouTube column once its scope, then its creator, resolve', async () => {
    catalogs.set(keyOf(TWITCH_SCOPE), [bttv('catJam')])
    const youtube: Column = { id: 'youtube:@quietharbor', platform: 'youtube', scope: undefined }
    const wired = wire([TWITCH_COLUMN, youtube])
    await wired.load(TWITCH_SCOPE)
    wired.say(youtube, 'harbor-1', 'hello catJam there')
    expect(wired.rows(youtube)).toEqual(['hello catJam there'])

    // The stream resolves: the column lands on its scope, its source asks for that scope's emotes,
    // and the columns are announced. Its streamer key is not the Twitch column's yet.
    youtube.scope = YOUTUBE_SCOPE
    await wired.load(YOUTUBE_SCOPE)
    wired.engine.resolutionInputsChanged()
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.rows(youtube)).toEqual(['hello catJam there'])
    expect(wired.pushed).toEqual([])

    // The creator resolves: the key becomes the Twitch column's, and the columns are announced.
    wired.link(TWITCH_SCOPE, YOUTUBE_SCOPE)
    wired.engine.resolutionInputsChanged()
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.rows(youtube)).toEqual(['hello <catJam> there'])
    expect(refreshedColumns(wired.pushed)).toEqual([youtube.id])
  })

  it('re-tokenizes each column once for a burst of columns opening inside one window', async () => {
    const scopes: EmoteScope[] = ['41000011', '41000012', '41000013', '41000014', '41000015'].map(
      (channelId) => ({ platform: 'twitch', channelId })
    )
    const columns: Column[] = scopes.map((scope, index) => ({
      id: `twitch:restored${index}`,
      platform: 'twitch',
      scope
    }))
    let settleAccount: (emotes: ResolvedEmote[]) => void = () => {}
    held.set(
      keyOf(ACCOUNT),
      new Promise<ResolvedEmote[]>((resolve) => {
        settleAccount = resolve
      })
    )
    const wired = wire(columns)
    for (const column of columns) {
      wired.say(column, `${column.id}-1`, 'gg myJam')
    }

    // Startup restore: each column is announced and asks for its scope, and the account's own
    // emotes arrive, all inside one window.
    const account = wired.engine.loadUserEmotes(ACCOUNT.platform, ACCOUNT.channelId)
    for (const scope of scopes) {
      wired.engine.resolutionInputsChanged()
      await wired.load(scope)
    }
    settleAccount([bttv('myJam')])
    await account
    expect(wired.changes).toHaveLength(columns.length)
    expect(wired.changes).not.toContain('all')
    expect(wired.pushed).toEqual([])

    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.changes.filter((changed) => changed === 'all')).toEqual(['all'])
    expect(refreshedColumns(wired.pushed)).toEqual(columns.map((column) => column.id))
    for (const column of columns) {
      expect(wired.rows(column)).toEqual(['gg <myJam>'])
    }
  })

  /** An emote from Twitch's own catalogue (Helix), as the engine is given it. */
  function twitchNative(code: string): ResolvedEmote {
    return {
      code,
      provider: 'twitch',
      url: `https://static-cdn.example/${code}/2.0`,
      zeroWidth: false,
      animated: false
    }
  }

  /** Serve `codes` as the 7TV set of `scope`; every other scope has none. */
  function serveSevenTv(scope: EmoteScope, codes: string[]): void {
    const emotes = codes.map(
      (code): ResolvedEmote => ({
        code,
        provider: '7tv',
        url: `https://seventv.example/${code}.webp`,
        zeroWidth: false,
        animated: false
      })
    )
    vi.mocked(fetchSevenTvChannel).mockImplementation((platform, id) =>
      Promise.resolve({
        setId: undefined,
        emotes: `${platform}:${id}` === keyOf(scope) ? emotes : []
      })
    )
  }

  it('reverts a YouTube row matched from Twitch global once the Twitch catalogue is cleared', async () => {
    const wired = wire([YOUTUBE_COLUMN])
    wired.engine.setTwitchGlobal([twitchNative('mossWave')])
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    wired.say(YOUTUBE_COLUMN, 'harbor-1', 'gg mossWave')
    expect(wired.rows(YOUTUBE_COLUMN)).toEqual(['gg <mossWave>'])
    wired.pushed.length = 0

    // Logging out of Twitch: nothing resolves the code any more, in any column.
    wired.engine.clearTwitch()
    await vi.advanceTimersByTimeAsync(WINDOW_MS)

    expect(wired.rows(YOUTUBE_COLUMN)).toEqual(['gg mossWave'])
    expect(refreshedColumns(wired.pushed)).toEqual([YOUTUBE_COLUMN.id])
  })

  it("replaces a Twitch-catalogue match with the channel's 7TV emote when its set loads", async () => {
    // Startup: the Twitch catalogue arrives first and matches the word; the channel's 7TV set,
    // which outranks it, loads afterwards with an emote of the same name.
    serveSevenTv(TWITCH_SCOPE, ['mossWave'])
    const wired = wire([TWITCH_COLUMN])
    wired.engine.setTwitchGlobal([twitchNative('mossWave')])
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    wired.say(TWITCH_COLUMN, 'moss-1', 'gg mossWave')
    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://static-cdn.example/mossWave/2.0']
    ])
    wired.pushed.length = 0

    await wired.load(TWITCH_SCOPE)

    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://seventv.example/mossWave.webp']
    ])
    expect(refreshedColumns(wired.pushed)).toEqual([TWITCH_COLUMN.id])
  })

  it("restores the 7TV match in a buffered row when the channel's hidden set is shown again", async () => {
    serveSevenTv(TWITCH_SCOPE, ['mossWave'])
    const wired = wire([TWITCH_COLUMN])
    wired.engine.setTwitchGlobal([twitchNative('mossWave')])
    await wired.load(TWITCH_SCOPE)
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    wired.say(TWITCH_COLUMN, 'moss-1', 'gg mossWave')
    const own = keyOf(TWITCH_SCOPE)
    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://seventv.example/mossWave.webp']
    ])

    // Hidden: the word falls to the Twitch catalogue's emote of the same name.
    wired.hide([{ channel: own, source: own }])
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://static-cdn.example/mossWave/2.0']
    ])

    wired.hide([])
    await vi.advanceTimersByTimeAsync(WINDOW_MS)
    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://seventv.example/mossWave.webp']
    ])
  })

  it("never revises an emote Twitch tagged itself, or a cheer's artwork and amount", async () => {
    // The channel's 7TV set has an emote named like each of them; none came from a catalogue
    // match, so none may be swapped for it. The plain word beside them shows the set did load.
    serveSevenTv(TWITCH_SCOPE, ['mossWave', 'Cheer100', '100', 'gg'])
    const wired = wire([TWITCH_COLUMN])
    const tagged: Fragment[] = [
      {
        type: 'emote',
        code: 'mossWave',
        url: 'https://static-cdn.example/emoticons/v2/301/default/dark/2.0',
        provider: 'twitch'
      },
      { type: 'text', text: ' ' },
      {
        type: 'emote',
        code: 'Cheer100',
        url: 'https://static-cdn.example/cheer/100/2.gif',
        provider: 'twitch',
        animated: true
      },
      { type: 'text', text: '100', verbatim: true },
      { type: 'text', text: ' gg' }
    ]
    wired.backlog.record({
      kind: 'message',
      channelId: TWITCH_COLUMN.id,
      message: { ...message('moss-1', TWITCH_COLUMN.id, ''), fragments: tagged }
    })

    await wired.load(TWITCH_SCOPE)

    const [row] = wired.backlog.messagesFor(TWITCH_COLUMN.id)
    expect(row?.fragments.slice(0, 4)).toEqual(tagged.slice(0, 4))
    expect(wired.emotes(TWITCH_COLUMN)).toEqual([
      ['mossWave', 'https://static-cdn.example/emoticons/v2/301/default/dark/2.0'],
      ['Cheer100', 'https://static-cdn.example/cheer/100/2.gif'],
      ['gg', 'https://seventv.example/gg.webp']
    ])
  })

  it('reads the links as often for the largest buffer as the smallest in one all', async () => {
    const linkReadsForAll = async (size: number): Promise<{ reads: number; refreshed: number }> => {
      catalogs.set(keyOf(YOUTUBE_SCOPE), [bttv('catJam')])
      const columns = [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN]
      const wired = wire(columns, size)
      wired.link(TWITCH_SCOPE, YOUTUBE_SCOPE)
      await wired.load(TWITCH_SCOPE)
      await wired.load(YOUTUBE_SCOPE)
      // Rows as they were buffered before anything loaded: plain text, one in fifty with the code.
      for (const column of columns) {
        for (let index = 0; index < size; index += 1) {
          const text = index % 50 === 0 ? 'hello catJam there' : 'hello there'
          wired.backlog.record({
            kind: 'message',
            channelId: column.id,
            message: message(`${column.id}-${index}`, column.id, text)
          })
        }
        expect(wired.backlog.messagesFor(column.id)).toHaveLength(size)
      }
      wired.counts.linkReads = 0

      retokenizeColumns('all', wired.deps)

      return { reads: wired.counts.linkReads, refreshed: refreshedRows(wired.pushed).length }
    }

    const smallest = await linkReadsForAll(MIN_BUFFER_SIZE)
    const largest = await linkReadsForAll(MAX_BUFFER_SIZE)

    // One read per column that has a scope, however many rows it holds.
    expect(smallest.reads).toBe(2)
    expect(largest.reads).toBe(smallest.reads)
    // The run did its work at both sizes: the own and the linked column each refreshed their rows.
    expect(smallest.refreshed).toBe(2 * (MIN_BUFFER_SIZE / 50))
    expect(largest.refreshed).toBe(2 * (MAX_BUFFER_SIZE / 50))
  })
})
