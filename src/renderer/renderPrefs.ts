import { createContext } from 'react'
import type { ThemeKey } from '@renderer/theme'
import type { NoteMap, NotesStatus } from '@renderer/userNotes'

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
  /** Where loading the stored notes stands (editing waits for `ready` or `warned`). */
  notesStatus: NotesStatus
  /** What went wrong with the notes file (`warned`: a copy kept aside; `blocked`: saving off). */
  notesProblem?: string
  /** Ask main for the notes again (the editor's Retry button). */
  retryNotes: () => void
}

export const RenderPrefsContext = createContext<RenderPrefs>({
  embedGifs: true,
  theme: 'ice',
  notes: new Map(),
  notesStatus: 'ready',
  retryNotes: () => undefined
})
