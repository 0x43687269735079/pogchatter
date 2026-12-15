import { useCallback, useEffect, useRef, useState } from 'react'
import type { Platform } from '@shared/model'
import type { UserHistoryProgress, UserHistoryResult } from '@shared/userHistory'

type Found = UserHistoryResult & { ok: true }

/** Which logs a card's search reads: the chat it opened from, or every chat of the platform. */
export type HistoryScopeKind = 'channel' | 'all'

/** Where a user card's log search stands; `scope` is the search's (shown, running or failed). */
export type UserHistoryState =
  | { status: 'idle' }
  /** `previous`: the last result of the same scope, still shown while a reload runs. */
  | {
      status: 'loading'
      scope: HistoryScopeKind
      progress?: UserHistoryProgress
      previous?: Found
    }
  | { status: 'done'; scope: HistoryScopeKind; result: Found }
  | { status: 'error'; scope: HistoryScopeKind; error: string }

export interface UserHistory {
  state: UserHistoryState
  /** Start (or restart) the search in a scope; a running one is replaced. */
  load: (scope: HistoryScopeKind) => void
  /** Stop a running search; the card goes back to what it showed before. */
  cancel: () => void
}

/** The result a state shows: the finished one, or the one a reload is replacing. */
export function shownResult(state: UserHistoryState): Found | undefined {
  if (state.status === 'done') {
    return state.result
  }
  return state.status === 'loading' ? state.previous : undefined
}

/**
 * One account's logged history for the user card, fetched only on request: from the chat the card
 * opened from (`'channel'`), or from every logged chat of the platform (`'all'`). A reload of the
 * same scope keeps the previous rows until the new ones arrive; switching scope clears them, so
 * rows from other chats are never shown as this chat's. A result that arrives after the card moved
 * on — cancelled, closed, or showing another account — is ignored, and leaving cancels the search
 * in flight.
 *
 * Each load picks its own request id and sends it with the search, so progress is matched to the
 * search exactly: progress still in flight from a cancelled search never shows under the new one.
 * Ids start from the clock, so they stay distinct across a renderer reload.
 *
 * Args:
 *   platform: The account's platform.
 *   userId: The account id; a change starts over from idle.
 *   channelId: The column the card opened from (the `'channel'` scope); a change starts over.
 */
export function useUserHistory(platform: Platform, userId: string, channelId: string): UserHistory {
  const [state, setState] = useState<UserHistoryState>({ status: 'idle' })
  // Bumped on every load, cancel and account change: only the latest load may settle the state.
  const attemptRef = useRef(0)
  const loadingRef = useRef(false)
  // The last request id used; the running load's is the one its progress must carry.
  const requestIdRef = useRef(Date.now())

  const stop = useCallback((): void => {
    attemptRef.current += 1
    if (loadingRef.current) {
      loadingRef.current = false
      void window.chat.cancelUserHistory()
    }
  }, [])

  const settle = useCallback((attempt: number, next: UserHistoryState): void => {
    if (attempt === attemptRef.current) {
      loadingRef.current = false
      setState(next)
    }
  }, [])

  const load = useCallback(
    (scope: HistoryScopeKind): void => {
      attemptRef.current += 1
      const attempt = attemptRef.current
      loadingRef.current = true
      requestIdRef.current += 1
      setState((prev) => loadingFrom(prev, scope))
      const request = scope === 'all' ? { kind: 'all' as const } : { kind: scope, channelId }
      void window.chat.searchUserHistory(platform, userId, requestIdRef.current, request).then(
        (result) => {
          settle(
            attempt,
            result.ok
              ? { status: 'done', scope, result }
              : { status: 'error', scope, error: result.error }
          )
        },
        (error: unknown) => {
          const text = error instanceof Error ? error.message : String(error)
          settle(attempt, { status: 'error', scope, error: text })
        }
      )
    },
    [platform, userId, channelId, settle]
  )

  const cancel = useCallback((): void => {
    stop()
    setState((prev) =>
      prev.status === 'loading' && prev.previous !== undefined
        ? { status: 'done', scope: prev.scope, result: prev.previous }
        : { status: 'idle' }
    )
  }, [stop])

  useEffect(
    () =>
      window.chat.onUserHistoryProgress((progress) => {
        if (!loadingRef.current || progress.requestId !== requestIdRef.current) {
          return
        }
        setState((prev) => (prev.status === 'loading' ? { ...prev, progress } : prev))
      }),
    []
  )

  // Another account or chat (or closing the card) abandons this one's search.
  useEffect(() => {
    setState({ status: 'idle' })
    return stop
  }, [platform, userId, channelId, stop])

  return { state, load, cancel }
}

/** The loading state that replaces `prev`, keeping its result on screen when the scope is the same. */
export function loadingFrom(prev: UserHistoryState, scope: HistoryScopeKind): UserHistoryState {
  const previous = 'scope' in prev && prev.scope === scope ? shownResult(prev) : undefined
  return previous === undefined
    ? { status: 'loading', scope }
    : { status: 'loading', scope, previous }
}
