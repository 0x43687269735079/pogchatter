import type {
  AccountAgeRule,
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
import { matchAgeRule } from '@main/accountAge/ageEvidence'

/**
 * Auto-actions (real or dry-run) allowed per rolling window. The cap exists so a bad rule (e.g. a
 * regex that matches everyone) can't mass-ban on a real account: when it trips, matches are skipped
 * (and retried after the window) instead of actioned.
 */
const RATE_CAP = 5
const RATE_WINDOW_MS = 60_000
/**
 * Account-age rules act only on messages at most this old (by the platform's timestamp): a reload
 * or reconnect can replay earlier lines, and those predate the author's arrival being noticed.
 */
const AGE_FRESH_MS = 120_000
/** "Couldn't tell this account's age" is said at most once per chat and reason in this window. */
const AGE_NOTICE_INTERVAL_MS = 10 * 60_000
/** Authors remembered for account-age decisions (flags, timeouts, dry-run verdicts), oldest first out. */
const AGE_MEMORY_CAP = 10_000
const DAY_MS = 86_400_000

export interface AutoModDeps {
  /** The current pre-ban settings (read per message — edits apply immediately). */
  settings(): PrebanSettings
  /** The right-click actions available to the signed-in account for a message (role-gated). */
  getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[]>
  /**
   * Run one of those actions; a timeout takes one of the durations it offers. Throws a user-facing
   * Error on failure.
   */
  runMessageAction(
    channelId: string,
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<void>
  /** Sink for the audit trail: system notices flow to the column and the chat log like any event. */
  emit(event: ChatEvent): void
  /** The current account-age settings (read per message); absent = no account-age rules. */
  accountAge?: () => AccountAgeSettings
  /** Where account creation times come from; absent = no account-age rules. */
  ages?: Pick<AccountAgeResolver, 'lookup'>
  /** Whether a column is still open (an age lookup can outlast it). Absent = always. */
  hasChannel?: (channelId: string) => boolean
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
 * Whether a message may trigger any automatic action. Never staff (the platform's or the channel's),
 * our own messages, system lines, history (Twitch recent-messages backlog, YouTube's opening
 * snapshot: they predate this session — the same author's next live message still counts, but
 * history must not re-trigger actions on every connect), or messages without an action menu.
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

/** The timeout action from a message's action menu (the one offering durations), if any. */
export function timeoutAction(actions: ChatAction[]): ChatAction | undefined {
  return actions.find(
    (action) => action.timeoutDurations !== undefined && action.timeoutDurations.length > 0
  )
}

/** "1 day", "7 days": a rule's threshold for audit lines and flag reasons. */
function days(count: number): string {
  return `${count} ${count === 1 ? 'day' : 'days'}`
}

/** "10s", "10m", "24h": a timeout length for audit lines. */
function duration(seconds: number): string {
  if (seconds % 3600 === 0) {
    return `${seconds / 3600}h`
  }
  return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`
}

/** What an automatic action needs to know beyond the message: see {@link AutoMod}'s `#act`. */
interface ActionPlan {
  /** Why, for the audit line: the rule. */
  why: string
  /** "ban" / "time out for 10m", and its past tense. */
  verb: string
  done: string
  /** The action to run from the menu, with its duration for a timeout; undefined if not offered. */
  pick(actions: ChatAction[]): { action: ChatAction; seconds?: number } | undefined
  /** Why the menu can't do it although the account moderates here (audited; no action). */
  refusal?(actions: ChatAction[]): string | undefined
  /** Whether this rule family is in dry-run now (read at action time). */
  dryRun(): boolean
  /** Record a dry-run verdict, so it isn't repeated per message. */
  onDryRun(): void
  /** Record that the action ran. */
  onDone(): void
}

/**
 * Pre-ban auto-moderation: bans a known-bad author on their first message in any chat the
 * signed-in account moderates (see {@link PrebanSettings} for the safety posture). Runs in the
 * main process on the normalized message stream, so it works with the renderer busy or hidden.
 *
 * Every decision is auditable: real bans, dry-run verdicts, missing permissions, and rate-cap
 * skips all emit a system line into the column (which also lands in the chat log when enabled)
 * plus a `[auto-mod]` console line.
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
  /** Authors an account-age highlight flagged, `channelId|authorId` → reason. */
  readonly #ageFlags = new Map<string, string>()
  /** Account-age decisions already taken, `channelId|authorId` → until when (ms) they stand. */
  readonly #ageDone = new Map<string, number>()
  /** When each "couldn't tell an account's age" notice (`channelId|reason`) was last given. */
  readonly #ageNoticeAt = new Map<string, number>()
  /** The account-age settings the remembered decisions were taken under (JSON). */
  #ageSettingsSeen = ''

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
  }

  /**
   * Consider one arriving message. Returns the (awaitable) handling promise; callers on the hot
   * event path fire-and-forget it.
   */
  onMessage(channelId: string, message: ChatMessage): Promise<void> {
    const settings = this.#deps.settings()
    if (!eligible(message)) {
      return Promise.resolve()
    }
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
    return this.#act(channelId, message, key, {
      why: `rule "${rule.pattern}"${rule.note !== undefined ? ` — ${rule.note}` : ''}`,
      verb: 'ban',
      done: 'banned',
      pick: (actions) => {
        const action = banAction(actions)
        return action === undefined ? undefined : { action }
      },
      dryRun: () => this.#deps.settings().dryRun,
      onDryRun: () => this.#dryRunVerdicts.add(key),
      onDone: () => this.#actioned.add(key)
    })
  }

  async #act(
    channelId: string,
    message: ChatMessage,
    key: string,
    plan: ActionPlan
  ): Promise<void> {
    const menuToken = message.menuToken
    const who = `"${message.author.displayName}" (${message.author.name})`
    const why = plan.why
    try {
      const actions = await this.#deps.getMessageActions(channelId, menuToken ?? '')
      const refusal = plan.refusal?.(actions)
      if (refusal !== undefined) {
        this.#audit(channelId, message, `matched ${who} (${why}) but ${refusal} — no action taken`)
        return
      }
      const picked = plan.pick(actions)
      if (picked === undefined) {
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
      if (plan.dryRun()) {
        plan.onDryRun()
        this.#audit(channelId, message, `DRY RUN — would ${plan.verb} ${who} (${why})`)
        return
      }
      if (picked.seconds === undefined) {
        await this.#deps.runMessageAction(channelId, menuToken ?? '', picked.action.id)
      } else {
        await this.#deps.runMessageAction(
          channelId,
          menuToken ?? '',
          picked.action.id,
          picked.seconds
        )
      }
      plan.onDone()
      this.#audit(channelId, message, `${plan.done} ${who} (${why})`)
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
          `failed to ${plan.verb} ${who} (${why}): ${detail} — auto-mod is paused for this channel until re-login or restart`
        )
        return
      }
      // Not marked actioned: a transient failure retries on the author's next message.
      this.#audit(channelId, message, `failed to ${plan.verb} ${who} (${why}): ${detail}`)
    } finally {
      this.#pending.delete(key)
    }
  }

  /**
   * The reason an account-age highlight flagged this author in this chat, while the rule set that
   * flagged them is still the current one; undefined otherwise. Read for each new message, so an
   * author's later lines arrive already flagged.
   */
  flagReasonFor(channelId: string, authorId: string): string | undefined {
    this.#syncAgeSettings()
    return this.#ageFlags.get(`${channelId}|${authorId}`)
  }

  /** Forget account-age decisions taken under other settings (a changed rule set starts afresh). */
  #syncAgeSettings(): AccountAgeSettings | undefined {
    const settings = this.#deps.accountAge?.()
    const seen = JSON.stringify(settings ?? null)
    if (seen !== this.#ageSettingsSeen) {
      this.#ageSettingsSeen = seen
      this.#ageFlags.clear()
      this.#ageDone.clear()
    }
    return settings
  }

  /**
   * Account-age rules for a message no name rule matched: look up when the author's account was
   * created (without holding the message: delivery has already happened) and apply the strictest
   * rule it is certainly younger than. Only fresh live lines count, each author once per chat per
   * rule set (a timeout again after it ends). Unknown age never acts.
   */
  #onAge(channelId: string, message: ChatMessage): Promise<void> {
    const settings = this.#syncAgeSettings()
    const ages = this.#deps.ages
    if (
      settings === undefined ||
      !settings.enabled ||
      settings.rules.length === 0 ||
      ages === undefined
    ) {
      return Promise.resolve()
    }
    if (message.timestamp < Date.now() - AGE_FRESH_MS) {
      return Promise.resolve()
    }
    const key = `${channelId}|${message.author.id}`
    const until = this.#ageDone.get(key)
    if (
      this.#actioned.has(key) ||
      this.#pending.has(key) ||
      this.#permanentFailures.has(channelId) ||
      (until !== undefined && until > Date.now())
    ) {
      return Promise.resolve()
    }
    this.#pending.add(key)
    return this.#ageLookup(channelId, message, key, ages)
  }

  async #ageLookup(
    channelId: string,
    message: ChatMessage,
    key: string,
    ages: Pick<AccountAgeResolver, 'lookup'>
  ): Promise<void> {
    let rule: AccountAgeRule | undefined
    try {
      const lookup = await ages.lookup(message.platform, channelId, message.author.id)
      // Settings, the chat, or a pre-ban may have changed while the lookup ran: decide on now.
      const settings = this.#syncAgeSettings()
      if (
        settings === undefined ||
        !settings.enabled ||
        this.#deps.hasChannel?.(channelId) === false ||
        this.#actioned.has(key)
      ) {
        return
      }
      if (!lookup.ok) {
        this.#noticeUnknownAge(channelId, message, lookup.reason)
        return
      }
      const match = matchAgeRule(lookup.created, settings.rules, Date.now())
      if (match.kind !== 'match') {
        return
      }
      rule = match.rule
    } finally {
      this.#pending.delete(key)
    }
    await this.#applyAgeRule(channelId, message, key, rule)
  }

  async #applyAgeRule(
    channelId: string,
    message: ChatMessage,
    key: string,
    rule: AccountAgeRule
  ): Promise<void> {
    const reason = `account under ${days(rule.underDays)} old`
    const action = rule.action
    if (action.kind === 'highlight') {
      this.#remember(this.#ageDone, key, Number.POSITIVE_INFINITY)
      this.#remember(this.#ageFlags, key, reason)
      this.#deps.emit({ kind: 'authorFlag', channelId, authorId: message.author.id, reason })
      const who = `"${message.author.displayName}" (${message.author.name})`
      this.#audit(channelId, message, `flagged ${who} for review (${reason})`)
      return
    }
    if (this.#rateLimited()) {
      this.#noticeCapOnce(channelId, message)
      return
    }
    this.#capNoticed = false
    this.#pending.add(key)
    const dryRun = (): boolean => this.#deps.accountAge?.().dryRun !== false
    // A dry-run verdict or a refusal stands for this rule set; a timeout until it ends.
    const settle = (ms: number): void => {
      this.#remember(this.#ageDone, key, Date.now() + ms)
    }
    if (action.kind === 'ban') {
      await this.#act(channelId, message, key, {
        why: reason,
        verb: 'ban',
        done: 'banned',
        pick: (actions) => {
          const ban = banAction(actions)
          return ban === undefined ? undefined : { action: ban }
        },
        dryRun,
        onDryRun: () => settle(Number.POSITIVE_INFINITY),
        onDone: () => this.#actioned.add(key)
      })
      return
    }
    const seconds = action.seconds
    await this.#act(channelId, message, key, {
      why: reason,
      verb: `time out for ${duration(seconds)}`,
      done: `timed out for ${duration(seconds)}`,
      pick: (actions) => {
        const timeout = timeoutAction(actions)
        return timeout?.timeoutDurations?.includes(seconds) === true
          ? { action: timeout, seconds }
          : undefined
      },
      refusal: (actions) => {
        const timeout = timeoutAction(actions)
        if (timeout === undefined || timeout.timeoutDurations?.includes(seconds) === true) {
          return undefined
        }
        settle(DAY_MS)
        return `a ${duration(seconds)} timeout isn't offered here`
      },
      dryRun,
      onDryRun: () => settle(Number.POSITIVE_INFINITY),
      onDone: () => settle(seconds * 1000)
    })
  }

  /** Tell the chat, at most once per reason per 10 minutes, that an age couldn't be checked. */
  #noticeUnknownAge(channelId: string, message: ChatMessage, reason: AgeUnknownReason): void {
    const text: Partial<Record<AgeUnknownReason, string>> = {
      'logged-out': 'sign in to Twitch so account ages can be checked',
      unavailable: 'account ages can only be read where this account moderates the live chat',
      unrecognized: 'YouTube worded an account’s join date in a way that isn’t understood',
      overloaded: 'too many new chatters to check at once; some were skipped'
    }
    const line = text[reason]
    const noticeKey = `${channelId}|${reason}`
    const last = this.#ageNoticeAt.get(noticeKey)
    if (line === undefined || (last !== undefined && Date.now() - last < AGE_NOTICE_INTERVAL_MS)) {
      return
    }
    this.#remember(this.#ageNoticeAt, noticeKey, Date.now())
    this.#audit(channelId, message, `account-age rules: ${line} — no action taken`)
  }

  /** Set a bounded map entry, dropping the oldest past {@link AGE_MEMORY_CAP}. */
  #remember<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key)
    map.set(key, value)
    if (map.size > AGE_MEMORY_CAP) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) {
        map.delete(oldest)
      }
    }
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
