import { describe, expect, it } from 'vitest'
import type { ChannelEmote, EmoteOrigin, EmoteProvider, EmoteSourceInfo } from '@shared/model'
import {
  type EmojiCatalog,
  buildSuggestions,
  findActiveToken,
  groupEmoteSets
} from '@renderer/emoji'

describe('findActiveToken', () => {
  it('returns the token when the caret follows :partial at a word boundary', () => {
    const value = 'hello :smi'
    expect(findActiveToken(value, value.length)).toEqual({ start: 6, query: 'smi' })
  })

  it('treats a start-of-string colon as a boundary', () => {
    expect(findActiveToken(':fire', 5)).toEqual({ start: 0, query: 'fire' })
  })

  it('ignores a colon not preceded by whitespace (e.g. URLs)', () => {
    expect(findActiveToken('http://x', 8)).toBeUndefined()
  })

  it('returns undefined when whitespace separates the caret from the colon', () => {
    expect(findActiveToken(':fire ok', 8)).toBeUndefined()
  })

  it('only considers the token up to the caret', () => {
    expect(findActiveToken(':smile rest', 4)).toEqual({ start: 0, query: 'smi' })
  })
})

const catalog: EmojiCatalog = {
  categories: [],
  search: (query, limit) =>
    (query === 'fire'
      ? [{ native: '🔥', shortcode: 'fire', shortcodes: ['fire'], keywords: [], name: 'Fire' }]
      : []
    ).slice(0, limit)
}

const OWN = 'twitch:41000001'
const LINKED = 'youtube:UCmossflowerAAAAAAAAAAAA'
const LINKED_ALT = 'youtube:UCmossflowerBBBBBBBBBBBB'

/** An emote from `source`, whose origin follows from the source key. */
function emote(code: string, provider: EmoteProvider, source: string): ChannelEmote {
  const origin: EmoteOrigin =
    source === OWN ? 'channel' : source === 'user' || source === 'global' ? source : 'linked'
  return { code, url: `http://e/${code}`, provider, animated: false, origin, source }
}

function source(key: string, origin: EmoteOrigin, label: string): EmoteSourceInfo {
  return { key, origin, label, sevenTvHidden: false, hideable: origin !== 'global' }
}

const SOURCES: EmoteSourceInfo[] = [
  source(OWN, 'channel', 'This channel'),
  source(LINKED, 'linked', 'Moss Flower (YouTube)'),
  source(LINKED_ALT, 'linked', 'YouTube'),
  source('user', 'user', 'Your emotes'),
  source('global', 'global', 'Global')
]

const emotes: ChannelEmote[] = [emote('KEKW', '7tv', OWN), emote('keepo', 'bttv', 'global')]

describe('buildSuggestions', () => {
  it('matches custom emotes case-insensitively by prefix', () => {
    const out = buildSuggestions('kek', emotes, catalog, 10)
    expect(out[0]).toMatchObject({ kind: 'emote', insert: 'KEKW' })
  })

  it('includes standard emoji after custom emotes', () => {
    const out = buildSuggestions('fire', emotes, catalog, 10)
    expect(out.some((s) => s.kind === 'emoji' && s.insert === '🔥')).toBe(true)
  })

  it('caps at the limit with emotes first', () => {
    const out = buildSuggestions('ke', emotes, catalog, 1)
    expect(out).toHaveLength(1)
    expect(out[0]?.kind).toBe('emote')
  })

  it('ranks own-channel matches before linked, user and global, in any input order', () => {
    // Code lengths run the other way, so only the origin can put them in this order.
    const own = emote('pogChannelOwn', 'bttv', OWN)
    const linked = emote('pogLinked', '7tv', LINKED)
    const user = emote('pogUsr', 'ffz', 'user')
    const global = emote('pogG', '7tv', 'global')
    for (const order of [
      [own, linked, user, global],
      [global, user, linked, own],
      [user, own, global, linked]
    ]) {
      const out = buildSuggestions('pog', order, catalog, 10)
      expect(out.map((s) => s.insert)).toEqual(['pogChannelOwn', 'pogLinked', 'pogUsr', 'pogG'])
    }
  })

  it('ranks a better match ahead of a better origin', () => {
    const out = buildSuggestions(
      'pog',
      [emote('xpogOwn', '7tv', OWN), emote('pogGlobal', '7tv', 'global')],
      catalog,
      10
    )
    expect(out.map((s) => s.insert)).toEqual(['pogGlobal', 'xpogOwn'])
  })
})

describe('groupEmoteSets', () => {
  /** Each set's label with the codes it holds, in order. */
  function shape(sets: ReturnType<typeof groupEmoteSets>): Array<[string, string[]]> {
    return sets.map((set) => [set.label, set.emotes.map((e) => e.code)])
  }

  it('makes one set per source and provider, ordered by source then provider', () => {
    const sets = groupEmoteSets(
      [
        emote('g7', '7tv', 'global'),
        emote('u7', '7tv', 'user'),
        emote('lB', 'bttv', LINKED),
        emote('cB', 'bttv', OWN),
        emote('l7', '7tv', LINKED),
        emote('c7', '7tv', OWN),
        emote('cT', 'twitch', OWN),
        emote('gT', 'twitch', 'global'),
        emote('c7b', '7tv', OWN)
      ],
      SOURCES
    )
    expect(shape(sets)).toEqual([
      ['Twitch · This channel', ['cT']],
      ['7TV · This channel', ['c7', 'c7b']],
      ['BetterTTV · This channel', ['cB']],
      ['7TV · Moss Flower (YouTube)', ['l7']],
      ['BetterTTV · Moss Flower (YouTube)', ['lB']],
      ['7TV · Your emotes', ['u7']],
      ['Twitch · Global', ['gT']],
      ['7TV · Global', ['g7']]
    ])
  })

  it('keeps two linked channels apart, even with the same provider', () => {
    const sets = groupEmoteSets(
      [emote('alt', '7tv', LINKED_ALT), emote('moss', '7tv', LINKED)],
      SOURCES
    )
    expect(shape(sets)).toEqual([
      ['7TV · Moss Flower (YouTube)', ['moss']],
      ['7TV · YouTube', ['alt']]
    ])
    expect(new Set(sets.map((set) => set.id)).size).toBe(2)
  })

  it('omits sources and providers with no emotes', () => {
    expect(shape(groupEmoteSets([emote('x', 'ffz', 'global')], SOURCES))).toEqual([
      ['FrankerFaceZ · Global', ['x']]
    ])
    expect(groupEmoteSets([], SOURCES)).toEqual([])
  })
})
