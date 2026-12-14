import { describe, expect, it } from 'vitest'
import type { ChatMessage, Highlight } from '@shared/model'
import { isAccountId } from '@shared/accountId'
import {
  authorNameKey,
  canonicalAuthorId,
  canReplyToMessage,
  identityProblem,
  isYouTubeMembershipCard,
  LiveMessageIds,
  verifyAuthorIdentity
} from '@shared/identity'

const TWITCH_ID = '123456789'
const YOUTUBE_ID = 'UCviewer000000000000001a'

function line(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'live',
    platform: 'twitch',
    channelId: 'twitch:somechannel',
    timestamp: 1,
    author: {
      id: TWITCH_ID,
      name: 'someviewer',
      displayName: 'SomeViewer',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [],
    ...over
  }
}

const backlogLine = (over: Partial<ChatMessage> = {}): ChatMessage =>
  line({ id: 'old', backlog: true, ...over })

describe('author keys', () => {
  it('a name key never has an account id’s format, even for a name shaped like one', () => {
    for (const name of ['Some Viewer', YOUTUBE_ID, TWITCH_ID, '']) {
      expect(isAccountId('youtube', authorNameKey(name))).toBe(false)
      expect(isAccountId('twitch', authorNameKey(name))).toBe(false)
    }
  })

  it('turns a bare YouTube name stored by an earlier build into its name key', () => {
    expect(canonicalAuthorId('youtube', 'SomeViewer')).toBe('name:SomeViewer')
    expect(canonicalAuthorId('youtube', '@some viewer')).toBe('name:@some viewer')
    // A Twitch-shaped number is no YouTube account.
    expect(canonicalAuthorId('youtube', TWITCH_ID)).toBe(`name:${TWITCH_ID}`)
  })

  it('leaves account ids, name keys, an empty id and every Twitch id alone', () => {
    expect(canonicalAuthorId('youtube', YOUTUBE_ID)).toBe(YOUTUBE_ID)
    expect(canonicalAuthorId('youtube', 'name:Some Viewer')).toBe('name:Some Viewer')
    expect(canonicalAuthorId('youtube', '')).toBe('')
    expect(canonicalAuthorId('twitch', 'somelogin')).toBe('somelogin')
    expect(canonicalAuthorId('twitch', TWITCH_ID)).toBe(TWITCH_ID)
  })

  it('is stable when applied twice', () => {
    for (const id of ['SomeViewer', 'name:x', YOUTUBE_ID, '']) {
      const once = canonicalAuthorId('youtube', id)
      expect(canonicalAuthorId('youtube', once)).toBe(once)
    }
  })
})

describe('isYouTubeMembershipCard', () => {
  const card = (platform: 'youtube' | 'twitch', kind?: Highlight['kind']): ChatMessage =>
    line({ platform, ...(kind !== undefined ? { highlight: { kind } } : {}) })

  it('is a YouTube membership or gifted-membership card', () => {
    expect(isYouTubeMembershipCard(card('youtube', 'membership'))).toBe(true)
    expect(isYouTubeMembershipCard(card('youtube', 'membership_gift'))).toBe(true)
  })

  it('is no other YouTube line and no Twitch card', () => {
    expect(isYouTubeMembershipCard(card('youtube'))).toBe(false)
    expect(isYouTubeMembershipCard(card('youtube', 'superchat'))).toBe(false)
    expect(isYouTubeMembershipCard(card('youtube', 'first_message'))).toBe(false)
    expect(isYouTubeMembershipCard(card('twitch', 'membership_gift'))).toBe(false)
    expect(isYouTubeMembershipCard(card('twitch', 'subscription'))).toBe(false)
  })
})

describe('verifyAuthorIdentity', () => {
  const author = { id: TWITCH_ID, name: 'someviewer' }
  const unverified = (reason: string): unknown => ({ verified: false, reason })

  it('trusts a Twitch id once a live message from it arrived under the same login', () => {
    expect(verifyAuthorIdentity('twitch', author, [backlogLine(), line()], undefined)).toEqual({
      verified: true
    })
  })

  it('says history-only for a Twitch id seen only in third-party history', () => {
    expect(verifyAuthorIdentity('twitch', author, [backlogLine()], undefined)).toEqual(
      unverified('backlog-only')
    )
    expect(
      verifyAuthorIdentity('twitch', author, [backlogLine()], { handle: 'someoneelse' })
    ).toEqual(unverified('backlog-only'))
  })

  it('trusts it when the profile looked up by that id carries the same login', () => {
    expect(
      verifyAuthorIdentity('twitch', author, [backlogLine()], { handle: 'SomeViewer' })
    ).toEqual({ verified: true })
  })

  it('needs the profile for a Twitch card opened without messages', () => {
    expect(verifyAuthorIdentity('twitch', author, [], undefined)).toEqual(
      unverified('unconfirmed-account')
    )
    expect(verifyAuthorIdentity('twitch', author, [], {})).toEqual(
      unverified('unconfirmed-account')
    )
    expect(verifyAuthorIdentity('twitch', author, [], { handle: 'someviewer' })).toEqual({
      verified: true
    })
  })

  it('does not let a live message under another login vouch for this one', () => {
    const renamed = line({ author: { ...line().author, name: 'othername' } })
    expect(verifyAuthorIdentity('twitch', author, [backlogLine(), renamed], undefined)).toEqual(
      unverified('unconfirmed-account')
    )
  })

  it('does not let another account’s live message with the same login vouch for this id', () => {
    const other = line({ author: { ...line().author, id: '987654321' } })
    expect(verifyAuthorIdentity('twitch', author, [backlogLine(), other], undefined)).toEqual(
      unverified('backlog-only')
    )
  })

  it('refuses anything that is not an account id, on either platform, before all else', () => {
    const live = [line()]
    const profile = { handle: 'someviewer' }
    for (const id of ['someviewer', 'name:Some Viewer', 'Unknown', '']) {
      const named = { id, name: 'someviewer' }
      expect(verifyAuthorIdentity('twitch', named, live, profile)).toEqual(
        unverified('no-account-id')
      )
      expect(verifyAuthorIdentity('youtube', named, live, profile)).toEqual(
        unverified('no-account-id')
      )
    }
  })

  it('trusts a YouTube channel id as it is: YouTube itself supplied it', () => {
    const youtube = { id: YOUTUBE_ID, name: '@someviewer' }
    expect(verifyAuthorIdentity('youtube', youtube, [], undefined)).toEqual({ verified: true })
  })

  it('has wording for each reason and none for a verified identity', () => {
    expect(identityProblem({ verified: true })).toBeUndefined()
    expect(identityProblem({ verified: false, reason: 'backlog-only' })).toBe(
      'Seen only in chat history from a third party — wait for a live message'
    )
    expect(identityProblem({ verified: false, reason: 'unconfirmed-account' })).toBe(
      'This account’s name couldn’t be confirmed — open the profile or wait for a live message'
    )
    expect(identityProblem({ verified: false, reason: 'no-account-id' })).toBe(
      'This chatter has no account id'
    )
  })
})

describe('canReplyToMessage', () => {
  const none: ReadonlySet<string> = new Set()

  it('offers an ordinary live line on either platform', () => {
    expect(canReplyToMessage(line(), none)).toBe(true)
    expect(canReplyToMessage(line({ platform: 'youtube' }), none)).toBe(true)
  })

  it('never offers a system line, our own echo or a removed line', () => {
    for (const platform of ['twitch', 'youtube'] as const) {
      expect(canReplyToMessage(line({ platform, system: true }), none)).toBe(false)
      expect(canReplyToMessage(line({ platform, self: true }), none)).toBe(false)
      expect(canReplyToMessage(line({ platform, deleted: true }), none)).toBe(false)
    }
  })

  it('never offers a Twitch sub or gift card, but does a cheer or a first message', () => {
    const twitchCard = (kind: Highlight['kind']): ChatMessage => line({ highlight: { kind } })
    expect(canReplyToMessage(twitchCard('subscription'), none)).toBe(false)
    expect(canReplyToMessage(twitchCard('membership_gift'), none)).toBe(false)
    expect(canReplyToMessage(twitchCard('bits'), none)).toBe(true)
    expect(canReplyToMessage(twitchCard('first_message'), none)).toBe(true)
  })

  it('offers a YouTube membership card: a reply there is a mention, not a parent id', () => {
    const card = line({ platform: 'youtube', highlight: { kind: 'membership' } })
    expect(canReplyToMessage(card, none)).toBe(true)
  })

  it('offers a Twitch history row only when its id also arrived live', () => {
    expect(canReplyToMessage(backlogLine(), none)).toBe(false)
    expect(canReplyToMessage(backlogLine(), new Set(['other']))).toBe(false)
    expect(canReplyToMessage(backlogLine(), new Set(['old']))).toBe(true)
  })

  it('a live id does not bring back a removed or self row', () => {
    const live = new Set(['old'])
    expect(canReplyToMessage(backlogLine({ deleted: true }), live)).toBe(false)
    expect(canReplyToMessage(backlogLine({ self: true }), live)).toBe(false)
  })
})

describe('LiveMessageIds', () => {
  it('remembers what was added and nothing else', () => {
    const ids = new LiveMessageIds()
    ids.add('a')
    expect(ids.has('a')).toBe(true)
    expect(ids.has('b')).toBe(false)
  })

  it('forgets the id added first once it holds more than its capacity', () => {
    const ids = new LiveMessageIds(3)
    for (const id of ['a', 'b', 'c', 'd']) {
      ids.add(id)
    }
    expect(['a', 'b', 'c', 'd'].map((id) => ids.has(id))).toEqual([false, true, true, true])
  })

  it('adding a known id again neither grows it nor renews the id’s place', () => {
    const ids = new LiveMessageIds(2)
    ids.add('a')
    ids.add('b')
    ids.add('a')
    expect(ids.has('a') && ids.has('b')).toBe(true)
    ids.add('c')
    expect(['a', 'b', 'c'].map((id) => ids.has(id))).toEqual([false, true, true])
  })

  it('can serve as the live ids a history row is checked against', () => {
    const ids = new LiveMessageIds()
    expect(canReplyToMessage(backlogLine(), ids)).toBe(false)
    ids.add('old')
    expect(canReplyToMessage(backlogLine(), ids)).toBe(true)
  })
})
