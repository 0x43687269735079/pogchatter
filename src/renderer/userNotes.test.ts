import { describe, expect, it } from 'vitest'
import type { ChatEvent, UserNote } from '@shared/model'
import { applyNoteEvents, mergeLoadedNotes, noteKey } from '@renderer/userNotes'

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
