import { describe, expect, it } from 'vitest'
import { emoteLinkOf, linkedKeys, toggleEmoteLink } from '@shared/emoteLinks'
import type { EmoteLink } from '@shared/model'

const TWITCH_MOSS = 'twitch:40000001'
const TWITCH_FERN = 'twitch:40000002'
const YOUTUBE_MOSS = 'youtube:UCmossflowerAAAAAAAAAAAA'
// Sorts before YOUTUBE_MOSS by code unit ('Z' < 'm'), after it by localeCompare.
const YOUTUBE_ZED = 'youtube:UCZedAAAAAAAAAAAAAAAAAAA'

describe('emoteLinkOf', () => {
  it('puts the smaller key first in code-unit order, whichever comes first', () => {
    expect(emoteLinkOf(TWITCH_MOSS, YOUTUBE_MOSS)).toEqual({ a: TWITCH_MOSS, b: YOUTUBE_MOSS })
    expect(emoteLinkOf(YOUTUBE_MOSS, TWITCH_MOSS)).toEqual({ a: TWITCH_MOSS, b: YOUTUBE_MOSS })
    expect(emoteLinkOf(YOUTUBE_MOSS, YOUTUBE_ZED)).toEqual({ a: YOUTUBE_ZED, b: YOUTUBE_MOSS })
  })
})

describe('linkedKeys', () => {
  const links: EmoteLink[] = [
    { a: TWITCH_FERN, b: YOUTUBE_MOSS },
    { a: TWITCH_MOSS, b: YOUTUBE_MOSS },
    { a: TWITCH_MOSS, b: YOUTUBE_ZED }
  ]

  it('gives the other side of every link holding the key, on either side', () => {
    expect(linkedKeys(links, TWITCH_MOSS)).toEqual([YOUTUBE_MOSS, YOUTUBE_ZED])
    expect(linkedKeys(links, YOUTUBE_MOSS)).toEqual([TWITCH_FERN, TWITCH_MOSS])
  })

  it('gives nothing for a key no link holds, or for no links', () => {
    expect(linkedKeys(links, 'twitch:40000003')).toEqual([])
    expect(linkedKeys([], TWITCH_MOSS)).toEqual([])
  })
})

describe('toggleEmoteLink', () => {
  it('appends a missing link in key order, leaving the input as it was', () => {
    const links: EmoteLink[] = [{ a: TWITCH_MOSS, b: YOUTUBE_ZED }]
    const linked = toggleEmoteLink(links, YOUTUBE_MOSS, TWITCH_FERN)
    expect(linked).toEqual([
      { a: TWITCH_MOSS, b: YOUTUBE_ZED },
      { a: TWITCH_FERN, b: YOUTUBE_MOSS }
    ])
    expect(links).toEqual([{ a: TWITCH_MOSS, b: YOUTUBE_ZED }])
  })

  it('removes a held link named in either order, keeping the others in place', () => {
    const links: EmoteLink[] = [
      { a: TWITCH_MOSS, b: YOUTUBE_ZED },
      { a: TWITCH_FERN, b: YOUTUBE_MOSS },
      { a: TWITCH_MOSS, b: YOUTUBE_MOSS }
    ]
    const expected = [
      { a: TWITCH_MOSS, b: YOUTUBE_ZED },
      { a: TWITCH_MOSS, b: YOUTUBE_MOSS }
    ]
    expect(toggleEmoteLink(links, TWITCH_FERN, YOUTUBE_MOSS)).toEqual(expected)
    expect(toggleEmoteLink(links, YOUTUBE_MOSS, TWITCH_FERN)).toEqual(expected)
    expect(links).toHaveLength(3)
  })

  it('links and unlinks back to the list it started from', () => {
    const links: EmoteLink[] = [{ a: TWITCH_MOSS, b: YOUTUBE_ZED }]
    const linked = toggleEmoteLink(links, TWITCH_FERN, YOUTUBE_MOSS)
    expect(toggleEmoteLink(linked, YOUTUBE_MOSS, TWITCH_FERN)).toEqual(links)
  })
})
