/** How long a quit waits for its teardown before it goes ahead without it. */
export const QUIT_TEARDOWN_BOUND_MS = 2000

/** What a `before-quit` handler needs of Electron's event. */
export interface QuitEvent {
  preventDefault(): void
}

/**
 * A `before-quit` handler that holds the quit until every piece of `teardown`'s work has settled,
 * at most {@link QUIT_TEARDOWN_BOUND_MS}, then calls `finish` with how it ended (`completed`,
 * `failed` when any piece failed, or `2s timeout`). One piece failing doesn't end the wait for the
 * others, and every quit asked for while the teardown runs is held too; the quit `finish` asks
 * for goes ahead. A teardown that throws before returning its work counts as failed.
 */
export function holdQuitForTeardown(
  teardown: () => ReadonlyArray<Promise<unknown>>,
  finish: (outcome: string) => void
): (event: QuitEvent) => void {
  let phase: 'running' | 'draining' | 'drained' = 'running'
  return (event) => {
    if (phase === 'drained') {
      return
    }
    event.preventDefault()
    if (phase === 'draining') {
      return
    }
    phase = 'draining'
    let work: ReadonlyArray<Promise<unknown>>
    try {
      work = teardown()
    } catch (error) {
      console.error('Error during shutdown:', error)
      work = [Promise.reject(error)]
    }
    void Promise.race([
      Promise.allSettled(work).then((results) =>
        results.some((result) => result.status === 'rejected') ? 'failed' : 'completed'
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('2s timeout'), QUIT_TEARDOWN_BOUND_MS)
      )
    ]).then((outcome) => {
      phase = 'drained'
      finish(outcome)
    })
  }
}
