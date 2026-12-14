import type { Platform } from '@shared/model'

const ACCOUNT_ID: Record<Platform, RegExp> = {
  // Helix user ids are decimal digits.
  twitch: /^\d{1,20}$/u,
  // A YouTube channel id: "UC" and 22 URL-safe base64 characters.
  youtube: /^UC[\w-]{22}$/u
}

/**
 * Whether `id` has the platform's own account-id format — never a login, handle, display name or
 * a placeholder. A YouTube author without a channel id is keyed `name:<name>` (see
 * `authorNameKey`), which never has this format. Only such an id may key persistent per-account
 * data or an account lookup.
 *
 * The format says nothing about where the id came from: a Twitch id supplied by a third-party
 * history service has it too. Whether an id can be trusted is `verifyAuthorIdentity`'s answer.
 */
export function isAccountId(platform: Platform, id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID[platform].test(id)
}
