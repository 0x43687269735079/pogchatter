import { describe, expect, it, type Mock, vi } from 'vitest'
import {
  type AgeDraft,
  commitAgeDraft,
  parseAgeDays,
  pendingAgeDays
} from '@renderer/components/AccountAgeSettings'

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

describe('commitAgeDraft', () => {
  function field(draft: string, saved = 7): AgeDraft & { onChange: Mock<AgeDraft['onChange']> } {
    return { draft, saved, onChange: vi.fn<AgeDraft['onChange']>() }
  }

  it('applies a typed threshold and reports it', () => {
    const pending = field('14')
    expect(commitAgeDraft(pending)).toBe('applied')
    expect(pending.onChange.mock.calls).toEqual([[{ underDays: 14 }]])
  })

  // Leaving the field and then closing the settings both commit, before anything re-renders.
  it('applies a draft once when it is committed twice in a row', () => {
    const pending = field('14')
    expect(commitAgeDraft(pending)).toBe('applied')
    expect(commitAgeDraft(pending)).toBe('unchanged')
    expect(pending.onChange).toHaveBeenCalledTimes(1)
  })

  it('has consumed the draft by the time the change is handed over', () => {
    const pending = field('14')
    pending.onChange.mockImplementation(() => {
      // A commit from inside the handler (closing the settings in response) finds nothing left.
      expect(commitAgeDraft(pending)).toBe('unchanged')
    })
    commitAgeDraft(pending)
    expect(pending.onChange).toHaveBeenCalledTimes(1)
  })

  it('applies a draft typed after an earlier one was applied', () => {
    const pending = field('14')
    commitAgeDraft(pending)
    pending.draft = '30'
    expect(commitAgeDraft(pending)).toBe('applied')
    expect(pending.onChange.mock.calls).toEqual([[{ underDays: 14 }], [{ underDays: 30 }]])
  })

  it('applies nothing for the saved threshold or an invalid draft, and tells them apart', () => {
    const same = field(' 7 ')
    expect(commitAgeDraft(same)).toBe('unchanged')
    expect(same.onChange).not.toHaveBeenCalled()
    for (const draft of ['', '0', '366', '1.5', 'abc']) {
      const invalid = field(draft)
      expect(commitAgeDraft(invalid)).toBe('invalid')
      expect(invalid.onChange).not.toHaveBeenCalled()
      expect(invalid.saved).toBe(7)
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
