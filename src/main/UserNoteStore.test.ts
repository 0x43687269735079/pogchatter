import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_USER_NOTE_LENGTH, MAX_USER_NOTES } from '@shared/model'
import { type AsyncNoteFiles, sanitizeUserNote, UserNoteStore } from '@main/UserNoteStore'

const DIR = '/userdata'
const FILE = '/userdata/user-notes.json'
const TEMP = `${FILE}.tmp`
const TWITCH_ID = '123456789'
const YT_ID = 'UCaaaaaaaaaaaaaaaaaaaaaa'

type Op = 'read' | 'write' | 'rename' | 'remove'

function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code })
}

/**
 * An in-memory disk with Node's semantics (exclusive create, ENOENT for a missing file, rename
 * replacing its target). `failures` makes an operation reject with a code; {@link hold} keeps one
 * pending until released. Calls are logged as they start.
 */
class MemoryDisk implements AsyncNoteFiles {
  readonly log: string[] = []
  readonly failures = new Map<Op, string>()
  readonly #gates = new Map<Op, Promise<void>>()

  /** `data` may be another disk's, to look at the same files as a later launch would. */
  constructor(readonly data = new Map<string, Buffer>()) {}

  async readBytes(path: string): Promise<Buffer> {
    await this.#step('read', path)
    const contents = this.data.get(path)
    if (contents === undefined) {
      throw fsError('ENOENT', path)
    }
    return Buffer.from(contents)
  }

  async writeExclusive(path: string, contents: string | Buffer): Promise<void> {
    await this.#step('write', path)
    if (this.data.has(path)) {
      throw fsError('EEXIST', path)
    }
    this.data.set(path, Buffer.from(contents))
  }

  async rename(from: string, to: string): Promise<void> {
    await this.#step('rename', from)
    const contents = this.data.get(from)
    if (contents === undefined) {
      throw fsError('ENOENT', from)
    }
    this.data.delete(from)
    this.data.set(to, contents)
  }

  async remove(path: string): Promise<void> {
    await this.#step('remove', path)
    this.data.delete(path)
  }

  /** Keep every `op` pending from now on; the returned function lets them (and later ones) run. */
  hold(op: Op): () => void {
    let release: () => void = () => undefined
    this.#gates.set(
      op,
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    return () => {
      this.#gates.delete(op)
      release()
    }
  }

  put(path: string, contents: string): void {
    this.data.set(path, Buffer.from(contents))
  }

  text(path: string): string | undefined {
    return this.data.get(path)?.toString('utf8')
  }

  /** The backups the store made, by path. */
  backups(): string[] {
    return [...this.data.keys()].filter((path) => path.startsWith(`${FILE}.bad`)).sort()
  }

  async #step(op: Op, path: string): Promise<void> {
    this.log.push(`${op} ${path}`)
    await this.#gates.get(op)
    const code = this.failures.get(op)
    if (code !== undefined) {
      throw fsError(code, path)
    }
  }
}

async function opened(disk: MemoryDisk, now = 1_000): Promise<UserNoteStore> {
  const store = new UserNoteStore({ dir: DIR, files: disk, now: () => now })
  await store.open()
  return store
}

function diskWith(contents: string): MemoryDisk {
  const disk = new MemoryDisk()
  disk.put(FILE, contents)
  return disk
}

async function texts(store: UserNoteStore): Promise<string[]> {
  return (await store.snapshot()).notes.map((note) => note.text)
}

function doc(notes: unknown[]): string {
  return JSON.stringify({ version: 1, notes })
}

function twitchNote(userId: string, text = 'n', updatedAt = 1): Record<string, unknown> {
  return { platform: 'twitch', userId, text, updatedAt }
}

/** Let everything that can run without a held operation run. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

/** The same items in another order, the same every run. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items]
  let state = seed
  for (let i = result.length - 1; i > 0; i -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    const j = state % (i + 1)
    const held = result[i] as T
    result[i] = result[j] as T
    result[j] = held
  }
  return result
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('UserNoteStore', () => {
  it('saves a note, survives a restart, and deletes it when saved empty', async () => {
    const disk = new MemoryDisk()
    const first = await opened(disk, 5_000)
    const saved = await first.set(
      'twitch',
      TWITCH_ID,
      '  raided with bots on 3 Dec  ',
      'somechatter'
    )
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
    const restarted = await opened(disk)
    expect(await restarted.snapshot()).toEqual({
      status: 'ready',
      notes: [saved.ok ? saved.note : undefined]
    })
    expect(await restarted.set('twitch', TWITCH_ID, '   ')).toEqual({ ok: true, note: undefined })
    expect(await texts(await opened(disk))).toEqual([])
  })

  it('keeps one note per account on each platform, independently', async () => {
    const notes = await opened(new MemoryDisk())
    await notes.set('twitch', TWITCH_ID, 'twitch note')
    await notes.set('youtube', YT_ID, 'youtube note')
    await notes.set('twitch', TWITCH_ID, 'edited')
    const listed = (await notes.snapshot()).notes.map((note) => [note.platform, note.text])
    expect(listed).toEqual([
      ['twitch', 'edited'],
      ['youtube', 'youtube note']
    ])
  })

  it('reports a failed write and leaves the notes as they were', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    await notes.set('twitch', TWITCH_ID, 'kept')
    disk.failures.set('write', 'ENOSPC')
    const result = await notes.set('twitch', TWITCH_ID, 'lost?')
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('ENOSPC')
    expect(await texts(notes)).toEqual(['kept'])
    disk.failures.clear()
    expect(await texts(await opened(disk))).toEqual(['kept'])
  })

  it('removes the temp file when the rename fails', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    disk.failures.set('rename', 'EXDEV')
    expect((await notes.set('twitch', TWITCH_ID, 'secret')).ok).toBe(false)
    expect([...disk.data.keys()]).toEqual([])
  })

  it('refuses an over-long note rather than shorten it, and any id but an account’s', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    const tooLong = await notes.set('twitch', TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH + 1))
    expect(tooLong.ok).toBe(false)
    expect(disk.data.has(FILE)).toBe(false)
    expect((await notes.set('twitch', TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH))).ok).toBe(true)
    for (const id of ['../../etc', 'Some Display Name', 'Unknown', 'auto-mod', 'youtube']) {
      expect((await notes.set('youtube', id, 'x')).ok).toBe(false)
      expect((await notes.set('twitch', id, 'x')).ok).toBe(false)
    }
  })

  it('refuses a new note at the cap instead of dropping an old one, but still edits', async () => {
    const many = Array.from({ length: MAX_USER_NOTES }, (_, i) => twitchNote(String(i + 1)))
    const notes = await opened(diskWith(doc(many)))
    expect((await notes.snapshot()).notes).toHaveLength(MAX_USER_NOTES)
    expect((await notes.set('twitch', '999999999', 'one too many')).ok).toBe(false)
    expect((await notes.snapshot()).notes).toHaveLength(MAX_USER_NOTES)
    expect((await notes.set('twitch', '1', 'edited')).ok).toBe(true)
    expect((await notes.set('twitch', '2', '')).ok).toBe(true)
    expect((await notes.set('twitch', '999999999', 'fits now')).ok).toBe(true)
  })
})

describe('UserNoteStore: before it is open', () => {
  it('rejects a request for the notes and refuses a save, touching no file', async () => {
    const disk = diskWith(doc([twitchNote(TWITCH_ID, 'stored')]))
    const notes = new UserNoteStore({ dir: DIR, files: disk })
    await expect(notes.snapshot()).rejects.toThrow('Notes are not available yet')
    expect(await notes.set('twitch', TWITCH_ID, 'x')).toEqual({
      ok: false,
      error: 'Notes are not available yet'
    })
    expect(disk.log).toEqual([])
  })

  it('answers a request made while it is opening with the notes it loaded', async () => {
    const disk = diskWith(doc([twitchNote(TWITCH_ID, 'stored')]))
    const release = disk.hold('read')
    const notes = new UserNoteStore({ dir: DIR, files: disk })
    void notes.open()
    const asked = notes.snapshot()
    const saving = notes.set('youtube', YT_ID, 'added')
    release()
    expect((await asked).notes.map((note) => note.text)).toEqual(['stored'])
    expect((await saving).ok).toBe(true)
    expect(await texts(notes)).toEqual(['stored', 'added'])
  })
})

describe('UserNoteStore: a file that can’t be used as it is', () => {
  const LOSSY: [string, string][] = [
    ['unparseable', '{ not json'],
    ['another version', JSON.stringify({ version: 2, notes: [] })],
    ['no version', JSON.stringify({ notes: [twitchNote(TWITCH_ID)] })],
    ['an unusable entry', doc([twitchNote(TWITCH_ID), twitchNote('Some Name')])],
    ['a repeated account', doc([twitchNote(TWITCH_ID, 'a'), twitchNote(TWITCH_ID, 'b')])],
    ['an over-long note', doc([twitchNote(TWITCH_ID, 'x'.repeat(MAX_USER_NOTE_LENGTH + 1))])],
    ['an over-long name', doc([{ ...twitchNote(TWITCH_ID), handle: 'h'.repeat(129) }])]
  ]

  it.each(LOSSY)('copies a file with %s aside, exactly, before any save', async (_, contents) => {
    const disk = diskWith(contents)
    const notes = await opened(disk)
    const loaded = await notes.snapshot()
    expect(loaded.status).toBe('warned')
    const backupName = loaded.status === 'warned' ? loaded.backupName : ''
    expect(backupName).toMatch(/^user-notes\.json\.bad-[0-9a-f]{16}$/)
    expect(disk.text(`${DIR}/${backupName}`)).toBe(contents)
    expect(loaded.status === 'warned' ? loaded.problem : '').toContain(backupName)
    expect(disk.text(FILE)).toBe(contents)
    expect((await notes.set('youtube', YT_ID, 'new')).ok).toBe(true)
    expect(disk.text(`${DIR}/${backupName}`)).toBe(contents)
  })

  it.each(LOSSY)('never writes over a file with %s it couldn’t copy', async (_, contents) => {
    const disk = diskWith(contents)
    disk.failures.set('write', 'ENOSPC')
    const notes = await opened(disk)
    disk.failures.clear()
    const refused = await notes.set('youtube', YT_ID, 'new')
    expect(refused.ok).toBe(false)
    expect(refused.ok ? '' : refused.error).toContain('couldn’t be copied')
    expect([...disk.data.keys()]).toEqual([FILE])
    expect(disk.text(FILE)).toBe(contents)
  })

  it('names the copy by the first 16 hex digits of the sha256 of its bytes', async () => {
    const disk = diskWith('{ not json')
    await opened(disk)
    // sha256('{ not json'), worked out with a separate tool.
    expect(disk.backups()).toEqual([`${FILE}.bad-0228f717792ffbc0`])
  })

  it('makes one copy of a damaged file however many times the app starts on it', async () => {
    const disk = diskWith('{ not json')
    const loads = []
    for (let launch = 0; launch < 4; launch += 1) {
      loads.push(await (await opened(disk, 1_000 + launch)).snapshot())
    }
    expect(disk.backups()).toHaveLength(1)
    expect(new Set(loads.map((load) => JSON.stringify(load))).size).toBe(1)
    expect(loads[0]?.status).toBe('warned')
  })

  it('passes over a taken backup name unless it holds the very same bytes', async () => {
    const disk = diskWith('{ not json')
    const base = `${FILE}.bad-0228f717792ffbc0`
    disk.put(base, '{ not json, but different')
    const first = await (await opened(disk)).snapshot()
    expect(first.status === 'warned' ? first.backupName : '').toBe(
      'user-notes.json.bad-0228f717792ffbc0-1'
    )
    expect(disk.text(base)).toBe('{ not json, but different')
    expect(disk.text(`${base}-1`)).toBe('{ not json')
    // The next launch finds its bytes under -1 and uses that copy.
    const second = await (await opened(disk)).snapshot()
    expect(second).toEqual(first)
    expect(disk.backups()).toEqual([base, `${base}-1`])
  })

  it('treats a backup it can’t read as someone else’s and makes its own', async () => {
    const disk = diskWith('{ not json')
    const base = `${FILE}.bad-0228f717792ffbc0`
    disk.put(base, '{ not json')
    const realRead = disk.readBytes.bind(disk)
    disk.readBytes = (path) =>
      path === base ? Promise.reject(fsError('EACCES', path)) : realRead(path)
    const loaded = await (await opened(disk)).snapshot()
    expect(loaded.status === 'warned' ? loaded.backupName : '').toBe(
      'user-notes.json.bad-0228f717792ffbc0-1'
    )
  })

  it('leaves an unreadable file alone, and uses it once it can be read', async () => {
    const stored = doc([twitchNote(TWITCH_ID, 'stored')])
    const disk = diskWith(stored)
    disk.put(TEMP, 'left by a save that was cut off')
    disk.failures.set('read', 'EACCES')
    const notes = await opened(disk)
    const blocked = await notes.snapshot()
    expect(blocked.status).toBe('blocked')
    expect(blocked.notes).toEqual([])
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(false)
    // Nothing was written, copied or removed while it couldn't be read.
    expect(disk.log.filter((entry) => !entry.startsWith('read'))).toEqual([])
    expect(disk.text(FILE)).toBe(stored)

    disk.failures.clear()
    // A save alone doesn't look again: only asking for the notes does.
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(false)
    expect(await notes.snapshot()).toMatchObject({ status: 'ready', notes: [{ text: 'stored' }] })
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(true)
    expect(await texts(await opened(disk))).toEqual(['new'])
  })

  it('unblocks once the copy it couldn’t make can be made', async () => {
    const disk = diskWith('{ not json')
    disk.failures.set('write', 'ENOSPC')
    const notes = await opened(disk)
    expect((await notes.snapshot()).status).toBe('blocked')
    disk.failures.clear()
    expect((await notes.snapshot()).status).toBe('warned')
    expect(disk.backups().map((path) => disk.text(path))).toEqual(['{ not json'])
    expect((await notes.set('twitch', TWITCH_ID, 'new')).ok).toBe(true)
  })

  it('never logs note text from an unparseable file', async () => {
    // V8 quotes the text around an unexpected token in its parse error.
    await opened(diskWith('{"notes": very private remark}'))
    const logged = vi
      .mocked(console.error)
      .mock.calls.flat()
      .map((arg) => (arg instanceof Error ? `${arg.name} ${arg.message}` : String(arg)))
      .join(' ')
    // V8 quotes a fragment ("very priva"…), not the whole word.
    expect(logged).not.toContain('very priv')
    expect(vi.mocked(console.error).mock.calls).toHaveLength(1)
  })
})

describe('UserNoteStore: loading does not depend on the order of the file', () => {
  async function loadedFrom(entries: unknown[]): Promise<unknown> {
    const { notes } = await (await opened(diskWith(doc(entries)))).snapshot()
    return notes
  }

  it('settles repeated accounts the same way in any order', async () => {
    const entries = [
      twitchNote(TWITCH_ID, 'old', 1),
      twitchNote(TWITCH_ID, 'newest', 3),
      twitchNote(TWITCH_ID, 'newer', 2),
      // Saved at the same moment: the text decides, then the name.
      { platform: 'youtube', userId: YT_ID, text: 'beta', updatedAt: 5 },
      { platform: 'youtube', userId: YT_ID, text: 'alpha', updatedAt: 5, handle: 'zed' },
      { platform: 'youtube', userId: YT_ID, text: 'alpha', updatedAt: 5, handle: 'amy' },
      twitchNote('555', 'same', 7),
      { ...twitchNote('555', 'same', 7), handle: 'named' }
    ]
    const expected = [
      { platform: 'twitch', userId: TWITCH_ID, text: 'newest', updatedAt: 3 },
      { platform: 'twitch', userId: '555', text: 'same', updatedAt: 7 },
      { platform: 'youtube', userId: YT_ID, text: 'alpha', updatedAt: 5, handle: 'amy' }
    ]
    expect(await loadedFrom(entries)).toEqual(expected)
    expect(await loadedFrom(entries.toReversed())).toEqual(expected)
    for (const seed of [1, 2, 3]) {
      expect(await loadedFrom(shuffled(entries, seed))).toEqual(expected)
    }
  })

  it('drops the same notes from a file holding too many in any order', async () => {
    const stale = ['20001', '20002', '20003']
    const entries = [
      twitchNote('20001', 'stale', 1),
      ...Array.from({ length: MAX_USER_NOTES / 2 }, (_, i) => twitchNote(String(i + 1), 'n', 5)),
      twitchNote('20002', 'stale', 1),
      ...Array.from({ length: MAX_USER_NOTES / 2 }, (_, i) =>
        twitchNote(String(i + 9_001), 'n', 5)
      ),
      twitchNote('20003', 'stale', 1)
    ]
    for (const order of [entries, entries.toReversed(), shuffled(entries, 7)]) {
      const disk = diskWith(doc(order))
      const loaded = await (await opened(disk)).snapshot()
      expect(loaded.status).toBe('warned')
      expect(loaded.notes).toHaveLength(MAX_USER_NOTES)
      expect(loaded.notes.filter((note) => stale.includes(note.userId))).toEqual([])
      expect(disk.backups().map((path) => disk.text(path))).toEqual([doc(order)])
    }
  })
})

describe('UserNoteStore: saves run one at a time', () => {
  it('acknowledges a save only once its file is in place, then starts the next', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    disk.log.length = 0
    const release = disk.hold('rename')
    const done: string[] = []
    const first = notes.set('twitch', TWITCH_ID, 'first').then((result) => {
      done.push('first')
      return result
    })
    const second = notes.set('youtube', YT_ID, 'second').then((result) => {
      done.push('second')
      return result
    })
    await settle()
    // The first save is waiting on its rename: nothing is acknowledged, the second hasn't begun.
    expect(disk.log).toEqual([`remove ${TEMP}`, `write ${TEMP}`, `rename ${TEMP}`])
    expect(done).toEqual([])
    expect(disk.data.has(FILE)).toBe(false)
    release()
    expect((await first).ok).toBe(true)
    expect((await second).ok).toBe(true)
    expect(done).toEqual(['first', 'second'])
    // The second save was built on the first, not on the notes as they were when it was asked for.
    expect(await texts(await opened(disk))).toEqual(['first', 'second'])
  })

  it('carries on with the next save after one fails', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    const realRename = disk.rename.bind(disk)
    let renames = 0
    disk.rename = (from, to) => {
      renames += 1
      return renames === 1 ? Promise.reject(fsError('EXDEV', from)) : realRename(from, to)
    }
    const failing = notes.set('twitch', TWITCH_ID, 'lost')
    const following = notes.set('youtube', YT_ID, 'kept')
    expect((await failing).ok).toBe(false)
    expect((await following).ok).toBe(true)
    expect(await texts(await opened(disk))).toEqual(['kept'])
  })
})

describe('UserNoteStore: quitting', () => {
  it('flush waits for every queued save, including one asked for meanwhile', async () => {
    const disk = new MemoryDisk()
    const notes = await opened(disk)
    const release = disk.hold('rename')
    void notes.set('twitch', TWITCH_ID, 'queued')
    let flushed = false
    const flushing = notes.flush().then(() => {
      flushed = true
    })
    await settle()
    expect(flushed).toBe(false)
    void notes.set('youtube', YT_ID, 'asked for while flushing')
    release()
    await flushing
    const written = JSON.parse(disk.text(FILE) ?? '') as { notes: { text: string }[] }
    expect(written.notes.map((note) => note.text)).toEqual(['queued', 'asked for while flushing'])
    expect(disk.data.has(TEMP)).toBe(false)
  })

  it('flush resolves at once when nothing is queued, and before the store is open', async () => {
    const unopened = new UserNoteStore({ dir: DIR, files: new MemoryDisk() })
    await expect(unopened.flush()).resolves.toBeUndefined()
    const notes = await opened(new MemoryDisk())
    await expect(notes.flush()).resolves.toBeUndefined()
  })

  // The app gives its shutdown two seconds, then exits whatever is still running.
  it('a save cut off by the exit leaves the old notes whole; the next start tidies', async () => {
    const stored = doc([twitchNote(TWITCH_ID, 'before')])
    const disk = diskWith(stored)
    const notes = await opened(disk)
    disk.hold('rename')
    let acknowledged = false
    void notes.set('twitch', TWITCH_ID, 'never reached the disk').then(() => {
      acknowledged = true
    })
    await settle()
    // The process ends here: the rename never happens.
    expect(acknowledged).toBe(false)
    expect(disk.text(FILE)).toBe(stored)
    expect(disk.data.has(TEMP)).toBe(true)

    const nextLaunch = new MemoryDisk(disk.data)
    const restarted = await opened(nextLaunch)
    expect(await restarted.snapshot()).toMatchObject({
      status: 'ready',
      notes: [{ text: 'before' }]
    })
    expect([...nextLaunch.data.keys()]).toEqual([FILE])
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

describe('UserNoteStore: real files', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pogchatter-notes-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function launch(): Promise<UserNoteStore> {
    const notes = new UserNoteStore({ dir })
    await notes.open()
    return notes
  }

  it('creates the notes file readable by the user only', async () => {
    if (process.platform === 'win32') {
      return
    }
    const notes = await launch()
    expect((await notes.set('twitch', TWITCH_ID, 'private')).ok).toBe(true)
    expect(statSync(join(dir, 'user-notes.json')).mode & 0o777).toBe(0o600)
  })

  // A file that already exists keeps its mode when written to: a stale temp file or a
  // world-readable original must not make the notes or their backup readable by others.
  it('keeps notes and backups private even when older files were readable by others', async () => {
    if (process.platform === 'win32') {
      return
    }
    writeFileSync(join(dir, 'user-notes.json.tmp'), 'stale', { mode: 0o644 })
    writeFileSync(join(dir, 'user-notes.json'), '{ broken', { mode: 0o644 })
    const notes = await launch()
    const backup = readdirSync(dir).find((name) => name.startsWith('user-notes.json.bad'))
    expect(backup).toBeDefined()
    expect(statSync(join(dir, backup ?? '')).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).not.toContain('user-notes.json.tmp')
    expect((await notes.set('twitch', TWITCH_ID, 'private')).ok).toBe(true)
    expect(statSync(join(dir, 'user-notes.json')).mode & 0o777).toBe(0o600)
  })

  it('makes one exact copy of a damaged file across launches, another if it changes', async () => {
    const path = join(dir, 'user-notes.json')
    const bytes = Buffer.from([0x7b, 0xff, 0x00, 0x22, 0x0a])
    writeFileSync(path, bytes)
    await launch()
    await launch()
    const backups = (): string[] =>
      readdirSync(dir).filter((name) => name.startsWith('user-notes.json.bad'))
    expect(backups()).toHaveLength(1)
    expect(readFileSync(join(dir, backups()[0] ?? '')).equals(bytes)).toBe(true)
    writeFileSync(path, '{ damaged differently')
    await launch()
    expect(backups()).toHaveLength(2)
  })

  it('saves one at a time on a real disk, each save keeping the ones before', async () => {
    const notes = await launch()
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => notes.set('twitch', String(1_000 + i), `note ${i}`))
    )
    expect(results.every((result) => result.ok)).toBe(true)
    expect((await (await launch()).snapshot()).notes).toHaveLength(20)
    expect(readdirSync(dir)).toEqual(['user-notes.json'])
  })
})
