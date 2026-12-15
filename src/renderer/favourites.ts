import type { HiddenSevenTvSet } from '@shared/model'

/**
 * Hide a source's 7TV set in a channel, or show it again: the list without `entry` when it holds
 * it, otherwise with `entry` appended. The input list is left as it was, and so is the order of
 * the other entries (the settings store sorts what it saves).
 */
export function toggleHiddenSet(
  list: readonly HiddenSevenTvSet[],
  entry: HiddenSevenTvSet
): HiddenSevenTvSet[] {
  const others = list.filter(
    (item) => item.channel !== entry.channel || item.source !== entry.source
  )
  return others.length === list.length ? [...list, entry] : others
}
