import type { Author } from '@shared/model'
import { mixedLuminance, readableOn } from '@renderer/color'

export type ThemeKey = 'ice' | 'midnight'

/** Default theme (the design's primary palette). A switcher is deferred to a future settings panel. */
export const DEFAULT_THEME: ThemeKey = 'ice'

/** Per-theme deterministic username colour palette (from the design tokens). */
export const THEME_PALETTES: Record<ThemeKey, readonly string[]> = {
  ice: [
    '#88c0d0',
    '#8fbcbb',
    '#a3be8c',
    '#b48ead',
    '#ebcb8b',
    '#81a1c1',
    '#e89aa0',
    '#a0c4d8',
    '#bf94c4',
    '#9fc08a'
  ],
  midnight: [
    '#56c2d6',
    '#7ee0a8',
    '#b69cff',
    '#ff9e64',
    '#f2c66b',
    '#9ad06b',
    '#ff8a8a',
    '#79c0ff',
    '#e0a3ff',
    '#5ad1b0'
  ]
}

/** WCAG AA for normal-size text: the least contrast a chatter's name may have. */
export const NAME_MIN_CONTRAST = 4.5

/**
 * The plain backgrounds a name is drawn on, per theme (`--bg` and `--bgElev` in styles.css): the
 * chat columns and the modals. A name must reach {@link NAME_MIN_CONTRAST} on the brighter one. The
 * row tints (monitored, ping, flagged, deleted) are deliberately not targets: they lower every
 * name's contrast by design, the theme palettes included, and holding them to 4.5:1 would recolour
 * nearly every chatter. A corrected colour therefore loses no more on a tinted row than the palette.
 */
const NAME_SURFACES: Record<ThemeKey, readonly string[]> = {
  ice: ['#242933', '#2a313d'],
  midnight: ['#0b0e14', '#0e131c']
}

function brightestSurface(theme: ThemeKey): number {
  return Math.max(...NAME_SURFACES[theme].map((surface) => mixedLuminance(surface, 1, surface)))
}

/** Relative luminance each theme's names are checked against (see {@link NAME_SURFACES}). */
export const NAME_SURFACE_LUMINANCE: Record<ThemeKey, number> = {
  ice: brightestSurface('ice'),
  midnight: brightestSurface('midnight')
}

/** Corrected platform colours per theme, bounded (oldest dropped first); `null` = use the palette. */
const CACHE_LIMIT = 2000
const readableCache: Record<ThemeKey, Map<string, string | null>> = {
  ice: new Map(),
  midnight: new Map()
}

/** A platform name colour made readable in `theme`, or undefined when the palette should be used. */
export function readableNameColor(hex: string, theme: ThemeKey): string | undefined {
  const cache = readableCache[theme]
  const cached = cache.get(hex)
  if (cached !== undefined) {
    return cached ?? undefined
  }
  const result = readableOn(hex, NAME_SURFACE_LUMINANCE[theme], NAME_MIN_CONTRAST)
  cache.set(hex, result ?? null)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  return result
}

/**
 * The colour a chatter's name is drawn in: their platform colour (Twitch) made readable on this
 * theme's backgrounds, else — no colour, a malformed one, or a grey/black that fails — their
 * deterministic palette colour.
 */
export function authorNameColor(
  author: Pick<Author, 'color'>,
  name: string,
  theme: ThemeKey,
  palette: readonly string[]
): string {
  const readable = author.color === undefined ? undefined : readableNameColor(author.color, theme)
  return readable ?? nameColor(name, palette)
}

function hashStr(value: string): number {
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Deterministic username colour, hashed into the active theme palette (the fallback when the platform gives no colour). */
export function nameColor(name: string, palette: readonly string[]): string {
  return palette[hashStr(name) % palette.length] ?? palette[0] ?? '#d8dee9'
}

/** Deterministic mirrored 5×5 identicon cells, used as the avatar fallback. */
export function identiconCells(seed: string): Array<[number, number]> {
  const hash = hashStr(`${seed}#ava`)
  const cells: Array<[number, number]> = []
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((hash >> (y * 3 + x)) & 1) {
        cells.push([x, y])
        if (x < 2) {
          cells.push([4 - x, y])
        }
      }
    }
  }
  return cells
}
