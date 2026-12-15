import type { ChatEvent, Platform } from '@shared/model'
import type { EmoteEngine, EmoteScope, IndexChange } from '@main/emotes/EmoteEngine'
import type { EventBacklog } from '@main/EventBacklog'
import { retokenizeAgainst } from '@main/retokenize'

/**
 * Re-run the buffered messages of every column an emote-index change touches, and hand on the rows
 * that came out different.
 *
 * A channel's 7TV set (or the shared library every column tokenizes against) often finishes loading
 * after the first messages did, leaving an emote's name sitting in those rows as plain text. A
 * `'shared'` change touches every column; a scope change touches only the columns on that scope.
 * Each changed row replaces its entry in the replay ring and is pushed as a `replace` event, which
 * swaps a rendered row in place, so `push` must reach the renderer directly rather than every event
 * sink (no second chat-log line, no donation re-collection, no debug line).
 *
 * Args:
 *   changed: The scope whose emotes changed, or `'shared'` for the everywhere layer.
 *   deps: The open columns with their emote scopes, the tokenizer, the replay ring, and the push
 *     to the renderer.
 */
export function retokenizeColumns(
  changed: IndexChange,
  deps: {
    columns: () => Array<{ id: string; platform: Platform; scope: EmoteScope | undefined }>
    engine: Pick<EmoteEngine, 'tokenize'>
    backlog: Pick<EventBacklog, 'messagesFor' | 'replaceMessage'>
    push: (event: ChatEvent) => void
  }
): void {
  for (const column of deps.columns()) {
    const { scope } = column
    const affected =
      changed === 'shared' ||
      (scope?.platform === changed.platform && scope.channelId === changed.channelId)
    if (!affected) {
      continue
    }
    const updated = retokenizeAgainst(deps.backlog.messagesFor(column.id), (fragments) =>
      deps.engine.tokenize(fragments, column.platform, scope?.channelId)
    )
    for (const message of updated) {
      deps.backlog.replaceMessage(column.id, message)
      deps.push({ kind: 'replace', channelId: column.id, message })
    }
  }
}
