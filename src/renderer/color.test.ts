import { describe, expect, it } from 'vitest'
import { contrastRatio, mixedLuminance, readableOn, relativeLuminance } from '@renderer/color'
import { buildOrigins } from '@renderer/monitor'
import {
  authorNameColor,
  NAME_MIN_CONTRAST,
  NAME_SURFACE_LUMINANCE,
  nameColor,
  readableNameColor,
  THEME_PALETTES,
  type ThemeKey
} from '@renderer/theme'

const THEMES: ThemeKey[] = ['ice', 'midnight']

function rgbOf(hex: string): [number, number, number] {
  const value = parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

/** Contrast of a `#rrggbb` colour against a theme's brightest name surface. */
function contrastOn(hex: string, theme: ThemeKey): number {
  return contrastRatio(relativeLuminance(rgbOf(hex)), NAME_SURFACE_LUMINANCE[theme])
}

/** Hue angle in degrees of an sRGB colour (HSV hue — enough to tell blue from purple or cyan). */
function hueOf(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((channel) => channel / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const delta = max - Math.min(r, g, b)
  if (delta === 0) {
    return 0
  }
  const sector =
    max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
  return (sector * 60 + 360) % 360
}

describe('contrast maths', () => {
  it('matches the WCAG reference points', () => {
    expect(relativeLuminance([0, 0, 0])).toBe(0)
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 10)
    expect(contrastRatio(1, 0)).toBeCloseTo(21, 10)
    expect(contrastRatio(0, 1)).toBeCloseTo(21, 10)
  })

  it('targets the brighter plain surface of each theme (the modal background)', () => {
    expect(NAME_SURFACE_LUMINANCE.ice).toBeCloseTo(relativeLuminance(rgbOf('#2a313d')), 12)
    expect(NAME_SURFACE_LUMINANCE.midnight).toBeCloseTo(relativeLuminance(rgbOf('#0e131c')), 12)
  })
})

describe('readableNameColor', () => {
  for (const theme of THEMES) {
    describe(theme, () => {
      it('lifts pure deep blue to a readable blue', () => {
        expect(contrastOn('#0000ff', theme)).toBeLessThan(NAME_MIN_CONTRAST)
        const fixed = readableNameColor('#0000FF', theme)
        expect(fixed).toMatch(/^#[0-9a-f]{6}$/)
        expect(contrastOn(fixed ?? '', theme)).toBeGreaterThanOrEqual(NAME_MIN_CONTRAST)
        // Still blue: hue within 25° of the original, not washed to grey or white.
        expect(Math.abs(hueOf(fixed ?? '') - hueOf('#0000ff'))).toBeLessThan(25)
        expect(fixed).not.toBe('#ffffff')
      })

      it('accepts the 3-digit form the same as the 6-digit one', () => {
        expect(readableNameColor('#00f', theme)).toBe(readableNameColor('#0000ff', theme))
      })

      it('sends black and dark greys to the palette instead of one shared grey', () => {
        expect(readableNameColor('#000000', theme)).toBeUndefined()
        expect(readableNameColor('#1e1e1e', theme)).toBeUndefined()
      })

      it('keeps a colour that already reads unchanged', () => {
        expect(readableNameColor('#ff7f50', theme)).toBe('#ff7f50')
        expect(readableNameColor('#FF7F50', theme)).toBe('#ff7f50')
      })

      it('makes every dark saturated colour readable without collapsing distinct hues', () => {
        const dark = ['#8b0000', '#006400', '#4b0082', '#000080', '#800080', '#5c3a00']
        const fixed = dark.map((hex) => readableNameColor(hex, theme))
        for (const hex of fixed) {
          expect(contrastOn(hex ?? '', theme)).toBeGreaterThanOrEqual(NAME_MIN_CONTRAST)
        }
        expect(new Set(fixed).size).toBe(dark.length)
      })

      it('refuses anything that is not a hex colour', () => {
        for (const bad of ['', 'blue', '#12345', '#ggg', 'rgb(0,0,255)', '#0000ff00']) {
          expect(readableNameColor(bad, theme)).toBeUndefined()
        }
      })

      it('keeps every fallback palette colour readable as it is', () => {
        for (const hex of THEME_PALETTES[theme]) {
          expect(contrastOn(hex, theme)).toBeGreaterThanOrEqual(NAME_MIN_CONTRAST)
        }
      })
    })
  }

  it('answers per theme, not from the other theme’s cache', () => {
    const ice = readableNameColor('#2a2a9a', 'ice')
    const midnight = readableNameColor('#2a2a9a', 'midnight')
    expect(contrastOn(ice ?? '', 'ice')).toBeGreaterThanOrEqual(NAME_MIN_CONTRAST)
    expect(contrastOn(midnight ?? '', 'midnight')).toBeGreaterThanOrEqual(NAME_MIN_CONTRAST)
  })
})

describe('readableOn', () => {
  it('reaches the requested ratio on a given surface', () => {
    const surface = relativeLuminance([40, 40, 40])
    const fixed = readableOn('#330066', surface, 7)
    expect(
      contrastRatio(relativeLuminance(rgbOf(fixed ?? '#000000')), surface)
    ).toBeGreaterThanOrEqual(7)
  })
})

describe('authorNameColor', () => {
  const palette = THEME_PALETTES.ice

  it('uses the palette colour when the platform gives none (YouTube)', () => {
    expect(authorNameColor({}, 'someviewer', 'ice', palette)).toBe(nameColor('someviewer', palette))
  })

  it('gives black-named chatters their own distinct palette colours', () => {
    const names = ['alpha_one', 'bravo_two', 'charlie_3', 'delta4', 'echo_five', 'fox_six']
    const colours = names.map((name) => authorNameColor({ color: '#000000' }, name, 'ice', palette))
    expect(colours).toEqual(names.map((name) => nameColor(name, palette)))
    expect(new Set(colours).size).toBeGreaterThan(1)
  })

  it('uses the corrected platform colour when there is one', () => {
    expect(authorNameColor({ color: '#0000FF' }, 'x', 'ice', palette)).toBe(
      readableNameColor('#0000FF', 'ice')
    )
  })
})

// The stylesheet as text, read from disk: the test runner blanks every CSS import, and the
// renderer's type-check has no Node typings, hence the module name held in a variable.
const NODE_FS = 'node:fs'
const { readFileSync } = (await import(/* @vite-ignore */ NODE_FS)) as {
  readFileSync(path: URL, encoding: 'utf8'): string
}
const css = readFileSync(new URL('styles.css', import.meta.url), 'utf8')

/** A theme's custom properties as styles.css declares them (`--name: #rrggbb`). */
function themeColours(theme: ThemeKey): Record<string, string> {
  const block = new RegExp(`\\.pc-app\\.theme-${theme} \\{([^}]*)\\}`, 'u').exec(css)?.[1]
  if (block === undefined) {
    throw new Error(`styles.css has no theme-${theme} block`)
  }
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/giu)].map((match) => [match[1], match[2]])
  )
}

function ratio(foreground: string, background: string): number {
  return contrastRatio(relativeLuminance(rgbOf(foreground)), relativeLuminance(rgbOf(background)))
}

// A marker on a card (Super Chat, membership, sub, bits, held) is backed by an opaque `--bg` chip
// (`.pc-card-tags > *` in styles.css), so its contrast doesn't depend on the card's own colour.
describe('markers on cards', () => {
  const MARKER_TEXT = { flag: 'err', hidden: 'err', note: 'warn', monitored: 'ok', first: 'warn' }

  for (const theme of THEMES) {
    it(`reads every marker’s text at 4.5:1 or better on its backing (${theme})`, () => {
      const colours = themeColours(theme)
      const backing = colours['bg']
      expect(backing).toMatch(/^#[0-9a-f]{6}$/iu)
      for (const [marker, variable] of Object.entries(MARKER_TEXT)) {
        const text = colours[variable]
        expect(text, `${marker} text colour`).toBeDefined()
        expect(ratio(text ?? '', backing ?? ''), `${marker} on --bg`).toBeGreaterThanOrEqual(4.5)
      }
    })

    it(`reads every origin colour at 4.5:1 or better, at rest and hovered (${theme})`, () => {
      const colours = themeColours(theme)
      const members = Array.from({ length: 8 }, (_, index) => ({
        id: `twitch:chan${index}`,
        label: `chan${index}`
      }))
      const origins = [...buildOrigins(members as never).values()].map((origin) => origin.color)
      expect(new Set(origins).size).toBe(8)
      for (const origin of origins) {
        const shown = readableNameColor(origin, theme)
        expect(shown, `origin ${origin}`).toBeDefined()
        for (const backing of [colours['bg'], colours['bgElev']]) {
          expect(ratio(shown ?? '', backing ?? ''), `${origin}`).toBeGreaterThanOrEqual(4.5)
        }
      }
    })
  }

  /** Classes, attributes and pseudo-classes in a selector: its specificity (no ids are used). */
  const specificity = (selector: string): number =>
    (selector.match(/[.[]|(?<!:):(?!:)/gu) ?? []).length

  /**
   * The background a marker of class `marker` gets inside a card's marker group, as the cascade
   * decides it: among every rule that sets a background and can match it there (its own class
   * rule under any ancestor, or the group's rule for its children), the most specific, and of
   * equals the last in the file. `hover` adds the rules for the hovered marker.
   */
  function effectiveBackground(marker: string, hover = false): string | undefined {
    let winner: { value: string; weight: number } | undefined
    for (const rule of css.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      const value = /(?:^|;)\s*background(?:-color)?:\s*([^;]+);/u.exec(rule[2] ?? '')?.[1]
      for (const selector of (rule[1] ?? '').split(',').map((part) => part.trim())) {
        const target = selector.split(/[\s>+~]+/u).at(-1)
        const matches =
          target === `.${marker}` ||
          (hover && target === `.${marker}:hover`) ||
          selector === '.pc-card-tags > *'
        const weight = specificity(selector)
        if (value !== undefined && matches && weight >= (winner?.weight ?? 0)) {
          winner = { value: value.trim(), weight }
        }
      }
    }
    return winner?.value
  }

  const MARKERS = [
    'pc-origin',
    'pc-fm-tag',
    'pc-mon-tag',
    'pc-note-tag',
    'pc-flag-tag',
    'pc-del-tag'
  ]

  it('backs every marker on a card with opaque --bg, whatever its own rule says', () => {
    for (const marker of MARKERS) {
      expect(effectiveBackground(marker), marker).toBe('var(--bg)')
    }
    // Outside a card the origin pill's own rule still applies: that is the rule to beat.
    expect(css).toMatch(/\n\.pc-origin \{[^}]*background: transparent;/u)
  })

  it('keeps the backing opaque while a marker is hovered', () => {
    expect(effectiveBackground('pc-origin', true)).toBe('var(--bgElev)')
    for (const marker of MARKERS.slice(1)) {
      expect(effectiveBackground(marker, true), marker).toBe('var(--bg)')
    }
  })
})

describe('readableOn — limits', () => {
  it('answers undefined when even white can’t reach the ratio (a light surface)', () => {
    expect(readableOn('#336699', 0.25, 4.5)).toBeUndefined()
  })

  it('refuses a non-hex colour in mixedLuminance and clamps the amount', () => {
    expect(() => mixedLuminance('blue', 0.5, '#000000')).toThrow('hex')
    expect(mixedLuminance('#ffffff', 2, '#000000')).toBeCloseTo(1, 10)
    expect(mixedLuminance('#ffffff', -1, '#000000')).toBe(0)
  })
})
