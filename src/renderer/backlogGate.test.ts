import { describe, expect, it } from 'vitest'
import type { ChatEvent, ChatMessage } from '@shared/model'
import { BacklogGate } from '@renderer/backlogGate'

function added(id: string, channelId = 'c'): ChatEvent {
  const message: ChatMessage = {
    id,
    platform: 'youtube',
    channelId,
    timestamp: 0,
    author: {
      id: 'u',
      name: '@alice',
      displayName: 'Alice',
      badges: [],
      roles: { broadcaster: false, moderator: false }
    },
    fragments: [{ type: 'text', text: id }]
  }
  return { kind: 'message', channelId, message }
}

function batch(id: string): ChatEvent[] {
  return [added(id)]
}

/** Main's replay ring as it arrives in the event stream. */
function replay(...events: ChatEvent[]): ChatEvent {
  return { kind: 'replay', events }
}

/** What reached each sink, in order: live batches and folded replays. */
function sinks(): {
  calls: Array<['live' | 'fold', ChatEvent[]]>
  live: (events: ChatEvent[]) => void
  fold: (events: ChatEvent[]) => void
} {
  const calls: Array<['live' | 'fold', ChatEvent[]]> = []
  return {
    calls,
    live: (events) => calls.push(['live', events]),
    fold: (events) => calls.push(['fold', events])
  }
}

describe('BacklogGate', () => {
  it('holds live batches until the replay arrives, folds it, then applies them in order', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()

    gate.deliver(batch('a'), live, fold)
    gate.deliver(batch('b'), live, fold)
    expect(calls).toEqual([])

    gate.deliver([replay(added('old'), added('a'), added('b'))], live, fold)
    expect(calls).toEqual([
      ['fold', [added('old')]],
      ['live', batch('a')],
      ['live', batch('b')]
    ])

    gate.deliver(batch('c'), live, fold)
    expect(calls.at(-1)).toEqual(['live', batch('c')])
  })

  it('strips from the replay only messages it received live, by chat and id', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()
    const cleared: ChatEvent = { kind: 'clear', channelId: 'c', target: { messageId: 'old' } }

    gate.deliver([added('a'), cleared], live, fold)
    gate.deliver([replay(added('old'), added('a', 'other'), added('a'))], live, fold)

    expect(calls[0]).toEqual(['fold', [added('old'), added('a', 'other')]])
  })

  it('treats events before the replay in its own batch as received, and after it as later', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()

    gate.deliver(batch('a'), live, fold)
    gate.deliver([added('b'), replay(added('a'), added('b')), added('c')], live, fold)

    expect(calls).toEqual([
      ['fold', []],
      ['live', batch('a')],
      ['live', batch('b')],
      ['live', batch('c')]
    ])
  })

  it('drops a replay that arrives after the hold ended', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()
    gate.deliver([replay()], live, fold)

    gate.deliver([added('a'), replay(added('a'))], live, fold)

    expect(calls).toEqual([
      ['fold', []],
      ['live', batch('a')]
    ])
  })

  it('release() applies the held batches live when no replay will come', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()
    gate.deliver(batch('a'), live, fold)

    gate.release(live)
    gate.deliver(batch('b'), live, fold)

    expect(calls).toEqual([
      ['live', batch('a')],
      ['live', batch('b')]
    ])
  })

  it('rearm() resumes holding until the next replay', () => {
    const gate = new BacklogGate()
    const { calls, live, fold } = sinks()
    gate.release(live)
    gate.deliver(batch('a'), live, fold)

    gate.rearm()
    gate.deliver(batch('b'), live, fold)
    expect(calls).toEqual([['live', batch('a')]])

    gate.deliver([replay(added('a'), added('b'))], live, fold)
    expect(calls).toEqual([
      ['live', batch('a')],
      ['fold', [added('a')]],
      ['live', batch('b')]
    ])
  })

  it('a StrictMode remount inherits batches the first mount drained from the preload queue', () => {
    const gate = new BacklogGate()

    // Mount #1 subscribes and synchronously receives the preload queue's pre-mount batches…
    const mount1 = sinks()
    gate.deliver(batch('queued-1'), mount1.live, mount1.fold)
    gate.deliver(batch('queued-2'), mount1.live, mount1.fold)

    // …then StrictMode cleans it up before the replay arrives (the cleanup re-arms the gate, a
    // no-op while still holding).
    gate.rearm()

    // The replay reaches mount #2, which applies the batches mount #1 swallowed.
    const mount2 = sinks()
    gate.deliver([replay(added('queued-1'), added('queued-2'))], mount2.live, mount2.fold)

    expect(mount1.calls).toEqual([])
    expect(mount2.calls).toEqual([
      ['fold', []],
      ['live', batch('queued-1')],
      ['live', batch('queued-2')]
    ])
  })
})
