import { describe, expect, it } from 'vitest'
import { composerEnterAction, isHeldEnter } from '@renderer/heldEnter'

describe('composerEnterAction', () => {
  it('sends on a fresh Enter', () => {
    expect(composerEnterAction({ key: 'Enter', shiftKey: false, repeat: false })).toBe('send')
  })

  it('swallows a repeated Enter, so a held Enter that arrived from elsewhere never sends', () => {
    expect(composerEnterAction({ key: 'Enter', shiftKey: false, repeat: true })).toBe('swallow')
  })

  it('leaves Shift+Enter, fresh or held, to insert a newline', () => {
    expect(composerEnterAction({ key: 'Enter', shiftKey: true, repeat: false })).toBeUndefined()
    expect(composerEnterAction({ key: 'Enter', shiftKey: true, repeat: true })).toBeUndefined()
  })

  it('leaves every other key alone', () => {
    for (const key of ['a', ' ', 'Escape', 'Tab', 'ArrowDown']) {
      expect(composerEnterAction({ key, shiftKey: false, repeat: false })).toBeUndefined()
      expect(composerEnterAction({ key, shiftKey: false, repeat: true })).toBeUndefined()
    }
  })
})

describe('isHeldEnter', () => {
  it('is true only for a repeated Enter', () => {
    expect(isHeldEnter({ key: 'Enter', repeat: true })).toBe(true)
    expect(isHeldEnter({ key: 'Enter', repeat: false })).toBe(false)
    expect(isHeldEnter({ key: ' ', repeat: true })).toBe(false)
    expect(isHeldEnter({ key: ' ', repeat: false })).toBe(false)
  })
})
