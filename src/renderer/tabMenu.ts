import { type ChannelInfo, type EmoteLinkMenu, MAX_EMOTE_LINKS } from '@shared/model'

/** The tab/header context menu while it is open. */
export interface OpenTabMenu {
  channel: ChannelInfo
  anchor: { x: number; y: number }
  /** Which opening of the menu this is; an answer fetched for another opening is discarded. */
  request: number
  /** What the column's emotes can be linked with once main has answered, or `'failed'`. */
  links?: EmoteLinkAnswer
}

/** Main's link answer for one opening of the menu, or `'failed'` when the request was rejected. */
export type EmoteLinkAnswer = EmoteLinkMenu | 'failed'

/** One emote-link item of the tab/header context menu. */
export interface EmoteLinkEntry {
  /** Unique among the entries (two channels can share a label). */
  id: string
  label: string
  disabled: boolean
  /** Why the entry is disabled. */
  hint?: string
  action?: 'link' | 'unlink'
  /** The scope key of the channel the entry links or unlinks. */
  scope?: string
}

// A disabled item never takes keyboard focus and its hint is only a tooltip, so each placeholder's
// label says its state.
const LINK_PENDING: EmoteLinkEntry = {
  id: 'link:pending',
  label: 'Link emotes: loading…',
  disabled: true
}

const LINK_NO_CHANNEL: EmoteLinkEntry = {
  id: 'link:no-channel',
  label: 'Link emotes: waiting for this channel',
  disabled: true,
  hint: 'Available once this column’s channel is known.'
}

const LINK_FAILED: EmoteLinkEntry = {
  id: 'link:failed',
  label: 'Link emotes: couldn’t load; reopen to retry',
  disabled: true,
  hint: 'The channels to link with could not be loaded. Reopen the menu to retry.'
}

const LINK_WAITING: EmoteLinkEntry = {
  id: 'link:waiting',
  label: 'Link emotes: waiting for other channels',
  disabled: true,
  hint: 'Open channels on the other platform are listed here once they are known.'
}

const LINK_CAP_HINT = `${MAX_EMOTE_LINKS} emote links already. Unlink one to link another.`

/**
 * The open menu with main's link answer for the opening `request`, or the menu as it was when it
 * has closed or been opened again since (for the same column or another).
 */
export function withLinkMenu(
  open: OpenTabMenu | undefined,
  request: number,
  links: EmoteLinkAnswer
): OpenTabMenu | undefined {
  if (open === undefined || open.request !== request) {
    return open
  }
  return { ...open, links }
}

/**
 * The menu's emote-link entries: an unlink entry per channel with a stored link, then a link entry
 * per unlinked one, each in main's order, then one disabled "waiting for other channels"
 * placeholder while columns on the other platform are unresolved. A stored link that also matches
 * by name gets a hint that the channels keep sharing emotes once it is removed; channels linked
 * only by name are not listed. One disabled placeholder stands in while the answer is pending,
 * when the request failed, or while the column's own channel is unresolved and the other platform
 * has open columns. Nothing is listed once answered when the other platform has no open column. At
 * `MAX_EMOTE_LINKS` stored links the link entries are disabled; unlinking always works.
 */
export function emoteLinkEntries(
  menu: EmoteLinkAnswer | undefined,
  linkCount: number
): EmoteLinkEntry[] {
  if (menu === undefined) {
    return [LINK_PENDING]
  }
  if (menu === 'failed') {
    return [LINK_FAILED]
  }
  if (menu.scope === undefined) {
    return menu.waiting > 0 ? [LINK_NO_CHANNEL] : []
  }
  const full = linkCount >= MAX_EMOTE_LINKS
  const unlinks = menu.targets
    .filter((target) => target.link === 'manual' || target.link === 'both')
    .map(
      (target): EmoteLinkEntry => ({
        id: `unlink:${target.scope}`,
        label: `Unlink emotes from ${target.label}`,
        disabled: false,
        ...(target.link === 'both'
          ? {
              hint: `Removes the saved link. ${target.label} still shares emotes with this channel by name.`
            }
          : {}),
        action: 'unlink',
        scope: target.scope
      })
    )
  const links = menu.targets
    .filter((target) => target.link === 'none')
    .map(
      (target): EmoteLinkEntry => ({
        id: `link:${target.scope}`,
        label: `Link emotes with ${target.label}`,
        disabled: full,
        ...(full ? { hint: LINK_CAP_HINT } : {}),
        action: 'link',
        scope: target.scope
      })
    )
  return [...unlinks, ...links, ...(menu.waiting > 0 ? [LINK_WAITING] : [])]
}

/** The tab/header context menu's single "add this streamer's other streams" item. */
export type StreamsTarget =
  | { label: string; target: string }
  | { label: string; target: undefined; reason: string }

const OTHER_STREAMS_LABEL = "Add this creator's other streams"

/**
 * What the tab/header context menu's "add this streamer's other streams" item resolves to for a
 * given column's channel.
 *
 * A Twitch chat always resolves — the login in its id is enough to fetch that channel's YouTube
 * rooms. A YouTube chat resolves once a stable creator identity is known: either the id already
 * names a handle, or main has since filled in `creatorId` for a column opened by video/channel id.
 * Until then there's nothing to add streams *for*, so the item is offered disabled with a reason.
 */
export function streamsTargetFor(channel: ChannelInfo): StreamsTarget {
  if (channel.platform === 'twitch') {
    const login = channel.id.slice('twitch:'.length)
    return { label: `Add @${login}'s YouTube streams`, target: login }
  }
  if (channel.id.startsWith('youtube:@')) {
    return { label: OTHER_STREAMS_LABEL, target: channel.id.slice('youtube:'.length) }
  }
  if (channel.creatorId !== undefined) {
    return { label: OTHER_STREAMS_LABEL, target: channel.creatorId }
  }
  return { label: OTHER_STREAMS_LABEL, target: undefined, reason: 'resolving…' }
}
