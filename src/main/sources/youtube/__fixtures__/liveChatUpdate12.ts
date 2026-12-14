/**
 * Sanitized real InnerTube `live_chat/get_live_chat` response body, captured from a logged-out
 * browser session (capture `12-second-live-chat-update-response`, 2026-06-01): two text
 * messages — one ending in a channel's custom member emoji, one plain — plus an advancing
 * invalidation-mode continuation.
 *
 * Sanitized the same way as {@link liveChatUpdate10}: trimmed to the consumed subtrees, opaque
 * continuation/menu tokens replaced with placeholders, and every id (video, topic and object id,
 * message ids, handles, channel ids, avatar and emoji image hashes, the custom emoji's channel and
 * id, and its shortcut) replaced with a synthetic value in the real format. Chat text is made up,
 * in the same shape.
 */
export const liveChatUpdate12 = {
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
              protoCreationTimestampMs: '1780318292911'
            },
            timeoutMs: 10000,
            continuation: 'continuation-12-next'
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
                    { text: 'this stream is so laggy for me' },
                    {
                      // A channel's proprietary emoji: slash-form emojiId + isCustomEmoji — must
                      // render as an emote image (largest thumbnail), keyed by its shortcut.
                      emoji: {
                        emojiId: 'UCsynthStreamer00000000g/synthEmojiId00000000001',
                        shortcuts: [':synth-emote-one:'],
                        searchTerms: ['synth-emote-one'],
                        image: {
                          thumbnails: [
                            {
                              url: 'https://yt3.ggpht.com/synthEmojiImage01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=w24-h24-c-k-nd',
                              width: 24,
                              height: 24
                            },
                            {
                              url: 'https://yt3.ggpht.com/synthEmojiImage01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=w48-h48-c-k-nd',
                              width: 48,
                              height: 48
                            }
                          ]
                        },
                        isCustomEmoji: true
                      }
                    }
                  ]
                },
                authorName: { simpleText: '@synth-v03' },
                authorPhoto: {
                  thumbnails: [
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash02-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s32-c-k-c0x00ffffff-no-rj',
                      width: 32,
                      height: 32
                    },
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash02-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s64-c-k-c0x00ffffff-no-rj',
                      width: 64,
                      height: 64
                    }
                  ]
                },
                contextMenuEndpoint: {
                  commandMetadata: { webCommandMetadata: { ignoreNavigation: true } },
                  liveChatItemContextMenuEndpoint: { params: 'menu-params-12a' }
                },
                id: 'ChwKGkNLYVN3Ym1LNXBRREZWTlpUalVkVFZOSE5R',
                timestampUsec: '1780318288762062',
                authorExternalChannelId: 'UCsynthAuthor0000000003g'
              }
            }
          }
        },
        {
          addChatItemAction: {
            item: {
              liveChatTextMessageRenderer: {
                message: { runs: [{ text: 'ok same' }] },
                authorName: { simpleText: '@synthv04' },
                authorPhoto: {
                  thumbnails: [
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash03-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s32-c-k-c0x00ffffff-no-rj',
                      width: 32,
                      height: 32
                    },
                    {
                      url: 'https://yt4.ggpht.com/synthAvatarHash03-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=s64-c-k-c0x00ffffff-no-rj',
                      width: 64,
                      height: 64
                    }
                  ]
                },
                contextMenuEndpoint: {
                  commandMetadata: { webCommandMetadata: { ignoreNavigation: true } },
                  liveChatItemContextMenuEndpoint: { params: 'menu-params-12b' }
                },
                id: 'ChwKGkNOYXN4cnFLNXBRREZWTlpUallkVFZOSE5n',
                timestampUsec: '1780318290944921',
                authorExternalChannelId: 'UCsynthAuthor0000000004w'
              }
            }
          }
        }
      ]
    }
  }
}
