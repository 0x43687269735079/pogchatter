import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_USER_NOTE_LENGTH, MAX_USER_NOTES, type Platform, type UserNote } from '@shared/model'
import { isPlatform } from '@main/sources/channelId'

/** An account id as the platforms issue them (Twitch digits, YouTube `UC…`), never a name. */
const ACCOUNT_ID = /^[\w-]{1,64}$/u
const MAX_HANDLE_LENGTH = 128

/** File operations the store uses, replaceable in tests to make a write fail. */
export interface NoteFiles {
  read(path: string): string
  exists(path: string): boolean
  write(path: string, contents: string): void
  rename(from: string, to: string): void
  copy(from: string, to: string): void
}

const NODE_FILES: NoteFiles = {
  read: (path) => readFileSync(path, 'utf8'),
  exists: existsSync,
  write: (path, contents) => {
    writeFileSync(path, contents)
  },
  rename: renameSync,
  copy: copyFileSync
}

export interface UserNoteStoreDeps {
  /** The app's user-data directory; notes live in `user-notes.json` there. */
  dir: string
  now?: () => number
  files?: NoteFiles
}

export type NoteSaveResult = { ok: true; note: UserNote | undefined } | { ok: false; error: string }

function noteKey(platform: Platform, userId: string): string {
  return `${platform}:${userId}`
}

/** One stored note from untrusted JSON, or undefined if it isn't a valid one. */
export function sanitizeUserNote(value: unknown): UserNote | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const { platform, userId, text, updatedAt, handle } = input
  if (!isPlatform(platform) || typeof userId !== 'string' || !ACCOUNT_ID.test(userId)) {
    return undefined
  }
  if (typeof text !== 'string' || text.trim() === '') {
    return undefined
  }
  const note: UserNote = {
    platform,
    userId,
    text: text.trim().slice(0, MAX_USER_NOTE_LENGTH),
    updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0
  }
  if (typeof handle === 'string' && handle !== '') {
    note.handle = handle.slice(0, MAX_HANDLE_LENGTH)
  }
  return note
}

/**
 * Moderator notes on users, one per account, in `user-notes.json` beside the config (not in it:
 * the config is rewritten on every tab switch, and a note must only change when it is saved).
 *
 * A save is acknowledged only once it is on disk (temp file + rename, as the config is written);
 * a failed write leaves the notes as they were and says why. At {@link MAX_USER_NOTES} a new note
 * is refused rather than an old one dropped. A file that can't be parsed is copied to
 * `user-notes.json.bad` and the store starts empty, so the next save can't destroy it; if even the
 * copy fails, saving is refused instead.
 */
export class UserNoteStore {
  readonly #path: string
  readonly #now: () => number
  readonly #files: NoteFiles
  #notes: Map<string, UserNote>
  /** Set when an unreadable file could not be backed up: saving would destroy its only copy. */
  #blocked: string | undefined

  constructor(deps: UserNoteStoreDeps) {
    this.#path = join(deps.dir, 'user-notes.json')
    this.#now = deps.now ?? Date.now
    this.#files = deps.files ?? NODE_FILES
    this.#notes = this.#load()
  }

  /** Every note, in a stable order (platform, then account id). */
  list(): UserNote[] {
    return [...this.#notes.values()].sort((a, b) =>
      noteKey(a.platform, a.userId).localeCompare(noteKey(b.platform, b.userId))
    )
  }

  /**
   * Save one account's note; empty (after trimming) deletes it.
   *
   * Args:
   *   platform: The account's platform.
   *   userId: The account id.
   *   text: The note, at most {@link MAX_USER_NOTE_LENGTH} characters after trimming.
   *   handle: The account's current name, kept for a human reading the file.
   */
  set(platform: Platform, userId: string, text: string, handle?: string): NoteSaveResult {
    if (this.#blocked !== undefined) {
      return { ok: false, error: this.#blocked }
    }
    if (!ACCOUNT_ID.test(userId)) {
      return { ok: false, error: 'Not an account id' }
    }
    const trimmed = text.trim()
    if (trimmed.length > MAX_USER_NOTE_LENGTH) {
      return { ok: false, error: `A note can be at most ${MAX_USER_NOTE_LENGTH} characters` }
    }
    const key = noteKey(platform, userId)
    const next = new Map(this.#notes)
    let note: UserNote | undefined
    if (trimmed === '') {
      next.delete(key)
    } else {
      if (!next.has(key) && next.size >= MAX_USER_NOTES) {
        return { ok: false, error: `There are already ${MAX_USER_NOTES} notes; delete one first` }
      }
      note = { platform, userId, text: trimmed, updatedAt: this.#now() }
      if (handle !== undefined && handle !== '') {
        note.handle = handle.slice(0, MAX_HANDLE_LENGTH)
      }
      next.set(key, note)
    }
    const error = this.#write(next)
    if (error !== undefined) {
      return { ok: false, error: `Could not save the note: ${error}` }
    }
    this.#notes = next
    return { ok: true, note }
  }

  #load(): Map<string, UserNote> {
    const notes = new Map<string, UserNote>()
    if (!this.#files.exists(this.#path)) {
      return notes
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(this.#files.read(this.#path))
    } catch (error) {
      this.#backUpUnreadable(error)
      return notes
    }
    const list = (parsed as { notes?: unknown } | null)?.notes
    for (const entry of Array.isArray(list) ? list : []) {
      const note = sanitizeUserNote(entry)
      if (note === undefined || notes.size >= MAX_USER_NOTES) {
        continue
      }
      // A hand-edited file may repeat an account: the most recently saved note wins.
      const key = noteKey(note.platform, note.userId)
      const existing = notes.get(key)
      if (existing === undefined || note.updatedAt > existing.updatedAt) {
        notes.set(key, note)
      }
    }
    return notes
  }

  #backUpUnreadable(error: unknown): void {
    console.error('Could not read the user notes; keeping a copy in user-notes.json.bad:', error)
    try {
      this.#files.copy(this.#path, `${this.#path}.bad`)
    } catch (copyError) {
      console.error('Could not back up the unreadable user notes:', copyError)
      this.#blocked =
        'The notes file could not be read or backed up; notes are not saved until it is fixed ' +
        '(user-notes.json in the app data folder)'
    }
  }

  /** Write the notes; the error text when it failed, undefined when it is on disk. */
  #write(notes: Map<string, UserNote>): string | undefined {
    const contents = JSON.stringify({ version: 1, notes: [...notes.values()] }, null, 2)
    try {
      this.#files.write(`${this.#path}.tmp`, contents)
      this.#files.rename(`${this.#path}.tmp`, this.#path)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
}
