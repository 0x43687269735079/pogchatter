/** When an account was created: somewhere in `[earliestMs, latestMs]` (equal when exact). */
export interface CreationWindow {
  earliestMs: number
  latestMs: number
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Each unit's shortest and longest length: months and years vary. */
const UNIT_MS: Record<string, readonly [number, number]> = {
  second: [SECOND, SECOND],
  minute: [MINUTE, MINUTE],
  hour: [HOUR, HOUR],
  day: [DAY, DAY],
  week: [7 * DAY, 7 * DAY],
  month: [28 * DAY, 31 * DAY],
  year: [365 * DAY, 366 * DAY]
}

/**
 * YouTube's relative "joined" text, as the moderator channel-activity panel words it ("Joined 15
 * years ago" in captures). Its relative times elsewhere share one grammar — `N <unit>s ago`, `1
 * <unit> ago` — so that grammar is accepted for every unit, and nothing else.
 */
const JOINED = /^Joined (\d{1,4}) (second|minute|hour|day|week|month|year)s? ago$/u

/**
 * The creation window a "Joined N <unit>s ago" text allows, as of `nowMs`; undefined for any other
 * wording (another language, "Joined today", a date), which must never be guessed at.
 *
 * Whether YouTube rounds down or to the nearest unit isn't observable, so the window covers both:
 * the age is at least (N − ½) short units and less than (N + 1) long units.
 *
 * Args:
 *   text: The panel's `channelCreateTime` text.
 *   nowMs: The time the text was read.
 */
export function parseJoinedText(text: string, nowMs: number): CreationWindow | undefined {
  const match = JOINED.exec(text.trim())
  const count = Number(match?.[1])
  const lengths = match?.[2] === undefined ? undefined : UNIT_MS[match[2]]
  if (lengths === undefined || !Number.isInteger(count)) {
    return undefined
  }
  const [shortest, longest] = lengths
  const minAge = Math.max(0, (count - 0.5) * shortest)
  const maxAge = (count + 1) * longest
  return { earliestMs: nowMs - maxAge, latestMs: nowMs - minAge }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * The outcome of asking a column for an author's join text: the text; no text for that author
 * (`no-text`); not signed in to YouTube (`logged-out`); the panel isn't answered in that column
 * (`unavailable`: the account doesn't moderate there); or the request failed or the column isn't
 * ready (`transient`).
 */
export type JoinedTextResult =
  | { kind: 'text'; text: string }
  | { kind: 'no-text' }
  | { kind: 'logged-out' }
  | { kind: 'unavailable' }
  | { kind: 'transient' }

/** What a moderator channel-activity panel says about an author's join date. */
export type PanelJoinedText =
  | { kind: 'text'; text: string }
  /** A panel, but no single join text in it (none, or two that disagree). */
  | { kind: 'no-text' }
  /** Not the moderator panel at all (what a non-moderator, or an error page, gets). */
  | { kind: 'no-panel' }

/**
 * The join text of a moderator channel-activity panel, read from where the captured panels hold it:
 * `content.engagementPanelSectionListRenderer.content.sectionListRenderer.contents[]` items of
 * `liveChatProfileIdentityViewModel.channelCreateTime.content`. Only that list is read (no search
 * of the whole response), and two different join texts in it are treated as none.
 */
export function readJoinedText(panel: unknown): PanelJoinedText {
  const contents = isObject(panel)
    ? ((
        (panel['content'] as Record<string, unknown> | undefined)?.[
          'engagementPanelSectionListRenderer'
        ] as Record<string, unknown> | undefined
      )?.['content'] as Record<string, unknown> | undefined)
    : undefined
  const list = (contents?.['sectionListRenderer'] as Record<string, unknown> | undefined)?.[
    'contents'
  ]
  if (!Array.isArray(list)) {
    return { kind: 'no-panel' }
  }
  const texts = new Set<string>()
  for (const item of list) {
    const identity = isObject(item) ? item['liveChatProfileIdentityViewModel'] : undefined
    const created = isObject(identity) ? identity['channelCreateTime'] : undefined
    const text = isObject(created) ? created['content'] : undefined
    if (typeof text === 'string' && text !== '') {
      texts.add(text)
    }
  }
  const [only] = texts
  return texts.size === 1 && only !== undefined ? { kind: 'text', text: only } : { kind: 'no-text' }
}

/**
 * Whether an account is certainly younger than `underDays` days: `younger` when its whole creation
 * window is under the threshold, `older` when the whole window is at or over it, `unsure` when the
 * window straddles it (an uncertain age never flags). A window that isn't one — reversed, or
 * created in the future — is `unsure` too.
 *
 * Args:
 *   created: When the account was created.
 *   underDays: The threshold in days (exclusive: exactly one day old is not under one day).
 *   nowMs: The time to measure the age at.
 */
export function ageVerdict(
  created: CreationWindow,
  underDays: number,
  nowMs: number
): 'younger' | 'older' | 'unsure' {
  if (created.earliestMs > created.latestMs || created.latestMs > nowMs) {
    return 'unsure'
  }
  const threshold = underDays * DAY
  if (nowMs - created.earliestMs < threshold) {
    return 'younger'
  }
  return nowMs - created.latestMs >= threshold ? 'older' : 'unsure'
}
