import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type EmoteScope, SourceManager } from '@main/SourceManager'
import { BaseChatSource, type UnattendedBanResult } from '@main/sources/ChatSource'
import type { ChatEvent, ChatMessage, Platform, SourceStatus } from '@shared/model'

class FakeSource extends BaseChatSource {
  readonly platform: Platform = 'twitch'

  constructor(readonly id: string) {
    super()
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}

  /** Test hook to emit a message as if it arrived from the network. */
  fire(message: ChatMessage): void {
    this.emitMessage(message)
  }
}

function message(id: string, channelId: string): ChatMessage {
  return {
    id,
    platform: 'twitch',
    channelId,
    timestamp: 0,
    author: {
      id: 'u',
      name: 'u',
      displayName: 'u',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: 'hi' }]
  }
}

function messageCount(events: ChatEvent[]): number {
  return events.filter((event) => event.kind === 'message').length
}

describe('SourceManager.runUnattendedBan', () => {
  /** A source with only the manual action path. */
  class ManualOnlySource extends FakeSource {
    readonly manual = vi.fn(async (_menuToken: string, _actionId: string): Promise<void> => {})

    constructor(
      id: string,
      override readonly platform: Platform
    ) {
      super(id)
    }

    runMessageAction(menuToken: string, actionId: string): Promise<void> {
      return this.manual(menuToken, actionId)
    }
  }

  /** A source with its own strict path, as the YouTube and Twitch sources have. */
  class StrictSource extends ManualOnlySource {
    readonly strict = vi.fn(
      async (_menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult> =>
        proceed() ? 'sent' : 'abandoned'
    )

    runUnattendedBan(menuToken: string, proceed: () => boolean): Promise<UnattendedBanResult> {
      return this.strict(menuToken, proceed)
    }
  }

  async function managing(source: FakeSource): Promise<SourceManager> {
    const manager = new SourceManager(() => {})
    await manager.add(source, 'label')
    return manager
  }

  it('uses a source’s own strict path, never its manual one', async () => {
    const source = new StrictSource('youtube:@somehandle', 'youtube')
    const manager = await managing(source)
    const proceed = (): boolean => true

    await expect(manager.runUnattendedBan(source.id, 'tok', proceed)).resolves.toBe('sent')

    expect(source.strict).toHaveBeenCalledWith('tok', proceed)
    expect(source.manual).not.toHaveBeenCalled()
  })

  it('passes the strict path’s own answer back', async () => {
    const source = new StrictSource('youtube:@somehandle', 'youtube')
    source.strict.mockResolvedValueOnce('refused')
    const manager = await managing(source)
    await expect(manager.runUnattendedBan(source.id, 'tok', () => true)).resolves.toBe('refused')
  })

  // The manager used to ask the permit itself on Twitch and then run the manual ban, which waits
  // for a room lookup after the permit. Twitch now has its own strict path, so the manual path is
  // never an unattended ban on either platform.
  for (const platform of ['twitch', 'youtube'] as const) {
    it(`uses a ${platform} source’s strict path and passes its permit through`, async () => {
      const source = new StrictSource(`${platform}:somechannel`, platform)
      const manager = await managing(source)
      await expect(manager.runUnattendedBan(source.id, 'tok', () => false)).resolves.toBe(
        'abandoned'
      )
      expect(source.strict).toHaveBeenCalledTimes(1)
      expect(source.manual).not.toHaveBeenCalled()
    })

    it(`never falls back to the manual path for a ${platform} source without one`, async () => {
      const source = new ManualOnlySource(`${platform}:somechannel`, platform)
      const manager = await managing(source)
      const proceed = vi.fn(() => true)
      await expect(manager.runUnattendedBan(source.id, 'tok', proceed)).rejects.toThrow(
        'No unattended ban available for this channel'
      )
      expect(source.manual).not.toHaveBeenCalled()
      expect(proceed).not.toHaveBeenCalled()
    })
  }

  it('refuses a channel with no source or no actions', async () => {
    const manager = await managing(new FakeSource('twitch:somechannel'))
    for (const channelId of ['twitch:somechannel', 'twitch:unknown']) {
      await expect(manager.runUnattendedBan(channelId, 'tok', () => true)).rejects.toThrow(
        'No unattended ban available for this channel'
      )
    }
  })
})

describe('SourceManager listener lifecycle', () => {
  it('stops delivering events from a source after it is removed', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const source = new FakeSource('twitch:foo')

    await manager.add(source, '#foo')
    source.fire(message('a', source.id))
    expect(messageCount(events)).toBe(1)

    await manager.remove(source.id)
    // A late emit from an operation that was in flight at removal must not reach the sink.
    source.fire(message('b', source.id))
    expect(messageCount(events)).toBe(1)
  })

  it('does not deliver events from a disposed source', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const source = new FakeSource('twitch:bar')

    await manager.add(source, '#bar')
    await manager.disposeAll()
    source.fire(message('c', source.id))
    expect(messageCount(events)).toBe(0)
  })

  it('re-adding the same id attaches fresh listeners that deliver', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const first = new FakeSource('twitch:baz')
    await manager.add(first, '#baz')
    await manager.remove(first.id)

    const second = new FakeSource('twitch:baz')
    await manager.add(second, '#baz')
    second.fire(message('d', second.id))
    // Only the re-added source delivers; the removed one stays silent.
    first.fire(message('e', first.id))
    expect(messageCount(events)).toBe(1)
  })
})

class ControllableSource extends BaseChatSource {
  readonly platform: Platform = 'twitch'
  #rejectConnect: ((error: unknown) => void) | undefined

  constructor(readonly id: string) {
    super()
  }

  connect(): Promise<void> {
    return new Promise((_resolve, reject) => {
      this.#rejectConnect = reject
    })
  }

  /** Reject the still-pending connect, simulating a late bootstrap failure. */
  failConnect(): void {
    this.#rejectConnect?.(new Error('connect failed'))
  }

  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

class FakeYouTubeSource extends BaseChatSource {
  readonly platform: Platform = 'youtube'
  #videoId: string | undefined

  constructor(
    readonly id: string,
    videoId: string | undefined
  ) {
    super()
    this.#videoId = videoId
  }

  resolvedVideoId(): string | undefined {
    return this.#videoId
  }

  /** Test hook: resolve onto a video and announce it (as the real source does on a stream roll). */
  resolve(videoId: string): void {
    this.#videoId = videoId
    this.emitResolved(videoId)
  }

  /** Test hook: announce the resolved stream title (as the real source does once it has the info). */
  announceTitle(title: string): void {
    this.emitTitle(title)
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

describe('SourceManager relabels a channel to its stream title', () => {
  it('replaces a @handle label with the stream title and re-announces, ignoring an unchanged title', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const source = new FakeYouTubeSource('youtube:@handle', undefined)
    await manager.add(source, 'yt:@handle')

    source.announceTitle('Morning Coffee ☕ LIVE')
    expect(manager.list()[0]?.label).toBe('Morning Coffee ☕ LIVE')
    const channelEvents = () => events.filter((event) => event.kind === 'channels').length
    const afterFirst = channelEvents()

    // Re-announcing the same title is a no-op (no relabel, no extra channels event).
    source.announceTitle('Morning Coffee ☕ LIVE')
    expect(channelEvents()).toBe(afterFirst)
  })
})

describe('SourceManager.youtubeVideoIds', () => {
  it('collects resolved video ids from YouTube sources and ignores Twitch / unresolved', async () => {
    const manager = new SourceManager(() => {})
    await manager.add(new FakeYouTubeSource('youtube:@handle', 'aaaaaaaaaaa'), 'yt:@handle')
    await manager.add(new FakeYouTubeSource('youtube:bbbbbbbbbbb', 'bbbbbbbbbbb'), 'yt:bbb')
    await manager.add(new FakeYouTubeSource('youtube:@pending', undefined), 'yt:@pending')
    await manager.add(new FakeSource('twitch:foo'), '#foo')
    expect(manager.youtubeVideoIds()).toEqual(new Set(['aaaaaaaaaaa', 'bbbbbbbbbbb']))
  })
})

describe('SourceManager de-duplicates a follower onto a standalone video column', () => {
  const VIDEO = 'vid12345678' // 11-char video id
  const STANDALONE = 'youtube:vid12345678'

  it('removes the standalone column when a @handle column rolls onto its video', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    await manager.add(new FakeYouTubeSource(STANDALONE, VIDEO), 'yt:vid')
    const follower = new FakeYouTubeSource('youtube:@handle', undefined)
    await manager.add(follower, 'yt:@handle')
    follower.resolve(VIDEO) // live ended → rolled onto the waiting room that's already open
    expect(removed).toEqual([STANDALONE])
  })

  it('keeps a standalone column when no other source is on that video', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    const standalone = new FakeYouTubeSource(STANDALONE, VIDEO)
    await manager.add(standalone, 'yt:vid')
    standalone.resolve(VIDEO) // resolves to itself; nothing else follows it
    expect(removed).toEqual([])
  })

  it('does nothing when no standalone column exists for the resolved video', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    const follower = new FakeYouTubeSource('youtube:@handle', undefined)
    await manager.add(follower, 'yt:@handle')
    follower.resolve(VIDEO)
    expect(removed).toEqual([])
  })

  it('removes a standalone column that has not resolved yet when a follower lands on its video', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    await manager.add(new FakeYouTubeSource(STANDALONE, undefined), 'yt:vid')
    const follower = new FakeYouTubeSource('youtube:@handle', undefined)
    await manager.add(follower, 'yt:@handle')
    follower.resolve(VIDEO)
    expect(removed).toEqual([STANDALONE])
  })
})

describe('SourceManager de-duplicates two follower columns on the same video', () => {
  const VIDEO = 'vid12345678'
  const HANDLE = 'youtube:@handle'
  const CHANNEL = 'youtube:UCaaaaaaaaaaaaaaaaaaaaaa'

  it('keeps the first-added follower and removes the later one', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    const first = new FakeYouTubeSource(HANDLE, undefined)
    const second = new FakeYouTubeSource(CHANNEL, undefined)
    await manager.add(first, 'yt:@handle')
    await manager.add(second, 'yt:UC…')
    first.resolve(VIDEO)
    expect(removed).toEqual([])
    second.resolve(VIDEO)
    expect(removed).toEqual([CHANNEL])
  })

  it('keeps the first-added follower even when the later one resolves first', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    const first = new FakeYouTubeSource(HANDLE, undefined)
    const second = new FakeYouTubeSource(CHANNEL, undefined)
    await manager.add(first, 'yt:@handle')
    await manager.add(second, 'yt:UC…')
    second.resolve(VIDEO)
    expect(removed).toEqual([])
    first.resolve(VIDEO)
    expect(removed).toEqual([CHANNEL])
  })

  it('leaves followers on different videos alone', async () => {
    const removed: string[] = []
    const manager = new SourceManager(
      () => {},
      (id) => removed.push(id)
    )
    const first = new FakeYouTubeSource(HANDLE, undefined)
    const second = new FakeYouTubeSource(CHANNEL, undefined)
    await manager.add(first, 'yt:@handle')
    await manager.add(second, 'yt:UC…')
    first.resolve(VIDEO)
    second.resolve('other1234ok')
    expect(removed).toEqual([])
  })
})

class ScopedSource extends BaseChatSource {
  readonly platform: Platform = 'youtube'
  readonly #scope: EmoteScope | undefined

  constructor(
    readonly id: string,
    scope?: EmoteScope
  ) {
    super()
    this.#scope = scope
  }

  emoteScope(): EmoteScope | undefined {
    return this.#scope
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

describe('SourceManager emote-scope release', () => {
  const SCOPE: EmoteScope = { platform: 'youtube', channelId: 'UC1000000000000000000000' }

  it('releases a scope only when the last source using it is removed', async () => {
    const released: EmoteScope[] = []
    const manager = new SourceManager(
      () => {},
      () => {},
      (scope) => released.push(scope)
    )
    // Two columns share one creator's emote scope (e.g. two streams of one YouTube channel).
    await manager.add(new ScopedSource('youtube:vid-a', SCOPE), 'a')
    await manager.add(new ScopedSource('youtube:vid-b', SCOPE), 'b')

    await manager.remove('youtube:vid-a')
    expect(released).toEqual([]) // the surviving column keeps its emotes

    await manager.remove('youtube:vid-b')
    expect(released).toEqual([SCOPE])
  })

  it('releases nothing for a source that never resolved a scope', async () => {
    const released: EmoteScope[] = []
    const manager = new SourceManager(
      () => {},
      () => {},
      (scope) => released.push(scope)
    )
    await manager.add(new ScopedSource('youtube:pending'), 'pending')
    await manager.remove('youtube:pending')
    expect(released).toEqual([])
  })
})

describe('SourceManager late connect rejection', () => {
  it('ignores a connect rejection from a source that was removed and re-added', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))

    const first = new ControllableSource('twitch:foo')
    await manager.add(first, '#foo')
    await manager.remove(first.id)

    // Same id re-added with a fresh source while the first connect is still pending.
    const second = new ControllableSource('twitch:foo')
    await manager.add(second, '#foo')

    first.failConnect()
    await Promise.resolve()
    await Promise.resolve()

    const errored = events.some(
      (event) => event.kind === 'status' && event.status.state === 'error'
    )
    expect(errored).toBe(false)
  })
})

class KeyedSource extends BaseChatSource {
  readonly platform: Platform = 'youtube'

  constructor(
    readonly id: string,
    private readonly key: string
  ) {
    super()
  }

  streamerKey(): string {
    return this.key
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

describe('SourceManager.list carries streamerKey', () => {
  it('uses the source-provided key, falling back to legacyStreamerKey when the source has none', async () => {
    const manager = new SourceManager(() => {})
    await manager.add(new KeyedSource('youtube:@handle', 'mossflower'), 'yt:@handle')
    await manager.add(new FakeSource('twitch:foo'), '#foo')

    const list = manager.list()
    expect(list.find((channel) => channel.id === 'youtube:@handle')?.streamerKey).toBe('mossflower')
    // FakeSource exposes no streamerKey() — falls back to legacyStreamerKey('twitch:foo').
    expect(list.find((channel) => channel.id === 'twitch:foo')?.streamerKey).toBe('foo')
  })
})

class ResolvingYouTubeSource extends BaseChatSource {
  readonly platform: Platform = 'youtube'
  #creator: { channelId: string; name: string } | undefined

  constructor(readonly id: string) {
    super()
  }

  creator(): { channelId: string; name: string } | undefined {
    return this.#creator
  }

  streamerKey(): string {
    return this.#creator === undefined ? 'pending' : this.#creator.name.toLowerCase()
  }

  /** Test hook: resolve the creator and announce a status change, as the real source does. */
  resolveCreator(channelId: string, name: string): void {
    this.#creator = { channelId, name }
    this.setStatus({ state: 'live' })
  }

  /** Test hook: a further status change, to prove onIdentityResolved doesn't re-fire. */
  end(): void {
    this.setStatus({ state: 'ended' })
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async send(): Promise<void> {}
}

describe('SourceManager onIdentityResolved', () => {
  it('fires once with the resolved streamer key and creator id when a YouTube source resolves', async () => {
    const resolved: Array<{
      sourceId: string
      identity: { streamerKey: string; creatorId?: string }
    }> = []
    const manager = new SourceManager(
      () => {},
      () => {},
      () => {},
      (sourceId, identity) => resolved.push({ sourceId, identity })
    )
    const source = new ResolvingYouTubeSource('youtube:@handle')
    await manager.add(source, 'yt:@handle')

    source.resolveCreator('UCmade-up000000000000000', 'Moss Flower')
    expect(resolved).toEqual([
      {
        sourceId: 'youtube:@handle',
        identity: { streamerKey: 'moss flower', creatorId: 'UCmade-up000000000000000' }
      }
    ])

    // A further status change on the same (already-resolved) source must not re-fire it.
    source.end()
    expect(resolved).toHaveLength(1)
  })

  it('never fires for a source whose creator never resolves', async () => {
    const resolved: unknown[] = []
    const manager = new SourceManager(
      () => {},
      () => {},
      () => {},
      (sourceId, identity) => resolved.push({ sourceId, identity })
    )
    await manager.add(new FakeSource('twitch:foo'), '#foo')
    expect(resolved).toEqual([])
  })
})

describe('SourceManager reconnectAll', () => {
  class SpySource extends BaseChatSource {
    connects = 0
    disconnects = 0
    failConnect = false
    constructor(
      readonly id: string,
      readonly platform: Platform = 'twitch'
    ) {
      super()
    }
    async connect(): Promise<void> {
      this.connects += 1
      if (this.failConnect) {
        throw new Error('reconnect boom')
      }
    }
    async disconnect(): Promise<void> {
      this.disconnects += 1
    }
    async send(): Promise<void> {}
  }

  it('disconnects and reconnects every source across platforms', async () => {
    const manager = new SourceManager(() => {})
    const tw = new SpySource('twitch:a', 'twitch')
    const yt = new SpySource('youtube:b', 'youtube')
    await manager.add(tw, '#a')
    await manager.add(yt, 'b')
    // add() performs the initial connect; count only what reconnectAll does.
    tw.connects = 0
    yt.connects = 0

    await manager.reconnectAll()

    expect([tw.disconnects, tw.connects]).toEqual([1, 1])
    expect([yt.disconnects, yt.connects]).toEqual([1, 1])
  })

  it('surfaces one source’s failed reconnect on its column but still reconnects the rest', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const bad = new SpySource('twitch:bad')
    const good = new SpySource('twitch:good')
    await manager.add(bad, '#bad')
    await manager.add(good, '#good')
    good.connects = 0 // add() already connected; count only reconnectAll's connect
    bad.failConnect = true

    await manager.reconnectAll()

    expect(good.connects).toBe(1) // the failure didn't abandon the rest
    const errors = events.filter(
      (event) => event.kind === 'status' && event.status.state === 'error'
    )
    expect(errors.map((event) => event.kind === 'status' && event.channelId)).toContain(
      'twitch:bad'
    )
  })

  it('does not reconnect a source removed while its disconnect was in flight', async () => {
    const manager = new SourceManager(() => {})
    const disconnectReleases: Array<() => void> = []
    class BlockingSource extends SpySource {
      override disconnect(): Promise<void> {
        this.disconnects += 1
        return new Promise((resolve) => disconnectReleases.push(resolve))
      }
    }
    const source = new BlockingSource('twitch:z')
    await manager.add(source, '#z')
    source.connects = 0 // add() already connected; count only what reconnect does

    const reconnect = manager.reconnectAll() // enters disconnect() and blocks there (release #0)
    await Promise.resolve()
    const removal = manager.remove(source.id) // remove() also calls disconnect() and blocks (release #1)
    await Promise.resolve()
    disconnectReleases[1]?.() // let remove()'s disconnect resolve → it deletes the source from the map
    await removal
    disconnectReleases[0]?.() // now let the reconnect's disconnect resolve → the guard should skip connect
    await reconnect

    expect(source.connects).toBe(0) // the removed source must not be reconnected (a leaked connection)
  })
})

describe('SourceManager re-announces channels when a creator resolves', () => {
  it('emits a channels event carrying the creator id once identity is known', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const source = new ResolvingYouTubeSource('youtube:aaaaaaaaaaa')
    await manager.add(source, 'yt:aaaaaaaaaaa')
    const before = events.filter((event) => event.kind === 'channels').length

    source.resolveCreator('UCmade-up000000000000000', 'Moss Flower')

    const after = events.filter(
      (event): event is Extract<ChatEvent, { kind: 'channels' }> => event.kind === 'channels'
    )
    expect(after.length).toBeGreaterThan(before)
    expect(after.at(-1)?.channels[0]?.creatorId).toBe('UCmade-up000000000000000')
  })
})

describe('SourceManager reports an identity change', () => {
  it('reports again when a handle resolves to a different creator than before', async () => {
    const resolved: string[] = []
    const manager = new SourceManager(
      () => {},
      () => {},
      () => {},
      (_sourceId, identity) => resolved.push(identity.creatorId ?? '')
    )
    const source = new ResolvingYouTubeSource('youtube:@handle')
    await manager.add(source, 'yt:@handle')
    source.resolveCreator('UCold0000000000000000000', 'Old Owner')
    source.end() // a further status change with the same creator: no repeat
    // Same status as before, so nothing emits yet.
    source.resolveCreator('UCnew0000000000000000000', 'New Owner')
    source.end() // the next status change carries the new owner
    expect(resolved).toEqual(['UCold0000000000000000000', 'UCnew0000000000000000000'])
  })

  it('reports again when the same creator resolves to a better key', async () => {
    const keys: string[] = []
    const manager = new SourceManager(
      () => {},
      () => {},
      () => {},
      (_sourceId, identity) => keys.push(identity.streamerKey)
    )
    const source = new ResolvingYouTubeSource('youtube:aaaaaaaaaaa')
    await manager.add(source, 'yt:video')
    source.resolveCreator('UC1000000000000000000000', 'Display Name')
    source.end()
    // The fake keys by name; a real source by handle.
    source.resolveCreator('UC1000000000000000000000', 'handle')
    source.end()
    expect(keys).toEqual(['display name', 'handle'])
  })
})

describe('SourceManager — account lookups', () => {
  class ProfileSource extends FakeSource {
    readonly asked: string[] = []
    async getUserProfile(userId: string): Promise<undefined> {
      this.asked.push(userId)
      return undefined
    }
    async getUserModerationHistory(userId: string): Promise<undefined> {
      this.asked.push(userId)
      return undefined
    }
  }

  it('never asks a platform about a placeholder or a name in place of an account id', async () => {
    const manager = new SourceManager(() => {})
    const source = new ProfileSource('twitch:foo')
    await manager.add(source, '#foo')
    for (const id of ['Unknown', 'name:Someone', 'someviewer']) {
      await expect(manager.getUserProfile(source.id, id)).resolves.toBeUndefined()
      await expect(manager.getUserModerationHistory(source.id, id)).resolves.toBeUndefined()
    }
    await manager.getUserProfile(source.id, '123456789')
    expect(source.asked).toEqual(['123456789'])
  })
})

describe('SourceManager source lifecycles', () => {
  /** How long the manager waits for one connect or disconnect before moving on without it. */
  const BOUND_MS = 30_000

  interface Gate {
    resolve: () => void
    reject: (error: Error) => void
  }

  /**
   * A source whose connects, and disconnects when `holdDisconnects` is set, settle only when the
   * test says so. `calls` is every lifecycle call in order.
   */
  class GatedSource extends BaseChatSource {
    readonly calls: string[] = []
    readonly connectGates: Gate[] = []
    readonly disconnectGates: Gate[] = []
    holdDisconnects = false
    constructor(
      readonly id: string,
      readonly platform: Platform = 'youtube'
    ) {
      super()
    }
    connect(): Promise<void> {
      this.calls.push('connect')
      return new Promise((resolve, reject) => this.connectGates.push({ resolve, reject }))
    }
    disconnect(): Promise<void> {
      this.calls.push('disconnect')
      if (!this.holdDisconnects) {
        return Promise.resolve()
      }
      return new Promise((resolve, reject) => this.disconnectGates.push({ resolve, reject }))
    }
    async send(): Promise<void> {}
    /** Test hook: the source reports a status of its own, as a real one does while connecting. */
    report(status: SourceStatus): void {
      this.setStatus(status)
    }
    count(call: 'connect' | 'disconnect'): number {
      return this.calls.filter((entry) => entry === call).length
    }
  }

  const settle = (): Promise<void> => vi.advanceTimersByTimeAsync(0).then(() => undefined)

  function errorsOf(events: ChatEvent[]): Array<[string, string]> {
    const errors: Array<[string, string]> = []
    for (const event of events) {
      if (event.kind === 'status' && event.status.state === 'error') {
        errors.push([event.channelId, event.status.message])
      }
    }
    return errors
  }

  /** A manager with `sources` added and their first connect finished. */
  async function managerWith(
    ...sources: GatedSource[]
  ): Promise<{ manager: SourceManager; events: ChatEvent[] }> {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    for (const source of sources) {
      await manager.add(source, source.id)
      source.connectGates[0]?.resolve()
    }
    await settle()
    return { manager, events }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops every source at once, though the first one’s stop never ends', async () => {
    const stalled = new GatedSource('youtube:aaaaaaaaaaa')
    const healthy = new GatedSource('youtube:bbbbbbbbbbb')
    const other = new GatedSource('twitch:foo', 'twitch')
    const { manager } = await managerWith(stalled, healthy, other)
    stalled.holdDisconnects = true

    void manager.reconnectByPlatform('youtube')

    // Before anything is awaited: both are stopped, neither is connecting again.
    expect(stalled.calls).toEqual(['connect', 'disconnect'])
    expect(healthy.calls).toEqual(['connect', 'disconnect'])

    await settle()
    expect(healthy.calls).toEqual(['connect', 'disconnect', 'connect'])
    expect(stalled.calls).toEqual(['connect', 'disconnect'])
    expect(other.calls).toEqual(['connect'])

    // The stalled stop is given up on after the bound, and the source connects again.
    await vi.advanceTimersByTimeAsync(BOUND_MS)
    expect(stalled.calls).toEqual(['connect', 'disconnect', 'connect'])
  })

  it('reconnects a second source while the first one’s connect never ends', async () => {
    const stalled = new GatedSource('youtube:aaaaaaaaaaa')
    const healthy = new GatedSource('youtube:bbbbbbbbbbb')
    const { manager } = await managerWith(stalled, healthy)

    const first = manager.reconnectByPlatform('youtube')
    await settle()
    healthy.connectGates[1]?.resolve() // the stalled source's second connect is left hanging
    await settle()

    const second = manager.reconnectByPlatform('youtube')
    // The hanging connect is stopped at once; the next connect waits for it, up to the bound.
    expect(stalled.calls).toEqual(['connect', 'disconnect', 'connect', 'disconnect'])
    healthy.connectGates[2]?.resolve()
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
    expect(stalled.count('connect')).toBe(2)
    expect(healthy.count('connect')).toBe(3)

    await vi.advanceTimersByTimeAsync(1)
    expect(stalled.count('connect')).toBe(3)
    stalled.connectGates[2]?.resolve()
    await expect(Promise.all([first, second])).resolves.toBeDefined()
  })

  it('starts no connect while the connect before it is still in flight', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const manager = new SourceManager(() => {})
    await manager.add(source, 'a') // its first connect stays in flight

    void manager.reconnectAll()
    await settle()
    expect(source.calls).toEqual(['connect', 'disconnect'])

    source.connectGates[0]?.resolve()
    await settle()
    expect(source.calls).toEqual(['connect', 'disconnect', 'connect'])
  })

  it('joins reconnects asked for while one is waiting into a single connect', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true

    const reconnects = [
      manager.reconnectAll(),
      manager.reconnectByPlatform('youtube'),
      manager.reconnectAll()
    ]
    await settle()
    // Each request stopped the source; the connect waits for the last stop.
    expect(source.calls).toEqual(['connect', 'disconnect', 'disconnect', 'disconnect'])
    source.disconnectGates[0]?.resolve()
    source.disconnectGates[1]?.resolve()
    await settle()
    expect(source.count('connect')).toBe(1)

    source.disconnectGates[2]?.resolve()
    await settle()
    expect(source.count('connect')).toBe(2)
    source.connectGates[1]?.resolve()
    await Promise.all(reconnects)
    expect(source.count('connect')).toBe(2)
  })

  it('connects once more for a reconnect asked for while a reconnect is connecting', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)

    void manager.reconnectAll()
    await settle()
    expect(source.calls).toEqual(['connect', 'disconnect', 'connect'])

    void manager.reconnectAll() // the session changed again while that connect is in flight
    await settle()
    expect(source.calls).toEqual(['connect', 'disconnect', 'connect', 'disconnect'])
    source.connectGates[1]?.resolve()
    await settle()
    expect(source.calls).toEqual(['connect', 'disconnect', 'connect', 'disconnect', 'connect'])
  })

  it('never connects a source again once its removal was asked for', async () => {
    const events: ChatEvent[] = []
    const manager = new SourceManager((event) => events.push(event))
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    await manager.add(source, 'a') // its first connect stays in flight
    void manager.reconnectAll() // waits behind that connect
    source.holdDisconnects = true

    const removal = manager.remove(source.id) // its disconnect is slow
    source.connectGates[0]?.resolve()
    await settle()
    expect(manager.has(source.id)).toBe(true)
    expect(source.count('connect')).toBe(1)

    source.disconnectGates[0]?.resolve()
    await removal
    await vi.advanceTimersByTimeAsync(BOUND_MS)
    expect(source.count('connect')).toBe(1)
    expect(manager.has(source.id)).toBe(false)
  })

  it('finishes a removal whose disconnect never ends once the bound has passed', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true

    const removal = manager.remove(source.id)
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
    expect(manager.has(source.id)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    await removal

    expect(manager.has(source.id)).toBe(false)
  })

  it('rejects a removal whose disconnect fails, and keeps the source', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true

    const removal = manager.remove(source.id)
    source.disconnectGates[0]?.reject(new Error('socket stuck'))

    await expect(removal).rejects.toThrow('socket stuck')
    expect(manager.has(source.id)).toBe(true)
  })

  it('does not connect a waiting reconnect after everything was disposed', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const manager = new SourceManager(() => {})
    await manager.add(source, 'a') // its first connect stays in flight
    void manager.reconnectAll()

    await manager.disposeAll()
    source.connectGates[0]?.resolve()
    await vi.advanceTimersByTimeAsync(BOUND_MS)

    expect(source.count('connect')).toBe(1)
  })

  it('shows a failed connect only while it is the source’s latest step', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager, events } = await managerWith(source)

    void manager.reconnectAll()
    await settle()
    void manager.reconnectAll() // stops the connect in flight
    source.connectGates[1]?.reject(new Error('aborted by the stop'))
    await settle()
    expect(errorsOf(events)).toEqual([])

    source.connectGates[2]?.reject(new Error('reconnect boom'))
    await settle()
    expect(errorsOf(events)).toEqual([[source.id, 'reconnect boom']])
  })

  it('shows a connect that has not settled within the bound, and its late failure', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager, events } = await managerWith(source)

    const reconnect = manager.reconnectAll()
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
    expect(errorsOf(events)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await reconnect // no longer waited for
    expect(errorsOf(events)).toEqual([[source.id, 'Connecting timed out']])

    source.connectGates[1]?.reject(new Error('gave up late'))
    await settle()
    expect(errorsOf(events)).toEqual([
      [source.id, 'Connecting timed out'],
      [source.id, 'gave up late']
    ])
  })

  it('replaces the timeout with the source’s own status when the connect comes up late', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager, events } = await managerWith(source)

    void manager.reconnectAll()
    await settle()
    source.report({ state: 'live' }) // chat flows while connect() is still out
    await vi.advanceTimersByTimeAsync(BOUND_MS)
    expect(errorsOf(events)).toEqual([[source.id, 'Connecting timed out']])

    events.length = 0
    source.connectGates[1]?.resolve()
    await settle()

    expect(events).toEqual([{ kind: 'status', channelId: source.id, status: { state: 'live' } }])
    expect(manager.list()[0]?.status).toEqual({ state: 'live' })
  })

  it('lists a connect that has not settled within the bound as timed out', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)

    void manager.reconnectAll()
    await settle()
    source.report({ state: 'live' })
    await vi.advanceTimersByTimeAsync(BOUND_MS)

    expect(manager.list()[0]?.status).toEqual({ state: 'error', message: 'Connecting timed out' })
  })

  it('keeps a failed connect in the channel list until the source reports again', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)

    void manager.reconnectAll()
    await settle()
    expect(source.count('connect')).toBe(2)
    source.connectGates[1]?.reject(new Error('reconnect boom'))
    await settle()
    expect(manager.list()[0]?.status).toEqual({ state: 'error', message: 'reconnect boom' })

    source.report({ state: 'connecting' })
    expect(manager.list()[0]?.status).toEqual({ state: 'connecting' })
  })

  it('keeps a failed stop in the channel list', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true

    void manager.reconnectAll()
    source.disconnectGates[0]?.reject(new Error('socket stuck'))
    await settle()

    expect(manager.list()[0]?.status).toEqual({ state: 'error', message: 'socket stuck' })
  })

  it('shows no timeout for a connect that was stopped before the bound', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager, events } = await managerWith(source)

    void manager.reconnectAll() // this connect never settles
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1)
    source.holdDisconnects = true
    void manager.reconnectAll() // stops it; the stop is still out when the bound passes
    await vi.advanceTimersByTimeAsync(1)

    expect(errorsOf(events)).toEqual([])
  })

  it('does not connect a source being removed, though a later stop settles first', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true

    const removal = manager.remove(source.id) // waits for stop 0
    void manager.reconnectAll() // asks for stop 1 and waits for that one
    source.disconnectGates[1]?.resolve()
    await settle()
    expect(source.count('connect')).toBe(1)

    source.disconnectGates[0]?.resolve()
    await removal
    await settle()
    expect(source.count('connect')).toBe(1)
    expect(manager.has(source.id)).toBe(false)
  })

  it('connects again after a removal that failed', async () => {
    const source = new GatedSource('youtube:aaaaaaaaaaa')
    const { manager } = await managerWith(source)
    source.holdDisconnects = true
    const removal = manager.remove(source.id)
    source.disconnectGates[0]?.reject(new Error('socket stuck'))
    await expect(removal).rejects.toThrow('socket stuck')
    source.holdDisconnects = false

    void manager.reconnectAll()
    await settle()

    expect(source.count('connect')).toBe(2)
  })

  it('shows a failed stop on the column and does not connect over it', async () => {
    const bad = new GatedSource('youtube:aaaaaaaaaaa')
    const good = new GatedSource('youtube:bbbbbbbbbbb')
    const { manager, events } = await managerWith(bad, good)
    bad.holdDisconnects = true

    void manager.reconnectByPlatform('youtube')
    bad.disconnectGates[0]?.reject(new Error('socket stuck'))
    await settle()

    expect(errorsOf(events)).toEqual([[bad.id, 'socket stuck']])
    expect(bad.count('connect')).toBe(1)
    expect(good.count('connect')).toBe(2)
  })
})
