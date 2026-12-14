import { AsyncLocalStorage } from 'node:async_hooks'

const ambient = new AsyncLocalStorage<AbortSignal | undefined>()

/**
 * Run `fn` with `signal` as the ambient request signal: every outbound request started inside it,
 * however deep (including inside a library that takes no signal of its own), is aborted with it.
 * Passing `undefined` clears an outer signal, for shared work one caller's deadline must not abort.
 *
 * Args:
 *   signal: The signal requests inside `fn` follow, or undefined for none.
 *   fn: The work to run.
 *
 * Returns:
 *   What `fn` returns.
 */
export function withRequestSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>
): Promise<T> {
  return ambient.run(signal, fn)
}

/** The ambient request signal of the work this call runs in, if any. */
export function currentRequestSignal(): AbortSignal | undefined {
  return ambient.getStore()
}
