import { BACKLOG_MESSAGES_PER_CHANNEL } from '@shared/model'
import type { AppSettings, ChatEvent, ChatMessage } from '@shared/model'
import { type HighlightHit, matchHighlight } from '@renderer/highlights'
import { isFlagged } from '@renderer/moderation'

/**
 * Seen-id capacity for {@link SeenMessageIds}: twice the buffer, floored at twice the backlog
 * replay size. With a small buffer (100), `bufferSize * 2` alone would be smaller than the
 * 300-message replay, so folding a busy channel's backlog would evict its own oldest ids within
 * one filter() call — and re-sent messages would then re-fire alerts right after a crash-reload.
 */
export function seenIdCapacity(bufferSize: number): number {
  return Math.max(bufferSize * 2, BACKLOG_MESSAGES_PER_CHANNEL * 2)
}

/**
 * Bounded per-channel memory of message ids already delivered, used to drop re-sent messages
 * (YouTube invalidation re-sends, reader-reconnect replays, backlog/live overlap) BEFORE the
 * alert policy runs — the in-buffer dedup in chatState protects only the rows, not the sounds,
 * flashes, notifications, or the msgs/sec counter. FIFO eviction at `capacity` ids per channel.
 */
export class SeenMessageIds {
  readonly #byChannel = new Map<string, Set<string>>()

  /**
   * `events` without messages whose id was already seen, recording the new ones. A whole-chat
   * clear forgets the channel's ids along with its buffer (main's admission already drops a
   * re-sent cleared line, so none reaches here); a channels event drops state for removed channels.
   */
  filter(events: ChatEvent[], capacity: number): ChatEvent[] {
    const kept: ChatEvent[] = []
    for (const event of events) {
      if (event.kind === 'message') {
        const ids = this.#idsFor(event.channelId)
        if (ids.has(event.message.id)) {
          continue
        }
        this.#remember(ids, event.message.id, capacity)
      } else if (event.kind === 'replace') {
        // A replace can surface an unbuffered held/hidden row (the standing moderation backlog), so
        // record its id — otherwise a later same-id `message` would pass the filter and the alert
        // pipeline would count/sound/notify for a row that's already shown.
        if (event.message.held !== undefined || event.message.deleted === true) {
          this.#remember(this.#idsFor(event.channelId), event.message.id, capacity)
        }
      } else if (event.kind === 'clear') {
        if (event.target.messageId === undefined && event.target.userId === undefined) {
          this.#byChannel.delete(event.channelId)
        }
      } else if (event.kind === 'channels') {
        const present = new Set(event.channels.map((channel) => channel.id))
        for (const channelId of this.#byChannel.keys()) {
          if (!present.has(channelId)) {
            this.#byChannel.delete(channelId)
          }
        }
      }
      kept.push(event)
    }
    return kept
  }

  #idsFor(channelId: string): Set<string> {
    let ids = this.#byChannel.get(channelId)
    if (ids === undefined) {
      ids = new Set()
      this.#byChannel.set(channelId, ids)
    }
    return ids
  }

  /** Record `id` as seen, evicting the oldest ids past `capacity` (FIFO). */
  #remember(ids: Set<string>, id: string, capacity: number): void {
    ids.add(id)
    while (ids.size > capacity) {
      const oldest = ids.values().next().value
      if (oldest === undefined) {
        break
      }
      ids.delete(oldest)
    }
  }
}

/** What a message matched while {@link tagMessage} tagged it. */
export interface MessageHits {
  /** The highlight it matched, with that rule's alert flags; undefined when it matched none. */
  highlight: HighlightHit | undefined
  /** Whether it trips the moderation watchlist. */
  watchlist: boolean
}

/**
 * Tag a new message or a replacement with its highlight colour (`ping`) and its watchlist flag
 * (`flagged`, `termMatch`), and report what it matched so `ingestChatBatch` can decide the alerts.
 *
 * The tags are written onto `message` itself, before it reaches the buffers. A new message is
 * buffered as that same object. A replacement of a buffered row is not: the buffer keeps a merged
 * copy (`mergeReplacement`), which takes these tags from `message` and keeps what the buffered row
 * had already learnt. Either way the tags render without another pass.
 */
export function tagMessage(message: ChatMessage, settings: AppSettings): MessageHits {
  const highlight = matchHighlight(message, settings.highlights)
  if (highlight !== undefined) {
    message.ping = { color: highlight.color }
  }
  // A replayed row whose flags a moderator cleared stays cleared.
  const watchlist = message.flagCleared !== true && isFlagged(message, settings.moderation.rules)
  if (watchlist) {
    message.flagged = true
    message.termMatch = true
  }
  return { highlight, watchlist }
}
