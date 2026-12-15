import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AppSettings, DEFAULT_SETTINGS, PREBAN_RESTART_NOTE } from '@shared/model'
import {
  keysToRollBack,
  nextSaveError,
  rollBackSettings,
  saveErrorAfter,
  SettingsModal,
  UNCONFIRMED_SAVE
} from '@renderer/components/SettingsModal'

describe('keysToRollBack', () => {
  it('rolls back a key only while the failed save is still its latest edit', () => {
    // Save 3 carried fontSize, devMode and layout; save 4 then edited layout again.
    const lastEdit = new Map<keyof AppSettings, number>([
      ['fontSize', 3],
      ['devMode', 3],
      ['layout', 4],
      ['theme', 2]
    ])
    expect(keysToRollBack(['fontSize', 'devMode', 'layout'], 3, lastEdit)).toEqual([
      'fontSize',
      'devMode'
    ])
  })

  it('rolls back nothing when every key was edited again after the failed save', () => {
    const lastEdit = new Map<keyof AppSettings, number>([['fontSize', 5]])
    expect(keysToRollBack(['fontSize'], 4, lastEdit)).toEqual([])
    expect(keysToRollBack([], 4, lastEdit)).toEqual([])
  })
})

describe('rollBackSettings', () => {
  const current: AppSettings = {
    ...DEFAULT_SETTINGS,
    fontSize: 16,
    devMode: true,
    layout: 'tabs',
    activeTabId: 'youtube:@somechannel'
  }
  const saved: AppSettings = { ...DEFAULT_SETTINGS, fontSize: 14, layout: 'scroll' }

  it('puts only the named keys back to what main holds', () => {
    expect(rollBackSettings(current, saved, ['fontSize'])).toEqual({ ...current, fontSize: 14 })
  })

  it('drops a key main does not hold rather than keeping the edit', () => {
    const next = rollBackSettings(current, saved, ['activeTabId', 'layout'])
    expect('activeTabId' in next).toBe(false)
    expect(next.layout).toBe('scroll')
    expect(next.devMode).toBe(true)
  })

  it('leaves the settings it was given untouched', () => {
    rollBackSettings(current, saved, ['fontSize', 'activeTabId'])
    expect(current.fontSize).toBe(16)
    expect(current.activeTabId).toBe('youtube:@somechannel')
  })
})

describe('nextSaveError', () => {
  const failed = "Couldn't write the settings file (ENOSPC); the last saved settings are back."
  const withNote = `${failed} ${PREBAN_RESTART_NOTE}`

  it('keeps an undismissed restart warning after a later error', () => {
    expect(nextSaveError(withNote, failed)).toBe(`${failed} ${PREBAN_RESTART_NOTE}`)
    expect(nextSaveError(withNote, 'Unconfirmed.')).toBe(`Unconfirmed. ${PREBAN_RESTART_NOTE}`)
  })

  it('carries the warning once, however many errors follow', () => {
    const twice = nextSaveError(nextSaveError(withNote, failed), failed)
    expect(twice.split(PREBAN_RESTART_NOTE)).toHaveLength(2)
    expect(nextSaveError(withNote, withNote)).toBe(withNote)
  })

  it('shows the new error alone when nothing, or no warning, is on screen', () => {
    expect(nextSaveError(undefined, failed)).toBe(failed)
    expect(nextSaveError('An older error.', failed)).toBe(failed)
    expect(nextSaveError(undefined, withNote)).toBe(withNote)
  })
})

describe('saveErrorAfter', () => {
  const failed = "Couldn't write the settings file (ENOSPC); the last saved settings are back."
  const withNote = `${failed} ${PREBAN_RESTART_NOTE}`

  it('clears what is shown once a save succeeds, a restart warning included', () => {
    expect(saveErrorAfter(failed, { ok: true })).toBeUndefined()
    expect(saveErrorAfter(withNote, { ok: true })).toBeUndefined()
    expect(saveErrorAfter(undefined, { ok: true })).toBeUndefined()
  })

  it('shows one error for a run of failed saves: the latest reason', () => {
    const run = [failed, 'Unconfirmed.', failed].reduce<string | undefined>(
      (shown, error) => saveErrorAfter(shown, { ok: false, error }),
      undefined
    )
    expect(run).toBe(failed)
  })

  // Main adds the restart warning to every failed save while the file still has live pre-ban, so
  // a confirmed failure without it means the file no longer does.
  it('shows a confirmed failure as main words it, dropping a restart warning main left out', () => {
    expect(saveErrorAfter(withNote, { ok: false, error: failed })).toBe(failed)
    expect(saveErrorAfter(withNote, { ok: false, error: withNote })).toBe(withNote)
    expect(saveErrorAfter(failed, { ok: false, error: withNote })).toBe(withNote)
  })

  it('keeps an undismissed restart warning when the save went unanswered', () => {
    expect(saveErrorAfter(withNote, undefined)).toBe(`${UNCONFIRMED_SAVE} ${PREBAN_RESTART_NOTE}`)
    expect(saveErrorAfter(failed, undefined)).toBe(UNCONFIRMED_SAVE)
    expect(saveErrorAfter(undefined, undefined)).toBe(UNCONFIRMED_SAVE)
  })
})

describe('SettingsModal save error', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { win: { platform: 'linux' } })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function render(saveError: string | undefined): string {
    const noop = (): void => {}
    return renderToStaticMarkup(
      createElement(SettingsModal, {
        settings: DEFAULT_SETTINGS,
        credentialStorage: 'encrypted',
        linuxKeyringBackend: undefined,
        onChange: noop,
        onHighlightsChange: noop,
        onModerationChange: noop,
        onModerationAlert: noop,
        onPrebanChange: noop,
        onPrebanToggle: noop,
        onAccountAgeChange: noop,
        saveError,
        onDismissSaveError: noop,
        onClose: noop
      })
    )
  }

  it('shows the failed save’s reason as an alert with a dismiss button', () => {
    const html = render(
      "Couldn't write the settings file (ENOSPC); the last saved settings are back."
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('Couldn&#x27;t write the settings file (ENOSPC)')
    expect(html).toContain('aria-label="Dismiss"')
  })

  it('shows no alert when no save has failed', () => {
    expect(render(undefined)).not.toContain('role="alert"')
  })
})
