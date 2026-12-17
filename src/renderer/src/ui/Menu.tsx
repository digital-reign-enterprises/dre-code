import { Check } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type MenuEntry =
  | {
      id: string
      label: string
      hint?: string
      icon?: ReactNode
      /** Optional right-aligned callout text (e.g. "Set up"). */
      actionLabel?: string
      checked?: boolean
      danger?: boolean
      disabled?: boolean
      onSelect: () => void
    }
  | { separator: true }
  | { heading: string }

/**
 * A dropdown attached to whatever `trigger` renders. The trigger receives the
 * props it must spread onto its button. Rendered via portal so ancestor
 * `overflow: hidden` / `overflow-x: auto` containers never clip it.
 */
export function Menu({
  trigger,
  items,
  align = 'left',
  direction = 'down',
  width
}: {
  trigger: (props: { onClick: () => void; 'aria-expanded': boolean; 'aria-haspopup': 'menu' }) => ReactNode
  items: MenuEntry[]
  align?: 'left' | 'right'
  direction?: 'down' | 'up'
  width?: number
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number } | null>(null)
  const anchor = useRef<HTMLSpanElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const updatePosition = (): void => {
      const anchorEl = anchor.current
      if (!anchorEl) return
      const rect = anchorEl.getBoundingClientRect()
      const menuW = menuRef.current?.offsetWidth || width || 220
      const menuH = menuRef.current?.offsetHeight || 240
      const rawLeft = align === 'right' ? rect.right - menuW : rect.left
      const left = Math.round(Math.max(8, Math.min(window.innerWidth - menuW - 8, rawLeft)))

      if (direction === 'down') {
        if (rect.bottom + 4 + menuH <= window.innerHeight - 8 || rect.top < menuH) {
          setPos({ top: Math.round(rect.bottom + 4), left })
        } else {
          setPos({ bottom: Math.round(window.innerHeight - rect.top + 4), left })
        }
      } else if (rect.top - 4 - menuH >= 8 || window.innerHeight - rect.bottom < menuH) {
        setPos({ bottom: Math.round(window.innerHeight - rect.top + 4), left })
      } else {
        setPos({ top: Math.round(rect.bottom + 4), left })
      }
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, align, direction, width, items.length])

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (anchor.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const menuEl = open
    ? createPortal(
        <div
          ref={menuRef}
          className="menu menu--portal"
          role="menu"
          style={{
            ...(width ? { width } : {}),
            ...(pos ?? { top: -9999, left: -9999, visibility: 'hidden' as const })
          }}
        >
          {items.map((item, index) => {
            if ('separator' in item) return <div key={`sep-${index}`} className="menu__sep" />
            if ('heading' in item) {
              return (
                <div key={`head-${index}`} className="menu__heading">
                  {item.heading}
                </div>
              )
            }
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={item.danger ? 'menu__item menu__item--danger' : 'menu__item'}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false)
                  item.onSelect()
                }}
              >
                {item.icon}
                <span className="menu__item-text">
                  <span className="truncate">{item.label}</span>
                  {item.hint ? <span className="menu__item-hint">{item.hint}</span> : null}
                </span>
                {item.actionLabel ? (
                  <span style={{ color: 'var(--accent-text)', fontSize: 'var(--fs-xs)', fontWeight: 600, flex: 'none' }}>
                    {item.actionLabel}
                  </span>
                ) : (
                  <span className="menu__check">{item.checked ? <Check size={14} /> : null}</span>
                )}
              </button>
            )
          })}
        </div>,
        document.body
      )
    : null

  return (
    <span ref={anchor} className="menu-anchor no-drag">
      {trigger({ onClick: () => setOpen((value) => !value), 'aria-expanded': open, 'aria-haspopup': 'menu' })}
      {menuEl}
    </span>
  )
}
