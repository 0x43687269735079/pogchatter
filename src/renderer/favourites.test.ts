import { describe, expect, it } from 'vitest'
import type { HiddenSevenTvSet } from '@shared/model'
import { toggleHiddenSet } from '@renderer/favourites'

describe('toggleHiddenSet', () => {
  const MOSS = 'twitch:41000001'
  const MOSS_YOUTUBE = 'youtube:UCmossflowerAAAAAAAAAAAA'
  const FERN = 'twitch:41000002'
  const OWN: HiddenSevenTvSet = { channel: MOSS, source: MOSS }
  const LINKED: HiddenSevenTvSet = { channel: MOSS, source: MOSS_YOUTUBE }
  const ACCOUNT: HiddenSevenTvSet = { channel: MOSS, source: 'user' }

  it('appends an entry the list does not hold, after the others and unsorted', () => {
    expect(toggleHiddenSet([], OWN)).toEqual([OWN])
    // Sorted by source this list would start with OWN; the toggle leaves the order it was given.
    expect(toggleHiddenSet([ACCOUNT, OWN], LINKED)).toEqual([ACCOUNT, OWN, LINKED])
  })

  it('removes an entry the list holds, keeping the others in order', () => {
    expect(toggleHiddenSet([ACCOUNT, OWN, LINKED], { ...OWN })).toEqual([ACCOUNT, LINKED])
    expect(toggleHiddenSet([OWN], { ...OWN })).toEqual([])
  })

  it('never holds an entry twice: a second toggle takes it out again', () => {
    const once = toggleHiddenSet([LINKED], OWN)
    expect(once).toEqual([LINKED, OWN])
    expect(toggleHiddenSet(once, { ...OWN })).toEqual([LINKED])
    // A list that somehow holds the pair twice loses both, rather than keeping one behind.
    expect(toggleHiddenSet([OWN, LINKED, { ...OWN }], OWN)).toEqual([LINKED])
  })

  it('tells entries apart by both channel and source', () => {
    const sameSourceElsewhere: HiddenSevenTvSet = { channel: FERN, source: MOSS }
    const sameChannelOtherSource: HiddenSevenTvSet = { channel: MOSS, source: FERN }
    const list = [sameSourceElsewhere, sameChannelOtherSource]
    expect(toggleHiddenSet(list, OWN)).toEqual([sameSourceElsewhere, sameChannelOtherSource, OWN])
  })

  it('leaves the list it was given unchanged', () => {
    const list: readonly HiddenSevenTvSet[] = Object.freeze([OWN, LINKED])
    expect(toggleHiddenSet(list, OWN)).toEqual([LINKED])
    expect(toggleHiddenSet(list, ACCOUNT)).toEqual([OWN, LINKED, ACCOUNT])
    expect(list).toEqual([OWN, LINKED])
  })
})
