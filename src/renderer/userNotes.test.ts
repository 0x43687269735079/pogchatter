import { describe, expect, it } from 'vitest'
import type { ChatEvent, UserNote, UserNotesLoad } from '@shared/model'
import {
  applyNoteEvents,
  mergeLoadedNotes,
  noteKey,
  NotesLoader,
  type NotesView
} from '@renderer/userNotes'

const A: UserNote = { platform: 'twitch', userId: '111', text: 'first', updatedAt: 1 }
const B: UserNote = {
  platform: 'youtube',
  userId: 'UCbbbbbbbbbbbbbbbbbbbbbb',
  text: 'b',
  updatedAt: 1
}

function saved(note: UserNote): ChatEvent {
  return { kind: 'userNote', platform: note.platform, userId: note.userId, note }
}

describe('applyNoteEvents', () => {
  it('keeps the same map when a batch has no note events', () => {
    const prev = new Map([[noteKey('twitch', '111'), A]])
    const batch: ChatEvent[] = [{ kind: 'donationsRead', ids: ['x'], read: true }]
    expect(applyNoteEvents(prev, batch)).toBe(prev)
  })

  it('adds, replaces and deletes by account, recording the keys it touched', () => {
    const touched = new Set<string>()
    const edited = { ...A, text: 'edited', updatedAt: 2 }
    const next = applyNoteEvents(
      new Map(),
      [
        saved(A),
        saved(B),
        saved(edited),
        { kind: 'userNote', platform: 'youtube', userId: B.userId, note: undefined }
      ],
      touched
    )
    expect([...next.values()]).toEqual([edited])
    expect(touched).toEqual(new Set([noteKey('twitch', '111'), noteKey('youtube', B.userId)]))
  })
})

describe('mergeLoadedNotes', () => {
  it('takes the loaded notes when nothing changed meanwhile', () => {
    expect([...mergeLoadedNotes(new Map(), [A, B], new Set()).values()]).toEqual([A, B])
  })

  it('keeps a note saved or deleted after the load was asked for', () => {
    const newer = { ...A, text: 'newer', updatedAt: 9 }
    const current = new Map([[noteKey('twitch', '111'), newer]])
    const touched = new Set([noteKey('twitch', '111'), noteKey('youtube', B.userId)])
    // B was deleted by an event (touched, absent from current): the stale load must not revive it.
    expect([...mergeLoadedNotes(current, [A, B], touched).values()]).toEqual([newer])
  })
})

/** A stand-in for main: each request stays open until the test answers it. */
class FakeMain {
  readonly requests: {
    resolve: (loaded: UserNotesLoad) => void
    reject: (error: Error) => void
  }[] = []

  readonly fetch = (): Promise<UserNotesLoad> =>
    new Promise((resolve, reject) => {
      this.requests.push({ resolve, reject })
    })

  async answer(index: number, loaded: UserNotesLoad): Promise<void> {
    this.requests[index]?.resolve(loaded)
    await Promise.resolve()
  }

  async fail(index: number): Promise<void> {
    this.requests[index]?.reject(new Error('Notes are not available yet'))
    await Promise.resolve()
  }
}

function loader(main: FakeMain): { notes: NotesLoader; views: NotesView[] } {
  const views: NotesView[] = []
  const notes = new NotesLoader(main.fetch, (view) => {
    views.push(view)
  })
  return { notes, views }
}

function shown(notes: NotesLoader): { status: string; texts: string[]; problem?: string } {
  const view = notes.view()
  return {
    status: view.status,
    texts: [...view.notes.values()].map((note) => note.text),
    ...(view.problem !== undefined ? { problem: view.problem } : {})
  }
}

describe('NotesLoader', () => {
  it('is loading until main answers, then shows the notes', async () => {
    const main = new FakeMain()
    const { notes, views } = loader(main)
    expect(shown(notes)).toEqual({ status: 'loading', texts: [] })
    notes.load()
    expect(shown(notes)).toEqual({ status: 'loading', texts: [] })
    await main.answer(0, { status: 'ready', notes: [A, B] })
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['first', 'b'] })
    expect(views.at(-1)).toBe(notes.view())
  })

  it('carries main’s problem for a warned or blocked load, and none for a clean one', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    await main.answer(0, { status: 'blocked', notes: [], problem: 'unreadable' })
    expect(shown(notes)).toEqual({ status: 'blocked', texts: [], problem: 'unreadable' })
    notes.load()
    expect(shown(notes)).toEqual({ status: 'loading', texts: [] })
    await main.answer(1, { status: 'warned', notes: [A], problem: 'copied', backupName: 'x' })
    expect(shown(notes)).toEqual({ status: 'warned', texts: ['first'], problem: 'copied' })
    notes.load()
    await main.answer(2, { status: 'ready', notes: [A] })
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['first'] })
  })

  it('sends one request however often it is asked while that request is out', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    notes.load()
    notes.retryIfUnavailable()
    notes.load()
    expect(main.requests).toHaveLength(1)
    await main.answer(0, { status: 'ready', notes: [A] })
    expect(shown(notes).status).toBe('ready')
  })

  it('keeps what an event changed while any request was out, not only the first', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    const newer = { ...A, text: 'newer', updatedAt: 9 }
    for (const request of [0, 1]) {
      notes.load()
      notes.applyEvents([
        saved(newer),
        { kind: 'userNote', platform: 'youtube', userId: B.userId, note: undefined }
      ])
      // Main answered from before those events: its copy of A is old and B is still there.
      await main.answer(request, { status: 'ready', notes: [A, B] })
      expect(shown(notes)).toEqual({ status: 'ready', texts: ['newer'] })
      // The next request starts clean: an answer after it shows main's notes again.
      notes.applyEvents([saved(A), saved(B)])
    }
  })

  it('takes main’s answer for notes no event touched during the request', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    await main.answer(0, { status: 'ready', notes: [A, B] })
    notes.applyEvents([saved({ ...A, text: 'edited before the next request' })])
    notes.load()
    await main.answer(1, { status: 'ready', notes: [B] })
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['b'] })
  })

  it('fails when the request fails, and asks again only when told to', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    await main.fail(0)
    expect(shown(notes)).toEqual({ status: 'failed', texts: [] })
    // Events and time passing send nothing.
    notes.applyEvents([saved(A)])
    await Promise.resolve()
    expect(main.requests).toHaveLength(1)
    notes.retryIfUnavailable()
    expect(main.requests).toHaveLength(2)
    expect(shown(notes).status).toBe('loading')
    await main.answer(1, { status: 'ready', notes: [B] })
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['b'] })
  })

  it('asks again from blocked and picks up a file that was fixed', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    await main.answer(0, { status: 'blocked', notes: [], problem: 'unreadable' })
    notes.retryIfUnavailable()
    expect(main.requests).toHaveLength(2)
    await main.answer(1, { status: 'ready', notes: [A] })
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['first'] })
  })

  it('does not ask again on a card opening while notes are usable or on their way', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    notes.retryIfUnavailable()
    await main.answer(0, { status: 'warned', notes: [A], problem: 'copied', backupName: 'x' })
    notes.retryIfUnavailable()
    expect(main.requests).toHaveLength(1)
  })

  it('keeps loaded notes usable when a later request fails', async () => {
    const main = new FakeMain()
    const { notes } = loader(main)
    notes.load()
    await main.answer(0, { status: 'ready', notes: [A] })
    notes.load()
    expect(shown(notes).status).toBe('ready')
    await main.fail(1)
    expect(shown(notes)).toEqual({ status: 'ready', texts: ['first'] })
  })

  it('reports a change only when a batch changed a note', () => {
    const main = new FakeMain()
    const { notes, views } = loader(main)
    notes.applyEvents([{ kind: 'donationsRead', ids: ['x'], read: true }])
    expect(views).toEqual([])
    notes.applyEvents([saved(A)])
    expect(views).toHaveLength(1)
    expect(shown(notes)).toEqual({ status: 'loading', texts: ['first'] })
  })
})
