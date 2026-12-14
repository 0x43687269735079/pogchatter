import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BanRule, ChatAction, ChatEvent, ChatMessage, PrebanSettings } from '@shared/model'
import { AutoMod, banAction } from '@main/AutoMod'

// Characterization of pre-ban decisions. Where a test pins behaviour that was changed on purpose
// since it was first written, a comment above it says what it used to pin and why it changed.

const CHANNEL = 'twitch:somechannel'
const YT_CHANNEL = 'youtube:AAAAAAAAAA1'
const RULE: BanRule = { pattern: 'baduser', isRegex: false }

const TWITCH_BAN: ChatAction = { id: 'ban', label: 'Ban user', destructive: true }
// Remove and hide-user each run one direct moderation call on the moderator menu, which the menu
// parser now reports as `directModerate`; the fixtures carry it as the parser would.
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
  timeoutDurations: [10, 60, 300]
}
const YT_HIDE: ChatAction = {
  id: 'REMOVE_CIRCLE',
  label: 'Hide user on this channel',
  destructive: true,
  directModerate: true
}

/** One made-up account id per name, in the platform's own format. */
const accountIds = new Map<string, number>()
let sent = 0

function authorId(name: string, platform: 'twitch' | 'youtube'): string {
  const n = accountIds.get(name) ?? 100_000 + accountIds.size
  accountIds.set(name, n)
  return platform === 'twitch' ? String(n) : `UC${String(n).padStart(22, 'x')}`
}

function message(name: string, platform: 'twitch' | 'youtube' = 'twitch'): ChatMessage {
  sent += 1
  return {
    id: `m-${sent}`,
    platform,
    channelId: platform === 'twitch' ? CHANNEL : YT_CHANNEL,
    // A live line as the sources deliver it: its time is the platform's own.
    timestamp: Date.parse('2026-12-13T20:00:00Z'),
    platformTimestamp: true,
    author: {
      id: authorId(name, platform),
      name,
      displayName: name,
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hi' }],
    menuToken: `menu-${name}`
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

interface Harness {
  mod: AutoMod
  settings: PrebanSettings
  open: Set<string>
  menu: ReturnType<typeof vi.fn>
  run: ReturnType<typeof vi.fn>
  notices: string[]
}

function harness(overrides: Partial<PrebanSettings> = {}): Harness {
  const settings: PrebanSettings = { enabled: true, dryRun: false, rules: [RULE], ...overrides }
  const open = new Set([CHANNEL, YT_CHANNEL])
  const notices: string[] = []
  const menu = vi.fn().mockResolvedValue([TWITCH_BAN])
  // The ban is now handed to the platform side with a permit instead of an action id: that side
  // picks its own ban item, asks the permit right before sending and sends only on true.
  const run = vi.fn(async (_channelId: string, _menuToken: string, proceed: () => boolean) =>
    proceed() ? ('sent' as const) : ('abandoned' as const)
  )
  const mod = new AutoMod({
    settings: () => settings,
    getMessageActions: menu,
    runUnattendedBan: run,
    hasChannel: (id) => open.has(id),
    emit: (event: ChatEvent) => {
      if (event.kind === 'message' && event.message.fragments[0]?.type === 'text') {
        notices.push(event.message.fragments[0].text)
      }
    }
  })
  return { mod, settings, open, menu, run, notices }
}

/** Hold the next menu request open until the test resolves it. */
function holdMenu(h: Harness): Deferred<ChatAction[]> {
  const pending = deferred<ChatAction[]>()
  h.menu.mockReturnValueOnce(pending.promise)
  return pending
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('pre-ban: settings read at match time and after the menu (characterization)', () => {
  it('reads enabled and the rules only when the message arrives', async () => {
    const h = harness({ enabled: false })
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.menu).not.toHaveBeenCalled()
    h.settings.enabled = true
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.run).toHaveBeenCalledWith(CHANNEL, 'menu-baduser', expect.any(Function))
  })

  // Used to pin that the ban still went out. A match is now checked again once the menu is read,
  // so switching pre-ban off in the meantime abandons it.
  it('sends no ban when pre-ban is switched off while the menu loads', async () => {
    const h = harness()
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.settings.enabled = false
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toEqual([])
  })

  // Used to pin that the ban still went out. The rule must still match once the menu is read.
  it('sends no ban when the matching rule is removed while the menu loads', async () => {
    const h = harness()
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.settings.rules = []
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toEqual([])
  })

  // Used to pin a real ban. A match made in dry run now stays a verdict whatever happens to the
  // setting afterwards; only the author's next message can be a real match.
  it('a dry-run match stays a verdict if dry run is switched off mid-menu', async () => {
    const h = harness({ dryRun: true })
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.settings.dryRun = false
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices.at(-1)).toMatch(/^DRY RUN — would ban "baduser"/u)
  })

  it('a real match de-escalates to a verdict if dry run is switched on mid-menu', async () => {
    const h = harness()
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.settings.dryRun = true
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices.at(-1)).toMatch(/^DRY RUN — would ban "baduser"/u)
  })

  // Used to pin that the ban still went out. The column must still be open when the ban is sent.
  it('sends no ban after the column closed while the menu loads', async () => {
    const h = harness()
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.open.delete(CHANNEL)
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toEqual([])
  })

  // Used to pin that the ban still went out. A match belongs to the login it was made under: a
  // login change on that platform abandons it.
  it('sends no ban after the platform’s login changed while the menu loads', async () => {
    const h = harness()
    const pending = holdMenu(h)
    const done = h.mod.onMessage(CHANNEL, message('baduser'))
    h.mod.resetPermanentFailures('twitch')
    pending.resolve([TWITCH_BAN])
    await done
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toEqual([])
  })
})

describe('pre-ban: pause and rate cap (characterization)', () => {
  // Used to pin a second ban attempt (two calls). A channel paused by a 401/403 now also stops
  // the matches that were still reading their menu.
  it('a match still reading its menu sends no ban after the channel was paused', async () => {
    const h = harness({ rules: [RULE, { pattern: 'otheruser', isRegex: false }] })
    const first = holdMenu(h)
    const second = holdMenu(h)
    h.run.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }))
    const a = h.mod.onMessage(CHANNEL, message('baduser'))
    const b = h.mod.onMessage(CHANNEL, message('otheruser'))
    first.resolve([TWITCH_BAN])
    await a
    expect(h.notices.at(-1)).toMatch(/auto-mod is paused for this channel/u)
    second.resolve([TWITCH_BAN])
    await b
    expect(h.run).toHaveBeenCalledTimes(1)
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.menu).toHaveBeenCalledTimes(2)
  })

  // Used to pin that five verdicts used up the cap and the real ban was skipped with a cap
  // notice. Rate slots are now taken only by real bans, so the ban goes out.
  it('dry-run verdicts leave the rate cap to real bans', async () => {
    const names = ['bad1', 'bad2', 'bad3', 'bad4', 'bad5']
    const h = harness({
      dryRun: true,
      rules: [...names, 'bad6'].map((pattern) => ({ pattern, isRegex: false }))
    })
    for (const name of names) {
      await h.mod.onMessage(CHANNEL, message(name))
    }
    h.settings.dryRun = false
    await h.mod.onMessage(CHANNEL, message('bad6'))
    expect(h.run).toHaveBeenCalledWith(CHANNEL, 'menu-bad6', expect.any(Function))
    expect(h.notices.at(-1)).toMatch(/^banned "bad6"/u)
  })

  it('takes no rate slot when the menu offers no ban', async () => {
    const h = harness()
    h.menu.mockResolvedValue([YT_REMOVE])
    for (let i = 0; i < 6; i += 1) {
      await h.mod.onMessage(CHANNEL, message('baduser'))
    }
    // A chat whose menu offered no ban is left for a minute (the menu-read memory).
    vi.setSystemTime(Date.now() + 61_000)
    h.menu.mockResolvedValue([TWITCH_BAN])
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.run).toHaveBeenCalledTimes(1)
  })
})

describe('pre-ban: failures that are not Errors (characterization)', () => {
  // Both null tests used to pin a TypeError escaping with no audit line. Whatever is thrown is now
  // turned into a failure with a text, audited like any other and retried on the next message.
  it('a null rejection from the ban is audited as a failure and retried', async () => {
    const h = harness()
    h.run.mockRejectedValueOnce(null)
    await expect(h.mod.onMessage(CHANNEL, message('baduser'))).resolves.toBeUndefined()
    expect(h.notices).toEqual(['failed to ban "baduser" (baduser) (rule "baduser"): unknown error'])
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.run).toHaveBeenCalledTimes(2)
  })

  it('a null rejection from the menu is audited as a failure', async () => {
    const h = harness()
    h.menu.mockRejectedValueOnce(null)
    await expect(h.mod.onMessage(CHANNEL, message('baduser'))).resolves.toBeUndefined()
    expect(h.notices).toEqual(['failed to ban "baduser" (baduser) (rule "baduser"): unknown error'])
  })

  it('a string rejection is audited with its text and retried on the next message', async () => {
    const h = harness()
    h.run.mockRejectedValueOnce('socket closed')
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.notices.at(-1)).toMatch(/^failed to ban "baduser" .*: socket closed$/u)
    await h.mod.onMessage(CHANNEL, message('baduser'))
    expect(h.run).toHaveBeenCalledTimes(2)
  })
})

// `banAction` is now told which platform the menu came from, so each platform's item counts only
// there; the calls below name the platform each expectation was written about.
describe('banAction choices (characterization)', () => {
  it('picks Twitch’s ban id on Twitch, whatever the menu order', () => {
    expect(banAction([YT_HIDE, TWITCH_BAN], 'twitch')).toBe(TWITCH_BAN)
  })

  it('picks the YouTube hide-user icon ahead of a label match', () => {
    const labelled = { id: 'OTHER', label: 'Ban', destructive: true }
    expect(banAction([labelled, YT_HIDE], 'youtube')).toBe(YT_HIDE)
  })

  it('never picks Remove, a timeout, or a non-destructive item', () => {
    expect(banAction([YT_REMOVE, YT_TIMEOUT], 'youtube')).toBeUndefined()
    expect(
      banAction([{ id: 'FLAG', label: 'Ban report', destructive: false }], 'youtube')
    ).toBeUndefined()
    expect(banAction([], 'youtube')).toBeUndefined()
    expect(banAction([], 'twitch')).toBeUndefined()
  })

  it('does not read "Unban" or "Unhide user" as a ban', () => {
    const unban = { id: 'UNBAN', label: 'Unban', destructive: true }
    const unhide = { id: 'UNHIDE', label: 'Unhide user', destructive: true }
    expect(banAction([unban, unhide], 'twitch')).toBeUndefined()
    expect(banAction([unban, unhide], 'youtube')).toBeUndefined()
  })

  // Used to pin that such an item was picked. A label is not evidence of what an item does, so
  // the label fallback is gone: nothing is picked by how it reads.
  it('does not pick an item only because it is labelled like a ban or hide', () => {
    const hide: ChatAction = {
      id: 'VISIBILITY_OFF',
      label: 'Hide user on this channel',
      destructive: true,
      directModerate: true
    }
    const ban: ChatAction = { id: 'GAVEL', label: 'Ban', destructive: true, directModerate: true }
    expect(banAction([YT_REMOVE, hide], 'youtube')).toBeUndefined()
    expect(banAction([ban], 'youtube')).toBeUndefined()
    expect(banAction([ban], 'twitch')).toBeUndefined()
  })

  // Used to pin that the icon alone was enough. The item must also be one direct moderation call,
  // as hide-user is on the moderator menu.
  it('does not pick REMOVE_CIRCLE with no evidence of how the item is carried out', () => {
    const item = { id: 'REMOVE_CIRCLE', label: 'Anything', destructive: false }
    expect(banAction([item], 'youtube')).toBeUndefined()
  })
})

describe('pre-ban on YouTube menus (characterization)', () => {
  // Kept: the hide-user item still runs unattended. The fixture now says it is a direct
  // moderation call, which is what lets it.
  it('runs REMOVE_CIRCLE from a YouTube menu unattended', async () => {
    const h = harness()
    h.menu.mockResolvedValue([YT_REMOVE, YT_TIMEOUT, YT_HIDE])
    await h.mod.onMessage(YT_CHANNEL, message('baduser', 'youtube'))
    expect(h.run.mock.calls).toEqual([[YT_CHANNEL, 'menu-baduser', expect.any(Function)]])
  })

  // Used to pin that the label-matched item ran. With the label fallback gone it is refused like
  // any menu without the hide-user item.
  it('refuses a label-matched hide item from a YouTube menu', async () => {
    const h = harness()
    const hide = { id: 'VISIBILITY_OFF', label: 'Hide user on this channel', destructive: true }
    h.menu.mockResolvedValue([YT_REMOVE, hide])
    await h.mod.onMessage(YT_CHANNEL, message('baduser', 'youtube'))
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toHaveLength(1)
    // The wording changed: it now also covers a moderator menu whose ban item isn't safe to run.
    expect(h.notices[0]).toMatch(
      /found no ban action that is safe to run here .* — no action taken$/u
    )
  })

  it('refuses a YouTube menu of only Remove and timeout, saying so once per channel', async () => {
    const h = harness()
    h.menu.mockResolvedValue([YT_REMOVE, YT_TIMEOUT])
    await h.mod.onMessage(YT_CHANNEL, message('baduser', 'youtube'))
    await h.mod.onMessage(YT_CHANNEL, message('baduser', 'youtube'))
    expect(h.run).not.toHaveBeenCalled()
    expect(h.notices).toHaveLength(1)
    // The wording changed: it now also covers a moderator menu whose ban item isn't safe to run.
    expect(h.notices[0]).toMatch(
      /found no ban action that is safe to run here .* — no action taken$/u
    )
  })
})
