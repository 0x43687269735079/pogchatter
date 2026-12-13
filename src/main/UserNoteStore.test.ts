import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MAX_USER_NOTE_LENGTH, MAX_USER_NOTES } from '@shared/model'
import { type NoteFiles, sanitizeUserNote, UserNoteStore } from '@main/UserNoteStore'

const DIR = '/userdata'
const FILE = '/userdata/user-notes.json'
const TWITCH_ID = '123456789'
const YT_ID = 'UCaaaaaaaaaaaaaaaaaaaaaa'

/** An in-memory disk; `failWrites` makes the next writes throw like a full or read-only disk. */
class MemoryFiles implements NoteFiles {
  readonly data = new Map<string, string>()
  failWrites = false
  failRename = false
  failCopy = false
  failRead = false

  read(path: string): string {
    if (this.failRead) {
      throw new Error('EACCES: permission denied')
    }
    const contents = this.data.get(path)
    if (contents === undefined) {
      throw new Error(`ENOENT: ${path}`)
    }
    return contents
  }

  exists(path: string): boolean {
    return this.data.has(path)
  }

  write(path: string, contents: string): void {
    if (this.failWrites) {
      throw new Error('ENOSPC: no space left on device')
    }
    this.data.set(path, contents)
  }

  remove(path: string): void {
    this.data.delete(path)
  }

  rename(from: string, to: string): void {
    if (this.failRename) {
      throw new Error('EXDEV: rename failed')
    }
    const contents = this.read(from)
    this.data.delete(from)
    this.data.set(to, contents)
  }

  /** Like the real copy: creates `to` exclusively, refusing one that already exists. */
  copy(from: string, to: string): void {
    if (this.failCopy) {
      throw new Error('EACCES')
    }
    if (this.data.has(to)) {
      throw new Error(`EEXIST: ${to}`)
    }
    this.data.set(to, this.read(from))
  }

  /** The backups the store made, by name. */
  backups(): string[] {
    return [...this.data.keys()].filter((path) => path.startsWith(`${FILE}.bad`))
  }
}

function store(files: MemoryFiles, now = 1_000): UserNoteStore {
  return new UserNoteStore({ dir: DIR, files, now: () => now })
}

describe('UserNoteStore', () => {
  it('saves a note, survives a restart, and deletes it when saved empty', () => {
    const files = new MemoryFiles()
    const first = store(files, 5_000)
    const saved = first.set('twitch', TWITCH_ID, '  raided with bots on 3 Dec  ', 'somechatter')
    expect(saved).toEqual({
      ok: true,
      note: {
        platform: 'twitch',
        userId: TWITCH_ID,
        text: 'raided with bots on 3 Dec',
        updatedAt: 5_000,
        handle: 'somechatter'
      }
    })
    const restarted = store(files)
    expect(restarted.list()).toEqual([saved.ok ? saved.note : undefined])
    expect(restarted.set('twitch', TWITCH_ID, '   ')).toEqual({ ok: true, note: undefined })
    expect(store(files).list()).toEqual([])
  })

  it('keeps one note per account on each platform, independently', () => {
    const files = new MemoryFiles()
    const notes = store(files)
    notes.set('twitch', TWITCH_ID, 'twitch note')
    notes.set('youtube', YT_ID, 'youtube note')
    notes.set('twitch', TWITCH_ID, 'edited')
    expect(notes.list().map((note) => [note.platform, note.text])).toEqual([
      ['twitch', 'edited'],
      ['youtube', 'youtube note']
    ])
  })

  it('reports a failed write and leaves the notes as they were', () => {
    const files = new MemoryFiles()
    const notes = store(files)
    notes.set('twitch', TWITCH_ID, 'kept')
    files.failWrites = true
    const result = notes.set('twitch', TWITCH_ID, 'lost?')
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('ENOSPC')
    expect(notes.list().map((note) => note.text)).toEqual(['kept'])
    expect(
      store(files)
        .list()
        .map((note) => note.text)
    ).toEqual(['kept'])
  })

  it('refuses an over-long note and a name in place of an account id', () => {
    const notes = store(new MemoryFiles())
    expect(notes.set('twitch', TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH + 1)).ok).toBe(false)
    expect(notes.set('twitch', TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH)).ok).toBe(true)
    expect(notes.set('youtube', '../../etc', 'x').ok).toBe(false)
    expect(notes.set('youtube', 'Some Display Name', 'x').ok).toBe(false)
  })

  it('refuses a new note at the cap instead of dropping an old one, but still edits', () => {
    const files = new MemoryFiles()
    const many = Array.from({ length: MAX_USER_NOTES }, (_, i) => ({
      platform: 'twitch',
      userId: String(i + 1),
      text: 'n',
      updatedAt: 1
    }))
    files.data.set(FILE, JSON.stringify({ version: 1, notes: many }))
    const notes = store(files)
    expect(notes.list()).toHaveLength(MAX_USER_NOTES)
    const refused = notes.set('twitch', '999999999', 'one too many')
    expect(refused.ok).toBe(false)
    expect(notes.set('twitch', '1', 'edited').ok).toBe(true)
    expect(notes.set('twitch', '2', '').ok).toBe(true)
    expect(notes.set('twitch', '999999999', 'fits now').ok).toBe(true)
  })

  it('backs up an unparseable file, starts empty, and says where the copy is', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, '{ not json')
    const notes = store(files)
    expect(notes.list()).toEqual([])
    expect(files.backups().map((path) => files.data.get(path))).toEqual(['{ not json'])
    expect(notes.problem()).toContain(files.backups()[0]?.split('/').at(-1))
    expect(notes.set('twitch', TWITCH_ID, 'new').ok).toBe(true)
  })

  // One fixed backup name was overwritten by the next one: every backup is kept.
  it('keeps every backup: a second set-aside never overwrites the first', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, '{ first')
    store(files, 1_000).set('twitch', TWITCH_ID, 'new')
    files.data.set(FILE, '{ second')
    store(files, 1_000)
    expect(
      files
        .backups()
        .map((path) => files.data.get(path))
        .sort()
    ).toEqual(['{ first', '{ second'])
  })

  it('leaves a file it couldn’t read untouched and refuses to save over it', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, JSON.stringify({ version: 1, notes: [] }))
    files.failRead = true
    const notes = store(files)
    files.failRead = false
    expect(notes.set('twitch', TWITCH_ID, 'new')).toMatchObject({ ok: false })
    expect(files.data.get(FILE)).toBe(JSON.stringify({ version: 1, notes: [] }))
    expect(files.backups()).toEqual([])
    expect(notes.problem()).toContain('couldn’t be read')
  })

  it('reports nothing when the file loaded cleanly', () => {
    const files = new MemoryFiles()
    store(files).set('twitch', TWITCH_ID, 'x')
    expect(store(files).problem()).toBeUndefined()
  })

  it('refuses to save over an unreadable file it could not back up', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, '{ not json')
    files.failCopy = true
    const notes = store(files)
    expect(notes.set('twitch', TWITCH_ID, 'new').ok).toBe(false)
    expect(files.data.get(FILE)).toBe('{ not json')
  })

  // Entries it can't use are not lost: the whole file is copied aside before any save.
  it('loads the valid notes of a hand-edited file, keeping the file aside for the rest', () => {
    const files = new MemoryFiles()
    const contents = JSON.stringify({
      notes: [
        { platform: 'twitch', userId: TWITCH_ID, text: 'older', updatedAt: 1 },
        { platform: 'twitch', userId: TWITCH_ID, text: 'newer', updatedAt: 2 },
        { platform: 'kick', userId: '1', text: 'x', updatedAt: 1 },
        { platform: 'youtube', userId: 'Some Name', text: 'kept aside', updatedAt: 1 },
        { platform: 'youtube', userId: YT_ID, text: '   ', updatedAt: 1 },
        'junk',
        null
      ]
    })
    files.data.set(FILE, contents)
    const notes = store(files)
    expect(notes.list().map((note) => note.text)).toEqual(['newer'])
    expect(files.backups().map((path) => files.data.get(path))).toEqual([contents])
    expect(notes.problem()).toContain('5')
    expect(notes.set('twitch', TWITCH_ID, 'edited').ok).toBe(true)
  })

  it('makes no copy when a repeated account is the only oddity', () => {
    const files = new MemoryFiles()
    files.data.set(
      FILE,
      JSON.stringify({
        version: 1,
        notes: [
          { platform: 'twitch', userId: TWITCH_ID, text: 'older', updatedAt: 1 },
          { platform: 'twitch', userId: TWITCH_ID, text: 'newer', updatedAt: 2 }
        ]
      })
    )
    expect(
      store(files)
        .list()
        .map((note) => note.text)
    ).toEqual(['newer'])
    expect(files.backups()).toEqual([])
  })
})

describe('sanitizeUserNote', () => {
  it('answers any input without throwing', () => {
    for (const value of [undefined, null, 1, 'x', [], {}, { platform: 'twitch' }]) {
      expect(sanitizeUserNote(value)).toBeUndefined()
    }
  })

  it('clips text and handle to their bounds and defaults a bad time to 0', () => {
    const note = sanitizeUserNote({
      platform: 'youtube',
      userId: YT_ID,
      text: 'y'.repeat(MAX_USER_NOTE_LENGTH + 50),
      updatedAt: 'yesterday',
      handle: 'h'.repeat(500)
    })
    expect(note?.text).toHaveLength(MAX_USER_NOTE_LENGTH)
    expect(note?.handle).toHaveLength(128)
    expect(note?.updatedAt).toBe(0)
  })
})

describe('UserNoteStore — hardening', () => {
  it('removes the temp file when the rename fails', () => {
    const files = new MemoryFiles()
    const notes = store(files)
    files.failRename = true
    expect(notes.set('twitch', TWITCH_ID, 'secret').ok).toBe(false)
    expect([...files.data.keys()]).not.toContain(`${FILE}.tmp`)
  })

  it('keeps a document of another version or shape aside instead of overwriting it', () => {
    for (const contents of ['{"version":2,"items":[]}', '{"notes":{}}', '[]', '"text"']) {
      const files = new MemoryFiles()
      files.data.set(FILE, contents)
      const notes = store(files)
      expect(notes.list()).toEqual([])
      expect(files.backups().map((path) => files.data.get(path))).toEqual([contents])
    }
  })

  it('never logs note text from an unreadable file', () => {
    const errors: unknown[][] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args)
    })
    try {
      const files = new MemoryFiles()
      // V8 quotes the text around an unexpected token in its parse error.
      files.data.set(FILE, '{"notes": very private remark}')
      store(files)
      const logged = errors
        .flat()
        .map((arg) => (arg instanceof Error ? `${arg.name} ${arg.message}` : String(arg)))
        .join(' ')
      // V8 quotes a fragment ("very priva"…), not the whole word.
      expect(logged).not.toContain('very priv')
      expect(errors).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses placeholder ids that are not accounts', () => {
    const notes = store(new MemoryFiles())
    for (const id of ['Unknown', 'auto-mod', 'youtube']) {
      expect(notes.set('youtube', id, 'x').ok).toBe(false)
      expect(notes.set('twitch', id, 'x').ok).toBe(false)
    }
  })

  it('at the cap, a newer copy of a loaded account still replaces the older one', () => {
    const files = new MemoryFiles()
    const many = Array.from({ length: MAX_USER_NOTES }, (_, i) => ({
      platform: 'twitch',
      userId: String(i + 1),
      text: 'old',
      updatedAt: 1
    }))
    many.push({ platform: 'twitch', userId: '1', text: 'newer', updatedAt: 2 })
    files.data.set(FILE, JSON.stringify({ version: 1, notes: many }))
    expect(
      store(files)
        .list()
        .find((note) => note.userId === '1')?.text
    ).toBe('newer')
  })

  it('creates the notes file readable by the user only', () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'pogchatter-notes-'))
    try {
      const notes = new UserNoteStore({ dir })
      expect(notes.set('twitch', TWITCH_ID, 'private').ok).toBe(true)
      expect(statSync(join(dir, 'user-notes.json')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // A file that already exists keeps its mode when written to: a stale temp file or a
  // world-readable original must not make the notes or their backup readable by others.
  it('keeps notes and backups private even when older files were readable by others', () => {
    if (process.platform === 'win32') {
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'pogchatter-notes-'))
    try {
      writeFileSync(join(dir, 'user-notes.json.tmp'), 'stale', { mode: 0o644 })
      writeFileSync(join(dir, 'user-notes.json'), '{ broken', { mode: 0o644 })
      const notes = new UserNoteStore({ dir })
      const backup = readdirSync(dir).find((name) => name.startsWith('user-notes.json.bad'))
      expect(backup).toBeDefined()
      expect(statSync(join(dir, backup ?? '')).mode & 0o777).toBe(0o600)
      expect(notes.set('twitch', TWITCH_ID, 'private').ok).toBe(true)
      expect(statSync(join(dir, 'user-notes.json')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
