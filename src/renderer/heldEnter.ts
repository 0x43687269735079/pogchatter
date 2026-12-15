/**
 * A held Enter keeps repeating after its first press acted, and that action often moves focus
 * (inserting an emote focuses the composer, closing the picker focuses its button). The repeats
 * then land on the new target, which must not act on them as if they were a fresh press.
 */

/**
 * What an Enter does in a message composer: a fresh Enter sends, a repeated one is swallowed (it
 * neither sends nor inserts a newline), and Shift+Enter keeps its default, a newline. Undefined
 * for Shift+Enter and any other key.
 */
export function composerEnterAction(event: {
  key: string
  shiftKey: boolean
  repeat: boolean
}): 'send' | 'swallow' | undefined {
  if (event.key !== 'Enter' || event.shiftKey) {
    return undefined
  }
  return event.repeat ? 'swallow' : 'send'
}

/** Whether a keydown is a repeated Enter, which a button must not take as a press. */
export function isHeldEnter(event: { key: string; repeat: boolean }): boolean {
  return event.key === 'Enter' && event.repeat
}
