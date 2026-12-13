import { describe, expect, it } from 'vitest'
import type { AccountAgeRule } from '@shared/model'
import {
  extractChannelCreateTime,
  matchAgeRule,
  parseJoinedText
} from '@main/accountAge/ageEvidence'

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

describe('extractChannelCreateTime', () => {
  const panel = {
    content: {
      engagementPanelSectionListRenderer: {
        content: {
          sectionListRenderer: {
            contents: [
              {
                liveChatProfileIdentityViewModel: {
                  channelName: { content: '@somechatter' },
                  channelCreateTime: { content: 'Joined 9 years ago' },
                  channelSubscriberCount: { content: '4 subscribers' }
                }
              },
              { listItemViewModel: { title: { content: 'Moderated activities in the last year' } } }
            ]
          }
        }
      }
    }
  }

  it('finds the join text in the captured panel shape', () => {
    expect(extractChannelCreateTime(panel)).toBe('Joined 9 years ago')
  })

  it('answers undefined for a panel without it, and for any other input', () => {
    for (const value of [
      undefined,
      null,
      'x',
      1,
      [],
      {},
      { liveChatProfileIdentityViewModel: {} }
    ]) {
      expect(extractChannelCreateTime(value)).toBeUndefined()
    }
  })

  it('stays bounded on a deeply nested response', () => {
    let deep: unknown = {
      liveChatProfileIdentityViewModel: { channelCreateTime: { content: 'x' } }
    }
    for (let i = 0; i < 100; i++) {
      deep = { a: deep }
    }
    expect(extractChannelCreateTime(deep)).toBeUndefined()
  })
})

describe('matchAgeRule', () => {
  const ban: AccountAgeRule = { underDays: 1, action: { kind: 'ban' } }
  const timeout: AccountAgeRule = { underDays: 3, action: { kind: 'timeout', seconds: 600 } }
  const highlight: AccountAgeRule = { underDays: 7, action: { kind: 'highlight' } }
  const rules = [highlight, ban, timeout]
  const exact = (ageMs: number) => ({ earliestMs: NOW - ageMs, latestMs: NOW - ageMs })

  it('applies the strictest rule an exact age is under, whatever the rule order', () => {
    expect(matchAgeRule(exact(5 * HOUR), rules, NOW)).toEqual({ kind: 'match', rule: ban })
    expect(matchAgeRule(exact(2 * DAY), rules, NOW)).toEqual({ kind: 'match', rule: timeout })
    expect(matchAgeRule(exact(6 * DAY), [...rules].reverse(), NOW)).toEqual({
      kind: 'match',
      rule: highlight
    })
  })

  it('treats a threshold as exclusive: exactly one day old is not under one day', () => {
    expect(matchAgeRule(exact(DAY), [ban], NOW)).toEqual({ kind: 'none' })
    expect(matchAgeRule(exact(DAY - 1), [ban], NOW)).toEqual({ kind: 'match', rule: ban })
  })

  it('skips a stricter rule the window only straddles and applies the next certain one', () => {
    const oneDay = parseJoinedText('Joined 1 day ago', NOW)!
    expect(matchAgeRule(oneDay, [ban, highlight], NOW)).toEqual({ kind: 'match', rule: highlight })
  })

  it('is ambiguous when the only rules in reach are straddled', () => {
    const oneDay = parseJoinedText('Joined 1 day ago', NOW)!
    expect(matchAgeRule(oneDay, [ban], NOW)).toEqual({ kind: 'ambiguous' })
  })

  it('matches nothing for an old account or no rules', () => {
    expect(matchAgeRule(parseJoinedText('Joined 9 years ago', NOW)!, rules, NOW)).toEqual({
      kind: 'none'
    })
    expect(matchAgeRule(exact(HOUR), [], NOW)).toEqual({ kind: 'none' })
  })
})
