import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/model'
import { identityVerified } from '@renderer/components/UserActivityModal'
import { noteBlockedReason } from '@renderer/components/UserNoteEditor'

const TWITCH_ID = '123456789'

function line(backlog: boolean): ChatMessage {
  return {
    id: backlog ? 'old' : 'live',
    platform: 'twitch',
    channelId: 'twitch:c',
    timestamp: 1,
    author: {
      id: TWITCH_ID,
      name: 'someviewer',
      displayName: 'SomeViewer',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [],
    ...(backlog ? { backlog: true } : {})
  }
}

describe('noteBlockedReason', () => {
  const ok = {
    platform: 'twitch' as const,
    userId: TWITCH_ID,
    verified: true,
    notesStatus: 'ready' as const
  }

  it('allows editing a verified account once the notes are loaded', () => {
    expect(noteBlockedReason(ok)).toBeUndefined()
  })

  it('blocks a placeholder id, an unverified identity, and notes not (yet) loaded', () => {
    expect(noteBlockedReason({ ...ok, userId: 'Unknown' })).toContain('no account id')
    expect(noteBlockedReason({ ...ok, platform: 'youtube', userId: 'Some Name' })).toContain(
      'no account id'
    )
    expect(noteBlockedReason({ ...ok, verified: false })).toContain('third party')
    expect(noteBlockedReason({ ...ok, notesStatus: 'loading' })).toContain('Loading')
    expect(noteBlockedReason({ ...ok, notesStatus: 'failed' })).toContain('couldn’t be loaded')
  })
})

describe('identityVerified', () => {
  const author = { name: 'someviewer' }

  it('trusts a Twitch id once a live message from it arrived', () => {
    expect(identityVerified('twitch', author, [line(true), line(false)], undefined)).toBe(true)
  })

  it('does not trust a Twitch id seen only in third-party history', () => {
    expect(identityVerified('twitch', author, [line(true)], undefined)).toBe(false)
    expect(identityVerified('twitch', author, [line(true)], { handle: 'someoneelse' })).toBe(false)
  })

  it('trusts it when the profile looked up by that id carries the same login', () => {
    expect(identityVerified('twitch', author, [line(true)], { handle: 'SomeViewer' })).toBe(true)
  })

  it('trusts YouTube ids (first-party)', () => {
    expect(identityVerified('youtube', author, [line(true)], undefined)).toBe(true)
  })

  // A card opened without messages (from the chat stats) has nothing live to vouch for the id: it
  // needs the profile check like a history-only card (this used to be trusted).
  it('needs the profile check for a Twitch card opened without messages', () => {
    expect(identityVerified('twitch', author, [], undefined)).toBe(false)
    expect(identityVerified('twitch', author, [], { handle: 'someviewer' })).toBe(true)
  })

  it('does not let a live message under another login vouch for this one', () => {
    const renamed = { ...line(false), author: { ...line(false).author, name: 'othername' } }
    expect(identityVerified('twitch', author, [line(true), renamed], undefined)).toBe(false)
  })
})
