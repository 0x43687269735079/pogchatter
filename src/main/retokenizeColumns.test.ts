import { describe, expect, it } from 'vitest'
import type { ChatEvent, ChatMessage, Fragment, Platform } from '@shared/model'
import type { EmoteScope } from '@main/emotes/EmoteEngine'
import { EventBacklog } from '@main/EventBacklog'
import { retokenizeColumns } from '@main/retokenizeColumns'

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
 * Stands in for the engine's tokenizer: turns a whitespace-delimited word into an emote when the
 * code is known to the scope it is asked about (`channelId`, or `undefined` for a column with no
 * scope yet), and re-joins everything else into text runs.
 */
function tokenizerKnowing(codesByChannel: Map<string | undefined, string[]>) {
  const calls: Array<{ platform: Platform; channelId: string | undefined }> = []
  const tokenize = (
    fragments: Fragment[],
    platform: Platform,
    channelId: string | undefined
  ): Fragment[] => {
    calls.push({ platform, channelId })
    const known = codesByChannel.get(channelId) ?? []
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
          provider: '7tv'
        })
      }
    }
    if (buffer !== '') {
      out.push({ type: 'text', text: buffer })
    }
    return out
  }
  return { tokenize, calls }
}

function setUp(columns: Column[], codesByChannel: Map<string | undefined, string[]>) {
  const backlog = new EventBacklog()
  for (const column of columns) {
    backlog.record({
      kind: 'message',
      channelId: column.id,
      message: message(`${column.id}-1`, column.id, 'hello catJam there')
    })
  }
  const replaced: Array<{ channelId: string; id: string }> = []
  const pushed: ChatEvent[] = []
  const engine = tokenizerKnowing(codesByChannel)
  const deps = {
    columns: () => columns,
    engine,
    backlog: {
      messagesFor: (channelId: string) => backlog.messagesFor(channelId),
      replaceMessage: (channelId: string, updated: ChatMessage) => {
        replaced.push({ channelId, id: updated.id })
        return backlog.replaceMessage(channelId, updated)
      }
    },
    push: (event: ChatEvent) => {
      pushed.push(event)
    }
  }
  return { backlog, replaced, pushed, calls: engine.calls, deps }
}

function fragmentTypes(backlog: EventBacklog, channelId: string): string[] {
  return backlog.messagesFor(channelId).flatMap((row) => row.fragments.map((f) => f.type))
}

describe('retokenizeColumns', () => {
  it('re-tokenizes every column on a shared change, each against its own scope', () => {
    const everywhere = ['catJam']
    const { backlog, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN],
      new Map<string | undefined, string[]>([
        [TWITCH_SCOPE.channelId, everywhere],
        [YOUTUBE_SCOPE.channelId, everywhere],
        [undefined, everywhere]
      ])
    )

    retokenizeColumns('shared', deps)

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
    const { backlog, replaced, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN, YOUTUBE_COLUMN, UNRESOLVED_COLUMN],
      new Map<string | undefined, string[]>([
        [TWITCH_SCOPE.channelId, everywhere],
        [YOUTUBE_SCOPE.channelId, everywhere],
        [undefined, everywhere]
      ])
    )

    retokenizeColumns(YOUTUBE_SCOPE, deps)

    expect(calls).toEqual([{ platform: 'youtube', channelId: YOUTUBE_SCOPE.channelId }])
    expect(replaced).toEqual([{ channelId: YOUTUBE_COLUMN.id, id: `${YOUTUBE_COLUMN.id}-1` }])
    expect(pushed).toHaveLength(1)
    expect(fragmentTypes(backlog, YOUTUBE_COLUMN.id)).toEqual(['text', 'emote', 'text'])
    expect(fragmentTypes(backlog, TWITCH_COLUMN.id)).toEqual(['text'])
    expect(fragmentTypes(backlog, UNRESOLVED_COLUMN.id)).toEqual(['text'])
  })

  it('touches no column when the scope matches a channel id on another platform', () => {
    const { replaced, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['catJam']]])
    )

    retokenizeColumns({ platform: 'youtube', channelId: TWITCH_SCOPE.channelId }, deps)

    expect(calls).toEqual([])
    expect(replaced).toEqual([])
    expect(pushed).toEqual([])
  })

  it('neither replaces nor pushes a row that tokenizes the same', () => {
    const { backlog, replaced, pushed, calls, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['notInThisMessage']]])
    )
    const before = backlog.messagesFor(TWITCH_COLUMN.id)

    retokenizeColumns(TWITCH_SCOPE, deps)

    expect(calls).toHaveLength(1)
    expect(replaced).toEqual([])
    expect(pushed).toEqual([])
    expect(backlog.messagesFor(TWITCH_COLUMN.id)).toEqual(before)
  })

  it('replaces a changed row in the ring and pushes it once as a replace', () => {
    const { backlog, pushed, deps } = setUp(
      [TWITCH_COLUMN],
      new Map<string | undefined, string[]>([[TWITCH_SCOPE.channelId, ['catJam']]])
    )

    retokenizeColumns(TWITCH_SCOPE, deps)

    const [row] = backlog.messagesFor(TWITCH_COLUMN.id)
    expect(row?.fragments).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'emote', code: 'catJam', url: 'https://emotes.example/catJam.webp', provider: '7tv' },
      { type: 'text', text: ' there' }
    ])
    expect(pushed).toEqual([{ kind: 'replace', channelId: TWITCH_COLUMN.id, message: row }])
  })
})
