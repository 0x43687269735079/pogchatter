import { describe, expect, it } from 'vitest'
import { donationFrom } from '@shared/donationFrom'
import { donationTotals } from '@shared/donationTotals'
import { messageLine } from '@main/chatLog/logLines'
import { buildEmoteImageUrl, type ChatMessage as TwitchChatMessage } from '@twurple/chat'
import type { ChatMessage } from '@shared/model'
import {
  decodeTwitchMenuToken,
  encodeTwitchMenuToken,
  normalizeTwitchAnnouncement,
  normalizeTwitchCommunitySub,
  normalizeTwitchMessage,
  normalizeTwitchNotice,
  normalizeTwitchSub,
  normalizeTwitchSubGift,
  twitchClearTarget
} from '@main/sources/twitch/normalize'

/** A minimal twurple ChatMessage covering the fields `normalizeTwitchMessage` reads. */
function ircMessage(
  author: { userId?: string; userName?: string } = {},
  tags: Map<string, string> = new Map()
): TwitchChatMessage {
  return {
    id: 'msg-1',
    date: new Date(1_700_000_000_000),
    emoteOffsets: new Map(),
    tags,
    bits: 0,
    isFirst: false,
    isHighlight: false,
    rewardId: null,
    isReply: false,
    parentMessageId: null,
    parentMessageText: null,
    parentMessageUserName: null,
    parentMessageUserDisplayName: null,
    threadMessageId: null,
    threadMessageUserId: null,
    userInfo: {
      userId: author.userId ?? 'u100',
      userName: author.userName ?? 'alice',
      displayName: 'Alice',
      color: undefined,
      badges: new Map(),
      isBroadcaster: false,
      isMod: false,
      isVip: false,
      isSubscriber: false,
      isFounder: false
    }
  } as unknown as TwitchChatMessage
}

describe('Twitch menu token', () => {
  it('round-trips the moderation context', () => {
    const token = encodeTwitchMenuToken({ messageId: 'm1', userId: 'u1', userLogin: 'alice' })
    expect(decodeTwitchMenuToken(token)).toEqual({
      messageId: 'm1',
      userId: 'u1',
      userLogin: 'alice'
    })
  })

  it('rejects a token that is not JSON', () => {
    expect(() => decodeTwitchMenuToken('not json')).toThrow('Malformed')
  })

  it('rejects a token missing the author fields', () => {
    expect(() => decodeTwitchMenuToken('{"messageId":"m1"}')).toThrow('Malformed')
  })
})

describe('normalizeTwitchMessage menu token', () => {
  it('carries the message id and author so the source can moderate it', () => {
    const message = normalizeTwitchMessage('twitch:somechannel', 'hi', ircMessage())
    expect(message.menuToken).toBeDefined()
    expect(decodeTwitchMenuToken(message.menuToken ?? '')).toEqual({
      messageId: 'msg-1',
      userId: 'u100',
      userLogin: 'alice'
    })
  })

  it("skips the logged-in user's own messages (nothing to moderate)", () => {
    const msg = ircMessage({ userId: 'u100' })
    const message = normalizeTwitchMessage('twitch:somechannel', 'hi', msg, { selfUserId: 'u100' })
    expect(message.menuToken).toBeUndefined()
  })
})

describe('normalizeTwitchMessage avatars', () => {
  it("attaches the avatar resolver's hit for the author's login", () => {
    const message = normalizeTwitchMessage('twitch:somechannel', 'hi', ircMessage(), {
      resolveAvatar: (login) => (login === 'alice' ? 'https://cdn/alice.png' : undefined)
    })
    expect(message.author.avatarUrl).toBe('https://cdn/alice.png')
  })

  it('leaves the author bare while the login is unresolved (and when logged out)', () => {
    const miss = normalizeTwitchMessage('twitch:somechannel', 'hi', ircMessage(), {
      resolveAvatar: () => undefined
    })
    expect(miss.author.avatarUrl).toBeUndefined()
    const loggedOut = normalizeTwitchMessage('twitch:somechannel', 'hi', ircMessage())
    expect(loggedOut.author.avatarUrl).toBeUndefined()
  })
})

describe('normalizeTwitchMessage highlights', () => {
  it('marks a cheer message with a bits highlight carrying the amount', () => {
    const msg = ircMessage()
    ;(msg as { bits: number }).bits = 250
    const message = normalizeTwitchMessage('twitch:somechannel', 'Cheer250 gg', msg)
    expect(message.highlight).toEqual({ kind: 'bits', amount: 250 })
    expect(message.fragments).toEqual([{ type: 'text', text: 'Cheer250 gg' }])
  })

  it('marks a first-time chatter, but bits win when both apply', () => {
    const first = ircMessage()
    ;(first as { isFirst: boolean }).isFirst = true
    expect(normalizeTwitchMessage('s', 'hi', first).highlight).toEqual({ kind: 'first_message' })
    ;(first as { bits: number }).bits = 1
    expect(normalizeTwitchMessage('s', 'hi', first).highlight).toEqual({ kind: 'bits', amount: 1 })
  })
})

describe('normalizeTwitchMessage reply threads', () => {
  // A reply carrying parent + thread-root tags, with the root distinct from the direct parent.
  function threadedReply(overrides: Record<string, unknown> = {}): TwitchChatMessage {
    const msg = ircMessage()
    Object.assign(msg, {
      isReply: true,
      parentMessageId: 'p1',
      parentMessageUserName: 'bob',
      parentMessageUserDisplayName: 'Bob',
      parentMessageText: 'hello',
      threadMessageId: 'root1',
      ...overrides
    })
    return msg
  }

  it('records the thread root id, with no author when the root is not the parent', () => {
    const message = normalizeTwitchMessage('s', 'reply', threadedReply())
    expect(message.reply).toEqual({
      parentId: 'p1',
      parentAuthor: 'Bob',
      parentText: 'hello',
      threadId: 'root1'
    })
    expect(message.reply?.threadAuthor).toBeUndefined()
  })

  it('carries the thread author when the parent is itself the root', () => {
    const message = normalizeTwitchMessage(
      's',
      'reply',
      threadedReply({ parentMessageId: 'root1' })
    )
    expect(message.reply?.threadId).toBe('root1')
    expect(message.reply?.threadAuthor).toBe('Bob')
  })
})

describe('normalizeTwitchMessage channel points', () => {
  it('marks a channel-points "Highlight My Message" message', () => {
    const msg = ircMessage()
    ;(msg as { isHighlight: boolean }).isHighlight = true
    const message = normalizeTwitchMessage('s', 'look at me', msg)
    expect(message.highlighted).toBe(true)
    expect(message.reward).toBeUndefined()
  })

  it('tags a custom-reward message with the reward id, with no name when unresolved', () => {
    const msg = ircMessage()
    ;(msg as { rewardId: string | null }).rewardId = 'reward-uuid'
    const message = normalizeTwitchMessage('s', 'redeemed text', msg)
    expect(message.reward).toEqual({ id: 'reward-uuid' })
    expect(message.reward?.name).toBeUndefined()
  })

  it('fills the reward name when the resolver knows the reward', () => {
    const msg = ircMessage()
    ;(msg as { rewardId: string | null }).rewardId = 'reward-uuid'
    const message = normalizeTwitchMessage('s', 'redeemed text', msg, {
      resolveReward: (id) => (id === 'reward-uuid' ? 'Hydrate!' : undefined)
    })
    expect(message.reward).toEqual({ id: 'reward-uuid', name: 'Hydrate!' })
  })

  it('leaves an ordinary message free of channel-points marks', () => {
    const message = normalizeTwitchMessage('s', 'hi', ircMessage())
    expect(message.highlighted).toBeUndefined()
    expect(message.reward).toBeUndefined()
  })
})

describe('normalizeTwitchSubGift moderation context', () => {
  const subInfo = {
    userId: 'id-rec',
    displayName: 'Rec',
    plan: '9999',
    planName: 'Custom',
    isPrime: false,
    months: 1,
    giftDuration: 1
  }

  it('targets the gifter (the notice author) and tolerates unknown plans', () => {
    const msg = ircMessage({ userId: 'id-gifter', userName: 'gifter' })
    const message = normalizeTwitchSubGift('s', subInfo, msg)
    expect(message.highlight?.headerText).toBe('gifted a sub to Rec')
    expect(message.highlight?.tier).toBeUndefined()
    // noDelete: Helix cannot delete USERNOTICEs, so the card must not offer remove.
    expect(decodeTwitchMenuToken(message.menuToken ?? '')).toMatchObject({
      userId: 'id-gifter',
      noDelete: true
    })
  })

  it('skips the menu token when the logged-in user is the gifter', () => {
    const msg = ircMessage({ userId: 'id-gifter' })
    const message = normalizeTwitchSubGift('s', subInfo, msg, { selfUserId: 'id-gifter' })
    expect(message.menuToken).toBeUndefined()
  })

  it('renders anonymous gifts as "Anonymous" with no moderation menu', () => {
    const msg = ircMessage({ userId: 'id-anon', userName: 'ananonymousgifter' })
    const message = normalizeTwitchSubGift('s', subInfo, msg)
    expect(message.author.displayName).toBe('Anonymous')
    expect(message.menuToken).toBeUndefined()
  })
})

describe("Twitch's anonymous service accounts", () => {
  it('labels an anonymous cheer and offers no moderation menu', () => {
    // Anonymous cheers arrive as an ordinary PRIVMSG from Twitch's shared AnAnonymousCheerer
    // account — banning it would moderate no one and block the channel's future anonymous cheers.
    const msg = ircMessage({ userId: 'id-anon-cheer', userName: 'ananonymouscheerer' })
    ;(msg as { bits: number }).bits = 500
    const message = normalizeTwitchMessage('s', 'Cheer500', msg)
    expect(message.highlight).toEqual({ kind: 'bits', amount: 500 })
    expect(message.author.displayName).toBe('Anonymous')
    expect(message.menuToken).toBeUndefined()
  })

  it('labels an anonymous community gift while keeping its batch count', () => {
    const msg = ircMessage({ userId: 'id-anon-gift', userName: 'ananonymousgifter' })
    const message = normalizeTwitchCommunitySub('s', { count: 5, plan: '1000' }, msg)
    expect(message.highlight).toMatchObject({ kind: 'membership_gift', count: 5 })
    expect(message.author.displayName).toBe('Anonymous')
    expect(message.menuToken).toBeUndefined()
  })

  it('still moderates (and names) an ordinary cheerer', () => {
    const msg = ircMessage()
    ;(msg as { bits: number }).bits = 500
    const message = normalizeTwitchMessage('s', 'Cheer500', msg)
    expect(message.author.displayName).toBe('Alice')
    expect(message.menuToken).toBeDefined()
  })
})

describe('normalizeTwitchSub gifted-sub renewals', () => {
  const subInfo = {
    userId: 'u100',
    displayName: 'Alice',
    plan: '1000',
    planName: 'T1',
    isPrime: false,
    months: 6
  }

  it('marks a month of a multi-month gifted sub as not a purchase', () => {
    // The gifter's purchase was already announced (and counted) when they bought the gift.
    const message = normalizeTwitchSub(
      's',
      { ...subInfo, originalGiftInfo: { anonymous: true, duration: 6, redeemedMonth: 2 } },
      ircMessage(),
      'resub'
    )
    expect(message.highlight?.notAPurchase).toBe(true)
  })

  it('leaves a self-paid resub countable', () => {
    const message = normalizeTwitchSub('s', subInfo, ircMessage(), 'resub')
    expect(message.highlight?.notAPurchase).toBeUndefined()
  })
})

describe('sub and resub donation counting', () => {
  const subInfo = {
    userId: 'u100',
    displayName: 'Alice',
    plan: '1000',
    planName: 'T1',
    isPrime: false,
    months: 24
  }

  it('counts a long-tenured resub as one sub and keeps the tenure for display', () => {
    const message = normalizeTwitchSub('s', subInfo, ircMessage(), 'resub')
    expect(message.highlight?.months).toBe(24)
    expect(message.highlight?.count).toBeUndefined()
    expect(donationFrom(message, 's', 'sk')?.value).toEqual({ unit: 'count', count: 1 })
  })

  it('counts a fresh sub and a resub the same', () => {
    const fresh = normalizeTwitchSub('s', { ...subInfo, months: 1 }, ircMessage(), 'sub')
    const resub = normalizeTwitchSub('s', subInfo, ircMessage(), 'resub')
    const totals = donationTotals(
      [fresh, { ...resub, id: 'msg-2' }].flatMap((m) => donationFrom(m, 's', 'sk') ?? []),
      undefined,
      'GBP',
      0
    )
    expect(totals.twitch.subscription?.count).toBe(2)
  })
})

describe('normalizeTwitchNotice', () => {
  it('renders a system line carrying the description while keeping the author for the log', () => {
    const msg = ircMessage({ userId: 'u-raider', userName: 'raider' })
    const message = normalizeTwitchNotice('s', msg, 'Raider is raiding with 50 viewers')
    expect(message.system).toBe(true)
    expect(message.fragments).toEqual([{ type: 'text', text: 'Raider is raiding with 50 viewers' }])
    expect(message.author.name).toBe('raider')
  })
})

describe('Twitch removal time', () => {
  // Twurple 8.1.4 hands CLEARCHAT (ban, timeout, chat clear) and CLEARMSG lines over with their
  // IRC tags (`msg.tags`); both carry `tmi-sent-ts` as Twitch documents them.
  const SENT = 1_781_000_000_000
  const tagged = (tag: string | undefined): Map<string, string> =>
    new Map<string, string>(tag === undefined ? [] : [['tmi-sent-ts', tag]])

  it.each([
    ['a ban or timeout', { userId: '200000001' }],
    ['one message', { messageId: 'dbb10be8-581e-4f22-ba12-2001e088529d' }],
    ['the whole chat', {}]
  ])('carries the time Twitch sent a removal of %s', (_, target) => {
    expect(twitchClearTarget(target, tagged(String(SENT)))).toEqual({ ...target, sentAt: SENT })
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['not a number', 'soon'],
    ['zero', '0'],
    ['negative', '-5'],
    ['infinite', 'Infinity'],
    ['beyond the largest date', '9000000000000000']
  ])('carries no time for a removal with tmi-sent-ts %s', (_, tag) => {
    const target = { userId: '200000001' }
    expect(twitchClearTarget(target, tagged(tag))).toEqual({ userId: '200000001' })
  })

  it('leaves the target it was given unchanged', () => {
    const target = { userId: '200000001' }
    twitchClearTarget(target, tagged(String(SENT)))
    expect(target).toEqual({ userId: '200000001' })
  })
})

describe('Twitch platform timestamp mark', () => {
  // Twurple 8.1.4 builds `date` from the `tmi-sent-ts` tag alone (`new Date(Number(tag))`), so a
  // line as Twitch sends it has both, and one without the tag has an invalid date.
  const SENT = 1_781_000_000_000
  function sentAt(tag: string | undefined): TwitchChatMessage {
    const tags = new Map<string, string>(tag === undefined ? [] : [['tmi-sent-ts', tag]])
    const msg = ircMessage({}, tags) as unknown as { date: Date }
    msg.date = new Date(Number(tag))
    return msg as unknown as TwitchChatMessage
  }
  const subInfo = { plan: '1000', planName: 'Tier 1', isPrime: false, months: 1 }

  it('marks a chat message whose tmi-sent-ts tag is a usable time', () => {
    const message = normalizeTwitchMessage('s', 'hi', sentAt(String(SENT)))
    expect(message.timestamp).toBe(SENT)
    expect(message.platformTimestamp).toBe(true)
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['not a number', 'soon'],
    ['zero', '0'],
    ['negative', '-5'],
    ['infinite', 'Infinity'],
    // Finite, but past the largest time a Date can hold (8.64e15 ms): the built time is NaN.
    ['beyond the largest date', '9000000000000000']
  ])('leaves a chat message with tmi-sent-ts %s unmarked', (_, tag) => {
    expect(normalizeTwitchMessage('s', 'hi', sentAt(tag))).not.toHaveProperty('platformTimestamp')
  })

  it('marks every kind of USERNOTICE line the same way', () => {
    const build = (msg: TwitchChatMessage): ChatMessage[] => [
      normalizeTwitchNotice('s', msg, 'A raid'),
      normalizeTwitchAnnouncement('s', 'hello chat', msg),
      normalizeTwitchSub('s', subInfo as never, msg, 'sub'),
      normalizeTwitchSubGift('s', { ...subInfo, displayName: 'Rec' } as never, msg),
      normalizeTwitchCommunitySub('s', { plan: '1000', count: 5 } as never, msg)
    ]
    const marked = build(sentAt(String(SENT))).map((m) => m.platformTimestamp)
    expect(marked).toEqual([true, true, true, true, true])
    for (const message of build(sentAt(undefined))) {
      expect(message).not.toHaveProperty('platformTimestamp')
    }
  })
})

describe('normalizeTwitchAnnouncement', () => {
  it('prefixes the announcer name and tokenizes the announcement body', () => {
    const message = normalizeTwitchAnnouncement('s', 'hello chat', ircMessage({ userName: 'mod' }))
    expect(message.system).toBe(true)
    expect(message.fragments[0]).toEqual({ type: 'text', text: '📣 Alice: ' })
    expect(message.fragments[1]).toEqual({ type: 'text', text: 'hello chat' })
  })
})

describe('normalizeTwitchMessage cheermotes', () => {
  // Names are lowercased — twurple's parser matches against (and reports back) lowercase names.
  const cheermotes = {
    names: () => ['cheer'],
    resolve: (name: string, bits: number) =>
      name === 'cheer' && bits >= 100
        ? { url: 'https://cdn/cheer100.gif', animated: true }
        : undefined
  }

  it('renders a cheer as its tier image followed by the amount', () => {
    const msg = ircMessage()
    ;(msg as { bits: number }).bits = 100
    const message = normalizeTwitchMessage('s', 'Cheer100 gg', msg, { cheermotes })
    expect(message.fragments).toEqual([
      {
        type: 'emote',
        code: 'Cheer100',
        url: 'https://cdn/cheer100.gif',
        provider: 'twitch',
        animated: true
      },
      // verbatim: the amount must survive the third-party emote pass untouched.
      { type: 'text', text: '100', verbatim: true },
      { type: 'text', text: ' gg' }
    ])
    expect(message.highlight).toEqual({ kind: 'bits', amount: 100 })
  })

  it('keeps the cheer as text when no art is known for its tier', () => {
    const msg = ircMessage()
    ;(msg as { bits: number }).bits = 50
    const message = normalizeTwitchMessage('s', 'Cheer50 hi', msg, { cheermotes })
    expect(message.fragments).toEqual([
      { type: 'text', text: 'Cheer50', verbatim: true },
      { type: 'text', text: ' hi' }
    ])
  })

  it('flattens a cheer to its typed text once, in the log and the donation', () => {
    const withArt = ircMessage()
    ;(withArt as { bits: number }).bits = 100
    const art = normalizeTwitchMessage('s', 'Cheer100 gg', withArt, { cheermotes })
    expect(messageLine(art).m).toBe('Cheer100 gg')
    expect(donationFrom(art, 's', 'sk')?.text).toBe('Cheer100 gg')
    const noArt = ircMessage()
    ;(noArt as { bits: number }).bits = 50
    const plain = normalizeTwitchMessage('s', 'Cheer50 hi', noArt, { cheermotes })
    expect(messageLine(plain).m).toBe('Cheer50 hi')
    expect(donationFrom(plain, 's', 'sk')?.text).toBe('Cheer50 hi')
  })

  it('never cheer-parses a message that carries no bits', () => {
    const message = normalizeTwitchMessage('s', 'Cheer100 hi', ircMessage(), { cheermotes })
    expect(message.fragments).toEqual([{ type: 'text', text: 'Cheer100 hi' }])
  })
})

describe('normalizeTwitchMessage gifs tag', () => {
  it("splices Twitch's documented GIF example into a single GIF fragment", () => {
    const text = '[Y A Y Yes GIF by Djemilah Birnie]'
    const url =
      'https://media4.giphy.com/media/joSNxeswxuc74Juo8X/giphy.gif?cid=abc&ep=v1_gifs_trending&rid=giphy.gif&ct=g'
    const tags = new Map([['gifs', `0-33|joSNxeswxuc74Juo8X|${url}`]])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([{ type: 'gif', text, url, id: 'joSNxeswxuc74Juo8X' }])
  })

  it('positions the GIF by code points, so an emoji before it does not shift the range', () => {
    // A supplementary-plane character is two UTF-16 units but one code point; the tag counts the
    // latter (like the emotes tag), and so must the splice.
    const placeholder = '[Y A Y Yes GIF by X]'
    const text = `🙂 ${placeholder}`
    const start = 2
    const end = start + [...placeholder].length - 1
    const tags = new Map([
      ['gifs', `${start}-${end}|abc|https://media1.giphy.com/media/x/giphy.gif`]
    ])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([
      { type: 'text', text: '🙂 ' },
      {
        type: 'gif',
        text: placeholder,
        url: 'https://media1.giphy.com/media/x/giphy.gif',
        id: 'abc'
      }
    ])
  })

  it('refuses a GIF hosted anywhere but GIPHY, or carrying credentials', () => {
    // The recent-messages backlog is a third party's replay of chat; a forged tag there must not
    // make every viewer fetch an attacker's URL.
    for (const url of [
      'https://tracker.example/pixel.gif',
      'https://giphy.com.evil.example/x.gif',
      'https://user:pw@media1.giphy.com/media/x/giphy.gif',
      'http://media1.giphy.com/media/x/giphy.gif'
    ]) {
      const text = 'gif'
      const tags = new Map([['gifs', `0-2|abc|${url}`]])
      const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
      expect(message.fragments, url).toEqual([{ type: 'text', text }])
    }
  })

  it('leaves the text unchanged when the range is not numeric', () => {
    const text = 'hello world'
    const tags = new Map([['gifs', 'abc|x|https://a']])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([{ type: 'text', text }])
  })

  it('drops a non-https GIF url, leaving the text unchanged', () => {
    const text = 'hello'
    const tags = new Map([['gifs', '0-3|x|http://a']])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([{ type: 'text', text }])
  })

  it('keeps the full URL when it contains pipes', () => {
    const text = 'gif here'
    const url = 'https://media1.giphy.com/media/x/giphy.gif?a=1|b=2'
    const tags = new Map([['gifs', `0-2|abc|${url}`]])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([
      { type: 'gif', text: 'gif', url, id: 'abc' },
      { type: 'text', text: ' here' }
    ])
  })

  it('keeps a preceding emote fragment alongside the GIF', () => {
    const text = 'Kappa hello'
    const tags = new Map([['gifs', '6-10|abc|https://media2.giphy.com/media/g/giphy.gif']])
    const msg = ircMessage({}, tags)
    ;(msg as { emoteOffsets: Map<string, string[]> }).emoteOffsets = new Map([['e1', ['0-4']]])
    const message = normalizeTwitchMessage('s', text, msg)
    expect(message.fragments).toEqual([
      {
        type: 'emote',
        code: 'Kappa',
        url: buildEmoteImageUrl('e1', { size: '2.0', backgroundType: 'dark' }),
        provider: 'twitch'
      },
      { type: 'text', text: ' ' },
      { type: 'gif', text: 'hello', url: 'https://media2.giphy.com/media/g/giphy.gif', id: 'abc' }
    ])
  })

  it('ignores an entry whose range runs past the end of the text', () => {
    const text = 'hi'
    const tags = new Map([['gifs', '0-5|abc|https://media2.giphy.com/media/g/giphy.gif']])
    const message = normalizeTwitchMessage('s', text, ircMessage({}, tags))
    expect(message.fragments).toEqual([{ type: 'text', text }])
  })

  it('leaves a message with no gifs tag unchanged', () => {
    const message = normalizeTwitchMessage('s', 'plain text', ircMessage())
    expect(message.fragments).toEqual([{ type: 'text', text: 'plain text' }])
  })
})

describe('normalizeTwitchMessage staff role', () => {
  /** A message whose author has the given `user-type` tag value and badge sets. */
  function fromUser(userType: string | undefined, badges: string[] = []): TwitchChatMessage {
    const message = ircMessage()
    const userInfo = (message as unknown as { userInfo: Record<string, unknown> }).userInfo
    userInfo['userType'] = userType
    userInfo['badges'] = new Map(badges.map((badge) => [badge, '1']))
    return message
  }

  it('marks Twitch staff, admins and global moderators by user type or badge', () => {
    for (const type of ['staff', 'admin', 'global_mod']) {
      expect(normalizeTwitchMessage('twitch:c', 'hi', fromUser(type)).author.roles.staff).toBe(true)
      expect(
        normalizeTwitchMessage('twitch:c', 'hi', fromUser(undefined, [type])).author.roles.staff
      ).toBe(true)
    }
  })

  it('leaves the role out for everyone else, a channel moderator included', () => {
    for (const message of [fromUser(undefined), fromUser('mod', ['moderator', 'vip'])]) {
      expect(normalizeTwitchMessage('twitch:c', 'hi', message).author.roles).not.toHaveProperty(
        'staff'
      )
    }
  })
})
