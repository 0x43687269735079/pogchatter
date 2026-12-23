import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { isHeldEnter } from '@renderer/heldEnter'
import { wrapIndex } from '@renderer/listNav'
import { clampMenuPosition } from '@renderer/overlayPosition'

export interface TabContextMenuItem {
  /** Tells apart items that share a label; the label stands in when absent. */
  id?: string | undefined
  label: string
  disabled?: boolean | undefined
  /** Shown as the item's title (tooltip) — e.g. why it's disabled. */
  hint?: string | undefined
  onSelect: () => void
}

interface TabContextMenuProps {
  anchor: { x: number; y: number }
  items: TabContextMenuItem[]
  onClose: () => void
}

/**
 * The menu of a chat tab, a column header or an account: a small fixed panel of action buttons,
 * clamped fully on screen (scrolling when taller than the window, with the arrow-key focus kept in
 * view) and closed by a backdrop click, a second right-click, Escape, Tab or a window resize.
 *
 * Shares its shell with `MessageContextMenu` (backdrop, clamped positioning, arrow-key
 * navigation) but its item list is given directly by the caller rather than fetched by the menu.
 */
export function TabContextMenu({ anchor, items, onClose }: TabContextMenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ top: anchor.y, left: anchor.x })

  // Keep the menu on screen: measure and clamp before paint, re-clamping if the item list changes.
  useLayoutEffect(() => {
    const el = menuRef.current
    if (el === null) {
      return
    }
    const rect = el.getBoundingClientRect()
    const next = clampMenuPosition({
      x: anchor.x,
      y: anchor.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    })
    setPosition((prev) => (prev.top === next.top && prev.left === next.left ? prev : next))
  }, [anchor.x, anchor.y, items])

  // Move focus into the menu on open, and hand it back to wherever it was on close.
  useEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    const root = menuRef.current
    const firstButton = root?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    ;(firstButton ?? root)?.focus()
    return () => {
      if (opener !== undefined && document.contains(opener)) {
        opener.focus()
      }
    }
  }, [])

  // The anchor is where something was: a resize moves it, so the menu closes as a native one does.
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])
  useEffect(() => {
    const close = (): void => {
      onCloseRef.current()
    }
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('resize', close)
    }
  }, [])

  // Escape and Tab close the menu (Tab would otherwise leave it open behind the focus); arrows walk
  // the enabled items with wrap-around.
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    // The menu has the keyboard while it is open: no shortcut acts on the window behind it.
    event.stopPropagation()
    if (isHeldEnter(event)) {
      // The Enter that opened the menu, still down, must not choose its first item.
      event.preventDefault()
      return
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return
    }
    event.preventDefault()
    const root = menuRef.current
    if (root === null) {
      return
    }
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (buttons.length === 0) {
      return
    }
    const current = buttons.findIndex((button) => button === document.activeElement)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const fallback = delta === 1 ? 0 : buttons.length - 1
    const next = buttons[current === -1 ? fallback : wrapIndex(current, delta, buttons.length)]
    next?.focus()
    next?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <>
      <div
        className="pc-ctx-backdrop"
        onMouseDown={onClose}
        onContextMenu={(event) => {
          event.preventDefault()
          onClose()
        }}
      />
      <div
        ref={menuRef}
        data-owns-keys
        className="pc-ctx"
        role="menu"
        tabIndex={-1}
        style={{ top: position.top, left: position.left }}
        onKeyDown={handleKeyDown}
      >
        {items.map((item) => (
          <button
            key={item.id ?? item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            title={item.hint}
            onClick={() => {
              item.onSelect()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  )
}
