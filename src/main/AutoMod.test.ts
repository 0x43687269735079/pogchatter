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
import type { UnattendedBanResult } from '@main/sources/ChatSource'

/** The platform time every built line carries unless a test gives its own. */
const SENT = Date.parse('2026-12-13T20:00:00Z')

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
    // A live line as the sources deliver it: its time is the platform's own.
    timestamp: overrides.timestamp ?? SENT,
    platformTimestamp: true,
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

/**
 * The ban dependency as the platform side behaves once it has found its ban item: it asks
 * `proceed` immediately before sending and sends only on true.
 */
async function sendsIfPermitted(
  _channelId: string,
  _menuToken: string,
  proceed: () => boolean
): Promise<UnattendedBanResult> {
  return proceed() ? 'sent' : 'abandoned'
}

/** What the notice says when no ban item is safe to run unattended. */
const NO_SAFE_BAN = 'found no ban action that is safe to run here'

/** The permit argument of a ban call: AutoMod's own function, whatever it is. */
const PERMIT = expect.any(Function) as unknown

interface Harness {
  mod: AutoMod
  settings: PrebanSettings
  actions: ReturnType<typeof vi.fn>
  run: ReturnType<typeof vi.fn>
  emitted: ChatEvent[]
  /** Columns that have been closed; every other column counts as open. */
  closed: Set<string>
}

function harness(rules: BanRule[], overrides: Partial<PrebanSettings> = {}): Harness {
  const settings: PrebanSettings = { enabled: true, dryRun: false, rules, ...overrides }
  const actions = vi.fn().mockResolvedValue([BAN])
  const run = vi.fn(sendsIfPermitted)
  const emitted: ChatEvent[] = []
  const closed = new Set<string>()
  const mod = new AutoMod({
    settings: () => settings,
    getMessageActions: actions,
    runUnattendedBan: run,
    hasChannel: (channelId) => !closed.has(channelId),
    emit: (event) => emitted.push(event)
  })
  return { mod, settings, actions, run, emitted, closed }
}

interface Held<T> {
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

/** Make the next call of `mock` wait until the test settles it. */
function hold<T>(mock: ReturnType<typeof vi.fn>): Held<T> {
  const held: Held<T> = { resolve: () => {}, reject: () => {} }
  mock.mockImplementationOnce(
    () =>
      new Promise<T>((resolve, reject) => {
        held.resolve = resolve
        held.reject = reject
      })
  )
  return held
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

/** The moderator menu's items as the YouTube menu parser reports them. */
const YT_REMOVE: ChatAction = {
  id: 'DELETE',
  label: 'Remove',
  destructive: true,
  directModerate: true
}
const YT_TIMEOUT: ChatAction = {
  id: 'HOURGLASS',
  label: 'Put user in timeout',
  destructive: true,
  timeoutDurations: [10, 300, 86400]
}
const YT_HIDE: ChatAction = {
  id: 'REMOVE_CIRCLE',
  label: 'Hide user on this channel',
  destructive: true,
  directModerate: true
}
const YT_REPORT: ChatAction = { id: 'FLAG', label: 'Report', destructive: false }

describe('banAction', () => {
  it("selects Twitch's ban id on Twitch", () => {
    expect(banAction([YT_HIDE, BAN], 'twitch')).toBe(BAN)
  })

  it("selects YouTube's hide-user item: REMOVE_CIRCLE run as one direct moderation call", () => {
    expect(banAction([YT_REPORT, YT_REMOVE, YT_TIMEOUT, YT_HIDE], 'youtube')).toBe(YT_HIDE)
    // The label plays no part: the same item under another wording is still the one.
    const reworded: ChatAction = { ...YT_HIDE, label: 'Masquer l’utilisateur', destructive: false }
    expect(banAction([reworded], 'youtube')).toBe(reworded)
  })

  it('refuses a YouTube menu with two hide-user items: there is no telling which is meant', () => {
    expect(banAction([YT_HIDE, { ...YT_HIDE, label: 'Hide user' }], 'youtube')).toBeUndefined()
  })

  it('refuses REMOVE_CIRCLE on YouTube when the item is not a direct moderation call', () => {
    const behindDialog: ChatAction = {
      id: 'REMOVE_CIRCLE',
      label: 'Hide user on this channel',
      destructive: true
    }
    expect(banAction([behindDialog], 'youtube')).toBeUndefined()
  })

  it('never takes Remove, a timeout or an item that only reads like a ban, on YouTube', () => {
    // An earlier version fell back to any destructive item labelled "ban" or "hide"; a label is
    // not evidence of what an item does, so that fallback is gone.
    const labelled: ChatAction[] = [
      {
        id: 'NEW_ICON',
        label: 'Hide user on this channel',
        destructive: true,
        directModerate: true
      },
      { id: 'GAVEL', label: 'Ban', destructive: true, directModerate: true }
    ]
    expect(banAction([YT_REMOVE, YT_TIMEOUT, ...labelled], 'youtube')).toBeUndefined()
  })

  it('keeps each platform to its own item', () => {
    expect(banAction([YT_HIDE], 'twitch')).toBeUndefined()
    expect(banAction([BAN, { ...BAN, directModerate: true }], 'youtube')).toBeUndefined()
  })

  it('returns undefined for a viewer menu (report/block only) and an empty one', () => {
    expect(banAction([YT_REPORT], 'twitch')).toBeUndefined()
    expect(banAction([YT_REPORT], 'youtube')).toBeUndefined()
    expect(banAction([], 'youtube')).toBeUndefined()
  })

  it('never takes an item labelled as the undo, whatever else it carries', () => {
    for (const label of ['Unhide user on this channel', 'UNHIDE USER', 'Un-hide user', 'Unban']) {
      expect(banAction([{ ...YT_HIDE, label }], 'youtube')).toBeUndefined()
      expect(banAction([{ ...BAN, label }], 'twitch')).toBeUndefined()
    }
  })

  it('skips an undo item and still takes the real one beside it', () => {
    const unhide: ChatAction = { ...YT_HIDE, label: 'Unhide user on this channel' }
    expect(banAction([unhide, YT_HIDE], 'youtube')).toBe(YT_HIDE)
    expect(banAction([{ ...BAN, label: 'Unban user' }, BAN], 'twitch')).toBe(BAN)
  })

  it('does not take a label that merely starts with "un" for the undo', () => {
    const reworded: ChatAction = { ...YT_HIDE, label: 'Hide unwanted user' }
    expect(banAction([reworded], 'youtube')).toBe(reworded)
  })
})

describe('AutoMod', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false, note: 'from rae mods' }]

  it('bans a matching author on their first message and audits it', async () => {
    const h = harness(rules)
    await h.mod.onMessage('twitch:chan', message())
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', PERMIT)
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

  it('never actions a YouTube membership or gift card, though it is no system line', async () => {
    const h = harness(rules)
    const line = message({ platform: 'youtube' })
    for (const kind of ['membership', 'membership_gift'] as const) {
      await h.mod.onMessage('twitch:chan', { ...line, id: `card-${kind}`, highlight: { kind } })
    }
    expect(h.actions).not.toHaveBeenCalled()
    // The same author's Super Chat and plain line are still acted on.
    await h.mod.onMessage('twitch:chan', { ...line, highlight: { kind: 'superchat' } })
    expect(h.actions).toHaveBeenCalledTimes(1)
  })

  it('reports "can\'t moderate here" once per channel when the menu offers no ban', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValue([{ id: 'FLAG', label: 'Report', destructive: false }])
    await h.mod.onMessage('twitch:chan', message({ name: 'baduser' }))
    await h.mod.onMessage('twitch:chan', message({ name: 'baduserette' }))
    expect(h.run).not.toHaveBeenCalled()
    const notices = noticeTexts(h.emitted)
    expect(notices.filter((text) => text.includes(NO_SAFE_BAN))).toHaveLength(1)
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

  // Was: verdicts counted against the cap (5 verdicts, then a cap notice). The cap guards real
  // bans only, so verdicts no longer take slots: all 7 authors get one and the cap never trips.
  it('dry-run verdicts take no rate slot and dedupe per author', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }], { dryRun: true })
    for (let i = 0; i < 7; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    await h.mod.onMessage('twitch:chan', message({ name: 'user0', id: 'again' }))
    expect(h.run).not.toHaveBeenCalled()
    const notices = noticeTexts(h.emitted)
    expect(notices.filter((text) => text.includes('DRY RUN'))).toHaveLength(7)
    expect(notices.filter((text) => text.includes('rate cap'))).toHaveLength(0)
  })

  it('dry-run verdicts leave the whole rate budget to real bans', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }], { dryRun: true })
    for (let i = 0; i < 7; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    h.settings.dryRun = false
    for (let i = 10; i < 16; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    expect(h.run).toHaveBeenCalledTimes(5)
    expect(noticeTexts(h.emitted).filter((text) => text.includes('rate cap'))).toHaveLength(1)
  })

  it('still shows verdicts while real bans have used up the rate cap', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }])
    for (let i = 0; i < 5; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    h.settings.dryRun = true
    await h.mod.onMessage('twitch:chan', message({ name: 'user9' }))
    expect(h.run).toHaveBeenCalledTimes(5)
    expect(noticeTexts(h.emitted).at(-1)).toContain('DRY RUN — would ban "user9"')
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
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', PERMIT)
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
    // A menu without a ban is remembered for a minute (see "chats whose menu offers no ban").
    vi.setSystemTime(Date.now() + 61_000)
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

describe('AutoMod — a match is acted on only while what it was made under still holds', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false }]
  const VIEWER_MENU: ChatAction[] = [YT_REPORT]

  /** A match whose menu read is still under way. */
  function midMenu(h: Harness): { done: Promise<void>; menu: Held<ChatAction[]> } {
    const menu = hold<ChatAction[]>(h.actions)
    return { done: h.mod.onMessage('twitch:chan', message({ id: 'first' })), menu }
  }

  const changes: Record<string, (h: Harness) => void> = {
    'pre-ban is switched off': (h) => {
      h.settings.enabled = false
    },
    'the matching rule is removed': (h) => {
      h.settings.rules = []
    },
    'the column is closed': (h) => {
      h.closed.add('twitch:chan')
    },
    'the platform’s login changes': (h) => {
      h.mod.resetPermanentFailures('twitch')
    }
  }

  for (const [name, change] of Object.entries(changes)) {
    it(`sends no ban when ${name} while the menu is read`, async () => {
      const h = harness(rules)
      const { done, menu } = midMenu(h)
      change(h)
      menu.resolve([BAN])
      await done
      expect(h.run).not.toHaveBeenCalled()
      expect(h.emitted).toEqual([])
    })

    it(`says nothing about permissions when ${name} while the menu is read`, async () => {
      const h = harness(rules)
      const { done, menu } = midMenu(h)
      change(h)
      menu.resolve(VIEWER_MENU)
      await done
      expect(h.emitted).toEqual([])
    })
  }

  it('bans when nothing changed while the menu was read', async () => {
    const h = harness(rules)
    const { done, menu } = midMenu(h)
    menu.resolve([BAN])
    await done
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', PERMIT)
  })

  it('judges the author afresh on their next message after an abandoned match', async () => {
    const h = harness(rules)
    const { done, menu } = midMenu(h)
    h.mod.resetPermanentFailures('twitch')
    menu.resolve([BAN])
    await done
    await h.mod.onMessage('twitch:chan', message({ id: 'second' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(noticeTexts(h.emitted)).toEqual([expect.stringMatching(/^banned "baduser"/u)])
  })

  it('is not disturbed by a login change on the other platform or another column closing', async () => {
    const h = harness(rules)
    const { done, menu } = midMenu(h)
    h.mod.resetPermanentFailures('youtube')
    h.closed.add('twitch:other')
    menu.resolve([BAN])
    await done
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('bans under the rule that matches now when the first one was replaced mid-menu', async () => {
    const h = harness([{ pattern: 'baduser', isRegex: false, note: 'old list' }])
    const { done, menu } = midMenu(h)
    h.settings.rules = [{ pattern: '^bad', isRegex: true, note: 'new list' }]
    menu.resolve([BAN])
    await done
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(noticeTexts(h.emitted)).toEqual(['banned "baduser" (baduser) (rule "^bad" — new list)'])
  })

  it('sends no ban for a match still reading its menu when the channel gets paused', async () => {
    const h = harness([...rules, { pattern: 'otheruser', isRegex: false }])
    const first = hold<ChatAction[]>(h.actions)
    const second = hold<ChatAction[]>(h.actions)
    h.run.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
    const a = h.mod.onMessage('twitch:chan', message({ id: 'a' }))
    const b = h.mod.onMessage('twitch:chan', message({ id: 'b', name: 'otheruser' }))
    first.resolve([BAN])
    await a
    second.resolve([BAN])
    await b
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.emitted).toHaveLength(1)
  })

  it('a match made in dry run never bans, even with dry run switched off mid-menu', async () => {
    const h = harness(rules, { dryRun: true })
    const { done, menu } = midMenu(h)
    h.settings.dryRun = false
    menu.resolve([BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(noticeTexts(h.emitted)).toEqual([
      expect.stringMatching(/^DRY RUN — would ban "baduser"/u)
    ])

    // Dry run is off now: the author's next message is a real match.
    await h.mod.onMessage('twitch:chan', message({ id: 'second' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('a real match becomes a verdict when dry run is switched on mid-menu', async () => {
    const h = harness([{ pattern: 'user\\d+', isRegex: true }])
    const menu = hold<ChatAction[]>(h.actions)
    const done = h.mod.onMessage('twitch:chan', message({ name: 'user0' }))
    h.settings.dryRun = true
    menu.resolve([BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(noticeTexts(h.emitted)).toEqual([expect.stringMatching(/^DRY RUN — would ban "user0"/u)])

    // The verdict took no rate slot: five real bans still fit in the window.
    h.settings.dryRun = false
    for (let i = 1; i <= 5; i += 1) {
      await h.mod.onMessage('twitch:chan', message({ name: `user${i}` }))
    }
    expect(h.run).toHaveBeenCalledTimes(5)
  })

  // Pre-ban is switched off at every possible point of one match in turn (after the 1st, 2nd, …
  // time the settings are consulted). Whenever a ban goes out, the settings last consulted before
  // it must have had pre-ban on: no ban is sent on an older reading than the latest one taken.
  it('never bans on settings older than the last ones it read', async () => {
    const outcomes: boolean[] = []
    const sentWhileOff: number[] = []
    for (let offAfter = 1; offAfter <= 8; offAfter += 1) {
      let reads = 0
      let lastReadWasOn = false
      let sent = false
      const run = async (
        _channelId: string,
        _menuToken: string,
        proceed: () => boolean
      ): Promise<UnattendedBanResult> => {
        if (!proceed()) {
          return 'abandoned'
        }
        sent = true
        if (!lastReadWasOn) {
          sentWhileOff.push(offAfter)
        }
        return 'sent'
      }
      const mod = new AutoMod({
        settings: () => {
          reads += 1
          lastReadWasOn = reads <= offAfter
          return { enabled: lastReadWasOn, dryRun: false, rules }
        },
        getMessageActions: async () => [BAN],
        runUnattendedBan: run,
        emit: () => {}
      })
      await mod.onMessage('twitch:chan', message())
      outcomes.push(sent)
    }
    expect(sentWhileOff).toEqual([])
    // Both outcomes occur: switched off early enough nothing is sent, late enough the ban is.
    expect(outcomes[0]).toBe(false)
    expect(outcomes.at(-1)).toBe(true)
  })

  it('does not pause a channel on a refusal that answers for the previous login', async () => {
    const h = harness(rules)
    const ban = hold<void>(h.run)
    const done = h.mod.onMessage('twitch:chan', message({ id: 'first' }))
    await vi.advanceTimersByTimeAsync(0)
    h.mod.resetPermanentFailures('twitch')
    ban.reject(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
    await done
    expect(noticeTexts(h.emitted)).toEqual([
      'failed to ban "baduser" (baduser) (rule "baduser"): Forbidden'
    ])

    await h.mod.onMessage('twitch:chan', message({ id: 'second' }))
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^banned "baduser"/u)
  })
})

describe('AutoMod — failures that are not Errors', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false }]
  const FAILED = 'failed to ban "baduser" (baduser) (rule "baduser")'

  for (const reason of [null, undefined, 0, {}, { message: 42 }, new Error('')]) {
    it(`audits a ban rejected with ${JSON.stringify(reason) ?? 'undefined'} and retries later`, async () => {
      const h = harness(rules)
      h.run.mockRejectedValueOnce(reason)
      await expect(h.mod.onMessage('twitch:chan', message({ id: 'm1' }))).resolves.toBeUndefined()
      expect(noticeTexts(h.emitted)).toEqual([`${FAILED}: unknown error`])
      await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
      expect(h.run).toHaveBeenCalledTimes(2)
    })
  }

  it('audits a menu read rejected with null and retries later', async () => {
    const h = harness(rules)
    h.actions.mockRejectedValueOnce(null)
    await expect(h.mod.onMessage('twitch:chan', message({ id: 'm1' }))).resolves.toBeUndefined()
    expect(noticeTexts(h.emitted)).toEqual([`${FAILED}: unknown error`])
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('keeps the text of a string or a message-bearing object', async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce('socket closed')
    h.run.mockRejectedValueOnce({ message: 'gateway timeout', statusCode: 504 })
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(noticeTexts(h.emitted)).toEqual([
      `${FAILED}: socket closed`,
      `${FAILED}: gateway timeout`
    ])
  })

  it('pauses the channel on a 401/403 carried by a plain object, not on other statuses', async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce({ statusCode: 500 })
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    h.run.mockRejectedValueOnce({ statusCode: 401 })
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(noticeTexts(h.emitted).at(-1)).toContain('auto-mod is paused for this channel')
    await h.mod.onMessage('twitch:chan', message({ id: 'm3' }))
    expect(h.actions).toHaveBeenCalledTimes(2)
  })

  it('does not read a status given as text as a refusal', async () => {
    const h = harness(rules)
    h.run.mockRejectedValueOnce({ statusCode: '403' })
    await h.mod.onMessage('twitch:chan', message({ id: 'm1' }))
    await h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    expect(h.run).toHaveBeenCalledTimes(2)
  })
})

describe('AutoMod — YouTube menus', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false }]
  const YT = 'youtube:chan'
  const chatter = (id: string): ChatMessage =>
    message({ id, platform: 'youtube', author: { id: 'UCbbbbbbbbbbbbbbbbbbbbbb' } as never })
  const cantModerate = (h: Harness): string[] =>
    noticeTexts(h.emitted).filter((text) => text.includes(NO_SAFE_BAN))

  it('hides the user through the moderator menu’s hide-user item, and nothing else', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValue([YT_REPORT, YT_REMOVE, YT_TIMEOUT, YT_HIDE])
    await h.mod.onMessage(YT, chatter('m1'))
    expect(h.run.mock.calls).toEqual([[YT, 'tok', PERMIT]])
  })

  const refused: Record<string, ChatAction[]> = {
    'only Remove and timeout': [YT_REMOVE, YT_TIMEOUT],
    'a hide-user item that is not a direct moderation call': [
      YT_REMOVE,
      { id: 'REMOVE_CIRCLE', label: 'Hide user on this channel', destructive: true }
    ],
    'an item that only reads like hide-user': [
      { id: 'VISIBILITY_OFF', label: 'Hide user on this channel', destructive: true },
      { id: 'GAVEL', label: 'Ban', destructive: true, directModerate: true }
    ],
    'Twitch’s ban id': [BAN],
    'a viewer menu': [YT_REPORT],
    'an empty menu': []
  }

  for (const [name, menu] of Object.entries(refused)) {
    it(`sends nothing on ${name}, and says so once per channel`, async () => {
      const h = harness(rules)
      h.actions.mockResolvedValue(menu)
      await h.mod.onMessage(YT, chatter('m1'))
      await h.mod.onMessage(YT, chatter('m2'))
      await h.mod.onMessage('youtube:other', chatter('m3'))
      expect(h.run).not.toHaveBeenCalled()
      expect(cantModerate(h)).toHaveLength(2)
      expect(h.emitted).toHaveLength(2)
    })
  }

  it('a YouTube match made in dry run gives a verdict and sends nothing', async () => {
    const h = harness(rules, { dryRun: true })
    const menu = hold<ChatAction[]>(h.actions)
    const done = h.mod.onMessage(YT, chatter('m1'))
    h.settings.dryRun = false
    menu.resolve([YT_HIDE])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(noticeTexts(h.emitted)).toEqual([expect.stringMatching(/^DRY RUN — would ban/u)])
  })

  it('a YouTube login change abandons a YouTube match but not a Twitch one', async () => {
    const h = harness(rules)
    const ytMenu = hold<ChatAction[]>(h.actions)
    const twMenu = hold<ChatAction[]>(h.actions)
    const yt = h.mod.onMessage(YT, chatter('m1'))
    const tw = h.mod.onMessage('twitch:chan', message({ id: 'm2' }))
    h.mod.resetPermanentFailures('youtube')
    ytMenu.resolve([YT_HIDE])
    twMenu.resolve([BAN])
    await Promise.all([yt, tw])
    expect(h.run.mock.calls).toEqual([['twitch:chan', 'tok', PERMIT]])
  })

  it('sends nothing on an unhide item carried like hide-user, and says so once', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValue([YT_REMOVE, { ...YT_HIDE, label: 'Unhide user on this channel' }])
    await h.mod.onMessage(YT, chatter('m1'))
    await h.mod.onMessage(YT, chatter('m2'))
    expect(h.run).not.toHaveBeenCalled()
    expect(cantModerate(h)).toHaveLength(1)
  })
})

describe('AutoMod — the ban is permitted only at the moment it is sent', () => {
  const rules: BanRule[] = [{ pattern: 'user\\d+', isRegex: true }]
  const say = (h: Harness, n: number, channelId = 'twitch:chan'): Promise<void> =>
    h.mod.onMessage(channelId, message({ name: `user${n}` }))
  const bannedLines = (h: Harness): string[] =>
    noticeTexts(h.emitted).filter((text) => text.startsWith('banned'))

  interface Sending {
    done: Promise<void>
    /** The permit AutoMod handed over, as the platform side would ask it before sending. */
    permit: () => boolean
    finish: (result: UnattendedBanResult) => void
  }

  /** Start a match for `user0` and stop where the platform side is reading its menu again. */
  async function untilSending(h: Harness): Promise<Sending> {
    let permit: () => boolean = () => {
      throw new Error('the ban was never handed over')
    }
    let finish: (result: UnattendedBanResult) => void = () => {}
    h.run.mockImplementationOnce(
      (_channelId: string, _menuToken: string, proceed: () => boolean) => {
        permit = proceed
        return new Promise<UnattendedBanResult>((resolve) => {
          finish = resolve
        })
      }
    )
    const done = say(h, 0)
    await vi.advanceTimersByTimeAsync(0)
    return { done, permit: () => permit(), finish: (result) => finish(result) }
  }

  const changes: Record<string, (h: Harness) => void> = {
    'pre-ban is switched off': (h) => {
      h.settings.enabled = false
    },
    'the matching rule is removed': (h) => {
      h.settings.rules = []
    },
    'the column is closed': (h) => {
      h.closed.add('twitch:chan')
    },
    'the platform’s login changes': (h) => {
      h.mod.resetPermanentFailures('twitch')
    }
  }

  for (const [name, change] of Object.entries(changes)) {
    it(`withholds the permit when ${name} during the second menu read`, async () => {
      const h = harness(rules)
      const sending = await untilSending(h)
      change(h)
      expect(sending.permit()).toBe(false)
      sending.finish('abandoned')
      await sending.done
      expect(h.emitted).toEqual([])
    })
  }

  // Dry run switched on by the user, or by a failed save keeping only its de-escalating part.
  it('withholds the permit and records a verdict when dry run is switched on during the second menu read', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    h.settings.dryRun = true
    expect(sending.permit()).toBe(false)
    sending.finish('abandoned')
    await sending.done
    expect(noticeTexts(h.emitted)).toEqual([expect.stringMatching(/^DRY RUN — would ban "user0"/u)])

    // The verdict took no rate slot: five real bans still fit once dry run is off again.
    h.settings.dryRun = false
    for (let n = 1; n <= 5; n += 1) {
      await say(h, n)
    }
    expect(bannedLines(h)).toHaveLength(5)
  })

  it('withholds a retried permit when dry run was switched on after the first one', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    expect(sending.permit()).toBe(true)
    // The first request was refused and recovered; the platform side asks again before resending.
    h.settings.dryRun = true
    expect(sending.permit()).toBe(false)
    sending.finish('abandoned')
    await sending.done
    expect(bannedLines(h)).toEqual([])
    expect(noticeTexts(h.emitted)).toEqual([expect.stringMatching(/^DRY RUN — would ban "user0"/u)])
  })

  it('names the rule the permit matched when the rule was replaced during the second menu read', async () => {
    const h = harness([{ pattern: 'user0', isRegex: false, note: 'old list' }])
    const sending = await untilSending(h)
    h.settings.rules = [{ pattern: '^user', isRegex: true, note: 'new list' }]
    expect(sending.permit()).toBe(true)
    sending.finish('sent')
    await sending.done
    expect(bannedLines(h)).toEqual(['banned "user0" (user0) (rule "^user" — new list)'])
  })

  it('withholds the permit once the channel was paused during the second menu read', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    h.run.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
    await say(h, 1)
    expect(sending.permit()).toBe(false)
    sending.finish('abandoned')
    await sending.done
    expect(bannedLines(h)).toEqual([])
  })

  it('gives the permit when nothing changed, and records the ban once it is sent', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    expect(sending.permit()).toBe(true)
    expect(bannedLines(h)).toEqual([])
    sending.finish('sent')
    await sending.done
    expect(bannedLines(h)).toHaveLength(1)
  })

  it('forgets an abandoned ban: the author’s next message is judged afresh', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    h.settings.enabled = false
    sending.permit()
    sending.finish('abandoned')
    await sending.done

    h.settings.enabled = true
    await say(h, 0)
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(bannedLines(h)).toHaveLength(1)
  })

  it('takes one rate slot for one ban however often the permit is asked', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    expect([sending.permit(), sending.permit(), sending.permit()]).toEqual([true, true, true])
    sending.finish('sent')
    await sending.done

    for (let n = 1; n <= 5; n += 1) {
      await say(h, n)
    }
    // One slot went to user0, four to user1..user4; user5 is over the cap of five.
    expect(bannedLines(h)).toHaveLength(5)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^rate cap reached/u)
  })

  // Was: user1..user5 all read their menus while user0's ban was under way, so six matches started
  // for five slots and user0's permit found the cap full. A match under way now holds its place
  // under the cap from the start: user5 is turned away, and user0's permit is given.
  it('keeps a place under the rate cap for a ban still under way', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    for (let n = 1; n <= 5; n += 1) {
      await say(h, n)
    }
    expect(bannedLines(h)).toHaveLength(4)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^rate cap reached .* "user5" was NOT actioned/u)
    expect(h.actions).toHaveBeenCalledTimes(5)
    expect(sending.permit()).toBe(true)
    sending.finish('sent')
    await sending.done
    expect(bannedLines(h)).toHaveLength(5)
  })

  it('counts a ban whose request is still out once, as its rate slot', async () => {
    const h = harness(rules)
    const sending = await untilSending(h)
    expect(sending.permit()).toBe(true)
    for (let n = 1; n <= 5; n += 1) {
      await say(h, n)
    }
    // user0's slot and four more: user1..user4 are banned, user5 is over the cap.
    expect(bannedLines(h)).toHaveLength(4)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^rate cap reached .* "user5" was NOT actioned/u)
    sending.finish('sent')
    await sending.done
    expect(bannedLines(h)).toHaveLength(5)
  })

  it('says a ban the platform could not confirm, and tries the author again next time', async () => {
    const h = harness(rules)
    h.run.mockImplementationOnce(
      async (_channelId: string, _menuToken: string, proceed: () => boolean) =>
        proceed() ? 'unconfirmed' : 'abandoned'
    )
    await say(h, 0)
    expect(bannedLines(h)).toEqual([])
    expect(noticeTexts(h.emitted)).toEqual([
      'ban not confirmed for "user0" (user0) (rule "user\\d+") — check the chat; their next message tries again'
    ])

    // Not remembered as banned: the next message is acted on again.
    await say(h, 0)
    expect(h.run).toHaveBeenCalledTimes(2)
    expect(bannedLines(h)).toHaveLength(1)
  })

  it('says once per channel when no safe ban item is found on the second read', async () => {
    const h = harness(rules)
    h.run.mockResolvedValue('refused')
    for (let n = 0; n < 6; n += 1) {
      await say(h, n)
    }
    await say(h, 0, 'twitch:other')
    expect(bannedLines(h)).toEqual([])
    expect(noticeTexts(h.emitted).filter((text) => text.includes(NO_SAFE_BAN))).toHaveLength(2)
    expect(h.emitted).toHaveLength(2)

    // Nothing was remembered and no rate slot was used: the same authors can still be banned.
    h.run.mockImplementation(sendsIfPermitted)
    for (let n = 0; n < 5; n += 1) {
      await say(h, n)
    }
    expect(bannedLines(h)).toHaveLength(5)
  })
})

describe('AutoMod — chats whose menu offers no ban', () => {
  const rules: BanRule[] = [{ pattern: 'user\\d+', isRegex: true }]
  const sayIn = (h: Harness, channelId: string, n: number): Promise<void> =>
    h.mod.onMessage(channelId, message({ name: `user${n}` }))
  const say = (h: Harness, n: number): Promise<void> => sayIn(h, 'twitch:chan', n)
  const verdicts = (h: Harness): number =>
    noticeTexts(h.emitted).filter((text) => text.startsWith('DRY RUN')).length
  const noBanNotices = (h: Harness): number =>
    noticeTexts(h.emitted).filter((text) => text.includes(NO_SAFE_BAN)).length

  it('reads a menu for every match in a busy chat', async () => {
    const h = harness(rules, { dryRun: true })
    for (let n = 0; n < 40; n += 1) {
      await say(h, n)
    }
    expect(h.actions).toHaveBeenCalledTimes(40)
    expect(verdicts(h)).toBe(40)
  })

  it('remembers for a minute that a chat’s menu offers no ban, then reads it again', async () => {
    const h = harness(rules)
    // A viewer's menu, read and parsed: nothing in it bans.
    h.actions.mockResolvedValue([{ id: 'FLAG', label: 'Report', destructive: false }])
    for (let n = 0; n < 5; n += 1) {
      await say(h, n)
    }
    expect(h.actions).toHaveBeenCalledTimes(1)
    expect(noBanNotices(h)).toBe(1)

    // The account was made a moderator meanwhile: after the minute the next match reads and bans.
    vi.setSystemTime(Date.now() + 61_000)
    h.actions.mockResolvedValue([BAN])
    await say(h, 5)
    expect(h.actions).toHaveBeenCalledTimes(2)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^banned "user5"/u)
  })

  it('does not remember a menu that could not be read', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValue(undefined)
    for (let n = 0; n < 3; n += 1) {
      await say(h, n)
    }
    expect(h.actions).toHaveBeenCalledTimes(3)
    expect(h.run).not.toHaveBeenCalled()
    expect(noBanNotices(h)).toBe(1)
  })

  it('forgets it when the platform’s login changes', async () => {
    const h = harness(rules)
    h.actions.mockResolvedValueOnce([])
    await say(h, 0)
    h.mod.resetPermanentFailures('twitch')
    await say(h, 1)
    expect(h.actions).toHaveBeenCalledTimes(2)
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('keeps it per chat, and forgets it when the column closes', async () => {
    const h = harness(rules)
    h.actions.mockImplementation(async (channelId: string) =>
      channelId === 'twitch:chan' ? [] : [BAN]
    )
    await sayIn(h, 'twitch:chan', 0)
    await sayIn(h, 'twitch:other', 1)
    await sayIn(h, 'twitch:chan', 2)
    expect(h.actions.mock.calls.map(([channelId]: unknown[]) => channelId)).toEqual([
      'twitch:chan',
      'twitch:other'
    ])
    expect(h.run.mock.calls).toEqual([['twitch:other', 'tok', PERMIT]])

    // Reopened under the same id, the column reads its menu again.
    h.mod.retainChannels(['twitch:other'])
    await sayIn(h, 'twitch:chan', 3)
    expect(h.actions).toHaveBeenCalledTimes(3)
  })
})

describe('AutoMod — how many matches read their menu at once', () => {
  const rules: BanRule[] = [{ pattern: 'user\\d+', isRegex: true }]
  const sayIn = (h: Harness, channelId: string, n: number): Promise<void> =>
    h.mod.onMessage(channelId, message({ name: `user${n}` }))
  const say = (h: Harness, n: number): Promise<void> => sayIn(h, 'twitch:chan', n)
  const lines = (h: Harness, start: string): string[] =>
    noticeTexts(h.emitted).filter((text) => text.startsWith(start))

  /** Make every later menu read wait; each waiting read's answer is settled through the list. */
  function holdMenus(h: Harness): Array<Held<ChatAction[] | undefined>> {
    const held: Array<Held<ChatAction[] | undefined>> = []
    h.actions.mockImplementation(
      () =>
        new Promise<ChatAction[] | undefined>((resolve, reject) => {
          held.push({ resolve, reject })
        })
    )
    return held
  }

  /** Matches `from`..`to` arriving together, before any menu read has answered. */
  function raid(h: Harness, from: number, to: number, channelId = 'twitch:chan'): Promise<void> {
    const handling: Array<Promise<void>> = []
    for (let n = from; n <= to; n += 1) {
      handling.push(sayIn(h, channelId, n))
    }
    return Promise.all(handling).then(() => undefined)
  }

  it('starts no more menu reads in a raid than the rate cap can act on, and says so once', async () => {
    const h = harness(rules)
    const menus = holdMenus(h)
    const done = raid(h, 0, 19)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.actions).toHaveBeenCalledTimes(5)
    expect(lines(h, 'rate cap reached')).toHaveLength(1)

    for (const menu of menus) {
      menu.resolve([BAN])
    }
    await done
    expect(lines(h, 'banned')).toHaveLength(5)
    expect(lines(h, 'rate cap reached')).toHaveLength(1)

    // A turned-away match is not remembered: past the window, that author's next message bans.
    vi.setSystemTime(Date.now() + 61_000)
    h.actions.mockResolvedValue([BAN])
    await say(h, 12)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^banned "user12"/u)
  })

  it('counts bans already sent with the matches still reading their menu', async () => {
    const h = harness(rules)
    for (let n = 0; n < 3; n += 1) {
      await say(h, n)
    }
    const menus = holdMenus(h)
    const done = raid(h, 3, 9)
    await vi.advanceTimersByTimeAsync(0)
    // Three bans went out this minute, so two more matches may read; the rest are turned away.
    expect(h.actions).toHaveBeenCalledTimes(5)
    for (const menu of menus) {
      menu.resolve([BAN])
    }
    await done
    expect(lines(h, 'banned')).toHaveLength(5)
  })

  it('reads at most five menus at once in dry run, and frees a place as each read ends', async () => {
    const h = harness(rules, { dryRun: true })
    const menus = holdMenus(h)
    const done = raid(h, 0, 19)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.actions).toHaveBeenCalledTimes(5)
    expect(lines(h, 'rate cap reached')).toHaveLength(1)

    menus[0]?.resolve([BAN])
    await vi.advanceTimersByTimeAsync(0)
    const late = say(h, 30)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.actions).toHaveBeenCalledTimes(6)
    for (const menu of menus.slice(1)) {
      menu.resolve([BAN])
    }
    await Promise.all([done, late])
    expect(lines(h, 'DRY RUN')).toHaveLength(6)
  })

  // Every way a match can end gives its place back. A leaked place would leave fewer than five
  // reads for the next raid. Each case ends one match in `twitch:chan`; the raid that follows,
  // past the rate window, is in another chat.
  const endings: Record<string, (h: Harness) => Promise<void>> = {
    'is abandoned after the menu read': async (h) => {
      const menu = hold<ChatAction[]>(h.actions)
      const done = say(h, 0)
      h.settings.enabled = false
      menu.resolve([BAN])
      await done
      h.settings.enabled = true
    },
    'finds no ban in the menu': async (h) => {
      h.actions.mockResolvedValueOnce([])
      await say(h, 0)
    },
    'could not read the menu': async (h) => {
      h.actions.mockResolvedValueOnce(undefined)
      await say(h, 0)
    },
    'had its menu read rejected': async (h) => {
      h.actions.mockRejectedValueOnce(new Error('menu read failed'))
      await say(h, 0)
    },
    'became a dry-run verdict': async (h) => {
      const menu = hold<ChatAction[]>(h.actions)
      const done = say(h, 0)
      h.settings.dryRun = true
      menu.resolve([BAN])
      await done
      h.settings.dryRun = false
    },
    'was sent': async (h) => {
      await say(h, 0)
    },
    'was sent but not confirmed': async (h) => {
      h.run.mockImplementationOnce(
        async (_channelId: string, _menuToken: string, proceed: () => boolean) =>
          proceed() ? 'unconfirmed' : 'abandoned'
      )
      await say(h, 0)
    },
    'was abandoned by the platform side': async (h) => {
      h.run.mockResolvedValueOnce('abandoned')
      await say(h, 0)
    },
    'was refused by the platform side': async (h) => {
      h.run.mockResolvedValueOnce('refused')
      await say(h, 0)
    },
    'had its ban rejected': async (h) => {
      h.run.mockRejectedValueOnce(new Error('Helix hiccup'))
      await say(h, 0)
    },
    'had its ban refused with 403': async (h) => {
      h.run.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
      await say(h, 0)
    }
  }

  for (const [name, end] of Object.entries(endings)) {
    it(`gives its place back when a match ${name}`, async () => {
      const h = harness(rules)
      await end(h)
      const before = h.actions.mock.calls.length
      vi.setSystemTime(Date.now() + 61_000)
      const menus = holdMenus(h)
      const done = raid(h, 1, 6, 'twitch:other')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.actions.mock.calls.length - before).toBe(5)
      for (const menu of menus) {
        menu.resolve([BAN])
      }
      await done
    })
  }

  const dryRunEndings: Record<string, (h: Harness) => Promise<void>> = {
    'gave its verdict': async (h) => {
      await say(h, 0)
    },
    'finds no ban in the menu': async (h) => {
      h.actions.mockResolvedValueOnce([])
      await say(h, 0)
    },
    'could not read the menu': async (h) => {
      h.actions.mockResolvedValueOnce(undefined)
      await say(h, 0)
    },
    'had its menu read rejected': async (h) => {
      h.actions.mockRejectedValueOnce(new Error('menu read failed'))
      await say(h, 0)
    },
    'is abandoned after the menu read': async (h) => {
      const menu = hold<ChatAction[]>(h.actions)
      const done = say(h, 0)
      h.settings.enabled = false
      menu.resolve([BAN])
      await done
      h.settings.enabled = true
    }
  }

  for (const [name, end] of Object.entries(dryRunEndings)) {
    it(`gives its place back when a dry-run match ${name}`, async () => {
      const h = harness(rules, { dryRun: true })
      await end(h)
      const before = h.actions.mock.calls.length
      const menus = holdMenus(h)
      const done = raid(h, 1, 6, 'twitch:other')
      await vi.advanceTimersByTimeAsync(0)
      expect(h.actions.mock.calls.length - before).toBe(5)
      for (const menu of menus) {
        menu.resolve([BAN])
      }
      await done
    })
  }
})

describe('AutoMod — how many authors it remembers per chat', () => {
  const rules: BanRule[] = [{ pattern: 'user\\d+', isRegex: true }]
  const PER_CHAT = 10_000
  const say = (h: Harness, channelId: string, n: number): Promise<void> =>
    h.mod.onMessage(channelId, message({ name: `user${n}` }))
  const verdictsFor = (h: Harness, n: number): number =>
    noticeTexts(h.emitted).filter((text) => text.startsWith(`DRY RUN — would ban "user${n}"`))
      .length

  /** Ban authors `from`..`to` for real, moving the clock on so the rate cap never trips. */
  async function banAll(h: Harness, from: number, to: number): Promise<void> {
    for (let n = from; n <= to; n += 1) {
      if ((n - from) % 5 === 0) {
        vi.setSystemTime(Date.now() + 61_000)
      }
      await say(h, 'twitch:chan', n)
    }
  }

  it('forgets a chat’s oldest verdict once it holds more than 10,000', async () => {
    const h = harness(rules, { dryRun: true })
    await say(h, 'twitch:other', 0)
    for (let n = 0; n < PER_CHAT; n += 1) {
      await say(h, 'twitch:chan', n)
    }
    vi.setSystemTime(Date.now() + 61_000)
    expect(noticeTexts(h.emitted).filter((text) => text.startsWith('DRY RUN'))).toHaveLength(
      PER_CHAT + 1
    )
    // Exactly at the limit nobody is forgotten yet.
    await say(h, 'twitch:chan', 0)
    expect(verdictsFor(h, 0)).toBe(2)

    await say(h, 'twitch:chan', PER_CHAT)
    await say(h, 'twitch:chan', PER_CHAT)
    await say(h, 'twitch:chan', 1)
    await say(h, 'twitch:chan', 0)
    // user0 was the oldest in this chat and gets a verdict again; user1 and the newest do not.
    expect(verdictsFor(h, 0)).toBe(3)
    expect(verdictsFor(h, 1)).toBe(1)
    expect(verdictsFor(h, PER_CHAT)).toBe(1)

    // The other chat holds one author and keeps them.
    await say(h, 'twitch:other', 0)
    expect(verdictsFor(h, 0)).toBe(3)
  })

  it('forgets the oldest banned author past 10,000; the cap still governs a re-ban', async () => {
    const h = harness(rules)
    await banAll(h, 0, PER_CHAT)
    expect(h.run).toHaveBeenCalledTimes(PER_CHAT + 1)

    // The newest author is still remembered; nothing is sent for them again.
    vi.setSystemTime(Date.now() + 61_000)
    await say(h, 'twitch:chan', PER_CHAT)
    expect(h.run).toHaveBeenCalledTimes(PER_CHAT + 1)

    // Five new bans fill the window. user0 has been forgotten, but the cap still holds them back.
    await banAll(h, PER_CHAT + 1, PER_CHAT + 5)
    await say(h, 'twitch:chan', 0)
    expect(h.run).toHaveBeenCalledTimes(PER_CHAT + 6)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^rate cap reached/u)

    // Once the window clears they are banned again.
    vi.setSystemTime(Date.now() + 61_000)
    await say(h, 'twitch:chan', 0)
    expect(h.run).toHaveBeenCalledTimes(PER_CHAT + 7)
    expect(noticeTexts(h.emitted).at(-1)).toMatch(/^banned "user0"/u)
  })

  it('forgets a chat’s verdicts when its column closes, and keeps the open chats’', async () => {
    const h = harness(rules, { dryRun: true })
    await say(h, 'twitch:chan', 0)
    await say(h, 'twitch:other', 1)
    await say(h, 'twitch:chan', 0)
    await say(h, 'twitch:other', 1)
    expect([verdictsFor(h, 0), verdictsFor(h, 1)]).toEqual([1, 1])

    h.mod.retainChannels(['twitch:other'])
    await say(h, 'twitch:chan', 0)
    await say(h, 'twitch:other', 1)
    expect([verdictsFor(h, 0), verdictsFor(h, 1)]).toEqual([2, 1])
  })

  it('forgets a chat’s banned authors when its column closes, and keeps the open chats’', async () => {
    const h = harness(rules)
    await say(h, 'twitch:chan', 0)
    await say(h, 'twitch:other', 1)
    h.mod.retainChannels(['twitch:other'])
    await say(h, 'twitch:other', 1)
    expect(h.run).toHaveBeenCalledTimes(2)
    await say(h, 'twitch:chan', 0)
    expect(h.run.mock.calls).toEqual([
      ['twitch:chan', 'tok', PERMIT],
      ['twitch:other', 'tok', PERMIT],
      ['twitch:chan', 'tok', PERMIT]
    ])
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
    disableFlagging: ReturnType<typeof vi.fn>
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
    const disableFlagging = vi.fn()
    const actions = vi.fn().mockResolvedValue([BAN])
    const run = vi.fn(sendsIfPermitted)
    const emitted: ChatEvent[] = []
    const open = new Set(['twitch:chan'])
    const mod = new AutoMod({
      settings: () => preban,
      accountAge: () => age,
      ages: { lookup, disableFlagging },
      hasChannel: (channelId) => open.has(channelId),
      getMessageActions: actions,
      runUnattendedBan: run,
      emit: (event) => emitted.push(event)
    })
    return { mod, age, preban, lookup, disableFlagging, actions, run, emitted, open }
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
        reason: 'account under 7 days old'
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
    expect(h.disableFlagging).toHaveBeenCalledTimes(1)
  })

  it('does not flag or look up an author again once a moderator cleared the flag', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.mod.clearAgeFlag('twitch:chan', '4242', true)
    expect(h.mod.flagReasonFor('twitch:chan', '4242')).toBeUndefined()
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-clear' }))
    expect(h.lookup).toHaveBeenCalledTimes(1)
    expect(flags(h)).toHaveLength(1)
  })

  it('clears a flag in its own chat only', async () => {
    const h = ageHarness()
    h.open.add('twitch:other')
    await h.mod.onMessage('twitch:chan', fresh())
    await h.mod.onMessage('twitch:other', fresh({ channelId: 'twitch:other' }))
    h.mod.clearAgeFlag('twitch:chan', '4242', true)
    expect(h.mod.flagReasonFor('twitch:other', '4242')).toBe('account under 7 days old')
  })

  // Only a watchlist term was cleared: nobody has seen, let alone reviewed, the account's age.
  it('can still flag an author whose clear came before any age flag', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const pending = h.mod.onMessage('twitch:chan', fresh())
    h.mod.clearAgeFlag('twitch:chan', '4242', false)
    release(YOUNG)
    await pending
    expect(flags(h)).toHaveLength(1)
  })

  // Switching off and on forgets the flag here, but its rows still show it in the panel.
  it('remembers a clear of a flag that outlived an off and on, a running lookup included', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.age.enabled = false
    h.mod.applyAccountAge()
    h.age.enabled = true
    h.mod.applyAccountAge()
    const release = holdNextLookup(h)
    const pending = h.mod.onMessage('twitch:chan', fresh({ id: 'after-on' }))
    h.mod.clearAgeFlag('twitch:chan', '4242', true)
    release(YOUNG)
    await pending
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-clear' }))
    expect(flags(h)).toHaveLength(1)
  })

  it('forgets a cleared flag when the column closes', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.mod.clearAgeFlag('twitch:chan', '4242', true)
    h.mod.retainChannels([])
    h.mod.retainChannels(['twitch:chan'])
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-reopen' }))
    expect(flags(h)).toHaveLength(2)
  })

  it('forgets a cleared flag when flagging is switched off', async () => {
    const h = ageHarness()
    await h.mod.onMessage('twitch:chan', fresh())
    h.mod.clearAgeFlag('twitch:chan', '4242', true)
    h.age.enabled = false
    h.mod.applyAccountAge()
    h.age.enabled = true
    h.mod.applyAccountAge()
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-off' }))
    expect(flags(h)).toHaveLength(2)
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

  // The stale lookup answers "young", the fresh one "not found": no flag means the stale answer
  // was ignored and the fresh one decided.
  it('gives a reopened column a fresh lookup, and ignores the closed one’s', async () => {
    const h = ageHarness({ ok: false, reason: 'not-found' })
    const release = holdNextLookup(h)
    const old = h.mod.onMessage('twitch:chan', fresh())
    h.mod.retainChannels([])
    h.mod.retainChannels(['twitch:chan'])
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-reopen' }))
    expect(h.lookup).toHaveBeenCalledTimes(2)
    release(YOUNG)
    await old
    expect(flags(h)).toEqual([])
  })

  it('caps flags at 10,000 per chat, dropping that chat’s least recent first', async () => {
    const PER_CHAT = 10_000
    const h = ageHarness()
    h.open.add('twitch:other')
    const by = (authorId: string): ChatMessage =>
      fresh({
        id: `m-${authorId}`,
        author: {
          id: authorId,
          name: 'newbie',
          displayName: 'newbie',
          badges: [],
          roles: { broadcaster: false, moderator: false }
        }
      })
    await h.mod.onMessage('twitch:other', by('1'))
    for (let n = 0; n < PER_CHAT; n += 1) {
      await h.mod.onMessage('twitch:chan', by(`${n}`))
    }
    // Exactly at the limit in twitch:chan nobody is forgotten, and the other chat's author is not
    // counted against it. Reading author 0 makes them the chat's most recently active.
    expect(h.mod.flagReasonFor('twitch:chan', '0')).toBe('account under 7 days old')
    expect(h.mod.flagReasonFor('twitch:other', '1')).toBe('account under 7 days old')

    await h.mod.onMessage('twitch:chan', by(`${PER_CHAT}`))
    expect(h.mod.flagReasonFor('twitch:chan', '1')).toBeUndefined()
    expect(h.mod.flagReasonFor('twitch:chan', '0')).toBe('account under 7 days old')
    expect(h.mod.flagReasonFor('twitch:chan', '2')).toBe('account under 7 days old')
    // Author 0 and then 2 were read since: author 3 goes next.
    await h.mod.onMessage('twitch:chan', by(`${PER_CHAT + 1}`))
    expect(h.mod.flagReasonFor('twitch:chan', '3')).toBeUndefined()
    expect(h.mod.flagReasonFor('twitch:chan', '0')).toBe('account under 7 days old')
    expect(h.mod.flagReasonFor('twitch:chan', `${PER_CHAT + 1}`)).toBe('account under 7 days old')
    expect(h.mod.flagReasonFor('twitch:other', '1')).toBe('account under 7 days old')

    // A closed chat's flags are forgotten; the open chat keeps its own.
    h.mod.retainChannels(['twitch:chan'])
    expect(h.mod.flagReasonFor('twitch:other', '1')).toBeUndefined()
    expect(h.mod.flagReasonFor('twitch:chan', '0')).toBe('account under 7 days old')
  })

  it('looks an author up afresh after a login change on that platform', async () => {
    const h = ageHarness({ ok: false, reason: 'not-found' })
    const release = holdNextLookup(h)
    const old = h.mod.onMessage('twitch:chan', fresh())
    h.mod.resetPermanentFailures('twitch')
    await h.mod.onMessage('twitch:chan', fresh({ id: 'after-login' }))
    expect(h.lookup).toHaveBeenCalledTimes(2)
    release(YOUNG)
    await old
    expect(flags(h)).toEqual([])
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

  /** Makes the next menu read wait until the returned function is called. */
  function holdNextMenu(h: AgeHarness): () => void {
    let open: (actions: ChatAction[]) => void = () => {}
    h.actions.mockImplementationOnce(
      () =>
        new Promise<ChatAction[]>((resolve) => {
          open = resolve
        })
    )
    return () => open([BAN])
  }

  it('does not flag an author whose ban still waits for its menu', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const lookup = h.mod.onMessage('twitch:chan', fresh())
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    const openMenu = holdNextMenu(h)
    const ban = h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    release(YOUNG)
    await lookup
    expect(flags(h)).toEqual([])
    openMenu()
    await ban
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([])
  })

  // A match that ends as a dry-run verdict leaves the author neither banned nor pending: only the
  // match itself having ended the lookup keeps its answer from flagging them.
  it('ends an author’s age lookup when a name rule matches them', async () => {
    const h = ageHarness()
    const release = holdNextLookup(h)
    const lookup = h.mod.onMessage('twitch:chan', fresh())
    h.preban.enabled = true
    h.preban.dryRun = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    expect(h.run).not.toHaveBeenCalled()
    release(YOUNG)
    await lookup
    expect(flags(h)).toEqual([])
    // The rule is gone: the author's next line is looked up afresh, and flagged.
    h.preban.rules = []
    await h.mod.onMessage('twitch:chan', fresh({ id: 'third' }))
    expect(h.lookup).toHaveBeenCalledTimes(2)
    expect(flags(h)).toHaveLength(1)
  })

  it('still flags from a running lookup when a rule matches in a paused channel', async () => {
    const h = ageHarness()
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'spammer', isRegex: false }]
    h.run.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
    await h.mod.onMessage('twitch:chan', message({ name: 'spammer' }))
    expect(noticeTexts(h.emitted).at(-1)).toContain('auto-mod is paused for this channel')
    const release = holdNextLookup(h)
    const lookup = h.mod.onMessage('twitch:chan', fresh())
    // Pre-ban is paused here: the match decides nothing, so it must not end the lookup either.
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    expect(h.lookup).toHaveBeenCalledTimes(1)
    expect(h.run).toHaveBeenCalledTimes(1)
    release(YOUNG)
    await lookup
    expect(flags(h)).toHaveLength(1)
  })

  // The lookup here starts after the match (the rule was removed meanwhile), so the match could
  // not end it: the ban still under way is what holds the flag back.
  it('does not flag from a lookup that answers while a ban is under way', async () => {
    const h = ageHarness()
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    const openMenu = holdNextMenu(h)
    const ban = h.mod.onMessage('twitch:chan', fresh())
    h.preban.rules = []
    await h.mod.onMessage('twitch:chan', fresh({ id: 'second' }))
    expect(h.lookup).toHaveBeenCalledTimes(1)
    expect(flags(h)).toEqual([])
    openMenu()
    await ban
    // The match was abandoned with its rule; the author's next line is judged afresh.
    expect(h.run).not.toHaveBeenCalled()
    await h.mod.onMessage('twitch:chan', fresh({ id: 'third' }))
    expect(flags(h)).toHaveLength(1)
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

  it('lets a matching name rule decide, without looking up the age', async () => {
    const h = ageHarness()
    h.preban.enabled = true
    h.preban.rules = [{ pattern: 'newbie', isRegex: false }]
    await h.mod.onMessage('twitch:chan', fresh())
    expect(h.lookup).not.toHaveBeenCalled()
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', PERMIT)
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
    expect(h.run).toHaveBeenCalledWith('twitch:chan', 'tok', PERMIT)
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

  it('looks nobody up for a line without a platform time, a built id, or an old time', async () => {
    const h = ageHarness()
    const { platformTimestamp: _dropped, ...untimed } = fresh({ id: 'untimed' })
    await h.mod.onMessage('twitch:chan', untimed)
    await h.mod.onMessage('twitch:chan', { ...fresh({ id: 'built' }), syntheticId: true })
    await h.mod.onMessage('twitch:chan', { ...fresh({ id: 'old' }), timestamp: NOW - 121_000 })
    expect(h.lookup).not.toHaveBeenCalled()
    // The same author's next ordinary line is looked up: nothing above was remembered.
    await h.mod.onMessage('twitch:chan', fresh({ id: 'ordinary' }))
    expect(h.lookup).toHaveBeenCalledTimes(1)
  })
})

describe('AutoMod — only recent live lines with the platform’s own time are acted on', () => {
  const rules: BanRule[] = [{ pattern: 'baduser', isRegex: false }]
  const CHAT = 'twitch:chan'
  const at = (timestamp: number, over: Parameters<typeof message>[0] = {}): ChatMessage =>
    message({ timestamp, ...over })
  /** A line by someone no rule matches, which only moves the chat's newest time. */
  const bystander = (timestamp: number, over: Parameters<typeof message>[0] = {}): ChatMessage =>
    at(timestamp, { name: 'bystander', id: `by-${timestamp}`, ...over })

  it('refuses a line whose time is not the platform’s own', async () => {
    const h = harness(rules)
    const { platformTimestamp: _dropped, ...untimed } = message()
    await h.mod.onMessage(CHAT, untimed)
    expect(h.actions).not.toHaveBeenCalled()
    expect(h.emitted).toEqual([])
  })

  it('refuses a line whose id was built from its content', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, { ...message(), syntheticId: true })
    expect(h.actions).not.toHaveBeenCalled()
  })

  it('refuses the YouTube snapshot and the Twitch backlog', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, { ...message(), snapshot: true })
    await h.mod.onMessage(CHAT, message({ backlog: true }))
    expect(h.actions).not.toHaveBeenCalled()
  })

  it('acts on a line exactly 120 s behind the chat’s newest, and refuses one beyond', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, bystander(SENT))
    await h.mod.onMessage(CHAT, at(SENT - 120_001, { id: 'beyond' }))
    expect(h.actions).not.toHaveBeenCalled()
    await h.mod.onMessage(CHAT, at(SENT - 120_000, { id: 'edge' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a day fast', 86_400_000],
    ['a day slow', -86_400_000]
  ])('decides the same with the local clock %s', async (_, skew) => {
    vi.setSystemTime(SENT + skew)
    const h = harness(rules)
    await h.mod.onMessage(CHAT, bystander(SENT))
    await h.mod.onMessage(CHAT, at(SENT - 600_000, { id: 'old' }))
    expect(h.actions).not.toHaveBeenCalled()
    await h.mod.onMessage(CHAT, at(SENT + 1000, { id: 'current' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('acts on a chat’s first line however old its time is', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, at(SENT - 86_400_000))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('judges the same author afresh on a recent line after refusing an old one', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, bystander(SENT))
    await h.mod.onMessage(CHAT, at(SENT - 600_000, { id: 'old' }))
    await h.mod.onMessage(CHAT, at(SENT, { id: 'recent' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.run).toHaveBeenCalledWith(CHAT, 'tok', PERMIT)
  })

  it('keeps each chat’s newest time apart', async () => {
    const h = harness(rules)
    await h.mod.onMessage('twitch:other', bystander(SENT + 3_600_000))
    await h.mod.onMessage(CHAT, at(SENT))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('moves the newest time on a moderator’s line too', async () => {
    const h = harness(rules)
    const roles = { broadcaster: false, moderator: true }
    await h.mod.onMessage(CHAT, bystander(SENT, { author: { roles } as never }))
    await h.mod.onMessage(CHAT, at(SENT - 600_000))
    expect(h.actions).not.toHaveBeenCalled()
  })

  it('does not move the newest time on history or on a line without a platform time', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, bystander(SENT + 600_000, { backlog: true }))
    await h.mod.onMessage(CHAT, { ...bystander(SENT + 600_000), snapshot: true })
    const { platformTimestamp: _dropped, ...untimed } = bystander(SENT + 600_000)
    await h.mod.onMessage(CHAT, untimed)
    await h.mod.onMessage(CHAT, at(SENT))
    expect(h.run).toHaveBeenCalledTimes(1)
  })

  it('forgets a chat’s newest time when its column closes, and keeps the open chats’', async () => {
    const h = harness(rules)
    await h.mod.onMessage(CHAT, bystander(SENT))
    await h.mod.onMessage('twitch:open', bystander(SENT))
    h.mod.retainChannels(['twitch:open'])
    // Reopened under the same id (a new stream): its first line is judged on its own.
    await h.mod.onMessage(CHAT, at(SENT - 600_000, { id: 'reopened' }))
    expect(h.run).toHaveBeenCalledTimes(1)
    await h.mod.onMessage('twitch:open', at(SENT - 600_000, { id: 'stale' }))
    expect(h.run).toHaveBeenCalledTimes(1)
  })
})
