/**
 * Sanitized real `/live_chat` iframe bootstrap (capture `2-response`, 2026-06-01): the
 * `ytInitialData.continuationContents.liveChatContinuation` a chat opens with, trimmed to the
 * subtrees the reader/normalizer consume. It pins three real shapes from one capture:
 *
 * - the **Top chat / Live chat view selector** (Top chat is item 0 and selected by default;
 *   Live chat is item 1, reachable via its reload continuation),
 * - **`removeChatItemAction`** (YouTube dropping a single message outright), and
 * - **`addBannerToLiveChatCommand`** (a pinned-banner action the normalizer doesn't consume —
 *   kept as a real example of an action type that must be skipped and counted, never thrown on).
 *
 * Sanitization: tracking params replaced with placeholders, opaque continuation tokens replaced
 * with placeholders, all non-consumed renderer bodies trimmed. The video id, topic and object id,
 * message ids, author handle and channel id are synthetic values in the real formats: each
 * message id keeps the real envelope and its embedded send time, the object id is still the
 * base64 of the topic, and the topic still names the video. Chat text is made up, same shape.
 */
export const liveChatBootstrap2 = {
  continuationContents: {
    liveChatContinuation: {
      continuations: [
        {
          invalidationContinuationData: {
            invalidationId: {
              objectSource: 1056,
              objectId: 'Y2hhdH5zeW50aFZpZDAwQQ==',
              topic: 'chat~synthVid00A',
              subscribeToGcmTopics: true,
              protoCreationTimestampMs: '1780277026544'
            },
            timeoutMs: 10000,
            continuation: 'continuation-2-top-next'
          }
        }
      ],
      actions: [
        {
          clickTrackingParams: 'click-tracking-2',
          // Real unknown-to-us action type (banner contents trimmed; the normalizer skips it whole).
          addBannerToLiveChatCommand: { bannerRenderer: {} }
        },
        {
          clickTrackingParams: 'click-tracking-2',
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                message: { runs: [{ text: "I can't believe this" }] },
                authorName: { simpleText: '@synth01' },
                id: 'ChwKGkNNbVZzN2p2NUpRREZWTlpUakVkVFZOSE1R',
                timestampUsec: '1780276678943725',
                authorExternalChannelId: 'UCsynthAuthor0000000001A'
              }
            }
          }
        },
        {
          clickTrackingParams: 'click-tracking-2',
          removeChatItemAction: { targetItemId: 'ChwKGkNJM3h3cWJ2NUpRREZWTlpUaklkVFZOSE1n' }
        },
        {
          clickTrackingParams: 'click-tracking-2',
          removeChatItemAction: { targetItemId: 'ChwKGkNKcWY5S0R2NUpRREZWTlpUak1kVFZOSE13' }
        }
      ],
      header: {
        liveChatHeaderRenderer: {
          viewSelector: {
            sortFilterSubMenuRenderer: {
              subMenuItems: [
                {
                  title: 'Top chat',
                  selected: true,
                  continuation: {
                    reloadContinuationData: { continuation: 'continuation-2-top-reload' }
                  },
                  subtitle: 'Some messages, such as potential spam, may not be visible'
                },
                {
                  title: 'Live chat',
                  selected: false,
                  continuation: {
                    reloadContinuationData: { continuation: 'continuation-2-live-reload' }
                  },
                  subtitle: 'All messages are visible'
                }
              ]
            }
          }
        }
      }
    }
  }
}
