import { describe, expect, it } from 'vitest'
import type { Fragment } from '@shared/model'
import { atName, clockHM, formatUptime, plainText } from '@renderer/format'

describe('atName', () => {
  it('adds @ to a bare name (Twitch display names)', () => {
    expect(atName('mossflower')).toBe('@mossflower')
  })

  it('leaves an existing @ untouched (YouTube handles)', () => {
    expect(atName('@KozumiNezō')).toBe('@KozumiNezō')
  })
})

describe('plainText', () => {
  it('flattens a link fragment to its shown text, alongside emotes and plain text', () => {
    const fragments: Fragment[] = [
      { type: 'text', text: 'thanks ' },
      { type: 'gif', text: '[X GIF by Y]', url: 'https://example.test/g.gif', id: 'x' },
      { type: 'text', text: ' ' },
      { type: 'emote', code: 'Kappa', url: 'u', provider: '7tv' }
    ]
    expect(plainText(fragments)).toBe('thanks [X GIF by Y] Kappa')
  })
})

describe('clockHM', () => {
  // Local times so the test doesn't depend on the runner's timezone.
  const now = new Date(2026, 5, 8, 12, 0) // 8 Jun 2026, 12:00

  it('shows just HH:MM for a message from the same day', () => {
    expect(clockHM(new Date(2026, 5, 8, 18, 39).getTime(), now)).toBe('18:39')
    expect(clockHM(new Date(2026, 5, 8, 9, 5).getTime(), now)).toBe('09:05')
  })

  it('prefixes the date for a message from another day', () => {
    expect(clockHM(new Date(2026, 5, 7, 18, 39).getTime(), now)).toBe('7 Jun 18:39')
    expect(clockHM(new Date(2026, 0, 2, 10, 52).getTime(), now)).toBe('2 Jan 10:52')
  })
})

describe('formatUptime', () => {
  const MIN = 60_000
  it('reads minutes, then hours and minutes, then days and hours', () => {
    expect(formatUptime(30_000)).toBe('<1m')
    expect(formatUptime(4 * MIN)).toBe('4m')
    expect(formatUptime(59 * MIN + 59_000)).toBe('59m')
    expect(formatUptime(60 * MIN)).toBe('1h 00m')
    expect(formatUptime(125 * MIN)).toBe('2h 05m')
    expect(formatUptime(24 * 60 * MIN)).toBe('1d 0h')
    expect(formatUptime(27 * 60 * MIN + 30 * MIN)).toBe('1d 3h')
  })

  it('never shows a negative uptime', () => {
    expect(formatUptime(-5 * MIN)).toBe('0m')
  })
})
