import { describe, expect, it } from 'vitest'
import { legacyStreamerKey, normaliseStreamerKey, streamerKeyOf } from '@shared/streamerKey'

describe('streamerKeyOf', () => {
  it('resolves one streamer to one key however the platform names them', () => {
    // The point of the key: a Twitch login, a YouTube channel with its creator name resolved, and
    // the same creator's handle all have to land on the same string, or the same person's donations
    // arrive as three different streamers.
    expect(streamerKeyOf('twitch', 'MossFlower')).toBe('mossflower')
    expect(streamerKeyOf('youtube', 'abc123', 'Moss Flower')).toBe('mossflower')
    expect(streamerKeyOf('youtube', '@MossFlower')).toBe('mossflower')
  })

  it('falls back to the target when the creator name is empty', () => {
    // A connector that hasn't resolved the creator yet passes '' rather than omitting it; treating
    // that as an identity would key every unresolved YouTube chat to the same empty string.
    expect(streamerKeyOf('youtube', 'abc123', '')).toBe('abc123')
    expect(streamerKeyOf('youtube', '@handle', '   ')).toBe('handle')
  })

  it('strips the punctuation and casing the two platforms disagree about', () => {
    expect(streamerKeyOf('youtube', 'vid', 'Moss-Flower!! 🎮')).toBe('mossflower')
    // Underscores survive: they are part of a Twitch login, not decoration.
    expect(streamerKeyOf('twitch', 'Some_One')).toBe('someone')
  })

  it('ignores a creator name on Twitch, where the login is already the identity', () => {
    expect(streamerKeyOf('twitch', 'MossFlower', 'Someone Else')).toBe('mossflower')
  })
})

describe('legacyStreamerKey', () => {
  it('derives the key from an id that names the streamer', () => {
    expect(legacyStreamerKey('twitch:Some_One')).toBe('someone')
    expect(legacyStreamerKey('youtube:@MossFlower')).toBe('mossflower')
  })

  it('keeps an id that names no streamer opaque', () => {
    // A video id says nothing about who the streamer is. Normalising it would strip the case and
    // punctuation that make it unique, so a pre-key donation keeps its channel id verbatim.
    expect(legacyStreamerKey('youtube:ddddddddddd')).toBe('youtube:ddddddddddd')
    expect(legacyStreamerKey('')).toBe('')
  })
})

describe('streamerKeyOf for names outside the Latin alphabet', () => {
  it('falls back to the creator channel id, never to the per-video target', () => {
    // A Japanese channel name normalises to nothing; the video id would split one creator per room.
    const creatorId = 'UCabc_DEF000000000000000'
    expect(streamerKeyOf('youtube', 'aaaaaaaaaaa', 'こんにちは', creatorId)).toBe(
      'ucabcdef000000000000000'
    )
    expect(streamerKeyOf('youtube', 'bbbbbbbbbbb', 'こんにちは', creatorId)).toBe(
      'ucabcdef000000000000000'
    )
  })

  it('still prefers a Latin name over the id', () => {
    expect(streamerKeyOf('youtube', 'aaaaaaaaaaa', 'Moss Flower', 'UCabc_DEF000000000000000')).toBe(
      'mossflower'
    )
  })
})

describe('streamerKeyOf across platforms', () => {
  it('matches a Twitch login with underscores to the same name spaced out on YouTube', () => {
    expect(streamerKeyOf('twitch', 'some_streamer')).toBe(
      streamerKeyOf('youtube', 'aaaaaaaaaaa', 'Some Streamer', 'UCabc0000000000000000000')
    )
  })
})

describe('normaliseStreamerKey', () => {
  it('brings a stored key with underscores up to date and leaves an opaque id alone', () => {
    expect(normaliseStreamerKey('some_one')).toBe('someone')
    expect(normaliseStreamerKey('someone')).toBe('someone')
    expect(normaliseStreamerKey('youtube:aaaaaaaaaaa')).toBe('youtube:aaaaaaaaaaa')
  })
})

describe('streamerKeyOf for a handle column', () => {
  it('keys a @handle column by the handle, not by whatever the creator calls themselves', () => {
    // The handle is the username a Twitch tab shares; the display name may be anything.
    expect(streamerKeyOf('youtube', '@some_streamer', 'Fernsong', 'UCabc0000000000000000000')).toBe(
      'somestreamer'
    )
    expect(streamerKeyOf('youtube', '@some_streamer')).toBe('somestreamer')
  })
})

describe('streamerKeyOf for a column opened by video', () => {
  it('keys by the resolved handle over the display name, so it meets the Twitch login', () => {
    expect(
      streamerKeyOf(
        'youtube',
        'aaaaaaaaaaa',
        'Tidal Fern ch. Reef Collective',
        'UCabc0000000000000000000',
        '@Tidal_Fern'
      )
    ).toBe('tidalfern')
    expect(
      streamerKeyOf(
        'youtube',
        'aaaaaaaaaaa',
        'Tidal Fern ch. Reef Collective',
        'UCabc0000000000000000000'
      )
    ).toBe('tidalfernchreefcollective')
  })
})
