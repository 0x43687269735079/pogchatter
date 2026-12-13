import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AccountAgeSettings,
  BanRule,
  ChatAction,
  ChatEvent,
  ChatMessage,
  PrebanSettings
} from '@shared/model'
import type { AgeLookup } from '@main/accountAge/AccountAgeResolver'
import { AutoMod, banAction, matchBanRule } from '@main/AutoMod'

function message(
  // menuToken admits an explicit `undefined` so a test can model a message with no action menu.
  overrides: Omit<Partial<ChatMessage>, 'menuToken'> & {
    name?: string
    menuToken?: string | undefined
  } = {}
): ChatMessage {
  const name = overrides.name ?? 'baduser'
  const menuToken = 'menuToken' in overrides ? overrides.menuToken : 'tok'
  return {
    id: overrides.id ?? `m-${name}`,
    platform: overrides.platform ?? 'twitch',
    channelId: 'twitch:chan',
    timestamp: 0,
    author: {
      id: overrides.author?.id ?? `id-${name}`,
      name,
      displayName: overrides.author?.displayName ?? name,
      badges: [],
      roles: overrides.author?.roles ?? { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hi' }],
    ...(menuToken !== undefined && { menuToken }),
    ...(overrides.system !== undefined && { system: overrides.system }),
    ...(overrides.self !== undefined && { self: overrides.self }),
    ...(overrides.backlog !== undefined && { backlog: overrides.backlog })
  }
}

const BAN: ChatAction = { id: 'ban', label: 'Ban user', destructive: true }

interface Harness {
  mod: AutoMod
  settings: PrebanSettings
  actions: ReturnType<typeof vi.fn>
  run: ReturnType<typeof vi.fn>
  emitted: ChatEvent[]
}

function harness(rules: BanRule[], overrides: Partial<PrebanSettings> = {}): Harness {
  const settings: PrebanSettings = { enabled: true, dryRun: false, rules, ...overrides }
  const actions = vi.fn().mockResolvedValue([BAN])
  const run = vi.fn().mockResolvedValue(undefined)
  const emitted: ChatEvent[] = []
  const mod = new AutoMod({
    settings: () => settings,
    getMessageActions: actions,
    runMessageAction: run,
    emit: (event) => emitted.push(event)
  })
  return { mod, settings, actions, run, emitted }
}

function noticeTexts(emitted: ChatEvent[]): string[] {
  return emitted.map((event) =>
    event.kind === 'message' && event.message.fragments[0]?.type === 'text'
      ? event.message.fragments[0].text
      : ''
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('matchBanRule', () => {
  const rule = (pattern: string, extra: Partial<BanRule> = {}): BanRule => ({
    pattern,
    isRegex: false,
    ...extra
  })

  it('matches the handle or the display name, case-insensitively', () => {
    const msg = message({ name: 'evil_alt', author: { displayName: 'Evil Alt' } as never })
    expect(matchBanRule(msg, [rule('EVIL_ALT')])).toBeDefined()
    expect(matchBanRule(msg, [rule('evil alt')])).toBeDefined()
    expect(matchBanRule(msg, [rule('someone-else')])).toBeUndefined()
  })

  it('literal rules require the exact name — a substring does not match', () => {
    const msg = message({ name: 'spongebobfan', author: { displayName: 'Hannah' } as never })
    expect(matchBanRule(msg, [rule('bob')])).toBeUndefined()
    expect(matchBanRule(msg, [rule('ann')])).toBeUndefined()
    expect(matchBanRule(msg, [rule('hannah')])).toBeDefined()
  })

  it('literal rules tolerate a leading @ on the pattern or the name', () => {
    expect(matchBanRule(message({ name: 'baduser' }), [rule('@BadUser')])).toBeDefined()
    expect(matchBanRule(message({ name: '@baduser' }), [rule('baduser')])).toBeDefined()
  })

  it('supports regex rules (matched anywhere) and never throws on an invalid one', () => {
    const msg = message({ name: 'evil_alt42' })
    expect(matchBanRule(msg, [rule('^evil_alt\\d+$', { isRegex: true })])).toBeDefined()
    expect(matchBanRule(msg, [rule('evil_', { isRegex: true })])).toBeDefined()
    expect(matchBanRule(msg, [rule('[unclosed', { isRegex: true })])).toBeUndefined()
  })

  it('respects per-rule platform scoping (omitted = both)', () => {
    const twitchMsg = message({ platform: 'twitch' })
    const youtubeMsg = message({ platform: 'youtube' })
    const ytOnly = [rule('baduser', { platforms: ['youtube'] })]
    expect(matchBanRule(twitchMsg, ytOnly)).toBeUndefined()
    expect(matchBanRule(youtubeMsg, ytOnly)).toBeDefined()
    expect(matchBanRule(twitchMsg, [rule('baduser')])).toBeDefined()
  })
})

describe('banAction', () => {
  it("selects Twitch's ban id and YouTube's REMOVE_CIRCLE", () => {
    expect(banAction([BAN])?.id).toBe('ban')
    expect(
      banAction([
        { id: 'FLAG', label: 'Report', destructive: false },
        { id: 'REMOVE_CIRCLE', label: 'Hide user on this channel', destructive: true }
      ])?.id
    ).toBe('REMOVE_CIRCLE')
  })

  it('falls back to a destructive non-timeout action labelled like a ban', () => {
    const actions: ChatAction[] = [
      { id: 'HOURGLASS', label: 'Put user in timeout', destructive: true, timeoutDurations: [60] },
      { id: 'NEW_ICON', label: 'Hide user on this channel', destructive: true }
    ]
    expect(banAction(actions)?.id).toBe('NEW_ICON')
  })

  it('returns undefined for a viewer menu (report/block only)', () => {
    expect(banAction([{ id: 'FLAG', label: 'Report', destructive: false }])).toBeUndefined()
  })
})

describe('AutoMod', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false, note: 'from rae mods' }]

  it('bans a matching author on their first message and audits it', async () => {
    const h = harness(rules)
    await h.mod.onMessage('twitch:chan', message())
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', 'ban')
    expect(noticeTexts(h.emitted).join('')).toContain('banned "baduser"')
    expect(noticeTexts(h.emitted).join('')).toContain('from rae mods')
  })

  it('acts once per author per channel, not on every message', async () => {
    const h = harness(rules)
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('does nothing when disabled, even with matching rules', async () => {
    const h = harness(rules, { enabled: false })
    await h.mod.onMessage('twitch:chan', message())
    expect(h.actions).not.toHaveBeenCalled()
    expect(h.emitted).toHaveLength(0)
  })

  it('dry run logs the verdict without running the action', async () => {
    const h = harness(rules, { dryRun: true })
    await h.mod.onMessage('twitch:chan', message())
    expect(h.run).not.toHaveBeenCalled()
    expect(noticeTexts(h.emitted).join('')).toContain('DRY RUN — would ban "baduser"')
  })

  it('never actions staff, self, system, backlog, or messages without a menu token', async () => {
    const h = harness(rules)
    await h.mod.onMessage(
      'twitch:chan',
      message({ author: { roles: { broadcaster: false, moderator: true } } as never })
    )
    await h.mod.onMessage('twitch:chan', message({ self: true }))
    await h.mod.onMessage('twitch:chan', message({ system: true }))
    // A matching author's replayed history line must not be actioned on every connect.
    await h.mod.onMessage('twitch:chan', message({ name: 'baduser', backlog: true }))
    await h.mod.onMessage('twitch:chan', message({ menuToken: undefined }))
    expect(h.actions).not.toHaveBeenCalled()
  })

  it('reports "can\'t moderate here" once per channel when the menu offers no ban', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValue([{ id: 'FLAG', label: 'Report', destructive: false }])
    await h.mod.onMessage('twitch:chan', message({ name: 'baduser' }))
    await h.mod.onMessage('twitch:chan', message({ name: 'baduserette' }))
    expect(h.run).not.toHaveBeenCalled()
    const notices = noticeTexts(h.emitted)
    expect(notices.filter((text) => text.includes("can't moderate here"))).toHaveLength(1)
  })

  it('rate-caps a runaway rule: skips past the cap, notices once, retries after the window', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }])
    for (let i = 0; i < 7; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    expect(h.run).toHaveBeenCalledTimes(5)
    const capNotices = noticeTexts(h.emitted).filter((text) => text.includes('rate cap'))
    expect(capNotices).toHaveLength(1)

    // Past the window, the skipped author's next message is actioned.
    vi.setSystemTime(Date.now() + 61_000)
    await h.mod.onMessage('twitch:chan', message({ name: 'user5', id: 'retry' }))
    expect(h.run).toHaveBeenCalledTimes(6)
  })

  it('dry-run verdicts count against the rate cap and dedupe per author', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }], { dryRun: true })
    for (let i = 0; i < 7; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    await h.mod.onMessage('twitch:chan', message({ name: 'user0', id: 'again' }))
    expect(h.run).not.toHaveBeenCalled()
    const notices = noticeTexts(h.emitted)
    expect(notices.filter((text) => text.includes('DRY RUN'))).toHaveLength(5)
    expect(notices.filter((text) => text.includes('rate cap'))).toHaveLength(1)
  })

  it('no-permission matches consume no rate slots, so a moderated channel keeps its budget', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }])
    h.actions.mockImplementation((channelId: string) =>
      Promise.resolve(channelId === 'twitch:modded' ? [BAN] : [])
    )
    for (let i = 0; i < 6; i += 1) {
      await h.mod.onMessage('twitch:spectator', message({ name: `user${i}` }))
    }
    expect(h.run).not.toHaveBeenCalled()

    for (let i = 0; i < 5; i += 1) {
      await h.mod.onMessage('twitch:modded', message({ name: `user${i}` }))
    }
    expect(h.run).toHaveBeenCalledTimes(5)
    expect(noticeTexts(h.emitted).filter((text) => text.includes('rate cap'))).toHaveLength(0)
  })

  it('re-actions an author seen during dry-run once dry-run is turned off', async () => {
    const h = harness(rules, { dryRun: true })
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    expect(h.run).not.toHaveBeenCalled()
    h.settings.dryRun = false
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', 'ban')
    expect(noticeTexts(h.emitted).join('')).toContain('banned "baduser"')
  })

  it("retries a failed ban on the author's next message", async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce(new Error('Helix hiccup (500)'))
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    expect(noticeTexts(h.emitted).join('')).toContain('failed to ban')
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(noticeTexts(h.emitted).join('')).toContain('banned "baduser"')
  })

  it('re-actions an author first seen without moderator permissions', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValueOnce([{ id: 'FLAG', label: 'Report', destructive: false }])
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    expect(h.run).not.toHaveBeenCalled()
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('bans once when the same author bursts messages before the first ban resolves', async () => {
    const h = harness(rules)
    const first = h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    const second = h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    await Promise.all([first, second])
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('surfaces an action failure as an audit line instead of throwing', async () => {
    const h = harness(rules)
    h.run.mockRejectedValue(new Error('Twitch refused the ban (403)'))
    await expect(h.mod.onMessage('twitch:chan', message())).resolves.toBeUndefined()
    expect(noticeTexts(h.emitted).join('')).toContain('failed to ban')
    expect(noticeTexts(h.emitted).join('')).toContain('403')
  })

  it('stops retrying a channel after a 401/403 ban refusal instead of burning rate slots', async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce(
      Object.assign(new Error('Twitch refused the ban user (403) — log out and back in'), {
        statusCode: 403
      })
    )
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(noticeTexts(h.emitted).join('')).toContain('failed to ban')

    // Every further match in that channel is skipped silently: no Helix calls, no rate
    // slots, exactly one audit line for the whole failure.
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    await h.mod.onMessage('twitch:chan', message({ id: 'm3', name: 'baduser' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.actions).toHaveBeenCalledTimes(1)
    expect(h.emitted).toHaveLength(1)

    // Other channels keep their budget and still ban for real.
    await h.mod.onMessage('twitch:other', message({ id: 'm4' }))
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(noticeTexts(h.emitted).join('')).toContain('banned "baduser"')
  })

  it('resumes a 401/403-paused channel after that platform re-authenticates', async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce(
      Object.assign(new Error('Twitch refused the ban user (403)'), { statusCode: 403 })
    )
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(1)

    // A YouTube re-login is not the remedy the failure prescribed; the pause holds.
    h.mod.resetPermanentFailures('youtube')
    await h.mod.onMessage('twitch:chan', message({ id: 'm3' }))
    expect(h.run).toHaveBeenCalledTimes(1)

    // The Twitch re-login the error message prescribes lifts the pause and the ban lands.
    h.mod.resetPermanentFailures('twitch')
    await h.mod.onMessage('twitch:chan', message({ id: 'm4' }))
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(noticeTexts(h.emitted).join('')).toContain('banned "baduser"')
  })
})

describe('AutoMod — account-age flagging', () => {
  const NOW = Date.parse('2026-12-13T20:00:00Z')
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const YOUNG: AgeLookup = { ok: true, created: { earliestMs: NOW - HOUR, latestMs: NOW - HOUR } }

  interface AgeHarness {
    mod: AutoMod
    age: AccountAgeSettings
    preban: PrebanSettings
    lookup: ReturnType<typeof vi.fn>
    cancelQueued: ReturnType<typeof vi.fn>
    actions: ReturnType<typeof vi.fn>
    run: ReturnType<typeof vi.fn>
    emitted: ChatEvent[]
    open: Set<string>
  }

  /** An AutoMod whose account lookups answer with a fixed result. */
  function ageHarness(
    answer: AgeLookup = YOUNG,
    over: Partial<AccountAgeSettings> = {}
  ): AgeHarness {
    const age: AccountAgeSettings = { enabled: true, underDays: 7, ...over }
    const preban: PrebanSettings = { enabled: false, dryRun: false, rules: [] }
    const lookup = vi.fn(async (): Promise<AgeLookup> => answer)
    const cancelQueued = vi.fn()
    const actions = vi.fn().mockResolvedValue([BAN])
    const run = vi.fn().mockResolvedValue(undefined)
    const emitted: ChatEvent[] = []
    const open = new Set(['twitch:chan'])
    const mod = new AutoMod({
      settings: () => preban,
      accountAge: () => age,
      ages: { lookup, cancelQueued },
      hasChannel: (channelId) => open.has(channelId),
      getMessageActions: actions,
      runMessageAction: run,
      emit: (event) => emitted.push(event)
    })
    return { mod, age, preban, lookup, cancelQueued, actions, run, emitted, open }
  }

  function fresh(over: Parameters<typeof message>[0] = {}): ChatMessage {
    return {
      ...message({
        author: {
          id: '4242',
          name: 'newbie',
          displayName: 'newbie',
          badges: [],
          roles: { broadcaster: false, moderator: false }
        },
        ...over
      }),
      timestamp: NOW
    }
  }

  const flags = (h: AgeHarness): ChatEvent[] => h.emitted.filter((e) => e.kind === 'authorFlag')

  beforeEach(() => {
    vi.setSystemTime(NOW)
  })

  it('flags an account younger than the threshold, once, without any platform action', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    await h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    expect(h.lookup).toHaveBeenCalledWith('twitch', 'twitch:chan', '4242')
    expect(flags(h)).toEqual([
      {
        kind: 'authorFlag',
        channelId: 'twitch:chan',
        authorId: '4242',
        reason: 'account under 7 days old',
        message: { ...fresh(), flagged: true, flagReason: 'account under 7 days old' }
      }
    ])
    expect(h.actions).not.toHaveBeenCalled()
    expect(h.run).not.toHaveBeenCalled()
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBe('account under 7 days old')
    expect(h.mod.flagReasonFor('twitch:other', '4242')).toBeUndefined()
  })

  it('does not flag an older or uncertain account', async () => {
    const old = ageHarness({
      ok: true,
      created: { earliestMs: NOW - 30 * DAY, latestMs: NOW - 30 * DAY }
    })
    await old.mod.onMessage('twitch:chan', fresh())
    const unsure = ageHarness({
      ok: true,
      created: { earliestMs: NOW - 10 * DAY, latestMs: NOW - 2 * DAY }
    })
    await unsure.mod.onMessage('twitch:chan', fresh())
    expect(flags(old)).toEqual([])
    expect(flags(unsure)).toEqual([])
  })

  it('ends a flag once the account is no longer under the threshold, and follows a new threshold', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.age.underDays = 1
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBe('account under 1 day old')
    vi.setSystemTime(NOW + 2 * DAY)
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBeUndefined()
  })

  /** Makes the next lookup wait until the returned function is called with its answer. */
  function holdNextLookup(h: AgeHarness): (answer: AgeLookup) => void {
    let release: (answer: AgeLookup) => void = () => {}
    h.lookup.mockImplementationOnce(
      () =>
        new Promise<AgeLookup>((resolve) => {
          release = resolve
        })
    )
    return (answer) => release(answer)
  }

  it('forgets flags and drops queued lookups as soon as it is switched off', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    // Off and on again with no chat in between: the off transition must still be seen.
    h.age.enabled = false
    h.mod.applyAccountAge()
    h.age.enabled = true
    h.mod.applyAccountAge()
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBeUndefined()
    expect(h.cancelQueued).toHaveBeenCalledTimes(1)
  })

  it('ignores a lookup that finishes after it was switched off', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const pending = h.mod.onMessage('twitch:chan', fresh())
    h.age.enabled = false
    h.mod.applyAccountAge()
    h.age.enabled = true
    h.mod.applyAccountAge()
    release(YOUNG)
    await pending
    expect(flags(h)).toEqual([])
  })

  it('gives a reopened column a fresh lookup, and ignores the closed one’s', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const old = h.mod.onMessage('twitch:chan', fresh())
    h.mod.retainChannels([])
    h.mod.retainChannels(['twitch:chan'])
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-reopen' }))
    expect(h.lookup).toHaveBeenCalledTimes(2)
    release(YOUNG)
    await old
    // One flag, from the reopened column's own lookup.
    expect(flags(h)).toHaveLength(1)
    expect(flags(h)[0]).toMatchObject({ message: { id: 'after-reopen' } })
  })

  it('measures a reopened column’s freshness from its own messages', async () => {
    const h = ageHarness({ ok: false, reason: 'not-found' })
    await h.mod.onMessage('twitch:chan', {
      ...fresh({ id: 'ahead' }),
      timestamp: NOW + 10 * 60_000
    })
    h.mod.retainChannels([])
    h.mod.retainChannels(['twitch:chan'])
    await h.mod.onMessage(
      'twitch:chan',
      fresh({ id: 'now', author: { ...fresh().author, id: '77' } })
    )
    expect(h.lookup).toHaveBeenCalledWith('twitch', 'twitch:chan', '77')
  })

  it('looks an author up afresh after a login change on that platform', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const old = h.mod.onMessage('twitch:chan', fresh())
    h.mod.resetPermanentFailures('twitch')
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-login' }))
    expect(h.lookup).toHaveBeenCalledTimes(2)
    release(YOUNG)
    await old
    expect(flags(h)).toHaveLength(1)
    expect(flags(h)[0]).toMatchObject({ message: { id: 'after-login' } })
  })

  it('does not flag an author that pre-ban acted on while the lookup ran', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const pending = h.mod.onMessage('twitch:chan', fresh())
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'baduser', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh({ id: 'banned-line' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    release(YOUNG)
    await pending
    expect(flags(h)).toEqual([])
  })

  it('keeps an author who is still chatting when the flag memory is full', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    const others = (from: number, count: number): Promise<void[]> =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          h.mod.onMessage(
            'twitch:chan',
            fresh({ id: `o${from + i}`, author: { ...fresh().author, id: `o${from + i}` } })
          )
        )
      )
    await others(0, 9_999)
    // The author speaks again: their flag is read for the new line.
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBe('account under 7 days old')
    await others(9_999, 1)
    await h.mod.onMessage('twitch:chan', fresh({ id: 'still-here' }))
    expect(
      flags(h).filter((event) => event.kind === 'authorFlag' && event.authorId === '4242')
    ).toHaveLength(1)
  })

  it('forgets flags when switched off', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.age.enabled = false
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBeUndefined()
    h.age.enabled = true
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBeUndefined()
  })

  it('never flags on an unknown age, and says why once per chat and reason', async () => {
    const h = ageHarness({ ok: false, reason: 'unavailable' })
    await h.mod.onMessage('twitch:chan', fresh())
    vi.setSystemTime(NOW + 30 * 60_000)
    await h.mod.onMessage(
      'twitch:chan',
      fresh({ id: 'later', name: 'other', timestamp: NOW + 30 * 60_000 })
    )
    expect(flags(h)).toEqual([])
    expect(
      noticeTexts(h.emitted).filter((text) => text.includes('account-age flagging'))
    ).toHaveLength(1)
  })

  it('says it again after a login change on that platform', async () => {
    const h = ageHarness({ ok: false, reason: 'logged-out' })
    await h.mod.onMessage('twitch:chan', fresh())
    h.mod.resetPermanentFailures('twitch')
    await h.mod.onMessage('twitch:chan', fresh({ id: 'again' }))
    expect(
      noticeTexts(h.emitted).filter((text) => text.includes('sign in to Twitch'))
    ).toHaveLength(2)
  })

  it('asks to sign in to the platform the chat is on', async () => {
    const h = ageHarness({ ok: false, reason: 'logged-out' })
    h.open.add('youtube:chan')
    await h.mod.onMessage(
      'youtube:chan',
      fresh({ platform: 'youtube', author: { ...fresh().author, id: 'UCaaaaaaaaaaaaaaaaaaaaaa' } })
    )
    const texts = noticeTexts(h.emitted).filter((text) => text.includes('account-age flagging'))
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('sign in to YouTube')
    expect(texts[0]).not.toContain('moderates')
  })

  it('leaves out staff, moderators, the broadcaster, history and the YouTube snapshot', async () => {
    const h = ageHarness()
    const roles = { broadcaster: false, moderator: false }
    const author = { id: '4242', name: 'n', displayName: 'n', badges: [] }
    for (const m of [
      fresh({ author: { ...author, roles: { ...roles, staff: true } } }),
      fresh({ author: { ...author, roles: { ...roles, moderator: true } } }),
      fresh({ author: { ...author, roles: { ...roles, broadcaster: true } } }),
      fresh({ backlog: true }),
      { ...fresh(), snapshot: true },
      fresh({ self: true }),
      fresh({ menuToken: undefined })
    ]) {
      await h.mod.onMessage('twitch:chan', m)
    }
    expect(h.lookup).not.toHaveBeenCalled()
  })

  it('ignores a line well behind the newest one in that chat, whatever the local clock says', async () => {
    const h = ageHarness()
    vi.setSystemTime(NOW + 10 * DAY) // a wildly wrong local clock changes nothing
    await h.mod.onMessage('twitch:chan', fresh({ id: 'now', name: 'someone' }))
    await h.mod.onMessage('twitch:chan', { ...fresh({ id: 'replayed' }), timestamp: NOW - 121_000 })
    expect(h.lookup).toHaveBeenCalledTimes(1)
  })

  it('lets a matching name rule decide, without looking up the age', async () => {
    const h = ageHarness()
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh())
    expect(h.lookup).not.toHaveBeenCalled()
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', 'ban')
  })

  it('a pending age lookup never blocks a name rule', async () => {
    let answer: ((lookup: AgeLookup) => void) | undefined
    const h = ageHarness()
    h.lookup.mockImplementation(
      () =>
        new Promise<AgeLookup>((resolve) => {
          answer = resolve
        })
    )
    const pending = h.mod.onMessage('twitch:chan', fresh())
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', 'ban')
    answer?.(YOUNG)
    await pending
  })

  it('decides on the settings and chat as they are when the lookup returns', async () => {
    let answer: ((lookup: AgeLookup) => void) | undefined
    const h = ageHarness()
    h.lookup.mockImplementation(
      () =>
        new Promise<AgeLookup>((resolve) => {
          answer = resolve
        })
    )
    const first = h.mod.onMessage('twitch:chan', fresh())
    h.age.enabled = false
    answer?.(YOUNG)
    await first
    expect(flags(h)).toEqual([])

    h.age.enabled = true
    const second = h.mod.onMessage('twitch:chan', fresh({ id: 'x' }))
    h.open.delete('twitch:chan')
    answer?.(YOUNG)
    await second
    expect(flags(h)).toEqual([])
  })

  it('looks an author up once while a lookup is in flight', async () => {
    const h = ageHarness()
    await Promise.all([
      h.mod.onMessage('twitch:chan', fresh()),
      h.mod.onMessage('twitch:chan', fresh({ id: 'burst' }))
    ])
    expect(h.lookup).toHaveBeenCalledTimes(1)
    expect(flags(h)).toHaveLength(1)
  })

  it('does nothing while switched off', async () => {
    const h = ageHarness(YOUNG, { enabled: false })
    await h.mod.onMessage('twitch:chan', fresh())
    expect(h.lookup).not.toHaveBeenCalled()
  })
})
