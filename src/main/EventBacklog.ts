import { BACKLOG_MESSAGES_PER_CHANNEL } from '@shared/model'
import type {
  ChannelInfo,
  ChatEvent,
  ChatMessage,
  ClearTarget,
  FragmentRefresh
} from '@shared/model'
import { clearAuthorFlags, flagAuthorMessages } from '@shared/authorFlag'
import {
  markDeleted,
  mergeReplacement,
  refreshFragments,
  trimToCapacity
} from '@shared/retainedRows'

/**
 * Bounded per-channel ring of the chat already sent to the renderer, replayed via
 * `chat:requestBacklog` so a fresh renderer (startup race, crash-reload) refills its buffers instead
 * of opening empty. Clears are applied in place — deletions marked, whole-chat wipes emptied — so
 * the snapshot is plain message events the renderer folds through its normal path; channel
 * removals prune the ring via the same `channels` events the renderer sees. Deletion, replacement,
 * fragment refreshes and trimming follow the rules the renderer uses (`@shared/retainedRows`).
 */
export class EventBacklog {
  readonly #byChannel = new Map<string, ChatMessage[]>()
  readonly #capacity: () => number

  /**
   * Args:
   *   capacity: How many messages to keep per channel — the renderer's buffer size, so a catalogue
   *     change can re-tokenise every row the renderer still shows, not only the newest few. Rows
   *     awaiting review are carried past it like the renderer carries them.
   */
  constructor(capacity: () => number = () => BACKLOG_MESSAGES_PER_CHANNEL) {
    this.#capacity = capacity
  }

  record(event: ChatEvent): void {
    switch (event.kind) {
      case 'message':
        this.#insert(event.channelId, event.message)
        return
      case 'replace':
        this.#applyReplace(event.channelId, event.message)
        return
      case 'fragments':
        this.#applyFragments(event.channelId, event.rows)
        return
      case 'clear':
        this.#applyClear(event.channelId, event.target)
        return
      case 'authorUpdate':
        this.#applyAuthorUpdate(event.channelId, event.login, event.avatarUrl)
        return
      case 'authorFlag':
        this.#updateRows(event.channelId, (list) =>
          flagAuthorMessages(list, event.authorId, event.reason)
        )
        return
      case 'authorFlagsCleared':
        this.#updateRows(event.channelId, (list) => clearAuthorFlags(list, event.authorId))
        return
      case 'channels':
        this.#retainChannels(event.channels)
        return
      default:
        return
    }
  }

  /** The retained history as message events, per channel in arrival order. */
  snapshot(): ChatEvent[] {
    const events: ChatEvent[] = []
    for (const [channelId, list] of this.#byChannel) {
      for (const message of list) {
        events.push({ kind: 'message', channelId, message })
      }
    }
    return events
  }

  /** The channel's currently buffered chat messages (from `message` events only), oldest first. */
  messagesFor(channelId: string): ChatMessage[] {
    return [...(this.#byChannel.get(channelId) ?? [])]
  }

  /** Append a row and trim the channel to the configured capacity. */
  #insert(channelId: string, message: ChatMessage): void {
    const list = this.#byChannel.get(channelId) ?? []
    list.push(message)
    const capacity = this.#capacity()
    this.#byChannel.set(channelId, list.length > capacity ? trimToCapacity(list, capacity) : list)
  }

  #replaceInPlace(channelId: string, list: ChatMessage[], message: ChatMessage): void {
    this.#byChannel.set(
      channelId,
      list.map((m) => (m.id === message.id ? mergeReplacement(m, message) : m))
    )
  }

  /**
   * Apply a YouTube `replaceChatItemAction` (or a Twitch reward back-fill) to the retained ring,
   * mirroring the renderer ({@link applyEventsToMessages}): merge into a buffered id in place (a
   * held card decided to approved/hidden), so a replay shows its decided state rather than the
   * stale pending card; retain an unbuffered held or hidden replacement (the standing moderation
   * backlog, whose original add predates this ring) so it isn't lost; ignore a plain unbuffered
   * approved/edited replacement (nothing to moderate). Retained held items re-sort into chat order
   * on replay (the renderer folds the snapshot's `message` events through its by-timestamp insert).
   */
  #applyReplace(channelId: string, message: ChatMessage): void {
    const list = this.#byChannel.get(channelId)
    if (list?.some((m) => m.id === message.id) === true) {
      this.#replaceInPlace(channelId, list, message)
      return
    }
    if (message.held === undefined && message.deleted !== true) {
      return
    }
    this.#insert(channelId, mergeReplacement(undefined, message))
  }

  /** Keep the ring in step with the renderer, so a later replay shows the rows as re-tokenized. */
  #applyFragments(channelId: string, rows: readonly FragmentRefresh[]): void {
    const list = this.#byChannel.get(channelId)
    if (list === undefined) {
      return
    }
    const refreshed = refreshFragments(list, rows)
    if (refreshed !== list) {
      this.#byChannel.set(channelId, refreshed)
    }
  }

  #applyClear(channelId: string, target: ClearTarget): void {
    const list = this.#byChannel.get(channelId)
    if (list === undefined) {
      return
    }
    const { messageId, userId } = target
    if (messageId !== undefined) {
      this.#byChannel.set(
        channelId,
        list.map((m) => (m.id === messageId ? markDeleted(m) : m))
      )
    } else if (userId !== undefined) {
      this.#byChannel.set(
        channelId,
        list.map((m) => (m.author.id === userId ? markDeleted(m) : m))
      )
    } else {
      this.#byChannel.delete(channelId)
    }
  }

  /**
   * Back-fill the retained ring like the renderer back-fills its buffers, so a replayed history
   * doesn't resurrect the placeholder avatars the live view already healed.
   */
  #applyAuthorUpdate(channelId: string, login: string, avatarUrl: string): void {
    const list = this.#byChannel.get(channelId)
    if (list === undefined) {
      return
    }
    this.#byChannel.set(
      channelId,
      list.map((m) =>
        m.author.name === login && m.author.avatarUrl === undefined
          ? { ...m, author: { ...m.author, avatarUrl } }
          : m
      )
    )
  }

  /**
   * Keep the ring in step with the renderer, so a reload's replay shows the flags as they stand.
   * `update` returns the list itself when it changes no row.
   */
  #updateRows(channelId: string, update: (list: ChatMessage[]) => ChatMessage[]): void {
    const list = this.#byChannel.get(channelId)
    if (list !== undefined) {
      this.#byChannel.set(channelId, update(list))
    }
  }

  #retainChannels(channels: readonly ChannelInfo[]): void {
    const present = new Set(channels.map((channel) => channel.id))
    for (const channelId of this.#byChannel.keys()) {
      if (!present.has(channelId)) {
        this.#byChannel.delete(channelId)
      }
    }
  }
}
