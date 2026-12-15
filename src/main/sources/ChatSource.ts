import { EventEmitter } from 'node:events'
import type {
  ChatAction,
  ChatMessage,
  ClearTarget,
  Platform,
  SendReply,
  SourceStatus,
  UserModerationActivity,
  UserProfile
} from '@shared/model'
import type { JoinedTextResult } from '@main/accountAge/ageEvidence'

export interface ChatSourceEventMap {
  message: [message: ChatMessage]
  /** Replace a buffered message in place, keyed by `message.id` (YouTube `replaceChatItemAction`). */
  replace: [message: ChatMessage]
  status: [status: SourceStatus]
  clear: [target: ClearTarget]
  /** The signed-in user's send eligibility changed (reason set = blocked, undefined = allowed). */
  restriction: [reason: string | undefined]
  /**
   * The source (re)resolved which video its chat reads (YouTube). Fires on first resolve and on each
   * change — e.g. a `@handle` column following a channel rolls to the next stream when the live one
   * ends — so the manager can drop a standalone column that now duplicates this one.
   */
  resolved: [videoId: string]
  /**
   * The title of the live/upcoming stream this chat belongs to (YouTube). Fires when it's first known
   * and whenever it changes (a stream roll), so the column/monitor label can show the stream title
   * instead of the bare `@handle` — which otherwise reads like a chatter in the monitor's origin tag.
   */
  title: [title: string]
  /**
   * An author's avatar became known after their messages were already emitted (Twitch resolves
   * avatars in a lazy batched lookup), so buffers can back-fill the earlier rows.
   */
  authorUpdate: [login: string, avatarUrl: string]
}

/**
 * A connection to one channel's chat on one platform.
 *
 * Implementations normalize their native payloads to {@link ChatMessage} and
 * surface lifecycle changes via {@link SourceStatus}. The Twitch source is
 * effectively always-on; the YouTube source wraps a lifecycle state machine.
 */
/**
 * The stream a column's moderator-panel requests are about (YouTube): taken when a request is
 * queued, so a request asks about that stream or not at all.
 */
export interface StreamTarget {
  videoId: string
  broadcaster: string
  /** Unique to this target across all sources: a new one is taken whenever the stream changes. */
  revision: number
}

/** One broadcast, as identified by its platform. */
export interface CurrentStream {
  /** Unique per broadcast within its channel: the YouTube video id, or Twitch start time + id. */
  key: string
  title?: string
  /** When the platform says it started (epoch ms). */
  startedAt?: number
}

/**
 * How an unattended ban ended: `sent` — the ban went out and the platform confirmed it;
 * `unconfirmed` — it went out but the platform's answer did not confirm it, so it may or may not
 * have taken effect; `abandoned` — `proceed` answered false, nothing was sent; `refused` — no single
 * item could be proven to be the ban, nothing was sent.
 */
export type UnattendedBanResult = 'sent' | 'unconfirmed' | 'abandoned' | 'refused'

export interface ChatSource {
  readonly id: string
  readonly platform: Platform
  status(): SourceStatus
  connect(): Promise<void>
  disconnect(): Promise<void>
  /** Send a message as the authenticated user. `reply` is a native reply/thread target where supported. Throws if unauthenticated. */
  send(text: string, reply?: SendReply): Promise<void>
  /** The platform + channel id under which this source's custom emotes are loaded, once known. */
  emoteScope?(): { platform: Platform; channelId: string } | undefined
  /** The video id this source is currently reading, once resolved (YouTube). Used to dedup streams. */
  resolvedVideoId?(): string | undefined
  /** Why the signed-in user currently can't send here, if the platform reports a restriction. */
  sendRestriction?(): string | undefined
  /** Re-check send eligibility (e.g. after login or a channel switch changes the identity). */
  refreshSendability?(): void
  /**
   * Right-click actions available on a message for the signed-in account (report/block/moderation),
   * or undefined when they couldn't be read (a failed or refused read), as opposed to a menu that
   * offers none.
   */
  getMessageActions?(menuToken: string): Promise<ChatAction[] | undefined>
  /** Run one of {@link getMessageActions}'s actions; throws on failure. `timeoutSeconds` sets a timeout's duration. */
  runMessageAction?(menuToken: string, actionId: string, timeoutSeconds?: number): Promise<void>
  /**
   * Ban a message's author with nobody confirming it (pre-ban). The source re-reads what it needs,
   * picks the one item it can prove is the ban, then calls `proceed` once, immediately before
   * sending, and sends only if it answers true. Throws on failure.
   */
  runUnattendedBan?(menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult>
  /** Run a held-for-review message's inline action (its opaque token); throws on failure. */
  runHeldAction?(token: string): Promise<void>
  /** A Super Chat's reply thread (the donation then its replies) for the token on a reply's context. */
  getReplyThread?(threadToken: string): Promise<ChatMessage[]>
  /** Platform profile details for an author seen in this chat (user card); undefined when unavailable. */
  getUserProfile?(userId: string): Promise<UserProfile | undefined>
  /** Re-fetch this source's native emotes (Twitch channel emotes, YouTube emoji catalog) on demand. */
  refreshEmotes?(): Promise<void>
  /** A moderator's channel-activity for an author — moderation counts + message history (YouTube). */
  getUserModerationHistory?(userId: string): Promise<UserModerationActivity | undefined>
  /** The stream this column's panel requests are about right now, once resolved (YouTube). */
  streamTarget?(): StreamTarget | undefined
  /**
   * When an author joined the platform, as the moderator channel-activity panel words it
   * ("Joined 15 years ago"), asked about `target`, the {@link streamTarget} taken when the lookup
   * was queued (YouTube).
   */
  channelJoinedText?(userId: string, target: StreamTarget | undefined): Promise<JoinedTextResult>
  /** Normalised username identifying the streamer across platforms, once known. */
  streamerKey?(): string
  /** The YouTube creator channel (id + name) this source's chat belongs to, once resolved. */
  creator?(): { channelId: string; name: string } | undefined
  /**
   * The broadcast this source is reading right now, when the platform identifies one: a YouTube
   * video, or a Twitch stream Helix reports live. Read at the point of use — it changes when a
   * channel column moves to a new video or a Twitch stream starts or ends.
   */
  currentStream?(): CurrentStream | undefined
  on<E extends keyof ChatSourceEventMap>(
    event: E,
    listener: (...args: ChatSourceEventMap[E]) => void
  ): void
  off<E extends keyof ChatSourceEventMap>(
    event: E,
    listener: (...args: ChatSourceEventMap[E]) => void
  ): void
}

/** Shared event plumbing and status tracking for concrete sources. */
export abstract class BaseChatSource implements ChatSource {
  abstract readonly id: string
  abstract readonly platform: Platform

  protected readonly emitter = new EventEmitter()
  protected currentStatus: SourceStatus = { state: 'offline' }
  #sendRestriction: string | undefined

  status(): SourceStatus {
    return this.currentStatus
  }

  sendRestriction(): string | undefined {
    return this.#sendRestriction
  }

  /** Record (and broadcast, on change) why the signed-in user can't send here — or that they can. */
  protected setSendRestriction(reason: string | undefined): void {
    if (reason === this.#sendRestriction) {
      return
    }
    this.#sendRestriction = reason
    this.emitter.emit('restriction', reason)
  }

  on<E extends keyof ChatSourceEventMap>(
    event: E,
    listener: (...args: ChatSourceEventMap[E]) => void
  ): void {
    this.emitter.on(event, listener as (...args: unknown[]) => void)
  }

  off<E extends keyof ChatSourceEventMap>(
    event: E,
    listener: (...args: ChatSourceEventMap[E]) => void
  ): void {
    this.emitter.off(event, listener as (...args: unknown[]) => void)
  }

  protected emitMessage(message: ChatMessage): void {
    this.emitter.emit('message', message)
  }

  /** Replace a buffered message in place by id (YouTube held-message approve/hide, edits). */
  protected emitReplace(message: ChatMessage): void {
    this.emitter.emit('replace', message)
  }

  protected setStatus(status: SourceStatus): void {
    // Sources re-derive their status on poll cycles (e.g. YouTube's 30s waiting-room poll), so an
    // unchanged status would otherwise be re-emitted forever. Statuses are tiny flat objects built
    // from literals with stable key order, so JSON comparison is an adequate deep-equal. Sources
    // that need a re-broadcast (reconnect flows) pass through 'connecting' first, so none is lost.
    if (JSON.stringify(status) === JSON.stringify(this.currentStatus)) {
      return
    }
    this.currentStatus = status
    this.emitter.emit('status', status)
  }

  protected emitClear(target: ClearTarget): void {
    this.emitter.emit('clear', target)
  }

  /** Announce the video id this source is now reading (YouTube), for cross-source de-duplication. */
  protected emitResolved(videoId: string): void {
    this.emitter.emit('resolved', videoId)
  }

  /** Announce the current stream's title (YouTube), for the column/monitor label. */
  protected emitTitle(title: string): void {
    this.emitter.emit('title', title)
  }

  /** Announce a lazily resolved author avatar, so already-buffered rows can be back-filled. */
  protected emitAuthorUpdate(login: string, avatarUrl: string): void {
    this.emitter.emit('authorUpdate', login, avatarUrl)
  }

  abstract connect(): Promise<void>
  abstract disconnect(): Promise<void>
  abstract send(text: string, reply?: SendReply): Promise<void>
}
