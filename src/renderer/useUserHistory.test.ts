import { describe, expect, it } from 'vitest'
import type { UserHistoryResult } from '@shared/userHistory'
import { loadingFrom, shownResult } from '@renderer/useUserHistory'

const RESULT: UserHistoryResult & { ok: true } = {
  ok: true,
  requestId: 3,
  rows: [],
  streams: [],
  total: 0,
  truncated: false,
  filesScanned: 1,
  malformedLines: 0,
  failures: []
}

describe('shownResult', () => {
  it('shows a finished search, and keeps showing it while a reload runs', () => {
    expect(shownResult({ status: 'done', scope: 'channel', result: RESULT })).toBe(RESULT)
    expect(shownResult({ status: 'loading', scope: 'channel', previous: RESULT })).toBe(RESULT)
  })

  it('shows nothing before the first result, or after an error', () => {
    expect(shownResult({ status: 'idle' })).toBeUndefined()
    expect(shownResult({ status: 'loading', scope: 'all' })).toBeUndefined()
    expect(shownResult({ status: 'error', scope: 'all', error: 'x' })).toBeUndefined()
  })
})

describe('loadingFrom', () => {
  it('keeps the shown rows while the same scope reloads', () => {
    expect(loadingFrom({ status: 'done', scope: 'channel', result: RESULT }, 'channel')).toEqual({
      status: 'loading',
      scope: 'channel',
      previous: RESULT
    })
  })

  it('drops them when the scope changes, so other chats’ rows never show as this chat’s', () => {
    expect(loadingFrom({ status: 'done', scope: 'all', result: RESULT }, 'channel')).toEqual({
      status: 'loading',
      scope: 'channel'
    })
    expect(loadingFrom({ status: 'loading', scope: 'channel', previous: RESULT }, 'all')).toEqual({
      status: 'loading',
      scope: 'all'
    })
  })

  it('starts empty from idle or an error', () => {
    expect(loadingFrom({ status: 'idle' }, 'all')).toEqual({ status: 'loading', scope: 'all' })
    expect(loadingFrom({ status: 'error', scope: 'all', error: 'x' }, 'all')).toEqual({
      status: 'loading',
      scope: 'all'
    })
  })
})
