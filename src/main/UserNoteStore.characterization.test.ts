/**
 * Characterization of how `UserNoteStore` loads and saves `user-notes.json`, first pinned against
 * the synchronous store and carried over to the queued, asynchronous one.
 *
 * Where the asynchronous store deliberately behaves differently, the test's comment says what
 * changed and why. The harness (an in-memory disk with Node's semantics) follows the store's file
 * interface.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_USER_NOTE_LENGTH, MAX_USER_NOTES, type UserNotesLoad } from '@shared/model'
import { type AsyncNoteFiles, UserNoteStore } from '@main/UserNoteStore'

const DIR = '/appdata'
const FILE = '/appdata/user-notes.json'
const TEMP = `${FILE}.tmp`
const NOW = 1_000
const BROKEN = '{ broken'
/** The first 16 hex digits of sha256('{ broken'), worked out outside the code under test. */
const BROKEN_BACKUP = `${FILE}.bad-9ff0e9578c9d552b`
const TWITCH_ID = '123456789'
const OTHER_TWITCH_ID = '987654321'
const YT_ID = 'UCabcdefghijklmnopqrstuv'
const BLOCK_SUFFIX = '; notes are not saved until user-notes.json (app data folder) is fixed'
const PARSE_WHY = 'it couldn’t be parsed (SyntaxError)'
const VERSION_WHY = 'it isn’t a version 1 notes document'

type Op = 'read' | 'write' | 'rename' | 'remove'

function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code })
}

/** Where the store keeps the copy of a file holding `contents`: named by the hash of its bytes. */
function backupOf(contents: string | Buffer): string {
  return `${FILE}.bad-${createHash('sha256').update(contents).digest('hex').slice(0, 16)}`
}

/**
 * An in-memory disk with Node's semantics for the operations the store uses: `writeExclusive`
 * creates exclusively (`wx`), `rename` replaces its target, `remove` ignores a missing file, and a
 * missing file reads as ENOENT. Every call is logged; `failures` makes one operation reject with a
 * code.
 */
class StrictDisk implements AsyncNoteFiles {
  readonly data = new Map<string, Buffer>()
  readonly log: string[] = []
  readonly failures = new Map<Op, string>()
  /** Runs after a successful read has taken its contents, like another writer racing the load. */
  afterRead: (() => void) | undefined

  async readBytes(path: string): Promise<Buffer> {
    this.log.push(`read ${path}`)
    this.#fail('read', path)
    const contents = this.data.get(path)
    if (contents === undefined) {
      throw fsError('ENOENT', path)
    }
    this.afterRead?.()
    return Buffer.from(contents)
  }

  async writeExclusive(path: string, contents: string | Buffer): Promise<void> {
    this.log.push(`write ${path}`)
    this.#fail('write', path)
    if (this.data.has(path)) {
      throw fsError('EEXIST', path)
    }
    this.data.set(path, Buffer.from(contents))
  }

  async rename(from: string, to: string): Promise<void> {
    this.log.push(`rename ${from} ${to}`)
    this.#fail('rename', from)
    const contents = this.data.get(from)
    if (contents === undefined) {
      throw fsError('ENOENT', from)
    }
    this.data.delete(from)
    this.data.set(to, contents)
  }

  async remove(path: string): Promise<void> {
    this.log.push(`remove ${path}`)
    this.#fail('remove', path)
    this.data.delete(path)
  }

  put(path: string, contents: string): void {
    this.data.set(path, Buffer.from(contents))
  }

  text(path: string): string | undefined {
    return this.data.get(path)?.toString('utf8')
  }

  backups(): string[] {
    return [...this.data.keys()].filter((path) => path.startsWith(`${FILE}.bad`)).sort()
  }

  #fail(op: Op, path: string): void {
    const code = this.failures.get(op)
    if (code !== undefined) {
      throw fsError(code, path)
    }
  }
}

async function open(disk: StrictDisk, now = NOW): Promise<UserNoteStore> {
  const store = new UserNoteStore({ dir: DIR, files: disk, now: () => now })
  await store.open()
  return store
}

function diskWith(contents: string): StrictDisk {
  const disk = new StrictDisk()
  disk.put(FILE, contents)
  return disk
}

function problemOf(load: UserNotesLoad): string | undefined {
  return load.status === 'ready' ? undefined : load.problem
}

async function texts(store: UserNoteStore): Promise<string[]> {
  return (await store.snapshot()).notes.map((note) => note.text)
}

function doc(notes: unknown[], version: unknown = 1): string {
  return JSON.stringify({ version, notes })
}

function twitchNote(userId: string, text = 'note', updatedAt = 1): Record<string, unknown> {
  return { platform: 'twitch', userId, text, updatedAt }
}

function keptAs(why: string, backup: string): string {
  const name = backup.slice(DIR.length + 1)
  return (
    `Some notes couldn’t be loaded because ${why}; the file was kept as ${name} ` +
    'in the app data folder'
  )
}

function manyTwitchNotes(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => twitchNote(String(i + 1)))
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('UserNoteStore characterization: absent, unreadable and damaged files', () => {
  // Changed: the file is read directly rather than checked for existence first, and a temp file
  // left by a save that was cut off is cleared at launch.
  it('treats a missing file as no notes, reports nothing and writes nothing', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk)
    expect(await notes.snapshot()).toEqual({ status: 'ready', notes: [] })
    expect(disk.log).toEqual([`read ${FILE}`, `remove ${TEMP}`])
    expect([...disk.data.keys()]).toEqual([])
  })

  // Changed: there is no separate existence check any more, so a read that says "no such file" is
  // simply a missing file. It used to count as an unreadable file and switch saving off.
  it('treats a read answered with ENOENT as no notes', async () => {
    const disk = diskWith(doc([]))
    disk.failures.set('read', 'ENOENT')
    const notes = await open(disk)
    expect(await notes.snapshot()).toEqual({ status: 'ready', notes: [] })
  })

  it('blocks saving over a file it could not read, leaving it untouched and uncopied', async () => {
    const disk = diskWith(doc([twitchNote(TWITCH_ID)]))
    disk.failures.set('read', 'EACCES')
    const notes = await open(disk)
    const blocked = `The notes file couldn’t be read${BLOCK_SUFFIX}`
    expect(await notes.snapshot()).toEqual({ status: 'blocked', notes: [], problem: blocked })
    disk.failures.clear()
    expect(await notes.set('twitch', TWITCH_ID, 'new')).toEqual({ ok: false, error: blocked })
    // The block is checked before the account id.
    expect(await notes.set('twitch', 'Some Name', 'new')).toEqual({ ok: false, error: blocked })
    expect(disk.text(FILE)).toBe(doc([twitchNote(TWITCH_ID)]))
    expect(disk.backups()).toEqual([])
    expect(disk.log.filter((entry) => !entry.startsWith('read'))).toEqual([])
  })

  // Changed: a store that couldn't read its file reads it again each time the notes are asked
  // for, so fixing the file ends the block. The block used to last until the app restarted.
  it('stays blocked for saves, but loads the file at the next request for the notes', async () => {
    const disk = diskWith(doc([twitchNote(TWITCH_ID, 'kept')]))
    disk.failures.set('read', 'EIO')
    const notes = await open(disk)
    disk.failures.clear()
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(false)
    expect(disk.text(FILE)).toBe(doc([twitchNote(TWITCH_ID, 'kept')]))
    const reloaded = await notes.snapshot()
    expect(reloaded.status).toBe('ready')
    expect(reloaded.notes.map((note) => note.text)).toEqual(['kept'])
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(true)
  })

  // Changed: the copy is named after the hash of the file's bytes (it was the load time), and is
  // written from the bytes that were read rather than by copying the file a second time.
  it('starts empty from an unparseable or empty file, after copying it aside', async () => {
    for (const contents of ['{ not json', '', '{"version":1,"notes":[']) {
      const disk = diskWith(contents)
      const notes = await open(disk)
      const backup = backupOf(contents)
      expect(await notes.snapshot()).toEqual({
        status: 'warned',
        notes: [],
        problem: keptAs(PARSE_WHY, backup),
        backupName: backup.slice(DIR.length + 1)
      })
      expect(disk.backups()).toEqual([backup])
      expect(disk.text(backup)).toBe(contents)
      expect(disk.log).toEqual([`read ${FILE}`, `write ${backup}`, `remove ${TEMP}`])
    }
  })

  it('lets a save replace a damaged file once it is copied, keeping the copy', async () => {
    const disk = diskWith(BROKEN)
    const notes = await open(disk)
    expect((await notes.set('twitch', TWITCH_ID, 'fresh')).ok).toBe(true)
    expect(await texts(await open(disk))).toEqual(['fresh'])
    expect(disk.text(BROKEN_BACKUP)).toBe(BROKEN)
  })

  it('keeps a document of another version or shape aside and starts empty', async () => {
    const setAside = [
      doc([], 2),
      doc([], '1'),
      doc([], null),
      '{"version":1,"notes":{}}',
      '{"version":1}',
      '[]',
      '"text"',
      'null',
      '42'
    ]
    for (const contents of setAside) {
      const disk = diskWith(contents)
      const loaded = await (await open(disk)).snapshot()
      expect(loaded.notes).toEqual([])
      expect(problemOf(loaded)).toBe(keptAs(VERSION_WHY, backupOf(contents)))
      expect(disk.text(backupOf(contents))).toBe(contents)
    }
  })

  it('accepts version 1 with extra top-level keys as a clean load', async () => {
    const disk = diskWith(JSON.stringify({ version: 1, notes: [twitchNote(TWITCH_ID)], x: 1 }))
    const loaded = await (await open(disk)).snapshot()
    expect(loaded.notes).toHaveLength(1)
    expect(loaded.status).toBe('ready')
    expect(disk.backups()).toEqual([])
  })

  // Changed: every save writes the version, so a file without one was edited by hand. Its notes
  // are still read, but the file is now copied aside first. It used to load as if nothing was odd.
  it('reads the notes of a document with no version, after copying it aside', async () => {
    const contents = JSON.stringify({ notes: [twitchNote(TWITCH_ID, 'unversioned')] })
    const disk = diskWith(contents)
    const loaded = await (await open(disk)).snapshot()
    expect(loaded.notes.map((note) => note.text)).toEqual(['unversioned'])
    expect(problemOf(loaded)).toBe(keptAs('it doesn’t say which version it is', backupOf(contents)))
    expect(disk.text(backupOf(contents))).toBe(contents)
  })
})

describe('UserNoteStore characterization: entries', () => {
  it('keeps the usable entries, counts the rest and copies the file aside', async () => {
    const contents = doc([
      twitchNote(TWITCH_ID, 'kept'),
      { platform: 'kick', userId: '1', text: 'x', updatedAt: 1 },
      { platform: 'youtube', userId: 'Some Name', text: 'x', updatedAt: 1 },
      { platform: 'twitch', userId: 123456789, text: 'x', updatedAt: 1 },
      { platform: 'twitch', userId: OTHER_TWITCH_ID, text: 7, updatedAt: 1 },
      { platform: 'twitch', userId: OTHER_TWITCH_ID, text: '   ', updatedAt: 1 },
      { platform: 'twitch', userId: OTHER_TWITCH_ID, updatedAt: 1 },
      null,
      'junk',
      []
    ])
    const disk = diskWith(contents)
    const loaded = await (await open(disk)).snapshot()
    expect(loaded.notes.map((note) => note.text)).toEqual(['kept'])
    expect(problemOf(loaded)).toBe(keptAs('9 of its entries couldn’t be used', backupOf(contents)))
    expect(disk.text(backupOf(contents))).toBe(contents)
  })

  it('normalizes text, time and handle quietly, without a copy', async () => {
    const disk = diskWith(
      doc([
        { platform: 'twitch', userId: TWITCH_ID, text: '  padded  ', updatedAt: 'yesterday' },
        { platform: 'youtube', userId: YT_ID, text: 'a', updatedAt: 5, handle: '', extra: true },
        { platform: 'twitch', userId: OTHER_TWITCH_ID, text: 'b', handle: 42 }
      ])
    )
    expect(await (await open(disk)).snapshot()).toEqual({
      status: 'ready',
      notes: [
        { platform: 'twitch', userId: TWITCH_ID, text: 'padded', updatedAt: 0 },
        { platform: 'twitch', userId: OTHER_TWITCH_ID, text: 'b', updatedAt: 0 },
        { platform: 'youtube', userId: YT_ID, text: 'a', updatedAt: 5 }
      ]
    })
    expect(disk.backups()).toEqual([])
  })

  // Changed: shortening a stored note or name loses part of the file, so the file is now copied
  // aside and the load reported. It used to be shortened without a word.
  it('clips over-long text and handle on load, after copying the file aside', async () => {
    const contents = doc([
      {
        ...twitchNote(TWITCH_ID, 't'.repeat(MAX_USER_NOTE_LENGTH + 5)),
        handle: 'h'.repeat(129)
      }
    ])
    const disk = diskWith(contents)
    const loaded = await (await open(disk)).snapshot()
    expect(loaded.notes[0]?.text).toBe('t'.repeat(MAX_USER_NOTE_LENGTH))
    expect(loaded.notes[0]?.handle).toBe('h'.repeat(128))
    expect(problemOf(loaded)).toBe(
      keptAs('1 entry is longer than a note can be', backupOf(contents))
    )
    expect(disk.text(backupOf(contents))).toBe(contents)
  })

  // Changed: keeping one of two notes for an account drops the other, so the file is now copied
  // aside; and notes saved at the same moment are told apart by their text, not by which came
  // first in the file (a tie used to keep the first one).
  it('keeps the newest of a repeated account, a tie by text, after copying the file', async () => {
    const older = twitchNote(TWITCH_ID, 'older', 1)
    const newer = twitchNote(TWITCH_ID, 'newer', 2)
    for (const entries of [
      [older, newer],
      [newer, older]
    ]) {
      const disk = diskWith(doc(entries))
      const loaded = await (await open(disk)).snapshot()
      expect(loaded.notes.map((note) => note.text)).toEqual(['newer'])
      expect(problemOf(loaded)).toBe(keptAs('1 entry repeats an account', backupOf(doc(entries))))
      expect(disk.text(backupOf(doc(entries)))).toBe(doc(entries))
    }
    const alpha = twitchNote(TWITCH_ID, 'alpha', 3)
    const beta = twitchNote(TWITCH_ID, 'beta', 3)
    expect(await texts(await open(diskWith(doc([alpha, beta]))))).toEqual(['alpha'])
    expect(await texts(await open(diskWith(doc([beta, alpha]))))).toEqual(['alpha'])
  })
})

describe('UserNoteStore characterization: the note cap on load', () => {
  // Changed: which notes survive a file holding too many no longer depends on where they sit in
  // it (the first 10,000 used to be kept): the most recently saved are kept, equal times by
  // account key, and the file is copied aside because the rest are dropped.
  it('keeps the same notes past the cap whatever the file order, after copying it', async () => {
    const entries = manyTwitchNotes(MAX_USER_NOTES + 1)
    const forward = diskWith(doc(entries))
    const loaded = await (await open(forward)).snapshot()
    const forwardIds = loaded.notes.map((note) => note.userId)
    expect(forwardIds).toHaveLength(MAX_USER_NOTES)
    // Every note was saved at the same time, so the highest key ("twitch:9999", as text) goes.
    expect(forwardIds).not.toContain('9999')
    expect(problemOf(loaded)).toBe(
      keptAs(`it holds more than ${MAX_USER_NOTES} notes`, backupOf(doc(entries)))
    )
    expect(forward.text(backupOf(doc(entries)))).toBe(doc(entries))

    const reversed = await (await open(diskWith(doc(entries.toReversed())))).snapshot()
    expect(reversed.notes.map((note) => note.userId)).toEqual(forwardIds)
  })

  // Changed: a note dropped for being past the cap used to stay dropped even when a newer copy of
  // it came later in the file. Repeats are now settled first and the most recently saved notes
  // kept, so the late, newest entry survives.
  it('at the cap, keeps the newest copy of each account and the newest accounts', async () => {
    const entries = manyTwitchNotes(MAX_USER_NOTES + 1)
    const last = String(MAX_USER_NOTES + 1)
    entries.push(twitchNote('1', 'newer', 2), twitchNote(last, 'late', 9))
    const { notes } = await (await open(diskWith(doc(entries)))).snapshot()
    expect(notes).toHaveLength(MAX_USER_NOTES)
    expect(notes.find((note) => note.userId === '1')?.text).toBe('newer')
    expect(notes.find((note) => note.userId === last)?.text).toBe('late')
    expect(notes.some((note) => note.userId === '9999')).toBe(false)
  })

  it('does not count rejected entries toward the cap', async () => {
    const contents = doc([null, ...manyTwitchNotes(MAX_USER_NOTES)])
    const loaded = await (await open(diskWith(contents))).snapshot()
    expect(loaded.notes).toHaveLength(MAX_USER_NOTES)
    expect(problemOf(loaded)).toBe(keptAs('1 of its entries couldn’t be used', backupOf(contents)))
  })
})

describe('UserNoteStore characterization: backups', () => {
  // Changed: the copy is named after the hash of the file's bytes, not the load time. A name held
  // by different contents is still passed over with -1, -2.
  it('names the copy by the hash of its bytes and adds -1, -2 when that is taken', async () => {
    expect(backupOf(BROKEN)).toBe(BROKEN_BACKUP)
    const disk = diskWith(BROKEN)
    disk.put(BROKEN_BACKUP, 'earlier')
    disk.put(`${BROKEN_BACKUP}-1`, 'earlier too')
    const loaded = await (await open(disk)).snapshot()
    expect(disk.text(`${BROKEN_BACKUP}-2`)).toBe(BROKEN)
    expect(problemOf(loaded)).toBe(keptAs(PARSE_WHY, `${BROKEN_BACKUP}-2`))
    expect(disk.text(BROKEN_BACKUP)).toBe('earlier')
    expect(disk.text(`${BROKEN_BACKUP}-1`)).toBe('earlier too')
  })

  // Changed: a copy that already holds the very same bytes is used as it is, so launching again on
  // the same damaged file no longer adds a copy each time.
  it('keeps one copy of the same damaged file however often it is loaded', async () => {
    const disk = diskWith(BROKEN)
    await open(disk, 1_000)
    const again = await (await open(disk, 2_000)).snapshot()
    await open(disk, 2_000)
    expect(disk.backups()).toEqual([BROKEN_BACKUP])
    expect(problemOf(again)).toBe(keptAs(PARSE_WHY, BROKEN_BACKUP))
  })

  // Changed only in the name tried (hash, not time): 100 taken names still end in a block.
  it('blocks saving when the hash name and its 99 suffixes are all taken', async () => {
    const disk = diskWith(BROKEN)
    disk.put(BROKEN_BACKUP, 'x')
    for (let n = 1; n < 100; n += 1) {
      disk.put(`${BROKEN_BACKUP}-${n}`, 'x')
    }
    const notes = await open(disk)
    expect(problemOf(await notes.snapshot())).toBe(
      `Some notes couldn’t be loaded because ${PARSE_WHY}, and the file couldn’t be copied` +
        BLOCK_SUFFIX
    )
    expect(disk.backups()).toHaveLength(100)
    expect(disk.backups().every((path) => disk.text(path) === 'x')).toBe(true)
    expect((await notes.set('twitch', TWITCH_ID, 'x')).ok).toBe(false)
    expect(disk.text(FILE)).toBe(BROKEN)
  })

  // Changed: only a failure other than "that name exists" ends the attempt at once. A name that
  // turns out to exist is passed over (the test above); it used to block saving like any failure.
  it('blocks saving when the copy fails, without trying another name', async () => {
    const disk = diskWith(BROKEN)
    disk.failures.set('write', 'EACCES')
    const notes = await open(disk)
    const blocked =
      `Some notes couldn’t be loaded because ${PARSE_WHY}, and the file couldn’t be copied` +
      BLOCK_SUFFIX
    expect(problemOf(await notes.snapshot())).toBe(blocked)
    expect(disk.log.filter((entry) => entry.startsWith('write'))).toEqual([
      `write ${BROKEN_BACKUP}`,
      // The request for the notes above read the file again, and tried the copy again.
      `write ${BROKEN_BACKUP}`
    ])
    disk.failures.clear()
    expect(await notes.set('twitch', TWITCH_ID, 'x')).toEqual({ ok: false, error: blocked })
    expect(disk.text(FILE)).toBe(BROKEN)
  })

  // Changed: the copy is written from the bytes the store read, so it holds exactly what was
  // loaded. It used to copy the file a second time, picking up whatever was there by then.
  it('copies the bytes it loaded, not the file as it is at copy time', async () => {
    const disk = diskWith('{ loaded')
    disk.afterRead = () => {
      disk.put(FILE, '{ changed since')
    }
    await open(disk)
    expect(disk.text(backupOf('{ loaded'))).toBe('{ loaded')
    expect(disk.backups()).toEqual([backupOf('{ loaded')])
  })
})

describe('UserNoteStore characterization: saving', () => {
  it('returns the saved note and writes a pretty version 1 document via a temp file', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk, 5_000)
    disk.log.length = 0
    const saved = await notes.set('twitch', TWITCH_ID, '  spam links  ', 'examplechatter')
    expect(saved).toEqual({
      ok: true,
      note: {
        platform: 'twitch',
        userId: TWITCH_ID,
        text: 'spam links',
        updatedAt: 5_000,
        handle: 'examplechatter'
      }
    })
    expect(disk.log).toEqual([`remove ${TEMP}`, `write ${TEMP}`, `rename ${TEMP} ${FILE}`])
    expect(disk.text(FILE)).toBe(
      [
        '{',
        '  "version": 1,',
        '  "notes": [',
        '    {',
        '      "platform": "twitch",',
        `      "userId": "${TWITCH_ID}",`,
        '      "text": "spam links",',
        '      "updatedAt": 5000,',
        '      "handle": "examplechatter"',
        '    }',
        '  ]',
        '}'
      ].join('\n')
    )
  })

  // Changed: the stale temp file is put there after opening, because opening now removes one.
  it('replaces a leftover temp file instead of failing on it', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk)
    disk.put(TEMP, 'stale')
    expect((await notes.set('twitch', TWITCH_ID, 'x')).ok).toBe(true)
    expect(disk.data.has(TEMP)).toBe(false)
  })

  it('deletes on empty text, and rewrites the file even with nothing to delete', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk)
    expect(await notes.set('twitch', TWITCH_ID, '   ')).toEqual({ ok: true, note: undefined })
    expect(disk.text(FILE)).toBe(JSON.stringify({ version: 1, notes: [] }, null, 2))
    await notes.set('twitch', TWITCH_ID, 'x')
    expect(await notes.set('twitch', TWITCH_ID, '')).toEqual({ ok: true, note: undefined })
    expect(await texts(await open(disk))).toEqual([])
  })

  it('refuses text over the limit after trimming, and ids that are not accounts', async () => {
    const notes = await open(new StrictDisk())
    expect(await notes.set('twitch', TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH + 1))).toEqual({
      ok: false,
      error: `A note can be at most ${MAX_USER_NOTE_LENGTH} characters`
    })
    const padded = `  ${'x'.repeat(MAX_USER_NOTE_LENGTH)}  `
    expect((await notes.set('twitch', TWITCH_ID, padded)).ok).toBe(true)
    for (const [platform, id] of [
      ['twitch', 'somechatter'],
      ['twitch', ''],
      ['youtube', 'Some Display Name'],
      ['youtube', TWITCH_ID],
      ['twitch', YT_ID]
    ] as const) {
      expect(await notes.set(platform, id, 'x')).toEqual({ ok: false, error: 'Not an account id' })
    }
  })

  it('clips a long handle, omits an empty one, drops it on an edit without one', async () => {
    const notes = await open(new StrictDisk())
    const long = await notes.set('twitch', TWITCH_ID, 'a', 'h'.repeat(200))
    expect(long.ok && long.note?.handle).toBe('h'.repeat(128))
    const empty = await notes.set('twitch', OTHER_TWITCH_ID, 'b', '')
    expect(empty.ok && empty.note).toEqual({
      platform: 'twitch',
      userId: OTHER_TWITCH_ID,
      text: 'b',
      updatedAt: NOW
    })
    await notes.set('twitch', TWITCH_ID, 'edited')
    const { notes: listed } = await notes.snapshot()
    expect(listed.find((note) => note.userId === TWITCH_ID)?.handle).toBeUndefined()
  })

  it('refuses a new account at the cap but still edits and deletes', async () => {
    const disk = diskWith(doc(manyTwitchNotes(MAX_USER_NOTES)))
    const notes = await open(disk)
    expect(await notes.set('twitch', '99999999', 'one more')).toEqual({
      ok: false,
      error: `There are already ${MAX_USER_NOTES} notes; delete one first`
    })
    expect((await notes.set('twitch', '1', 'edited')).ok).toBe(true)
    expect((await notes.set('twitch', '2', '')).ok).toBe(true)
    expect((await notes.set('twitch', '99999999', 'fits now')).ok).toBe(true)
  })
})

describe('UserNoteStore characterization: failed saves and order', () => {
  it('reports each failing step and keeps the notes and the file as they were', async () => {
    for (const [op, code] of [
      ['remove', 'EPERM'],
      ['write', 'ENOSPC'],
      ['rename', 'EXDEV']
    ] as const) {
      const disk = new StrictDisk()
      const notes = await open(disk)
      await notes.set('twitch', TWITCH_ID, 'kept')
      const before = disk.text(FILE)
      disk.failures.set(op, code)
      const result = await notes.set('twitch', TWITCH_ID, 'lost')
      expect(result.ok).toBe(false)
      expect(result.ok ? '' : result.error).toMatch(new RegExp(`^Could not save the note: ${code}`))
      expect(await texts(notes)).toEqual(['kept'])
      disk.failures.clear()
      expect(disk.text(FILE)).toBe(before)
      if (op !== 'remove') {
        expect(disk.data.has(TEMP)).toBe(false)
      }
    }
  })

  it('reports the write error when cleaning up the temp file also fails', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk)
    disk.failures.set('rename', 'EXDEV')
    disk.failures.set('remove', 'EPERM')
    const result = await notes.set('twitch', TWITCH_ID, 'x')
    expect(result.ok ? '' : result.error).toMatch(/^Could not save the note: EPERM/)
  })

  it('builds the next save on the last saved state, not on a failed one', async () => {
    const disk = new StrictDisk()
    const notes = await open(disk)
    disk.failures.set('write', 'ENOSPC')
    await notes.set('twitch', TWITCH_ID, 'failed')
    disk.failures.clear()
    await notes.set('youtube', YT_ID, 'saved')
    expect(await texts(await open(disk))).toEqual(['saved'])
  })

  it('lists by key text but writes in load-then-insert order, an edit staying put', async () => {
    const disk = diskWith(doc([twitchNote('9', 'nine'), twitchNote('10', 'ten')]))
    const notes = await open(disk)
    await notes.set('youtube', YT_ID, 'yt')
    await notes.set('twitch', '9', 'nine edited')
    const listed = (await notes.snapshot()).notes.map((note) => note.userId)
    expect(listed).toEqual(['10', '9', YT_ID])
    const written = JSON.parse(disk.text(FILE) ?? '') as { notes: { userId: string }[] }
    expect(written.notes.map((note) => note.userId)).toEqual(['9', '10', YT_ID])
  })

  it('drops rejected entries from the file at the next save; the copy keeps them', async () => {
    const contents = doc([twitchNote(TWITCH_ID, 'kept'), twitchNote('Some Name', 'lost')])
    const disk = diskWith(contents)
    await (await open(disk)).set('youtube', YT_ID, 'new')
    expect(disk.text(FILE)).not.toContain('Some Name')
    expect(disk.text(backupOf(contents))).toBe(contents)
  })
})

describe('UserNoteStore characterization: log lines', () => {
  it('logs error names only, one line per step', async () => {
    const spy = vi.mocked(console.error)
    const unreadable = diskWith(doc([]))
    unreadable.failures.set('read', 'EACCES')
    await open(unreadable)
    const uncopyable = diskWith('{"private remark')
    uncopyable.failures.set('write', 'EACCES')
    await open(uncopyable)
    expect(spy.mock.calls).toEqual([
      ['Could not read the user notes (Error)'],
      [`Some user notes couldn’t be loaded; keeping a copy of the file (${PARSE_WHY})`],
      ['Could not copy the user notes aside (Error)']
    ])
  })
})

describe('UserNoteStore characterization: real files', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pogchatter-notes-char-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  // Changed: bytes that are not UTF-8 are now refused when the file is decoded (a TypeError),
  // where they used to be read as replacement characters and fail in the JSON parser. The copy
  // is byte for byte either way, under the hash name.
  it('copies a damaged file byte for byte, even bytes that are not UTF-8', async () => {
    const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x22])
    writeFileSync(join(dir, 'user-notes.json'), bytes)
    const notes = new UserNoteStore({ dir, now: () => NOW })
    await notes.open()
    const name = backupOf(bytes).slice(DIR.length + 1)
    expect(problemOf(await notes.snapshot())).toBe(
      'Some notes couldn’t be loaded because it couldn’t be parsed (TypeError); the file was ' +
        `kept as ${name} in the app data folder`
    )
    expect(readFileSync(join(dir, name)).equals(bytes)).toBe(true)
  })

  it('blocks saving when the notes path cannot be read as a file', async () => {
    mkdirSync(join(dir, 'user-notes.json'))
    const notes = new UserNoteStore({ dir })
    await notes.open()
    expect(problemOf(await notes.snapshot())).toBe(`The notes file couldn’t be read${BLOCK_SUFFIX}`)
    expect((await notes.set('twitch', TWITCH_ID, 'x')).ok).toBe(false)
    expect(readdirSync(dir)).toEqual(['user-notes.json'])
  })

  it('reports a missing data folder at save time, not at load', async () => {
    const notes = new UserNoteStore({ dir: join(dir, 'missing') })
    await notes.open()
    expect((await notes.snapshot()).status).toBe('ready')
    const result = await notes.set('twitch', TWITCH_ID, 'x')
    expect(result.ok ? '' : result.error).toMatch(/^Could not save the note: ENOENT/)
  })
})
