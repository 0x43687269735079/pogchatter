import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { currentRequestSignal, withRequestSignal } from '@main/net/requestSignal'

describe('withRequestSignal', () => {
  it('has no ambient signal outside any call', () => {
    expect(currentRequestSignal()).toBeUndefined()
  })

  it('carries the signal through awaits, timers and nested calls that were given none', async () => {
    const { signal } = new AbortController()
    const seen: Array<AbortSignal | undefined> = []
    // Stands in for a library that takes no signal and does its own async work before fetching.
    const library = async (): Promise<void> => {
      await Promise.resolve()
      await delay(1)
      seen.push(currentRequestSignal())
    }

    await withRequestSignal(signal, async () => {
      seen.push(currentRequestSignal())
      await library()
    })

    expect(seen).toEqual([signal, signal])
    expect(currentRequestSignal()).toBeUndefined()
  })

  it('returns what the work returns and passes its rejection on', async () => {
    const { signal } = new AbortController()
    const failure = new Error('HTTP 500')

    await expect(withRequestSignal(signal, () => Promise.resolve('answer'))).resolves.toBe('answer')
    await expect(withRequestSignal(signal, () => Promise.reject(failure))).rejects.toBe(failure)
  })

  it('keeps concurrent calls apart', async () => {
    const first = new AbortController().signal
    const second = new AbortController().signal
    const read = async (wait: number): Promise<AbortSignal | undefined> => {
      await delay(wait)
      return currentRequestSignal()
    }

    const seen = await Promise.all([
      withRequestSignal(first, () => read(5)),
      withRequestSignal(second, () => read(1)),
      read(3)
    ])

    expect(seen).toEqual([first, second, undefined])
  })

  it('clears an outer signal for work run with undefined, and restores it afterwards', async () => {
    const { signal } = new AbortController()

    await withRequestSignal(signal, async () => {
      const inner = await withRequestSignal(undefined, async () => {
        await delay(1)
        return currentRequestSignal()
      })
      expect(inner).toBeUndefined()
      expect(currentRequestSignal()).toBe(signal)
    })
  })
})
