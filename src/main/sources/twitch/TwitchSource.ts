import { ApiClient } from '@twurple/api'
import { ChatClient, type ChatClientOptions } from '@twurple/chat'
import type { ChatAction, ChatMessage, Platform, SendReply, UserProfile } from '@shared/model'
import { LiveMessageIds } from '@shared/identity'
import {
  BaseChatSource,
  type CurrentStream,
  type UnattendedBanResult
} from '@main/sources/ChatSource'
import { channelId, normalizeTarget } from '@main/sources/channelId'
import { debugLog } from '@main/debugLog'
import {
  decodeTwitchMenuToken,
  normalizeTwitchAnnouncement,
  normalizeTwitchCommunitySub,
  normalizeTwitchMessage,
  normalizeTwitchNotice,
  normalizeTwitchSub,
  normalizeTwitchSubGift,
  twitchClearTarget,
  type NormalizeOptions,
  type TwitchMenuContext,
  type TwitchUserNotice
} from '@main/sources/twitch/normalize'
import { fetchRecentMessages, parseRecentMessages } from '@main/sources/twitch/recentMessages'
import { splitChatMessage } from '@shared/splitMessage'
import { streamerKeyOf } from '@shared/streamerKey'
import type { EmoteEngine } from '@main/emotes/EmoteEngine'
import { TwitchAvatarProvider } from '@main/sources/twitch/TwitchAvatarProvider'
import { TwitchRewardProvider } from '@main/sources/twitch/TwitchRewardProvider'
import type { HelixFetch, TwitchAuthManager } from '@main/sources/twitch/TwitchAuthManager'
import type { TwitchBadgeProvider } from '@main/sources/twitch/TwitchBadgeProvider'
import type { TwitchCheermoteProvider } from '@main/sources/twitch/TwitchCheermoteProvider'
import type { TwitchEmoteProvider } from '@main/sources/twitch/TwitchEmoteProvider'
import { buildLiveStatus, type LiveStatus } from '@main/sources/liveStatus'
import { proxiedFetch } from '@main/net/proxy'

interface Unbindable {
  unbind(): void
}

/** The Helix art/catalog providers shared by every Twitch source. */
export interface TwitchHelixProviders {
  badges: TwitchBadgeProvider
  emotes: TwitchEmoteProvider
  cheermotes: TwitchCheermoteProvider
}

/** Where a raw IRC line reached us: the live socket, or the recent-messages backlog. */
export type TwitchRawLineSource = 'live' | 'recent-messages'

/** Per-column wiring that isn't a shared provider: live settings, raw capture, stored identity. */
export interface TwitchSourceOptions {
  /** Whether the recent-messages backlog is enabled; read per connect so a settings change applies. */
  twitchHistory: () => boolean
  /** Every raw IRC line, as it arrives, for capture/debugging. */
  rawSink?: (line: string, source: TwitchRawLineSource) => void
  /** The streamer key this column was already stored under, when it has one. */
  persistedStreamerKey?: string
}

/**
 * How long the backlog waits for this channel's third-party emotes before rendering. History rows
 * are tokenized once and never again, so emitting before the catalog lands leaves the whole backlog
 * permanently missing the channel's emotes; the cap stops a slow (or failed) load holding it for good.
 */
const HISTORY_EMOTE_WAIT_MS = 3_000

/** A sleep whose timer never holds the process open. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

/** How often to ask Helix whether the stream is live, plus per-cycle jitter so columns spread out. */
const LIVE_POLL_MS = 60_000
const LIVE_POLL_JITTER_MS = 5_000

/**
 * Cap on a say() round trip: twurple parks sends in a rate limiter that pauses while disconnected
 * and drops its queue on the next drop without settling the promises, which would otherwise hang
 * the renderer's IPC call forever.
 */
const SEND_TIMEOUT_MS = 10_000

/**
 * quit() can't cancel twurple's pending internal auth-retry (`await delay(...)` then
 * `_ircClient.reconnect()` in its NOTICE handler), which silently revives a quit client as a live
 * IRC connection. The retries are a *chain* — each failed revival schedules the next, with
 * fibonacci delays capped at 120s — so a single re-quit can land while the client sits
 * disconnected inside a pending delay and miss the next revival. Re-quit every 125s (just past
 * the longest delay) a few times; a quit that lands while connected ends the chain.
 */
const ORPHAN_REQUIT_MS = 125_000
const ORPHAN_REQUIT_LIMIT = 5

/** Remembered community-gift batch ids (each one suppresses its per-recipient notice spam). */
const COMMUNITY_GIFT_IDS_MAX = 200

/** Cap on reward redemptions buffered for name back-fill while the catalog is still loading. */
const PENDING_REWARDS_MAX = 100

/**
 * The moderation actions Twitch offers a moderator/broadcaster, each a distinct Helix call (there
 * is no per-message menu endpoint like YouTube's, and report/block have no public API). The
 * timeout durations mirror Twitch's own web-client presets (10s … 1 day).
 */
const MOD_ACTIONS: ChatAction[] = [
  { id: 'remove', label: 'Remove message', destructive: true },
  {
    id: 'timeout',
    label: 'Timeout user',
    destructive: true,
    timeoutDurations: [10, 60, 600, 1800, 3600, 86400]
  },
  { id: 'ban', label: 'Ban user', destructive: true }
]

/**
 * Wording for a long message that failed part-way through. The composer refills with the whole draft
 * on failure, so the user has to be told which parts are already in the channel — otherwise resending
 * posts them twice.
 */
function partialSendError(sent: number, total: number, reason: string): string {
  return (
    `Sent ${sent} of ${total} parts, then failed: ${reason}. ` +
    'The rest was not sent — delete what already posted before sending again.'
  )
}

/** Map a failed Helix moderation call to a user-facing error. */
function actionError(error: unknown, label: string): Error {
  // twurple's HttpStatusCodeError; duck-typed so @twurple/api-call isn't a direct dependency.
  const statusCode = (error as { statusCode?: unknown }).statusCode
  if (statusCode === 401 || statusCode === 403) {
    // Keep the status on the user-facing error: AutoMod reads it to tell a permanent
    // permission failure (stop retrying) from a transient one.
    return Object.assign(
      new Error(
        `Twitch refused the ${label} (${statusCode}) — log out and back in to Twitch to grant ` +
          'the moderation permissions, and check that your account mods this channel'
      ),
      { statusCode }
    )
  }
  return new Error(
    `Twitch ${label} failed: ${error instanceof Error ? error.message : String(error)}`
  )
}

/**
 * The reason in a Helix error answer (`{"error", "status", "message"}`), else its HTTP status.
 * The request has been answered by then, so a body that can't be read only loses the reason.
 */
async function helixErrorReason(response: Response): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await response.text())
    const message = (parsed as { message?: unknown } | null)?.message
    if (typeof message === 'string' && message !== '') {
      return message
    }
  } catch {
    // Fall through to the status.
  }
  return `HTTP ${response.status}`
}

/** The broadcast Helix last reported live. */
interface LiveBroadcast {
  viewers: number
  streamId: string
  startedAt: number
  title: string
  /** Helix `game_name`: the category, `''` when none is set. */
  category: string
}

/**
 * Reads a Twitch channel's chat over IRC. Connects anonymously (read-only) when
 * logged out, or authenticated (read + send) once {@link TwitchAuthManager} has
 * credentials. Reconnect after login to switch modes.
 */
export class TwitchSource extends BaseChatSource {
  readonly id: string
  readonly platform: Platform = 'twitch'
  readonly #login: string
  readonly #emotes: EmoteEngine
  readonly #auth: TwitchAuthManager
  readonly #badges: TwitchBadgeProvider
  readonly #twitchEmotes: TwitchEmoteProvider
  readonly #cheermotes: TwitchCheermoteProvider
  #client: ChatClient | undefined
  #listeners: Unbindable[] = []
  #roomId: string | undefined
  #echoCount = 0
  #api: ApiClient | undefined
  // Whether disconnect() initiated the current quit — a "manual" disconnect we didn't ask for is
  // twurple quitting internally (e.g. after an IRC password error) and must surface as an error.
  #intentionalQuit = false
  // One re-login hint per connect when the Helix mod check is rejected for missing scopes.
  #modScopeNoticeShown = false
  // The Helix moderator check for the logged-in user (keyed by user id; shared as a promise so
  // concurrent right-clicks don't race duplicate Helix lookups). Only a "moderator" answer is kept
  // for the login; any other answer is dropped once it arrives, so the next check asks again.
  #modStatus: { userId: string; isMod: Promise<boolean | undefined> } | undefined
  readonly #avatars = new TwitchAvatarProvider(
    () => this.#apiClient(),
    // Avatars resolve after the author's first messages already rendered; announce each one so
    // the buffered rows get back-filled instead of keeping the placeholder forever.
    (login, avatarUrl) => {
      this.emitAuthorUpdate(login, avatarUrl)
    }
  )
  // Channel-points reward names (UUID → title) for this channel, read once from Twitch's public
  // GraphQL catalog since IRC carries only the reward id. Anonymous; no auth needed.
  readonly #rewards = new TwitchRewardProvider()
  // The catalog loads asynchronously: a redemption that lands before it does is emitted with generic
  // wording and remembered here, then back-filled with its title via a `replace` once it resolves.
  #rewardsReady = false
  #pendingRewards: ChatMessage[] = []
  // Bumped on every connect/disconnect so a catalog load from a superseded connection (the same
  // source instance is reused across login/reconnect/re-add) can't flush a newer connection's queue.
  #rewardGeneration = 0
  // Announced community-gift batch ids — Twitch follows "X is gifting N subs" with N individual
  // gift notices carrying the same msg-param-community-gift-id, which would spam the column.
  // Bounded so a very long session can't grow it unboundedly.
  readonly #announcedCommunityGifts = new Set<string>()
  // Latest Helix stream-live poll result; undefined = not live (or never polled / logged out).
  #live: LiveBroadcast | undefined
  #liveTimer: NodeJS.Timeout | undefined
  // Bumped on every connect/disconnect so a stale poll chain (or in-flight call) stops itself.
  #pollGeneration = 0
  // Bumped on every connect/disconnect so an in-flight recent-messages fetch from a superseded
  // connection can't emit history into a newer one.
  #historyGeneration = 0
  // Ids of chat messages Twitch itself delivered over this source's IRC connections: the only ids
  // a reply may name as its parent (the history service and the renderer are not Twitch). Bounded
  // (LIVE_IDS_PER_CHAT, oldest forgotten first); kept across reconnects, since a reconnect does not
  // make an id less Twitch's, and gone with the source when its column is removed.
  readonly #liveIds = new LiveMessageIds()
  readonly #historyEnabled: () => boolean
  readonly #rawSink: ((line: string, source: TwitchRawLineSource) => void) | undefined
  readonly #persistedStreamerKey: string | undefined

  constructor(
    login: string,
    emotes: EmoteEngine,
    auth: TwitchAuthManager,
    helix: TwitchHelixProviders,
    options: TwitchSourceOptions
  ) {
    super()
    this.#login = normalizeTarget('twitch', login)
    this.#emotes = emotes
    this.#auth = auth
    this.#badges = helix.badges
    this.#twitchEmotes = helix.emotes
    this.#cheermotes = helix.cheermotes
    this.#historyEnabled = options.twitchHistory
    this.#rawSink = options.rawSink
    this.#persistedStreamerKey = options.persistedStreamerKey
    this.id = channelId('twitch', login)
  }

  async connect(): Promise<void> {
    this.setStatus({ state: 'connecting' })
    this.#intentionalQuit = false
    this.#modScopeNoticeShown = false
    this.#announcedCommunityGifts.clear()
    const options: ChatClientOptions = { channels: [this.#login] }
    const provider = this.#auth.getAuthProvider()
    if (provider !== undefined) {
      options.authProvider = provider
    }
    const client = new ChatClient(options)
    this.#client = client
    void this.#loadBadges()
    // Pre-load the reward catalog by login (available upfront, unlike the numeric room id) so a
    // redemption message can be named the moment it arrives; back-fill any that raced the load.
    this.#rewardsReady = false
    this.#pendingRewards = []
    this.#rewardGeneration += 1
    const rewardGeneration = this.#rewardGeneration
    void this.#rewards.ensureChannel(this.#login).then(() => {
      this.#flushPendingRewards(rewardGeneration)
    })

    this.#listeners = [
      // Every inbound IRC line, ahead of twurple's typed dispatch: it feeds the raw capture sink,
      // and carries the USERNOTICEs twurple parses no event for. One client joins one channel, so
      // every line here belongs to this column.
      client.irc.onAnyMessage((msg) => {
        const line = msg.rawLine
        if (line !== undefined) {
          this.#rawSink?.(line, 'live')
        }
        if (msg.command === 'USERNOTICE' && msg.tags.get('msg-id') === 'anongiftpaidupgrade') {
          this.#anonGiftUpgrade(msg.tags)
        }
        // The room state sent on join names the room, so a quiet column signed out (no Helix
        // lookup) gets its emote scope without waiting for a chat message. A settings change can
        // send one without the tag; that leaves the room as it was.
        const roomStateRoom = msg.command === 'ROOMSTATE' ? msg.tags.get('room-id') : undefined
        if (roomStateRoom !== undefined && roomStateRoom !== '') {
          this.#takeRoomId(roomStateRoom)
        }
      }),
      client.onConnect(() => {
        this.#setConnected()
      }),
      client.onJoin((channel) => {
        if (this.#matches(channel)) {
          this.#setConnected()
        }
      }),
      client.onJoinFailure((channel, reason) => {
        if (this.#matches(channel)) {
          this.setStatus({ state: 'error', message: `Join failed: ${reason}` })
        }
      }),
      client.onDisconnect((manually, reason) => {
        if (manually && this.#intentionalQuit) {
          this.setStatus({ state: 'offline' })
        } else if (manually) {
          // ircv3 quits on its own after an IRC password error and never retries — keep a more
          // specific auth error already on the column (onTokenFetchFailure fires first).
          if (this.currentStatus.state !== 'error') {
            this.setStatus({
              state: 'error',
              message: reason?.message ?? 'Twitch closed the connection — try logging in again'
            })
          }
        } else if (reason) {
          this.setStatus({ state: 'error', message: reason.message })
        } else {
          this.setStatus({ state: 'connecting' })
        }
      }),
      client.onMessage((channel, _user, text, msg) => {
        if (!this.#matches(channel)) {
          return
        }
        const roomId = msg.channelId ?? undefined
        if (roomId !== undefined) {
          this.#takeRoomId(roomId)
        }
        const message = normalizeTwitchMessage(this.id, text, msg, this.#normalizeOptions())
        message.fragments = this.#emotes.tokenize(message.fragments, 'twitch', this.#roomId)
        this.#liveIds.add(message.id)
        this.emitMessage(message)
        this.#bufferPendingReward(message)
      }),
      client.onSub((channel, _user, subInfo, msg) => {
        if (this.#matches(channel)) {
          this.#emitUserNotice(
            normalizeTwitchSub(this.id, subInfo, msg, 'sub', this.#normalizeOptions())
          )
        }
      }),
      client.onResub((channel, _user, subInfo, msg) => {
        if (this.#matches(channel)) {
          this.#emitUserNotice(
            normalizeTwitchSub(this.id, subInfo, msg, 'resub', this.#normalizeOptions())
          )
        }
      }),
      client.onSubGift((channel, _user, subInfo, msg) => {
        if (!this.#matches(channel)) {
          return
        }
        // Part of an announced community gift: the batch line already represents it. Twitch
        // tags a batch's per-recipient notices with the announcement's
        // msg-param-community-gift-id, so matching by id never swallows a genuine standalone
        // gift — counting would, whenever a reconnect ate part of a batch.
        const batchId = msg.tags.get('msg-param-community-gift-id')
        if (batchId !== undefined && this.#announcedCommunityGifts.has(batchId)) {
          return
        }
        this.#emitUserNotice(
          normalizeTwitchSubGift(this.id, subInfo, msg, this.#normalizeOptions())
        )
      }),
      client.onCommunitySub((channel, _user, subInfo, msg) => {
        if (!this.#matches(channel)) {
          return
        }
        const batchId = msg.tags.get('msg-param-community-gift-id')
        if (batchId !== undefined) {
          this.#rememberCommunityGift(batchId)
        }
        this.#emitUserNotice(
          normalizeTwitchCommunitySub(this.id, subInfo, msg, this.#normalizeOptions())
        )
      }),
      client.onRaid((channel, _user, raidInfo, msg) => {
        const plural = raidInfo.viewerCount === 1 ? 'viewer' : 'viewers'
        this.#notice(
          channel,
          msg,
          `${raidInfo.displayName} is raiding with ${raidInfo.viewerCount} ${plural}`
        )
      }),
      client.onAnnouncement((channel, _user, _info, msg) => {
        if (this.#matches(channel)) {
          this.#emitUserNotice(
            normalizeTwitchAnnouncement(this.id, msg.text ?? '', msg, this.#normalizeOptions())
          )
        }
      }),
      client.onPrimePaidUpgrade((channel, _user, subInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${subInfo.displayName} converted from a Prime sub to a paid sub`
        )
      }),
      client.onGiftPaidUpgrade((channel, _user, subInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${subInfo.displayName} continued their gift sub from ${subInfo.gifterDisplayName}`
        )
      }),
      client.onStandardPayForward((channel, _user, forwardInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${forwardInfo.displayName} is paying forward a gift sub to ${forwardInfo.recipientDisplayName}`
        )
      }),
      client.onCommunityPayForward((channel, _user, forwardInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${forwardInfo.displayName} is paying forward their gift sub to the community`
        )
      }),
      client.onSubExtend((channel, _user, subInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${subInfo.displayName} extended their subscription (${subInfo.months} months)`
        )
      }),
      client.onBitsBadgeUpgrade((channel, _user, upgradeInfo, msg) => {
        this.#notice(
          channel,
          msg,
          `${upgradeInfo.displayName} earned a new bits badge (${upgradeInfo.threshold} bits)`
        )
      }),
      // Each removal carries the time Twitch sent it, when its line has one.
      client.onMessageRemove((channel, messageId, msg) => {
        if (this.#matches(channel)) {
          this.emitClear(twitchClearTarget({ messageId }, msg.tags))
        }
      }),
      // CLEARCHAT: a ban/timeout purges the target user's lines; without a target, the whole chat.
      client.onTimeout((channel, _user, _duration, msg) => {
        if (!this.#matches(channel)) {
          return
        }
        const userId = msg.targetUserId
        if (userId !== null) {
          this.emitClear(twitchClearTarget({ userId }, msg.tags))
        }
      }),
      client.onBan((channel, _user, msg) => {
        if (!this.#matches(channel)) {
          return
        }
        const userId = msg.targetUserId
        if (userId !== null) {
          this.emitClear(twitchClearTarget({ userId }, msg.tags))
        }
      }),
      client.onChatClear((channel, msg) => {
        if (this.#matches(channel)) {
          this.emitClear(twitchClearTarget({}, msg.tags))
        }
      }),
      // Twitch acknowledges sends only by rejecting them via NOTICE; surface those so the
      // optimistic local echo isn't mistaken for a delivered message.
      client.onMessageFailed((channel, reason) => {
        if (this.#matches(channel)) {
          this.#systemNotice(`Message not sent — ${reason}`)
        }
      }),
      client.onNoPermission((channel) => {
        if (this.#matches(channel)) {
          this.#systemNotice('Message not sent — no permission in this channel')
        }
      }),
      client.onMessageRatelimit((channel) => {
        if (this.#matches(channel)) {
          this.#systemNotice('Message not sent — rate limited, slow down')
        }
      }),
      client.onAuthenticationFailure((text) => {
        this.setStatus({ state: 'error', message: `Twitch auth failed: ${text}` })
        void this.#auth.handleAuthFailure()
      }),
      // Fires when the auth provider can't produce a token for the IRC password (e.g. revoked
      // tokens); ircv3 then quits without retrying, so surface it and poke the auth manager.
      client.onTokenFetchFailure((error) => {
        this.setStatus({ state: 'error', message: `Twitch auth failed: ${error.message}` })
        void this.#auth.handleAuthFailure()
      })
    ]

    client.connect()

    // Twitch serves no chat history on JOIN; fetch a recent-messages backlog (best-effort) so the
    // column isn't empty until the first live line, mirroring Chatterino. Fired after connect() so
    // it can never delay or fail the IRC connection.
    this.#historyGeneration += 1
    if (this.#historyEnabled()) {
      void this.#loadHistory(this.#historyGeneration)
    }

    // Stream-live polling is Helix-backed, so logged-out columns keep the plain 'connected' chip.
    // connect() runs again after login (the reconnect flow), which starts the poll then.
    this.#pollGeneration += 1
    if (this.#auth.isLoggedIn) {
      void this.#pollLive(this.#pollGeneration)
    }
  }

  /**
   * Fetch and emit the channel's recent-messages backlog (best-effort). The generation guard drops a
   * superseded connection's in-flight fetch; a fetch failure simply yields no history. Emitted through
   * the same tokenize + emit steps as a live message so history renders identically.
   */
  async #loadHistory(generation: number): Promise<void> {
    try {
      const lines = await fetchRecentMessages(this.#login)
      if (generation !== this.#historyGeneration) {
        return
      }
      for (const line of lines) {
        this.#rawSink?.(line, 'recent-messages')
      }
      // Resolve the room id first (logged-in only — logged-out can't, and would just fail an unauthed
      // Helix call) so history rows tokenize with the channel's emotes, not only the global set.
      const roomId = this.#auth.isLoggedIn ? await this.#ensureRoomId() : this.#roomId
      if (generation !== this.#historyGeneration) {
        return
      }
      if (roomId !== undefined) {
        // …and then wait for that channel's emotes to actually load (see HISTORY_EMOTE_WAIT_MS).
        await Promise.race([
          this.#emotes.whenChannelLoaded({ platform: 'twitch', channelId: roomId }),
          delay(HISTORY_EMOTE_WAIT_MS)
        ])
        if (generation !== this.#historyGeneration) {
          return
        }
      }
      for (const message of parseRecentMessages(lines, this.id, this.#normalizeOptions())) {
        message.fragments = this.#emotes.tokenize(message.fragments, 'twitch', roomId)
        this.emitMessage(message)
      }
    } catch (error) {
      // History is best-effort and must never disturb the live session.
      debugLog('twitch', 'recent-messages history load failed', {
        login: this.#login,
        error: String(error)
      })
    }
  }

  async disconnect(): Promise<void> {
    this.#intentionalQuit = true
    for (const listener of this.#listeners) {
      listener.unbind()
    }
    this.#listeners = []
    const client = this.#client
    this.#client = undefined
    if (client !== undefined) {
      client.quit()
      // See ORPHAN_REQUIT_MS: a pending internal auth-retry can revive this client after quit(),
      // and @twurple/chat 8.1.4 offers no teardown that cancels it — re-quit on an interval so a
      // revived orphan (whose retry chain a single re-quit can miss) doesn't hold an IRC
      // connection and hammer Twitch for the rest of the session.
      let requits = 0
      const requitTimer = setInterval(() => {
        requits += 1
        client.quit()
        if (requits >= ORPHAN_REQUIT_LIMIT) {
          clearInterval(requitTimer)
        }
      }, ORPHAN_REQUIT_MS)
      requitTimer.unref()
    }
    // Re-check the moderator role on the next connect (login changes reconnect the source).
    this.#modStatus = undefined
    this.#pollGeneration += 1
    this.#historyGeneration += 1
    // Invalidate any in-flight reward-catalog load and drop buffered redemptions, so a removed or
    // reconnecting source emits no stale back-fill replacements.
    this.#rewardGeneration += 1
    this.#rewardsReady = false
    this.#pendingRewards = []
    if (this.#liveTimer !== undefined) {
      clearTimeout(this.#liveTimer)
      this.#liveTimer = undefined
    }
    this.#live = undefined
    this.#avatars.stop()
    this.setStatus({ state: 'offline' })
  }

  emoteScope(): { platform: Platform; channelId: string } | undefined {
    return this.#roomId === undefined ? undefined : { platform: 'twitch', channelId: this.#roomId }
  }

  /**
   * The streamer identity this column groups under (donation dedup, per-streamer totals). A column
   * stored with a key keeps it, so a rename can't split one streamer's history in two.
   */
  streamerKey(): string {
    return this.#persistedStreamerKey ?? streamerKeyOf('twitch', this.#login)
  }

  async send(text: string, reply?: SendReply): Promise<void> {
    if (!this.#auth.isLoggedIn) {
      throw new Error('Log in to Twitch to send messages')
    }
    const client = this.#client
    if (client === undefined || !client.isConnected) {
      throw new Error('Not connected to Twitch — message not sent')
    }
    // Split an over-long message ourselves, on grapheme boundaries: twurple would otherwise cut it
    // on a raw UTF-16 index and tear an emoji in half (see splitChatMessage). Sequential so the
    // parts arrive in order — twurple fans its own chunks out with Promise.all, which doesn't.
    const chunks = splitChatMessage(text)
    if (chunks.length === 0) {
      // Whitespace only: the splitter trims each part away to nothing. Say so rather than reporting
      // success for a message that was never put on the wire.
      throw new Error('Message is empty — nothing to send')
    }
    for (const [index, chunk] of chunks.entries()) {
      // Re-check per part: a disconnect (or a reconnect, which builds a fresh ChatClient) between
      // parts would otherwise keep posting to the client we quit, and echo it as delivered.
      if (this.#client !== client || !client.isConnected) {
        throw new Error(partialSendError(index, chunks.length, 'the connection dropped'))
      }
      try {
        await this.#say(client, chunk, reply)
      } catch (error) {
        if (index === 0) {
          throw error
        }
        throw new Error(
          partialSendError(
            index,
            chunks.length,
            error instanceof Error ? error.message : String(error)
          )
        )
      }
    }
  }

  /** Deliver one already-within-limit message, bounded by {@link SEND_TIMEOUT_MS}, and echo it. */
  async #say(client: ChatClient, text: string, reply?: SendReply): Promise<void> {
    const replyTo = reply?.parentId
    // Decided here, where the line goes out, from what this source received: the caller's word
    // that the parent is a real message is not enough, and a reply publishes its parent's id.
    if (replyTo !== undefined && !this.#liveIds.has(replyTo)) {
      throw new Error(
        'That message did not arrive live in this session, so it can’t be replied to — ' +
          'message not sent'
      )
    }
    let timer: NodeJS.Timeout | undefined
    let timedOut = false
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error('Twitch send timed out — message not sent'))
      }, SEND_TIMEOUT_MS)
    })
    const delivery = client.say(this.#login, text, replyTo !== undefined ? { replyTo } : undefined)
    // The race below abandons `delivery` when the timeout wins, so observe it separately:
    // twurple's rate limiter can hold a send past the timeout and still deliver it, so a late
    // success echoes after all (otherwise the user resends a duplicate); a late rejection is
    // swallowed (the renderer already saw the timeout) so it never reaches unhandledRejection.
    void delivery.then(
      () => {
        if (timedOut) {
          this.#echo(text, reply)
        }
      },
      () => {}
    )
    try {
      await Promise.race([delivery, timeout])
    } finally {
      clearTimeout(timer)
    }
    // Twitch IRC doesn't echo your own messages back over your connection, so surface the sent
    // message locally. say() resolving only means the line was handed to the socket — Twitch
    // sends no positive ack, so this echo can still overstate delivery (rejections arrive later
    // as NOTICEs via the onMessageFailed/onNoPermission/onMessageRatelimit handlers above).
    this.#echo(text, reply)
  }

  /**
   * Right-click moderation actions for a message: remove / timeout / ban, offered only when the
   * signed-in account can moderate this channel — the broadcaster always can; anyone else per
   * Helix's moderated-channels list (a "moderator" answer is kept per login, any other is asked
   * again next time). Empty when logged out or for viewers (Twitch's report/block flows are
   * web-only); undefined when the moderator check could not be made. Best-effort UI, like the
   * YouTube menu.
   */
  async getMessageActions(menuToken: string): Promise<ChatAction[] | undefined> {
    let context: TwitchMenuContext
    try {
      context = decodeTwitchMenuToken(menuToken)
    } catch {
      return []
    }
    const canModerate = await this.#canModerate()
    if (canModerate !== true) {
      return canModerate === undefined ? undefined : []
    }
    // Sub/gift cards come from USERNOTICEs, which Helix cannot delete — offer only the
    // user-targeted actions there.
    return context.noDelete === true
      ? MOD_ACTIONS.filter((action) => action.id !== 'remove')
      : MOD_ACTIONS
  }

  /**
   * Run one of {@link getMessageActions}'s actions via Helix: delete the message, or ban/time out
   * its author. Throws a user-facing Error on failure; a 401/403 means the stored login predates
   * the moderation scopes (or the role is gone), so it tells the user to log out and back in.
   */
  async runMessageAction(
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<void> {
    const target = decodeTwitchMenuToken(menuToken)
    const userId = this.#auth.userId
    const api = this.#apiClient()
    if (userId === undefined || api === undefined) {
      throw new Error('Log in to Twitch to use moderation actions')
    }
    const label = MOD_ACTIONS.find((action) => action.id === actionId)?.label.toLowerCase()
    if (label === undefined) {
      throw new Error(`Unknown Twitch chat action "${actionId}"`)
    }
    // A ban with a duration is a timeout; without one it's permanent.
    const ban: { user: string; duration?: number } = { user: target.userId }
    if (actionId === 'timeout') {
      if (timeoutSeconds === undefined) {
        throw new Error('Pick a timeout duration')
      }
      ban.duration = timeoutSeconds
    }
    const roomId = await this.#ensureRoomId()
    if (roomId === undefined) {
      throw new Error(`Could not resolve the Twitch id for "${this.#login}" — try again`)
    }
    try {
      // Moderation endpoints read moderator_id from the calling user's context, so run as the
      // logged-in user (for the broadcaster the two ids simply coincide).
      await api.asUser(userId, async (ctx) => {
        if (actionId === 'remove') {
          await ctx.moderation.deleteChatMessages(roomId, target.messageId)
        } else {
          await ctx.moderation.banUser(roomId, ban)
        }
      })
    } catch (error) {
      throw actionError(error, `${label} for ${target.userLogin}`)
    }
  }

  /**
   * Ban a message's author with nobody confirming it (pre-ban). Twitch has one fixed ban call, so
   * there is no menu item to pick; what the ban needs (the moderator check, the room id, a valid
   * token, refreshed here if it is due) is resolved first. `proceed` is asked after all of that,
   * and the ban is one Helix request made with nothing awaited in between, so a switch to dry run
   * or off reaches every ban not yet sent. A false answer sends nothing (`abandoned`). `refused`
   * when the signed-in account can't ban here, or changed or logged out while this was being
   * prepared.
   *
   * The request is sent once. A network failure or a 5xx answers `unconfirmed`: the ban may have
   * taken effect, so it is never resent here. A 401/403 throws {@link actionError}'s refusal (with
   * its status); any other answer throws Twitch's reason.
   */
  async runUnattendedBan(menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult> {
    const target = decodeTwitchMenuToken(menuToken)
    const userId = this.#auth.userId
    if (userId === undefined || (await this.#canModerate()) !== true) {
      return 'refused'
    }
    const roomId = await this.#ensureRoomId()
    if (roomId === undefined) {
      throw new Error(`Could not resolve the Twitch id for "${this.#login}" — try again`)
    }
    const accessToken = await this.#auth.accessToken()
    const clientId = this.#auth.clientId
    if (accessToken === undefined || clientId === undefined || this.#auth.userId !== userId) {
      return 'refused'
    }
    const query = new URLSearchParams({ broadcaster_id: roomId, moderator_id: userId })
    const init: RequestInit = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ data: { user_id: target.userId } })
    }
    if (!proceed()) {
      return 'abandoned'
    }
    let response: Response
    try {
      response = await proxiedFetch(`https://api.twitch.tv/helix/moderation/bans?${query}`, init)
    } catch (error) {
      debugLog('twitch', 'unattended ban unconfirmed: no answer', { error: String(error) })
      return 'unconfirmed'
    }
    if (response.status >= 500) {
      debugLog('twitch', 'unattended ban unconfirmed', { status: response.status })
      return 'unconfirmed'
    }
    if (!response.ok) {
      const reason = new Error(await helixErrorReason(response))
      throw actionError(
        Object.assign(reason, { statusCode: response.status }),
        `ban user for ${target.userLogin}`
      )
    }
    return 'sent'
  }

  /**
   * Platform profile for the user card, via Helix users: display name, login, avatar, account
   * creation date, bio, and channel URL. Logged-in only (Helix needs a user token); undefined when
   * the lookup fails. Follower count is omitted — Helix gates it behind a moderator-only endpoint.
   */
  async getUserProfile(userId: string): Promise<UserProfile | undefined> {
    const api = this.#auth.isLoggedIn ? this.#apiClient() : undefined
    if (api === undefined) {
      return undefined
    }
    try {
      const user = await api.users.getUserById(userId)
      if (user === null) {
        return undefined
      }
      const profile: UserProfile = {
        platform: 'twitch',
        userId: user.id,
        displayName: user.displayName,
        handle: user.name,
        url: `https://www.twitch.tv/${user.name}`,
        createdAt: user.creationDate.getTime()
      }
      if (user.profilePictureUrl !== '') {
        profile.avatarUrl = user.profilePictureUrl
      }
      if (user.description !== '') {
        profile.description = user.description
      }
      return profile
    } catch {
      // Best-effort, like the rest of the card — the renderer shows what it already has.
      return undefined
    }
  }

  /** The normalize context shared by chat messages and USERNOTICE events (subs/gifts). */
  #normalizeOptions(): NormalizeOptions {
    return {
      resolveBadge: (setId, version) => this.#badges.resolve(this.#roomId, setId, version),
      // Avatars are Helix-backed, so only resolve (and queue lookups) while logged in.
      resolveAvatar: this.#auth.isLoggedIn ? (login) => this.#avatars.resolve(login) : undefined,
      selfUserId: this.#auth.userId,
      cheermotes: {
        names: () => this.#cheermotes.names(this.#roomId),
        resolve: (name, bits) => this.#cheermotes.resolve(this.#roomId, name, bits)
      },
      resolveReward: (rewardId) => this.#rewards.resolve(this.#login, rewardId)
    }
  }

  /**
   * Remember a redemption still missing its reward name (the catalog hadn't loaded when it arrived),
   * so {@link #flushPendingRewards} can back-fill the title once it does. Bounded; a no-op once the
   * catalog is ready (later redemptions resolve their name at normalize time).
   */
  #bufferPendingReward(message: ChatMessage): void {
    if (
      !this.#rewardsReady &&
      message.reward !== undefined &&
      message.reward.name === undefined &&
      this.#pendingRewards.length < PENDING_REWARDS_MAX
    ) {
      this.#pendingRewards.push(message)
    }
  }

  /**
   * The reward catalog finished loading: re-emit each buffered redemption as a `replace` carrying its
   * now-known title, so a row first shown with generic wording updates in place. Redemptions whose id
   * still isn't in the catalog keep the generic wording.
   */
  #flushPendingRewards(generation: number): void {
    // A disconnect/reconnect superseded the load this `.then` belongs to: it must not mark the new
    // connection ready or drain its (different) pending queue — the worst case being an old failed
    // load clearing a redemption the newer, successful load could have named.
    if (generation !== this.#rewardGeneration) {
      return
    }
    this.#rewardsReady = true
    const pending = this.#pendingRewards
    this.#pendingRewards = []
    for (const message of pending) {
      const reward = message.reward
      if (reward === undefined) {
        continue
      }
      const name = this.#rewards.resolve(this.#login, reward.id)
      if (name !== undefined) {
        this.emitReplace({ ...message, reward: { id: reward.id, name } })
      }
    }
  }

  /** Remember an announced batch id, keeping the set bounded across a very long session. */
  #rememberCommunityGift(batchId: string): void {
    this.#announcedCommunityGifts.add(batchId)
    if (this.#announcedCommunityGifts.size > COMMUNITY_GIFT_IDS_MAX) {
      const oldest = this.#announcedCommunityGifts.values().next().value
      if (oldest !== undefined) {
        this.#announcedCommunityGifts.delete(oldest)
      }
    }
  }

  /** Tokenize third-party emotes into a sub/gift notice's body and emit it like any message. */
  #emitUserNotice(message: ChatMessage): void {
    message.fragments = this.#emotes.tokenize(message.fragments, 'twitch', this.#roomId)
    this.emitMessage(message)
  }

  /**
   * `anongiftpaidupgrade` — a viewer continuing a sub that was gifted to them anonymously. twurple
   * parses no event for it, so it is built here from the USERNOTICE's own tags and emitted as the
   * same kind of system line as the gift-upgrade notice twurple does surface. The tags name the
   * *continuing* viewer; the anonymity belongs to the original gifter. No menu token: the line is a
   * notice, not a message to moderate.
   */
  #anonGiftUpgrade(tags: ReadonlyMap<string, string>): void {
    this.#echoCount += 1
    const login = tags.get('login') ?? ''
    const name = tags.get('display-name') || login || 'Someone'
    this.#emitUserNotice({
      id: tags.get('id') ?? `anon-upgrade-${this.id}-${this.#echoCount}-${Date.now()}`,
      platform: 'twitch',
      channelId: this.id,
      timestamp: Date.now(),
      author: {
        id: tags.get('user-id') ?? '',
        name: login,
        displayName: name,
        badges: [],
        roles: { broadcaster: false, moderator: false }
      },
      fragments: [
        { type: 'text', text: `${name} is continuing the gift sub they got from an anonymous user` }
      ],
      system: true
    })
  }

  /** Emit a USERNOTICE-derived system line (raid, sub upgrade, pay-forward, …) for this channel. */
  #notice(channel: string, msg: TwitchUserNotice, text: string): void {
    if (this.#matches(channel)) {
      this.#emitUserNotice(normalizeTwitchNotice(this.id, msg, text, this.#normalizeOptions()))
    }
  }

  /**
   * The broadcast Helix last reported live. Keyed by start time and stream id, so the per-stream
   * log sorts by date and two streams on one day stay apart. Undefined while offline or logged out
   * (Helix needs a token), where the log falls back to a dated file.
   */
  currentStream(): CurrentStream | undefined {
    if (this.#live === undefined) {
      return undefined
    }
    const started = new Date(this.#live.startedAt).toISOString()
    const stamp = `${started.slice(0, 10)}_${started.slice(11, 13)}${started.slice(14, 16)}`
    const stream: CurrentStream = {
      key: `${stamp}_${this.#live.streamId}`,
      startedAt: this.#live.startedAt
    }
    if (this.#live.title !== '') {
      stream.title = this.#live.title
    }
    return stream
  }

  /** Report the joined room as live (with viewers) when the Helix poll says so, else plain connected. */
  #setConnected(): void {
    if (this.#live === undefined) {
      this.setStatus({ state: 'connected' })
    } else {
      this.setStatus(this.#liveStatus(this.#live))
    }
  }

  /** The live status for a Helix broadcast: viewers, title, category and start time. */
  #liveStatus(live: LiveBroadcast): LiveStatus {
    return buildLiveStatus({
      viewers: live.viewers,
      title: live.title,
      category: live.category,
      startedAt: live.startedAt
    })
  }

  /**
   * Ask Helix whether the stream is live (IRC says nothing about stream state), apply the result,
   * and reschedule. The generation check stops a chain orphaned by disconnect()/reconnect.
   */
  async #pollLive(generation: number): Promise<void> {
    const api = this.#apiClient()
    if (api === undefined) {
      return
    }
    try {
      const stream = await api.streams.getStreamByUserName(this.#login)
      if (generation === this.#pollGeneration) {
        this.#live =
          stream === null
            ? undefined
            : {
                viewers: stream.viewers,
                streamId: stream.id,
                startedAt: stream.startDate.getTime(),
                title: stream.title,
                category: stream.gameName
              }
        this.#applyLiveStatus()
      }
    } catch {
      // Transient Helix failure — keep the current status and re-check next cycle.
    }
    if (generation === this.#pollGeneration) {
      this.#liveTimer = setTimeout(
        () => void this.#pollLive(generation),
        LIVE_POLL_MS + Math.random() * LIVE_POLL_JITTER_MS
      )
    }
  }

  /**
   * Flip the status between connected/live per the latest poll, emitting only on change. Anything
   * else (an error from a join failure, connecting, offline) wins — the join handlers re-report
   * the live state once the room settles.
   */
  #applyLiveStatus(): void {
    const status = this.currentStatus
    if (status.state === 'connected' && this.#live !== undefined) {
      this.setStatus(this.#liveStatus(this.#live))
    } else if (status.state === 'live') {
      // setStatus drops an unchanged status, so a title or category change alone is still sent.
      this.setStatus(
        this.#live === undefined ? { state: 'connected' } : this.#liveStatus(this.#live)
      )
    }
  }

  /**
   * Whether the signed-in account can moderate this channel (broadcaster, or the Helix check);
   * undefined when the check could not be made (see {@link #checkModStatus}).
   */
  async #canModerate(): Promise<boolean | undefined> {
    const userId = this.#auth.userId
    if (userId === undefined) {
      return false
    }
    if (this.#auth.userName?.toLowerCase() === this.#login) {
      return true
    }
    if (this.#modStatus?.userId !== userId) {
      this.#modStatus = { userId, isMod: this.#checkModStatus(userId) }
    }
    return this.#modStatus.isMod
  }

  /**
   * Whether the user mods this channel, per Helix "Get Moderated Channels"; false too when Helix
   * refuses the check (401/403: the login lacks the scope until a re-login). Undefined when the
   * check could not be made (no client or room id, a network or other failure). Only a true
   * answer stays in {@link #modStatus}.
   */
  async #checkModStatus(userId: string): Promise<boolean | undefined> {
    try {
      const api = this.#apiClient()
      const roomId = await this.#ensureRoomId()
      if (api === undefined || roomId === undefined) {
        this.#modStatus = undefined
        return undefined
      }
      const channels = await api.moderation.getModeratedChannelsPaginated(userId).getAll()
      const isMod = channels.some((channel) => channel.id === roomId)
      if (!isMod) {
        // The account may be made a moderator mid-stream: the next check asks Helix again.
        this.#modStatus = undefined
      }
      return isMod
    } catch (error) {
      // A 401/403 means the stored login predates `user:read:moderated_channels` — without the
      // hint a real moderator just sees an empty menu with no way to discover the re-login fix.
      const statusCode = (error as { statusCode?: unknown }).statusCode
      if ((statusCode === 401 || statusCode === 403) && !this.#modScopeNoticeShown) {
        this.#modScopeNoticeShown = true
        this.#systemNotice(
          `Twitch refused the moderator check (${statusCode}) — log out and back in to Twitch ` +
            'to grant the moderation permissions'
        )
      }
      // Don't cache the failure — a transient error (or a re-login) gets a fresh check on the
      // next menu open.
      this.#modStatus = undefined
      return statusCode === 401 || statusCode === 403 ? false : undefined
    }
  }

  /** Lazy Helix client for moderation calls, backed by the self-refreshing auth provider. */
  #apiClient(): ApiClient | undefined {
    if (this.#api === undefined) {
      const provider = this.#auth.getAuthProvider()
      if (provider === undefined) {
        return undefined
      }
      // The provider reads live manager state, so one client stays valid across token refreshes.
      this.#api = new ApiClient({ authProvider: provider })
    }
    return this.#api
  }

  /** A Helix fetcher bound to this source's auth manager (fresh token + one-shot 401/403 recovery). */
  #helix(): HelixFetch {
    return (url) => this.#auth.helixFetch(url)
  }

  /** Load Twitch badge images from Helix once logged in (global now; channel art when the room id is known). */
  async #loadBadges(): Promise<void> {
    if (!this.#auth.isLoggedIn) {
      return
    }
    const helix = this.#helix()
    await this.#badges.ensureGlobal(helix)
    await this.#cheermotes.ensureGlobal(helix)
    // Resolve the room id from Helix up front rather than waiting for the first message, so a
    // quiet channel (e.g. a Twitch streamer simulcasting on YouTube) still loads its emotes.
    await this.#ensureRoomId()
    if (this.#roomId !== undefined) {
      await this.#badges.ensureChannel(this.#roomId, helix)
      await this.#cheermotes.ensureChannel(this.#roomId, helix)
      void this.#loadChannelEmotes(this.#roomId)
    }
  }

  /**
   * Take the room id the live chat connection reported, from a chat message or the join room
   * state, and load that room's emotes and badges when it is new. Never fed from the backlog.
   */
  #takeRoomId(roomId: string): void {
    if (roomId === this.#roomId) {
      return
    }
    this.#roomId = roomId
    this.#emotes.ensureChannel('twitch', roomId)
    void this.#loadChannelBadges(roomId)
    void this.#loadChannelEmotes(roomId)
  }

  /** This channel's numeric user/room id, resolved (and remembered) via Helix on first need. */
  async #ensureRoomId(): Promise<string | undefined> {
    if (this.#roomId !== undefined) {
      return this.#roomId
    }
    const resolved = await this.#resolveRoomId()
    // A chat message may have set the id while the lookup was in flight; keep the first one.
    if (resolved !== undefined && this.#roomId === undefined) {
      this.#roomId = resolved
      this.#emotes.ensureChannel('twitch', resolved)
    }
    return this.#roomId
  }

  /** Look up this channel's numeric user/room id via Helix (needed by the emote providers). */
  async #resolveRoomId(): Promise<string | undefined> {
    try {
      const response = await this.#auth.helixFetch(
        `https://api.twitch.tv/helix/users?login=${encodeURIComponent(this.#login)}`
      )
      if (response === undefined || !response.ok) {
        return undefined
      }
      const body = (await response.json()) as { data?: Array<{ id?: string }> }
      return body.data?.[0]?.id
    } catch {
      return undefined
    }
  }

  /**
   * Load this channel's badge art with a fresh Helix token — the room id can arrive hours after
   * connect (first message in a quiet channel), past the connect-time token's ~4h expiry.
   */
  async #loadChannelBadges(roomId: string): Promise<void> {
    const helix = this.#helix()
    await this.#badges.ensureChannel(roomId, helix)
    await this.#cheermotes.ensureChannel(roomId, helix)
  }

  /** Fetch this channel's Twitch native emotes into the engine (for the input picker). */
  async #loadChannelEmotes(roomId: string): Promise<void> {
    // undefined = the fetch failed (keep any existing catalog); [] = a valid empty result (clear a
    // stale one). See TwitchEmoteProvider.fetchChannel.
    const emotes = await this.#twitchEmotes.fetchChannel(roomId, this.#helix())
    if (emotes !== undefined) {
      this.#emotes.setTwitchChannel(roomId, emotes)
    }
  }

  /** Re-fetch this channel's native (Helix) emotes; the third-party ones are refreshed by the engine. */
  async refreshEmotes(): Promise<void> {
    if (this.#roomId !== undefined) {
      await this.#loadChannelEmotes(this.#roomId)
    }
  }

  #echo(text: string, reply?: SendReply): void {
    const name = this.#auth.userName ?? 'you'
    this.#echoCount += 1
    const message: ChatMessage = {
      id: `echo-${this.id}-${this.#echoCount}-${Date.now()}`,
      platform: 'twitch',
      channelId: this.id,
      timestamp: Date.now(),
      self: true,
      author: {
        // The numeric Helix id, like every real message — so user-activity/monitoring/profile
        // lookups keyed on author.id also match your own lines.
        id: this.#auth.userId ?? name,
        name,
        displayName: name,
        badges: [],
        roles: { broadcaster: false, moderator: false }
      },
      fragments: this.#emotes.tokenize([{ type: 'text', text }], 'twitch', this.#roomId)
    }
    // Twitch echoes nothing back over the sender's connection, so carry the reply/thread context the
    // renderer supplied — the echoed line then renders as a threaded reply (quote + indicator).
    if (reply !== undefined) {
      message.reply = {
        parentId: reply.parentId,
        parentAuthor: reply.parentAuthor ?? '',
        parentText: reply.parentText ?? ''
      }
      if (reply.threadId !== undefined) {
        message.reply.threadId = reply.threadId
        if (reply.threadAuthor !== undefined) {
          message.reply.threadAuthor = reply.threadAuthor
        }
      }
    }
    this.emitMessage(message)
  }

  /** Surface an asynchronous Twitch send rejection (NOTICE) as a system line in the column. */
  #systemNotice(text: string): void {
    this.#echoCount += 1
    this.emitMessage({
      id: `notice-${this.id}-${this.#echoCount}-${Date.now()}`,
      platform: 'twitch',
      channelId: this.id,
      timestamp: Date.now(),
      author: {
        id: 'twitch-system',
        name: 'system',
        displayName: '⚠ Twitch',
        color: '#ff5c5c',
        badges: [],
        roles: { broadcaster: false, moderator: false }
      },
      fragments: [{ type: 'text', text }],
      system: true
    })
  }

  #matches(channel: string): boolean {
    return channel.replace(/^#/, '').toLowerCase() === this.#login
  }
}
