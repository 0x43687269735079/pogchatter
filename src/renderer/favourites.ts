import {
  type ChannelEmote,
  type EmoteProvider,
  type EmoteProviderSettings,
  type Favourite,
  type HiddenSevenTvSet,
  MAX_FAVOURITES
} from '@shared/model'

/**
 * One tile of the picker's Favourites tab, in the order the favourites were added. An unavailable
 * emote shows its snapshot image only while `showImage` is set, and its code otherwise.
 */
export type FavouriteTile =
  | { kind: 'emoji'; native: string }
  | { kind: 'emote'; code: string; available: true; emote: ChannelEmote }
  | {
      kind: 'emote'
      code: string
      available: false
      snapshot: Favourite & { kind: 'emote' }
      showImage: boolean
    }

/** Whether the settings let the app load images from `provider`; platform emotes have no switch. */
function providerEnabled(provider: EmoteProvider, providers: EmoteProviderSettings): boolean {
  switch (provider) {
    case '7tv':
      return providers.sevenTv
    case 'bttv':
      return providers.bttv
    case 'ffz':
      return providers.ffz
    case 'twitch':
    case 'youtube':
      return true
  }
}

/**
 * What makes two favourites the same: an emoji's native string or an emote's code (the settings
 * store keeps one favourite per key).
 */
export function favouriteKey(favourite: Favourite): string {
  return favourite.kind === 'emoji' ? `emoji:${favourite.native}` : `emote:${favourite.code}`
}

/**
 * Star a favourite, or unstar it: the list without anything of `favourite`'s key when it holds
 * one, otherwise with `favourite` appended. An add to a list already at {@link MAX_FAVOURITES} is
 * refused and gives the list back as it was. The input list is left unchanged.
 */
export function toggleFavourite(list: readonly Favourite[], favourite: Favourite): Favourite[] {
  const key = favouriteKey(favourite)
  const others = list.filter((item) => favouriteKey(item) !== key)
  if (others.length !== list.length) {
    return others
  }
  return list.length >= MAX_FAVOURITES ? [...list] : [...list, favourite]
}

/**
 * The Favourites tab's tiles, in list order. An emote favourite is available when the column has
 * an emote with its code from a provider `providers` has switched on, whichever provider that is,
 * and then shows that emote; a column emote from a provider switched off (a catalogue fetched
 * before the switch) never counts. Otherwise the favourite is unavailable and keeps the snapshot
 * it was starred with, whose image is shown only while the snapshot's provider is switched on.
 * Emoji are always available.
 */
export function resolveFavourites(
  list: readonly Favourite[],
  emotes: readonly ChannelEmote[],
  providers: EmoteProviderSettings
): FavouriteTile[] {
  const byCode = new Map<string, ChannelEmote>()
  for (const emote of emotes) {
    if (providerEnabled(emote.provider, providers) && !byCode.has(emote.code)) {
      byCode.set(emote.code, emote)
    }
  }
  return list.map((favourite): FavouriteTile => {
    if (favourite.kind === 'emoji') {
      return { kind: 'emoji', native: favourite.native }
    }
    const emote = byCode.get(favourite.code)
    if (emote !== undefined) {
      return { kind: 'emote', code: favourite.code, available: true, emote }
    }
    return {
      kind: 'emote',
      code: favourite.code,
      available: false,
      snapshot: favourite,
      showImage: providerEnabled(favourite.provider, providers)
    }
  })
}

/**
 * Hide a source's 7TV set in a channel, or show it again. `entries` are the ones its header names:
 * the one that hiding it stores, or every one that hides it now. The list without any of them when
 * it holds at least one, so one call shows a set that several entries hide; otherwise with them
 * appended. The input lists are left as they were, and so is the order of the other entries (the
 * settings store sorts what it saves).
 */
export function toggleHiddenSet(
  list: readonly HiddenSevenTvSet[],
  entries: readonly HiddenSevenTvSet[]
): HiddenSevenTvSet[] {
  const others = list.filter(
    (item) =>
      !entries.some((entry) => item.channel === entry.channel && item.source === entry.source)
  )
  return others.length === list.length ? [...list, ...entries] : others
}
