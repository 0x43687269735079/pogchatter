import { createHash } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  MAX_USER_NOTE_LENGTH,
  MAX_USER_NOTES,
  type Platform,
  type UserNote,
  type UserNotesLoad
} from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { isPlatform } from '@main/sources/channelId'

const MAX_HANDLE_LENGTH = 128
/** The notes document's format version; another version is kept aside, never overwritten. */
const NOTES_VERSION = 1
/** Backup names tried for one damaged file (`.bad-<hash>`, then `-1` … `-99`) before giving up. */
const MAX_BACKUP_NAMES = 100
const NOT_OPEN = 'Notes are not available yet'

/**
 * File operations the store uses, replaceable in tests to make one fail. Every file it creates (the
 * temp file that becomes the notes, a backup) is created new and readable by the user only: notes
 * are private, and an existing file would keep its own mode.
 */
export interface AsyncNoteFiles {
  /** The file's bytes; a rejection whose `code` is `ENOENT` is the only "there is no file". */
  readBytes(path: string): Promise<Buffer>
  /** Create `path` (rejecting with `EEXIST` if it exists) readable by the user only. */
  writeExclusive(path: string, contents: string | Buffer): Promise<void>
  rename(from: string, to: string): Promise<void>
  /** Delete `path`; a missing file is not an error. */
  remove(path: string): Promise<void>
}

const NODE_FILES: AsyncNoteFiles = {
  readBytes: (path) => readFile(path),
  writeExclusive: (path, contents) => writeFile(path, contents, { mode: 0o600, flag: 'wx' }),
  rename,
  remove: (path) => rm(path, { force: true })
}

/** The error's name only: a parse error quotes the text it choked on, which is a note. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

export interface UserNoteStoreDeps {
  /** The app's user-data directory; notes live in `user-notes.json` there. */
  dir: string
  now?: () => number
  files?: AsyncNoteFiles
}

export type NoteSaveResult = { ok: true; note: UserNote | undefined } | { ok: false; error: string }

function noteKey(platform: Platform, userId: string): string {
  return `${platform}:${userId}`
}

/** One stored entry: the note it holds, and whether fitting it to the limits cut anything off. */
function readEntry(value: unknown): { note: UserNote; clipped: boolean } | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const { platform, userId } = input
  const text = storedText(input['text'])
  if (!isPlatform(platform) || !isAccountId(platform, userId) || text === undefined) {
    return undefined
  }
  const note: UserNote = {
    platform,
    userId,
    text: text.slice(0, MAX_USER_NOTE_LENGTH),
    updatedAt: storedTime(input['updatedAt'])
  }
  const handle = storedHandle(input['handle'])
  if (handle !== '') {
    note.handle = handle.slice(0, MAX_HANDLE_LENGTH)
  }
  const clipped = text.length > MAX_USER_NOTE_LENGTH || handle.length > MAX_HANDLE_LENGTH
  return { note, clipped }
}

/** A stored entry's note text, trimmed; undefined when it isn't text or is blank. */
function storedText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined
  }
  return value.trim()
}

/** A stored entry's save time; 0 when it isn't a finite number. */
function storedTime(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** A stored entry's account name; empty when it has none or it isn't text. */
function storedHandle(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** One stored note from untrusted JSON, or undefined if it isn't a valid one. */
export function sanitizeUserNote(value: unknown): UserNote | undefined {
  return readEntry(value)?.note
}

/** Code-unit order: the same on every machine, unlike a locale's collation. */
function compareText(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

/** Which of two notes for one account is kept: the later save, then the lower (text, handle). */
function preferredNote(a: UserNote, b: UserNote): UserNote {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? a : b
  }
  const order = compareText(a.text, b.text) || compareText(a.handle ?? '', b.handle ?? '')
  return order <= 0 ? a : b
}

/** The notes kept from a file holding too many: the most recently saved, then the lowest key. */
function newestNotes(notes: Map<string, UserNote>): Map<string, UserNote> {
  const kept = new Set(
    [...notes.entries()]
      .sort(([keyA, a], [keyB, b]) => b.updatedAt - a.updatedAt || compareText(keyA, keyB))
      .slice(0, MAX_USER_NOTES)
      .map(([key]) => key)
  )
  return new Map([...notes.entries()].filter(([key]) => kept.has(key)))
}

interface ReadDocument {
  notes: Map<string, UserNote>
  /** Why saving these notes would lose part of the file; empty when it was read in full. */
  losses: string[]
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** The notes in a parsed document's entries, and everything reading them left out. */
function readEntries(entries: readonly unknown[]): ReadDocument {
  let notes = new Map<string, UserNote>()
  let rejected = 0
  let repeated = 0
  let clipped = 0
  for (const entry of entries) {
    const read = readEntry(entry)
    if (read === undefined) {
      rejected += 1
      continue
    }
    clipped += read.clipped ? 1 : 0
    const key = noteKey(read.note.platform, read.note.userId)
    const existing = notes.get(key)
    repeated += existing === undefined ? 0 : 1
    notes.set(key, existing === undefined ? read.note : preferredNote(existing, read.note))
  }
  const losses: string[] = []
  if (rejected > 0) {
    losses.push(`${rejected} of its entries couldn’t be used`)
  }
  if (repeated > 0) {
    losses.push(count(repeated, 'entry repeats', 'entries repeat') + ' an account')
  }
  if (clipped > 0) {
    losses.push(count(clipped, 'entry is', 'entries are') + ' longer than a note can be')
  }
  if (notes.size > MAX_USER_NOTES) {
    losses.push(`it holds more than ${MAX_USER_NOTES} notes`)
    notes = newestNotes(notes)
  }
  return { notes, losses }
}

/** Whether parsed JSON is a notes document this version reads: version 1, or none stated. */
function isNotesDocument(parsed: unknown): parsed is { version?: unknown; notes: unknown[] } {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return false
  }
  const document = parsed as { version?: unknown; notes?: unknown }
  return (
    Array.isArray(document.notes) &&
    (document.version === undefined || document.version === NOTES_VERSION)
  )
}

/** The notes in the file's bytes, and why (if at all) a save would lose part of the file. */
function readDocument(bytes: Buffer): ReadDocument {
  const empty = new Map<string, UserNote>()
  let parsed: unknown
  try {
    // Strict decoding: bytes that aren't UTF-8 must not be read as replacement characters.
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch (error) {
    return { notes: empty, losses: [`it couldn’t be parsed (${errorName(error)})`] }
  }
  if (!isNotesDocument(parsed)) {
    // Valid JSON, but not a notes document this version understands (another version, a broken
    // hand edit): keep it aside like an unparseable one rather than treat it as empty.
    return { notes: empty, losses: ['it isn’t a version 1 notes document'] }
  }
  const read = readEntries(parsed.notes)
  if (parsed.version === undefined) {
    // Every save writes the version, so this file was edited by hand: its notes are read, but
    // the file is kept aside before a save replaces it.
    read.losses.unshift('it doesn’t say which version it is')
  }
  return read
}

interface NoteEdit {
  platform: Platform
  userId: string
  text: string
  handle: string | undefined
  now: number
}

/** The notes with one account's note saved (or, empty, deleted), or why it can't be saved. */
function editedNotes(
  notes: ReadonlyMap<string, UserNote>,
  edit: NoteEdit
): { notes: Map<string, UserNote>; note: UserNote | undefined } | { error: string } {
  if (!isAccountId(edit.platform, edit.userId)) {
    return { error: 'Not an account id' }
  }
  const text = edit.text.trim()
  if (text.length > MAX_USER_NOTE_LENGTH) {
    return { error: `A note can be at most ${MAX_USER_NOTE_LENGTH} characters` }
  }
  const key = noteKey(edit.platform, edit.userId)
  const next = new Map(notes)
  if (text === '') {
    next.delete(key)
    return { notes: next, note: undefined }
  }
  if (!next.has(key) && next.size >= MAX_USER_NOTES) {
    return { error: `There are already ${MAX_USER_NOTES} notes; delete one first` }
  }
  const note: UserNote = {
    platform: edit.platform,
    userId: edit.userId,
    text,
    updatedAt: edit.now
  }
  if (edit.handle !== undefined && edit.handle !== '') {
    note.handle = edit.handle.slice(0, MAX_HANDLE_LENGTH)
  }
  next.set(key, note)
  return { notes: next, note }
}

type NotesState =
  | { status: 'ready'; notes: Map<string, UserNote> }
  | { status: 'warned'; notes: Map<string, UserNote>; problem: string; backupName: string }
  | { status: 'blocked'; notes: Map<string, UserNote>; problem: string }

function blockedState(what: string, notes = new Map<string, UserNote>()): NotesState {
  return {
    status: 'blocked',
    notes,
    problem: `${what}; notes are not saved until user-notes.json (app data folder) is fixed`
  }
}

/**
 * Moderator notes on users, one per account, in `user-notes.json` beside the config (not in it:
 * the config is rewritten on every tab switch, and a note must only change when it is saved).
 *
 * Nothing in the file is lost to a save. A file that can't be parsed, isn't a version 1 document,
 * or holds entries a save would drop or shorten is first copied, byte for byte as it was read, to
 * `user-notes.json.bad-<hash of its bytes>` (the same damaged file is copied once, however often it
 * is loaded), keeping the notes that could be read: the store is then `warned`. A file that can't
 * be read at all, or can't be copied, is left untouched and the store is `blocked`: it writes
 * nothing, and each {@link snapshot} reads the file again, so fixing the file ends the block.
 *
 * Loads and saves run one at a time, in the order they were asked for. A save is acknowledged, and
 * the notes in memory change, only once the new file is in place (temp file, then rename); a
 * failed write leaves both as they were and says why. At {@link MAX_USER_NOTES} a new note is
 * refused rather than an old one dropped.
 */
export class UserNoteStore {
  readonly #path: string
  readonly #temp: string
  readonly #now: () => number
  readonly #files: AsyncNoteFiles
  /** Undefined until {@link open} has been called and its load has finished. */
  #state: NotesState | undefined
  #opening = false
  /** The last piece of queued work, settled (never rejected) when that work is done. */
  #tail: Promise<void> = Promise.resolve()

  constructor(deps: UserNoteStoreDeps) {
    this.#path = join(deps.dir, 'user-notes.json')
    this.#temp = `${this.#path}.tmp`
    this.#now = deps.now ?? Date.now
    this.#files = deps.files ?? NODE_FILES
  }

  /**
   * Load the notes file. Never rejects: a file that can't be loaded leaves the store `blocked`.
   * A temp file left by a save that was cut off (the app was killed mid-write) is removed.
   */
  open(): Promise<void> {
    this.#opening = true
    return this.#enqueue(async () => {
      try {
        this.#state = await this.#load()
      } catch (error) {
        // Not loaded: the next snapshot tries again, and saving stays off until one succeeds.
        console.error(`Could not load the user notes (${errorName(error)})`)
        return
      }
      if (this.#state.status === 'blocked') {
        return
      }
      try {
        await this.#files.remove(this.#temp)
      } catch (error) {
        // The next save removes it again, and reports the failure if it still can't.
        console.error(`Could not remove a leftover notes temp file (${errorName(error)})`)
      }
    })
  }

  /**
   * Every note, in a stable order (platform, then account id), with how the file loaded. While
   * `blocked`, the file is read again first. Rejects until {@link open} has been called.
   */
  snapshot(): Promise<UserNotesLoad> {
    if (!this.#opening) {
      return Promise.reject(new Error(NOT_OPEN))
    }
    return this.#enqueue(async () => {
      if (this.#state === undefined || this.#state.status === 'blocked') {
        this.#state = await this.#load()
      }
      const state = this.#state
      const notes = [...state.notes.values()].sort((a, b) =>
        compareText(noteKey(a.platform, a.userId), noteKey(b.platform, b.userId))
      )
      if (state.status === 'ready') {
        return { status: 'ready', notes }
      }
      if (state.status === 'warned') {
        return { status: 'warned', notes, problem: state.problem, backupName: state.backupName }
      }
      return { status: 'blocked', notes, problem: state.problem }
    })
  }

  /**
   * Save one account's note; empty (after trimming) deletes it. Resolves once the new file is in
   * place, or with the reason it isn't. Never rejects.
   *
   * Args:
   *   platform: The account's platform.
   *   userId: The account id.
   *   text: The note, at most {@link MAX_USER_NOTE_LENGTH} characters after trimming.
   *   handle: The account's current name, kept for a human reading the file.
   */
  set(platform: Platform, userId: string, text: string, handle?: string): Promise<NoteSaveResult> {
    if (!this.#opening) {
      return Promise.resolve({ ok: false, error: NOT_OPEN })
    }
    return this.#enqueue(() => this.#save(platform, userId, text, handle)).catch(
      (error: unknown): NoteSaveResult => ({
        ok: false,
        error: `Could not save the note: ${errorName(error)}`
      })
    )
  }

  /** Resolves once every load and save asked for so far (and any asked for meanwhile) is done. */
  async flush(): Promise<void> {
    let tail: Promise<void>
    do {
      tail = this.#tail
      await tail
    } while (tail !== this.#tail)
  }

  /** Run `work` after everything queued before it, whether that succeeded or not. */
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work)
    this.#tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async #save(
    platform: Platform,
    userId: string,
    text: string,
    handle: string | undefined
  ): Promise<NoteSaveResult> {
    const state = this.#state
    if (state === undefined) {
      return { ok: false, error: NOT_OPEN }
    }
    if (state.status === 'blocked') {
      return { ok: false, error: state.problem }
    }
    const edit = editedNotes(state.notes, { platform, userId, text, handle, now: this.#now() })
    if ('error' in edit) {
      return { ok: false, error: edit.error }
    }
    const error = await this.#write(edit.notes)
    if (error !== undefined) {
      return { ok: false, error: `Could not save the note: ${error}` }
    }
    this.#state = { ...state, notes: edit.notes }
    return { ok: true, note: edit.note }
  }

  /** Read the file into a state, copying it aside first when a save would lose part of it. */
  async #load(): Promise<NotesState> {
    let bytes: Buffer
    try {
      bytes = await this.#files.readBytes(this.#path)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return { status: 'ready', notes: new Map() }
      }
      // Not a broken file but an unreadable one (permissions, I/O): it may be intact, so leave it.
      console.error(`Could not read the user notes (${errorName(error)})`)
      return blockedState('The notes file couldn’t be read')
    }
    const { notes, losses } = readDocument(bytes)
    if (losses.length === 0) {
      return { status: 'ready', notes }
    }
    const why = losses.join(', ')
    console.error(`Some user notes couldn’t be loaded; keeping a copy of the file (${why})`)
    const backupName = await this.#backUp(bytes)
    if (backupName === undefined) {
      return blockedState(
        `Some notes couldn’t be loaded because ${why}, and the file couldn’t be copied`,
        notes
      )
    }
    return {
      status: 'warned',
      notes,
      backupName,
      problem:
        `Some notes couldn’t be loaded because ${why}; the file was kept as ` +
        `${backupName} in the app data folder`
    }
  }

  /**
   * Keep `bytes` (the file exactly as it was read) in a backup named after their hash: the name of
   * the copy, or undefined when none could be made. An existing backup counts only if it holds
   * these very bytes; a name taken by anything else is passed over, never written to.
   */
  async #backUp(bytes: Buffer): Promise<string | undefined> {
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const base = `${this.#path}.bad-${hash}`
    for (let attempt = 0; attempt < MAX_BACKUP_NAMES; attempt += 1) {
      const target = attempt === 0 ? base : `${base}-${attempt}`
      try {
        await this.#files.writeExclusive(target, bytes)
        return basename(target)
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          console.error(`Could not copy the user notes aside (${errorName(error)})`)
          return undefined
        }
      }
      if (await this.#holds(target, bytes)) {
        return basename(target)
      }
    }
    console.error('Could not copy the user notes aside (every backup name is taken)')
    return undefined
  }

  /** Whether `path` can be read and holds exactly `bytes`. */
  async #holds(path: string, bytes: Buffer): Promise<boolean> {
    try {
      return (await this.#files.readBytes(path)).equals(bytes)
    } catch {
      // Unreadable, so not known to be a copy: the caller moves on to the next name.
      return false
    }
  }

  /** Write the notes; the error text when it failed, undefined when the new file is in place. */
  async #write(notes: Map<string, UserNote>): Promise<string | undefined> {
    const contents = JSON.stringify({ version: NOTES_VERSION, notes: [...notes.values()] }, null, 2)
    try {
      // A leftover temp file (a crash mid-save) would keep its own mode: start from none.
      await this.#files.remove(this.#temp)
      await this.#files.writeExclusive(this.#temp, contents)
      await this.#files.rename(this.#temp, this.#path)
      return undefined
    } catch (error) {
      // Never leave a stray copy of the notes behind.
      try {
        await this.#files.remove(this.#temp)
      } catch {
        // Nothing more to do: the write already failed and is reported below.
      }
      return error instanceof Error ? error.message : String(error)
    }
  }
}
