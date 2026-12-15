import type { ChatEvent, Platform, UserNote, UserNotesLoad } from '@shared/model'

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
 *   touched: Collects the keys an event changed (so a load answered later can't undo them).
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
 * Where the notes stand in this window. `loading`: asked for, not here yet. `ready`: loaded.
 * `warned`: loaded, but part of the notes file couldn't be used (a copy of it was kept). `blocked`:
 * main can't use the notes file, so nothing can be saved. `failed`: the request itself failed.
 */
export type NotesStatus = 'loading' | 'ready' | 'warned' | 'blocked' | 'failed'

/** The notes as this window shows them, replaced (never mutated) on each change. */
export interface NotesView {
  notes: NoteMap
  status: NotesStatus
  /** What main said went wrong with the notes file (`warned`, `blocked`). */
  problem?: string
}

export const INITIAL_NOTES_VIEW: NotesView = { notes: new Map(), status: 'loading' }

/**
 * Loads the notes from main and keeps them current from `userNote` events.
 *
 * One request is in flight at a time: asking again meanwhile joins it. A note an event changed
 * while a request was out keeps that newer state when the request's answer arrives. A request that
 * fails after the notes were loaded leaves them as they are. Nothing here asks again on its own:
 * {@link load} and {@link retryIfUnavailable} run only when the caller says so.
 */
export class NotesLoader {
  readonly #fetch: () => Promise<UserNotesLoad>
  readonly #onChange: (view: NotesView) => void
  #view: NotesView = INITIAL_NOTES_VIEW
  #sequence = 0
  /** The request that is out: its id, and the keys events have changed since it was sent. */
  #inFlight: { id: number; touched: Set<string> } | undefined

  /**
   * Args:
   *   fetch: Asks main for the notes; may reject.
   *   onChange: Called with the new view each time it changes.
   */
  constructor(fetch: () => Promise<UserNotesLoad>, onChange: (view: NotesView) => void) {
    this.#fetch = fetch
    this.#onChange = onChange
  }

  view(): NotesView {
    return this.#view
  }

  /** Ask main for the notes, unless a request is already out. */
  load(): void {
    if (this.#inFlight !== undefined) {
      return
    }
    this.#sequence += 1
    const id = this.#sequence
    this.#inFlight = { id, touched: new Set() }
    if (this.#view.status === 'failed' || this.#view.status === 'blocked') {
      this.#show({ notes: this.#view.notes, status: 'loading' })
    }
    this.#fetch().then(
      (loaded) => {
        this.#settle(id, loaded)
      },
      () => {
        this.#settle(id, undefined)
      }
    )
  }

  /** Ask again after the notes couldn't be loaded or used; otherwise do nothing. */
  retryIfUnavailable(): void {
    if (this.#view.status === 'failed' || this.#view.status === 'blocked') {
      this.load()
    }
  }

  /** Fold a batch's `userNote` events into the notes (other kinds are ignored). */
  applyEvents(events: readonly ChatEvent[]): void {
    const notes = applyNoteEvents(this.#view.notes, events, this.#inFlight?.touched)
    if (notes !== this.#view.notes) {
      this.#show({ ...this.#view, notes })
    }
  }

  /** Apply the answer (undefined: it failed) of request `id`, if that is still the one out. */
  #settle(id: number, loaded: UserNotesLoad | undefined): void {
    const request = this.#inFlight
    if (request === undefined || request.id !== id) {
      return
    }
    this.#inFlight = undefined
    if (loaded === undefined) {
      // Notes already on screen stay usable: only a window still waiting has nothing to show.
      if (this.#view.status === 'loading') {
        this.#show({ notes: this.#view.notes, status: 'failed' })
      }
      return
    }
    this.#show({
      notes: mergeLoadedNotes(this.#view.notes, loaded.notes, request.touched),
      status: loaded.status,
      ...(loaded.status === 'ready' ? {} : { problem: loaded.problem })
    })
  }

  #show(view: NotesView): void {
    this.#view = view
    this.#onChange(view)
  }
}

/**
 * The notes main returned, merged under what events already changed meanwhile: a note saved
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
