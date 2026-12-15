import { describe, expect, it } from 'vitest'
import { type ChannelInfo, type EmoteLinkMenu, MAX_EMOTE_LINKS } from '@shared/model'
import {
  emoteLinkEntries,
  type OpenTabMenu,
  streamsTargetFor,
  withLinkMenu
} from '@renderer/tabMenu'

function channel(overrides: Partial<ChannelInfo>): ChannelInfo {
  return {
    id: 'twitch:some_login',
    platform: 'twitch',
    label: 'some_login',
    status: { state: 'connected' },
    streamerKey: 'some_login',
    ...overrides
  }
}

describe('streamsTargetFor', () => {
  it('resolves a Twitch column to its login', () => {
    const result = streamsTargetFor(channel({ id: 'twitch:some_login', platform: 'twitch' }))
    expect(result).toEqual({ label: "Add @some_login's YouTube streams", target: 'some_login' })
  })

  it('resolves a YouTube handle column to its handle', () => {
    const result = streamsTargetFor(
      channel({ id: 'youtube:@somehandle', platform: 'youtube', label: 'somehandle' })
    )
    expect(result).toEqual({
      label: "Add this creator's other streams",
      target: '@somehandle'
    })
  })

  it('resolves a YouTube video-id column with a resolved creatorId', () => {
    const result = streamsTargetFor(
      channel({
        id: 'youtube:aaaaaaaaaaa',
        platform: 'youtube',
        label: 'a video',
        creatorId: 'UCmadeup0000000000000000'
      })
    )
    expect(result).toEqual({
      label: "Add this creator's other streams",
      target: 'UCmadeup0000000000000000'
    })
  })

  it('offers a disabled reason for a YouTube video-id column with no creatorId yet', () => {
    const result = streamsTargetFor(
      channel({ id: 'youtube:aaaaaaaaaaa', platform: 'youtube', label: 'a video' })
    )
    expect(result).toEqual({
      label: "Add this creator's other streams",
      target: undefined,
      reason: 'resolving…'
    })
  })
})

const OWN = 'twitch:41000001'
const VODS = 'youtube:UCmossflowerVods00000000'
const CLIPS = 'youtube:UCmossflowerClips0000000'
const TWIN = 'youtube:UCmossflowerTwin00000000'

/** A resolved column's answer: one channel of each kind of link, in main's order. */
const RESOLVED: EmoteLinkMenu = {
  scope: OWN,
  targets: [
    { scope: CLIPS, label: 'Moss Clips (YouTube)', link: 'none' },
    { scope: TWIN, label: 'Moss (YouTube)', link: 'automatic' },
    { scope: VODS, label: 'Moss Vods (YouTube)', link: 'manual' }
  ],
  waiting: 0
}

const PENDING_ENTRY = {
  id: 'link:pending',
  label: 'Link emotes: loading…',
  disabled: true
}

const NO_CHANNEL_ENTRY = {
  id: 'link:no-channel',
  label: 'Link emotes: waiting for this channel',
  disabled: true,
  hint: 'Available once this column’s channel is known.'
}

const FAILED_ENTRY = {
  id: 'link:failed',
  label: 'Link emotes: couldn’t load; reopen to retry',
  disabled: true,
  hint: 'The channels to link with could not be loaded. Reopen the menu to retry.'
}

const WAITING_ENTRY = {
  id: 'link:waiting',
  label: 'Link emotes: waiting for other channels',
  disabled: true,
  hint: 'Open channels on the other platform are listed here once they are known.'
}

describe('emoteLinkEntries', () => {
  it('shows one disabled placeholder while the answer is pending', () => {
    expect(emoteLinkEntries(undefined, 0)).toEqual([PENDING_ENTRY])
  })

  it('says the links could not be loaded when the request failed, rather than resolving', () => {
    expect(emoteLinkEntries('failed', 0)).toEqual([FAILED_ENTRY])
  })

  it('says linking waits for the column’s own channel while the other platform has columns', () => {
    expect(emoteLinkEntries({ targets: [], waiting: 1 }, 1)).toEqual([NO_CHANNEL_ENTRY])
    expect(emoteLinkEntries({ targets: [], waiting: 3 }, 0)).toEqual([NO_CHANNEL_ENTRY])
  })

  it('lists nothing once answered when the other platform has no open column', () => {
    expect(emoteLinkEntries({ targets: [], waiting: 0 }, 0)).toEqual([])
    expect(emoteLinkEntries({ scope: OWN, targets: [], waiting: 0 }, 0)).toEqual([])
  })

  it('adds one waiting placeholder after the offered channels while others are unresolved', () => {
    expect(emoteLinkEntries({ ...RESOLVED, waiting: 2 }, 1)).toEqual([
      expect.objectContaining({ id: `unlink:${VODS}` }),
      expect.objectContaining({ id: `link:${CLIPS}` }),
      WAITING_ENTRY
    ])
    expect(emoteLinkEntries({ scope: OWN, targets: [], waiting: 1 }, 0)).toEqual([WAITING_ENTRY])
  })

  it('names each placeholder state in its visible label, since a disabled item never takes focus', () => {
    const placeholders = [
      emoteLinkEntries(undefined, 0),
      emoteLinkEntries('failed', 0),
      emoteLinkEntries({ targets: [], waiting: 1 }, 0),
      emoteLinkEntries({ scope: OWN, targets: [], waiting: 1 }, 0)
    ].map((entries) => entries.at(-1)?.label)
    expect(new Set(placeholders).size).toBe(placeholders.length)
    expect(placeholders).not.toContain(undefined)
  })

  it('offers unlink for manual links, then link for unlinked channels, and skips automatic ones', () => {
    expect(emoteLinkEntries(RESOLVED, 1)).toEqual([
      {
        id: `unlink:${VODS}`,
        label: 'Unlink emotes from Moss Vods (YouTube)',
        disabled: false,
        action: 'unlink',
        scope: VODS
      },
      {
        id: `link:${CLIPS}`,
        label: 'Link emotes with Moss Clips (YouTube)',
        disabled: false,
        action: 'link',
        scope: CLIPS
      }
    ])
  })

  it('offers unlink for a stored link that also matches by name, saying the sharing goes on', () => {
    const menu: EmoteLinkMenu = {
      scope: OWN,
      targets: [
        { scope: CLIPS, label: 'Moss Clips (YouTube)', link: 'none' },
        { scope: TWIN, label: 'Moss (YouTube)', link: 'both' },
        { scope: VODS, label: 'Moss Vods (YouTube)', link: 'manual' }
      ],
      waiting: 0
    }
    const unlinkTwin = {
      id: `unlink:${TWIN}`,
      label: 'Unlink emotes from Moss (YouTube)',
      disabled: false,
      hint: 'Removes the saved link. Moss (YouTube) still shares emotes with this channel by name.',
      action: 'unlink',
      scope: TWIN
    }
    expect(emoteLinkEntries(menu, 2)).toEqual([
      unlinkTwin,
      expect.objectContaining({ id: `unlink:${VODS}`, disabled: false }),
      expect.objectContaining({ id: `link:${CLIPS}`, disabled: false })
    ])
    // Still removable at the cap, which the stored pair counts toward.
    expect(emoteLinkEntries(menu, MAX_EMOTE_LINKS)[0]).toEqual(unlinkTwin)
  })

  it('keeps entries apart by scope when two channels share a label', () => {
    const entries = emoteLinkEntries(
      {
        scope: OWN,
        targets: [
          { scope: CLIPS, label: 'Moss', link: 'none' },
          { scope: VODS, label: 'Moss', link: 'none' }
        ],
        waiting: 0
      },
      0
    )
    expect(entries.map((entry) => entry.id)).toEqual([`link:${CLIPS}`, `link:${VODS}`])
  })

  it('disables linking at the cap, with a reason, and still allows unlinking', () => {
    const hint = `${MAX_EMOTE_LINKS} emote links already. Unlink one to link another.`
    const entries = emoteLinkEntries(RESOLVED, MAX_EMOTE_LINKS)
    expect(entries).toEqual([
      expect.objectContaining({ id: `unlink:${VODS}`, disabled: false }),
      expect.objectContaining({ id: `link:${CLIPS}`, disabled: true, hint })
    ])
    expect(entries[0]).not.toHaveProperty('hint')
  })

  it('allows linking one below the cap', () => {
    const entries = emoteLinkEntries(RESOLVED, MAX_EMOTE_LINKS - 1)
    expect(entries[1]).toEqual(expect.objectContaining({ id: `link:${CLIPS}`, disabled: false }))
    expect(entries[1]).not.toHaveProperty('hint')
  })
})

describe('withLinkMenu', () => {
  const moss = channel({ id: 'twitch:mossflower', label: 'mossflower' })
  const fern = channel({ id: 'twitch:fernglen', label: 'fernglen', streamerKey: 'fernglen' })

  function opened(target: ChannelInfo, request: number): OpenTabMenu {
    return { channel: target, anchor: { x: 10, y: 20 }, request }
  }

  it('applies the answer to the opening it was fetched for', () => {
    expect(withLinkMenu(opened(moss, 1), 1, RESOLVED)).toEqual({
      ...opened(moss, 1),
      links: RESOLVED
    })
  })

  it('discards an answer that arrives after the menu closed', () => {
    expect(withLinkMenu(undefined, 1, RESOLVED)).toBeUndefined()
  })

  it('discards a late answer after the menu was reopened for the same column', () => {
    const reopened = opened(moss, 2)
    expect(withLinkMenu(reopened, 1, RESOLVED)).toBe(reopened)
  })

  it('discards a late answer after the menu was reopened for another column', () => {
    const other = opened(fern, 2)
    expect(withLinkMenu(other, 1, RESOLVED)).toBe(other)
    // The reopened menu then takes its own answer.
    const answer: EmoteLinkMenu = { scope: 'twitch:41000002', targets: [], waiting: 0 }
    expect(withLinkMenu(other, 2, answer)?.links).toBe(answer)
  })

  it('records a failed request on its own opening only', () => {
    expect(withLinkMenu(opened(moss, 1), 1, 'failed')?.links).toBe('failed')
    const reopened = opened(moss, 2)
    expect(withLinkMenu(reopened, 1, 'failed')).toBe(reopened)
  })
})
