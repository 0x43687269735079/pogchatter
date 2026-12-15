import type { Innertube, YT } from 'youtubei.js'
import type {
  ChatAction,
  ChatMessage,
  Fragment,
  Platform,
  SendReply,
  SourceStatus,
  UserModerationActivity,
  UserProfile
} from '@shared/model'
import { streamerKeyOf } from '@shared/streamerKey'
import {
  BaseChatSource,
  type CurrentStream,
  type StreamTarget,
  type UnattendedBanResult
} from '@main/sources/ChatSource'
import { channelId, normalizeTarget } from '@main/sources/channelId'
import { debugLog, devFlag } from '@main/debugLog'
import type { EmoteEngine } from '@main/emotes/EmoteEngine'
import { isAuthError } from '@main/sources/youtube/authError'
import { type LiveChatHandlers, LiveChatReader } from '@main/sources/youtube/liveChatReader'
import { parseChannelActivity, parseReplyThread } from '@main/sources/youtube/normalize'
import { liveUrl } from '@main/sources/youtube/urls'
import { emojiSendMap, toResolvedEmotes } from '@main/sources/youtube/youtubeEmoji'
import { YouTubeSignaler } from '@main/sources/youtube/YouTubeSignaler'
import type { YouTubeAuthManager } from '@main/sources/youtube/YouTubeAuthManager'
import { parseUpdatedMetadata } from '@main/sources/youtube/updatedMetadata'
import { type JoinedTextResult, readJoinedText } from '@main/accountAge/ageEvidence'
import { PanelRequestSkipped, PanelScheduler } from '@main/accountAge/PanelScheduler'
import { buildLiveStatus } from '@main/sources/liveStatus'
import { withRequestSignal } from '@main/net/requestSignal'
import { RequestSlot } from '@main/RequestSlot'

// The reverse-engineered push "signaler" drives a live chat's updates in real time, with
// adaptive polling as the fallback. On by default; it's best-effort, so any failure just leaves the
// poller in charge. Set POGCHATTER_YT_SIGNALER_DEBUG=1 to log its lifecycle to stdout (dev builds
// only; see devFlag).

const OFFLINE_POLL_MS = 60_000
const ENDED_POLL_MS = 120_000
const STATUS_POLL_MS = 30_000
// Once the announced start is reached (or passed), check this often until the stream is actually live.
const IMMINENT_POLL_MS = 5_000
// How long past the announced start the imminent cadence holds before falling back to the normal
// poll — a late or abandoned premiere must not be hit every 5s for hours (bot-flagging risk).
const IMMINENT_WINDOW_MS = 10 * 60_000
// Consecutive not-live status polls required before declaring the stream over. A single response
// with neither is_live nor is_upcoming can be a transient InnerTube glitch or youtubei.js parse
// drift (the reader's end detection needs two misses for the same reason), and for a fixed-video
// column a premature end is terminal.
const STATUS_END_CONFIRM_POLLS = 2
const STATUS_FAILURE_THRESHOLD = 3
// Consecutive status-poll failures double the next delay up to this cap, so a deleted or
// unreachable video isn't hammered at the waiting-room cadence indefinitely.
const STATUS_BACKOFF_MAX_MS = 60_000
// Live viewers and likes (`/updated_metadata`): the watch page asks every ~5s, but one request per
// live column every 30s (+ up to 3s jitter) is plenty for a status chip and keeps many columns
// light; after a failure the next try waits a minute.
const METADATA_POLL_MS = 30_000
const METADATA_JITTER_MS = 3_000
const METADATA_RETRY_MS = 60_000
/** The longest wait between metadata requests, whatever the server suggests. */
const METADATA_MAX_DELAY_MS = 5 * 60_000
/** A metadata request that hasn't answered by then is aborted and counts as failed. */
const METADATA_DEADLINE_MS = 15_000
/** How long an aborted metadata request has to end before it is reported as not stopping. */
const METADATA_ABORT_GRACE_MS = 2_000
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
/** Longest description kept on a user-card profile; channel descriptions can run to pages. */
const PROFILE_DESCRIPTION_MAX = 300
const NOT_CONNECTED = 'Not connected to this chat — wait for it to reconnect'
/** The last {@link StreamTarget.revision} taken, by any source. */
let lastTargetRevision = 0

/** What `/updated_metadata` said about one live video. */
interface LiveMeta {
  videoId: string
  /** The token for the next request; absent to start again from the video id. */
  continuation?: string
  viewers?: number
  likes?: number
}

/**
 * Who a lifecycle reads as: the login (the auth manager's identity epoch) that was current when
 * it was opened, and the anonymous client when nobody was signed in then. Signed in, the client
 * is not kept here: it is asked from the auth manager for each request.
 */
interface Reading {
  epoch: number
  anonymous?: Innertube
}

/**
 * Reads a YouTube channel's (or a specific video's) live chat, wrapped in a
 * lifecycle state machine: offline → waiting room → live → ended, plus replay.
 * Chat is read via {@link LiveChatReader} (raw InnerTube), not youtubei.js's
 * LiveChat class.
 *
 * A monotonic generation token guards the async lifecycle: `connect()`/`disconnect()`
 * bump it and every awaited step re-checks it, so a disconnect (e.g. channel removal)
 * while a `/live` resolve, `getInfo`, or reader poll is in flight can never start or
 * keep a reader behind the UI.
 *
 * Every open decides who it reads as (see {@link Reading}): the login current at that moment, so
 * moderator-only held messages arrive, or the anonymous client when nobody is signed in. The
 * anonymous client is built lazily inside `connect()`, so creating it never blocks adding the
 * channel. The chat reader, the status poll and the metadata poll ask for the client per request:
 * a cookie refresh of the same login is picked up by the next request, and once that login is
 * over they get no client at all until the source is reconnected.
 */
export class YouTubeSource extends BaseChatSource {
  readonly id: string
  readonly platform: Platform = 'youtube'
  readonly #target: string
  readonly #getReader: () => Promise<Innertube>
  readonly #fetch: typeof fetch
  readonly #emotes: EmoteEngine
  readonly #auth: YouTubeAuthManager
  /** Fixed video ids are terminal once ended; channel/handle targets keep looking for the next stream. */
  readonly #fixedVideo: boolean
  /** Streamer key persisted from a prior resolve (`PersistedChannel.streamerKey`); overrides the derived one. */
  readonly #persistedStreamerKey: string | undefined
  readonly #persistedCreatorId: string | undefined
  /** Fed every raw InnerTube action, before normalisation, for the raw connector-payload logger. */
  readonly #rawSink: ((action: unknown) => void) | undefined
  /** Where every moderator-panel request of this column takes its turn. */
  readonly #panels: PanelScheduler
  /** Set by #open, dropped on disconnect and re-bootstrap; see {@link #clientOf}. */
  #reading: Reading | undefined
  #reader: LiveChatReader | undefined
  #signaler: YouTubeSignaler | undefined
  /**
   * The stream this column acts on: the video and its broadcaster channel, set together from one
   * `getInfo` answer (see #commitTarget) and withdrawn together while a different video is being
   * resolved, so a send or a panel request never pairs one stream's video with another's channel.
   */
  #videoId: string | undefined
  #channelId: string | undefined
  /**
   * The channel whose emotes this column shows: set with the stream by #commitTarget but kept
   * while the next video is being read, so the column's links and its scope's release on removal
   * do not lapse during a roll. Not a write target.
   */
  #emoteChannelId: string | undefined
  /** The same stream for panel requests, set and withdrawn with them; a new one per change. */
  #streamTarget: StreamTarget | undefined
  /**
   * An open of this connection has set the stream it acts on; cleared by `disconnect()`, by a
   * restart of the chat reader and while the next video is being read. The target itself is kept
   * across a disconnect (duplicate checks read it), so this is what keeps a
   * write from going out while the chat is not connected.
   */
  #connected = false
  /** The creator channel this chat belongs to, once `basic_info` resolves both id and name. */
  #creator: { channelId: string; name: string; handle?: string } | undefined
  /** The video last announced with `emitResolved`, so a video is announced once per change. */
  #announcedVideoId: string | undefined
  /** Last stream title announced as the label, so a re-poll only re-emits it when it actually changes. */
  #title: string | undefined
  /** The video {@link #title} was read for. */
  #titleVideoId: string | undefined
  /** Initial chat continuation, kept so send eligibility can be re-probed after a login/identity change. */
  #chatContinuation: string | undefined
  /** `:shortcut:` → emojiId for the chat's proprietary emojis, used to convert typed shortcuts on send. */
  #emojiSendMap = new Map<string, string>()
  #resolveTimer: ReturnType<typeof setTimeout> | undefined
  #statusTimer: ReturnType<typeof setTimeout> | undefined
  #metadataTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * The one metadata request this source may have out, whatever the generation: a reconnect or a
   * new video waits for the previous request to end instead of asking beside it.
   */
  readonly #metadataSlot = new RequestSlot({
    deadlineMs: METADATA_DEADLINE_MS,
    abortGraceMs: METADATA_ABORT_GRACE_MS,
    onFault: (why) => {
      debugLog('youtube', 'metadata request did not stop', { channelId: this.id, why })
    }
  })
  /** A metadata request is out; when it has ended, #pollMetadata schedules the next one. */
  #metadataOut = false
  /** The generation that wanted a metadata request while one was out, to be served when it ends. */
  #metadataWaiting: number | undefined
  /** The live broadcast's viewers and likes, for the video they were read for (see #pollMetadata). */
  #liveMeta: LiveMeta | undefined
  #generation = 0
  /** Last stream-state, shown again once any stall clears. */
  #streamStatus: SourceStatus = { state: 'offline' }
  /** Chat reader is failing (set by the reader's onStall, cleared by onResume). */
  #chatStalled = false
  /** Video-status poll is failing. */
  #statusStalled = false
  #statusFailures = 0
  /** Consecutive successful status polls reporting neither live nor upcoming (see {@link STATUS_END_CONFIRM_POLLS}). */
  #statusNotLivePolls = 0
  /** Sequence number for send-restriction probes, so only the latest may apply its result. */
  #probeSeq = 0
  /** Reader reports sustained parse degradation (unrecognized actions); shown on waiting/live. */
  #chatDegraded = false

  constructor(
    target: string,
    getReader: () => Promise<Innertube>,
    fetchFn: typeof fetch,
    emotes: EmoteEngine,
    auth: YouTubeAuthManager,
    options?: {
      persistedStreamerKey?: string
      persistedCreatorId?: string
      rawSink?: (action: unknown) => void
      /** The app's one panel scheduler; a source given none paces its own panel requests. */
      panels?: PanelScheduler
    }
  ) {
    super()
    this.#panels = options?.panels ?? new PanelScheduler()
    this.#target = normalizeTarget('youtube', target)
    this.#getReader = getReader
    this.#fetch = fetchFn
    this.#emotes = emotes
    this.#auth = auth
    this.#fixedVideo = VIDEO_ID_RE.test(this.#target)
    this.#persistedStreamerKey = options?.persistedStreamerKey
    this.#persistedCreatorId = options?.persistedCreatorId
    this.#rawSink = options?.rawSink
    // A creator id stored by an earlier run identifies this column offline; the name (only used
    // for a fresh key) arrives once the video resolves.
    if (options?.persistedCreatorId !== undefined) {
      this.#creator = { channelId: options.persistedCreatorId, name: '' }
    }
    this.id = channelId('youtube', target)
  }

  async connect(): Promise<void> {
    const generation = this.#begin()
    this.setStatus({ state: 'connecting' })
    await this.#open(generation)
  }

  async disconnect(): Promise<void> {
    // Bump the generation so any in-flight resolve/getInfo/poll and any scheduled
    // timer from this lifecycle become stale and bail before touching state.
    this.#generation += 1
    this.#stopChat()
    this.#clearTimers()
    // The next connect decides afresh who it reads as — a reconnect on YouTube login/logout must
    // switch the poll between the authenticated and anonymous sessions.
    this.#reading = undefined
    this.#connected = false
    this.setStatus({ state: 'offline' })
  }

  emoteScope(): { platform: Platform; channelId: string } | undefined {
    return this.#emoteChannelId === undefined
      ? undefined
      : { platform: 'youtube', channelId: this.#emoteChannelId }
  }

  /**
   * Resolve emotes in what this column shows against its emote scope, which holds through a roll,
   * never against the write target, which is withdrawn while the next video is being read.
   */
  #tokenize(fragments: Fragment[]): Fragment[] {
    return this.#emotes.tokenize(fragments, 'youtube', this.#emoteChannelId)
  }

  /** The creator channel (id + name) this chat belongs to, once `basic_info` has resolved both. */
  creator(): { channelId: string; name: string; handle?: string } | undefined {
    return this.#creator
  }

  /**
   * The cross-platform streamer key: the persisted key this source was constructed with, once
   * known, else the key derived from the resolved creator name — falling back to a target-based
   * key until the creator resolves (see {@link streamerKeyOf}).
   */
  streamerKey(): string {
    const creator = this.#creator
    const derived = streamerKeyOf(
      'youtube',
      this.#target,
      creator?.name,
      creator?.channelId,
      creator?.handle
    )
    const persisted = this.#persistedStreamerKey
    if (persisted === undefined) {
      return derived
    }
    // A stored key stands only while the creator it was stored for is still the one behind this
    // column: a handle can change hands, and the new owner's income must not file under the old.
    const sameCreator =
      creator === undefined ||
      this.#persistedCreatorId === undefined ||
      creator.channelId === this.#persistedCreatorId
    if (!sameCreator) {
      return derived
    }
    // A key stored from the display name alone gives way once the handle is known: the handle is
    // the username, and the name was only ever a stand-in for it. A key stored by association (a
    // column added from another tab's menu) is not name-derived, so it stands.
    const nameDerived =
      creator !== undefined &&
      persisted === streamerKeyOf('youtube', this.#target, creator.name, creator.channelId)
    if (nameDerived && creator.handle !== undefined && derived !== persisted) {
      return derived
    }
    return persisted
  }

  /** The video this source is currently reading, once resolved — so discovery can avoid re-adding it. */
  resolvedVideoId(): string | undefined {
    return this.#videoId
  }

  streamTarget(): StreamTarget | undefined {
    return this.#streamTarget
  }

  /** The video being read, identified by its id. */
  currentStream(): CurrentStream | undefined {
    if (this.#videoId === undefined) {
      return undefined
    }
    // The title is only this video's once it was read for it; after a roll to the next stream the
    // previous one's lingers until the new one arrives.
    return this.#title === undefined || this.#titleVideoId !== this.#videoId
      ? { key: this.#videoId }
      : { key: this.#videoId, title: this.#title }
  }

  // YouTube has no native reply; the renderer tags the user inline, so `reply` is unused here.
  async send(text: string, _reply?: SendReply): Promise<void> {
    if (this.#videoId === undefined) {
      throw new Error('No live video to send to')
    }
    // #videoId outlives the stream (it's kept for the post-end lifecycle), so gate on the stream
    // state too — a send right after the end must not target the dead chat.
    const state = this.#streamStatus.state
    if (state !== 'live' && state !== 'waiting') {
      throw new Error('The stream has ended — no live chat to send to')
    }
    // The stream state is kept across a disconnect too: a reconnect of a live stream is not an end.
    if (!this.#connected) {
      throw new Error(NOT_CONNECTED)
    }
    await this.#auth.sendMessage(this.#videoId, this.#channelId, text, this.#emojiSendMap)
  }

  getMessageActions(menuToken: string): Promise<ChatAction[] | undefined> {
    return this.#auth.getMessageActions(menuToken)
  }

  async runMessageAction(
    menuToken: string,
    actionId: string,
    timeoutSeconds?: number
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error(NOT_CONNECTED)
    }
    return this.#auth.runMessageAction(menuToken, actionId, timeoutSeconds)
  }

  async runUnattendedBan(menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult> {
    if (!this.#connected) {
      throw new Error(NOT_CONNECTED)
    }
    return this.#auth.runUnattendedHide(menuToken, proceed)
  }

  async runHeldAction(token: string): Promise<void> {
    if (!this.#connected) {
      throw new Error(NOT_CONNECTED)
    }
    return this.#auth.runHeldAction(token)
  }

  /**
   * Fetch a Super Chat's reply thread (the donation followed by its replies) from the engagement
   * panel the `threadToken` identifies, so the whole chain can be shown in one view. Reading is
   * anonymous like the live chat, so it works without login. Emotes are tokenized as in the live feed.
   */
  async getReplyThread(threadToken: string): Promise<ChatMessage[]> {
    const yt = this.#clientOf(this.#reading)
    if (yt === undefined) {
      return []
    }
    const response = await yt.actions.execute('get_panel', {
      panelId: 'PAreply_thread',
      params: threadToken,
      parse: false
    })
    const messages = parseReplyThread(this.id, response.data)
    for (const message of messages) {
      message.fragments = this.#tokenize(message.fragments)
    }
    return messages
  }

  /**
   * Best-effort public profile for a chat author — on YouTube the author id *is* the channel id,
   * so this reads the channel page through the anonymous reader. Channel header shapes vary
   * between page generations (C4TabbedHeader vs PageHeader), so every field is read defensively.
   * `createdAt` is omitted: the join date only lives on the About page, whose shape is too
   * volatile to chase. Returns undefined on any failure (the card renders without the extras).
   */
  async getUserProfile(userId: string): Promise<UserProfile | undefined> {
    try {
      const yt = this.#clientOf(this.#reading) ?? (await this.#getReader())
      const channel = await yt.getChannel(userId)
      return profileFromChannel(userId, channel)
    } catch {
      return undefined
    }
  }

  /**
   * A moderator's channel-activity for one chat author — their moderation counts (deleted / timed
   * out / hidden) and message history. Needs the resolved broadcaster channel + live video to build
   * the request, and the signed-in authed session (routed through the auth manager). Returns
   * undefined when those aren't available or the panel can't be read; history emotes are tokenized
   * like the live feed.
   *
   * The request takes its turn in the panel scheduler shared with the account-age lookups (one
   * panel request at a time, spaced), ahead of every lookup still waiting, and asks about the
   * stream the column was on when the card asked; it is skipped if the column has moved on since.
   */
  async getUserModerationHistory(userId: string): Promise<UserModerationActivity | undefined> {
    const target = this.#streamTarget
    if (target === undefined) {
      return undefined
    }
    const outcome = await this.#panels.request(
      { channelId: this.id, columnEpoch: this.#generation },
      () => {
        if (this.#streamTarget !== target) {
          throw new PanelRequestSkipped()
        }
        return this.#auth.readChannelActivity(target.broadcaster, target.videoId, userId)
      },
      'interactive'
    )
    const activity = parseChannelActivity(
      this.id,
      userId,
      outcome.ok && outcome.value.kind === 'panel' ? outcome.value.data : undefined
    )
    if (activity === undefined) {
      return undefined
    }
    for (const entry of activity.history) {
      if (entry.kind === 'message') {
        entry.message.fragments = this.#tokenize(entry.message.fragments)
      }
    }
    return activity
  }

  /**
   * When an author joined YouTube, as the moderator channel-activity panel words it ("Joined 15
   * years ago"), for account-age flagging. The same signed-in request as the user card's moderation
   * history, so it is only answered where the account moderates. `transient` while the column has
   * no live video yet or the request failed; `identity-changed` when the YouTube login changed
   * while it was read; `logged-out` without a YouTube session; `unavailable` when YouTube refuses
   * the panel (it does for every account that doesn't moderate the chat); `unexpected-shape` when
   * the answer isn't the moderator panel or holds two join texts; `no-text` when the panel has no
   * join text for this author. The caller (the account-age resolver) runs it as one turn of the
   * panel scheduler, whose request signal it follows.
   *
   * `target` is the {@link streamTarget} taken when the lookup was queued: once the column has
   * moved to another stream nothing is asked ({@link PanelRequestSkipped}), and a refusal that
   * arrives after the move is `transient`, since it says nothing about the column's new stream.
   */
  async channelJoinedText(
    userId: string,
    target: StreamTarget | undefined
  ): Promise<JoinedTextResult> {
    if (target === undefined) {
      return { kind: 'transient' }
    }
    if (this.#streamTarget !== target) {
      throw new PanelRequestSkipped()
    }
    const read = await this.#auth.readChannelActivity(target.broadcaster, target.videoId, userId)
    switch (read.kind) {
      case 'logged-out':
        return { kind: 'logged-out' }
      case 'refused':
        return this.#streamTarget === target ? { kind: 'unavailable' } : { kind: 'transient' }
      case 'failed':
        return { kind: 'transient' }
      case 'identity-changed':
        return { kind: 'identity-changed' }
      case 'panel':
        return readJoinedText(read.data)
    }
  }

  /** Begin a new lifecycle generation; returns its token. */
  #begin(): number {
    this.#generation += 1
    // Viewers, likes and the continuation belong to the reader session that read them.
    this.#liveMeta = undefined
    this.#chatStalled = false
    this.#statusStalled = false
    this.#statusFailures = 0
    this.#statusNotLivePolls = 0
    this.#chatDegraded = false
    return this.#generation
  }

  #isStale(generation: number): boolean {
    return generation !== this.#generation
  }

  /** Update the remembered stream state; a successful status update clears a status-poll stall. */
  #setStreamStatus(status: SourceStatus): void {
    this.#streamStatus = status
    this.#statusStalled = false
    this.#refreshStatus()
    if (status.state === 'live') {
      this.#scheduleMetadata(this.#generation, 0)
    }
  }

  /**
   * Reconcile the visible status. A chat-poll or status-poll stall shows as an error;
   * otherwise the remembered stream state. A healthy video-status poll therefore never
   * masks an ongoing chat-poll failure — the chat stall persists until the reader resumes.
   */
  #refreshStatus(): void {
    if (this.#chatStalled) {
      this.setStatus({ state: 'error', message: 'Live chat connection lost — retrying' })
    } else if (this.#statusStalled) {
      this.setStatus({ state: 'error', message: 'Lost connection to YouTube — retrying' })
    } else {
      this.setStatus(this.#withDegraded(this.#withLiveMeta(this.#streamStatus)))
    }
  }

  /** A live status with the current video's title, viewers and likes, when known. */
  #withLiveMeta(status: SourceStatus): SourceStatus {
    if (status.state !== 'live') {
      return status
    }
    const meta = this.#liveMeta?.videoId === this.#videoId ? this.#liveMeta : undefined
    return buildLiveStatus({
      viewers: meta?.viewers,
      likes: meta?.likes,
      title: this.#titleVideoId === this.#videoId ? this.#title : undefined
    })
  }

  /**
   * Stamp `degraded: true` onto a waiting/live stream status while the reader reports sustained
   * parse degradation; the key is omitted entirely otherwise (exactOptionalPropertyTypes).
   */
  #withDegraded(status: SourceStatus): SourceStatus {
    if (this.#chatDegraded && (status.state === 'waiting' || status.state === 'live')) {
      return { ...status, degraded: true }
    }
    return status
  }

  async #open(generation: number): Promise<void> {
    if (this.#isStale(generation)) {
      return
    }
    const reading = await this.#decideReading(generation)
    if (reading === undefined) {
      return
    }
    const videoId = await this.#resolveVideoId()
    if (this.#isStale(generation)) {
      return
    }
    if (videoId === undefined) {
      this.#setStreamStatus({ state: 'offline' })
      this.#scheduleResolve(generation)
      return
    }
    if (this.#videoId !== undefined && this.#videoId !== videoId) {
      this.#withdrawTarget()
    }
    let info: YT.VideoInfo
    try {
      info = await this.#requireClient(reading).getInfo(videoId)
    } catch (error) {
      if (this.#isStale(generation)) {
        return
      }
      if (isAuthError(error)) {
        this.#refusedBeforeReader(reading)
      }
      this.#setStreamStatus({ state: 'offline' })
      this.#scheduleResolve(generation)
      return
    }
    if (this.#isStale(generation)) {
      return
    }
    await this.#applyInfo(videoId, info, generation)
  }

  /**
   * Who this lifecycle reads as: the reading already decided if the login it was decided for is
   * still current, else a new one for the login current now (signed in: that login; nobody signed
   * in: the anonymous client from the reader factory). Undefined when the generation went stale,
   * or the anonymous client could not be built: an error is shown and the open is retried, so the
   * re-resolve chain keeps running until YouTube is reachable instead of dying silently.
   */
  async #decideReading(generation: number): Promise<Reading | undefined> {
    const epoch = this.#auth.identityEpoch
    if (this.#reading?.epoch === epoch) {
      return this.#reading
    }
    this.#reading = undefined
    if (this.#auth.clientForEpoch(epoch) !== undefined) {
      this.#reading = { epoch }
      return this.#reading
    }
    let anonymous: Innertube
    try {
      anonymous = await this.#getReader()
    } catch {
      if (!this.#isStale(generation)) {
        this.setStatus({ state: 'error', message: 'Could not reach YouTube' })
        this.#scheduleResolve(generation)
      }
      return undefined
    }
    if (this.#isStale(generation)) {
      return undefined
    }
    if (this.#auth.identityEpoch !== epoch) {
      // The login changed while the client was being built, so what the factory returned may
      // belong to either side of the change: decide again for the login current now.
      return this.#decideReading(generation)
    }
    this.#reading = { epoch, anonymous }
    return this.#reading
  }

  /**
   * The client to make a request with as `reading`, asked for each request: the anonymous client,
   * or the auth manager's current client for that login (a cookie refresh swaps it). Undefined
   * once the login has changed since `reading` was decided: nothing is read as a login that is
   * over, nor anonymously while someone is signed in.
   */
  #clientOf(reading: Reading | undefined): Innertube | undefined {
    if (reading === undefined || reading.epoch !== this.#auth.identityEpoch) {
      return undefined
    }
    return reading.anonymous ?? this.#auth.clientForEpoch(reading.epoch)
  }

  /** {@link #clientOf}, for a request that fails when there is no client. */
  #requireClient(reading: Reading): Innertube {
    const client = this.#clientOf(reading)
    if (client === undefined) {
      throw new Error('The YouTube login changed while the stream was being opened')
    }
    return client
  }

  /**
   * `getInfo` was refused with HTTP 401/403 before the live-chat reader exists. Anyone may read a
   * video's info, so signed in this means the session's rotating cookie aged out: have the auth
   * manager refresh it (shared with every other caller, rate-limited there), and the retried open
   * asks for the client again. An anonymous client that is refused is dropped and built again.
   */
  #refusedBeforeReader(reading: Reading): void {
    if (reading.anonymous !== undefined) {
      this.#reading = undefined
      return
    }
    void this.#auth.recoverSession(reading.epoch)
  }

  /**
   * The source is moving to a different video: stop offering the old stream as a target until the
   * new one's `getInfo` answer sets video and channel together, and stop asking about the old one.
   * The creator stays: it identifies the column, not the stream.
   */
  #withdrawTarget(): void {
    this.#videoId = undefined
    this.#channelId = undefined
    this.#streamTarget = undefined
    this.#connected = false
    this.#stopMetadata()
  }

  /**
   * Take `videoId` and what its `getInfo` answer says about the broadcaster as the stream this
   * column acts on, in one step, then tell the manager which video the column now follows (first
   * resolve or a roll to the next stream) so a standalone column for it can be removed. The
   * connection now has a stream to act on.
   */
  #commitTarget(videoId: string, info: YT.VideoInfo): void {
    const basic = info.basic_info
    const broadcaster = basic.channel_id ?? undefined
    if (this.#videoId !== videoId || this.#channelId !== broadcaster) {
      lastTargetRevision += 1
      this.#streamTarget =
        broadcaster === undefined
          ? undefined
          : { videoId, broadcaster, revision: lastTargetRevision }
    }
    this.#videoId = videoId
    this.#channelId = broadcaster
    this.#emoteChannelId = broadcaster
    this.#connected = true
    if (broadcaster !== undefined && basic.author !== undefined && basic.author !== '') {
      // The owner link on the watch page carries the channel's canonical URL, which for a channel
      // with a handle is `/@handle` — the username itself, without a second request.
      const handle = handleFromChannelUrl(info.secondary_info?.owner?.author?.url)
      this.#creator = {
        channelId: broadcaster,
        name: basic.author,
        ...(handle !== undefined ? { handle } : {})
      }
    } else if (broadcaster !== undefined && broadcaster !== this.#creator?.channelId) {
      // Another channel's stream that names nobody: the previous creator is not its creator.
      this.#creator = undefined
    }
    if (this.#announcedVideoId !== videoId) {
      this.#announcedVideoId = videoId
      this.emitResolved(videoId)
    }
  }

  /** Take one `getInfo` answer; resolves once the chat reader it calls for has been started. */
  async #applyInfo(videoId: string, info: YT.VideoInfo, generation: number): Promise<void> {
    if (this.#isStale(generation)) {
      return
    }
    this.#commitTarget(videoId, info)
    const basic = info.basic_info
    this.#updateTitle(basic.title)
    if (this.#channelId !== undefined) {
      this.#emotes.ensureChannel('youtube', this.#channelId)
    }

    if (basic.is_live === true) {
      this.#setStreamStatus({ state: 'live' })
    } else if (basic.is_upcoming === true) {
      const start = basic.start_timestamp
      this.#setStreamStatus(
        start ? { state: 'waiting', scheduledStart: start.getTime() } : { state: 'waiting' }
      )
    } else if (basic.is_post_live_dvr === true || basic.is_live_content === true) {
      if (!this.#fixedVideo) {
        // A channel/handle target must never latch onto the just-ended stream's replay: report
        // the end and keep re-resolving so the channel's next live stream is picked up.
        this.#chatStalled = false
        this.#setStreamStatus({ state: 'ended' })
        this.#scheduleResolve(generation, ENDED_POLL_MS)
        return
      }
      this.#setStreamStatus({ state: 'replay' })
    } else {
      this.#setStreamStatus({ state: 'offline' })
      this.#scheduleResolve(generation)
      return
    }

    if (info.livechat) {
      // A replay's chat can't be posted to, so only live/upcoming chats carry a send restriction.
      this.#chatContinuation = info.livechat.is_replay ? undefined : info.livechat.continuation
      if (this.#chatContinuation !== undefined) {
        void this.#probeSendRestriction(generation)
        void this.#loadEmojis(generation)
      }
      if (basic.is_live === true || basic.is_upcoming === true) {
        this.#scheduleStatus(generation)
      }
      // Last: the reader waits for the page snapshot, which nothing above depends on.
      await this.#startChat(info.livechat.continuation, info.livechat.is_replay, generation)
    } else {
      // Live/upcoming but chat isn't open yet — retry shortly.
      this.#scheduleResolve(generation)
    }
  }

  /** Announce the current stream's title as the column label, but only when it's known and changed. */
  #updateTitle(title: string | null | undefined): void {
    if (typeof title !== 'string' || title === '') {
      return
    }
    this.#titleVideoId = this.#videoId
    if (title === this.#title) {
      return
    }
    this.#title = title
    this.emitTitle(title)
  }

  /**
   * Probe whether the signed-in user can chat here (e.g. subscribers-only / members-only) and
   * reflect it so the renderer can switch the composer to read-only with the reason. Read is
   * anonymous, so this needs the authenticated session; it's a no-op when logged out.
   */
  async #probeSendRestriction(generation: number): Promise<void> {
    const continuation = this.#chatContinuation
    if (continuation === undefined) {
      return
    }
    // Identity switches never bump the generation, so overlapping probes (e.g. a slow probe for
    // the old identity racing the refresh for the new one) are sequenced: only the most recently
    // started probe may apply its result, whichever order they resolve in.
    const seq = ++this.#probeSeq
    const reason = await this.#auth.checkSendRestriction(continuation)
    if (this.#isStale(generation) || seq !== this.#probeSeq) {
      return
    }
    this.setSendRestriction(reason)
  }

  /**
   * Load the chat's proprietary emoji catalog (as the signed-in user) into the emote picker and the
   * send map, so YouTube emojis can be picked/typed and are sent as image emojis. A no-op when
   * logged out — the picker just won't list them. Best-effort.
   */
  async #loadEmojis(generation: number): Promise<void> {
    const continuation = this.#chatContinuation
    if (continuation === undefined) {
      return
    }
    const emojis = await this.#auth.getEmojiCatalog(continuation)
    if (this.#isStale(generation) || emojis.length === 0 || this.#channelId === undefined) {
      return
    }
    this.#emojiSendMap = emojiSendMap(emojis)
    this.#emotes.setYouTubeEmojis(this.#channelId, toResolvedEmotes(emojis))
  }

  refreshSendability(): void {
    void this.#probeSendRestriction(this.#generation)
    // The emoji catalog is also identity-bound (empty when logged out), so a chat connected
    // before login needs it re-fetched now, not only on the next stream lifecycle.
    void this.#loadEmojis(this.#generation)
  }

  /** Re-fetch this chat's proprietary emoji catalog; the third-party emotes are refreshed by the engine. */
  async refreshEmotes(): Promise<void> {
    await this.#loadEmojis(this.#generation)
  }

  /**
   * Read the chat at `continuation` as the lifecycle's {@link Reading}. The `live_chat` page
   * snapshot is fetched first and the reader built only once it has answered (or given up, see
   * {@link #pageSnapshot}), so a session refresh the page fetch caused is in place before the
   * first poll; the reader then asks for its client per poll. A disconnect or a roll while the
   * page was being fetched starts no reader.
   */
  async #startChat(continuation: string, isReplay: boolean, generation: number): Promise<void> {
    const reading = this.#reading
    if (reading === undefined || this.#reader !== undefined || this.#isStale(generation)) {
      return
    }
    const initial = await this.#pageSnapshot(reading, continuation, isReplay)
    if (this.#reader !== undefined || this.#isStale(generation)) {
      return
    }
    // A stall belongs to the reader that reported it; a fresh reader (e.g. after a re-bootstrap)
    // starts healthy.
    if (this.#chatStalled) {
      this.#chatStalled = false
      this.#refreshStatus()
    }
    const reader = new LiveChatReader(
      () => this.#clientOf(reading)?.actions,
      this.id,
      continuation,
      isReplay,
      this.#readerHandlers(reading, generation)
    )
    this.#reader = reader
    reader.start(initial)
    if (!isReplay && this.#videoId !== undefined) {
      this.#startSignaler(this.#videoId, generation)
    }
  }

  /**
   * What a reader opened as `reading` in lifecycle `generation` does with what it reads: nothing
   * once that lifecycle is over.
   */
  #readerHandlers(reading: Reading, generation: number): LiveChatHandlers {
    return {
      onMessages: (messages) => {
        if (this.#isStale(generation)) {
          return
        }
        for (const message of messages) {
          message.fragments = this.#tokenize(message.fragments)
          this.emitMessage(message)
        }
      },
      onReplacements: (replacements) => {
        if (this.#isStale(generation)) {
          return
        }
        for (const message of replacements) {
          message.fragments = this.#tokenize(message.fragments)
          this.emitReplace(message)
        }
      },
      onClears: (clears) => {
        if (this.#isStale(generation)) {
          return
        }
        for (const clear of clears) {
          this.emitClear(clear)
        }
      },
      onEnd: () => {
        this.#onEnded(generation)
      },
      onStall: () => {
        if (!this.#isStale(generation)) {
          this.#chatStalled = true
          this.#refreshStatus()
        }
      },
      onResume: () => {
        if (!this.#isStale(generation)) {
          this.#chatStalled = false
          this.#refreshStatus()
        }
      },
      onAuthError: () => {
        // Anyone may read live chat, so a poll refused with 401/403 means the session's rotating
        // cookie aged out: have the auth manager refresh it (shared with every other caller, and
        // rate-limited there), for the login this reader was opened under: a no-op when the login
        // has changed since, or nobody was signed in.
        if (!this.#isStale(generation)) {
          void this.#auth.recoverSession(reading.epoch)
        }
      },
      onDegraded: (degraded) => {
        if (!this.#isStale(generation)) {
          this.#chatDegraded = degraded
          this.#refreshStatus()
        }
      },
      onBroken: () => {
        if (!this.#isStale(generation)) {
          void this.#rebootstrap()
        }
      },
      ...(this.#rawSink !== undefined && { rawSink: this.#rawSink })
    }
  }

  /**
   * The `live_chat` page snapshot to seed a reader with, fetched as the login of `reading`: that
   * page carries the standing automod "held for review" queue the `get_live_chat` POST API omits
   * (see {@link YouTubeAuthManager.fetchLiveChatBootstrap}, which bounds the fetch). Best-effort —
   * nobody signed in, a login that changed meanwhile or any fetch/parse failure yields undefined,
   * and the reader just polls the API. Replays have no held queue, so they skip the fetch.
   */
  async #pageSnapshot(reading: Reading, continuation: string, isReplay: boolean): Promise<unknown> {
    if (isReplay) {
      return undefined
    }
    try {
      return await this.#auth.fetchLiveChatBootstrap(continuation, reading.epoch, this.#videoId)
    } catch {
      // The page snapshot is a best-effort enhancement; never let it block ordinary polling.
      return undefined
    }
  }

  /**
   * Attach the push signaler (behind the flag): its nudges drive immediate fetches and relax the
   * reader's timer to a backstop. Best-effort — on any failure the reader keeps polling, so chat is
   * never blocked on the signaler.
   */
  #startSignaler(videoId: string, generation: number): void {
    if (this.#signaler !== undefined || this.#isStale(generation)) {
      return
    }
    // Only relax the reader to signal-driven once a *real* invalidation arrives — never on connect
    // or handshake (CUB-1), so a silent subscription can't slow chat below adaptive polling.
    let gotRealSignal = false
    const signaler = new YouTubeSignaler(
      this.#fetch,
      videoId,
      {
        onSignal: (publishUsec) => {
          if (this.#isStale(generation)) {
            return
          }
          this.#reader?.nudge(publishUsec)
          if (!gotRealSignal) {
            gotRealSignal = true
            this.#log('first real invalidation — reader now signal-driven')
            this.#reader?.setSignalDriven(true)
          }
        },
        onDisconnect: () => {
          if (this.#isStale(generation)) {
            return
          }
          gotRealSignal = false
          this.#reader?.setSignalDriven(false)
        }
      },
      (message) => {
        this.#log(message)
      }
    )
    this.#signaler = signaler
    signaler.start()
  }

  #log(message: string): void {
    if (!devFlag('POGCHATTER_YT_SIGNALER_DEBUG')) {
      return
    }
    const time = new Date().toISOString().slice(11, 23)
    process.stdout.write(`[${time}] [yt-signaler] ${this.id}: ${message}\n`)
  }

  async #resolveVideoId(): Promise<string | undefined> {
    if (this.#fixedVideo) {
      return this.#target
    }
    // Resolve the channel's current live video by loading its `/live` page through
    // the pinned browser identity and reading the canonical watch id. (InnerTube's
    // resolve_url endpoint 400s on the `/live` redirect.)
    const url = liveUrl(this.#target)
    if (url === undefined) {
      return undefined
    }
    try {
      const response = await this.#fetch(url)
      if (!response.ok) {
        return undefined
      }
      const fromUrl = response.url.match(/[?&]v=([A-Za-z0-9_-]{11})/)
      if (fromUrl !== null && fromUrl[1] !== undefined) {
        return fromUrl[1]
      }
      const html = await response.text()
      const canonical = html.match(
        /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})">/
      )
      if (canonical !== null && canonical[1] !== undefined) {
        return canonical[1]
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * The reader declared its continuation unusable (sustained poll failures): tear the chat down
   * and re-run the open sequence so getInfo provides a fresh continuation. The stalled error
   * stays visible until a new reader starts (or the stream turns out to be over).
   */
  async #rebootstrap(): Promise<void> {
    // Adopt a fresh generation: the torn-down reader's and signaler's late callbacks (a chunk
    // already read before stop, the deferred onDisconnect from an aborted long-poll) must go
    // stale instead of cross-wiring the replacement reader's polling mode.
    const generation = this.#begin()
    this.#stopChat()
    this.#clearTimers()
    // #open decides afresh who to read as: the login may have changed since this reader was
    // opened, and an anonymous client that kept failing is built again.
    this.#reading = undefined
    // No writes until the open has read the stream again (it may have moved on meanwhile).
    this.#connected = false
    await this.#open(generation)
  }

  #onEnded(generation: number): void {
    if (this.#isStale(generation) || this.currentStatus.state === 'ended') {
      return
    }
    const wasWaiting = this.#streamStatus.state === 'waiting'
    // Adopt a fresh generation: an in-flight status poll or reader callback from the lifecycle
    // that just ended must go stale rather than resurrect 'live' after this teardown.
    const endedGeneration = this.#begin()
    this.#stopChat()
    this.#clearTimers()
    this.#streamStatus = { state: 'ended' }
    this.#refreshStatus()
    if (!this.#fixedVideo || wasWaiting) {
      // A channel/handle target may go live again — keep looking at a low frequency. And a fixed
      // video whose *waiting-room* chat closed isn't over: YouTube/streamers recreate the chat
      // around going live, so re-open instead of being terminal before the stream ever started.
      this.#scheduleResolve(endedGeneration, ENDED_POLL_MS)
    }
  }

  #scheduleResolve(generation: number, delay: number = OFFLINE_POLL_MS): void {
    if (
      this.#isStale(generation) ||
      this.#resolveTimer !== undefined ||
      this.#reader !== undefined
    ) {
      return
    }
    this.#resolveTimer = setTimeout(() => {
      this.#resolveTimer = undefined
      void this.#open(generation)
    }, delay)
  }

  #scheduleStatus(generation: number): void {
    if (this.#isStale(generation) || this.#statusTimer !== undefined) {
      return
    }
    this.#statusTimer = setTimeout(() => {
      this.#statusTimer = undefined
      void this.#pollStatus(generation)
    }, this.#nextStatusDelay())
  }

  /**
   * Delay until the next status poll. While waiting for an announced start, the poll
   * converges onto the scheduled go-live time and then checks every few seconds until the
   * stream is actually live — so the column flips from WAITING to LIVE right at the
   * announced time (or as soon as a late stream starts), not up to one full poll late.
   * Consecutive failures double the delay (capped at {@link STATUS_BACKOFF_MAX_MS}), so the
   * fast cadences only apply while polls are succeeding.
   */
  #nextStatusDelay(): number {
    const status = this.#streamStatus
    let delay = STATUS_POLL_MS
    if (status.state === 'waiting' && status.scheduledStart !== undefined) {
      const untilStart = status.scheduledStart - Date.now()
      if (untilStart > 0) {
        delay = Math.min(STATUS_POLL_MS, Math.max(1000, untilStart))
      } else if (-untilStart <= IMMINENT_WINDOW_MS) {
        // Past the announced start: fast polls, but only within the grace window — a stream
        // that's an hour late (or an abandoned premiere) falls back to the normal cadence.
        delay = IMMINENT_POLL_MS
      }
    }
    if (this.#statusFailures > 0) {
      return Math.min(STATUS_BACKOFF_MAX_MS, delay * 2 ** this.#statusFailures)
    }
    return delay
  }

  async #pollStatus(generation: number): Promise<void> {
    const yt = this.#clientOf(this.#reading)
    if (this.#isStale(generation) || this.#videoId === undefined || yt === undefined) {
      return
    }
    try {
      const basic = (await yt.getBasicInfo(this.#videoId)).basic_info
      if (this.#isStale(generation)) {
        return
      }
      this.#statusFailures = 0
      this.#updateTitle(basic.title)
      if (basic.is_live === true) {
        this.#statusNotLivePolls = 0
        this.#setStreamStatus({ state: 'live' })
      } else if (basic.is_upcoming === true) {
        this.#statusNotLivePolls = 0
        const start = basic.start_timestamp
        this.#setStreamStatus(
          start ? { state: 'waiting', scheduledStart: start.getTime() } : { state: 'waiting' }
        )
      } else {
        // Never end on a single not-live response (see STATUS_END_CONFIRM_POLLS) — re-poll and
        // only declare the end once consecutive polls agree.
        this.#statusNotLivePolls += 1
        if (this.#statusNotLivePolls >= STATUS_END_CONFIRM_POLLS) {
          this.#onEnded(generation)
          return
        }
      }
    } catch {
      if (this.#isStale(generation)) {
        return
      }
      this.#statusFailures += 1
      if (this.#statusFailures >= STATUS_FAILURE_THRESHOLD) {
        this.#statusStalled = true
        this.#refreshStatus()
      }
    }
    this.#scheduleStatus(generation)
  }

  #stopChat(): void {
    if (this.#signaler !== undefined) {
      this.#signaler.stop()
      this.#signaler = undefined
    }
    if (this.#reader !== undefined) {
      this.#reader.stop()
      this.#reader = undefined
    }
    // The degraded flag belongs to the reader that set it — meaningless once it stops.
    this.#chatDegraded = false
    this.#chatContinuation = undefined
    this.#emojiSendMap = new Map()
    this.setSendRestriction(undefined)
  }

  #clearTimers(): void {
    if (this.#resolveTimer !== undefined) {
      clearTimeout(this.#resolveTimer)
      this.#resolveTimer = undefined
    }
    if (this.#statusTimer !== undefined) {
      clearTimeout(this.#statusTimer)
      this.#statusTimer = undefined
    }
    this.#stopMetadata()
  }

  /** Cancel the scheduled metadata request and abort the one that is out. */
  #stopMetadata(): void {
    if (this.#metadataTimer !== undefined) {
      clearTimeout(this.#metadataTimer)
      this.#metadataTimer = undefined
    }
    this.#metadataSlot.abort()
  }

  #scheduleMetadata(generation: number, delay: number): void {
    if (this.#isStale(generation) || this.#metadataTimer !== undefined) {
      return
    }
    if (this.#metadataOut) {
      this.#metadataWaiting = generation
      return
    }
    this.#metadataTimer = setTimeout(() => {
      this.#metadataTimer = undefined
      void this.#pollMetadata(generation)
    }, delay)
  }

  /**
   * Read the live broadcast's viewers, likes and title edits from `/updated_metadata` (see
   * `updatedMetadata.ts`), through the same client the chat is read with, and reschedule. Runs only
   * while the stream is live, one request at a time per source, across reconnects and video
   * changes: a request is aborted at its 15 s deadline, on a disconnect and when the source moves
   * to another video, and the next one waits until it has really ended (a request that ignores
   * the abort keeps the slot until then). The values belong to the video they were read for, so a
   * new video starts empty, and a source that reconnected or moved to a new video while a request
   * was out asks again as soon as that request has ended. A failure keeps the last values, drops
   * the continuation (the next request starts again from the video id) and waits longer; it never
   * changes the stream state, the stall reporting or the end detection.
   */
  async #pollMetadata(generation: number): Promise<void> {
    const videoId = this.#videoId
    const yt = this.#clientOf(this.#reading)
    if (
      this.#isStale(generation) ||
      this.#streamStatus.state !== 'live' ||
      videoId === undefined ||
      yt === undefined ||
      this.#metadataOut
    ) {
      return
    }
    this.#metadataOut = true
    this.#metadataWaiting = undefined
    const args = { ...this.#metadataTarget(videoId), parse: false as const }
    let ended: Promise<unknown> = Promise.resolve()
    const outcome = await this.#metadataSlot.run((signal) => {
      // youtubei.js takes no signal: the fetch underneath reads this one from the ambient context.
      const sent = withRequestSignal(signal, () => yt.actions.execute('/updated_metadata', args))
      ended = sent.catch(() => undefined)
      return sent
    })
    let delay = METADATA_RETRY_MS
    if (outcome.ok) {
      delay = this.#applyMetadata(generation, videoId, outcome.value)
    } else if (!this.#isStale(generation) && this.#liveMeta?.videoId === videoId) {
      const { continuation: _dropped, ...kept } = this.#liveMeta
      this.#liveMeta = kept
    }
    // A request that ignored its abort still holds the slot: nothing is asked until it has ended.
    await ended
    this.#metadataOut = false
    this.#scheduleNextMetadata(generation, videoId, delay)
  }

  /**
   * The metadata request `generation` made for `videoId` has ended and the slot is free: wait
   * `delay` when both are still current, or ask at once for whoever replaced them (a reconnect, a
   * new video) and found the slot taken meanwhile.
   */
  #scheduleNextMetadata(generation: number, videoId: string, delay: number): void {
    if (this.#streamStatus.state !== 'live') {
      return
    }
    if (!this.#isStale(generation) && this.#videoId === videoId) {
      this.#scheduleMetadata(generation, delay)
    } else if (this.#metadataWaiting === this.#generation) {
      this.#scheduleMetadata(this.#generation, 0)
    }
  }

  /** Where the next metadata request for `videoId` starts: its continuation, else the video. */
  #metadataTarget(videoId: string): { videoId: string } | { continuation: string } {
    const continuation =
      this.#liveMeta?.videoId === videoId ? this.#liveMeta.continuation : undefined
    return continuation === undefined ? { videoId } : { continuation }
  }

  /**
   * Take one `/updated_metadata` response for `videoId` into the live status, unless the source
   * moved on meanwhile; returns the wait before the next request.
   */
  #applyMetadata(generation: number, videoId: string, response: { data: unknown }): number {
    if (this.#isStale(generation) || this.#videoId !== videoId) {
      return METADATA_POLL_MS
    }
    const meta: LiveMeta = this.#liveMeta?.videoId === videoId ? this.#liveMeta : { videoId }
    const update = parseUpdatedMetadata(response.data)
    // A response that leaves a value out keeps the last one read for this video; a count marked
    // not live clears it.
    const next: LiveMeta = { videoId }
    const viewers = update.viewers === null ? undefined : (update.viewers ?? meta.viewers)
    const likes = update.likes ?? meta.likes
    if (update.continuation !== undefined) {
      next.continuation = update.continuation
    }
    if (viewers !== undefined) {
      next.viewers = viewers
    }
    if (likes !== undefined) {
      next.likes = likes
    }
    this.#liveMeta = next
    this.#updateTitle(update.title)
    this.#refreshStatus()
    const suggested = Math.max(update.timeoutMs ?? 0, METADATA_POLL_MS)
    return Math.min(suggested + Math.random() * METADATA_JITTER_MS, METADATA_MAX_DELAY_MS)
  }
}

/** Map a fetched channel page onto the user card's profile; undefined when even a title is missing. */
function profileFromChannel(userId: string, channel: unknown): UserProfile | undefined {
  if (!isObject(channel)) {
    return undefined
  }
  const metadata = isObject(channel['metadata']) ? channel['metadata'] : {}
  const header = readHeader(channel['header'])
  const displayName = nonEmpty(textOf(metadata['title'])) ?? nonEmpty(header.title)
  if (displayName === undefined) {
    return undefined
  }
  const handle = header.handle ?? handleFromUrl(metadata['vanity_channel_url'])
  const avatarUrl = largestThumbnailUrl([...thumbnailList(metadata['avatar']), ...header.avatars])
  const audience = nonEmpty(header.audience)
  const description = truncateDescription(nonEmpty(textOf(metadata['description'])))
  return {
    platform: 'youtube',
    userId,
    displayName,
    url: `https://www.youtube.com/channel/${userId}`,
    ...(handle !== undefined && { handle }),
    ...(avatarUrl !== undefined && { avatarUrl }),
    ...(audience !== undefined && { audience }),
    ...(description !== undefined && { description })
  }
}

interface ChannelHeaderFields {
  title: string | undefined
  handle: string | undefined
  audience: string | undefined
  avatars: readonly unknown[]
}

/** Channel-header fields, merged across whichever header generations the page carries. */
function readHeader(header: unknown): ChannelHeaderFields {
  const node = isObject(header) ? header : {}
  const c4 = readC4Header(node)
  const page = readPageHeader(isObject(node['content']) ? node['content'] : undefined)
  return {
    title: c4.title ?? page.title,
    handle: c4.handle ?? page.handle,
    audience: c4.audience ?? page.audience,
    avatars: [...c4.avatars, ...page.avatars]
  }
}

/**
 * The `@handle` in a channel's canonical URL (`https://www.youtube.com/@handle`), or undefined for
 * a channel without one (`/channel/UC…`, a legacy `/c/` or `/user/` URL) or no URL at all.
 */
function handleFromChannelUrl(url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined
  }
  let path: string
  try {
    path = decodeURIComponent(new URL(url, 'https://www.youtube.com').pathname)
  } catch {
    return undefined
  }
  const handle = path.split('/').find((segment) => segment.startsWith('@'))
  return handle !== undefined && handle.length > 1 ? handle : undefined
}

/** The classic C4TabbedHeader: author, subscriber count, and handle live directly on the node. */
function readC4Header(header: Record<string, unknown>): ChannelHeaderFields {
  const author = isObject(header['author']) ? header['author'] : {}
  return {
    title: typeof author['name'] === 'string' ? author['name'] : undefined,
    handle: textOf(header['channel_handle']),
    audience: textOf(header['subscribers']),
    avatars: thumbnailList(author['thumbnails'])
  }
}

/** The newer PageHeader's content view: the "@handle" and "1.23M subscribers" strings sit in its metadata rows. */
function readPageHeader(content: Record<string, unknown> | undefined): ChannelHeaderFields {
  if (content === undefined) {
    return { title: undefined, handle: undefined, audience: undefined, avatars: [] }
  }
  const texts = metadataRowTexts(content['metadata'])
  const image = isObject(content['image']) ? content['image'] : {}
  return {
    title: isObject(content['title']) ? textOf(content['title']['text']) : undefined,
    handle: texts.find((text) => text.startsWith('@')),
    audience: texts.find((text) => /subscriber/i.test(text)),
    // A DecoratedAvatarView nests an AvatarView; a ContentPreviewImageView carries the list directly.
    avatars: thumbnailList(isObject(image['avatar']) ? image['avatar']['image'] : image['image'])
  }
}

/** All metadata-row strings from a PageHeader content view ("@handle", "1.23M subscribers", …). */
function metadataRowTexts(metadata: unknown): string[] {
  const rows = isObject(metadata) ? metadata['metadata_rows'] : undefined
  if (!Array.isArray(rows)) {
    return []
  }
  const texts: string[] = []
  for (const row of rows) {
    const parts = isObject(row) ? row['metadata_parts'] : undefined
    if (!Array.isArray(parts)) {
      continue
    }
    for (const part of parts) {
      const text = isObject(part) ? nonEmpty(textOf(part['text'])) : undefined
      if (text !== undefined) {
        texts.push(text)
      }
    }
  }
  return texts
}

/** The largest thumbnail's URL among youtubei.js `Thumbnail` entries, read defensively. */
function largestThumbnailUrl(thumbnails: readonly unknown[]): string | undefined {
  let url: string | undefined
  let largest = -1
  for (const thumbnail of thumbnails) {
    if (!isObject(thumbnail) || typeof thumbnail['url'] !== 'string') {
      continue
    }
    const width = typeof thumbnail['width'] === 'number' ? thumbnail['width'] : 0
    if (width > largest) {
      largest = width
      url = thumbnail['url']
    }
  }
  return url
}

function thumbnailList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/** The plain string of a youtubei.js `Text` node (or a raw string). */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (isObject(value) && typeof value['text'] === 'string') {
    return value['text']
  }
  return undefined
}

/** The `@handle` segment of a vanity channel URL (e.g. `http://www.youtube.com/@PixelGardener`). */
function handleFromUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') {
    return undefined
  }
  return url.match(/\/(@[^/?#]+)/)?.[1]
}

/** Collapse empty strings to undefined: youtubei.js `Text` nodes can parse to `''`. */
function nonEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value
}

/** Cap a channel description for the card; the page exposes the full multi-paragraph text. */
function truncateDescription(text: string | undefined): string | undefined {
  if (text === undefined || text.length <= PROFILE_DESCRIPTION_MAX) {
    return text
  }
  return `${text.slice(0, PROFILE_DESCRIPTION_MAX - 1).trimEnd()}…`
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
