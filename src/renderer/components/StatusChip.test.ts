import { describe, expect, it } from 'vitest'
import { liveDetails } from '@renderer/components/StatusChip'

const STARTED = Date.parse('2026-12-13T18:00:00Z')

describe('liveDetails', () => {
  it('shows viewers and uptime on the chip and every known detail in the tooltip', () => {
    const details = liveDetails(
      {
        state: 'live',
        viewers: 17903,
        title: 'Late night chat',
        category: 'Just Chatting',
        startedAt: STARTED
      },
      STARTED + 134 * 60_000
    )
    expect(details.meta).toBe(`${(17903).toLocaleString()} · 2h 14m`)
    expect(details.tooltip).toBe(
      [
        'Late night chat',
        'Just Chatting',
        `${(17903).toLocaleString()} watching`,
        'live for 2h 14m'
      ].join('\n')
    )
  })

  it('leaves out what the platform did not give (YouTube: no start time, but likes)', () => {
    const details = liveDetails({ state: 'live', viewers: 50, likes: 7 }, STARTED)
    expect(details.meta).toBe('50')
    expect(details.tooltip).toBe('50 watching\n7 likes')
  })

  it('has nothing to show for a bare live status', () => {
    expect(liveDetails({ state: 'live' }, STARTED)).toEqual({ meta: undefined, tooltip: undefined })
  })
})
