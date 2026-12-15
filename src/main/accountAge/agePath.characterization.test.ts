/**
 * Characterization of the account-age path as it behaves today, end to end: a live message reaches
 * the real AutoMod, which asks the real AccountAgeResolver, which asks Helix (through the real
 * `twitchCreatedAt`) or a column's moderator panel; the answer becomes an `authorFlag`, a notice or
 * nothing. Only the platform boundaries are fakes, wired as `src/main/index.ts` wires them.
 *
 * Tests whose pinned behaviour is due to change on purpose are marked with what changes them
 * (resolver ownership and precondition order). Unmarked tests pin behaviour that is kept; a test
 * already changed on purpose says so in its own comment.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import type {
  AccountAgeSettings,
  ChatAction,
  ChatEvent,
  ChatMessage,
  Platform,
  PrebanSettings
} from '@shared/model'
import { AutoMod, type AutoModDeps } from '@main/AutoMod'
import { AccountAgeResolver } from '@main/accountAge/AccountAgeResolver'
import type { JoinedTextResult } from '@main/accountAge/ageEvidence'
import { PanelScheduler } from '@main/accountAge/PanelScheduler'
import { twitchCreatedAt } from '@main/accountAge/twitchUsers'
import type { HelixFetch } from '@main/sources/twitch/TwitchAuthManager'

const NOW = Date.parse('2026-12-13T20:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

const TW_CHAN = 'twitch:somechannel'
const TW_OTHER = 'twitch:otherchannel'
const YT_CHAN = 'youtube:@somehandle'
const YT_OTHER = 'youtube:@otherhandle'

/** Helix user ids (decimal digits). */
const NEWBIE = '41000001'
const VETERAN = '41000002'
const MISSING = '41000003'
/** YouTube channel ids ("UC" + 22 URL-safe base64 characters). */
const YT_NEWBIE = 'UCnewbieAAAAAAAAAAAAAAAA'
const YT_VETERAN = 'UCveteranBBBBBBBBBBBBBBB'
const YT_THIRD = 'UCthirdCCCCCCCCCCCCCCCCC'

const NAMES: Record<string, string> = { [NEWBIE]: 'freshface', [VETERAN]: 'oldtimer' }
const BAN: ChatAction = { id: 'ban', label: 'Ban user', destructive: true }
const UNDER_7 = 'account under 7 days old'

/** Helix's `created_at` form: RFC 3339 UTC without fractions. */
function helixTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`
}

/**
 * Helix `GET /users?id=…` (dev.twitch.tv/docs/api/reference/#get-users): `data[]` holds one user
 * object per id that exists; ids that don't are simply absent.
 */
function helixAnswer(url: string, created: ReadonlyMap<string, string>): Response {
  const data = new URL(url).searchParams.getAll('id').flatMap((id) => {
    const createdAt = created.get(id)
    return createdAt === undefined
      ? []
      : [
          {
            id,
            login: `viewer${id}`,
            display_name: `Viewer${id}`,
            type: '',
            broadcaster_type: '',
            created_at: createdAt
          }
        ]
  })
  return new Response(JSON.stringify({ data }), { status: 200 })
}

function joined(text: string): JoinedTextResult {
  return { kind: 'text', text }
}

interface Path {
  mod: AutoMod
  resolver: AccountAgeResolver
  age: AccountAgeSettings
  preban: PrebanSettings
  open: Set<string>
  login: Record<Platform, boolean>
  /** Helix accounts by id → `created_at`; absent ids are "not found". */
  created: Map<string, string>
  helix: Mock<HelixFetch>
  /** The moderator panel's answer for an author in a column. */
  panel: Mock<(channelId: string, userId: string) => Promise<JoinedTextResult>>
  unrecognized: Mock<(shape: string) => void>
  actions: Mock<(channelId: string, menuToken: string) => Promise<ChatAction[]>>
  run: Mock<AutoModDeps['runUnattendedBan']>
  emitted: ChatEvent[]
  /** Hold every Helix request from now on until {@link release}. */
  hold(): void
  release(): void
  /** What `index.ts` does when a platform's login changes. */
  loginChanged(platform: Platform): void
  /** What `index.ts` does when the open columns change. */
  setColumns(ids: readonly string[]): void
}

const disposers: Array<() => void> = []

function path(): Path {
  const age: AccountAgeSettings = { enabled: true, underDays: 7 }
  const preban: PrebanSettings = { enabled: false, dryRun: false, rules: [] }
  const open = new Set([TW_CHAN, TW_OTHER, YT_CHAN, YT_OTHER])
  const login: Record<Platform, boolean> = { twitch: true, youtube: true }
  const created = new Map([
    [NEWBIE, helixTime(NOW - HOUR)],
    [VETERAN, '2019-03-04T05:06:07Z']
  ])
  const held: Array<() => void> = []
  let holding = false
  const helix = vi.fn<HelixFetch>((url) => {
    if (!holding) {
      return Promise.resolve(helixAnswer(url, created))
    }
    return new Promise((resolve) => held.push(() => resolve(helixAnswer(url, created))))
  })
  const answers = new Map([
    [YT_NEWBIE, joined('Joined 3 days ago')],
    [YT_VETERAN, joined('Joined 15 years ago')]
  ])
  const panel = vi.fn(
    async (_channelId: string, userId: string): Promise<JoinedTextResult> =>
      answers.get(userId) ?? { kind: 'no-text' }
  )
  const unrecognized = vi.fn<(shape: string) => void>()
  // Wired as `src/main/index.ts` wires it now: requests carry an abort signal, the YouTube login
  // is a phase, and panel requests go through the app's one panel scheduler.
  const resolver = new AccountAgeResolver(
    {
      twitchUsers: (ids, signal) =>
        twitchCreatedAt((url, abort) => helix(url, abort), ids, { signal }),
      twitchLoggedIn: () => login.twitch,
      youtubePhase: () => (login.youtube ? 'logged-in' : 'logged-out'),
      columnOpen: (channelId) => open.has(channelId),
      // Every column is on one stream that never changes.
      youtubeTarget: () => ({
        videoId: 'vvvvvvvvvvv',
        broadcaster: 'UCvvvvvvvvvvvvvvvvvvvvvv',
        revision: 1
      }),
      youtubeJoinedText: (channelId, userId) => panel(channelId, userId),
      onUnrecognized: unrecognized
    },
    new PanelScheduler()
  )
  disposers.push(() => resolver.dispose())
  const actions = vi.fn<(channelId: string, menuToken: string) => Promise<ChatAction[]>>(
    async () => [BAN]
  )
  // The ban is handed over with a permit that is asked right before sending, as the sources do.
  const run = vi.fn<AutoModDeps['runUnattendedBan']>(async (_channelId, _menuToken, proceed) =>
    proceed() ? 'sent' : 'abandoned'
  )
  const emitted: ChatEvent[] = []
  const mod = new AutoMod({
    settings: () => preban,
    accountAge: () => age,
    ages: resolver,
    hasChannel: (channelId) => open.has(channelId),
    getMessageActions: actions,
    runUnattendedBan: run,
    emit: (event) => emitted.push(event)
  })
  return {
    mod,
    resolver,
    age,
    preban,
    open,
    login,
    created,
    helix,
    panel,
    unrecognized,
    actions,
    run,
    emitted,
    hold: () => {
      holding = true
    },
    release: () => {
      holding = false
      for (const answer of held.splice(0)) {
        answer()
      }
    },
    loginChanged: (platform) => {
      mod.resetPermanentFailures(platform)
      resolver.onAuthChanged(platform)
    },
    setColumns: (ids) => {
      open.clear()
      for (const id of ids) {
        open.add(id)
      }
      mod.retainChannels(ids)
      resolver.onColumnsRetained(ids)
    }
  }
}

let seq = 0

/** A live chat line from an ordinary viewer, as a source delivers it. */
function line(channelId: string, authorId: string, over: Partial<ChatMessage> = {}): ChatMessage {
  seq += 1
  const name = NAMES[authorId] ?? `viewer_${seq}`
  return {
    id: `msg-${seq}`,
    platform: channelId.startsWith('youtube:') ? 'youtube' : 'twitch',
    channelId,
    timestamp: Date.now(),
    // The time is the platform's own: a line without one is never looked up.
    platformTimestamp: true,
    author: {
      id: authorId,
      name,
      displayName: name,
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hello' }],
    menuToken: 'tok',
    ...over
  }
}

function say(h: Path, channelId: string, authorId: string): Promise<void> {
  return h.mod.onMessage(channelId, line(channelId, authorId))
}

async function both(first: Promise<void>, second: Promise<void>): Promise<void> {
  await Promise.all([first, second])
}

/** Let the Twitch batch delay pass, then wait for the handling to finish. */
async function afterBatch(work: Promise<void>): Promise<void> {
  await vi.advanceTimersByTimeAsync(2000)
  await work
}

function flags(h: Path): ChatEvent[] {
  return h.emitted.filter((event) => event.kind === 'authorFlag')
}

function flag(channelId: string, authorId: string, reason = UNDER_7): ChatEvent {
  return { kind: 'authorFlag', channelId, authorId, reason }
}

function notices(h: Path): string[] {
  return h.emitted.flatMap((event) =>
    event.kind === 'message' &&
    event.message.system === true &&
    event.message.fragments[0]?.type === 'text'
      ? [`${event.channelId}: ${event.message.fragments[0].text}`]
      : []
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('age path — message → lookup → flag', () => {
  it('flags a new Twitch account after one batched Helix request, in that chat only', async () => {
    const h = path()
    const work = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(1999)
    expect(h.helix).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await work
    // Same request as before; the Helix fetch is now also handed the signal that cancels it.
    expect(h.helix.mock.calls).toEqual([
      [`https://api.twitch.tv/helix/users?id=${NEWBIE}`, expect.any(AbortSignal)]
    ])
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
    expect(h.mod.flagReasonFor(TW_CHAN, NEWBIE)).toBe(UNDER_7)
    expect(h.mod.flagReasonFor(TW_OTHER, NEWBIE)).toBeUndefined()
    expect(h.actions).not.toHaveBeenCalled()
    expect(h.run).not.toHaveBeenCalled()
    expect(notices(h)).toEqual([])
  })

  it('batches authors arriving together into one Helix request; flags only the new', async () => {
    const h = path()
    const first = say(h, TW_CHAN, NEWBIE)
    const second = say(h, TW_OTHER, VETERAN)
    await afterBatch(both(first, second))
    expect(h.helix.mock.calls).toEqual([
      [`https://api.twitch.tv/helix/users?id=${NEWBIE}&id=${VETERAN}`, expect.any(AbortSignal)]
    ])
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
    expect(h.mod.flagReasonFor(TW_OTHER, VETERAN)).toBeUndefined()
  })

  it('looks an author up once per chat while flagged, however many lines they send', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toHaveLength(1)
  })

  it('flags a new YouTube account from the moderator panel, asked through its column', async () => {
    const h = path()
    await say(h, YT_CHAN, YT_NEWBIE)
    expect(h.panel.mock.calls).toEqual([[YT_CHAN, YT_NEWBIE]])
    expect(flags(h)).toEqual([flag(YT_CHAN, YT_NEWBIE)])
    expect(h.mod.flagReasonFor(YT_CHAN, YT_NEWBIE)).toBe(UNDER_7)
    expect(h.helix).not.toHaveBeenCalled()
  })

  it('never flags an older account or one whose join text straddles the threshold', async () => {
    const h = path()
    h.panel.mockImplementation(async (_channelId, userId) =>
      joined(userId === YT_THIRD ? 'Joined 1 week ago' : 'Joined 15 years ago')
    )
    await say(h, YT_CHAN, YT_VETERAN)
    const straddling = say(h, YT_CHAN, YT_THIRD)
    await vi.advanceTimersByTimeAsync(4000)
    await straddling
    expect(h.panel).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([])
    expect(notices(h)).toEqual([])
  })

  it('follows a new threshold and ends the flag as the account ages, unasked', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    h.age.underDays = 1
    expect(h.mod.flagReasonFor(TW_CHAN, NEWBIE)).toBe('account under 1 day old')
    vi.setSystemTime(NOW + DAY)
    expect(h.mod.flagReasonFor(TW_CHAN, NEWBIE)).toBeUndefined()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toHaveLength(1)
  })

  it('never looks up history, system lines, our own lines, staff or menu-less lines', async () => {
    const h = path()
    const skipped: Array<Partial<ChatMessage>> = [
      { backlog: true },
      { snapshot: true },
      { system: true },
      { self: true },
      {
        author: {
          id: NEWBIE,
          name: 'freshface',
          displayName: 'freshface',
          badges: [],
          roles: { broadcaster: false, moderator: true }
        }
      }
    ]
    for (const over of skipped) {
      await h.mod.onMessage(TW_CHAN, line(TW_CHAN, NEWBIE, over))
      await h.mod.onMessage(YT_CHAN, line(YT_CHAN, YT_NEWBIE, over))
    }
    const { menuToken: _dropped, ...menuless } = line(TW_CHAN, NEWBIE)
    await h.mod.onMessage(TW_CHAN, menuless)
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.helix).not.toHaveBeenCalled()
    expect(h.panel).not.toHaveBeenCalled()
    expect(h.emitted).toEqual([])
  })
})

describe('age path — notices', () => {
  it('asks to sign in to the chat’s platform, once per chat, without any request', async () => {
    const h = path()
    h.login.twitch = false
    h.login.youtube = false
    await say(h, TW_CHAN, NEWBIE)
    await say(h, TW_CHAN, VETERAN)
    await say(h, TW_OTHER, NEWBIE)
    await say(h, YT_CHAN, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(5000)
    expect(notices(h)).toEqual([
      `${TW_CHAN}: account-age flagging: sign in to Twitch so account ages can be checked`,
      `${TW_OTHER}: account-age flagging: sign in to Twitch so account ages can be checked`,
      `${YT_CHAN}: account-age flagging: sign in to YouTube so account ages can be checked`
    ])
    expect(h.helix).not.toHaveBeenCalled()
    expect(h.panel).not.toHaveBeenCalled()
    expect(flags(h)).toEqual([])
  })

  it('says once that the panel is only answered where this account moderates', async () => {
    const h = path()
    h.panel.mockResolvedValue({ kind: 'unavailable' })
    await say(h, YT_CHAN, YT_NEWBIE)
    await say(h, YT_CHAN, YT_VETERAN)
    expect(notices(h)).toEqual([
      `${YT_CHAN}: account-age flagging: account ages can only be read where this account ` +
        'moderates the live chat'
    ])
  })

  it('says once that a join text was not understood; reports only its shape', async () => {
    const h = path()
    h.panel.mockResolvedValue(joined('Joined today'))
    await say(h, YT_CHAN, YT_NEWBIE)
    expect(notices(h)).toEqual([
      `${YT_CHAN}: account-age flagging: YouTube worded an account’s join date in a way that ` +
        'isn’t understood'
    ])
    expect(h.unrecognized.mock.calls).toEqual([['w w']])
    expect(flags(h)).toEqual([])
  })

  it('skips YouTube lookups past a queue of 30 and says so once', async () => {
    const h = path()
    const crowd = Array.from({ length: 33 }, (_, i) => `UCcrowd${String(i).padStart(17, '0')}`)
    const work = crowd.map((authorId) => say(h, YT_CHAN, authorId))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all(work.slice(31))
    expect(h.panel).toHaveBeenCalledTimes(1)
    expect(notices(h)).toEqual([
      `${YT_CHAN}: account-age flagging: too many new chatters to check at once; some were skipped`
    ])
  })

  it('stays silent on an unknown account, a failed request or a non-account id', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, MISSING))
    h.helix.mockResolvedValueOnce(new Response('{}', { status: 500 }))
    await afterBatch(say(h, TW_OTHER, NEWBIE))
    await say(h, YT_CHAN, YT_THIRD)
    h.panel.mockResolvedValueOnce({ kind: 'transient' })
    const transient = say(h, YT_CHAN, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await transient
    await say(h, YT_OTHER, 'Some Viewer')
    await afterBatch(say(h, TW_CHAN, 'somelogin'))
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(h.panel.mock.calls).toEqual([
      [YT_CHAN, YT_THIRD],
      [YT_CHAN, YT_NEWBIE]
    ])
    expect(notices(h)).toEqual([])
    expect(flags(h)).toEqual([])
  })
})

describe('age path — column close and reopen', () => {
  // Used to pin that Helix was still asked for a lookup whose column had closed, and the answer
  // kept. Closing a column now ends its lookups: the queued one is dropped unsent, and the
  // reopened column asks for itself.
  it('sends no Helix request for a closed column’s lookup; reopened, it asks', async () => {
    const h = path()
    const work = say(h, TW_CHAN, NEWBIE)
    h.setColumns([TW_OTHER, YT_CHAN, YT_OTHER])
    await afterBatch(work)
    expect(h.helix).not.toHaveBeenCalled()
    expect(flags(h)).toEqual([])
    h.setColumns([TW_CHAN, TW_OTHER, YT_CHAN, YT_OTHER])
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })

  // Used to pin that a column reopened under the same id joined the request made for the closed
  // one. A lookup now belongs to one opening of its column: the closed one's request is aborted
  // (its signal says so; this fake only answers when released) and the reopened column's lookup
  // is a request of its own.
  it('never lets a reopened Twitch column join the request made for the closed one', async () => {
    const h = path()
    h.hold()
    const before = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.helix).toHaveBeenCalledTimes(1)
    h.setColumns([TW_OTHER, YT_CHAN, YT_OTHER])
    expect(h.helix.mock.calls[0]?.[1]?.aborted).toBe(true)
    await before
    h.setColumns([TW_CHAN, TW_OTHER, YT_CHAN, YT_OTHER])
    const after = say(h, TW_CHAN, NEWBIE)
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    expect(flags(h)).toEqual([])
    await afterBatch(after)
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })

  it('forgets a closed YouTube column’s flags and drops its queued lookups unsent', async () => {
    const h = path()
    await say(h, YT_CHAN, YT_NEWBIE)
    const queued = say(h, YT_CHAN, YT_THIRD)
    expect(h.mod.flagReasonFor(YT_CHAN, YT_NEWBIE)).toBe(UNDER_7)
    h.setColumns([TW_CHAN, TW_OTHER, YT_OTHER])
    expect(h.mod.flagReasonFor(YT_CHAN, YT_NEWBIE)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(4000)
    await queued
    expect(h.panel.mock.calls).toEqual([[YT_CHAN, YT_NEWBIE]])
    expect(notices(h)).toEqual([])
  })

  // Used to pin that the reopened column's lookup joined the one queued for the closed column.
  // The queued one now ends when its column closes (it is answered then, without waiting for its
  // turn), and the reopened column's lookup is the one that is sent.
  it('ends a queued YouTube lookup when its column closes; reopened, it asks itself', async () => {
    const h = path()
    await say(h, YT_CHAN, YT_VETERAN)
    const before = say(h, YT_CHAN, YT_NEWBIE)
    h.setColumns([TW_CHAN, TW_OTHER, YT_OTHER])
    await before
    expect(h.panel).toHaveBeenCalledTimes(1)
    h.setColumns([TW_CHAN, TW_OTHER, YT_CHAN, YT_OTHER])
    const after = say(h, YT_CHAN, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await after
    expect(h.panel.mock.calls).toEqual([
      [YT_CHAN, YT_VETERAN],
      [YT_CHAN, YT_NEWBIE]
    ])
    expect(flags(h)).toEqual([flag(YT_CHAN, YT_NEWBIE)])
  })
})

describe('age path — login changes', () => {
  it('discards an answer asked as the previous login and asks again for later lines', async () => {
    const h = path()
    h.hold()
    const before = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    h.loginChanged('twitch')
    const after = say(h, TW_CHAN, NEWBIE)
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    await before
    expect(flags(h)).toEqual([])
    await afterBatch(after)
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
    expect(notices(h)).toEqual([])
  })

  it('never keeps an answer asked as the previous login', async () => {
    const h = path()
    h.hold()
    const before = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    h.loginChanged('twitch')
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    await before
    const later = say(h, TW_OTHER, NEWBIE)
    await vi.advanceTimersByTimeAsync(0)
    expect(flags(h)).toEqual([])
    await afterBatch(later)
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_OTHER, NEWBIE)])
  })

  it('says “sign in” again after a login change on that platform', async () => {
    const h = path()
    h.login.twitch = false
    await say(h, TW_CHAN, NEWBIE)
    h.loginChanged('youtube')
    await say(h, TW_CHAN, NEWBIE)
    h.loginChanged('twitch')
    await say(h, TW_CHAN, NEWBIE)
    expect(notices(h)).toHaveLength(2)
  })

  it('keeps known creation times across a login change but forgets “not found”', async () => {
    const h = path()
    await afterBatch(both(say(h, TW_CHAN, NEWBIE), say(h, TW_CHAN, MISSING)))
    await afterBatch(say(h, TW_CHAN, MISSING))
    expect(h.helix).toHaveBeenCalledTimes(1)
    h.loginChanged('twitch')
    await afterBatch(say(h, TW_OTHER, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE), flag(TW_OTHER, NEWBIE)])
    await afterBatch(say(h, TW_CHAN, MISSING))
    expect(h.helix.mock.calls.at(-1)).toEqual([
      `https://api.twitch.tv/helix/users?id=${MISSING}`,
      expect.any(AbortSignal)
    ])
    expect(h.helix).toHaveBeenCalledTimes(2)
  })

  it('lifts a YouTube column’s panel backoff on a YouTube login change', async () => {
    const h = path()
    h.panel.mockResolvedValueOnce({ kind: 'unavailable' })
    await say(h, YT_CHAN, YT_VETERAN)
    await say(h, YT_CHAN, YT_NEWBIE)
    expect(h.panel).toHaveBeenCalledTimes(1)
    h.loginChanged('youtube')
    const retried = say(h, YT_CHAN, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await retried
    expect(h.panel).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(YT_CHAN, YT_NEWBIE)])
  })
})

describe('age path — switching flagging off and on', () => {
  it('drops queued Twitch lookups unsent when switched off', async () => {
    const h = path()
    const work = say(h, TW_CHAN, NEWBIE)
    h.age.enabled = false
    h.mod.applyAccountAge()
    await afterBatch(work)
    expect(h.helix).not.toHaveBeenCalled()
    h.age.enabled = true
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })

  it('forgets flags when switched off and re-flags from the known creation time', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    h.age.enabled = false
    h.mod.applyAccountAge()
    expect(h.mod.flagReasonFor(TW_CHAN, NEWBIE)).toBeUndefined()
    h.age.enabled = true
    expect(h.mod.flagReasonFor(TW_CHAN, NEWBIE)).toBeUndefined()
    await say(h, TW_CHAN, NEWBIE)
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE), flag(TW_CHAN, NEWBIE)])
  })

  // Used to pin that a lookup made after flagging was switched back on joined the request sent
  // before it was switched off. Switching flagging off now aborts that request, and a lookup
  // made afterwards is a request of its own.
  it('never lets a lookup after re-enabling join the request sent before', async () => {
    const h = path()
    h.hold()
    const before = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    h.age.enabled = false
    h.mod.applyAccountAge()
    expect(h.helix.mock.calls[0]?.[1]?.aborted).toBe(true)
    await before
    h.age.enabled = true
    const after = say(h, TW_CHAN, NEWBIE)
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    expect(flags(h)).toEqual([])
    await afterBatch(after)
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })
})

describe('age path — cache precedence', () => {
  it('serves a known creation time to every chat without asking again', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    await say(h, TW_OTHER, NEWBIE)
    await say(h, YT_CHAN, YT_NEWBIE)
    await say(h, YT_OTHER, YT_NEWBIE)
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(h.panel).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([
      flag(TW_CHAN, NEWBIE),
      flag(TW_OTHER, NEWBIE),
      flag(YT_CHAN, YT_NEWBIE),
      flag(YT_OTHER, YT_NEWBIE)
    ])
  })

  it('remembers a failed Helix request for 30 s, then asks again', async () => {
    const h = path()
    h.helix.mockResolvedValueOnce(new Response('{}', { status: 500 }))
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    await vi.advanceTimersByTimeAsync(25_000)
    await say(h, TW_CHAN, NEWBIE)
    expect(h.helix).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })

  it('remembers a failed panel request per column for 30 s; other columns still ask', async () => {
    const h = path()
    h.panel.mockImplementation(async (channelId) =>
      channelId === YT_CHAN ? { kind: 'transient' } : joined('Joined 15 years ago')
    )
    await say(h, YT_CHAN, YT_VETERAN)
    await say(h, YT_CHAN, YT_VETERAN)
    expect(h.panel).toHaveBeenCalledTimes(1)
    const other = say(h, YT_OTHER, YT_VETERAN)
    await vi.advanceTimersByTimeAsync(4000)
    await other
    expect(h.panel.mock.calls).toEqual([
      [YT_CHAN, YT_VETERAN],
      [YT_OTHER, YT_VETERAN]
    ])
    await say(h, YT_CHAN, YT_VETERAN)
    expect(h.panel).toHaveBeenCalledTimes(2)
  })

  it('lets an answer from another column override a column’s remembered failure', async () => {
    const h = path()
    h.panel.mockImplementation(async (channelId) =>
      channelId === YT_CHAN ? { kind: 'transient' } : joined('Joined 3 days ago')
    )
    await say(h, YT_CHAN, YT_NEWBIE)
    const other = say(h, YT_OTHER, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await other
    await say(h, YT_CHAN, YT_NEWBIE)
    expect(h.panel).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(YT_OTHER, YT_NEWBIE), flag(YT_CHAN, YT_NEWBIE)])
  })

  it('backs a refusing column off for 5 minutes without affecting other columns', async () => {
    const h = path()
    h.panel.mockResolvedValueOnce({ kind: 'unavailable' })
    await say(h, YT_CHAN, YT_NEWBIE)
    await expect(h.resolver.lookup('youtube', YT_CHAN, YT_VETERAN)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
    const other = say(h, YT_OTHER, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await other
    expect(h.panel.mock.calls).toEqual([
      [YT_CHAN, YT_NEWBIE],
      [YT_OTHER, YT_NEWBIE]
    ])
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await say(h, YT_CHAN, YT_THIRD)
    expect(h.panel.mock.calls.at(-1)).toEqual([YT_CHAN, YT_THIRD])
  })

  // Used to pin that an answer without Helix's `data` list was remembered as "not found" for 10
  // minutes. Such an answer says nothing about the account: it is inconclusive, remembered for
  // 30 s like a failed request, and then asked again.
  it('treats a malformed Helix answer as inconclusive, never as “not found”', async () => {
    const h = path()
    h.helix.mockResolvedValueOnce(new Response(JSON.stringify({ data: 'unexpected' })))
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    await expect(h.resolver.lookup('twitch', TW_CHAN, NEWBIE)).resolves.toEqual({
      ok: false,
      reason: 'transient'
    })
    await vi.advanceTimersByTimeAsync(30_000 - 1)
    await say(h, TW_CHAN, NEWBIE)
    expect(h.helix).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
    expect(notices(h)).toEqual([])
  })

  // Used to pin that an account Helix returned with an unreadable or future creation time was
  // remembered as "not found". Helix did return it: its age is unknown for now, not absent, so
  // it is inconclusive for 30 s and then asked again.
  it('treats an unreadable or future creation time as inconclusive', async () => {
    const h = path()
    h.created.set(NEWBIE, 'yesterday')
    h.created.set(VETERAN, helixTime(NOW + HOUR))
    await afterBatch(both(say(h, TW_CHAN, NEWBIE), say(h, TW_CHAN, VETERAN)))
    for (const id of [NEWBIE, VETERAN]) {
      await expect(h.resolver.lookup('twitch', TW_CHAN, id)).resolves.toEqual({
        ok: false,
        reason: 'transient'
      })
    }
    expect(h.helix).toHaveBeenCalledTimes(1)
    h.created.set(NEWBIE, helixTime(NOW - HOUR))
    await vi.advanceTimersByTimeAsync(30_000)
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.helix).toHaveBeenCalledTimes(2)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
  })

  // Used to pin that a known creation time was served, and flagged from, while signed out. Being
  // signed out is now checked first: nothing is flagged from an account that can't be asked
  // about, and the chat is told to sign in.
  it('answers signed out before a known creation time: no flag, sign-in notice', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    h.login.twitch = false
    await say(h, TW_OTHER, NEWBIE)
    expect(flags(h)).toEqual([flag(TW_CHAN, NEWBIE)])
    expect(notices(h)).toEqual([
      `${TW_OTHER}: account-age flagging: sign in to Twitch so account ages can be checked`
    ])
  })

  // Used to pin that a remembered "not found" was answered while signed out, with no notice.
  // Being signed out is now said before any remembered negative answer.
  it('answers signed out before a remembered “not found”, with the notice', async () => {
    const h = path()
    await afterBatch(say(h, TW_CHAN, MISSING))
    h.login.twitch = false
    await say(h, TW_CHAN, MISSING)
    await expect(h.resolver.lookup('twitch', TW_CHAN, MISSING)).resolves.toEqual({
      ok: false,
      reason: 'logged-out'
    })
    expect(notices(h)).toEqual([
      `${TW_CHAN}: account-age flagging: sign in to Twitch so account ages can be checked`
    ])
  })

  // Used to pin that a remembered "not found" was answered in a backed-off column. The column's
  // backoff is now said before any remembered negative answer for the account.
  it('answers “unavailable” in a backed-off column before a “not found”', async () => {
    const h = path()
    await say(h, YT_OTHER, YT_THIRD)
    h.panel.mockResolvedValueOnce({ kind: 'unavailable' })
    const refused = say(h, YT_CHAN, YT_NEWBIE)
    await vi.advanceTimersByTimeAsync(4000)
    await refused
    await expect(h.resolver.lookup('youtube', YT_CHAN, YT_THIRD)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
    await expect(h.resolver.lookup('youtube', YT_OTHER, YT_THIRD)).resolves.toEqual({
      ok: false,
      reason: 'not-found'
    })
    await expect(h.resolver.lookup('youtube', YT_CHAN, YT_VETERAN)).resolves.toEqual({
      ok: false,
      reason: 'unavailable'
    })
  })
})

describe('age path — pre-ban precedence', () => {
  function banRule(h: Path, pattern: string): void {
    h.preban.enabled = true
    h.preban.rules = [{ pattern, isRegex: false }]
  }

  it('lets a matching name rule decide, without looking the age up', async () => {
    const h = path()
    banRule(h, 'freshface')
    await afterBatch(say(h, TW_CHAN, NEWBIE))
    expect(h.run.mock.calls).toEqual([[TW_CHAN, 'tok', expect.any(Function)]])
    expect(h.helix).not.toHaveBeenCalled()
    expect(flags(h)).toEqual([])
  })

  it('does not flag an author banned while their age lookup ran', async () => {
    const h = path()
    h.hold()
    const lookup = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    banRule(h, 'freshface')
    await say(h, TW_CHAN, NEWBIE)
    expect(h.run).toHaveBeenCalledTimes(1)
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    await lookup
    expect(flags(h)).toEqual([])
  })

  // Used to pin that the flag still landed while the ban waited for its menu. A name rule that
  // matches an author now ends their age lookup, so no flag lands while the ban is under way.
  it('does not flag an author whose ban still waits for the menu', async () => {
    const h = path()
    h.hold()
    const lookup = say(h, TW_CHAN, NEWBIE)
    await vi.advanceTimersByTimeAsync(2000)
    banRule(h, 'freshface')
    let openMenu: (actions: ChatAction[]) => void = () => {}
    h.actions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          openMenu = resolve
        })
    )
    const ban = say(h, TW_CHAN, NEWBIE)
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    await lookup
    expect(flags(h)).toEqual([])
    openMenu([BAN])
    await ban
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([])
  })

  // Used to pin that the ban still went out. A pre-ban match is now checked again once the menu
  // is read, and a column closed in the meantime abandons it.
  it('sends no ban after the column closed while the menu was being read', async () => {
    const h = path()
    banRule(h, 'freshface')
    let openMenu: (actions: ChatAction[]) => void = () => {}
    h.actions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          openMenu = resolve
        })
    )
    const ban = say(h, TW_CHAN, NEWBIE)
    h.setColumns([TW_OTHER, YT_CHAN, YT_OTHER])
    openMenu([BAN])
    await ban
    expect(h.run).not.toHaveBeenCalled()
    expect(h.helix).not.toHaveBeenCalled()
  })
})
