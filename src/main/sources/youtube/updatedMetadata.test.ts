import { describe, expect, it } from 'vitest'
import { parseUpdatedMetadata } from '@main/sources/youtube/updatedMetadata'

/** A live stream's response, in the captured shape (synthetic values and token). */
const LIVE = {
  responseContext: { serviceTrackingParams: [] },
  continuation: {
    timedContinuationData: { timeoutMs: 5000, continuation: 'synthetic-continuation-1' }
  },
  actions: [
    {
      updateViewershipAction: {
        viewCount: {
          videoViewCountRenderer: {
            viewCount: { simpleText: '4,321 watching now' },
            isLive: true,
            extraShortViewCount: { simpleText: '4.3K' },
            unlabeledViewCountValue: { simpleText: '4,321' },
            originalViewCount: '4321'
          }
        }
      }
    }
  ],
  frameworkUpdates: {
    entityBatchUpdate: {
      mutations: [
        {
          entityKey: 'synthetic-key',
          payload: {
            likeCountEntity: {
              key: 'synthetic-key',
              likeCountIfLiked: { content: '210' },
              likeCountIfIndifferent: { content: '209' },
              expandedLikeCountIfIndifferent: { content: '209' },
              likeCountIfLikedNumber: '210',
              likeCountIfIndifferentNumber: '209'
            }
          }
        }
      ]
    }
  }
}

/** A scheduled stream's response with a title edit, in the captured shape. */
const TITLE_EDIT = {
  continuation: { timedContinuationData: { timeoutMs: 1000, continuation: 'synthetic-2' } },
  actions: [
    { updateDateTextAction: { dateText: { simpleText: 'Scheduled for Dec 31, 2026' } } },
    { updateTitleAction: { title: { runs: [{ text: 'Late show ' }, { text: 'part 2' }] } } },
    { updateDescriptionAction: { isEmpty: true } }
  ]
}

describe('parseUpdatedMetadata', () => {
  it('reads viewers, likes and the next request from a live response', () => {
    expect(parseUpdatedMetadata(LIVE)).toEqual({
      viewers: 4321,
      likes: 209,
      continuation: 'synthetic-continuation-1',
      timeoutMs: 5000
    })
  })

  it('reads a title edit and leaves out what the response does not carry', () => {
    expect(parseUpdatedMetadata(TITLE_EDIT)).toEqual({
      title: 'Late show part 2',
      continuation: 'synthetic-2',
      timeoutMs: 1000
    })
  })

  it('never parses localized or rounded text as a count', () => {
    const rounded = structuredClone(LIVE)
    const renderer = rounded.actions[0]!.updateViewershipAction.viewCount.videoViewCountRenderer
    renderer.originalViewCount = '4.3K'
    const likes = rounded.frameworkUpdates.entityBatchUpdate.mutations[0]!.payload.likeCountEntity
    likes.likeCountIfIndifferentNumber = '1,209'
    const update = parseUpdatedMetadata(rounded)
    expect(update.viewers).toBeUndefined()
    expect(update.likes).toBeUndefined()
  })

  // `null`, not `undefined`: absent means "keep the last count", but this count says nobody is
  // watching live any more, so the last count must go.
  it('reports a view count marked not live (the total after the stream ended) as no viewers', () => {
    const ended = structuredClone(LIVE)
    ended.actions[0]!.updateViewershipAction.viewCount.videoViewCountRenderer.isLive = false
    expect(parseUpdatedMetadata(ended).viewers).toBeNull()
    expect(parseUpdatedMetadata(ended).likes).toBe(209)
  })

  it('answers any input without throwing', () => {
    for (const value of [
      undefined,
      null,
      'x',
      1,
      [],
      {},
      { actions: 'x' },
      { actions: [null, 1] }
    ]) {
      expect(parseUpdatedMetadata(value)).toEqual({})
    }
  })
})
