/**
 * Normalized chat model shared between the main process and the renderer.
 *
 * Every platform connector (Twitch, YouTube, ...) maps its native payloads onto
 * these types so the UI never has to branch on the source platform.
 */
// Type-only both ways (donations.ts imports `Platform` from here), so the cycle is erased at
// compile time and never exists at runtime.
import type { Donation, DonationsSnapshot, RateTable } from '@shared/donations'
import type { ChatterStatsResult } from '@shared/chatterStats'
import type { UserHistoryProgress, UserHistoryResult, UserHistoryScope } from '@shared/userHistory'

export type Platform = 'twitch' | 'youtube'

export type EmoteProvider = Platform | '7tv' | 'bttv' | 'ffz'

export interface Badge {
  /** Stable badge key, e.g. `moderator`, `subscriber`, `member`. */
  type: string
  /** Human-readable label for tooltips/accessibility. */
  label: string
  imageUrl?: string
}

export interface AuthorRoles {
  broadcaster: boolean
  moderator: boolean
  /** Twitch staff, admin or global moderator (never auto-moderated). */
  staff?: boolean
  vip?: boolean
  /** Twitch subscriber. */
  subscriber?: boolean
  /** YouTube channel member. */
  member?: boolean
  verified?: boolean
}

export interface Author {
  id: string
  /** Login / handle. */
  name: string
  displayName: string
  /** Hex colour (e.g. `#7cf`), if the platform provides one. */
  color?: string
  /** Profile image URL, when the platform provides one. */
  avatarUrl?: string
  badges: Badge[]
  roles: AuthorRoles
}

export type Fragment =
  | {
      type: 'text'
      text: string
      /** Exempt from third-party emote tokenization (e.g. a cheer's bits amount stays a number). */
      verbatim?: boolean
    }
  | {
      type: 'emote'
      code: string
      url: string
      provider: EmoteProvider
      /** Overlay/zero-width emote stacked on the preceding emote. */
      zeroWidth?: boolean
      animated?: boolean
      /**
       * Set on an emote the emote engine matched from a word of text against its catalogues, and
       * on no other: an emote the platform tagged, a cheer's artwork and an emote rebuilt from the
       * chat log have none. Only a matched emote is resolved again when the catalogues change.
       */
      matched?: true
    }
  | { type: 'mention'; text: string; userId?: string }
  /** A hyperlink — rendered as a clickable link (used for Twitch GIFs). */
  /**
   * A Twitch chat GIF: `text` is the platform's placeholder ("[Name GIF by Author]"), shown when the
   * image can't be rendered; `url` is the image URL exactly as supplied and must be used unmodified.
   */
  | { type: 'gif'; text: string; url: string; id: string }

export type HighlightKind =
  | 'superchat'
  | 'supersticker'
  | 'bits'
  | 'membership'
  | 'membership_gift'
  | 'subscription'
  | 'first_message'

export interface Highlight {
  kind: HighlightKind
  amount?: number
  currency?: string
  /** Pre-formatted amount, e.g. `$5.00`. */
  displayAmount?: string
  tier?: string
  /** Accent colour for the highlight card. */
  color?: string
  /** How many were given in this one event (a gift of 20 subs is 20). Never tenure — see `months`. */
  count?: number
  /**
   * Cumulative months of a Twitch resub — the subscriber's tenure, shown on the card. Display only:
   * a resub is one sub however long the tenure, so revenue accounting must never read this.
   */
  months?: number
  /**
   * Membership header line — YouTube's milestone ("Member for 6 months") or welcome/level text.
   * The member's own typed message (milestone chat) rides in the message's `fragments`.
   */
  headerText?: string
  /**
   * This line announces membership activity that is not itself a purchase: a milestone from someone
   * who joined months ago, or a gifted membership being delivered to its recipient (the gifter's
   * purchase was already announced separately). Rendering treats it like any other membership line;
   * it exists so revenue accounting doesn't count the same money twice.
   */
  notAPurchase?: boolean
}

export interface ReplyContext {
  parentId: string
  parentAuthor: string
  parentText: string
  /**
   * YouTube only: a token to fetch the donation's reply thread (the Super Chat plus every reply) via
   * {@link ChatApi.getReplyThread}, so the whole chain can be opened in one view. Absent on Twitch
   * replies, which carry the parent inline.
   */
  threadToken?: string
  /**
   * Twitch only: the id of the thread's root message (twurple `threadMessageId`). Distinct from
   * {@link parentId} (the message directly replied to). The thread is rebuilt from the renderer's
   * per-column buffer (Twitch has no chat-history API), unlike YouTube's fetched {@link threadToken}.
   */
  threadId?: string
  /**
   * Twitch only: the thread starter's display name, when derivable (the parent is also the root).
   * IRC carries only the root's id + user id, so this is often absent — the renderer then resolves
   * the name from the buffered root message.
   */
  threadAuthor?: string
}

export interface ChatMessage {
  id: string
  platform: Platform
  channelId: string
  /** Unix epoch milliseconds. */
  timestamp: number
  author: Author
  /** Text/emote/mention pieces, in render order (post emote tokenization). */
  fragments: Fragment[]
  highlight?: Highlight
  reply?: ReplyContext
  /**
   * Twitch channel-points "Highlight My Message" reward (twurple `isHighlight`). Renders a purple
   * row accent, NOT a {@link Highlight} card. Orthogonal to {@link highlight} and {@link reply}.
   */
  highlighted?: boolean
  /**
   * Twitch message sent through a custom channel-points reward with a text prompt (IRC
   * `custom-reward-id`). `id` is the reward UUID; `name` is resolvable only on a channel the user
   * broadcasts (deferred) — render generic wording, never the UUID.
   */
  reward?: { id: string; name?: string }
  /** Non-chat event line (sub, member, raid, ...). */
  system?: boolean
  deleted?: boolean
  /** This message was sent by the logged-in user (local echo) — rendered with the accent style. */
  self?: boolean
  /**
   * YouTube per-message "⋮" menu token. Opens the right-click action menu (report/block, plus
   * moderation when the signed-in account is a moderator or the streamer). Absent on platforms or
   * messages without one.
   */
  menuToken?: string
  /** Set when the message matched a highlight rule; carries the resolved accent colour. */
  ping?: { color: string }
  /**
   * Set when the message is flagged for a moderator to review: it matched a moderation watchlist
   * term ({@link termMatch}), its author was flagged as a new account ({@link flagReason}), or both.
   */
  flagged?: boolean
  /** Set when the message matched a moderation watchlist term. */
  termMatch?: boolean
  /** Why the author was flagged, independent of any watchlist term (e.g. "account under 7 days old"). */
  flagReason?: string
  /**
   * A moderator cleared this author's flags while the row was buffered: it is not flagged, and
   * neither a replay, a replacement nor a late age flag flags it again.
   */
  flagCleared?: true
  /**
   * Set on a YouTube message YouTube's automod held for review (only delivered to moderators/the
   * broadcaster): the explanatory header plus YouTube's own inline approve/remove actions. The
   * message renders as a distinct "held for review" card; the `⋮` menu (see {@link menuToken})
   * still offers the per-author moderation actions (hide/ban/timeout).
   */
  held?: HeldReview
  /**
   * A YouTube moderation-activity notice ("{mod} timed out {user} for 60s") — delivered only to
   * moderators/the broadcaster. Renders as a distinct moderation-accent line; the wording is
   * YouTube's own runs, carried in `fragments`. Complements the deletion `clear`, which strikes the
   * target message but names no acting moderator.
   */
  moderationNotice?: boolean
  /**
   * A historical line fetched from a chat-history service (Twitch recent-messages) rather than
   * received live: slotted into chronological position on arrival, and never alerted or auto-moderated.
   */
  backlog?: boolean
  /**
   * A YouTube message from the chat's opening snapshot (sent before this client connected), not
   * received live: never auto-moderated.
   */
  snapshot?: boolean
  /**
   * `timestamp` is the platform's own send time. Absent when the platform sent none and the local
   * clock was used instead, so such a time must not decide anything about the message's age.
   */
  platformTimestamp?: true
  /**
   * `id` was built by the normalizer from the message's content because the platform sent none: two
   * different lines can share it, so it identifies nothing beyond display de-duplication.
   */
  syntheticId?: true
}

/** Whether a message is history (a fetched backlog or a chat's earlier lines), not a live line. */
export function isHistoryMessage(m: Pick<ChatMessage, 'backlog' | 'snapshot'>): boolean {
  return m.backlog === true || m.snapshot === true
}

/** A YouTube automod "held for review" message's header and inline moderation actions. */
export interface HeldReview {
  /** YouTube's explanatory line, e.g. "Held for review". */
  headerText?: string
  /** The review-decision buttons YouTube offers on the held message (Show / keep Hidden). */
  actions: HeldAction[]
}

/**
 * One review-decision action on a held-for-review message (Show / keep Hidden); its `token` is
 * replayed by the main process. Per-author moderation (remove/timeout/hide) isn't here — it's on the
 * message's right-click menu (see {@link ChatMessage.menuToken}).
 */
export interface HeldAction {
  /** Stable id for the action (the button's icon type, or its index when none). */
  id: string
  /** Human label as YouTube names it (e.g. "Show", "Hide"). */
  label: string
  /**
   * Whether running this action keeps the message hidden (Hide) rather than publishing it (Show) —
   * so the UI can resolve the held row to its decided state (struck/hidden vs. a regular message)
   * without waiting for YouTube to echo the change back. Omitted when the action can't be classified
   * as Show or Hide (a non-standard button shape); the renderer then leaves the row pending until the
   * server echo resolves it.
   */
  hides?: boolean
  /** Opaque token the main process replays to perform the action (see ChatApi.runHeldAction). */
  token: string
}

/**
 * Runs a held message's Show/Hide review action and resolves the row to its decided state. `hides`
 * is the chosen action's {@link HeldAction.hides} (undefined when unclassifiable — the row is left
 * pending for the server echo); `messageId` identifies the row to resolve.
 */
export type HeldActionHandler = (
  channelId: string,
  messageId: string,
  token: string,
  hides: boolean | undefined
) => Promise<SendResult>

/**
 * One right-click action available on a chat message for the signed-in account. The set reflects
 * the account's role in that chat (a viewer sees report/block; a moderator/streamer also sees
 * remove/timeout/ban), as resolved by the platform — not assumed by the client.
 */
export interface ChatAction {
  /** Stable id for invoking the action (the platform's icon type, e.g. `DELETE`, `FLAG`). */
  id: string
  /** Human label as the platform names it (e.g. "Remove", "Report", "Block"). */
  label: string
  /** Removes/bans/times-out — the UI confirms before running. */
  destructive: boolean
  /** A timeout action: the durations (seconds) YouTube offers, shown as a picker instead of a confirm. */
  timeoutDurations?: number[]
  /**
   * YouTube only: the menu item runs one moderation call directly, with no confirm dialog, duration
   * picker or navigation in between. Pre-ban acts unattended only on such an item.
   */
  directModerate?: true
}

/**
 * `degraded` (waiting/live): chat is flowing but the parser is skipping a sustained share of
 * unrecognized YouTube actions — some messages may be missing until the parsers catch up with a
 * changed response shape.
 */
export type SourceStatus =
  | { state: 'offline' }
  | { state: 'connecting' }
  /** Chat connected. Used by Twitch, whose room is joinable regardless of stream-live status. */
  | { state: 'connected' }
  | { state: 'waiting'; scheduledStart?: number; degraded?: boolean }
  /**
   * Live, with what the platform says about the broadcast, each field only when known: concurrent
   * viewers, title, category (Twitch), when it started (epoch ms; the renderer derives uptime) and
   * likes (YouTube).
   */
  | {
      state: 'live'
      viewers?: number
      title?: string
      category?: string
      startedAt?: number
      likes?: number
      degraded?: boolean
    }
  | { state: 'ended' }
  | { state: 'replay' }
  | { state: 'error'; message: string }

export interface ClearTarget {
  /** Clear a single message; omit to clear by user or whole chat. */
  messageId?: string
  userId?: string
  /**
   * When the platform says the removal happened (epoch ms). Absent when it sent no usable time;
   * the local clock is then the only time there is for it.
   */
  sentAt?: number
}

export interface ChannelInfo {
  id: string
  platform: Platform
  label: string
  status: SourceStatus
  /** Normalised username identifying the streamer across platforms. */
  streamerKey: string
  /** YouTube creator channel id, when resolved. */
  creatorId?: string
  /**
   * Why the signed-in user currently can't send here (e.g. "Subscribers-only mode"), when the
   * platform reports a chat restriction. Undefined means no known restriction. Only meaningful
   * once logged in; the logged-out case is handled separately by the renderer.
   */
  sendRestriction?: string
}

/**
 * Where a column gets an emote from, in precedence order: the column's own channel, the same
 * streamer's other open channels, the signed-in account's own emotes, the global sets.
 */
export type EmoteOrigin = 'channel' | 'linked' | 'user' | 'global'

/** An emote usable in a column, surfaced to the input autocomplete/picker. */
export interface ChannelEmote {
  code: string
  url: string
  provider: EmoteProvider
  animated: boolean
  origin: EmoteOrigin
  /** The {@link EmoteSourceInfo.key} of the source it comes from. */
  source: string
}

/** One source of a column's emotes, for the picker's section headers. */
export interface EmoteSourceInfo {
  /** `'user'`, `'global'`, or the scope key (`platform:channelId`) of a channel. */
  key: string
  origin: EmoteOrigin
  /** Who the emotes belong to, e.g. "This channel" or "<name> (YouTube)". */
  label: string
  /** Whether this source's 7TV set is hidden in the column's channel. */
  sevenTvHidden: boolean
  /**
   * The account scope key a {@link HiddenSevenTvSet} entry names to hide this source's 7TV set in
   * the column's channel: the source's own account. Absent when the set can't be hidden: for
   * `global`, and for every source of a column with no channel.
   */
  hideKey?: string
  /**
   * Present while the set is hidden: the account scope keys of every {@link HiddenSevenTvSet}
   * entry that hides it in the column's channel, all of which showing it again removes. Sorted by
   * code units, and the same list on every source of one hidden set.
   */
  showKeys?: string[]
}

/** A column's emotes and the sources they come from. */
export interface ColumnEmotes {
  /** The column's channel scope key; absent until the column's scope resolves. */
  channel?: string
  /** The column's own channel, the channels linked to it, the account, then global. */
  sources: EmoteSourceInfo[]
  /**
   * Each code once, as the emote chat renders for it in the column: third-party emotes win in
   * `sources` order, then the Twitch channel's own emotes, then Twitch's global ones.
   */
  emotes: ChannelEmote[]
}

/**
 * Platform profile details for the user card, fetched on open. Fields are best-effort per
 * platform: Twitch fills account age/avatar/description via Helix; YouTube fills subscriber
 * count/joined/avatar via the channel page. Everything beyond the ids may be missing.
 */
export interface UserProfile {
  platform: Platform
  userId: string
  displayName: string
  /** Login (Twitch) or @handle (YouTube), when known. */
  handle?: string
  avatarUrl?: string
  /** The user's channel/profile page, opened in the system browser. */
  url?: string
  /** Account creation (Twitch) / channel join (YouTube) time, epoch ms, when exposed. */
  createdAt?: number
  /** Pre-formatted audience size, e.g. "1.23M subscribers" — platforms format these differently. */
  audience?: string
  description?: string
}

/**
 * One factoid from YouTube's moderator channel-activity panel — kept as verbatim label + value
 * because YouTube pluralizes and localizes the label ("Timeout" for 1, "Timeouts" for 2).
 */
export interface ModerationCount {
  label: string
  value: string
}

/**
 * One row of a user's channel-activity history: a moderated/held message (a normalized row with its
 * deleted state), or a plain (unmoderated) message YouTube lists as text only (no id/timestamp).
 */
export type UserActivityEntry =
  | { kind: 'message'; message: ChatMessage }
  | { kind: 'plain'; text: string }

/**
 * A signed-in moderator's view of one user's activity on a YouTube channel: how many times they've
 * been deleted / timed out / hidden, plus their recent message history. Best-effort — only YouTube,
 * only for a moderator on a live source; every field may be absent.
 */
export interface UserModerationActivity {
  /** Section heading for the counts, e.g. "Moderated activities in the last year". */
  countsTitle?: string
  counts: ModerationCount[]
  /** Section heading for the history, e.g. "Chat messages in the last year". */
  historyTitle?: string
  /** The user's message history in YouTube's delivery order (moderated and plain rows interleaved). */
  history: UserActivityEntry[]
}

/**
 * A user being monitored (from the user card's Monitor toggle): all their messages are highlighted
 * across the main columns until cleared. Persisted; team-shaped for the future sync backend.
 */
export interface MonitoredUser {
  platform: Platform
  /** The author id ({@link Author.id} — Twitch user id / YouTube channel id). */
  userId: string
  /** Handle/display name at the time of adding, so the entry stays identifiable. */
  handle?: string
  /** Epoch ms. */
  addedAt: number
}

/** The longest moderator note on a user, in UTF-16 code units after trimming. */
export const MAX_USER_NOTE_LENGTH = 2000
/** The most users with a note; past it a new note is refused (an old one is never dropped). */
export const MAX_USER_NOTES = 10_000

/**
 * A moderator's note on one account (e.g. why they were highlighted), kept on this computer only.
 * One per account, keyed by the immutable account id, independent of monitoring.
 */
export interface UserNote {
  platform: Platform
  /** The account id ({@link Author.id} — Twitch user id / YouTube channel id). */
  userId: string
  text: string
  /** When the note was last saved (epoch ms). */
  updatedAt: number
  /** The account's name when the note was saved, so the notes file stays readable by hand. */
  handle?: string
}

/**
 * The stored notes and how the notes file loaded. `warned`: part of the file couldn't be used, so
 * it was copied to `backupName` (in the app data folder) and the rest loaded; saving works.
 * `blocked`: the file couldn't be read, or couldn't be copied, so nothing is saved until it is
 * fixed. `problem` says which, for the user.
 */
export type UserNotesLoad =
  | { status: 'ready'; notes: UserNote[] }
  | { status: 'warned'; notes: UserNote[]; problem: string; backupName: string }
  | { status: 'blocked'; notes: UserNote[]; problem: string }

/** A YouTube channel the signed-in account can post as. */
export interface YouTubeChannel {
  /** `default` for the cookie's own identity, otherwise the channel's `X-Goog-PageId`. */
  id: string
  name: string
  handle?: string
  avatarUrl?: string
}

/**
 * How credentials are held at rest: OS-keychain encrypted (normal), plaintext on disk (explicit
 * opt-in for keyring-less Linux), or memory-only (no keyring, no opt-in — lost on restart).
 */
export type CredentialStorageMode = 'encrypted' | 'plaintext' | 'memory'

/**
 * Electron's Linux `safeStorage` backend (`safeStorage.getSelectedStorageBackend()`).
 * `basic_text` means the desktop environment wasn't recognized, so no keyring is in use — the
 * UI's advice differs from the genuinely-no-keyring case (a `--password-store` flag can fix it).
 */
export type LinuxKeyringBackend =
  | 'basic_text'
  | 'gnome_libsecret'
  | 'kwallet'
  | 'kwallet5'
  | 'kwallet6'
  | 'unknown'

export interface AuthState {
  twitch: { configured: boolean; loggedIn: boolean; userName?: string }
  youtube: { loggedIn: boolean; channels: YouTubeChannel[]; selectedChannelId?: string }
  /** Storage backing for saved logins, so the UI can warn when they won't persist/aren't encrypted. */
  credentialStorage: CredentialStorageMode
  /** The keyring `safeStorage` selected — present on Linux only. */
  linuxKeyringBackend?: LinuxKeyringBackend
}

/** A user/keyword highlight rule: matched messages get a colour and an alert. */
export interface HighlightRule {
  /** Substring (case-insensitive) or, when `isRegex`, a regular expression. */
  pattern: string
  isRegex: boolean
  /** Match the author's handle/name (`user`) or the message text (`message`). */
  target: 'user' | 'message'
  /** Row accent colour (hex). Falls back to a default highlight colour when unset. */
  color?: string
  /** Flash the column on match (default on). */
  flash?: boolean
  /** Play a sound on match (default on). */
  sound?: boolean
  /** Also show an OS notification on match (default off — it's the intrusive alert). */
  notify?: boolean
}

/**
 * A combined monitor view: several open columns merged into one time-ordered feed, each message
 * tagged with its origin chat. Built by manual multi-select, for watching many of one creator's
 * waiting-room + live chats in one place.
 */
export interface MonitorView {
  /** Stable id; the combined column is ordered alongside channels under `monitor:<id>`. */
  id: string
  label: string
  /** Member channel ids whose messages are merged into this view. */
  members: string[]
}

/** A moderation watchlist entry: a word/phrase, or a regex, to flag in chat for review. */
export interface ModerationRule {
  pattern: string
  isRegex: boolean
}

/**
 * A pre-ban rule: a known-bad username/handle (or regex) to ban automatically on their first
 * message. Shared between moderators by file export/import until a sync backend exists.
 */
export interface BanRule {
  /**
   * Matched against the author's handle and display name. Literal patterns must equal one exactly
   * (case-insensitive, leading `@` tolerated); regex patterns match anywhere, case-insensitively.
   */
  pattern: string
  isRegex: boolean
  /** Platforms the rule applies to; omitted/empty means both. */
  platforms?: Platform[]
  /** Where the intel came from (e.g. "rae's mod team, 2026-06"), for future review. */
  note?: string
}

/**
 * Pre-ban auto-moderation. Automatically bans a matching author on their first message in any chat
 * where the signed-in account can moderate. Safety posture (deliberate): `enabled` is the
 * master opt-in (off by default), `dryRun` (on by default) only logs what it *would* ban, every
 * action — real or dry — is surfaced in the column and the chat log, and a per-minute rate cap
 * guards a runaway regex from mass-banning on a real account.
 */
export interface PrebanSettings {
  enabled: boolean
  dryRun: boolean
  rules: BanRule[]
}

/**
 * Account-age flagging: on an author's first live message in a chat, look up when their account
 * was created and, when it is certainly younger than `underDays` days, flag their messages there
 * for review (the moderation panel). The lookups query Twitch and YouTube for account creation
 * dates; flags stay in the app and no moderation action is sent. Off by default.
 */
export interface AccountAgeSettings {
  enabled: boolean
  /** Flag accounts younger than this many days (whole 24-hour periods, 1–365). */
  underDays: number
}

/** The account-age threshold used when none (or an invalid one) is set. */
export const DEFAULT_AGE_DAYS = 7

/** Moderation alerts: flag messages matching any watchlist term so a moderator can review them. */
export interface ModerationSettings {
  rules: ModerationRule[]
  /** Play a sound when a message is flagged. */
  sound: boolean
  /** Fire an OS notification when a message is flagged. */
  notify: boolean
}

/** Outcome of exporting the moderation watchlist to a local file: written, failed, or user cancel. */
export type ModerationExport = { ok: true } | { ok: false; error: string } | { canceled: true }

/** Outcome of importing a moderation watchlist from a local file: the parsed rules, failed, or cancel. */
export type ModerationImport =
  | { ok: true; rules: ModerationRule[] }
  | { ok: false; error: string }
  | { canceled: true }

/** Outcome of importing pre-ban rules from a local file: the parsed rules, failed, or cancel. */
export type PrebanImport =
  | { ok: true; rules: BanRule[] }
  | { ok: false; error: string }
  | { canceled: true }

/**
 * Write every chat message + deletion from all open chats to one compact JSONL file per stream
 * (format: `src/main/chatLog/logLines.ts`), for long-term record-keeping and moderation review.
 * When enabled it covers every chat (including newly-opened ones); there's no per-chat selection.
 */
export interface ChatLogSettings {
  enabled: boolean
  /** Directory for the JSONL log; empty means the app default (under the user-data dir). */
  directory: string
}

/**
 * Raw wire-level connector payload logging, independent of the human-readable {@link ChatLogSettings}
 * log — for troubleshooting a platform's response shape rather than reviewing chat.
 */
export interface RawLogSettings {
  enabled: boolean
}

/** The raw log's current state, surfaced to Settings: whether it's on, its file size, and why it's off. */
export interface RawLogStatus {
  enabled: boolean
  bytes: number
  disabledReason?: string
}

/** UI theme (the two built-in TUI palettes). */
export type ThemeName = 'ice' | 'midnight'

/** Third-party emote providers; disabling one hides its emotes and skips its fetches/socket. */
export interface EmoteProviderSettings {
  sevenTv: boolean
  bttv: boolean
  ffz: boolean
}

/** Bounds and presets for {@link AppSettings.fontSize} (chat text; UI chrome stays compact). */
export const MIN_FONT_SIZE = 11
export const MAX_FONT_SIZE = 16
export const DEFAULT_FONT_SIZE = 13
export const FONT_SIZE_OPTIONS = [11, 12, 13, 14, 15, 16] as const

/** Persisted app preferences, surfaced in the Settings panel. */
/**
 * Chat arrangement. `scroll` is the original side-by-side row of resizable columns; `tabs` collapses
 * every column to a top tab bar and shows only the active column's chat full-width (Chatterino-style).
 */
export type ChatLayout = 'scroll' | 'tabs'

export interface AppSettings {
  /** Reveals the Developer section — the home for experimental features and debug toggles. */
  devMode: boolean
  /**
   * Messages kept per chat (scrollback, and the pool the monitor/flagged/search views draw from).
   * A bigger buffer holds more history at the cost of memory — clamped to
   * [{@link MIN_BUFFER_SIZE}, {@link MAX_BUFFER_SIZE}]. Off-screen rows skip layout/paint
   * (content-visibility), so the render cost stays bounded to what's on screen.
   */
  bufferSize: number
  /** User/keyword highlight rules (ping when matched). */
  highlights: HighlightRule[]
  /** Combined monitor views (merged read-only feeds across columns). */
  monitors: MonitorView[]
  /** Moderation watchlist alerts. */
  moderation: ModerationSettings
  /** Pre-ban auto-moderation (ban known-bad users on their first message). */
  preban: PrebanSettings
  /** Flagging of new accounts by age (both platforms). */
  accountAge: AccountAgeSettings
  /** Users whose messages are highlighted across all columns (user-card Monitor toggle). */
  monitoredUsers: MonitoredUser[]
  /** UI theme palette. */
  theme: ThemeName
  /** Chat text size in px, clamped to [{@link MIN_FONT_SIZE}, {@link MAX_FONT_SIZE}]. */
  fontSize: number
  /** Third-party emote provider toggles. */
  emoteProviders: EmoteProviderSettings
  /**
   * Persisted column order (column ids, left to right), written on an explicit move. Columns not
   * listed slot in by the default rule: flagged view, then monitor views, then chats.
   */
  columnOrder: string[]
  /** Chat arrangement: side-by-side columns (`scroll`) or a tab bar with one visible chat (`tabs`). */
  layout: ChatLayout
  /**
   * The last-active tab's column id, restored on launch in `tabs` layout so the same chat reopens.
   * Absent until a tab has been selected; ignored if the column no longer exists.
   */
  activeTabId?: string
  /** Chat-to-disk logging. */
  chatLog: ChatLogSettings
  /**
   * ISO 4217 code the donations panel converts amounts into. Empty means "follow the system" — the
   * main process resolves it from the OS locale at use. Kept empty rather than resolved at write
   * time so the stored default stays deterministic and a user who moves country isn't pinned to
   * where they first launched.
   */
  baseCurrency: string
  /** Whether the donations panel shows the converted secondary amount beside the original. */
  showConvertedAmounts: boolean
  /**
   * Allow saved logins to persist as plaintext on disk when no OS keyring is available (Linux
   * without a Secret Service). Off by default: without it, credentials are memory-only there.
   */
  allowPlaintextCredentials: boolean
  /**
   * Hold a power assertion so this computer never idle-sleeps (suspending chat and chat-logging)
   * while the app runs. On by default. Only meaningful on macOS, where App Nap would otherwise
   * also suspend a backgrounded renderer outright.
   */
  keepAwake: boolean
  /**
   * On joining a Twitch channel, show recent messages from before you connected. Twitch itself
   * serves no chat history, so this uses the third-party recent-messages service; on by default.
   */
  twitchHistory: boolean
  /** Spelling dialect for the composer's inline spellcheck; `'off'` disables it. */
  spelling: 'en-US' | 'en-GB' | 'off'
  /** Raw wire-level connector logging, for troubleshooting (see {@link RawLogSettings}). */
  rawLog: RawLogSettings
  /**
   * Show Twitch chat GIFs as images. Off shows each GIF's name as text instead, and nothing is
   * fetched from GIPHY. On by default.
   */
  embedGifs: boolean
  /**
   * Show the donations panel and collect paid events. Off hides the panel and stops collecting
   * until it is back on. On by default.
   */
  donationsPanel: boolean
  /**
   * Streamer keys whose paid events are collected, chosen by right-clicking a tab. Every open chat
   * of a listed streamer counts, on either platform; anyone not listed is ignored.
   */
  donationStreamers: string[]
  /**
   * Record who chats in each YouTube stream (by channel id: messages, first and last seen) to
   * per-stream files, for the chatter-stats view. On by default (owner decision); local files only.
   */
  chatterStats: boolean
  /**
   * Show the messages-flagged-for-moderation panel from launch. Off (the default), it appears once
   * a moderation term is set or the first held-for-review message arrives.
   */
  alwaysShowModerationPanel: boolean
  /**
   * The emote picker's favourites, in the order they were added; one per key, at most
   * {@link MAX_FAVOURITES}.
   */
  favourites: Favourite[]
  /**
   * 7TV emote sets the user has hidden in a channel's columns, sorted by `channel` then `source`;
   * one per pair, at most {@link MAX_HIDDEN_SEVENTV_SETS}.
   */
  hiddenSevenTvSets: HiddenSevenTvSet[]
  /**
   * Channels the user has linked so each shares the other's emotes, beside the automatic links.
   * Sorted by `a` then `b`; one per pair, at most {@link MAX_EMOTE_LINKS}. Never groups donations.
   */
  emoteLinks: EmoteLink[]
}

/**
 * Two channels whose columns share each other's emotes, linked by the user: the scope keys
 * (`twitch:<user id>`, `youtube:<channel id>`) of one Twitch and one YouTube account, with `a < b`
 * in code-unit order. Not transitive: A–B and B–C link A to B and B to C, never A to C.
 */
export interface EmoteLink {
  a: string
  b: string
}

/** A channel a column's emotes can be linked with, as the column's tab menu offers it. */
export interface EmoteLinkTarget {
  /** The channel's scope key. */
  scope: string
  /**
   * Who the channel belongs to, with its platform, e.g. "<name> (YouTube)". When another target in
   * the same answer would have the same label, also the login or handle its column was opened by,
   * else its channel id: "<name> (YouTube, @handle)".
   */
  label: string
  /**
   * How it is linked to the column's channel: by a stored link (`manual`), by streamer name
   * (`automatic`), by both (`both`, whose stored link can be removed while the name match stays),
   * or not at all.
   */
  link: 'none' | 'manual' | 'automatic' | 'both'
}

/** What a column can link its emotes with. */
export interface EmoteLinkMenu {
  /** The column's scope key; absent while the column's scope is unresolved. */
  scope?: string
  /** One per open channel on the other platform, sorted by scope key; empty without `scope`. */
  targets: EmoteLinkTarget[]
  /**
   * How many open columns on the other platform `targets` cannot offer yet: those whose own scope
   * is unresolved, or every one of them while this column's scope is. Zero when the other platform
   * has no open column.
   */
  waiting: number
}

/**
 * A 7TV emote set hidden in one channel. `channel` is the scope key of the channel whose columns
 * hide it (`twitch:<user id>` or `youtube:<channel id>`); `source` is the scope key of the account
 * whose 7TV set is hidden, which may be `channel` itself or the signed-in account, and is never
 * `'user'`. The entry hides that account's set wherever it reaches the channel's columns.
 */
export interface HiddenSevenTvSet {
  channel: string
  source: string
}

/**
 * A favourite in the emote picker: an emoji by its native string, or an emote by its code. An
 * emote favourite keeps a snapshot of how it looked (`provider`, `url`, `animated`), shown only
 * while no loaded emote has that code.
 */
export type Favourite =
  | { kind: 'emoji'; native: string }
  | { kind: 'emote'; code: string; provider: EmoteProvider; url: string; animated: boolean }

/**
 * Bounds for {@link AppSettings.bufferSize}. The ceiling is generous because off-screen rows render
 * lazily (content-visibility); memory and React reconciliation still scale with the buffer, so it
 * isn't unbounded.
 */
export const MIN_BUFFER_SIZE = 100
export const MAX_BUFFER_SIZE = 5000
export const DEFAULT_BUFFER_SIZE = 500
/** Ceilings on {@link AppSettings.favourites} and {@link AppSettings.hiddenSevenTvSets}. */
export const MAX_FAVOURITES = 200
export const MAX_HIDDEN_SEVENTV_SETS = 500
/** Ceiling on {@link AppSettings.emoteLinks}. */
export const MAX_EMOTE_LINKS = 100
/**
 * The capacity of main's replay ring ({@link ../main/EventBacklog | EventBacklog}) until the
 * settings have loaded; twice this is the floor of the renderer's seen-id dedup window (see
 * `seenIdCapacity`). Once settings are loaded the ring keeps {@link AppSettings.bufferSize} rows
 * per channel, plus up to 200 review rows (flagged or held) and 200 cleared ones carried past
 * that, like the renderer.
 */
export const BACKLOG_MESSAGES_PER_CHANNEL = 300
/** The buffer sizes offered in Settings (each a clear step in the memory/history trade-off). */
export const BUFFER_SIZE_OPTIONS = [100, 500, 1000, 2000, 5000] as const

/**
 * How long a chat message may be on each platform, counted the way the send path measures it
 * (UTF-16 code units, so an emoji costs the 2 its surrogate pair occupies) — the composer's counter
 * has to agree with what actually governs sending, not with what merely looks like one character.
 *
 * The two limits behave differently past the line: Twitch's 500 is soft, and a longer message is
 * split into several (see `splitChatMessage`); YouTube's 200 is hard, and it rejects a longer one.
 *
 * The unit is verified for Twitch — twurple's splitter and ours both measure `text.length`. For
 * YouTube it is an assumption: the published limit says "200 characters" without defining the unit,
 * so an emoji-heavy draft may be reported closer to the limit than it really is. The error runs in
 * the safe direction (it never offers room the message doesn't have) and wants checking against a
 * live chat before anyone relies on the exact figure.
 */
export const MESSAGE_LIMIT: Readonly<Record<Platform, number>> = { twitch: 500, youtube: 200 }

export const DEFAULT_SETTINGS: AppSettings = {
  devMode: false,
  bufferSize: DEFAULT_BUFFER_SIZE,
  highlights: [],
  monitors: [],
  moderation: { rules: [], sound: true, notify: false },
  preban: { enabled: false, dryRun: true, rules: [] },
  accountAge: { enabled: false, underDays: DEFAULT_AGE_DAYS },
  monitoredUsers: [],
  theme: 'ice',
  fontSize: DEFAULT_FONT_SIZE,
  emoteProviders: { sevenTv: true, bttv: true, ffz: true },
  columnOrder: [],
  layout: 'scroll',
  chatLog: { enabled: false, directory: '' },
  baseCurrency: '',
  showConvertedAmounts: true,
  allowPlaintextCredentials: false,
  keepAwake: true,
  twitchHistory: true,
  spelling: 'en-US',
  rawLog: { enabled: false },
  embedGifs: true,
  donationsPanel: true,
  donationStreamers: [],
  chatterStats: true,
  alwaysShowModerationPanel: false,
  favourites: [],
  hiddenSevenTvSets: [],
  emoteLinks: []
}

/**
 * Result of a settings save. `settings` is what main holds afterwards: the saved settings, or on
 * a failed write the last saved ones (with a pre-ban switch-off still in force, which `error`
 * then says with {@link PREBAN_RESTART_NOTE}).
 */
export type SettingsSaveResult =
  | { ok: true; settings: AppSettings }
  | { ok: false; error: string; settings: AppSettings }

/** Ends a failed save's error when live pre-ban was switched off in memory only. */
export const PREBAN_RESTART_NOTE =
  'Live auto-ban stays off for now, but a restart may turn it back on.'

/** Result of a send attempt — never rejects across IPC, so failures are handled gracefully. */
export type SendResult = { ok: true } | { ok: false; error: string }

/**
 * Reply target for {@link ChatApi.send}. `parentId` is the message being replied to (what Twitch's
 * native reply uses). The remaining fields let the local echo render as a threaded reply — Twitch
 * echoes nothing back over the sender's own connection, so the client builds the sent line itself.
 */
export interface SendReply {
  parentId: string
  parentAuthor?: string
  parentText?: string
  /** Thread root id, so the echo (and the root) count as part of the thread. */
  threadId?: string
  threadAuthor?: string
}

/**
 * Result of opening or closing a column. The change takes effect even when the channel list can't
 * be saved; `warning` then says what a restart will show instead.
 */
export type ChannelChangeResult = { ok: true; warning?: string } | { ok: false; error: string }

/**
 * Result of bulk-adding a YouTube channel's live + waiting-room streams as columns; `warning` says
 * which opened streams' columns couldn't be saved (the first by name, the rest by count). They
 * still count as added.
 */
export type AddStreamsResult =
  | { ok: true; added: number; total: number; channelIds: string[]; warning?: string }
  | { ok: false; error: string }

/** Result of starting a Twitch device-code login: a code to enter, or an error. */
export type TwitchLoginPrompt =
  | { userCode: string; verificationUri: string; expiresIn: number }
  | { error: string }

/** A buffered row's new fragments, as a `fragments` event carries them. */
export type FragmentRefresh = Pick<ChatMessage, 'id' | 'fragments'>

/** Events pushed from the main process to the renderer. */
export type ChatEvent =
  | { kind: 'message'; channelId: string; message: ChatMessage }
  /**
   * Replace an existing message in place, keyed by `message.id` (YouTube `replaceChatItemAction` —
   * e.g. an automod held message becoming the approved text, or a hidden deleted-state placeholder).
   * Updates the buffered row without re-firing alerts or moving it; ignored if the row is gone.
   */
  | { kind: 'replace'; channelId: string; message: ChatMessage }
  /**
   * New fragments for rows of one chat, keyed by message id: a change to the emotes that resolve
   * there made their text render differently. Only the fragments of a row still buffered change. It
   * keeps its review state, deletion, flags and highlight as they are, nothing is tagged, counted or
   * alerted, and an id that is no longer buffered is skipped. One event carries every changed row
   * of the chat.
   */
  | { kind: 'fragments'; channelId: string; rows: FragmentRefresh[] }
  | { kind: 'status'; channelId: string; status: SourceStatus }
  /** The signed-in user's ability to send here changed (reason set = blocked, undefined = allowed). */
  | { kind: 'sendRestriction'; channelId: string; reason: string | undefined }
  | { kind: 'clear'; channelId: string; target: ClearTarget }
  /**
   * An author's avatar resolved after their messages already rendered (Twitch avatars arrive via
   * a lazy batched Helix lookup), so buffered messages can be back-filled for a consistent view.
   */
  | { kind: 'authorUpdate'; channelId: string; login: string; avatarUrl: string }
  /** Full channel list, re-sent whenever a source is added/removed (handles late-added sources). */
  | { kind: 'channels'; channels: ChannelInfo[] }
  | { kind: 'auth'; auth: AuthState }
  /** A paid event was collected into the donations panel (main owns the store; this is the delta). */
  | { kind: 'donation'; donation: Donation }
  /** Read state changed, echoed from main so every window folds the same update. */
  | { kind: 'donationsRead'; ids: string[]; read: boolean }
  /** A collected donation's message was removed from chat by a moderator. */
  | { kind: 'donationsRemoved'; ids: string[] }
  /**
   * Account-age flagging flagged an author in a chat: their messages still buffered there are flagged
   * with `reason` (later ones arrive already flagged). Rows that have left the buffer are not brought
   * back.
   */
  | {
      kind: 'authorFlag'
      channelId: string
      authorId: string
      reason: string
    }
  /**
   * A moderator cleared an author's flags in a chat: none of their messages buffered there stays
   * flagged, for either reason. Held-for-review cards and deletions are left as they are.
   */
  | { kind: 'authorFlagsCleared'; channelId: string; authorId: string }
  /** A moderator note was saved (`note`) or deleted (undefined) for one account. */
  | { kind: 'userNote'; platform: Platform; userId: string; note: UserNote | undefined }
  /**
   * Exchange rates arrived or were refreshed. `source` names the provider that supplied them, for the
   * panel's attribution line — carried on every update so a provider switch or a late first fetch keeps
   * the credit correct (it is not derivable from the table).
   */
  | { kind: 'rates'; table: RateTable; source?: string }
  /**
   * The currency the panel converts into changed (the user's setting, resolved). Carried on its own so
   * the base follows the setting even when no rate table is available — an offline base change would
   * otherwise leave the panel on the old currency (a rate table names the base it was *fetched* for,
   * which is not the same thing).
   */
  | { kind: 'baseCurrency'; base: string }
  /**
   * Main's retained chat history as message events, answering `requestBacklog`. Sent through the
   * event stream behind every event it contains, so the renderer can tell which of its rows it
   * already received live.
   */
  | { kind: 'replay'; events: ChatEvent[] }

/** Surface exposed to the renderer through the preload context bridge. */
export interface ChatApi {
  /** Subscribe to batched chat events. Returns an unsubscribe function. */
  onEvents(callback: (events: ChatEvent[]) => void): () => void
  /**
   * Ask main for its retained chat history, so a fresh renderer (startup race, crash-reload) can
   * refill its buffers instead of opening empty. It arrives as a `replay` event in the stream.
   */
  requestBacklog(): Promise<void>
  /** The donations panel's opening state: stored donations, rates, and the session start. */
  getDonations(): Promise<DonationsSnapshot>
  /** Chatter statistics for the YouTube creator a column belongs to (see `ChatterStats`). */
  getChatterStats(channelId: string): Promise<ChatterStatsResult>
  /**
   * Every moderator note on a user (kept on this computer) and how the notes file loaded. Rejects
   * while main hasn't opened the notes yet.
   */
  getUserNotes(): Promise<UserNotesLoad>
  /**
   * Save one account's note (empty deletes it). Resolves once it is on disk, or with the reason it
   * isn't; a saved change also arrives as a `userNote` event, for every window.
   */
  setUserNote(
    platform: Platform,
    userId: string,
    text: string,
    handle?: string
  ): Promise<SendResult>
  /**
   * Search the local chat logs for one account's messages: in one chat's streams, or across every
   * logged stream of its platform (`scope`). Cancels any search already running (it resolves as
   * cancelled). Never rejects. `requestId` (a positive integer the caller picks, new per search)
   * tags its progress and result.
   */
  searchUserHistory(
    platform: Platform,
    userId: string,
    requestId: number,
    scope: UserHistoryScope
  ): Promise<UserHistoryResult>
  /** Stop the running user-history search, if any. */
  cancelUserHistory(): Promise<void>
  /** Progress of the running user-history search; returns the unsubscribe. */
  onUserHistoryProgress(callback: (progress: UserHistoryProgress) => void): () => void
  /** Mark the named donations read (or unread); the change echoes back as a `donationsRead` event. */
  markDonationsRead(ids: string[], read: boolean): Promise<void>
  markAllDonationsRead(): Promise<void>
  /** Forget every collected donation and start the collection again. */
  clearDonations(): Promise<void>
  listChannels(): Promise<ChannelInfo[]>
  /** Send a message. `reply` carries the Twitch native-reply + thread target; YouTube tags the user inline and ignores it. */
  send(channelId: string, text: string, reply?: SendReply): Promise<SendResult>
  getAuthState(): Promise<AuthState>
  /** Start Twitch device-code login. Returns the code to enter; completion arrives via an `auth` event. */
  loginTwitch(): Promise<TwitchLoginPrompt>
  /** Resolves when the pending device-code login finishes: ok on success, the failure otherwise. */
  twitchLoginResult(): Promise<SendResult>
  logoutTwitch(): Promise<void>
  /** Authenticate YouTube from pasted browser cookies; on success an `auth` event follows. */
  loginYouTube(cookies: string): Promise<SendResult>
  logoutYouTube(): Promise<void>
  /** Choose which of the account's channels to post as (`YouTubeChannel.id`). */
  selectYouTubeChannel(channelId: string): Promise<SendResult>
  /** The right-click actions available on a message for the signed-in account (empty if none). */
  getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[]>
  /** Run one of {@link getMessageActions}'s actions on a message. `timeoutSeconds` sets a timeout's duration. */
  runMessageAction(
    channelId: string,
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<SendResult>
  /** Run a held-for-review message's inline action ({@link HeldAction.token}); approve/remove. */
  runHeldAction(channelId: string, token: string): Promise<SendResult>
  /**
   * Clear an author's flags in one chat (an `authorFlagsCleared` event follows). Their age is not
   * flagged there again while the column stays open and flagging stays on; a later message that
   * matches a watchlist term still is. Nothing is sent to the platform.
   */
  clearAuthorFlags(channelId: string, authorId: string): Promise<SendResult>
  /** A column's emotes, tagged with their sources, for input autocomplete and the picker. */
  getEmotes(channelId: string): Promise<ColumnEmotes>
  /** The channels a column's emotes can be linked with, read when its tab menu opens. */
  getEmoteLinkMenu(columnId: string): Promise<EmoteLinkMenu>
  /** Reload emotes from every source (7TV/BTTV/FFZ, Twitch, YouTube) — the manual "refresh emotes". */
  refreshEmotes(): Promise<void>
  /** A Super Chat's reply thread (the donation first, then its replies) for the reply-thread view. */
  getReplyThread(channelId: string, threadToken: string): Promise<ChatMessage[]>
  /** Platform profile details for the user card (best-effort; undefined when unavailable). */
  getUserProfile(channelId: string, userId: string): Promise<UserProfile | undefined>
  /** A moderator's channel-activity for an author — moderation counts + message history (YouTube, best-effort). */
  getUserModerationHistory(
    channelId: string,
    userId: string
  ): Promise<UserModerationActivity | undefined>
  /** Export the moderation watchlist to a JSON file the user picks (to share with other moderators). */
  exportModerationRules(rules: ModerationRule[]): Promise<ModerationExport>
  /** Import a moderation watchlist from a JSON file the user picks; returns the parsed rules. */
  importModerationRules(): Promise<ModerationImport>
  /** Export the pre-ban rules to a JSON file the user picks (to share with other moderators). */
  exportPrebanRules(rules: BanRule[]): Promise<ModerationExport>
  /** Import pre-ban rules from a JSON file the user picks; returns the parsed rules. */
  importPrebanRules(): Promise<PrebanImport>
  /** Open a channel (persisted across restarts). The new column arrives via a `channels` event. */
  addChannel(platform: Platform, target: string): Promise<ChannelChangeResult>
  /** Discover a YouTube channel's live + waiting-room streams and open each as its own column. */
  addYouTubeStreams(target: string, originChannelId?: string): Promise<AddStreamsResult>
  /** Close a channel's column (and drop it from the persisted list). */
  removeChannel(channelId: string): Promise<ChannelChangeResult>
  /** The default chat-log directory, shown when none is set. */
  defaultLogDirectory(): Promise<string>
  /** Open a native folder picker for the chat-log directory; resolves to the chosen path or undefined. */
  pickLogDirectory(): Promise<string | undefined>
  /** Reveal the effective chat-log directory in the OS file manager. */
  openLogDirectory(): Promise<void>
  /** The persisted app settings. */
  getSettings(): Promise<AppSettings>
  /** Update one or more settings; resolves once the file is written, or with why it wasn't. */
  setSettings(patch: Partial<AppSettings>): Promise<SettingsSaveResult>
  /** The raw wire-level log's current state (on/off, file size, why it's off if disabled). */
  rawLogStatus(): Promise<RawLogStatus>
  /** Reveal the raw log directory in the OS file manager. */
  openRawLogDir(): Promise<void>
}

/** Native window controls + platform, exposed to the renderer for the frameless window chrome. */
export interface WindowControlsApi {
  /** `process.platform`: `'darwin' | 'win32' | 'linux' | …` */
  platform: string
  minimize(): void
  toggleMaximize(): void
  close(): void
}
