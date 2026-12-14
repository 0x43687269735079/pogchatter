/** How one {@link RequestSlot.run} ended. */
export type SlotOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'timeout' | 'aborted' | 'error' | 'quarantined'; error?: unknown }

/** Why the work in flight was told to stop. */
type StopCause = 'timeout' | 'aborted'

/**
 * One request at a time, with a deadline that cancels the work instead of only giving up on it.
 *
 * The slot is busy from the moment `work` starts until the promise it returned settles, whatever
 * `run` has answered meanwhile, so two pieces of work are never out together. At `deadlineMs`, or
 * when the parent signal or {@link abort} fires, the work's signal is aborted. Work that has still
 * not settled `abortGraceMs` after that did not honour the abort: `run` answers `quarantined`,
 * `onFault` is told, and the slot stays busy until the work finally settles.
 */
export class RequestSlot {
  readonly #deadlineMs: number
  readonly #abortGraceMs: number
  readonly #onFault: ((why: string) => void) | undefined
  #busy = false
  #quarantined = false
  /** Stops the work in flight; undefined while the slot is free. */
  #stop: ((cause: StopCause, reason: unknown) => void) | undefined

  constructor(options: {
    deadlineMs: number
    abortGraceMs: number
    onFault?: (why: string) => void
  }) {
    this.#deadlineMs = options.deadlineMs
    this.#abortGraceMs = options.abortGraceMs
    this.#onFault = options.onFault
  }

  /** Whether work is out, including work that ignored its abort. */
  get busy(): boolean {
    return this.#busy
  }

  /**
   * Run `work` in the slot. Never rejects.
   *
   * Args:
   *   work: Starts the request; it must stop when the signal it is given aborts.
   *   parent: Aborting it aborts the work. Already aborted, `work` is never called.
   *
   * Returns:
   *   The value; or why there is none: `timeout` (deadline), `aborted` (parent or `abort()`),
   *   `error` (the work failed, or the slot was busy), `quarantined` (the work ignored its abort,
   *   or the slot is still held by work that did).
   */
  run<T>(work: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<SlotOutcome<T>> {
    if (parent?.aborted === true) {
      return Promise.resolve({ ok: false, reason: 'aborted', error: parent.reason })
    }
    if (this.#busy) {
      return Promise.resolve(
        this.#quarantined
          ? { ok: false, reason: 'quarantined' }
          : { ok: false, reason: 'error', error: new Error('request slot is busy') }
      )
    }
    return this.#fly(work, parent)
  }

  /** Abort the work in flight, if any; its `run` answers `aborted` once the work settles. */
  abort(reason?: unknown): void {
    this.#stop?.('aborted', reason ?? new Error('request aborted'))
  }

  #fly<T>(
    work: (signal: AbortSignal) => Promise<T>,
    parent: AbortSignal | undefined
  ): Promise<SlotOutcome<T>> {
    const controller = new AbortController()
    let cause: StopCause | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let answer: (outcome: SlotOutcome<T>) => void = () => undefined
    const outcome = new Promise<SlotOutcome<T>>((resolve) => {
      answer = resolve
    })
    const stop = (why: StopCause, reason: unknown): void => {
      if (cause !== undefined) {
        return
      }
      cause = why
      clearTimeout(deadlineTimer)
      controller.abort(reason)
      graceTimer = setTimeout(() => {
        this.#quarantined = true
        this.#onFault?.(`request still running ${this.#abortGraceMs} ms after its abort (${why})`)
        answer({ ok: false, reason: 'quarantined', error: reason })
      }, this.#abortGraceMs)
    }
    const deadlineTimer = setTimeout(() => {
      stop('timeout', new Error(`no answer within ${this.#deadlineMs} ms`))
    }, this.#deadlineMs)
    const onParentAbort = (): void => {
      stop('aborted', parent?.reason)
    }
    parent?.addEventListener('abort', onParentAbort, { once: true })
    const release = (): void => {
      clearTimeout(deadlineTimer)
      clearTimeout(graceTimer)
      parent?.removeEventListener('abort', onParentAbort)
      this.#busy = false
      this.#quarantined = false
      this.#stop = undefined
    }
    this.#busy = true
    this.#stop = stop
    startWork(work, controller.signal).then(
      (value) => {
        release()
        // An answer that arrives after the abort is not used: the caller was told to stop waiting.
        answer(
          cause === undefined
            ? { ok: true, value }
            : { ok: false, reason: cause, error: controller.signal.reason }
        )
      },
      (error: unknown) => {
        release()
        answer({ ok: false, reason: cause ?? 'error', error })
      }
    )
    return outcome
  }
}

/** Call `work`, turning a synchronous throw into a rejection. */
function startWork<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return work(signal)
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}
