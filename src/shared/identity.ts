import type { Author, ChatMessage, Platform, UserProfile } from '@shared/model'
import { isAccountId } from '@shared/accountId'

/** The prefix of an author key built from a name because the platform sent no account id. */
const NAME_KEY_PREFIX = 'name:'

/**
 * The key a YouTube author without a channel id is grouped under. It can never pass for an account
 * id, whatever the name looks like.
 */
export function authorNameKey(name: string): string {
  return `${NAME_KEY_PREFIX}${name}`
}

/**
 * A stored author id in the form the normalizers write today. Earlier builds stored a YouTube
 * author without a channel id under the bare name; such an id becomes its `name:` key, so it still
 * matches that author's lines. Account ids, `name:` keys, an empty id and every Twitch id are
 * returned as they are.
 *
 * One-way: nothing turns a `name:` key back into a bare name, and the canonical id is what the
 * next save writes. Two legacy names can't be told from today's forms and are left as stored: a
 * bare name that itself starts with `name:`, and a bare name shaped like a channel id (`UC` and
 * 22 characters), which is taken for an account id. An entry stored under either stays removable.
 */
export function canonicalAuthorId(platform: Platform, id: string): string {
  if (
    platform !== 'youtube' ||
    id === '' ||
    id.startsWith(NAME_KEY_PREFIX) ||
    isAccountId(platform, id)
  ) {
    return id
  }
  return authorNameKey(id)
}

/**
 * A YouTube membership or gifted-membership card (new member, milestone, gift purchase, gift
 * redemption). It carries a real author and takes review markers and the user card like any line,
 * but it is an announcement, not chat: stats and automatic moderation leave it out by this test.
 */
export function isYouTubeMembershipCard(
  message: Pick<ChatMessage, 'platform' | 'highlight'>
): boolean {
  const kind = message.highlight?.kind
  return message.platform === 'youtube' && (kind === 'membership' || kind === 'membership_gift')
}

/** Why an author's account id can't be relied on. */
export type IdentityUnverifiedReason = 'backlog-only' | 'unconfirmed-account' | 'no-account-id'

export type IdentityVerification =
  | { verified: true }
  | { verified: false; reason: IdentityUnverifiedReason }

const UNVERIFIED_TEXT: Record<IdentityUnverifiedReason, string> = {
  'backlog-only': 'Seen only in chat history from a third party — wait for a live message',
  'unconfirmed-account':
    'This account’s name couldn’t be confirmed — open the profile or wait for a live message',
  'no-account-id': 'This chatter has no account id'
}

/** What to tell the moderator when something is off because of `verification`; else undefined. */
export function identityProblem(verification: IdentityVerification): string | undefined {
  return verification.verified ? undefined : UNVERIFIED_TEXT[verification.reason]
}

/**
 * Whether an author's account id can be trusted for something kept or looked up under it: a note,
 * monitoring, a search of the account's logged history.
 *
 * The id must be an account id in the platform's own format. A YouTube channel id comes from
 * YouTube itself and needs nothing more. A Twitch id also reaches us through a third-party history
 * service, so it must be vouched for: by a live message from that id under the same login, or by
 * the platform profile, looked up by that id, carrying the same login.
 *
 * Args:
 *   platform: The author's platform.
 *   author: The id and login the card was opened for.
 *   messages: The author's buffered messages in the chat the card opened from.
 *   profile: The platform profile fetched by `author.id`, when it has arrived.
 */
export function verifyAuthorIdentity(
  platform: Platform,
  author: Pick<Author, 'id' | 'name'>,
  messages: readonly ChatMessage[],
  profile: Pick<UserProfile, 'handle'> | undefined
): IdentityVerification {
  if (!isAccountId(platform, author.id)) {
    return { verified: false, reason: 'no-account-id' }
  }
  if (platform !== 'twitch') {
    return { verified: true }
  }
  const login = author.name.toLowerCase()
  const own = messages.filter((message) => message.author.id === author.id)
  const live = own.filter((message) => message.backlog !== true)
  if (
    live.some((message) => message.author.name.toLowerCase() === login) ||
    profile?.handle?.toLowerCase() === login
  ) {
    return { verified: true }
  }
  const historyOnly = own.length > 0 && live.length === 0
  return { verified: false, reason: historyOnly ? 'backlog-only' : 'unconfirmed-account' }
}

/** A Twitch sub, resub or gift card: built from a USERNOTICE, which is not a chat message. */
function isTwitchNoticeCard(message: ChatMessage): boolean {
  const kind = message.highlight?.kind
  return message.platform === 'twitch' && (kind === 'subscription' || kind === 'membership_gift')
}

/**
 * Whether a message may be offered as a reply target. Never a system line or our own local echo
 * (their ids were not issued by the platform) or a line a moderator removed. On Twitch, where a
 * reply names its parent by id, also never a sub or gift card, and a line from the third-party
 * history service only when its id is in `corroboratedIds`.
 *
 * This decides what the interface offers. The Twitch source makes its own check when it sends.
 *
 * Args:
 *   message: The candidate parent.
 *   corroboratedIds: Message ids received live in that chat.
 */
export function canReplyToMessage(
  message: ChatMessage,
  corroboratedIds: Pick<ReadonlySet<string>, 'has'>
): boolean {
  if (message.system === true || message.self === true || message.deleted === true) {
    return false
  }
  if (message.platform !== 'twitch') {
    return true
  }
  if (isTwitchNoticeCard(message)) {
    return false
  }
  return message.backlog !== true || corroboratedIds.has(message.id)
}

/** How many live message ids one chat remembers; the same bound as main's event admission. */
export const LIVE_IDS_PER_CHAT = 20_000

/**
 * The ids of messages received live in one chat, for telling a real reply parent from an id that
 * only a third party supplied. Bounded: past `capacity` the id added first is forgotten first, so
 * a very old line stops being a reply target rather than memory growing with the session.
 */
export class LiveMessageIds {
  readonly #capacity: number
  readonly #ids = new Set<string>()

  constructor(capacity: number = LIVE_IDS_PER_CHAT) {
    this.#capacity = capacity
  }

  add(id: string): void {
    this.#ids.add(id)
    while (this.#ids.size > this.#capacity) {
      const oldest = this.#ids.values().next()
      if (oldest.done === true) {
        return
      }
      this.#ids.delete(oldest.value)
    }
  }

  has(id: string): boolean {
    return this.#ids.has(id)
  }
}
