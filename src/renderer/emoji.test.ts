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
/** The signed-in account, here a different one from the column's channel. */
const ACCOUNT = 'twitch:41000077'

/** An emote from `source`, whose origin follows from the source key. */
function emote(code: string, provider: EmoteProvider, source: string): ChannelEmote {
  const origin: EmoteOrigin =
    source === OWN ? 'channel' : source === 'user' || source === 'global' ? source : 'linked'
  return { code, url: `http://e/${code}`, provider, animated: false, origin, source }
}

/** A visible source; its hide key is its own account, the signed-in one for 'user', none for global. */
function source(key: string, origin: EmoteOrigin, label: string): EmoteSourceInfo {
  const hideKey = origin === 'global' ? undefined : origin === 'user' ? ACCOUNT : key
  return { key, origin, label, sevenTvHidden: false, ...(hideKey === undefined ? {} : { hideKey }) }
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

  /** `entry` with its 7TV set hidden by the stored accounts `showKeys`. */
  function hidden(entry: EmoteSourceInfo, showKeys: string[]): EmoteSourceInfo {
    return { ...entry, sevenTvHidden: true, showKeys }
  }

  /** SOURCES with the 7TV set of the source `key` hidden by its own stored `account`. */
  function withHidden(key: string, account: string): EmoteSourceInfo[] {
    return SOURCES.map((entry) => (entry.key === key ? hidden(entry, [account]) : entry))
  }

  it("keeps a hidden source's 7TV set in its place as a set with no emotes", () => {
    const sets = groupEmoteSets(
      [
        emote('cB', 'bttv', OWN),
        emote('lB', 'bttv', LINKED),
        emote('l7', '7tv', LINKED),
        emote('g7', '7tv', 'global')
      ],
      withHidden(LINKED, LINKED)
    )
    expect(sets.map((set) => [set.label, set.hidden, set.emotes.map((e) => e.code)])).toEqual([
      ['BetterTTV · This channel', false, ['cB']],
      ['7TV · Moss Flower (YouTube)', true, []],
      ['BetterTTV · Moss Flower (YouTube)', false, ['lB']],
      ['7TV · Global', false, ['g7']]
    ])
  })

  it('keeps the hidden set of a source with no other emotes, and no other empty set', () => {
    expect(groupEmoteSets([], withHidden('user', ACCOUNT))).toEqual([
      {
        id: 'user|7tv',
        label: '7TV · Your emotes',
        provider: '7tv',
        hidden: true,
        hideKey: ACCOUNT,
        showKeys: [ACCOUNT],
        emotes: []
      }
    ])
  })

  it('shows one hidden header on your own channel, where your emotes are its set', () => {
    // On your own channel the account and the channel are one: one stored entry hides both sources.
    const sources = [
      hidden(source(OWN, 'channel', 'This channel'), [OWN]),
      hidden({ ...source('user', 'user', 'Your emotes'), hideKey: OWN }, [OWN])
    ]
    const sets = groupEmoteSets(
      [emote('cB', 'bttv', OWN), emote('uB', 'bttv', 'user'), emote('uF', 'ffz', 'user')],
      sources
    )
    expect(sets.map((set) => [set.label, set.hidden, set.showKeys])).toEqual([
      ['7TV · This channel', true, [OWN]],
      ['BetterTTV · This channel', false, undefined],
      ['BetterTTV · Your emotes', false, undefined],
      ['FrankerFaceZ · Your emotes', false, undefined]
    ])
  })

  it('puts the header of a set hidden through another account on the first source', () => {
    // The linked channel is the stored account; this channel shares its set, so is hidden by it.
    const sources = [
      hidden(source(OWN, 'channel', 'This channel'), [LINKED]),
      hidden(source(LINKED, 'linked', 'Moss Flower (YouTube)'), [LINKED]),
      source(LINKED_ALT, 'linked', 'YouTube')
    ]
    const sets = groupEmoteSets([emote('a7', '7tv', LINKED_ALT)], sources)
    expect(sets.map((set) => [set.label, set.hidden, set.hideKey, set.showKeys])).toEqual([
      ['7TV · This channel', true, OWN, [LINKED]],
      ['7TV · YouTube', false, LINKED_ALT, undefined]
    ])
  })

  it('shows one hidden header per distinct list of stored accounts', () => {
    const sources = [
      hidden(source(OWN, 'channel', 'This channel'), [OWN]),
      hidden(source(LINKED, 'linked', 'Moss Flower (YouTube)'), [LINKED]),
      hidden(source(LINKED_ALT, 'linked', 'YouTube'), [OWN]),
      hidden(source('user', 'user', 'Your emotes'), [ACCOUNT])
    ]
    expect(groupEmoteSets([], sources).map((set) => [set.label, set.showKeys])).toEqual([
      ['7TV · This channel', [OWN]],
      ['7TV · Moss Flower (YouTube)', [LINKED]],
      ['7TV · Your emotes', [ACCOUNT]]
    ])
  })

  it('shows one hidden header for a set that two stored accounts hide', () => {
    // Three sources serve one set, and two of their accounts are stored: each names both. Your
    // emotes are another set, hidden by your own account alone.
    const sources = [
      hidden(source(OWN, 'channel', 'This channel'), [OWN, LINKED]),
      hidden(source(LINKED, 'linked', 'Moss Flower (YouTube)'), [OWN, LINKED]),
      hidden(source(LINKED_ALT, 'linked', 'YouTube'), [OWN, LINKED]),
      hidden(source('user', 'user', 'Your emotes'), [ACCOUNT])
    ]
    expect(groupEmoteSets([], sources).map((set) => [set.label, set.showKeys])).toEqual([
      ['7TV · This channel', [OWN, LINKED]],
      ['7TV · Your emotes', [ACCOUNT]]
    ])
  })

  it('lets only the 7TV set of a source with a hide key be hidden', () => {
    const sets = groupEmoteSets(
      [
        emote('c7', '7tv', OWN),
        emote('cB', 'bttv', OWN),
        emote('cT', 'twitch', OWN),
        emote('u7', '7tv', 'user'),
        emote('g7', '7tv', 'global')
      ],
      SOURCES
    )
    expect(sets.map((set) => [set.id, set.hideKey])).toEqual([
      [`${OWN}|twitch`, undefined],
      [`${OWN}|7tv`, OWN],
      [`${OWN}|bttv`, undefined],
      ['user|7tv', ACCOUNT],
      ['global|7tv', undefined]
    ])
    // A column with no channel yet: the account's source is there, but nothing can be hidden.
    const unresolved: EmoteSourceInfo[] = [
      { key: 'user', origin: 'user', label: 'Your emotes', sevenTvHidden: false }
    ]
    const [only, ...rest] = groupEmoteSets([emote('u7', '7tv', 'user')], unresolved)
    expect(rest).toEqual([])
    expect(only).toMatchObject({ id: 'user|7tv', hidden: false })
    expect(only).not.toHaveProperty('hideKey')
  })
})
