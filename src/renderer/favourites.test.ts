import { describe, expect, it } from 'vitest'
import {
  type ChannelEmote,
  type EmoteProviderSettings,
  type Favourite,
  type HiddenSevenTvSet,
  MAX_FAVOURITES
} from '@shared/model'
import {
  favouriteKey,
  resolveFavourites,
  toggleFavourite,
  toggleHiddenSet
} from '@renderer/favourites'

const WAVE: Favourite = { kind: 'emoji', native: '👋' }
const HEART: Favourite = { kind: 'emoji', native: '❤️' }
const MOSS_HOP: Favourite = {
  kind: 'emote',
  code: 'mossHop',
  provider: '7tv',
  url: 'https://cdn.7tv.app/emote/01HMOSSHOP0000000000000000/1x.webp',
  animated: true
}
const FERN_WAVE: Favourite = {
  kind: 'emote',
  code: 'fernWave',
  provider: 'bttv',
  url: 'https://cdn.betterttv.net/emote/5f0000000000000000000001/1x',
  animated: false
}
const BIRCH_NOD: Favourite = {
  kind: 'emote',
  code: 'birchNod',
  provider: 'ffz',
  url: 'https://cdn.frankerfacez.com/emote/100002/1',
  animated: false
}
const TWITCH_KAPPA: Favourite = {
  kind: 'emote',
  code: 'oakKappa',
  provider: 'twitch',
  url: 'https://static-cdn.jtvnw.net/emoticons/v2/emotesv2_0a0a0a0a0a0a0a0a/default/dark/1.0',
  animated: false
}
const ALL_ON: EmoteProviderSettings = { sevenTv: true, bttv: true, ffz: true }

function emote(overrides: Partial<ChannelEmote> & { code: string }): ChannelEmote {
  return {
    url: `https://cdn.frankerfacez.com/emote/100001/1`,
    provider: 'ffz',
    animated: false,
    origin: 'channel',
    source: 'twitch:41000001',
    ...overrides
  }
}

describe('favouriteKey', () => {
  it('keys an emoji by its native string and an emote by its code alone', () => {
    expect(favouriteKey(WAVE)).toBe('emoji:👋')
    expect(favouriteKey(MOSS_HOP)).toBe('emote:mossHop')
    expect(favouriteKey({ ...MOSS_HOP, provider: 'ffz', url: 'https://x.example/1' })).toBe(
      'emote:mossHop'
    )
  })

  it('never confuses an emoji with an emote whose code is the same text', () => {
    expect(favouriteKey({ kind: 'emoji', native: 'x' })).not.toBe(
      favouriteKey({ ...MOSS_HOP, code: 'x' })
    )
  })
})

describe('toggleFavourite', () => {
  it('stars an emote and an emoji by appending them in the order starred', () => {
    const once = toggleFavourite([], MOSS_HOP)
    expect(once).toEqual([MOSS_HOP])
    expect(toggleFavourite(once, WAVE)).toEqual([MOSS_HOP, WAVE])
  })

  it('unstars an emote and an emoji, keeping the others in order', () => {
    const list = [WAVE, MOSS_HOP, HEART, FERN_WAVE]
    expect(toggleFavourite(list, { ...MOSS_HOP })).toEqual([WAVE, HEART, FERN_WAVE])
    expect(toggleFavourite(list, { kind: 'emoji', native: '👋' })).toEqual([
      MOSS_HOP,
      HEART,
      FERN_WAVE
    ])
  })

  it('never holds a key twice: the same code from another provider unstars it', () => {
    const otherProvider: Favourite = { ...MOSS_HOP, provider: 'bttv', url: FERN_WAVE.url }
    expect(toggleFavourite([MOSS_HOP, WAVE], otherProvider)).toEqual([WAVE])
    // A list that somehow holds the key twice loses both, rather than keeping one behind.
    expect(toggleFavourite([MOSS_HOP, WAVE, otherProvider], MOSS_HOP)).toEqual([WAVE])
  })

  it('refuses an add at the cap and leaves the list unchanged, but still unstars', () => {
    const full: Favourite[] = Array.from({ length: MAX_FAVOURITES }, (_, index) => ({
      ...FERN_WAVE,
      code: `fern${index}`
    }))
    expect(toggleFavourite(full, MOSS_HOP)).toEqual(full)
    expect(toggleFavourite(full, WAVE)).toEqual(full)
    const unstarred = toggleFavourite(full, { ...FERN_WAVE, code: 'fern7' })
    expect(unstarred).toHaveLength(MAX_FAVOURITES - 1)
    expect(unstarred.some((item) => item.kind === 'emote' && item.code === 'fern7')).toBe(false)
    // One below the cap an add still goes through.
    expect(toggleFavourite(full.slice(1), MOSS_HOP)).toHaveLength(MAX_FAVOURITES)
  })

  it('leaves the list it was given unchanged', () => {
    const list: readonly Favourite[] = Object.freeze([WAVE, MOSS_HOP])
    expect(toggleFavourite(list, WAVE)).toEqual([MOSS_HOP])
    expect(toggleFavourite(list, HEART)).toEqual([WAVE, MOSS_HOP, HEART])
    expect(list).toEqual([WAVE, MOSS_HOP])
  })
})

describe('resolveFavourites', () => {
  it('marks a code the column has from another provider available, with the column emote', () => {
    const columnHop = emote({ code: 'mossHop', provider: 'ffz', origin: 'linked' })
    const tiles = resolveFavourites([MOSS_HOP], [emote({ code: 'other' }), columnHop], ALL_ON)
    expect(tiles).toEqual([{ kind: 'emote', code: 'mossHop', available: true, emote: columnHop }])
  })

  it('marks a code the column lacks unavailable, with the snapshot it was starred with', () => {
    const tiles = resolveFavourites([FERN_WAVE], [emote({ code: 'mossHop' })], ALL_ON)
    expect(tiles).toEqual([
      { kind: 'emote', code: 'fernWave', available: false, snapshot: FERN_WAVE, showImage: true }
    ])
  })

  it('matches codes exactly, not by case or prefix', () => {
    const tiles = resolveFavourites(
      [MOSS_HOP],
      [emote({ code: 'mosshop' }), emote({ code: 'mossHopper' })],
      ALL_ON
    )
    expect(tiles).toEqual([
      { kind: 'emote', code: 'mossHop', available: false, snapshot: MOSS_HOP, showImage: true }
    ])
  })

  it('shows emoji whatever the column holds, by their stored native string', () => {
    expect(resolveFavourites([WAVE, HEART], [], ALL_ON)).toEqual([
      { kind: 'emoji', native: '👋' },
      { kind: 'emoji', native: '❤️' }
    ])
  })

  it('keeps the order starred, not the order of the column emotes', () => {
    const hop = emote({ code: 'mossHop' })
    const wave = emote({ code: 'fernWave', provider: 'bttv' })
    const tiles = resolveFavourites([FERN_WAVE, WAVE, MOSS_HOP], [hop, wave], ALL_ON)
    expect(tiles.map((tile) => (tile.kind === 'emoji' ? tile.native : tile.code))).toEqual([
      'fernWave',
      '👋',
      'mossHop'
    ])
    expect(tiles.every((tile) => tile.kind === 'emoji' || tile.available)).toBe(true)
  })

  it('gives no tiles for no favourites', () => {
    expect(resolveFavourites([], [emote({ code: 'mossHop' })], ALL_ON)).toEqual([])
  })

  it('shows an unavailable favourite as text when its provider is switched off', () => {
    const sevenTvOff = { ...ALL_ON, sevenTv: false }
    expect(resolveFavourites([MOSS_HOP], [], sevenTvOff)).toEqual([
      { kind: 'emote', code: 'mossHop', available: false, snapshot: MOSS_HOP, showImage: false }
    ])
    const bttvOff = { ...ALL_ON, bttv: false }
    expect(resolveFavourites([FERN_WAVE], [], bttvOff)).toEqual([
      { kind: 'emote', code: 'fernWave', available: false, snapshot: FERN_WAVE, showImage: false }
    ])
    const ffzOff = { ...ALL_ON, ffz: false }
    expect(resolveFavourites([BIRCH_NOD], [], ffzOff)).toEqual([
      { kind: 'emote', code: 'birchNod', available: false, snapshot: BIRCH_NOD, showImage: false }
    ])
  })

  it('keeps the image of a snapshot whose provider is on, or that has no switch', () => {
    const sevenTvOff = { ...ALL_ON, sevenTv: false }
    expect(resolveFavourites([MOSS_HOP], [], ALL_ON)).toEqual([
      { kind: 'emote', code: 'mossHop', available: false, snapshot: MOSS_HOP, showImage: true }
    ])
    expect(resolveFavourites([FERN_WAVE, TWITCH_KAPPA], [], sevenTvOff)).toEqual([
      { kind: 'emote', code: 'fernWave', available: false, snapshot: FERN_WAVE, showImage: true },
      {
        kind: 'emote',
        code: 'oakKappa',
        available: false,
        snapshot: TWITCH_KAPPA,
        showImage: true
      }
    ])
    const allOff = { sevenTv: false, bttv: false, ffz: false }
    expect(resolveFavourites([TWITCH_KAPPA], [], allOff)).toEqual([
      { kind: 'emote', code: 'oakKappa', available: false, snapshot: TWITCH_KAPPA, showImage: true }
    ])
  })

  it('leaves an available favourite to a column emote whose provider has no switch', () => {
    const columnHop = emote({ code: 'mossHop', provider: 'twitch' })
    const allOff = { sevenTv: false, bttv: false, ffz: false }
    expect(resolveFavourites([MOSS_HOP], [columnHop], allOff)).toEqual([
      { kind: 'emote', code: 'mossHop', available: true, emote: columnHop }
    ])
  })

  it('shows a favourite as text, not from a stale catalogue, when its provider is off', () => {
    const staleHop = emote({ code: 'mossHop', provider: '7tv', url: MOSS_HOP.url })
    const staleWave = emote({ code: 'fernWave', provider: 'bttv', url: FERN_WAVE.url })
    const staleNod = emote({ code: 'birchNod', provider: 'ffz', url: BIRCH_NOD.url })
    const stale = [staleHop, staleWave, staleNod]
    const allOff = { sevenTv: false, bttv: false, ffz: false }
    expect(resolveFavourites([MOSS_HOP, FERN_WAVE, BIRCH_NOD], stale, allOff)).toEqual([
      { kind: 'emote', code: 'mossHop', available: false, snapshot: MOSS_HOP, showImage: false },
      { kind: 'emote', code: 'fernWave', available: false, snapshot: FERN_WAVE, showImage: false },
      { kind: 'emote', code: 'birchNod', available: false, snapshot: BIRCH_NOD, showImage: false }
    ])
  })

  it('switches off only the provider that is off, leaving the others available', () => {
    const staleHop = emote({ code: 'mossHop', provider: '7tv', url: MOSS_HOP.url })
    const columnWave = emote({ code: 'fernWave', provider: 'bttv', url: FERN_WAVE.url })
    const sevenTvOff = { ...ALL_ON, sevenTv: false }
    expect(resolveFavourites([MOSS_HOP, FERN_WAVE], [staleHop, columnWave], sevenTvOff)).toEqual([
      { kind: 'emote', code: 'mossHop', available: false, snapshot: MOSS_HOP, showImage: false },
      { kind: 'emote', code: 'fernWave', available: true, emote: columnWave }
    ])
  })

  it('keeps a favourite available through an enabled provider serving the same code', () => {
    const staleHop = emote({ code: 'mossHop', provider: '7tv', url: MOSS_HOP.url })
    const ffzHop = emote({ code: 'mossHop', provider: 'ffz' })
    const sevenTvOff = { ...ALL_ON, sevenTv: false }
    // The disabled provider's emote comes first in the catalogue; the enabled one still serves.
    expect(resolveFavourites([MOSS_HOP], [staleHop, ffzHop], sevenTvOff)).toEqual([
      { kind: 'emote', code: 'mossHop', available: true, emote: ffzHop }
    ])
    // With every provider on, the first emote with the code serves, as before.
    expect(resolveFavourites([MOSS_HOP], [staleHop, ffzHop], ALL_ON)).toEqual([
      { kind: 'emote', code: 'mossHop', available: true, emote: staleHop }
    ])
  })

  it('gives an unavailable tile the snapshot image when only its own provider is on', () => {
    const staleWave = emote({ code: 'fernWave', provider: '7tv' })
    const sevenTvOff = { ...ALL_ON, sevenTv: false }
    expect(resolveFavourites([FERN_WAVE], [staleWave], sevenTvOff)).toEqual([
      { kind: 'emote', code: 'fernWave', available: false, snapshot: FERN_WAVE, showImage: true }
    ])
  })
})

describe('toggleHiddenSet', () => {
  const MOSS = 'twitch:41000001'
  const MOSS_YOUTUBE = 'youtube:UCmossflowerAAAAAAAAAAAA'
  const FERN = 'twitch:41000002'
  const OWN: HiddenSevenTvSet = { channel: MOSS, source: MOSS }
  const LINKED: HiddenSevenTvSet = { channel: MOSS, source: MOSS_YOUTUBE }
  // The signed-in account's own set, hidden in Moss's channel.
  const ACCOUNT: HiddenSevenTvSet = { channel: MOSS, source: 'twitch:41000003' }

  it('appends an entry the list does not hold, after the others and unsorted', () => {
    expect(toggleHiddenSet([], [OWN])).toEqual([OWN])
    // Sorted by source this list would start with OWN; the toggle leaves the order it was given.
    expect(toggleHiddenSet([ACCOUNT, OWN], [LINKED])).toEqual([ACCOUNT, OWN, LINKED])
  })

  it('removes an entry the list holds, keeping the others in order', () => {
    expect(toggleHiddenSet([ACCOUNT, OWN, LINKED], [{ ...OWN }])).toEqual([ACCOUNT, LINKED])
    expect(toggleHiddenSet([OWN], [{ ...OWN }])).toEqual([])
  })

  it('removes every entry named together, in one go, keeping the others in order', () => {
    const elsewhere: HiddenSevenTvSet = { channel: FERN, source: MOSS }
    expect(toggleHiddenSet([ACCOUNT, OWN, elsewhere, LINKED], [LINKED, { ...OWN }])).toEqual([
      ACCOUNT,
      elsewhere
    ])
    expect(toggleHiddenSet([OWN, LINKED], [OWN, LINKED])).toEqual([])
  })

  it('removes the named entries the list holds, and adds none, when it holds only some', () => {
    expect(toggleHiddenSet([ACCOUNT, LINKED], [OWN, LINKED])).toEqual([ACCOUNT])
  })

  it('never holds an entry twice: a second toggle takes it out again', () => {
    const once = toggleHiddenSet([LINKED], [OWN])
    expect(once).toEqual([LINKED, OWN])
    expect(toggleHiddenSet(once, [{ ...OWN }])).toEqual([LINKED])
    // A list that somehow holds the pair twice loses both, rather than keeping one behind.
    expect(toggleHiddenSet([OWN, LINKED, { ...OWN }], [OWN])).toEqual([LINKED])
  })

  it('tells entries apart by both channel and source', () => {
    const sameSourceElsewhere: HiddenSevenTvSet = { channel: FERN, source: MOSS }
    const sameChannelOtherSource: HiddenSevenTvSet = { channel: MOSS, source: FERN }
    const list = [sameSourceElsewhere, sameChannelOtherSource]
    expect(toggleHiddenSet(list, [OWN])).toEqual([sameSourceElsewhere, sameChannelOtherSource, OWN])
  })

  it('leaves the lists it was given unchanged', () => {
    const list: readonly HiddenSevenTvSet[] = Object.freeze([OWN, LINKED])
    const named: readonly HiddenSevenTvSet[] = Object.freeze([OWN, LINKED])
    expect(toggleHiddenSet(list, [OWN])).toEqual([LINKED])
    expect(toggleHiddenSet(list, [ACCOUNT])).toEqual([OWN, LINKED, ACCOUNT])
    expect(toggleHiddenSet(list, named)).toEqual([])
    expect(list).toEqual([OWN, LINKED])
    expect(named).toEqual([OWN, LINKED])
  })
})
