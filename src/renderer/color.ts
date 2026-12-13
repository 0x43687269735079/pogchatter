/**
 * Colour helpers: super-chat cards from the platform-provided colour, and readable chatter names
 * (WCAG contrast, with lightness adjusted in OKLCH so a corrected colour keeps its hue).
 */

type Rgb = [number, number, number]

/** `#rrggbb` or `#rgb` (the `#` optional) as 0–255 channels; undefined for anything else. */
function parseHex(hex: string): Rgb | undefined {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  const digits = match?.[1]
  if (digits === undefined) {
    return undefined
  }
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits
  const value = parseInt(full, 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function toHex(rgb: [number, number, number]): string {
  return `#${rgb
    .map((channel) =>
      Math.max(0, Math.min(255, Math.round(channel)))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}

/** Darken a hex colour toward black by `amount` (0–1) — used for the super-chat header band. */
export function darken(hex: string, amount: number): string {
  const rgb = parseHex(hex)
  if (rgb === undefined) {
    return hex
  }
  return toHex([rgb[0] * (1 - amount), rgb[1] * (1 - amount), rgb[2] * (1 - amount)])
}

/** Readable text colour (near-black or white) for a given background. */
export function contrastText(hex: string): string {
  const rgb = parseHex(hex)
  if (rgb === undefined) {
    return '#ffffff'
  }
  const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255
  return luminance > 0.55 ? '#161a20' : '#ffffff'
}

function toLinear(channel: number): number {
  const c = channel / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function fromLinear(value: number): number {
  const c = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055
  return c * 255
}

/** WCAG 2.x relative luminance of an sRGB colour (0 black … 1 white). */
export function relativeLuminance(rgb: readonly [number, number, number]): number {
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2])
}

/** WCAG contrast ratio between two relative luminances (1 … 21), order-independent. */
export function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/**
 * Relative luminance of `foreground` mixed `amount` (clamped to 0–1) over `background`, as CSS
 * color-mix does. Throws for a colour that isn't hex: callers pass theme constants, so a bad one is
 * a programming error, not something to paper over with black.
 */
export function mixedLuminance(foreground: string, amount: number, background: string): number {
  const fg = parseHex(foreground)
  const bg = parseHex(background)
  if (fg === undefined || bg === undefined) {
    throw new Error(`mixedLuminance needs hex colours, got ${foreground} and ${background}`)
  }
  const share = Math.min(1, Math.max(0, amount))
  const mix = fg.map((channel, i) => channel * share + (bg[i] ?? 0) * (1 - share))
  return relativeLuminance([mix[0] ?? 0, mix[1] ?? 0, mix[2] ?? 0])
}

interface Oklch {
  l: number
  c: number
  h: number
}

/** sRGB → OKLCH (Björn Ottosson's Oklab, in polar form). */
function toOklch(rgb: Rgb): Oklch {
  const [r, g, b] = [toLinear(rgb[0]), toLinear(rgb[1]), toLinear(rgb[2])]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { l: lightness, c: Math.hypot(a, bb), h: Math.atan2(bb, a) }
}

/** OKLCH → linear sRGB, unclamped (a channel outside 0–1 means out of gamut). */
function oklchToLinear({ l: lightness, c, h }: Oklch): Rgb {
  const a = c * Math.cos(h)
  const b = c * Math.sin(h)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ]
}

function inGamut(linear: Rgb): boolean {
  return linear.every((channel) => channel >= -1e-6 && channel <= 1 + 1e-6)
}

/** The colour at this lightness and hue with the most chroma (up to `c`) that sRGB can show. */
function gamutClamped(target: Oklch): Rgb {
  if (inGamut(oklchToLinear(target))) {
    return toSrgb(oklchToLinear(target))
  }
  let low = 0
  let high = target.c
  for (let step = 0; step < 16; step++) {
    const mid = (low + high) / 2
    if (inGamut(oklchToLinear({ ...target, c: mid }))) {
      low = mid
    } else {
      high = mid
    }
  }
  return toSrgb(oklchToLinear({ ...target, c: low }))
}

function toSrgb(linear: Rgb): Rgb {
  return [
    Math.round(Math.max(0, Math.min(255, fromLinear(linear[0])))),
    Math.round(Math.max(0, Math.min(255, fromLinear(linear[1])))),
    Math.round(Math.max(0, Math.min(255, fromLinear(linear[2]))))
  ]
}

/** Below this OKLCH chroma a colour reads as grey: lifting it would only make another grey. */
const ACHROMATIC_CHROMA = 0.03

/**
 * A chatter's colour made readable on a background of luminance `surface`: returned unchanged when
 * it already reaches `minRatio`, else lightened in OKLCH (same hue, as much of its chroma as sRGB
 * allows) to the least lightness that reaches it. Undefined when the input isn't a hex colour, or
 * when it fails and is a grey or black — lightening those would turn every such chatter the same
 * grey, so the caller gives them their distinct palette colour instead — and when even white can't
 * reach `minRatio` (a light surface): lightening only works on dark backgrounds.
 *
 * Args:
 *   hex: The platform colour (`#rrggbb` or `#rgb`).
 *   surface: Relative luminance of the brightest background the name is drawn on.
 *   minRatio: The contrast ratio to reach (WCAG AA for normal text is 4.5).
 */
export function readableOn(hex: string, surface: number, minRatio: number): string | undefined {
  const rgb = parseHex(hex)
  if (rgb === undefined) {
    return undefined
  }
  if (contrastRatio(relativeLuminance(rgb), surface) >= minRatio) {
    return toHex(rgb)
  }
  const start = toOklch(rgb)
  if (start.c < ACHROMATIC_CHROMA) {
    return undefined
  }
  // Lightness 1 is white, the best lightening can do; search for the least lightness that passes.
  let low = start.l
  let high = 1
  let best = gamutClamped({ ...start, l: high })
  if (contrastRatio(relativeLuminance(best), surface) < minRatio) {
    return undefined
  }
  for (let step = 0; step < 20; step++) {
    const mid = (low + high) / 2
    const candidate = gamutClamped({ ...start, l: mid })
    if (contrastRatio(relativeLuminance(candidate), surface) >= minRatio) {
      best = candidate
      high = mid
    } else {
      low = mid
    }
  }
  return toHex(best)
}
