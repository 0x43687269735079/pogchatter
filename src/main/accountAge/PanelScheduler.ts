import { AsyncLocalStorage } from 'node:async_hooks'
import { withRequestSignal } from '@main/net/requestSignal'
import { RequestSlot, type SlotOutcome } from '@main/RequestSlot'

/** Panel requests start at least this far apart: no faster than a moderator opening cards. */
export const PANEL_SPACING_MS = 4000
/** How many background requests may wait; the next is refused with {@link PanelQueueFullError}. */
export const PANEL_BACKGROUND_QUEUE_CAP = 30
/**
 * How long an interactive request may wait for its turn; then it is given up unsent. Somebody is
 * looking at the card: an answer that it can't be shown beats one that never comes.
 */
export const PANEL_INTERACTIVE_WAIT_MS = 30_000
/** A panel request is aborted after this long, and its slot given up on this long after that. */
const PANEL_DEADLINE_MS = 15_000
const PANEL_ABORT_GRACE_MS = 2000

/** The `error` of a background request refused because the background queue was full. */
export class PanelQueueFullError extends Error {
  constructor() {
    super('too many panel requests are waiting')
    this.name = 'PanelQueueFullError'
  }
}

/**
 * Thrown by a `run` that found, when its turn came, that it no longer needs to ask: no request
 * was made, so the turn doesn't count towards the spacing and the next request starts at once.
 */
export class PanelRequestSkipped extends Error {
  constructor() {
    super('panel request no longer needed')
    this.name = 'PanelRequestSkipped'
  }
}

/** Whose request it is: the column it is asked through, and which opening of that column. */
export interface PanelOwner {
  channelId: string
  columnEpoch: number
}

export type PanelPriority = 'interactive' | 'background'

/** Which of a column's requests {@link PanelScheduler.revoke} stops. */
export type PanelRevokeScope = 'all' | 'background'

interface PanelJob {
  owner: PanelOwner
  priority: PanelPriority
  run: (signal: AbortSignal) => Promise<unknown>
  answer: (outcome: SlotOutcome<unknown>) => void
  /** Interactive only: gives the request up if it is still waiting when it fires. */
  waitLimit?: ReturnType<typeof setTimeout>
}

/** The scheduler turn a panel request runs in; see {@link currentPanelTurn}. */
export interface PanelTurn {
  /**
   * Wait until one more panel request may go out in this turn, {@link PANEL_SPACING_MS} after
   * the turn's last one, and count it: the next turn starts no sooner than that far after it.
   * Answers false at once, counting nothing, when the turn was stopped (its deadline passed, or it
   * was revoked): then no request may be made.
   */
  nextRequest(): Promise<boolean>
}

const turns = new AsyncLocalStorage<PanelTurn>()

/**
 * The scheduler turn the calling work runs in, or undefined outside one (a direct call): a
 * request made a second time inside a turn asks it first, so that every panel request is spaced.
 */
export function currentPanelTurn(): PanelTurn | undefined {
  return turns.getStore()
}

/** Resolves once `work` has ended, whichever way. */
function ended(work: Promise<unknown>): Promise<void> {
  return work.then(
    () => undefined,
    () => undefined
  )
}

/**
 * The one place YouTube moderator-panel requests are made from, whoever wants them (account-age
 * lookups in the background, a user card interactively):
 *
 * - one request in flight at a time, never two, even when one ignores its abort (the slot stays
 *   taken until it really ends);
 * - requests start at least {@link PANEL_SPACING_MS} apart, measured from start to start, also
 *   a second request inside one turn ({@link PanelTurn.nextRequest}); a turn that sent nothing
 *   ({@link PanelRequestSkipped}) doesn't count;
 * - interactive requests go before every waiting background one; each kind in arrival order;
 * - at most {@link PANEL_BACKGROUND_QUEUE_CAP} background requests wait, and the next is refused
 *   at once; interactive requests are not counted against that;
 * - a request is aborted 15 s after it started, and answered at the latest 2 s after that;
 * - an interactive request still waiting for its turn after {@link PANEL_INTERACTIVE_WAIT_MS} is
 *   answered `timeout` and never sent, so one never waits without end behind a request that
 *   won't stop (background requests are given up by whoever made them, see {@link withdraw});
 * - {@link revoke} answers a column's waiting requests `aborted` without running them, and aborts
 *   its request in flight; scoped to `background`, it leaves the column's interactive requests
 *   alone;
 * - {@link withdraw} takes one owner's unstarted requests out of the queue.
 *
 * Every `run` is called inside `withRequestSignal`, so requests made by a library that takes no
 * signal are aborted with it too, and inside its {@link PanelTurn} ({@link currentPanelTurn}).
 */
export class PanelScheduler {
  readonly #slot: RequestSlot
  readonly #interactive: PanelJob[] = []
  readonly #background: PanelJob[] = []
  /** The job holding the slot, until its work has really ended. */
  #running: PanelJob | undefined
  /**
   * Runs for {@link PANEL_SPACING_MS} from each start; nothing starts while it does. A timer, not
   * a comparison of clock readings, so setting the clock can neither shorten nor stretch it.
   */
  #spacing: ReturnType<typeof setTimeout> | undefined
  /** The running turn's second request, waiting for {@link #spacing} to end. */
  #spacingWaiter: (() => void) | undefined

  constructor(options: { onFault?: (why: string) => void } = {}) {
    this.#slot = new RequestSlot({
      deadlineMs: PANEL_DEADLINE_MS,
      abortGraceMs: PANEL_ABORT_GRACE_MS,
      ...(options.onFault !== undefined ? { onFault: options.onFault } : {})
    })
  }

  /**
   * Make a panel request when its turn comes. Never rejects.
   *
   * Args:
   *   owner: The column the request is asked through; see {@link revoke}.
   *   run: Makes the request; it must stop when its signal aborts. Called at most once, at once
   *     when nothing is in the way. It may throw {@link PanelRequestSkipped} instead of asking.
   *   priority: `interactive` goes before all waiting `background` requests.
   *
   * Returns:
   *   The value, or why there is none: `timeout`, `aborted` (revoked), `quarantined` (it ignored
   *   its abort), or `error` with what `run` threw or a {@link PanelQueueFullError}.
   */
  request<T>(
    owner: PanelOwner,
    run: (signal: AbortSignal) => Promise<T>,
    priority: PanelPriority
  ): Promise<SlotOutcome<T>> {
    if (priority === 'background' && this.#background.length >= PANEL_BACKGROUND_QUEUE_CAP) {
      return Promise.resolve({ ok: false, reason: 'error', error: new PanelQueueFullError() })
    }
    return new Promise((resolve) => {
      const queue = priority === 'interactive' ? this.#interactive : this.#background
      const answer = resolve as (outcome: SlotOutcome<unknown>) => void
      const job: PanelJob = { owner, priority, run, answer }
      queue.push(job)
      if (priority === 'interactive') {
        job.waitLimit = setTimeout(() => {
          this.#giveUpWaiting(job)
        }, PANEL_INTERACTIVE_WAIT_MS)
      }
      this.#pump()
    })
  }

  /**
   * Stop a column's panel work: its waiting requests are answered `aborted` and never run (they
   * free their places in the queue at once), and its request in flight is aborted. Requests made
   * for the column afterwards are new work.
   *
   * Args:
   *   channelId: The column.
   *   scope: `all` (the column closed, or its login changed) stops interactive requests too;
   *     `background` leaves them waiting and running, for when only the background work has lost
   *     its reason (account-age flagging switched off, the lookups backed off).
   */
  revoke(channelId: string, scope: PanelRevokeScope = 'all'): void {
    const revoked = (job: PanelJob): boolean =>
      job.owner.channelId === channelId && (scope === 'all' || job.priority === 'background')
    this.#dropQueued(revoked)
    if (this.#running !== undefined && revoked(this.#running)) {
      this.#slot.abort(new Error('panel request revoked'))
    }
  }

  /**
   * Take back requests that have not started: those made with this very `owner` object are
   * answered `aborted`, never run, and free their places in the queue at once. One that has
   * started is left to finish.
   */
  withdraw(owner: PanelOwner): void {
    this.#dropQueued((job) => job.owner === owner)
  }

  /** An interactive request waited its limit without starting: answer `timeout`, send nothing. */
  #giveUpWaiting(job: PanelJob): void {
    const at = this.#interactive.indexOf(job)
    if (at !== -1) {
      this.#interactive.splice(at, 1)
      job.answer({ ok: false, reason: 'timeout', error: new Error('waited too long for a turn') })
    }
  }

  #dropQueued(dropped: (job: PanelJob) => boolean): void {
    for (const queue of [this.#interactive, this.#background]) {
      const kept: PanelJob[] = []
      for (const job of queue.splice(0)) {
        if (dropped(job)) {
          clearTimeout(job.waitLimit)
          job.answer({ ok: false, reason: 'aborted' })
        } else {
          kept.push(job)
        }
      }
      queue.push(...kept)
    }
  }

  /**
   * Start the next request when none is running and the spacing has passed; otherwise the end of
   * whichever is in the way calls this again.
   */
  #pump(): void {
    if (this.#running !== undefined || this.#spacing !== undefined) {
      return
    }
    const job = this.#interactive.shift() ?? this.#background.shift()
    if (job !== undefined) {
      void this.#start(job)
    }
  }

  async #start(job: PanelJob): Promise<void> {
    clearTimeout(job.waitLimit)
    this.#running = job
    this.#armSpacing()
    let work: Promise<unknown> = Promise.resolve()
    const outcome = await this.#slot.run((signal) => {
      work = turns.run(this.#turn(signal), () =>
        withRequestSignal(signal, async () => job.run(signal))
      )
      return work
    })
    if (!outcome.ok && outcome.error instanceof PanelRequestSkipped) {
      // Nothing was sent, and nothing was waiting on the spacing when this turn began.
      clearTimeout(this.#spacing)
      this.#spacing = undefined
    }
    job.answer(outcome)
    if (!outcome.ok && outcome.reason === 'quarantined') {
      // The slot is still held by work that ignored its abort: nothing starts until it ends.
      await ended(work)
    }
    this.#running = undefined
    this.#pump()
  }

  /** Nothing starts for {@link PANEL_SPACING_MS} from now; then a waiting request may go. */
  #armSpacing(): void {
    this.#spacing = setTimeout(() => {
      this.#spacing = undefined
      this.#spacingWaiter?.()
      this.#pump()
    }, PANEL_SPACING_MS)
  }

  /** The turn of the request that `signal` stops; see {@link PanelTurn}. */
  #turn(signal: AbortSignal): PanelTurn {
    return {
      nextRequest: async () => {
        if (this.#spacing !== undefined) {
          await this.#spacingEnded(signal)
        }
        if (signal.aborted) {
          return false
        }
        this.#armSpacing()
        return true
      }
    }
  }

  /** Resolves when {@link #spacing} ends, or as soon as `signal` aborts. */
  #spacingEnded(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        signal.removeEventListener('abort', done)
        this.#spacingWaiter = undefined
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
      this.#spacingWaiter = done
      if (signal.aborted) {
        done()
      }
    })
  }
}
