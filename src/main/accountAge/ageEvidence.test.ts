import { describe, expect, it } from 'vitest'
import { ageVerdict, parseJoinedText, readJoinedText } from '@main/accountAge/ageEvidence'

const NOW = Date.parse('2026-12-13T20:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** The age range (ms) a parsed text allows, as of NOW. */
function ageRange(text: string): [number, number] | undefined {
  const window = parseJoinedText(text, NOW)
  return window === undefined ? undefined : [NOW - window.latestMs, NOW - window.earliestMs]
}

describe('parseJoinedText', () => {
  it('reads the captured wording', () => {
    expect(ageRange('Joined 15 years ago')).toEqual([14.5 * 365 * DAY, 16 * 366 * DAY])
    expect(ageRange('Joined 9 years ago')).toEqual([8.5 * 365 * DAY, 10 * 366 * DAY])
  })

  it('reads every unit of YouTube’s relative-time grammar, singular and plural', () => {
    expect(ageRange('Joined 5 hours ago')).toEqual([4.5 * HOUR, 6 * HOUR])
    expect(ageRange('Joined 1 hour ago')).toEqual([0.5 * HOUR, 2 * HOUR])
    expect(ageRange('Joined 1 day ago')).toEqual([0.5 * DAY, 2 * DAY])
    expect(ageRange('Joined 3 days ago')).toEqual([2.5 * DAY, 4 * DAY])
    expect(ageRange('Joined 2 weeks ago')).toEqual([10.5 * DAY, 21 * DAY])
    expect(ageRange('Joined 1 month ago')).toEqual([14 * DAY, 62 * DAY])
    expect(ageRange('Joined 30 minutes ago')).toEqual([29.5 * 60_000, 31 * 60_000])
    expect(ageRange('Joined 10 seconds ago')).toEqual([9500, 11_000])
  })

  it('never goes below zero for "0"', () => {
    expect(ageRange('Joined 0 minutes ago')).toEqual([0, 60_000])
  })

  it('refuses any other wording rather than guessing', () => {
    for (const text of [
      'Joined today',
      'Joined Mar 5, 2020',
      'Joined 3 days',
      'joined 3 days ago',
      'Joined three days ago',
      'Joined 3 fortnights ago',
      'Joined 1,000 days ago',
      'Beigetreten vor 3 Tagen',
      'Joined 3 days ago!',
      ''
    ]) {
      expect(parseJoinedText(text, NOW)).toBeUndefined()
    }
  })
})

describe('readJoinedText', () => {
  /** A moderator channel-activity panel in the captured shape, with these list items. */
  function panel(items: unknown[]): unknown {
    return {
      content: {
        engagementPanelSectionListRenderer: {
          content: { sectionListRenderer: { contents: items } }
        }
      }
    }
  }
  const identity = (text: string): unknown => ({
    liveChatProfileIdentityViewModel: {
      channelName: { content: '@somechatter' },
      channelCreateTime: { content: text },
      channelSubscriberCount: { content: '4 subscribers' }
    }
  })
  const heading = {
    listItemViewModel: { title: { content: 'Moderated activities in the last year' } }
  }

  it('reads the join text from the captured panel shape', () => {
    expect(readJoinedText(panel([identity('Joined 9 years ago'), heading]))).toEqual({
      kind: 'text',
      text: 'Joined 9 years ago'
    })
  })

  it('has no text for a panel without one, or with two that disagree', () => {
    expect(readJoinedText(panel([heading]))).toEqual({ kind: 'no-text' })
    expect(
      readJoinedText(panel([identity('Joined 9 years ago'), identity('Joined 2 days ago')]))
    ).toEqual({ kind: 'no-text' })
  })

  it('ignores a join text anywhere but the panel list', () => {
    const elsewhere = {
      ...(panel([heading]) as object),
      other: { a: identity('Joined 2 days ago') }
    }
    expect(readJoinedText(elsewhere)).toEqual({ kind: 'no-text' })
  })

  it('is not a panel for any other shape', () => {
    for (const value of [undefined, null, 'x', 1, [], {}, { content: {} }]) {
      expect(readJoinedText(value)).toEqual({ kind: 'no-panel' })
    }
  })
})

describe('ageVerdict', () => {
  const exact = (ageMs: number) => ({ earliestMs: NOW - ageMs, latestMs: NOW - ageMs })

  it('is younger only when the whole window is under the threshold', () => {
    expect(ageVerdict(exact(5 * HOUR), 1, NOW)).toBe('younger')
    expect(ageVerdict(exact(6 * DAY), 7, NOW)).toBe('younger')
    expect(ageVerdict(exact(8 * DAY), 7, NOW)).toBe('older')
  })

  it('treats the threshold as exclusive: exactly one day old is not under one day', () => {
    expect(ageVerdict(exact(DAY), 1, NOW)).toBe('older')
    expect(ageVerdict(exact(DAY - 1), 1, NOW)).toBe('younger')
  })

  it('is unsure when a relative join text straddles the threshold', () => {
    // "Joined 1 day ago" means 12 to 48 hours old.
    const oneDay = parseJoinedText('Joined 1 day ago', NOW)!
    expect(ageVerdict(oneDay, 1, NOW)).toBe('unsure')
    expect(ageVerdict(oneDay, 7, NOW)).toBe('younger')
    expect(ageVerdict(parseJoinedText('Joined 9 years ago', NOW)!, 7, NOW)).toBe('older')
  })

  it('never calls a future or reversed window young', () => {
    expect(ageVerdict({ earliestMs: NOW + DAY, latestMs: NOW + DAY }, 7, NOW)).toBe('unsure')
    expect(ageVerdict({ earliestMs: NOW - HOUR, latestMs: NOW - 2 * HOUR }, 7, NOW)).toBe('unsure')
  })
})
