import { describe, expect, it } from 'vitest'
import { buildLiveStatus } from '@main/sources/liveStatus'

describe('buildLiveStatus', () => {
  it('orders keys the same way whatever order the fields come in', () => {
    const a = buildLiveStatus({ viewers: 5, title: 't', category: 'c', startedAt: 9, likes: 2 })
    const b = buildLiveStatus({ likes: 2, startedAt: 9, category: 'c', title: 't', viewers: 5 })
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })

  it('leaves unknown or invalid fields out instead of writing 0 or an empty string', () => {
    expect(
      buildLiveStatus({
        viewers: Number.NaN,
        title: '',
        category: '',
        startedAt: Number.POSITIVE_INFINITY,
        likes: -1,
        degraded: false
      })
    ).toEqual({ state: 'live' })
    expect(buildLiveStatus({})).toEqual({ state: 'live' })
  })

  it('keeps a real zero', () => {
    expect(buildLiveStatus({ viewers: 0, likes: 0 })).toEqual({
      state: 'live',
      viewers: 0,
      likes: 0
    })
  })
})
