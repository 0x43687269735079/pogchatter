import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage, Platform } from '@shared/model'
import type { IdentityUnverifiedReason, IdentityVerification } from '@shared/identity'
import { UserActivityModal } from '@renderer/components/UserActivityModal'
import { UserHistoryControls } from '@renderer/components/UserHistorySection'
import type { UserHistory, UserHistoryState } from '@renderer/useUserHistory'
import { noteBlockedReason, UserNoteEditor } from '@renderer/components/UserNoteEditor'
import { type RenderPrefs, RenderPrefsContext } from '@renderer/renderPrefs'
import type { NotesStatus } from '@renderer/userNotes'

const TWITCH_ID = '123456789'
const PROBLEM = 'The notes file could not be read'
const VERIFIED: IdentityVerification = { verified: true }

function unverified(reason: IdentityUnverifiedReason): IdentityVerification {
  return { verified: false, reason }
}

// The editor now takes the identity check's answer (`verifyAuthorIdentity`, tested in
// src/shared/identity.test.ts) instead of an id and a yes/no, so each reason has its own wording.
describe('noteBlockedReason', () => {
  const ok = { verification: VERIFIED, notesStatus: 'ready' as const }

  it('allows editing a verified account once the notes are loaded', () => {
    expect(noteBlockedReason(ok)).toBeUndefined()
  })

  it('says why for each way an identity is unverified', () => {
    expect(noteBlockedReason({ ...ok, verification: unverified('no-account-id') })).toBe(
      'This chatter has no account id.'
    )
    expect(noteBlockedReason({ ...ok, verification: unverified('backlog-only') })).toBe(
      'Seen only in chat history from a third party — wait for a live message.'
    )
    expect(noteBlockedReason({ ...ok, verification: unverified('unconfirmed-account') })).toBe(
      'This account’s name couldn’t be confirmed — open the profile or wait for a live message.'
    )
  })

  it('puts an unverified identity ahead of the state of the notes file', () => {
    const blocked = noteBlockedReason({
      verification: unverified('backlog-only'),
      notesStatus: 'loading'
    })
    expect(blocked).toContain('third party')
  })

  it('blocks while notes are not (yet) loaded', () => {
    expect(noteBlockedReason({ ...ok, notesStatus: 'loading' })).toContain('Loading')
    expect(noteBlockedReason({ ...ok, notesStatus: 'failed' })).toContain('couldn’t be loaded')
  })

  it('allows editing after part of the file was set aside, but not while it is unusable', () => {
    expect(noteBlockedReason({ ...ok, notesStatus: 'warned', notesProblem: PROBLEM })).toBe(
      undefined
    )
    expect(noteBlockedReason({ ...ok, notesStatus: 'blocked', notesProblem: PROBLEM })).toBe(
      PROBLEM
    )
    expect(noteBlockedReason({ ...ok, notesStatus: 'blocked' })).toContain('not saved')
  })
})

describe('UserNoteEditor', () => {
  function rendered(
    notesStatus: NotesStatus,
    notesProblem?: string,
    verification: IdentityVerification = VERIFIED
  ): string {
    const prefs: RenderPrefs = {
      embedGifs: true,
      theme: 'ice',
      notes: new Map(),
      notesStatus,
      ...(notesProblem !== undefined ? { notesProblem } : {}),
      retryNotes: () => undefined
    }
    return renderToStaticMarkup(
      createElement(
        RenderPrefsContext.Provider,
        { value: prefs },
        createElement(UserNoteEditor, {
          platform: 'twitch',
          userId: TWITCH_ID,
          handle: 'someviewer',
          verification
        })
      )
    )
  }

  function occurrences(html: string, text: string): number {
    return html.split(text).length - 1
  }

  function textareaDisabled(html: string): boolean {
    return /<textarea[^>]*\sdisabled=""/.test(html)
  }

  it('is editable, with nothing to retry, once the notes are loaded', () => {
    const html = rendered('ready')
    expect(textareaDisabled(html)).toBe(false)
    expect(html).not.toContain('retry')
  })

  it('stays editable after a warned load and says once what happened', () => {
    const html = rendered('warned', PROBLEM)
    expect(textareaDisabled(html)).toBe(false)
    expect(occurrences(html, PROBLEM)).toBe(1)
    expect(html).not.toContain('retry')
  })

  it('is off while blocked, says the problem once and offers a retry', () => {
    const html = rendered('blocked', PROBLEM)
    expect(textareaDisabled(html)).toBe(true)
    expect(occurrences(html, PROBLEM)).toBe(1)
    expect(html).toContain('>retry</button>')
  })

  it('is off after a failed load and offers a retry', () => {
    const html = rendered('failed')
    expect(textareaDisabled(html)).toBe(true)
    expect(html).toContain('>retry</button>')
  })

  it('is off while loading, with nothing to retry yet', () => {
    const html = rendered('loading')
    expect(textareaDisabled(html)).toBe(true)
    expect(html).not.toContain('retry')
  })

  it('is off for an unverified identity, with the reason shown and nothing to retry', () => {
    const html = rendered('ready', undefined, unverified('unconfirmed-account'))
    expect(textareaDisabled(html)).toBe(true)
    expect(html).toContain('couldn’t be confirmed')
    expect(html).not.toContain('retry')
  })
})

describe('the log-search buttons while a reason keeps the search off', () => {
  type Button = ReactElement<{ disabled: boolean; onClick: () => void; children: string }>

  /** The two scope buttons of the controls, as rendered elements (the component holds no state). */
  function buttons(state: UserHistoryState, calls: string[], disabledReason?: string): Button[] {
    const history: UserHistory = {
      state,
      load: (scope) => calls.push(`load ${scope}`),
      cancel: () => calls.push('cancel')
    }
    const rendered = UserHistoryControls({ history, status: undefined, disabledReason })
    const children = (rendered.props as { children: unknown[] }).children
    return children.slice(0, 2) as Button[]
  }

  it('starts nothing, by the attribute or by the handler', () => {
    const calls: string[] = []
    for (const button of buttons({ status: 'idle' }, calls, 'no account id')) {
      expect(button.props.disabled).toBe(true)
      button.props.onClick()
    }
    expect(calls).toEqual([])
  })

  it('still lets a running search be stopped, and starts no other', () => {
    const calls: string[] = []
    const [running, other] = buttons({ status: 'loading', scope: 'channel' }, calls, 'no id')
    expect(running?.props.children).toBe('cancel')
    expect(running?.props.disabled).toBe(false)
    expect(other?.props.disabled).toBe(true)
    other?.props.onClick()
    running?.props.onClick()
    expect(calls).toEqual(['cancel'])
  })

  it('starts a search when nothing keeps it off', () => {
    const calls: string[] = []
    for (const button of buttons({ status: 'idle' }, calls)) {
      expect(button.props.disabled).toBe(false)
      button.props.onClick()
    }
    expect(calls).toEqual(['load channel', 'load all'])
  })
})

describe('what the user card allows for an identity', () => {
  function line(platform: Platform, authorId: string, backlog: boolean): ChatMessage {
    return {
      id: backlog ? 'old' : 'live',
      platform,
      channelId: `${platform}:somechannel`,
      timestamp: 1,
      author: {
        id: authorId,
        name: 'someviewer',
        displayName: 'SomeViewer',
        badges: [],
        roles: { broadcaster: false, moderator: false }
      },
      fragments: [],
      ...(backlog ? { backlog: true } : {})
    }
  }

  /** The card as first shown (the profile lookup has not answered), with the notes loaded. */
  function card(messages: ChatMessage[], monitored = false): string {
    const [first] = messages
    if (first === undefined) {
      throw new Error('the card needs a message to take its author from')
    }
    const prefs: RenderPrefs = {
      embedGifs: true,
      theme: 'ice',
      notes: new Map(),
      notesStatus: 'ready',
      retryNotes: () => undefined
    }
    return renderToStaticMarkup(
      createElement(
        RenderPrefsContext.Provider,
        { value: prefs },
        createElement(UserActivityModal, {
          author: first.author,
          platform: first.platform,
          loggingEnabled: true,
          channelId: first.channelId,
          channelLabel: 'somechannel',
          messages,
          palette: ['#888888'],
          monitoredKeys: new Set<string>(),
          monitored,
          onToggleMonitor: () => undefined,
          onJump: () => undefined,
          onClose: () => undefined
        })
      )
    )
  }

  const monitorButton = (html: string): string =>
    /<button[^>]*pc-ua-monbtn[^>]*>/.exec(html)?.[0] ?? ''
  const searchButtons = (html: string): string[] =>
    [...html.matchAll(/<button[^>]*title="Search the chat logs[^>]*>/g)].map((match) => match[0])
  const noteOff = (html: string): boolean => /<textarea[^>]*\sdisabled=""/.test(html)

  /** Whether the note, switching monitoring on, and both log searches are all on (or all off). */
  function gates(html: string): boolean[] {
    const searches = searchButtons(html)
    expect(searches).toHaveLength(2)
    return [
      !noteOff(html),
      !monitorButton(html).includes('disabled=""'),
      ...searches.map((button) => !button.includes('disabled=""'))
    ]
  }

  it('allows all of it for a Twitch account seen live', () => {
    const html = card([line('twitch', TWITCH_ID, true), line('twitch', TWITCH_ID, false)])
    expect(gates(html)).toEqual([true, true, true, true])
  })

  it('allows none of it for a Twitch id seen only in third-party history, and says why', () => {
    const html = card([line('twitch', TWITCH_ID, true)])
    expect(gates(html)).toEqual([false, false, false, false])
    expect(monitorButton(html)).toContain('Seen only in chat history from a third party')
    expect(html.split('Seen only in chat history from a third party').length - 1).toBe(3)
  })

  it('allows none of it for an author without an account id, and says why', () => {
    const html = card([line('youtube', 'name:Some Viewer', false)])
    expect(gates(html)).toEqual([false, false, false, false])
    expect(monitorButton(html)).toContain('This chatter has no account id')
  })

  it('allows all of it for a YouTube channel id', () => {
    const html = card([line('youtube', 'UCviewer000000000000001a', false)])
    expect(gates(html)).toEqual([true, true, true, true])
  })

  it('still lets monitoring be switched off for an identity it would not switch on', () => {
    const html = card([line('youtube', 'name:Some Viewer', false)], true)
    expect(monitorButton(html)).not.toContain('disabled=""')
    expect(monitorButton(html)).toContain('Stop highlighting')
  })
})
