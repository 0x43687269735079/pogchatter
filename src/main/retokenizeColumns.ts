import type { ChatEvent, Platform } from '@shared/model'
import type { EmoteEngine, EmoteScope, IndexChange } from '@main/emotes/EmoteEngine'
import type { EventBacklog } from '@main/EventBacklog'
import { retokenizeAgainst } from '@main/retokenize'

/**
 * Re-run the buffered messages of every column an emote-index change touches, and hand on the rows
 * that came out different.
 *
 * A channel's 7TV set often finishes loading after the first messages did, leaving an emote's name
 * sitting in those rows as plain text; and a column that closes or is re-linked leaves its emotes
 * rendered in rows that no longer resolve them. An `'all'` change touches every column; a scope
 * change touches the columns the engine says it reaches (the one on that scope and those linked to
 * it). Each column is resolved once for all of its rows. A column's changed rows go out as one
 * `fragments` event, which carries nothing but each row's id and new fragments: the replay ring
 * records it and the renderer gets it through `push`, each applying it to its buffer in one pass.
 * A row therefore keeps everything else the ring or the renderer holds for it, such as a held
 * message's review state, and is not tagged or alerted again. `push` reaches the renderer directly
 * rather than every event sink, since nothing else follows a row's rendering. A column with no
 * changed row is neither recorded nor pushed.
 *
 * Args:
 *   changed: The scope whose emotes changed, or `'all'` when every column has to be resolved again.
 *   deps: The open columns with their emote scopes, the engine, the replay ring, and the push to
 *     the renderer.
 */
export function retokenizeColumns(
  changed: IndexChange,
  deps: {
    columns: () => Array<{ id: string; platform: Platform; scope: EmoteScope | undefined }>
    engine: Pick<EmoteEngine, 'affects' | 'tokenizerFor'>
    backlog: Pick<EventBacklog, 'messagesFor' | 'record'>
    push: (event: ChatEvent) => void
  }
): void {
  for (const column of deps.columns()) {
    const { scope } = column
    if (!deps.engine.affects(changed, scope)) {
      continue
    }
    const updated = retokenizeAgainst(
      deps.backlog.messagesFor(column.id),
      deps.engine.tokenizerFor(column.platform, scope?.channelId)
    )
    if (updated.length === 0) {
      continue
    }
    const event: ChatEvent = {
      kind: 'fragments',
      channelId: column.id,
      rows: updated.map(({ id, fragments }) => ({ id, fragments }))
    }
    deps.backlog.record(event)
    deps.push(event)
  }
}
