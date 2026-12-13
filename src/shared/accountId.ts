import type { Platform } from '@shared/model'

const ACCOUNT_ID: Record<Platform, RegExp> = {
  // Helix user ids are decimal digits.
  twitch: /^\d{1,20}$/u,
  // A YouTube channel id: "UC" and 22 URL-safe base64 characters.
  youtube: /^UC[\w-]{22}$/u
}

/**
 * Whether `id` is an account id in the platform's own format — never a login, handle, display
 * name or a placeholder such as "Unknown" (a YouTube author without a channel id falls back to
 * its name). Only such an id may key persistent per-account data or an account lookup.
 */
export function isAccountId(platform: Platform, id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID[platform].test(id)
}
