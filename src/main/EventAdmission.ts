import type { ChatEvent } from '@shared/model'

/** Message ids remembered per open channel; past this the oldest is forgotten first. */
export const ADMITTED_IDS_PER_CHANNEL = 20_000

/**
 * Decides, before anything else sees an event, whether it is a repeat of a line already taken.
 *
 * A chat line (`message`) is admitted once per channel and message id: the platforms re-send lines
 * (YouTube repeats its opening lines after a view switch, a reconnect replays recent chat), and a
 * repeat must not be logged, counted, collected as a donation, moderated or shown twice. Every
 * other event is always admitted: a `replace`, a clear or a status describes a line or a channel,
 * it does not add one.
 *
 * Memory is bounded: at most `capacity` ids per channel, the oldest admitted forgotten first, and
 * a channel's ids are dropped when it is released. A line whose id has been forgotten is admitted
 * again, as it would be after a restart.
 *
 * A whole-chat clear forgets nothing here: a cleared line that a platform sends again (the Twitch
 * backlog after a reconnect, a YouTube reload) is still a repeat and stays dropped, so the re-send
 * does not undo a moderator's clear.
 */
export class EventAdmission {
  readonly #capacity: number
  /** Channel → the message ids admitted there, oldest first. */
  readonly #admitted = new Map<string, Set<string>>()

  constructor(capacity: number = ADMITTED_IDS_PER_CHANNEL) {
    this.#capacity = capacity
  }

  /**
   * Whether the event goes on to the sinks. False only for a chat line whose id this channel has
   * already admitted.
   *
   * Args:
   *   channelId: The column the event arrived on.
   *   event: The event to judge.
   */
  admit(channelId: string, event: ChatEvent): boolean {
    if (event.kind !== 'message') {
      return true
    }
    const ids = this.#admitted.get(channelId) ?? new Set<string>()
    this.#admitted.set(channelId, ids)
    if (ids.has(event.message.id)) {
      return false
    }
    ids.add(event.message.id)
    if (ids.size > this.#capacity) {
      const oldest = ids.values().next()
      if (oldest.done !== true) {
        ids.delete(oldest.value)
      }
    }
    return true
  }

  /** Forget a channel's ids: it was removed, and one reopened under the same id starts afresh. */
  release(channelId: string): void {
    this.#admitted.delete(channelId)
  }

  /** The open channels changed: release every channel not in `open`. */
  retainChannels(open: readonly string[]): void {
    const kept = new Set(open)
    for (const channelId of this.#admitted.keys()) {
      if (!kept.has(channelId)) {
        this.release(channelId)
      }
    }
  }
}
