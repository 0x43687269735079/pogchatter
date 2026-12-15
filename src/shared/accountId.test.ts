import { describe, expect, it } from 'vitest'
import { isAccountId } from '@shared/accountId'

describe('isAccountId', () => {
  it('accepts each platform’s own id format', () => {
    expect(isAccountId('twitch', '123456789')).toBe(true)
    expect(isAccountId('youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa')).toBe(true)
    expect(isAccountId('youtube', 'UCa-b_c1234567890123456_')).toBe(true)
  })

  it('refuses names, placeholders and the other platform’s ids', () => {
    for (const id of [
      'Unknown',
      'auto-mod',
      'youtube',
      '@somechatter',
      'someviewer',
      '',
      ' 1',
      '12a'
    ]) {
      expect(isAccountId('twitch', id)).toBe(false)
      expect(isAccountId('youtube', id)).toBe(false)
    }
    expect(isAccountId('youtube', '123456789')).toBe(false)
    expect(isAccountId('twitch', 'UCaaaaaaaaaaaaaaaaaaaaaa')).toBe(false)
    expect(isAccountId('youtube', 'UCaaaaaaaaaaaaaaaaaaaaa')).toBe(false) // invalid-id fixture
    expect(isAccountId('twitch', 42)).toBe(false)
  })
})
