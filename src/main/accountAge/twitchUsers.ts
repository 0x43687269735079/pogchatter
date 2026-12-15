import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'

const HELIX_USERS = 'https://api.twitch.tv/helix/users'

/** What Helix said about one account it returned. */
export type TwitchUserAgeOutcome =
  | { kind: 'found'; createdAt: number }
  /** Returned, but its creation time can't be used: unreadable, in the future, or given twice. */
  | { kind: 'invalid-date' }

/**
 * Creation times of Twitch accounts by id, from Helix `GET /users` (up to 100 `id` parameters; the
 * answer is `{ data: [...] }` of user objects carrying `id` and `created_at`, an RFC 3339 time —
 * dev.twitch.tv/docs/api/reference/#get-users). An id missing from the result is an account Helix
 * didn't return (deleted, suspended): only an answer of that documented shape can say so.
 *
 * Throws when the request can't be made or fails, and when the answer isn't of that shape (no
 * `data` array, or an entry that isn't a user object with an id): such an answer says nothing
 * about any of the accounts. A user that wasn't asked for is left out and says nothing about the
 * ones that were, each of which is judged on its own entries. An account whose creation time
 * isn't in Helix's format or lies more than five minutes ahead, or that is listed twice with
 * different times, is `invalid-date`.
 *
 * Args:
 *   helix: Fetch with the signed-in user's token (see `TwitchAuthManager.helixFetch`).
 *   ids: At most 100 numeric user ids.
 *   options: `now` is the current time, which no creation time may be after; aborting `signal`
 *     cancels the request; `onUnexpected` is told, at most once per call and without any account
 *     data, that users were returned that weren't asked for.
 */
export async function twitchCreatedAt(
  helix: HelixFetch,
  ids: readonly string[],
  options: { now?: number; signal?: AbortSignal; onUnexpected?: (why: string) => void } = {}
): Promise<ReadonlyMap<string, TwitchUserAgeOutcome>> {
  const users = new Map<string, TwitchUserAgeOutcome>()
  if (ids.length === 0) {
    return users
  }
  if (ids.length > 100 || ids.some((id) => !/^\d{1,20}$/u.test(id))) {
    throw new Error('Helix users takes up to 100 numeric ids')
  }
  const query = ids.map((id) => `id=${id}`).join('&')
  const response = await helix(`${HELIX_USERS}?${query}`, options.signal)
  if (response === undefined) {
    throw new Error('Not signed in to Twitch')
  }
  if (!response.ok) {
    throw new Error(`Helix users answered HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  const data = isObject(body) ? body['data'] : undefined
  if (!Array.isArray(data)) {
    throw new TypeError('Helix users answered without a data array')
  }
  const asked = new Set(ids)
  const now = options.now ?? Date.now()
  let unrequested = 0
  for (const user of data as unknown[]) {
    const id = isObject(user) ? user['id'] : undefined
    if (!isObject(user) || typeof id !== 'string') {
      throw new TypeError('Helix users answered with an entry that is not a user')
    }
    if (!asked.has(id)) {
      unrequested += 1
      continue
    }
    const time = createdTime(user['created_at'], now)
    const outcome: TwitchUserAgeOutcome =
      time === undefined ? { kind: 'invalid-date' } : { kind: 'found', createdAt: time }
    const earlier = users.get(id)
    users.set(id, earlier === undefined || sameOutcome(earlier, outcome) ? outcome : INVALID_DATE)
  }
  if (unrequested > 0) {
    options.onUnexpected?.(`Helix users returned ${unrequested} user(s) that were not asked for`)
  }
  return users
}

const INVALID_DATE: TwitchUserAgeOutcome = { kind: 'invalid-date' }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether two entries for one account agree; an unusable time agrees with nothing. */
function sameOutcome(a: TwitchUserAgeOutcome, b: TwitchUserAgeOutcome): boolean {
  return a.kind === 'found' && b.kind === 'found' && a.createdAt === b.createdAt
}

/** Helix's `created_at`: RFC 3339 in UTC ("2019-03-04T05:06:07Z", fractions allowed). */
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u

/** How far a creation time may lie ahead of the local clock and still be read as "just now". */
const CLOCK_SKEW_MS = 5 * 60_000

/**
 * A creation time read strictly: Helix's documented format only (`Date.parse` alone accepts many
 * looser forms), and not in the future. A time slightly ahead is a local clock running behind
 * Twitch's on a brand-new account, read as created now; one further ahead is refused.
 */
function createdTime(value: unknown, now: number): number | undefined {
  if (typeof value !== 'string' || !RFC3339_UTC.test(value)) {
    return undefined
  }
  const time = Date.parse(value)
  // Date.parse rolls an impossible date over (30 February → 1 March); it must print back unchanged.
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    return undefined
  }
  if (time <= now) {
    return time
  }
  return time - now <= CLOCK_SKEW_MS ? now : undefined
}
