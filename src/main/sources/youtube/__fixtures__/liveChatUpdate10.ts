/**
 * Sanitized real InnerTube `live_chat/get_live_chat` response body, captured from a logged-out
 * browser session (capture `10-live-chat-update-response`, 2026-06-01): one text message with
 * a standard unicode emoji, plus an advancing invalidation-mode continuation.
 *
 * Trimmed to the subtrees the reader/normalizer consume (`responseContext`, `frameworkUpdates`,
 * tracking params, client ids and accessibility data are dropped). Opaque continuation/menu tokens
 * are replaced with placeholders — they're protobufs that may embed session state, and only their
 * presence matters to the parser. The video id, topic and object id, message id, author
 * handle, channel id and avatar hash are synthetic values in the real formats (the message id
 * keeps the real envelope and its embedded send time, the object id is the base64 of the topic,
 * and both avatar sizes share one hash). Chat text is made up, in the same shape.
 */
export const liveChatUpdate10 = {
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
              protoCreationTimestampMs: '1780318288918'
            },
            timeoutMs: 10000,
            continuation: 'continuation-10-next'
          }
        }
      ],
      actions: [
        {
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                message: {
                  runs: [
                    { text: 'Hi from ' },
                    {
                      // A standard unicode emoji still carries a noto image (and no width on its
                      // thumbnail) — it must render as text, not as an emote image.
                      emoji: {
                        emojiId: '🇬🇧',
                        image: {
                          thumbnails: [
                            {
                              url: 'https://fonts.gstatic.com/s/e/notoemoji/15.1/1f1ec_1f1e7/72.png'
                            }
                          ]
                        }
                      }
                    },
                    { text: ' ' }
                  ]
                },
                authorName: { simpleText: '@Synth_-_v02' },
                authorPhoto: {
                  thumbnails: [
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s32-c-k-c0x00ffffff-no-rj',
                      width: 32,
                      height: 32
                    },
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s64-c-k-c0x00ffffff-no-rj',
                      width: 64,
                      height: 64
                    }
                  ]
                },
                contextMenuEndpoint: {
                  commandMetadata: { webCommandMetadata: { ignoreNavigation: true } },
                  liveChatItemContextMenuEndpoint: { params: 'menu-params-10' }
                },
                id: 'ChwKGkNOV3A1N2lLNXBRREZWTlpUalFkVFZOSE5B',
                timestampUsec: '1780318287291168',
                authorExternalChannelId: 'UCsynthAuthor0000000002Q'
              }
            }
          }
        }
      ]
    }
  }
}
