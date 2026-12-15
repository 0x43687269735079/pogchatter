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
 * (`unavailable`: the account doesn't moderate there); the answer isn't the moderator panel or
 * contradicts itself (`unexpected-shape`: nothing can be concluded from it, about the author or
 * the column); the YouTube login changed while it was read (`identity-changed`: the answer was
 * withheld); or the request failed or the column isn't ready (`transient`).
 */
export type JoinedTextResult =
  | { kind: 'text'; text: string }
  | { kind: 'no-text' }
  | { kind: 'logged-out' }
  | { kind: 'unavailable' }
  | { kind: 'unexpected-shape' }
  | { kind: 'identity-changed' }
  | { kind: 'transient' }

/** What a moderator channel-activity panel says about an author's join date. */
export type PanelJoinedText =
  | { kind: 'text'; text: string }
  /** The moderator panel's identity section for the author, with no join text in it. */
  | { kind: 'no-text' }
  /**
   * Anything else: not the moderator panel (an error page, a changed layout), a panel without the
   * identity section, a join text that isn't text, or two join texts that differ.
   */
  | { kind: 'unexpected-shape' }

/** The text a view-model field holds (`{ content: "…" }`), when it holds one. */
function fieldText(field: unknown): string | undefined {
  const text = isObject(field) ? field['content'] : undefined
  return typeof text === 'string' && text !== '' ? text : undefined
}

/**
 * The join text of a moderator channel-activity panel, read from where the captured panels hold it:
 * `content.engagementPanelSectionListRenderer.content.sectionListRenderer.contents[]` items of
 * `liveChatProfileIdentityViewModel.channelCreateTime.content`. Only that list is read (no search
 * of the whole response).
 *
 * `no-text` says "this author has no join date", which is remembered for the account, so it is
 * given only on evidence: the list holds the author's identity section (recognised by its
 * `channelName`, which every captured one carries) and no section carries a `channelCreateTime`.
 * An empty list, a list without an identity section, a `channelCreateTime` that holds no text, or
 * two different join texts establish nothing and are `unexpected-shape`. No panel without a join
 * date has been captured: the `no-text` shape is the captured one less that field.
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
    return { kind: 'unexpected-shape' }
  }
  const texts = new Set<string>()
  let recognised = false
  for (const item of list as unknown[]) {
    const identity = isObject(item) ? item['liveChatProfileIdentityViewModel'] : undefined
    if (!isObject(identity)) {
      continue
    }
    recognised ||= fieldText(identity['channelName']) !== undefined
    if (!('channelCreateTime' in identity)) {
      continue
    }
    const text = fieldText(identity['channelCreateTime'])
    if (text === undefined) {
      return { kind: 'unexpected-shape' }
    }
    texts.add(text)
  }
  const [only] = texts
  if (only === undefined) {
    return recognised ? { kind: 'no-text' } : { kind: 'unexpected-shape' }
  }
  return texts.size === 1 ? { kind: 'text', text: only } : { kind: 'unexpected-shape' }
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
