import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { MAX_USER_NOTE_LENGTH, MAX_USER_NOTES, type Platform, type UserNote } from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { isPlatform } from '@main/sources/channelId'

const MAX_HANDLE_LENGTH = 128
/** The notes document's format version; another version is kept aside, never overwritten. */
const NOTES_VERSION = 1

/**
 * File operations the store uses, replaceable in tests to make a write fail. Every file it creates
 * (the notes, the temp file, a backup) is created new and readable by the user only: notes are
 * private, and an existing file would keep its own mode.
 */
export interface NoteFiles {
  read(path: string): string
  exists(path: string): boolean
  /** Create `path` (it must not exist) with `contents`, readable by the user only. */
  write(path: string, contents: string): void
  rename(from: string, to: string): void
  /** Copy `from` to a new file `to` (refusing one that exists), readable by the user only. */
  copy(from: string, to: string): void
  remove(path: string): void
}

const PRIVATE_NEW_FILE = { mode: 0o600, flag: 'wx' } as const

const NODE_FILES: NoteFiles = {
  read: (path) => readFileSync(path, 'utf8'),
  exists: existsSync,
  write: (path, contents) => {
    writeFileSync(path, contents, PRIVATE_NEW_FILE)
  },
  rename: renameSync,
  copy: (from, to) => {
    writeFileSync(to, readFileSync(from), PRIVATE_NEW_FILE)
  },
  remove: (path) => {
    rmSync(path, { force: true })
  }
}

/** The error's name only: a parse error quotes the text it choked on, which is a note. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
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
  if (!isPlatform(platform) || !isAccountId(platform, userId)) {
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
 * is refused rather than an old one dropped.
 *
 * Nothing in the file is lost to a save: a file that can't be parsed, isn't a version 1 document,
 * or holds entries that can't be used is first copied to a new `user-notes.json.bad-<time>` (never
 * over an earlier copy), keeping the notes it could read. A file that can't be read at all, or
 * can't be copied, is left untouched and saving is refused. {@link problem} says what happened.
 */
export class UserNoteStore {
  readonly #path: string
  readonly #now: () => number
  readonly #files: NoteFiles
  #notes: Map<string, UserNote>
  /** Set when saving would destroy the only copy of a file that couldn't be read or copied. */
  #blocked: string | undefined
  /** What went wrong loading the file, for the user; undefined when it loaded cleanly. */
  #problem: string | undefined

  constructor(deps: UserNoteStoreDeps) {
    this.#path = join(deps.dir, 'user-notes.json')
    this.#now = deps.now ?? Date.now
    this.#files = deps.files ?? NODE_FILES
    this.#notes = this.#load()
  }

  /** What went wrong loading the notes file (where its copy is, or why saving is off). */
  problem(): string | undefined {
    return this.#problem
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
    if (!isAccountId(platform, userId)) {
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
    let text: string
    try {
      text = this.#files.read(this.#path)
    } catch (error) {
      // Not a broken file but an unreadable one (permissions, I/O): it may be intact, so leave it.
      console.error(`Could not read the user notes (${errorName(error)})`)
      this.#block('The notes file couldn’t be read')
      return notes
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      this.#setAside(`it couldn’t be parsed (${errorName(error)})`)
      return notes
    }
    const document = parsed as { version?: unknown; notes?: unknown } | null
    if (
      typeof document !== 'object' ||
      document === null ||
      Array.isArray(document) ||
      !Array.isArray(document.notes) ||
      (document.version !== undefined && document.version !== NOTES_VERSION)
    ) {
      // Valid JSON, but not a notes document this version understands (another version, a broken
      // hand edit): keep it aside like an unparseable one rather than treat it as empty.
      this.#setAside('it isn’t a version 1 notes document')
      return notes
    }
    let rejected = 0
    for (const entry of document.notes) {
      const note = sanitizeUserNote(entry)
      if (note === undefined) {
        rejected += 1
        continue
      }
      // A hand-edited file may repeat an account: the most recently saved note wins.
      const key = noteKey(note.platform, note.userId)
      const existing = notes.get(key)
      if (
        existing === undefined ? notes.size < MAX_USER_NOTES : note.updatedAt > existing.updatedAt
      ) {
        notes.set(key, note)
      }
    }
    if (rejected > 0) {
      // Entries this version can't use (another id format, a hand edit) would vanish at the next
      // save: copy the whole file aside first.
      this.#setAside(`${rejected} of its entries couldn’t be used`)
    }
    return notes
  }

  /** Copy the file, as loaded, to a new backup before any save; refuse saving if that fails. */
  #setAside(why: string): void {
    const backup = `${this.#path}.bad-${this.#now()}`
    console.error(`Some user notes couldn’t be loaded; keeping a copy of the file (${why})`)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const target = attempt === 0 ? backup : `${backup}-${attempt}`
      if (this.#files.exists(target)) {
        continue
      }
      try {
        this.#files.copy(this.#path, target)
        this.#problem =
          `Some notes couldn’t be loaded because ${why}; the file was kept as ` +
          `${basename(target)} in the app data folder`
        return
      } catch (error) {
        console.error(`Could not copy the user notes aside (${errorName(error)})`)
        break
      }
    }
    this.#block(`Some notes couldn’t be loaded because ${why}, and the file couldn’t be copied`)
  }

  #block(what: string): void {
    this.#blocked = `${what}; notes are not saved until user-notes.json (app data folder) is fixed`
    this.#problem = this.#blocked
  }

  /** Write the notes; the error text when it failed, undefined when it is on disk. */
  #write(notes: Map<string, UserNote>): string | undefined {
    const contents = JSON.stringify({ version: NOTES_VERSION, notes: [...notes.values()] }, null, 2)
    const temp = `${this.#path}.tmp`
    try {
      // A leftover temp file (a crash mid-save) would keep its own mode: start from none.
      this.#files.remove(temp)
      this.#files.write(temp, contents)
      this.#files.rename(temp, this.#path)
      return undefined
    } catch (error) {
      // Never leave a stray copy of the notes behind.
      try {
        this.#files.remove(temp)
      } catch {
        // Nothing more to do: the write already failed and is reported below.
      }
      return error instanceof Error ? error.message : String(error)
    }
  }
}
