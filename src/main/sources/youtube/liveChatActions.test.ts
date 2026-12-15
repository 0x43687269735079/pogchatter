import { describe, expect, it } from 'vitest'
import {
  decodeHeldToken,
  deepModerationParams,
  findActionEndpoint,
  isUndoActionLabel,
  moderationParams,
  parseHeldActions,
  parseMenuActions,
  resolveConfirmDialog,
  timeoutOptions,
  timeoutParams,
  unattendedHideParams
} from '@main/sources/youtube/liveChatActions'

function item(
  iconType: string,
  label: string,
  endpoint: unknown,
  kind = 'menuServiceItemRenderer'
) {
  return {
    [kind]: { text: { runs: [{ text: label }] }, icon: { iconType }, serviceEndpoint: endpoint }
  }
}

/** A get_item_context_menu response with the menu nested under an arbitrary wrapper. */
function menu(...items: unknown[]) {
  return {
    liveChatItemContextMenuSupportedRenderers: { menuRenderer: { items } }
  }
}

/** The real timeout shape: a signal-service endpoint opening a dialog of labelled moderate params. */
function timeoutEndpoint(durations: { label: string; params: string }[]): unknown {
  return {
    signalServiceEndpoint: {
      signal: 'CLIENT_SIGNAL',
      actions: [
        {
          openPopupAction: {
            popup: {
              showActionDialogRenderer: {
                body: {
                  showActionDialogContentRenderer: {
                    content: [
                      {
                        formRenderer: {
                          fields: [
                            {
                              optionsRenderer: {
                                items: durations.map((d) => ({
                                  optionSelectableItemRenderer: {
                                    text: { simpleText: d.label },
                                    submitEndpoint: {
                                      moderateLiveChatEndpoint: { params: d.params }
                                    }
                                  }
                                }))
                              }
                            }
                          ]
                        }
                      }
                    ]
                  }
                }
              }
            }
          }
        }
      ]
    }
  }
}

const TIMEOUT_DIALOG = timeoutEndpoint([
  { label: '10 seconds', params: 'to-10' },
  { label: '5 minutes', params: 'to-300' },
  { label: '24 hours', params: 'to-86400' }
])

// Mirrors the captured moderator menu (capture moderation/5-get-item-context-rightclick-response).
const moderatorMenu = menu(
  item('FLAG', 'Report', { getReportFormEndpoint: {}, commandMetadata: {} }),
  item('DELETE', 'Remove', {
    moderateLiveChatEndpoint: { params: 'del-token' },
    commandMetadata: {}
  }),
  item('HOURGLASS', 'Put user in timeout', TIMEOUT_DIALOG),
  item('REMOVE_CIRCLE', 'Hide user on this channel', {
    moderateLiveChatEndpoint: { params: 'ban-token' }
  })
)

/**
 * The viewer Block endpoint as really captured (capture purchase-endpoints/5-…-response): a
 * confirm dialog whose confirm button carries the actionable moderate endpoint.
 */
const BLOCK_ENDPOINT = {
  commandMetadata: {},
  confirmDialogEndpoint: {
    content: {
      confirmDialogRenderer: {
        title: { runs: [{ text: 'Block this person?' }] },
        confirmButton: {
          buttonRenderer: {
            text: { simpleText: 'Block' },
            serviceEndpoint: {
              commandMetadata: {
                webCommandMetadata: { apiUrl: '/youtubei/v1/live_chat/moderate' }
              },
              moderateLiveChatEndpoint: { params: 'block-token' }
            }
          }
        },
        cancelButton: { buttonRenderer: { text: { simpleText: 'Cancel' } } }
      }
    }
  }
}

const blockItem = {
  menuNavigationItemRenderer: {
    text: { runs: [{ text: 'Block' }] },
    icon: { iconType: 'NOT_INTERESTED' },
    navigationEndpoint: BLOCK_ENDPOINT
  }
}

const viewerMenu = menu(item('FLAG', 'Report', { getReportFormEndpoint: {} }), blockItem)

describe('parseMenuActions', () => {
  it('lists every actionable menu item with id and label', () => {
    const actions = parseMenuActions(moderatorMenu)
    expect(actions.map((a) => a.id)).toEqual(['DELETE', 'HOURGLASS', 'REMOVE_CIRCLE'])
    expect(actions.map((a) => a.label)).toEqual([
      'Remove',
      'Put user in timeout',
      'Hide user on this channel'
    ])
  })

  it("never offers Report — its endpoint only fetches a form this client can't render", () => {
    expect(parseMenuActions(moderatorMenu).some((a) => a.id === 'FLAG')).toBe(false)
    expect(parseMenuActions(viewerMenu).map((a) => a.label)).toEqual(['Block'])
  })

  it("attaches the timeout action's duration options (seconds) from the dialog", () => {
    const byLabel = Object.fromEntries(
      parseMenuActions(moderatorMenu).map((a) => [a.label, a.timeoutDurations])
    )
    expect(byLabel['Put user in timeout']).toEqual([10, 300, 86400])
    expect(byLabel['Remove']).toBeUndefined()
    expect(byLabel['Hide user on this channel']).toBeUndefined()
  })

  it('flags remove/timeout/ban/block-style actions as destructive', () => {
    const byLabel = Object.fromEntries(
      parseMenuActions(moderatorMenu).map((a) => [a.label, a.destructive])
    )
    expect(byLabel['Remove']).toBe(true)
    expect(byLabel['Put user in timeout']).toBe(true)
    expect(byLabel['Hide user on this channel']).toBe(true)
    // Block runs without YouTube's own confirm dialog here, so the UI must confirm it.
    expect(parseMenuActions(viewerMenu)).toEqual([
      { id: 'NOT_INTERESTED', label: 'Block', destructive: true }
    ])
  })

  it('reads an action carried on a menuNavigationItemRenderer too', () => {
    const actions = parseMenuActions(menu(blockItem))
    expect(actions).toEqual([{ id: 'NOT_INTERESTED', label: 'Block', destructive: true }])
  })

  it('drops items with no chat action (Go to channel, Channel Activity)', () => {
    const actions = parseMenuActions(
      menu(
        item('PERSON', 'Go to channel', { urlEndpoint: {} }, 'menuNavigationItemRenderer'),
        item('WATCH_HISTORY', 'Channel Activity', { commandMetadata: {} }), // no inner endpoint
        item('DELETE', 'Remove', { moderateLiveChatEndpoint: { params: 'x' } })
      )
    )
    expect(actions.map((a) => a.label)).toEqual(['Remove'])
  })

  it('drops the "Buy your own Super Chat" purchase CTA on a paid message', () => {
    // The real Super Chat menu: icon PURCHASE_SUPER_CHAT, a commandExecutorCommand opening the buy flow.
    const actions = parseMenuActions(
      menu(
        item('PURCHASE_SUPER_CHAT', 'Buy your own Super Chat', { commandExecutorCommand: {} }),
        item('FLAG', 'Report', { getReportFormEndpoint: {} }),
        blockItem
      )
    )
    expect(actions.map((a) => a.label)).toEqual(['Block'])
  })

  it('drops a purchase CTA by its icon type even if the label is localized', () => {
    const actions = parseMenuActions(
      menu(
        item('PURCHASE_SUPER_CHAT', 'Achète ton propre Super Chat', { commandExecutorCommand: {} })
      )
    )
    expect(actions).toEqual([])
  })

  it('refuses to resolve the purchase CTA even if its id is requested', () => {
    const data = menu(
      item('PURCHASE_SUPER_CHAT', 'Buy your own Super Chat', { commandExecutorCommand: {} })
    )
    expect(findActionEndpoint(data, 'PURCHASE_SUPER_CHAT')).toBeUndefined()
  })

  it('keeps an action whose endpoint is a confirm/sub-flow (timeout, add moderator)', () => {
    // These items don't carry a direct moderate endpoint (timeout opens a duration picker), so the
    // filter must keep any item with a non-navigation inner endpoint.
    const actions = parseMenuActions(
      menu(
        item('HOURGLASS', 'Put user in timeout', { confirmDialogEndpoint: {} }),
        item('ADD_MODERATOR', 'Add as moderator', { signalServiceEndpoint: {} })
      )
    )
    expect(actions.map((a) => a.label)).toEqual(['Put user in timeout', 'Add as moderator'])
  })

  it('returns [] for an empty, garbage, or menu-less response', () => {
    expect(parseMenuActions(undefined)).toEqual([])
    expect(parseMenuActions({})).toEqual([])
    expect(parseMenuActions({ foo: { bar: 1 } })).toEqual([])
  })

  it('skips items missing an icon type or label', () => {
    const actions = parseMenuActions(
      menu(
        { menuServiceItemRenderer: { text: { runs: [{ text: 'No icon' }] } } },
        { menuServiceItemRenderer: { icon: { iconType: 'DELETE' } } },
        item('DELETE', 'Remove', { moderateLiveChatEndpoint: { params: 'x' } })
      )
    )
    // Remove runs one direct moderation call, which the action now says (`directModerate`).
    expect(actions).toEqual([
      { id: 'DELETE', label: 'Remove', destructive: true, directModerate: true }
    ])
  })
})

describe('parseMenuActions — directModerate', () => {
  const direct = (data: unknown): Record<string, true | undefined> =>
    Object.fromEntries(parseMenuActions(data).map((a) => [a.id, a.directModerate]))

  it('marks only the items whose service endpoint is one direct moderation call', () => {
    expect(direct(moderatorMenu)).toEqual({
      DELETE: true,
      HOURGLASS: undefined,
      REMOVE_CIRCLE: true
    })
  })

  it('marks a direct item that also carries request metadata, as the moderator menu sends it', () => {
    const data = menu(
      item('REMOVE_CIRCLE', 'Hide user on this channel', {
        clickTrackingParams: 'made-up-tracking',
        commandMetadata: {
          webCommandMetadata: { sendPost: true, apiUrl: '/youtubei/v1/live_chat/moderate' }
        },
        moderateLiveChatEndpoint: { params: 'hide-token' }
      })
    )
    expect(direct(data)).toEqual({ REMOVE_CIRCLE: true })
  })

  it('does not mark a signal-service item (timeout, add moderator)', () => {
    const data = menu(
      item('HOURGLASS', 'Put user in timeout', TIMEOUT_DIALOG),
      item('ADD_MODERATOR', 'Add as moderator', {
        signalServiceEndpoint: { signal: 'CLIENT_SIGNAL', actions: [] }
      })
    )
    expect(direct(data)).toEqual({ HOURGLASS: undefined, ADD_MODERATOR: undefined })
  })

  it('does not mark a confirm dialog, even one whose confirm button moderates', () => {
    const behindDialog = item('REMOVE_CIRCLE', 'Hide user on this channel', BLOCK_ENDPOINT)
    expect(direct(menu(blockItem, behindDialog))).toEqual({
      NOT_INTERESTED: undefined,
      REMOVE_CIRCLE: undefined
    })
  })

  it('does not mark a moderation call carried on a navigation endpoint', () => {
    const data = menu({
      menuNavigationItemRenderer: {
        text: { runs: [{ text: 'Hide user on this channel' }] },
        icon: { iconType: 'REMOVE_CIRCLE' },
        navigationEndpoint: { moderateLiveChatEndpoint: { params: 'hide-token' } }
      }
    })
    expect(direct(data)).toEqual({ REMOVE_CIRCLE: undefined })
  })

  it('does not mark a moderation call that comes with a second operation or has no token', () => {
    const twoOperations = item('REMOVE_CIRCLE', 'Hide user on this channel', {
      moderateLiveChatEndpoint: { params: 'hide-token' },
      signalServiceEndpoint: { signal: 'CLIENT_SIGNAL', actions: [] }
    })
    const noToken = item('DELETE', 'Remove', { moderateLiveChatEndpoint: { params: '' } })
    expect(direct(menu(twoOperations, noToken))).toEqual({
      REMOVE_CIRCLE: undefined,
      DELETE: undefined
    })
  })
})

describe('findActionEndpoint', () => {
  it('returns the chosen action endpoint verbatim', () => {
    expect(findActionEndpoint(moderatorMenu, 'DELETE')).toEqual({
      moderateLiveChatEndpoint: { params: 'del-token' },
      commandMetadata: {}
    })
  })

  it('returns undefined for an action no longer in the menu', () => {
    expect(findActionEndpoint(moderatorMenu, 'NOPE')).toBeUndefined()
  })

  it('refuses an id whose endpoint is not an actionable chat action (S2-6)', () => {
    // A navigation-only item ("Go to channel") the display filter hides — requesting its id by
    // hand must not reach the endpoint the menu would never have surfaced as an action.
    const menu = {
      liveChatItemContextMenuSupportedRenderers: {
        menuRenderer: {
          items: [
            {
              menuNavigationItemRenderer: {
                icon: { iconType: 'OPEN_IN_NEW' },
                text: { simpleText: 'Go to channel' },
                navigationEndpoint: {
                  browseEndpoint: { browseId: 'UC1230000000000000000000' },
                  commandMetadata: {}
                }
              }
            }
          ]
        }
      }
    }
    expect(findActionEndpoint(menu, 'OPEN_IN_NEW')).toBeUndefined()
  })
})

describe('moderationParams', () => {
  it('extracts the moderate token from a direct remove/hide endpoint', () => {
    expect(moderationParams(findActionEndpoint(moderatorMenu, 'DELETE'))).toBe('del-token')
    expect(moderationParams(findActionEndpoint(moderatorMenu, 'REMOVE_CIRCLE'))).toBe('ban-token')
  })

  it("is undefined for report, block's unresolved dialog, a timeout dialog, and missing input", () => {
    expect(moderationParams(findActionEndpoint(moderatorMenu, 'FLAG'))).toBeUndefined()
    expect(moderationParams(findActionEndpoint(viewerMenu, 'NOT_INTERESTED'))).toBeUndefined()
    // A timeout carries its tokens inside a dialog, not directly on the endpoint.
    expect(moderationParams(findActionEndpoint(moderatorMenu, 'HOURGLASS'))).toBeUndefined()
    expect(moderationParams(undefined)).toBeUndefined()
    expect(moderationParams({ moderateLiveChatEndpoint: { params: '' } })).toBeUndefined()
  })
})

describe('resolveConfirmDialog', () => {
  it('returns an endpoint without a confirm dialog unchanged', () => {
    const endpoint = { moderateLiveChatEndpoint: { params: 'del-token' } }
    expect(resolveConfirmDialog(endpoint)).toBe(endpoint)
  })

  it("resolves Block's confirm dialog to the confirm button's moderate endpoint", () => {
    const resolved = resolveConfirmDialog(BLOCK_ENDPOINT)
    expect(moderationParams(resolved)).toBe('block-token')
  })

  it('is undefined when the dialog has no confirm button (shape drift)', () => {
    expect(
      resolveConfirmDialog({ confirmDialogEndpoint: { content: { confirmDialogRenderer: {} } } })
    ).toBeUndefined()
  })

  it('is undefined when the confirm button carries no endpoint', () => {
    expect(
      resolveConfirmDialog({
        confirmDialogEndpoint: {
          content: {
            confirmDialogRenderer: {
              confirmButton: { buttonRenderer: { text: { simpleText: 'Block' } } }
            }
          }
        }
      })
    ).toBeUndefined()
  })
})

describe('timeoutOptions / timeoutParams', () => {
  const endpoint = findActionEndpoint(moderatorMenu, 'HOURGLASS')

  it('reads each duration (seconds) and its moderate token from the timeout dialog', () => {
    expect(timeoutOptions(endpoint)).toEqual([
      { seconds: 10, params: 'to-10' },
      { seconds: 300, params: 'to-300' },
      { seconds: 86400, params: 'to-86400' }
    ])
  })

  it('returns the token for a chosen duration, or undefined for an unavailable one', () => {
    expect(timeoutParams(endpoint, 10)).toBe('to-10')
    expect(timeoutParams(endpoint, 86400)).toBe('to-86400')
    expect(timeoutParams(endpoint, 12345)).toBeUndefined()
  })

  it('is empty for a non-timeout endpoint', () => {
    expect(timeoutOptions(findActionEndpoint(moderatorMenu, 'DELETE'))).toEqual([])
    expect(timeoutOptions(undefined)).toEqual([])
  })
})

describe('parseHeldActions', () => {
  // The real held renderer (capture auto-moderation/1): Show/Hide carry a `text`; the per-author
  // inline buttons carry only an icon + accessibility label.
  const renderer = {
    moderationButtons: [
      {
        buttonRenderer: {
          text: { simpleText: 'Show' },
          serviceEndpoint: { moderateLiveChatEndpoint: { params: 'APP' } }
        }
      },
      {
        buttonRenderer: {
          text: { simpleText: 'Hide' },
          serviceEndpoint: { moderateLiveChatEndpoint: { params: 'KEEP' } }
        }
      }
    ],
    inlineActionButtons: [
      {
        buttonRenderer: {
          icon: { iconType: 'DELETE' },
          accessibility: { label: 'Remove' },
          tooltip: 'Remove',
          serviceEndpoint: { moderateLiveChatEndpoint: { params: 'REM' } }
        }
      },
      {
        buttonRenderer: {
          icon: { iconType: 'REMOVE_CIRCLE' },
          accessibility: { label: 'Hide user on this channel' },
          // The moderate endpoint may be wrapped (command executor) — deepModerationParams finds it.
          serviceEndpoint: {
            commandExecutorCommand: { commands: [{ moderateLiveChatEndpoint: { params: 'BAN' } }] }
          }
        }
      }
    ]
  }

  it('parses only the Show/Hide review toggle, with labels, ids, and hides flags', () => {
    const actions = parseHeldActions(renderer)
    // Show/Hide come from moderationButtons; the per-author inlineActionButtons are intentionally
    // dropped (they're reached by right-clicking the message instead). The first button shows
    // (hides=false), the second hides (hides=true).
    expect(actions.map((action) => [action.label, action.id, action.hides])).toEqual([
      ['Show', 'review-0', false],
      ['Hide', 'review-1', true]
    ])
    expect(deepModerationParams(decodeHeldToken(actions[0]?.token ?? ''))).toBe('APP')
    expect(deepModerationParams(decodeHeldToken(actions[1]?.token ?? ''))).toBe('KEEP')
  })

  it('classifies hides by label, not position, so a reordered Hide/Show set still resolves correctly', () => {
    // YouTube gives no icon to tell Show from Hide apart, only the label — so a reordered set must
    // classify by label rather than index, or the optimistic struck/unstruck would be inverted.
    const actions = parseHeldActions({
      moderationButtons: [
        {
          buttonRenderer: {
            text: { simpleText: 'Hide' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'KEEP' } }
          }
        },
        {
          buttonRenderer: {
            text: { simpleText: 'Show' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'APP' } }
          }
        }
      ]
    })
    expect(actions.map((action) => [action.label, action.hides])).toEqual([
      ['Hide', true],
      ['Show', false]
    ])
  })

  it('falls back to the [Show, Hide] order for a localized two-button set', () => {
    // Non-English labels match neither allowlist; the documented two-button order still resolves.
    const actions = parseHeldActions({
      moderationButtons: [
        {
          buttonRenderer: {
            text: { simpleText: 'Afficher' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'APP' } }
          }
        },
        {
          buttonRenderer: {
            text: { simpleText: 'Masquer' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'KEEP' } }
          }
        }
      ]
    })
    expect(actions.map((action) => action.hides)).toEqual([false, true])
  })

  it('leaves hides unset for an unrecognized label outside the standard two-button set', () => {
    const actions = parseHeldActions({
      moderationButtons: [
        {
          buttonRenderer: {
            text: { simpleText: 'Show' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'APP' } }
          }
        },
        {
          buttonRenderer: {
            text: { simpleText: 'Hide' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'KEEP' } }
          }
        },
        {
          buttonRenderer: {
            text: { simpleText: 'Escalate' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'ESC' } }
          }
        }
      ]
    })
    // Show/Hide still classify by label; the unknown third action is left pending (no optimistic flip).
    expect(actions.map((action) => [action.label, action.hides])).toEqual([
      ['Show', false],
      ['Hide', true],
      ['Escalate', undefined]
    ])
  })

  it('drops the per-author inlineActionButtons entirely', () => {
    const actions = parseHeldActions({
      inlineActionButtons: [
        {
          buttonRenderer: {
            icon: { iconType: 'DELETE' },
            accessibility: { label: 'Remove' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'REM' } }
          }
        }
      ]
    })
    expect(actions).toEqual([])
  })

  it('drops endpoint-less buttons and buttons that are not a moderation action', () => {
    const actions = parseHeldActions({
      moderationButtons: [
        {},
        { buttonRenderer: { text: { simpleText: 'No endpoint' } } },
        {
          // A non-moderation endpoint (navigation) is dropped, not surfaced as a replayable token —
          // the manager would refuse to run it, and encoding it would only mislead (S2-6).
          buttonRenderer: {
            text: { simpleText: 'Open' },
            navigationEndpoint: { urlEndpoint: { url: 'x' } }
          }
        },
        {
          buttonRenderer: {
            text: { simpleText: 'Show' },
            serviceEndpoint: { moderateLiveChatEndpoint: { params: 'APP' } }
          }
        }
      ]
    })
    // Only the moderation button survives.
    expect(actions).toHaveLength(1)
    expect(actions[0]?.label).toBe('Show')
    expect(deepModerationParams(decodeHeldToken(actions[0]?.token ?? ''))).toBe('APP')
  })

  it('ignores a non-object renderer and never throws', () => {
    expect(parseHeldActions(undefined)).toEqual([])
    expect(parseHeldActions({})).toEqual([])
  })

  it('decodeHeldToken returns undefined on a malformed token', () => {
    expect(decodeHeldToken('@@@ not valid base64 json @@@')).toBeUndefined()
  })
})

describe('isUndoActionLabel', () => {
  it('recognises the undo of a hide or a ban, however it is cased or hyphenated', () => {
    for (const label of ['Unhide user on this channel', 'UNHIDE USER', 'Un-hide user', 'Unban']) {
      expect(isUndoActionLabel(label)).toBe(true)
    }
  })

  it('leaves the hide itself, and words that only start with "un", alone', () => {
    for (const label of ['Hide user on this channel', 'Ban user', 'Hide unwanted user', '']) {
      expect(isUndoActionLabel(label)).toBe(false)
    }
  })
})

describe('unattendedHideParams', () => {
  const hide = (params: string, label = 'Hide user on this channel'): unknown =>
    item('REMOVE_CIRCLE', label, { moderateLiveChatEndpoint: { params } })

  it('returns the hide-user item’s own token from the moderator menu', () => {
    expect(unattendedHideParams(moderatorMenu)).toBe('ban-token')
  })

  it('is undefined when two items qualify', () => {
    expect(unattendedHideParams(menu(hide('first'), hide('second')))).toBeUndefined()
  })

  it('is undefined when the item is labelled as the undo', () => {
    const data = menu(hide('unhide-token', 'Unhide user on this channel'))
    expect(unattendedHideParams(data)).toBeUndefined()
  })

  it('takes the hide item when an undo item stands beside it', () => {
    const data = menu(hide('unhide-token', 'Unhide user on this channel'), hide('hide-token'))
    expect(unattendedHideParams(data)).toBe('hide-token')
  })

  it('is undefined when the item is not one direct moderation call', () => {
    const behindDialog = item('REMOVE_CIRCLE', 'Hide user on this channel', BLOCK_ENDPOINT)
    const onNavigation = {
      menuNavigationItemRenderer: {
        text: { runs: [{ text: 'Hide user on this channel' }] },
        icon: { iconType: 'REMOVE_CIRCLE' },
        navigationEndpoint: { moderateLiveChatEndpoint: { params: 'hide-token' } }
      }
    }
    const twoOperations = item('REMOVE_CIRCLE', 'Hide user on this channel', {
      moderateLiveChatEndpoint: { params: 'hide-token' },
      signalServiceEndpoint: { signal: 'CLIENT_SIGNAL', actions: [] }
    })
    expect(unattendedHideParams(menu(behindDialog))).toBeUndefined()
    expect(unattendedHideParams(menu(onNavigation))).toBeUndefined()
    expect(unattendedHideParams(menu(twoOperations))).toBeUndefined()
  })

  it('never takes Remove, a timeout, Block or an unlabelled item', () => {
    const unlabelled = {
      menuServiceItemRenderer: {
        icon: { iconType: 'REMOVE_CIRCLE' },
        serviceEndpoint: { moderateLiveChatEndpoint: { params: 'hide-token' } }
      }
    }
    const data = menu(
      item('DELETE', 'Remove', { moderateLiveChatEndpoint: { params: 'del-token' } }),
      item('HOURGLASS', 'Put user in timeout', TIMEOUT_DIALOG),
      blockItem,
      unlabelled
    )
    expect(unattendedHideParams(data)).toBeUndefined()
  })

  it('is undefined for a viewer menu and for anything that is not a menu', () => {
    expect(unattendedHideParams(viewerMenu)).toBeUndefined()
    expect(unattendedHideParams(undefined)).toBeUndefined()
    expect(unattendedHideParams({})).toBeUndefined()
    expect(unattendedHideParams(menu(null, 'text', 7, {}))).toBeUndefined()
  })

  it('skips malformed entries and still finds the one hide item', () => {
    expect(unattendedHideParams(menu(null, {}, hide('hide-token')))).toBe('hide-token')
  })
})
