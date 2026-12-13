import type {
  AccountAgeSettings,
  BanRule,
  ChatAction,
  ChatEvent,
  ChatMessage,
  Platform,
  PrebanSettings
} from '@shared/model'
import { matchesExactName, matchesPattern } from '@shared/patternMatch'
import type { AccountAgeResolver, AgeUnknownReason } from '@main/accountAge/AccountAgeResolver'
import { ageVerdict, type CreationWindow } from '@main/accountAge/ageEvidence'

/**
 * Auto-actions (real or dry-run) allowed per rolling window. The cap exists so a bad rule (e.g. a
 * regex that matches everyone) can't mass-ban on a real account: when it trips, matches are skipped
 * (and retried after the window) instead of actioned.
 */
const RATE_CAP = 5
const RATE_WINDOW_MS = 60_000
/**
 * Account-age flagging looks only at lines at most this much older than the newest line seen in
 * the same chat: a reconnect can replay earlier lines, and those were there before the author's
 * arrival was noticed. Measured against the chat's own timestamps, so the local clock never matters.
 */
const AGE_FRESH_MS = 120_000
/** Authors remembered as flagged, per chat, oldest dropped first. */
const AGE_MEMORY_CAP = 10_000

export interface AutoModDeps {
  /** The current pre-ban settings (read per message — edits apply immediately). */
  settings(): PrebanSettings
  /** The right-click actions available to the signed-in account for a message (role-gated). */
  getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[]>
  /** Run one of those actions. Throws a user-facing Error on failure. */
  runMessageAction(channelId: string, menuToken: string, actionId: string): Promise<void>
  /** Sink for the audit trail: system notices flow to the column and the chat log like any event. */
  emit(event: ChatEvent): void
  /** The current account-age settings (read per message); absent = no account-age flagging. */
  accountAge?: () => AccountAgeSettings
  /** Where account creation times come from; absent = no account-age flagging. */
  ages?: Pick<AccountAgeResolver, 'lookup' | 'cancelQueued'>
  /** Whether a column is still open (an age lookup can outlast it). Absent = always. */
  hasChannel?: (channelId: string) => boolean
}

/**
 * Whether a message may trigger any automatic action or flag. Never staff (the platform's or the
 * channel's), our own messages, system lines, history (Twitch recent-messages backlog, YouTube's
 * opening snapshot and replays: they predate this session — the same author's next live message
 * still counts, but history must not re-trigger anything on every connect), or messages without an
 * action menu.
 */
function eligible(message: ChatMessage): boolean {
  const roles = message.author.roles
  return !(
    message.system === true ||
    message.self === true ||
    message.backlog === true ||
    message.snapshot === true ||
    roles.broadcaster ||
    roles.moderator ||
    roles.staff === true ||
    message.menuToken === undefined
  )
}

/** Delete every entry of `map` whose key matches. */
function deleteWhere(map: Map<string, unknown>, matches: (key: string) => boolean): void {
  for (const key of map.keys()) {
    if (matches(key)) {
      map.delete(key)
    }
  }
}

/** "1 day", "7 days". */
function days(count: number): string {
  return `${count} ${count === 1 ? 'day' : 'days'}`
}

const PLATFORM_NAME: Record<Platform, string> = { twitch: 'Twitch', youtube: 'YouTube' }

/** What the chat is told, once, when an account's age can't be checked there. */
const UNKNOWN_AGE_NOTICE: Partial<Record<AgeUnknownReason, (platform: Platform) => string>> = {
  'logged-out': (platform) =>
    `sign in to ${PLATFORM_NAME[platform]} so account ages can be checked`,
  unavailable: () => 'account ages can only be read where this account moderates the live chat',
  unrecognized: () => 'YouTube worded an account’s join date in a way that isn’t understood',
  overloaded: () => 'too many new chatters to check at once; some were skipped'
}

/**
 * The first rule the author matches, against the handle or the display name, with per-rule
 * platform scoping. Literal rules must equal a name exactly (case-insensitive, leading `@`
 * tolerated) — only regex rules can match partially, because a substring literal like "ann"
 * would ban "Hannah".
 */
export function matchBanRule(message: ChatMessage, rules: BanRule[]): BanRule | undefined {
  for (const rule of rules) {
    if (
      rule.platforms !== undefined &&
      rule.platforms.length > 0 &&
      !rule.platforms.includes(message.platform)
    ) {
      continue
    }
    const matches = rule.isRegex
      ? matchesPattern(rule.pattern, true, message.author.name) ||
        matchesPattern(rule.pattern, true, message.author.displayName)
      : matchesExactName(rule.pattern, message.author.name) ||
        matchesExactName(rule.pattern, message.author.displayName)
    if (matches) {
      return rule
    }
  }
  return undefined
}

/**
 * The "ban this user" action from a message's role-gated action menu: Twitch's stable `ban` id,
 * YouTube's "Hide user on this channel" (icon `REMOVE_CIRCLE`), then — robust to icon renames —
 * any destructive non-timeout action whose label reads like a ban. Undefined when the account
 * can't moderate there (the menu only offers report/block) or the menu shape drifted.
 */
export function banAction(actions: ChatAction[]): ChatAction | undefined {
  return (
    actions.find((action) => action.id === 'ban') ??
    actions.find((action) => action.id === 'REMOVE_CIRCLE') ??
    actions.find(
      (action) =>
        action.destructive &&
        action.timeoutDurations === undefined &&
        /\b(ban|hide)\b/i.test(action.label)
    )
  )
}

/**
 * Pre-ban auto-moderation: bans a known-bad author on their first message in any chat the
 * signed-in account moderates (see {@link PrebanSettings} for the safety posture). Runs in the
 * main process on the normalized message stream, so it works with the renderer busy or hidden.
 *
 * Every decision is auditable: real bans, dry-run verdicts, missing permissions, and rate-cap
 * skips all emit a system line into the column (which also lands in the chat log when enabled)
 * plus a `[auto-mod]` console line.
 *
 * It also flags new accounts (see {@link AccountAgeSettings}): a message no name rule matched has
 * its author's account age looked up, and an account certainly younger than the threshold has its
 * messages in that chat flagged for review. Flags never act on the platform; the flag itself (row,
 * moderation panel) is the record.
 */
export class AutoMod {
  readonly #deps: AutoModDeps
  /** Authors actually banned this session, keyed `channelId|authorId`. */
  readonly #actioned = new Set<string>()
  /**
   * Authors given a dry-run verdict, consulted only while dry-run is on: the verdict isn't
   * repeated per message, but flipping dry-run off re-actions these authors for real.
   */
  readonly #dryRunVerdicts = new Set<string>()
  /** Authors whose action is still in flight, so a message burst doesn't double-ban. */
  readonly #pending = new Set<string>()
  /** Channels already told "you can't moderate here", so a match doesn't spam the column. */
  readonly #noPermsNoticed = new Set<string>()
  /**
   * Channels where the ban itself was refused with 401/403 this session (stale scopes, or the
   * mod-status check passed while the role is gone). Retrying every message there would burn the
   * shared rate cap — starving real bans everywhere — and spam an audit line per message.
   */
  readonly #permanentFailures = new Set<string>()
  #actionTimes: number[] = []
  #capNoticed = false
  #noticeCount = 0
  /**
   * Authors flagged as new accounts, `channelId|authorId` → their creation window. Least recently
   * read first, so the cap drops the authors who stopped chatting, not the ones still talking.
   */
  readonly #ageFlags = new Map<string, CreationWindow>()
  /**
   * Age lookups in flight, `channelId|authorId` → the lookup's own token (separate from pre-ban's
   * #pending). Revoking the entry (column closed, login changed, flagging switched off) frees the
   * author for a fresh lookup and makes the old one's answer count for nothing.
   */
  readonly #ageLookups = new Map<string, object>()
  /**
   * "Couldn't check" notices already given, `channelId|reason`; cleared when flagging is switched
   * off, the platform's login changes or the column closes.
   */
  readonly #ageNoticed = new Set<string>()
  /** The newest message timestamp seen per chat, the freshness reference for age flagging. */
  readonly #newest = new Map<string, number>()
  /** Whether age flagging was on at the last look, so switching it off forgets the flags. */
  #ageWasOn = false

  constructor(deps: AutoModDeps) {
    this.#deps = deps
  }

  /**
   * Forget a platform's 401/403 pauses (and its "can't moderate here" notices). Called when that
   * platform's auth changes: the pause exists because permission was gone, and the re-login the
   * failure message prescribes may have just restored it — the next match must retry.
   */
  resetPermanentFailures(platform: Platform): void {
    for (const channelId of this.#permanentFailures) {
      if (channelId.startsWith(`${platform}:`)) {
        this.#permanentFailures.delete(channelId)
      }
    }
    for (const channelId of this.#noPermsNoticed) {
      if (channelId.startsWith(`${platform}:`)) {
        this.#noPermsNoticed.delete(channelId)
      }
    }
    // Lookups made as the previous login answer for nothing; the author's next message asks again.
    deleteWhere(this.#ageLookups, (key) => key.startsWith(`${platform}:`))
    for (const notice of this.#ageNoticed) {
      if (notice.startsWith(`${platform}:`)) {
        this.#ageNoticed.delete(notice)
      }
    }
  }

  /**
   * The account-age settings were saved: switching flagging off forgets every flag, notice and
   * pending lookup now, and drops the lookups still queued, rather than on the next message.
   */
  applyAccountAge(): void {
    this.#syncAge()
  }

  /**
   * The open columns changed: forget the age-flagging state of every column not in `open` (flags,
   * notices, pending lookups, freshness reference), so a column reopened under the same id starts
   * afresh and a lookup made for the closed one answers for nothing.
   */
  retainChannels(open: readonly string[]): void {
    const kept = new Set(open)
    const closed = (key: string): boolean => !kept.has(key.slice(0, key.indexOf('|')))
    deleteWhere(this.#ageFlags, closed)
    deleteWhere(this.#ageLookups, closed)
    for (const notice of this.#ageNoticed) {
      if (closed(notice)) {
        this.#ageNoticed.delete(notice)
      }
    }
    deleteWhere(this.#newest, (channelId) => !kept.has(channelId))
  }

  /**
   * Consider one arriving message. Returns the (awaitable) handling promise; callers on the hot
   * event path fire-and-forget it.
   */
  onMessage(channelId: string, message: ChatMessage): Promise<void> {
    if (!eligible(message)) {
      return Promise.resolve()
    }
    const settings = this.#deps.settings()
    const rule = settings.enabled ? matchBanRule(message, settings.rules) : undefined
    if (rule === undefined) {
      return this.#onAge(channelId, message)
    }
    if (this.#permanentFailures.has(channelId)) {
      return Promise.resolve()
    }
    const key = `${channelId}|${message.author.id}`
    if (this.#actioned.has(key) || this.#pending.has(key)) {
      return Promise.resolve()
    }
    if (settings.dryRun && this.#dryRunVerdicts.has(key)) {
      return Promise.resolve()
    }
    if (this.#rateLimited()) {
      // Not marked actioned: once the window clears, the author's next message retries.
      this.#noticeCapOnce(channelId, message)
      return Promise.resolve()
    }
    this.#capNoticed = false
    this.#pending.add(key)
    return this.#act(channelId, message, rule, key)
  }

  async #act(channelId: string, message: ChatMessage, rule: BanRule, key: string): Promise<void> {
    const menuToken = message.menuToken
    const who = `"${message.author.displayName}" (${message.author.name})`
    const why = `rule "${rule.pattern}"${rule.note !== undefined ? ` — ${rule.note}` : ''}`
    try {
      const actions = await this.#deps.getMessageActions(channelId, menuToken ?? '')
      const action = banAction(actions)
      if (action === undefined) {
        // Role-gated empty/viewer menu: we can't moderate here. Say so once per channel. No rate
        // slot is consumed and the author isn't marked, so gaining mod later re-actions them.
        if (!this.#noPermsNoticed.has(channelId)) {
          this.#noPermsNoticed.add(channelId)
          this.#audit(
            channelId,
            message,
            `matched ${who} (${why}) but this account can't moderate here — no action taken`
          )
        }
        return
      }
      // The cap was checked before the menu await; a burst can pass it together, so re-check at
      // claim time. The slot is claimed only here, when an action (real or dry-run) will run.
      if (this.#rateLimited()) {
        this.#noticeCapOnce(channelId, message)
        return
      }
      this.#actionTimes.push(Date.now())
      if (this.#deps.settings().dryRun) {
        this.#dryRunVerdicts.add(key)
        this.#audit(channelId, message, `DRY RUN — would ban ${who} (${why})`)
        return
      }
      await this.#deps.runMessageAction(channelId, menuToken ?? '', action.id)
      this.#actioned.add(key)
      this.#audit(channelId, message, `banned ${who} (${why})`)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const statusCode = (error as { statusCode?: unknown }).statusCode
      if (statusCode === 401 || statusCode === 403) {
        // Permission is gone for good (until a re-login): stop retrying in this channel so a
        // chatty matched author can't saturate the rate cap or flood the column. Audited once.
        this.#permanentFailures.add(channelId)
        this.#audit(
          channelId,
          message,
          `failed to ban ${who} (${why}): ${detail} — auto-mod is paused for this channel until re-login or restart`
        )
        return
      }
      // Not marked actioned: a transient failure retries on the author's next message.
      this.#audit(channelId, message, `failed to ban ${who} (${why}): ${detail}`)
    } finally {
      this.#pending.delete(key)
    }
  }

  /**
   * Why this author's messages in this chat are flagged as a new account, while flagging is on and
   * their creation window is still certainly under the current threshold (so the flag ends as the
   * account ages, and follows a changed threshold); undefined otherwise. Read for each new message,
   * so an author's later lines arrive already flagged.
   */
  flagReasonFor(channelId: string, authorId: string): string | undefined {
    const settings = this.#syncAge()
    const key = `${channelId}|${authorId}`
    const created = this.#ageFlags.get(key)
    if (settings === undefined || created === undefined) {
      return undefined
    }
    this.#ageFlags.delete(key)
    if (ageVerdict(created, settings.underDays, Date.now()) !== 'younger') {
      return undefined
    }
    this.#ageFlags.set(key, created)
    return `account under ${days(settings.underDays)} old`
  }

  /**
   * The current age settings when flagging is on. Switching it off forgets every flag, notice and
   * pending lookup, and drops the resolver's queued lookups.
   */
  #syncAge(): AccountAgeSettings | undefined {
    const settings = this.#deps.accountAge?.()
    const on = settings?.enabled === true && this.#deps.ages !== undefined
    if (!on && this.#ageWasOn) {
      this.#ageFlags.clear()
      this.#ageNoticed.clear()
      this.#ageLookups.clear()
      this.#deps.ages?.cancelQueued()
    }
    this.#ageWasOn = on
    return on ? settings : undefined
  }

  /**
   * Account-age flagging for a message no name rule matched: look up when the author's account was
   * created (without holding the message: delivery has already happened) and, when it is certainly
   * younger than the threshold, flag the author in this chat. Each author is looked up once at a
   * time per chat; an unknown age never flags.
   */
  #onAge(channelId: string, message: ChatMessage): Promise<void> {
    const newest = Math.max(this.#newest.get(channelId) ?? message.timestamp, message.timestamp)
    this.#newest.set(channelId, newest)
    const settings = this.#syncAge()
    const ages = this.#deps.ages
    if (settings === undefined || ages === undefined || message.timestamp < newest - AGE_FRESH_MS) {
      return Promise.resolve()
    }
    const key = `${channelId}|${message.author.id}`
    if (this.#ageFlags.has(key) || this.#ageLookups.has(key)) {
      return Promise.resolve()
    }
    const token = {}
    this.#ageLookups.set(key, token)
    return this.#ageLookup(channelId, message, { key, token }, ages)
  }

  async #ageLookup(
    channelId: string,
    message: ChatMessage,
    { key, token }: { key: string; token: object },
    ages: Pick<AccountAgeResolver, 'lookup'>
  ): Promise<void> {
    try {
      const lookup = await ages.lookup(message.platform, channelId, message.author.id)
      // Settings, the login or the chat may have changed while the lookup ran (each of which
      // revokes its token), or pre-ban may have acted on the author: decide on how things are now.
      const settings = this.#syncAge()
      if (
        settings === undefined ||
        this.#ageLookups.get(key) !== token ||
        this.#deps.hasChannel?.(channelId) === false ||
        this.#actioned.has(key)
      ) {
        return
      }
      if (!lookup.ok) {
        this.#noticeUnknownAge(channelId, message, lookup.reason)
        return
      }
      if (ageVerdict(lookup.created, settings.underDays, Date.now()) !== 'younger') {
        return
      }
      this.#ageFlags.set(key, lookup.created)
      if (this.#ageFlags.size > AGE_MEMORY_CAP) {
        const oldest = this.#ageFlags.keys().next().value
        if (oldest !== undefined) {
          this.#ageFlags.delete(oldest)
        }
      }
      const reason = `account under ${days(settings.underDays)} old`
      this.#deps.emit({
        kind: 'authorFlag',
        channelId,
        authorId: message.author.id,
        reason,
        message: { ...message, flagged: true, flagReason: reason }
      })
    } finally {
      if (this.#ageLookups.get(key) === token) {
        this.#ageLookups.delete(key)
      }
    }
  }

  /** Tell the chat, once per reason until the settings or the login change, that an age couldn't be checked. */
  #noticeUnknownAge(channelId: string, message: ChatMessage, reason: AgeUnknownReason): void {
    const line = UNKNOWN_AGE_NOTICE[reason]
    const notice = `${channelId}|${reason}`
    if (line === undefined || this.#ageNoticed.has(notice)) {
      return
    }
    this.#ageNoticed.add(notice)
    this.#audit(channelId, message, `account-age flagging: ${line(message.platform)}`)
  }

  #rateLimited(): boolean {
    const now = Date.now()
    this.#actionTimes = this.#actionTimes.filter((at) => now - at < RATE_WINDOW_MS)
    return this.#actionTimes.length >= RATE_CAP
  }

  #noticeCapOnce(channelId: string, message: ChatMessage): void {
    if (this.#capNoticed) {
      return
    }
    this.#capNoticed = true
    this.#audit(
      channelId,
      message,
      `rate cap reached (${RATE_CAP}/min) — pausing auto-mod; matched "${message.author.displayName}" was NOT actioned`
    )
  }

  /** One audit line: a system message in the column (and the chat log) plus a console line. */
  #audit(channelId: string, sample: ChatMessage, text: string): void {
    console.log(`[auto-mod] ${channelId}: ${text}`)
    this.#noticeCount += 1
    this.#deps.emit({
      kind: 'message',
      channelId,
      message: {
        id: `automod-${this.#noticeCount}-${Date.now()}`,
        platform: sample.platform,
        channelId,
        timestamp: Date.now(),
        system: true,
        author: {
          id: 'auto-mod',
          name: 'auto-mod',
          displayName: '⛔ auto-mod',
          color: '#e8b339',
          badges: [],
          roles: { broadcaster: false, moderator: false }
        },
        fragments: [{ type: 'text', text }]
      }
    })
  }
}
