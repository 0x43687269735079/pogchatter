import {
  type AccountAgeSettings,
  type BanRule,
  type ChatAction,
  type ChatEvent,
  type ChatMessage,
  type Platform,
  type PrebanSettings,
  isHistoryMessage
} from '@shared/model'
import { isYouTubeMembershipCard } from '@shared/identity'
import { matchesExactName, matchesPattern } from '@shared/patternMatch'
import type { AccountAgeResolver, AgeUnknownReason } from '@main/accountAge/AccountAgeResolver'
import { ageVerdict, type CreationWindow } from '@main/accountAge/ageEvidence'
import type { UnattendedBanResult } from '@main/sources/ChatSource'
import { isUndoActionLabel } from '@main/sources/youtube/liveChatActions'

/**
 * Real auto-actions allowed per rolling window (dry-run verdicts take no slot). The cap exists so a
 * bad rule (e.g. a regex that matches everyone) can't mass-ban on a real account: when it trips,
 * matches are skipped (and retried after the window) instead of actioned. It also bounds the menu
 * reads: a real match holds a place under the cap from its first read until it ends, and at most
 * this many dry-run matches read at once.
 */
const RATE_CAP = 5
const RATE_WINDOW_MS = 60_000
/**
 * How far behind its chat's newest line a line may be and still be acted on, in the platform's own
 * time. A line older than that is a late delivery of old chat, whatever the local clock says.
 *
 * Known limit: no clock is read, so nothing checks the newest time itself. One live line carrying a
 * platform time far in the future becomes its chat's newest, and every later line there is refused
 * as old until the column closes (which forgets the chat's newest time).
 */
const STALE_AFTER_MS = 120_000
/** Authors remembered as flagged, per chat; that chat's least recently active dropped first. */
const AGE_MEMORY_CAP = 10_000
/** Authors remembered as banned, or as given a verdict, per chat; the oldest dropped first. */
const PREBAN_MEMORY_CAP = 10_000
/**
 * How long a chat whose menu was read and offered no ban is left alone: its matches read no menu
 * until then, and the next one after reads again (the account may have been made a moderator).
 */
const NO_BAN_MEMORY_MS = 60_000

export interface AutoModDeps {
  /** The current pre-ban settings (read per message — edits apply immediately). */
  settings(): PrebanSettings
  /**
   * The right-click actions available to the signed-in account for a message (role-gated), or
   * undefined when the menu couldn't be read.
   */
  getMessageActions(channelId: string, menuToken: string): Promise<ChatAction[] | undefined>
  /**
   * Ban the message's author with nobody confirming it. The platform side picks the one item it
   * can prove is the ban and calls `proceed` immediately before sending; it sends only on true.
   * Throws a user-facing Error on failure.
   */
  runUnattendedBan(
    channelId: string,
    menuToken: string,
    proceed: () => boolean
  ): Promise<UnattendedBanResult>
  /** Sink for the audit trail: system notices flow to the column and the chat log like any event. */
  emit(event: ChatEvent): void
  /** The current account-age settings (read per message); absent = no account-age flagging. */
  accountAge?: () => AccountAgeSettings
  /** Where account creation times come from; absent = no account-age flagging. */
  ages?: Pick<AccountAgeResolver, 'lookup' | 'disableFlagging'>
  /** Whether a column is still open (an age lookup can outlast it). Absent = always. */
  hasChannel?: (channelId: string) => boolean
}

/**
 * Whether a message may trigger any automatic action or flag. Never staff (the platform's or the
 * channel's), our own messages, system lines, YouTube membership and gift cards (announcements,
 * not chat), history (Twitch recent-messages backlog, YouTube's opening snapshot and replays: they
 * predate this session — the same author's next live message still counts, but history must not
 * re-trigger anything on every connect), a line whose id was built from its content (it names no
 * one line), or messages without an action menu. A caller also needs the line to be recent in its
 * chat's own time (`AutoMod.#eligible`), which refuses history again and any line whose time is
 * not the platform's.
 */
function eligible(message: ChatMessage): boolean {
  return !(
    message.system === true ||
    isYouTubeMembershipCard(message) ||
    message.self === true ||
    isHistoryMessage(message) ||
    message.syntheticId === true ||
    isStaff(message.author.roles) ||
    message.menuToken === undefined
  )
}

/** The channel's broadcaster or a moderator, or the platform's own staff. */
function isStaff(roles: ChatMessage['author']['roles']): boolean {
  return roles.broadcaster || roles.moderator || roles.staff === true
}

/** Delete every entry of `map` whose key matches. */
function deleteWhere(map: Map<string, unknown>, matches: (key: string) => boolean): void {
  for (const key of map.keys()) {
    if (matches(key)) {
      map.delete(key)
    }
  }
}

/** Remember `key` for a chat, dropping that chat's oldest entry once it holds too many. */
function remember(memory: Map<string, Set<string>>, channelId: string, key: string): void {
  const keys = memory.get(channelId) ?? new Set<string>()
  memory.set(channelId, keys)
  keys.add(key)
  if (keys.size > PREBAN_MEMORY_CAP) {
    const oldest = keys.values().next().value
    if (oldest !== undefined) {
      keys.delete(oldest)
    }
  }
}

function remembered(memory: Map<string, Set<string>>, channelId: string, key: string): boolean {
  return memory.get(channelId)?.has(key) === true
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
 * The "ban this user" action from a message's role-gated action menu, for unattended use: on
 * Twitch the stable `ban` id; on YouTube only "Hide user on this channel" as the moderator menu
 * carries it — icon `REMOVE_CIRCLE` on an item that runs one direct moderation call. Labels never
 * make an item eligible, so Remove, a timeout or a reworded item can't be taken for a ban; a label
 * can only rule one out, when it reads like the undo ("Unhide user", "Unban"). On YouTube there
 * must be exactly one such item: two leave no way to tell which is meant. Undefined when the
 * account can't moderate there (the menu only offers report/block) or the menu shape drifted.
 *
 * This screens the first menu read, for verdicts and notices. The ban itself is chosen again by
 * the platform side on a fresh read (see {@link AutoModDeps.runUnattendedBan}).
 */
export function banAction(actions: ChatAction[], platform: Platform): ChatAction | undefined {
  const eligible = actions.filter((action) => !isUndoActionLabel(action.label))
  if (platform === 'twitch') {
    return eligible.find((action) => action.id === 'ban')
  }
  const hides = eligible.filter(
    (action) => action.id === 'REMOVE_CIRCLE' && action.directModerate === true
  )
  return hides.length === 1 ? hides[0] : undefined
}

/**
 * One pre-ban match and what held when it was made. The menu read takes time, so the match is
 * checked against these again before anything is sent: a login change, a closed column, a paused
 * channel, pre-ban switched off or the rule removed all abandon it.
 */
export interface PrebanDecision {
  platform: Platform
  channelId: string
  /** `channelId|authorId`. */
  key: string
  /** The platform's login generation at match time (see `resetPermanentFailures`). */
  authEpoch: number
  /** Dry run was on at match time: this match may give a verdict but never acts. */
  startedDryRun: boolean
}

/**
 * What a match may do now, decided afresh at every checkpoint: nothing (`abandon`), give a dry-run
 * verdict, or ban, each under the rule the author matches at that moment.
 */
type Standing =
  | { kind: 'abandon' }
  | { kind: 'dry-run'; rule: BanRule }
  | { kind: 'execute'; rule: BanRule }

/** Why a menu read or a ban failed, whatever was thrown. */
interface ActionFailure {
  detail: string
  statusCode: number | undefined
}

/** A failure from anything a promise can reject with, including `null` and non-Errors. */
function actionFailure(error: unknown): ActionFailure {
  const fields: Record<string, unknown> =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {}
  const text = typeof error === 'string' ? error : fields['message']
  const statusCode = fields['statusCode']
  return {
    detail: typeof text === 'string' && text !== '' ? text : 'unknown error',
    statusCode: typeof statusCode === 'number' ? statusCode : undefined
  }
}

/** `"Display" (handle) (rule "pattern" — note)`, as the audit lines name a match. */
function matchLabel(message: ChatMessage, rule: BanRule): string {
  const who = `"${message.author.displayName}" (${message.author.name})`
  const why = `rule "${rule.pattern}"${rule.note !== undefined ? ` — ${rule.note}` : ''}`
  return `${who} (${why})`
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
  /**
   * Authors actually banned this session: chat → `channelId|authorId` keys, at most
   * {@link PREBAN_MEMORY_CAP} per chat (oldest forgotten first), dropped when the column closes.
   */
  readonly #actioned = new Map<string, Set<string>>()
  /**
   * Authors given a dry-run verdict, consulted only while dry-run is on: the verdict isn't
   * repeated per message, but flipping dry-run off re-actions these authors for real.
   */
  readonly #dryRunVerdicts = new Map<string, Set<string>>()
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
  /** Login generation per platform; a match made under an earlier one is abandoned. */
  readonly #authEpochs: Record<Platform, number> = { twitch: 0, youtube: 0 }
  #actionTimes: number[] = []
  /**
   * Real matches under way that have not claimed a rate slot: each holds a place under the cap
   * from admission until its ban claims the slot or the match ends, whichever comes first.
   */
  readonly #liveUnderWay = new Set<PrebanDecision>()
  /** Dry-run matches under way, at most {@link RATE_CAP}. */
  readonly #dryRunUnderWay = new Set<PrebanDecision>()
  #capNoticed = false
  /**
   * Chats whose menu was read and offered no ban, with when that stops being trusted (see
   * {@link NO_BAN_MEMORY_MS}). At most one entry per open chat: dropped when its column closes and
   * for every chat of a platform whose login changes.
   */
  readonly #noBanUntil = new Map<string, number>()
  #noticeCount = 0
  /**
   * Authors flagged as new accounts: chat → author id → their creation window. Least recently read
   * first within each chat, so the per-chat cap ({@link AGE_MEMORY_CAP}) drops the authors who
   * stopped chatting there, not the ones still talking. A chat is dropped when its column closes.
   */
  readonly #ageFlags = new Map<string, Map<string, CreationWindow>>()
  /**
   * Authors whose age flag a moderator cleared, so it isn't raised again: chat → author ids, at
   * most {@link PREBAN_MEMORY_CAP} per chat. Forgotten when flagging is switched off or the column
   * closes.
   */
  readonly #ageCleared = new Map<string, Set<string>>()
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
  /** Whether age flagging was on at the last look, so switching it off forgets the flags. */
  #ageWasOn = false
  /**
   * Each open chat's newest platform time seen on a live line, by anyone (see {@link #eligible}).
   * One number per chat, dropped when the column closes.
   */
  readonly #newestPlatformTs = new Map<string, number>()

  constructor(deps: AutoModDeps) {
    this.#deps = deps
  }

  /**
   * Forget a platform's 401/403 pauses (and its "can't moderate here" notices). Called when that
   * platform's auth changes: the pause exists because permission was gone, and the re-login the
   * failure message prescribes may have just restored it — the next match must retry. A match
   * still waiting on its menu was made as the previous login and is abandoned.
   */
  resetPermanentFailures(platform: Platform): void {
    this.#authEpochs[platform] += 1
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
    deleteWhere(this.#noBanUntil, (channelId) => channelId.startsWith(`${platform}:`))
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
   * notices, pending lookups), so a column reopened under the same id starts afresh and a lookup
   * made for the closed one answers for nothing. The authors remembered there as banned or given
   * a verdict are forgotten too; a reopened column judges them afresh, under the rate cap. Whether
   * its menu offered no ban is forgotten with it, so a reopened column reads its menu again.
   */
  retainChannels(open: readonly string[]): void {
    const kept = new Set(open)
    const closedChannel = (channelId: string): boolean => !kept.has(channelId)
    deleteWhere(this.#actioned, closedChannel)
    deleteWhere(this.#dryRunVerdicts, closedChannel)
    deleteWhere(this.#newestPlatformTs, closedChannel)
    deleteWhere(this.#noBanUntil, closedChannel)
    deleteWhere(this.#ageFlags, closedChannel)
    deleteWhere(this.#ageCleared, closedChannel)
    const closed = (key: string): boolean => !kept.has(key.slice(0, key.indexOf('|')))
    deleteWhere(this.#ageLookups, closed)
    for (const notice of this.#ageNoticed) {
      if (closed(notice)) {
        this.#ageNoticed.delete(notice)
      }
    }
  }

  /**
   * Consider one arriving message. Returns the (awaitable) handling promise; callers on the hot
   * event path fire-and-forget it.
   */
  onMessage(channelId: string, message: ChatMessage): Promise<void> {
    if (!this.#eligible(channelId, message)) {
      return Promise.resolve()
    }
    const settings = this.#deps.settings()
    const rule = settings.enabled ? matchBanRule(message, settings.rules) : undefined
    if (rule === undefined) {
      return this.#onAge(channelId, message)
    }
    if (this.#permanentFailures.has(channelId)) {
      // Pre-ban is paused here and decides nothing: a running age lookup may still flag.
      return Promise.resolve()
    }
    const key = `${channelId}|${message.author.id}`
    // A name rule decides about this author from here on: an age lookup still running for them
    // answers for nothing, whatever becomes of the match.
    this.#ageLookups.delete(key)
    if (remembered(this.#actioned, channelId, key) || this.#pending.has(key)) {
      return Promise.resolve()
    }
    if (settings.dryRun && remembered(this.#dryRunVerdicts, channelId, key)) {
      return Promise.resolve()
    }
    if ((this.#noBanUntil.get(channelId) ?? 0) > Date.now()) {
      // This chat's menu offered no ban moments ago; that was said once already.
      return Promise.resolve()
    }
    const decision: PrebanDecision = {
      platform: message.platform,
      channelId,
      key,
      authEpoch: this.#authEpochs[message.platform],
      startedDryRun: settings.dryRun
    }
    if (!this.#admit(message, decision)) {
      return Promise.resolve()
    }
    this.#pending.add(key)
    return this.#act(message, decision, rule)
  }

  /**
   * Whether a line may trigger anything here: it is recent in its chat's own time, and its author
   * and kind allow it (see {@link eligible}). Recent means a live line with a platform time no more
   * than {@link STALE_AFTER_MS} behind the newest such time this chat has shown. Every live line
   * with a platform time moves that newest time forward, whoever wrote it, eligible or not. The
   * local clock is not read.
   */
  #eligible(channelId: string, message: ChatMessage): boolean {
    if (isHistoryMessage(message) || message.platformTimestamp !== true) {
      return false
    }
    const seen = this.#newestPlatformTs.get(channelId) ?? Number.NEGATIVE_INFINITY
    const newest = Math.max(seen, message.timestamp)
    this.#newestPlatformTs.set(channelId, newest)
    return newest - message.timestamp <= STALE_AFTER_MS && eligible(message)
  }

  /**
   * Whether a new match may start its menu read now, taking a place if so. A real one needs room
   * under the action cap, counting the bans sent this window and the real matches still under way,
   * so no more start than the cap could act on; a dry-run one needs one of {@link RATE_CAP} places.
   * A match turned away is not remembered, so the author's next message tries again.
   */
  #admit(message: ChatMessage, decision: PrebanDecision): boolean {
    const underWay = decision.startedDryRun ? this.#dryRunUnderWay : this.#liveUnderWay
    const taken = decision.startedDryRun ? underWay.size : this.#recentBans() + underWay.size
    if (taken >= RATE_CAP) {
      this.#noticeCapOnce(decision.channelId, message)
      return false
    }
    this.#capNoticed = false
    underWay.add(decision)
    return true
  }

  /**
   * Carry out one match. Everything it does after the menu read is decided on how things stand
   * then, not when the message arrived; `matched` only names the rule if the menu read fails.
   */
  async #act(message: ChatMessage, decision: PrebanDecision, matched: BanRule): Promise<void> {
    const { channelId, key } = decision
    const menuToken = message.menuToken ?? ''
    // The rule a failure is reported under: the latest one a checkpoint matched.
    const current = { rule: matched }
    try {
      const actions = await this.#deps.getMessageActions(channelId, menuToken)
      const standing = this.#decide(message, decision)
      if (standing.kind === 'abandon') {
        return
      }
      current.rule = standing.rule
      if (actions === undefined || banAction(actions, decision.platform) === undefined) {
        // Only a menu that was read says the chat offers no ban; a failed read says nothing.
        if (actions !== undefined) {
          this.#noBanUntil.set(channelId, Date.now() + NO_BAN_MEMORY_MS)
        }
        this.#noticeNoPermsOnce(channelId, message, matchLabel(message, standing.rule))
        return
      }
      if (standing.kind === 'dry-run') {
        this.#recordVerdict(message, decision, standing.rule)
        return
      }
      await this.#sendBan(message, decision, current)
    } catch (error) {
      const label = matchLabel(message, current.rule)
      this.#onActionFailure(message, decision, label, actionFailure(error))
    } finally {
      this.#pending.delete(key)
      this.#liveUnderWay.delete(decision)
      this.#dryRunUnderWay.delete(decision)
    }
  }

  /**
   * What the match may do now. It is abandoned unless pre-ban is on, the login is the one it was
   * made under, the column is open, the channel is not paused and the author matches a rule now;
   * an abandoned match is dropped silently and the author isn't marked, so their next message is
   * judged afresh. Otherwise it gives a verdict when it was made in dry run (a verdict stays one
   * even if dry run was switched off since) or dry run is on now (a real match de-escalates), and
   * bans otherwise.
   */
  #decide(message: ChatMessage, decision: PrebanDecision): Standing {
    const settings = this.#deps.settings()
    if (
      !settings.enabled ||
      this.#authEpochs[decision.platform] !== decision.authEpoch ||
      this.#deps.hasChannel?.(decision.channelId) === false ||
      this.#permanentFailures.has(decision.channelId)
    ) {
      return { kind: 'abandon' }
    }
    const rule = matchBanRule(message, settings.rules)
    if (rule === undefined) {
      return { kind: 'abandon' }
    }
    return decision.startedDryRun || settings.dryRun
      ? { kind: 'dry-run', rule }
      : { kind: 'execute', rule }
  }

  /** Remember and audit a dry-run verdict. Verdicts take no rate slot. */
  #recordVerdict(message: ChatMessage, decision: PrebanDecision, rule: BanRule): void {
    remember(this.#dryRunVerdicts, decision.channelId, decision.key)
    this.#audit(decision.channelId, message, `DRY RUN — would ban ${matchLabel(message, rule)}`)
  }

  /**
   * The menu offers no ban that is safe to run unattended: a role-gated viewer menu (the account
   * can't moderate here), or a moderator menu whose ban item is missing, doubled or not carried
   * the expected way, or a menu that couldn't be read. Say so once per channel. No rate slot is
   * consumed and the author isn't marked, so gaining mod later re-actions them (once
   * {@link NO_BAN_MEMORY_MS} is over).
   */
  #noticeNoPermsOnce(channelId: string, message: ChatMessage, label: string): void {
    if (this.#noPermsNoticed.has(channelId)) {
      return
    }
    this.#noPermsNoticed.add(channelId)
    const why = 'found no ban action that is safe to run here'
    const hint = 'this account may not moderate this chat'
    this.#audit(channelId, message, `matched ${label} but ${why} (${hint}) — no action taken`)
  }

  /**
   * Send the ban for a match that passed the first menu read. The platform side reads the menu
   * again and asks the permit at the last moment, so nothing goes out on a stale match.
   */
  async #sendBan(
    message: ChatMessage,
    decision: PrebanDecision,
    current: { rule: BanRule }
  ): Promise<void> {
    const { channelId, key } = decision
    const permit = this.#sendPermit(message, decision, current)
    const result = await this.#deps.runUnattendedBan(channelId, message.menuToken ?? '', permit.ask)
    const label = matchLabel(message, current.rule)
    if (result === 'refused') {
      this.#noticeNoPermsOnce(channelId, message, label)
    }
    if (result === 'sent') {
      remember(this.#actioned, channelId, key)
      this.#audit(channelId, message, `banned ${label}`)
    }
    if (result === 'unconfirmed') {
      // It went out (its rate slot stays spent) but may not have taken effect: not marked banned,
      // so the author's next message is acted on again.
      const next = 'check the chat; their next message tries again'
      this.#audit(channelId, message, `ban not confirmed for ${label} — ${next}`)
    }
    if (result === 'abandoned' && permit.last?.kind === 'dry-run') {
      this.#recordVerdict(message, decision, permit.last.rule)
    }
  }

  /**
   * The last word before a ban is sent: true only while {@link #decide} still says ban, and then
   * the place the match has held under the cap since admission becomes its rate slot. Each answer
   * is decided afresh and kept in `last`, and the rule it matched becomes `current.rule`. Asked
   * again for the same ban (a retried request) it re-decides but takes no second slot; a slot
   * claimed by an earlier answer stays claimed, since the cap counts requests sent.
   */
  #sendPermit(
    message: ChatMessage,
    decision: PrebanDecision,
    current: { rule: BanRule }
  ): { ask: () => boolean; last: Standing | undefined } {
    let claimed = false
    const permit: { ask: () => boolean; last: Standing | undefined } = {
      last: undefined,
      ask: () => {
        const standing = this.#decide(message, decision)
        permit.last = standing
        if (standing.kind !== 'execute') {
          return false
        }
        current.rule = standing.rule
        if (claimed) {
          return true
        }
        this.#liveUnderWay.delete(decision)
        this.#actionTimes.push(Date.now())
        claimed = true
        return true
      }
    }
    return permit
  }

  #onActionFailure(
    message: ChatMessage,
    decision: PrebanDecision,
    label: string,
    failure: ActionFailure
  ): void {
    const { channelId } = decision
    const refused = failure.statusCode === 401 || failure.statusCode === 403
    // A refusal answers for the login that asked: after a login change it says nothing about the
    // current one, so it must not pause the channel.
    if (refused && this.#authEpochs[decision.platform] === decision.authEpoch) {
      // Permission is gone for good (until a re-login): stop retrying in this channel so a
      // chatty matched author can't saturate the rate cap or flood the column. Audited once.
      this.#permanentFailures.add(channelId)
      this.#audit(
        channelId,
        message,
        `failed to ban ${label}: ${failure.detail} — auto-mod is paused for this channel until re-login or restart`
      )
      return
    }
    // Not marked actioned: a transient failure retries on the author's next message.
    this.#audit(channelId, message, `failed to ban ${label}: ${failure.detail}`)
  }

  /**
   * Why this author's messages in this chat are flagged as a new account, while flagging is on and
   * their creation window is still certainly under the current threshold (so the flag ends as the
   * account ages, and follows a changed threshold); undefined otherwise. Read for each new message,
   * so an author's later lines arrive already flagged.
   */
  flagReasonFor(channelId: string, authorId: string): string | undefined {
    const settings = this.#syncAge()
    const flagged = this.#ageFlags.get(channelId)
    const created = flagged?.get(authorId)
    if (settings === undefined || flagged === undefined || created === undefined) {
      return undefined
    }
    flagged.delete(authorId)
    if (ageVerdict(created, settings.underDays, Date.now()) !== 'younger') {
      return undefined
    }
    flagged.set(authorId, created)
    return `account under ${days(settings.underDays)} old`
  }

  /**
   * A moderator cleared this author's flags in a chat. An author flagged as a new account there is
   * not looked up or flagged for it again; one who wasn't (only a watchlist term matched, perhaps
   * with the age lookup still running) can still be, since nobody has reviewed their age.
   *
   * Args:
   *   shown: Whether a buffered row showed the age flag. The flag can outlive this class's own
   *     record of it, which switching flagging off and on again forgets.
   */
  clearAgeFlag(channelId: string, authorId: string, shown: boolean): void {
    if (this.#syncAge() === undefined) {
      return
    }
    const flagged = this.#ageFlags.get(channelId)?.delete(authorId) === true
    if (flagged || shown) {
      remember(this.#ageCleared, channelId, authorId)
      this.#ageLookups.delete(`${channelId}|${authorId}`)
    }
  }

  /**
   * The current age settings when flagging is on. Switching it off forgets every flag (cleared ones
   * included), notice and pending lookup, and has the resolver drop its queued lookups and abort
   * the ones in flight.
   */
  #syncAge(): AccountAgeSettings | undefined {
    const settings = this.#deps.accountAge?.()
    const on = settings?.enabled === true && this.#deps.ages !== undefined
    if (!on && this.#ageWasOn) {
      this.#ageFlags.clear()
      this.#ageCleared.clear()
      this.#ageNoticed.clear()
      this.#ageLookups.clear()
      this.#deps.ages?.disableFlagging()
    }
    this.#ageWasOn = on
    return on ? settings : undefined
  }

  /**
   * Account-age flagging for a message no name rule matched: look up when the author's account was
   * created (without holding the message: delivery has already happened) and, when it is certainly
   * younger than the threshold, flag the author in this chat. Each author is looked up once at a
   * time per chat; an unknown age never flags. Lines replayed on a (re)connect arrive marked as
   * history by their source and never get here (see {@link eligible}).
   */
  #onAge(channelId: string, message: ChatMessage): Promise<void> {
    const settings = this.#syncAge()
    const ages = this.#deps.ages
    if (settings === undefined || ages === undefined) {
      return Promise.resolve()
    }
    const key = `${channelId}|${message.author.id}`
    const decided =
      this.#ageFlags.get(channelId)?.has(message.author.id) === true ||
      remembered(this.#ageCleared, channelId, message.author.id)
    if (decided || this.#ageLookups.has(key)) {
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
      // Settings, the login or the chat may have changed while the lookup ran, or a name rule may
      // have matched the author (each of which revokes its token); pre-ban may be acting on the
      // author right now, or have banned them: decide on how things are now.
      const settings = this.#syncAge()
      if (
        settings === undefined ||
        this.#ageLookups.get(key) !== token ||
        this.#deps.hasChannel?.(channelId) === false ||
        this.#pending.has(key) ||
        remembered(this.#actioned, channelId, key)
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
      this.#flagAuthor(channelId, message.author.id, lookup.created)
      const reason = `account under ${days(settings.underDays)} old`
      this.#deps.emit({ kind: 'authorFlag', channelId, authorId: message.author.id, reason })
    } finally {
      if (this.#ageLookups.get(key) === token) {
        this.#ageLookups.delete(key)
      }
    }
  }

  /**
   * Remember an author as flagged in a chat, as its most recently active; past
   * {@link AGE_MEMORY_CAP} in that chat its least recently active author is forgotten.
   */
  #flagAuthor(channelId: string, authorId: string, created: CreationWindow): void {
    const flagged = this.#ageFlags.get(channelId) ?? new Map<string, CreationWindow>()
    this.#ageFlags.set(channelId, flagged)
    flagged.delete(authorId)
    flagged.set(authorId, created)
    if (flagged.size > AGE_MEMORY_CAP) {
      const oldest = flagged.keys().next().value
      if (oldest !== undefined) {
        flagged.delete(oldest)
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

  /** How many bans were sent in the current rate window. */
  #recentBans(): number {
    const now = Date.now()
    this.#actionTimes = this.#actionTimes.filter((at) => now - at < RATE_WINDOW_MS)
    return this.#actionTimes.length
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
