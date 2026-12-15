import type { ChatEvent } from '@shared/model'

type Sink = (events: ChatEvent[]) => void

/**
 * Holds live event batches until main's replay ring arrives, so replayed history fills the buffers
 * before live messages append.
 *
 * Main records every chat event in its ring before sending it, and sends the replay through the
 * same stream behind every event it holds. So when the replay arrives, the held batches are
 * exactly the live events this renderer received that the replay may repeat: their messages are
 * taken out of the replay, and the held batches then apply as live, in order, raising their
 * alerts once. The messages the replay keeps never reached this renderer (sent before it was
 * listening, or the oldest dropped from the preload queue), so they are older than every held line. A held or hidden row that a received replacement put in
 * the ring stays in the replay, and that replacement then merges into it.
 *
 * Lives in a ref shared across effect runs: under StrictMode (dev) the first mount drains the
 * preload queue into its hold and is immediately cleaned up — a closure-local hold would discard
 * those batches, and the remount could never see them (the preload queue is already empty). The
 * gate keeps them for whichever mount receives the replay.
 */
export class BacklogGate {
  #held: ChatEvent[][] | undefined = []

  /**
   * Apply a live batch now, or hold it until the replay arrives. A replay ends the hold: `fold`
   * gets it without the messages already received, then the held batches go to `live`. A replay
   * that arrives after the hold has ended is dropped; its rows are already shown.
   */
  deliver(events: ChatEvent[], live: Sink, fold: Sink): void {
    const at = events.findIndex((event) => event.kind === 'replay')
    const replay = events[at]
    if (this.#held === undefined || replay?.kind !== 'replay') {
      this.#pass(events, live)
      return
    }
    const held = this.#held
    held.push(events.slice(0, at))
    this.#held = undefined
    fold(withoutReceived(replay.events, held))
    for (const batch of held) {
      this.#pass(batch, live)
    }
    this.#pass(events.slice(at + 1), live)
  }

  /** No replay will come (the request failed): apply held batches as live, in order. */
  release(live: Sink): void {
    const held = this.#held ?? []
    this.#held = undefined
    for (const batch of held) {
      this.#pass(batch, live)
    }
  }

  /** Resume holding for the next replay (effect cleanup → StrictMode remount). */
  rearm(): void {
    this.#held ??= []
  }

  #pass(events: ChatEvent[], live: Sink): void {
    if (this.#held !== undefined) {
      this.#held.push(events)
      return
    }
    const batch = events.filter((event) => event.kind !== 'replay')
    if (batch.length > 0) {
      live(batch)
    }
  }
}

/** `replayed` without the messages that also arrived in `received`, matched by chat and id. */
function withoutReceived(replayed: ChatEvent[], received: ChatEvent[][]): ChatEvent[] {
  const keys = new Set<string>()
  for (const batch of received) {
    for (const event of batch) {
      if (event.kind === 'message') {
        keys.add(messageKey(event.channelId, event.message.id))
      }
    }
  }
  return replayed.filter(
    (event) => event.kind !== 'message' || !keys.has(messageKey(event.channelId, event.message.id))
  )
}

function messageKey(channelId: string, id: string): string {
  return `${channelId}\n${id}`
}
