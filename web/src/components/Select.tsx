import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Presence, usePresenceProps } from './Presence'

export type SelectOption = { value: string; label: string; hint?: string; title?: string }

interface MenuPos {
  left?: number
  right?: number
  minWidth: number
  top?: number
  bottom?: number
  maxHeight: number
}

function measureSelect(el: HTMLElement | null, align: 'left' | 'right'): MenuPos | null {
  if (!el) return null
  const rect = el.getBoundingClientRect()
  const spaceBelow = window.innerHeight - rect.bottom - 10
  const spaceAbove = rect.top - 10
  const dropUp = spaceBelow < 240 && spaceAbove > spaceBelow
  const maxHeight = Math.max(120, Math.min(256, dropUp ? spaceAbove : spaceBelow))
  const horizontal = align === 'right' ? { right: Math.max(8, window.innerWidth - rect.right) } : { left: Math.max(8, rect.left) }
  return dropUp
    ? { ...horizontal, minWidth: rect.width, bottom: window.innerHeight - rect.top + 6, maxHeight }
    : { ...horizontal, minWidth: rect.width, top: rect.bottom + 6, maxHeight }
}

function samePos(a: MenuPos | null, b: MenuPos | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.left === b.left &&
    a.right === b.right &&
    a.minWidth === b.minWidth &&
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.maxHeight === b.maxHeight
  )
}

/**
 * 与 ModelCombobox 同一套视觉的单选下拉，替代原生 <select>（原生下拉在深色模式和各浏览器里样式不一致）。
 * 列表通过 Portal 挂在 document.body，避免被 overflow-hidden 弹窗裁切。
 */
export function Select({
  id,
  value,
  onChange,
  options,
  ariaLabel,
  className = '',
  size = 'md',
  align = 'left',
  disabled = false,
}: {
  id?: string
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  ariaLabel?: string
  className?: string
  /** sm：工具栏里的紧凑下拉；md：与记忆、筛选输入框同高；lg：与设置、skill 表单输入框同高 */
  size?: 'sm' | 'md' | 'lg'
  align?: 'left' | 'right'
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<MenuPos | null>(null)
  const [active, setActive] = useState(-1)
  const listId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const selectedIndex = options.findIndex((o) => o.value === value)
  const current = options[selectedIndex]

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (!rootRef.current?.contains(target) && !listRef.current?.contains(target)) setOpen(false)
    }
    const sync = (event?: Event) => {
      if (event && event.target === listRef.current) return
      const next = measureSelect(buttonRef.current, align)
      setPos((prev) => (samePos(prev, next) ? prev : next))
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', sync, { passive: true })
    window.addEventListener('scroll', sync, { capture: true, passive: true })
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, { capture: true })
    }
  }, [open, align])

  const show = () => {
    if (disabled) return
    setPos(measureSelect(buttonRef.current, align))
    setActive(Math.max(selectedIndex, 0))
    setOpen(true)
    requestAnimationFrame(() => listRef.current?.children[Math.max(selectedIndex, 0)]?.scrollIntoView({ block: 'nearest' }))
  }

  const move = (next: number) => {
    setActive(next)
    listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' })
  }

  const choose = (next: string) => {
    if (next !== value) onChange(next)
    setOpen(false)
    buttonRef.current?.focus()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault()
        show()
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      move(Math.min(active + 1, options.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      move(Math.max(active - 1, 0))
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      move(e.key === 'Home' ? 0 : options.length - 1)
    } else if ((e.key === 'Enter' || e.key === ' ') && options[active]) {
      e.preventDefault()
      choose(options[active].value)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    } else if (e.key === 'Tab') {
      setOpen(false)
    } else if (e.key.length === 1) {
      const key = e.key.toLowerCase()
      const start = active + 1
      const hit = [...options.slice(start), ...options.slice(0, start)].find((o) => o.label.toLowerCase().startsWith(key))
      if (hit) move(options.indexOf(hit))
    }
  }

  const sizing = {
    sm: 'rounded-md py-0.5 pl-2 pr-6 text-xs',
    md: 'rounded-md py-1.5 pl-2.5 pr-8 text-sm',
    lg: 'rounded-lg py-2 pl-3 pr-8 text-sm',
  }[size]

  const menuStyle: CSSProperties | undefined = pos
    ? {
        left: pos.left,
        right: pos.right,
        minWidth: pos.minWidth,
        top: pos.top,
        bottom: pos.bottom,
        maxHeight: pos.maxHeight,
      }
    : undefined

  const showMenu = open && pos !== null
  const dropUp = pos?.bottom !== undefined

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        ref={buttonRef}
        id={id}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listId : undefined}
        aria-activedescendant={showMenu && active >= 0 ? `${listId}-${active}` : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
        title={current?.title ?? current?.label}
        className={`flex w-full items-center border border-border bg-card text-left text-foreground outline-none transition-colors hover:border-input focus-visible:border-brand-500 focus-visible:ring-2 focus-visible:ring-brand-500/20 disabled:pointer-events-none disabled:opacity-50 ${sizing}`}
      >
        <span className="truncate">{current?.label ?? '请选择'}</span>
        <ChevronDown
          className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground/70 transition-transform duration-200 ${
            size === 'sm' ? 'right-1.5 size-3' : 'right-2.5 size-4'
          } ${open ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>
      <Presence>
        {showMenu && (
          <SelectMenu
            listRef={listRef}
            listId={listId}
            ariaLabel={ariaLabel}
            menuStyle={menuStyle}
            dropUp={dropUp}
            options={options}
            value={value}
            active={active}
            size={size}
            onChoose={choose}
            onHover={setActive}
          />
        )}
      </Presence>
    </div>
  )
}

function SelectMenu({
  listRef,
  listId,
  ariaLabel,
  menuStyle,
  dropUp,
  options,
  value,
  active,
  size,
  onChoose,
  onHover,
}: {
  listRef: RefObject<HTMLUListElement | null>
  listId: string
  ariaLabel?: string
  menuStyle?: CSSProperties
  dropUp: boolean
  options: SelectOption[]
  value: string
  active: number
  size: 'sm' | 'md' | 'lg'
  onChoose: (value: string) => void
  onHover: (index: number) => void
}) {
  const presence = usePresenceProps()
  return createPortal(
    <ul
      {...presence}
      ref={listRef}
      id={listId}
      role="listbox"
      aria-label={ariaLabel}
      style={menuStyle}
      onMouseDown={(e) => e.preventDefault()}
      className={`fixed z-[70] max-w-[calc(100vw-16px)] overflow-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg motion-reduce:animate-none ${
        dropUp ? 'origin-bottom animate-menu-in-up' : 'origin-top animate-menu-in'
      }`}
    >
      {options.map((o, i) => {
        const selected = o.value === value
        return (
          <li
            key={o.value}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={selected}
            title={o.title}
            onMouseDown={(e) => {
              e.preventDefault()
              onChoose(o.value)
            }}
            onMouseEnter={() => onHover(i)}
            className={`flex cursor-pointer items-center justify-between gap-3 whitespace-nowrap rounded-lg px-2.5 py-1.5 transition-colors ${
              size === 'sm' ? 'text-xs' : 'text-[13px]'
            } ${i === active ? 'bg-accent' : ''} ${selected ? 'text-brand-strong' : 'text-foreground/85'}`}
          >
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="truncate">{o.label}</span>
              {o.hint && <span className="truncate text-xs text-muted-foreground/70">{o.hint}</span>}
            </span>
            {selected && <Check className="size-3.5 shrink-0" aria-hidden />}
          </li>
        )
      })}
    </ul>,
    document.body,
  )
}
