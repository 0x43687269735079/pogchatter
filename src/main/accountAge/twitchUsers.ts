import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'

const HELIX_USERS = 'https://api.twitch.tv/helix/users'

/**
 * Creation times of Twitch accounts by id, from Helix `GET /users` (up to 100 `id` parameters;
 * each user object carries `id` and `created_at`, an RFC 3339 time — dev.twitch.tv/docs/api/
 * reference/#get-users). Accounts Helix doesn't return (deleted, suspended) are simply absent.
 * Throws when the request can't be made or fails, so the caller can tell that from "not found".
 * A creation time that isn't in Helix's format, or is in the future, leaves its account out.
 *
 * Args:
 *   helix: Fetch with the signed-in user's token (see `TwitchAuthManager.helixFetch`).
 *   ids: At most 100 numeric user ids.
 *   now: The current time, which no creation time may be after.
 */
export async function twitchCreatedAt(
  helix: HelixFetch,
  ids: readonly string[],
  now: number = Date.now()
): Promise<Array<{ id: string; createdAt: number }>> {
  if (ids.length === 0) {
    return []
  }
  if (ids.length > 100 || ids.some((id) => !/^\d{1,20}$/u.test(id))) {
    throw new Error('Helix users takes up to 100 numeric ids')
  }
  const query = ids.map((id) => `id=${id}`).join('&')
  const response = await helix(`${HELIX_USERS}?${query}`)
  if (response === undefined) {
    throw new Error('Not signed in to Twitch')
  }
  if (!response.ok) {
    throw new Error(`Helix users answered HTTP ${response.status}`)
  }
  const body = (await response.json()) as { data?: unknown }
  const users: Array<{ id: string; createdAt: number }> = []
  for (const user of Array.isArray(body.data) ? body.data : []) {
    const { id, created_at: createdAt } = (user ?? {}) as Record<string, unknown>
    const time = createdTime(createdAt, now)
    if (typeof id === 'string' && ids.includes(id) && time !== undefined) {
      users.push({ id, createdAt: time })
    }
  }
  return users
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
