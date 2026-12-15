import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, MonitoredUser } from '@shared/model'
import type { EmoteEngine } from '@main/emotes/EmoteEngine'
import type { TwitchAuthManager } from '@main/sources/twitch/TwitchAuthManager'
import type { TwitchBadgeProvider } from '@main/sources/twitch/TwitchBadgeProvider'
import type { TwitchEmoteProvider } from '@main/sources/twitch/TwitchEmoteProvider'
import type { RawAction } from '@main/sources/youtube/normalize'

// Characterization of author identity, membership/gift cards, monitors, donation author keys and
// reply targets. It was written against the behaviour before the identity change; each test that
// change deliberately altered says, in a comment above it, what changed and why. Everything else
// is behaviour the change had to keep.
//
// Boundaries only are faked: Electron's `app` (ConfigStore's directory), the network
// (`proxiedFetch`) and the Twitch IRC socket (`ChatClient`). Files go to a real temp directory.
const userData = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  return `${tmpdir()}/pogchatter-identity-char-${process.pid}`
})
vi.mock('electron', () => ({ app: { getPath: () => userData } }))
vi.mock('@main/net/proxy', () => ({
  proxiedFetch: vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) })
}))

const irc = vi.hoisted(() => ({
  clients: [] as Array<{ say: ReturnType<typeof vi.fn>; isConnected: boolean }>
}))
vi.mock('@twurple/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@twurple/chat')>()
  /** Every `on…` binder records nothing and unbinds to nothing; `say` and the state are kept. */
  class FakeChatClient {
    say = vi.fn(async () => {})
    isConnected = false
    connect = vi.fn()
    quit = vi.fn()
    irc = { onAnyMessage: () => ({ unbind: () => {} }) }
    constructor() {
      irc.clients.push(this)
      return new Proxy(this, {
        get: (target, prop, receiver) =>
          typeof prop === 'string' && prop.startsWith('on') && !(prop in target)
            ? () => ({ unbind: () => {} })
            : Reflect.get(target, prop, receiver)
      })
    }
  }
  return { ...actual, ChatClient: FakeChatClient }
})

const { ConfigStore } = await import('@main/ConfigStore')
const { DonationStore } = await import('@main/DonationStore')
const { AutoMod } = await import('@main/AutoMod')
const { ChatterStats } = await import('@main/stats/ChatterStats')
const { donationFrom } = await import('@shared/donationFrom')
const { normalizeAction } = await import('@main/sources/youtube/normalize')
const { isValidSendReply } = await import('@main/sendReply')
const { TwitchSource } = await import('@main/sources/twitch/TwitchSource')
const { TwitchCheermoteProvider } = await import('@main/sources/twitch/TwitchCheermoteProvider')

const CONFIG = join(userData, 'config.json')
const MEMBER = 'UCmember0000000000000001'
const GIFTER = 'UCgifter0000000000000002'
const CREATOR = 'UCcreator000000000000003'
const VIDEO = 'AAAAAAAAAA1'
const SOURCE = `youtube:${VIDEO}`
const MENU = { liveChatItemContextMenuEndpoint: { params: 'menu-params-1' } }

beforeEach(() => {
  rmSync(userData, { recursive: true, force: true })
  mkdirSync(userData, { recursive: true })
  irc.clients.length = 0
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function addItem(item: Record<string, unknown>): RawAction {
  return { addChatItemAction: { item } } as RawAction
}

function only(action: RawAction): ChatMessage {
  const { messages } = normalizeAction(SOURCE, action)
  expect(messages).toHaveLength(1)
  const [message] = messages
  if (message === undefined) {
    throw new Error('normalizeAction produced no message')
  }
  return message
}

function newMember(withChannelId = true): ChatMessage {
  return only(
    addItem({
      liveChatMembershipItemRenderer: {
        id: 'mem-new-1',
        timestampUsec: '1765000000000000',
        authorName: { simpleText: '@newmember' },
        ...(withChannelId && { authorExternalChannelId: MEMBER }),
        headerSubtext: { simpleText: 'Welcome to Synthetic Members!' },
        contextMenuEndpoint: MENU
      }
    })
  )
}

function milestone(): ChatMessage {
  return only(
    addItem({
      liveChatMembershipItemRenderer: {
        id: 'mem-milestone-1',
        timestampUsec: '1765000000100000',
        authorName: { simpleText: '@longtimer' },
        authorExternalChannelId: MEMBER,
        headerPrimaryText: { simpleText: 'Member for 6 months' },
        message: { runs: [{ text: 'still here' }] },
        contextMenuEndpoint: MENU
      }
    })
  )
}

function giftPurchase(withChannelId = true): ChatMessage {
  return only(
    addItem({
      liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
        id: 'gift-1',
        timestampUsec: '1765000000200000',
        ...(withChannelId && { authorExternalChannelId: GIFTER }),
        header: {
          liveChatSponsorshipsHeaderRenderer: {
            authorName: { simpleText: '@generous' },
            primaryText: { runs: [{ text: 'Gifted ' }, { text: '5' }, { text: ' memberships' }] },
            contextMenuEndpoint: MENU
          }
        }
      }
    })
  )
}

function giftRedemption(): ChatMessage {
  return only(
    addItem({
      liveChatSponsorshipsGiftRedemptionAnnouncementRenderer: {
        id: 'redeem-1',
        timestampUsec: '1765000000300000',
        authorName: { simpleText: '@lucky' },
        authorExternalChannelId: MEMBER,
        message: { runs: [{ text: 'was gifted a membership by @generous' }] },
        contextMenuEndpoint: MENU
      }
    })
  )
}

function textMessage(): ChatMessage {
  return only(
    addItem({
      liveChatTextMessageRenderer: {
        id: 'text-1',
        timestampUsec: '1765000000400000',
        authorName: { simpleText: '@newmember' },
        authorExternalChannelId: MEMBER,
        message: { runs: [{ text: 'hello' }] },
        contextMenuEndpoint: MENU
      }
    })
  )
}

describe('YouTube membership and gift cards (characterization)', () => {
  // Changed: these cards used to be system lines, which kept review markers, watchlist flags and
  // the user card off them although each has a real author. They are ordinary lines now; what must
  // leave them out (stats, automatic moderation) tests for the card itself (see the tests below).
  it('marks no new-member, milestone, gift-purchase or redemption card as a system line', () => {
    for (const card of [newMember(), milestone(), giftPurchase(), giftRedemption()]) {
      expect(card.system).toBeUndefined()
    }
  })

  it('keys each card to the channel id YouTube sent, and keeps the action menu', () => {
    expect(newMember().author.id).toBe(MEMBER)
    expect(milestone().author.id).toBe(MEMBER)
    expect(giftRedemption().author.id).toBe(MEMBER)
    expect(giftPurchase().author.id).toBe(GIFTER)
    expect(newMember().menuToken).toBe('menu-params-1')
  })

  it('keys a card without a channel id by name, never as an account id', () => {
    expect(newMember(false).author.id).toBe('name:@newmember')
    expect(giftPurchase(false).author.id).toBe('name:@generous')
  })

  it('carries the card highlights that purchase accounting reads', () => {
    expect(newMember().highlight).toEqual({
      kind: 'membership',
      headerText: 'Welcome to Synthetic Members!'
    })
    expect(milestone().highlight).toMatchObject({ kind: 'membership', notAPurchase: true })
    expect(giftRedemption().highlight).toMatchObject({ kind: 'membership', notAPurchase: true })
    expect(giftPurchase().highlight).toEqual({
      kind: 'membership_gift',
      headerText: 'Gifted 5 memberships',
      count: 5
    })
  })
})

describe('what membership and gift cards feed (characterization)', () => {
  it('counts a new member and a gift as donations, not a milestone or redemption', () => {
    const kinds = [newMember(), milestone(), giftPurchase(), giftRedemption()].map(
      (card) => donationFrom(card, SOURCE, 'yt:creator')?.kind
    )
    expect(kinds).toEqual(['membership', undefined, 'membership_gift', undefined])
    expect(donationFrom(giftPurchase(), SOURCE, 'yt:creator')?.value).toEqual({
      unit: 'count',
      count: 5
    })
  })

  it('never counts a card in chatter stats, while the same author’s chat line counts', () => {
    const stats = new ChatterStats({ dir: join(userData, 'stats'), writeFile: () => {} })
    const context = { creatorId: CREATOR, videoId: VIDEO }
    for (const card of [newMember(), milestone(), giftPurchase(), giftRedemption()]) {
      expect(stats.record(card, context)).toBe(false)
    }
    expect(stats.record(textMessage(), context)).toBe(true)
  })

  it('never pre-bans or age-checks a card author, while their chat line is acted on', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    // The ban is handed over with a permit that is asked right before sending, as the sources do.
    const run = vi.fn(async (_channelId: string, _menuToken: string, proceed: () => boolean) =>
      proceed() ? ('sent' as const) : ('abandoned' as const)
    )
    const lookup = vi.fn().mockResolvedValue({ ok: false, reason: 'unavailable' })
    const mod = new AutoMod({
      settings: () => ({
        enabled: true,
        dryRun: false,
        rules: ['@newmember', '@longtimer', '@generous', '@lucky'].map((pattern) => ({
          pattern,
          isRegex: false
        }))
      }),
      getMessageActions: vi.fn().mockResolvedValue([
        {
          id: 'REMOVE_CIRCLE',
          label: 'Hide user on this channel',
          destructive: true,
          directModerate: true
        }
      ]),
      runUnattendedBan: run,
      emit: () => {},
      accountAge: () => ({ enabled: true, underDays: 7 }),
      ages: { lookup, disableFlagging: vi.fn() }
    })
    for (const card of [newMember(), milestone(), giftPurchase(), giftRedemption()]) {
      await mod.onMessage(SOURCE, card)
    }
    expect(run).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    await mod.onMessage(SOURCE, textMessage())
    expect(run).toHaveBeenCalledWith(SOURCE, 'menu-params-1', expect.any(Function))
  })
})

function writeMonitors(monitoredUsers: unknown[]): void {
  writeFileSync(CONFIG, JSON.stringify({ channels: [], settings: { monitoredUsers } }))
}

const LEGACY_YT: MonitoredUser = { platform: 'youtube', userId: 'SomeViewer', addedAt: 10 }
const NAMED_YT: MonitoredUser = { platform: 'youtube', userId: 'name:Some Viewer', addedAt: 11 }
const ACCOUNT_YT: MonitoredUser = { platform: 'youtube', userId: MEMBER, addedAt: 12 }
const LEGACY_TWITCH: MonitoredUser = { platform: 'twitch', userId: 'somelogin', addedAt: 13 }

describe('monitored users load and save (characterization)', () => {
  // Changed: a YouTube monitor saved under a bare name used to load as saved, and so matched
  // nobody, because an author without a channel id is keyed `name:<name>`. It now loads under
  // that key, which is what keeps it highlighting and removable.
  it('loads a legacy bare-name YouTube monitor under its `name:` key', () => {
    writeMonitors([LEGACY_YT, NAMED_YT, ACCOUNT_YT])
    expect(new ConfigStore().settings().monitoredUsers).toEqual([
      { ...LEGACY_YT, userId: 'name:SomeViewer' },
      NAMED_YT,
      ACCOUNT_YT
    ])
  })

  it('loads a legacy Twitch login monitor as it was saved', () => {
    writeMonitors([LEGACY_TWITCH])
    expect(new ConfigStore().settings().monitoredUsers).toEqual([LEGACY_TWITCH])
  })

  // Changed: a bare name and its `name:` form used to load as two monitors. They are one user, so
  // they load as one entry, the one added first, whichever order the file lists them in.
  it('loads a bare name and its `name:` form as one monitor, the one added first', () => {
    const named = { platform: 'youtube', userId: 'name:SomeViewer', addedAt: 5 }
    for (const stored of [
      [LEGACY_YT, named],
      [named, LEGACY_YT]
    ]) {
      writeMonitors(stored)
      expect(new ConfigStore().settings().monitoredUsers).toEqual([named])
    }
  })

  it('drops malformed entries and defaults a missing time, keeping a non-empty handle only', () => {
    writeMonitors([
      { platform: 'youtube', userId: MEMBER, handle: '@member' },
      { platform: 'youtube', userId: GIFTER, handle: '', addedAt: 'yesterday' },
      { platform: 'kick', userId: MEMBER, addedAt: 1 },
      { platform: 'twitch', userId: '', addedAt: 1 },
      'not an entry'
    ])
    expect(new ConfigStore().settings().monitoredUsers).toEqual([
      { platform: 'youtube', userId: MEMBER, handle: '@member', addedAt: 0 },
      { platform: 'youtube', userId: GIFTER, addedAt: 0 }
    ])
  })

  // Changed: the known monitor is kept under `name:SomeViewer` (the id it now loads under), also
  // when the saved list still names it in the bare form. A new non-account one is still refused.
  it('saving keeps a known bare-name monitor and refuses a new non-account one', () => {
    writeMonitors([LEGACY_YT])
    const next = new ConfigStore().setSettings({
      monitoredUsers: [
        LEGACY_YT,
        { platform: 'youtube', userId: 'OtherViewer', addedAt: 20 },
        { platform: 'youtube', userId: 'name:Other Viewer', addedAt: 21 },
        { platform: 'youtube', userId: GIFTER, addedAt: 22 }
      ]
    })
    // setSettings now answers with a save result; the merged settings are its `settings`.
    expect(next.settings.monitoredUsers.map((user) => user.userId)).toEqual([
      'name:SomeViewer',
      GIFTER
    ])
    expect(new ConfigStore().settings().monitoredUsers).toEqual(next.settings.monitoredUsers)
  })

  it('a legacy bare-name monitor matches that author’s lines, and can be removed', () => {
    writeMonitors([LEGACY_YT, ACCOUNT_YT])
    const config = new ConfigStore()
    const [legacy] = config.settings().monitoredUsers
    // The rows are matched on `<platform>:<author id>`; this author has no channel id.
    const line = only(
      addItem({
        liveChatTextMessageRenderer: {
          id: 'text-legacy-1',
          timestampUsec: '1765000000500000',
          authorName: { simpleText: 'SomeViewer' },
          message: { runs: [{ text: 'hello' }] }
        }
      })
    )
    expect(legacy?.userId).toBe(line.author.id)
    // Removing it as the user card does: the list without that entry.
    const kept = config.settings().monitoredUsers.filter((user) => user.userId !== line.author.id)
    expect(config.setSettings({ monitoredUsers: kept }).settings.monitoredUsers).toEqual([
      ACCOUNT_YT
    ])
    expect(new ConfigStore().settings().monitoredUsers).toEqual([ACCOUNT_YT])
  })

  it('removes a legacy monitor when the saved list leaves it out', () => {
    writeMonitors([LEGACY_YT, ACCOUNT_YT])
    new ConfigStore().setSettings({ monitoredUsers: [ACCOUNT_YT] })
    expect(new ConfigStore().settings().monitoredUsers).toEqual([ACCOUNT_YT])
  })
})

function storedDonation(id: string, platform: string, author: unknown): Record<string, unknown> {
  const youtube = platform === 'youtube'
  return {
    id,
    channelId: youtube ? SOURCE : 'twitch:somechannel',
    platform,
    kind: youtube ? 'membership' : 'bits',
    author,
    timestamp: 1_765_000_000_000,
    value: youtube ? { unit: 'count', count: 1 } : { unit: 'bits', bits: 100 },
    text: '',
    read: false,
    streamerKey: youtube ? 'yt:creator' : 'tw:somechannel'
  }
}

describe('donation author keys (characterization)', () => {
  it('records the author id the message carries, including a `name:` key', () => {
    expect(donationFrom(newMember(), SOURCE, 'yt:creator')?.author).toEqual({
      id: MEMBER,
      displayName: '@newmember'
    })
    expect(donationFrom(newMember(false), SOURCE, 'yt:creator')?.author.id).toBe('name:@newmember')
  })

  // Changed: a YouTube donation author stored under a bare name (`d1`) used to load as saved. It
  // now loads under the `name:` key such an author's lines carry, so old and new records of one
  // person share a key. An empty id (`d5`) and a Twitch login (`d4`) load as before.
  it('loads a legacy bare-name YouTube donation author id under its `name:` key', () => {
    const donations = [
      storedDonation('d1', 'youtube', { id: 'SomeViewer', displayName: 'SomeViewer' }),
      storedDonation('d2', 'youtube', { id: 'name:Some Viewer', displayName: 'Some Viewer' }),
      storedDonation('d3', 'youtube', { id: MEMBER, displayName: '@member' }),
      storedDonation('d4', 'twitch', { id: 'somelogin', displayName: 'somelogin' }),
      storedDonation('d5', 'youtube', { id: 42, displayName: 'Numeric' })
    ]
    writeFileSync(join(userData, 'donations.json'), JSON.stringify({ donations }))
    const ids = new DonationStore({ dir: userData, writeFile: () => {} })
      .list()
      .map((donation) => [donation.id, donation.author.id])
    expect(ids.sort()).toEqual([
      ['d1', 'name:SomeViewer'],
      ['d2', 'name:Some Viewer'],
      ['d3', MEMBER],
      ['d4', 'somelogin'],
      ['d5', '']
    ])
  })
})

const twitchAuth = {
  isLoggedIn: true,
  userId: '100200300',
  userName: 'modlogin',
  clientId: 'client-id',
  accessToken: vi.fn().mockResolvedValue('token'),
  getAuthProvider: () => undefined,
  helixFetch: vi.fn().mockResolvedValue(undefined),
  handleAuthFailure: vi.fn().mockResolvedValue(undefined)
} as unknown as TwitchAuthManager

function twitchSource(): InstanceType<typeof TwitchSource> {
  const emotes = {
    ensureChannel: vi.fn(),
    whenChannelLoaded: vi.fn().mockResolvedValue(undefined),
    tokenize: (fragments: unknown): unknown => fragments,
    setTwitchChannel: vi.fn()
  } as unknown as EmoteEngine
  const badges = {
    ensureGlobal: vi.fn(),
    ensureChannel: vi.fn(),
    resolve: vi.fn()
  } as unknown as TwitchBadgeProvider
  const twitchEmotes = {
    fetchChannel: vi.fn().mockResolvedValue([])
  } as unknown as TwitchEmoteProvider
  return new TwitchSource(
    'somechannel',
    emotes,
    twitchAuth,
    { badges, emotes: twitchEmotes, cheermotes: new TwitchCheermoteProvider() },
    { twitchHistory: () => false }
  )
}

describe('reply targets (characterization)', () => {
  it('the send IPC accepts any non-empty parent id and rejects an empty or non-string one', () => {
    expect(isValidSendReply({ parentId: 'never-seen-anywhere' })).toBe(true)
    expect(isValidSendReply({ parentId: '' })).toBe(false)
    expect(isValidSendReply({ parentId: 7 })).toBe(false)
    expect(isValidSendReply(undefined)).toBe(true)
  })

  // Changed: Twitch used to send a reply to whatever parent id it was handed. A reply publishes
  // its parent's id, and ids also reach the renderer from a third-party history service, so the
  // source now sends only to a parent it received live itself. The same message without a parent
  // still goes out. (A parent that did arrive live: TwitchSource.test.ts.)
  it('Twitch refuses a reply to a parent id it never saw live, and sends nothing', async () => {
    const source = twitchSource()
    await source.connect()
    const client = irc.clients.at(-1)
    if (client === undefined) {
      throw new Error('connect() built no ChatClient')
    }
    client.isConnected = true
    await expect(
      source.send('replying', { parentId: 'forged-parent-id', parentAuthor: 'someone' })
    ).rejects.toThrow('did not arrive live')
    expect(client.say).not.toHaveBeenCalled()
    await source.send('not a reply')
    expect(client.say).toHaveBeenCalledWith('somechannel', 'not a reply', undefined)
    await source.disconnect()
  })
})
