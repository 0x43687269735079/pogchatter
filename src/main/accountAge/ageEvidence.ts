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
 * The `channelCreateTime` text in a moderator channel-activity panel response
 * (`liveChatProfileIdentityViewModel.channelCreateTime.content`), wherever it sits in the panel;
 * undefined when the panel has none. The walk is bounded, so a hostile response can't recurse
 * without end.
 */
export function extractChannelCreateTime(panel: unknown): string | undefined {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: panel, depth: 0 }]
  let visited = 0
  while (stack.length > 0 && visited < 20_000) {
    const { node, depth } = stack.pop() ?? { node: undefined, depth: 0 }
    visited += 1
    if (!isObject(node) || depth > 24) {
      continue
    }
    const identity = node['liveChatProfileIdentityViewModel']
    const created = isObject(identity) ? identity['channelCreateTime'] : undefined
    const text = isObject(created) ? created['content'] : undefined
    if (typeof text === 'string' && text !== '') {
      return text
    }
    for (const child of Object.values(node)) {
      stack.push({ node: child, depth: depth + 1 })
    }
  }
  return undefined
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
