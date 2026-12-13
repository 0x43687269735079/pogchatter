import { describe, expect, it } from 'vitest'
import { parseAgeDays } from '@renderer/components/AccountAgeSettings'

describe('parseAgeDays', () => {
  it('accepts a whole number of days in 1–365', () => {
    expect(parseAgeDays('7')).toBe(7)
    expect(parseAgeDays(' 30 ')).toBe(30)
    expect(parseAgeDays('1')).toBe(1)
    expect(parseAgeDays('365')).toBe(365)
  })

  it('refuses half-typed and out-of-range drafts instead of turning them into a threshold', () => {
    for (const draft of ['', ' ', '0', '366', '1.5', '-3', '7d', 'abc', '1000']) {
      expect(parseAgeDays(draft)).toBeUndefined()
    }
  })
})
