// A stand-in for React's hook runtime, enough to run a hook or a function component without a DOM:
// state and refs live in slots that persist across renders, a callback is kept while its
// dependencies are the same (compared with Object.is, as React does), and an effect runs after a
// render whose dependencies differ from the previous render's, or after every render when it has
// none. Before an effect runs again its previous cleanup runs, and unmounting runs every cleanup
// left. Setting state stores the value for the next render; the test renders again itself.
//
// A test installs it with
//   vi.mock('react', async () => (await import('@renderer/__fixtures__/hookRuntime')).reactHooks)
// and renders through `hookRuntime`.

type Deps = readonly unknown[] | undefined
type Cleanup = (() => void) | undefined
type Effect = () => Cleanup | void

interface EffectSlot {
  deps: Deps
  cleanup: Cleanup
}

let slots: Array<{ value: unknown }> = []
let cursor = 0
let queued: Array<() => void> = []
/** Every effect that has been rendered, for the cleanups unmounting runs. */
let effects: EffectSlot[] = []

function sameDeps(a: Deps, b: Deps): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((value, index) => Object.is(value, b[index]))
  )
}

function slot<T>(initial: () => T): { value: T } {
  const existing = slots[cursor]
  const current = existing ?? { value: initial() }
  slots[cursor] = current
  cursor += 1
  return current as { value: T }
}

/** The hooks a mocked `react` module exports. */
export const reactHooks = {
  useState<T>(initial: T): [T, (next: T | ((previous: T) => T)) => void] {
    const state = slot(() => initial)
    return [
      state.value,
      (next): void => {
        state.value = typeof next === 'function' ? (next as (previous: T) => T)(state.value) : next
      }
    ]
  },
  useRef<T>(initial: T): { current: T } {
    return slot(() => ({ current: initial })).value
  },
  useCallback<T>(callback: T, deps: Deps): T {
    const kept = slot(() => ({ callback, deps }))
    if (!sameDeps(kept.value.deps, deps)) {
      kept.value = { callback, deps }
    }
    return kept.value.callback
  },
  useEffect(effect: Effect, deps?: Deps): void {
    const held = slot<EffectSlot | undefined>(() => undefined)
    const last = held.value
    if (last !== undefined && sameDeps(last.deps, deps)) {
      return
    }
    const current: EffectSlot = { deps, cleanup: undefined }
    held.value = current
    effects.push(current)
    queued.push(() => {
      if (last !== undefined) {
        last.cleanup?.()
        last.cleanup = undefined
      }
      current.cleanup = effect() ?? undefined
    })
  }
}

export const hookRuntime = {
  /** Render once, then run the effects that render queued. */
  render<T>(component: () => T): T {
    cursor = 0
    const output = component()
    const effects = queued
    queued = []
    for (const effect of effects) {
      effect()
    }
    return output
  },
  /** Run every effect's cleanup and forget all state. */
  unmount(): void {
    for (const effect of effects) {
      effect.cleanup?.()
      effect.cleanup = undefined
    }
    effects = []
    slots = []
    queued = []
  }
}
