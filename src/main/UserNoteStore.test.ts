import { describe, expect, it } from 'vitest'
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
  failCopy = false

  read(path: string): string {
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

  rename(from: string, to: string): void {
    const contents = this.read(from)
    this.data.delete(from)
    this.data.set(to, contents)
  }

  copy(from: string, to: string): void {
    if (this.failCopy) {
      throw new Error('EACCES')
    }
    this.data.set(to, this.read(from))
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

  it('backs up an unreadable file and starts empty', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, '{ not json')
    const notes = store(files)
    expect(notes.list()).toEqual([])
    expect(files.data.get(`${FILE}.bad`)).toBe('{ not json')
    expect(notes.set('twitch', TWITCH_ID, 'new').ok).toBe(true)
  })

  it('refuses to save over an unreadable file it could not back up', () => {
    const files = new MemoryFiles()
    files.data.set(FILE, '{ not json')
    files.failCopy = true
    const notes = store(files)
    expect(notes.set('twitch', TWITCH_ID, 'new').ok).toBe(false)
    expect(files.data.get(FILE)).toBe('{ not json')
  })

  it('drops invalid entries from a hand-edited file and keeps the newest of a repeated account', () => {
    const files = new MemoryFiles()
    files.data.set(
      FILE,
      JSON.stringify({
        notes: [
          { platform: 'twitch', userId: TWITCH_ID, text: 'older', updatedAt: 1 },
          { platform: 'twitch', userId: TWITCH_ID, text: 'newer', updatedAt: 2 },
          { platform: 'kick', userId: '1', text: 'x', updatedAt: 1 },
          { platform: 'youtube', userId: YT_ID, text: '   ', updatedAt: 1 },
          'junk',
          null
        ]
      })
    )
    expect(
      store(files)
        .list()
        .map((note) => note.text)
    ).toEqual(['newer'])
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
