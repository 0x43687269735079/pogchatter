import type { ChatEvent, Platform, UserNote } from '@shared/model'

/** Notes by account, keyed `<platform>:<userId>` (the same key monitored users use). */
export type NoteMap = ReadonlyMap<string, UserNote>

export function noteKey(platform: Platform, userId: string): string {
  return `${platform}:${userId}`
}

/**
 * Fold `userNote` events into the note map. Returns `prev` itself when no event touched it, so the
 * rows reading the map don't re-render on ordinary chat batches.
 *
 * Args:
 *   prev: The current notes.
 *   events: A batch from main, of any kinds.
 *   touched: Collects the keys an event changed (so a slower initial load can't undo them).
 */
export function applyNoteEvents(
  prev: NoteMap,
  events: readonly ChatEvent[],
  touched?: Set<string>
): NoteMap {
  let next: Map<string, UserNote> | undefined
  for (const event of events) {
    if (event.kind !== 'userNote') {
      continue
    }
    next ??= new Map(prev)
    const key = noteKey(event.platform, event.userId)
    touched?.add(key)
    if (event.note === undefined) {
      next.delete(key)
    } else {
      next.set(key, event.note)
    }
  }
  return next ?? prev
}

/**
 * The notes loaded at start-up, merged under what events already changed meanwhile: a note saved
 * or deleted after the load was requested keeps its newer state.
 *
 * Args:
 *   current: The notes as events have left them.
 *   loaded: The full list main returned.
 *   touched: The keys events changed since the load was requested.
 */
export function mergeLoadedNotes(
  current: NoteMap,
  loaded: readonly UserNote[],
  touched: ReadonlySet<string>
): NoteMap {
  const next = new Map<string, UserNote>()
  for (const note of loaded) {
    const key = noteKey(note.platform, note.userId)
    if (!touched.has(key)) {
      next.set(key, note)
    }
  }
  for (const key of touched) {
    const note = current.get(key)
    if (note !== undefined) {
      next.set(key, note)
    }
  }
  return next
}
