import { createContext } from 'react'
import type { ThemeKey } from '@renderer/theme'
import type { NoteMap } from '@renderer/userNotes'

/**
 * Settings that change how a chat row renders, provided once at the root so a row deep in a column
 * (or a modal) reads them without every parent threading a prop through. Rows are memoized on their
 * own props; a context change re-renders the consumers regardless.
 */
export interface RenderPrefs {
  /** Show Twitch chat GIFs as images; off shows each GIF's name as text. */
  embedGifs: boolean
  /** The active theme: chatter name colours are corrected against its backgrounds. */
  theme: ThemeKey
  /** Moderator notes by account: a row marks an author who has one. Changes only when one is saved. */
  notes: NoteMap
  /** Whether the stored notes have been loaded (editing waits for it). */
  notesStatus: NotesStatus
  /** What went wrong loading the notes file (a copy kept aside, saving off), if anything. */
  notesProblem?: string
}

export type NotesStatus = 'loading' | 'ready' | 'failed'

export const RenderPrefsContext = createContext<RenderPrefs>({
  embedGifs: true,
  theme: 'ice',
  notes: new Map(),
  notesStatus: 'ready'
})
