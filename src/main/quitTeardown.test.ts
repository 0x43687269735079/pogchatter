import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdQuitForTeardown, type QuitEvent } from '@main/quitTeardown'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** A `before-quit` event that records whether the quit was held. */
function quitEvent(): QuitEvent & { held: boolean } {
  const event = {
    held: false,
    preventDefault: () => {
      event.held = true
    }
  }
  return event
}

describe('holdQuitForTeardown', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds a second quit request while a note is still being saved', async () => {
    const notes = deferred()
    const finish = vi.fn()
    const onQuit = holdQuitForTeardown(() => [notes.promise], finish)

    const first = quitEvent()
    onQuit(first)
    const second = quitEvent()
    onQuit(second)
    await vi.advanceTimersByTimeAsync(0)

    expect(first.held).toBe(true)
    expect(second.held).toBe(true)
    expect(finish).not.toHaveBeenCalled()

    notes.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(finish).toHaveBeenCalledWith('completed')
    // The quit `finish` asks for again goes ahead.
    const again = quitEvent()
    onQuit(again)
    expect(again.held).toBe(false)
  })

  it('waits for a note save though another teardown step fails', async () => {
    const notes = deferred()
    const finish = vi.fn()
    const onQuit = holdQuitForTeardown(
      () => [Promise.reject(new Error('disk full')), notes.promise],
      finish
    )

    onQuit(quitEvent())
    await vi.advanceTimersByTimeAsync(0)
    expect(finish).not.toHaveBeenCalled()

    notes.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(finish).toHaveBeenCalledWith('failed')
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it('goes ahead after two seconds without a teardown that never ends', async () => {
    const finish = vi.fn()
    const onQuit = holdQuitForTeardown(() => [new Promise(() => undefined)], finish)

    onQuit(quitEvent())
    await vi.advanceTimersByTimeAsync(1999)
    expect(finish).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(finish).toHaveBeenCalledWith('2s timeout')
    const again = quitEvent()
    onQuit(again)
    expect(again.held).toBe(false)
  })

  it('still quits when starting the teardown throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const finish = vi.fn()
    const failure = new Error('dispose failed')
    const onQuit = holdQuitForTeardown(() => {
      throw failure
    }, finish)

    expect(() => onQuit(quitEvent())).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(finish).toHaveBeenCalledWith('failed')
    expect(logged).toHaveBeenCalledWith('Error during shutdown:', failure)
    logged.mockRestore()
    const again = quitEvent()
    onQuit(again)
    expect(again.held).toBe(false)
  })
})
