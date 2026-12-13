import { describe, expect, it } from 'vitest'
import { parseAgeDays, pendingAgeDays } from '@renderer/components/AccountAgeSettings'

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

describe('pendingAgeDays', () => {
  it('is the typed threshold when it is valid and differs from the saved one', () => {
    expect(pendingAgeDays('14', 7)).toBe(14)
  })

  it('is nothing to apply for the saved value or an invalid draft', () => {
    expect(pendingAgeDays('7', 7)).toBeUndefined()
    expect(pendingAgeDays('0', 7)).toBeUndefined()
    expect(pendingAgeDays('', 7)).toBeUndefined()
  })
})
