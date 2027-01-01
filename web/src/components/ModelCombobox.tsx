import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

/** 和服务端一致：不带 provider 前缀的按 openai 处理 */
function normalizeModel(value: string) {
  const v = value.trim()
  return v.includes(':') ? v : `openai:${v}`
}

/**
 * 填写的模型不在列表里时返回 true。
 * 列表为空（接口不支持 /models、还没配 Key 等）时无从判断，按用户填写的放行。
 */
export function isUnknownModel(value: string, options: string[]) {
  if (!value.trim() || options.length === 0) return false
  return !options.includes(normalizeModel(value))
}

interface MenuPos {
  left: number
  width: number
  top?: number
  bottom?: number
  maxHeight: number
}

function measureMenu(el: HTMLElement | null): MenuPos | null {
  if (!el) return null
  const rect = el.getBoundingClientRect()
  const spaceBelow = window.innerHeight - rect.bottom - 10
  const spaceAbove = rect.top - 10
  const dropUp = spaceBelow < 220 && spaceAbove > spaceBelow
  const maxHeight = Math.max(120, Math.min(256, dropUp ? spaceAbove : spaceBelow))
  return dropUp
    ? { left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + 6, maxHeight }
    : { left: rect.left, width: rect.width, top: rect.bottom + 6, maxHeight }
}

function sameMenuPos(a: MenuPos | null, b: MenuPos | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.left === b.left && a.width === b.width && a.top === b.top && a.bottom === b.bottom && a.maxHeight === b.maxHeight
}

export function ModelCombobox({
  id,
  value,
  onChange,
  options,
  defaultModel,
  loading,
  validate = true,
  className,
  wrapperClassName = '',
}: {
  id: string
  value: string
  onChange: (value: string) => void
  options: string[]
  defaultModel?: string
  loading?: boolean
  /** 列表可能已过期（比如设置页正在改接口地址）时关掉校验 */
  validate?: boolean
  className: string
  wrapperClassName?: string
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<MenuPos | null>(null)
  const [active, setActive] = useState(-1)
  const [filtering, setFiltering] = useState(false)
  const listId = useId()
  const errorId = `${listId}-error`
  const unknown = validate && !loading && isUnknownModel(value, options)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const openMenu = useCallback(() => {
    setPos(measureMenu(inputRef.current))
    setOpen(true)
  }, [])

  useEffect(() => {
    if (!open) return
    const sync = (event?: Event) => {
      if (event && event.target === listRef.current) return
      const next = measureMenu(inputRef.current)
      setPos((prev) => (sameMenuPos(prev, next) ? prev : next))
    }
    window.addEventListener('resize', sync, { passive: true })
    window.addEventListener('scroll', sync, { capture: true, passive: true })
    return () => {
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, { capture: true })
    }
  }, [open])

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase()
    if (!filtering || !q) return options
    return options.filter((m) => m.toLowerCase().includes(q))
  }, [filtering, options, value])

  const choose = (m: string) => {
    onChange(m)
    setOpen(false)
    setFiltering(false)
    setActive(-1)
  }

  const move = (next: number) => {
    setActive(next)
    listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) openMenu()
      if (filtered.length) move(Math.min(active + 1, filtered.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length) move(Math.max(active - 1, 0))
    } else if (e.key === 'Enter' && open && active >= 0 && filtered[active]) {
      e.preventDefault()
      choose(filtered[active])
    } else if (e.key === 'Enter' && open && filtering && filtered.length === 1 && filtered[0] !== value) {
      // 只剩一个候选时回车直接选中，不用再按方向键
      e.preventDefault()
      choose(filtered[0])
    } else if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
  }

  const menuStyle: CSSProperties | undefined = pos
    ? { left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight }
    : undefined

  const showMenu = open && (loading || filtered.length > 0) && pos !== null

  return (
    <div className={`relative ${wrapperClassName}`}>
      <input
        ref={inputRef}
        id={id}
        role="combobox"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={showMenu && active >= 0 ? `${listId}-${active}` : undefined}
        aria-invalid={unknown || undefined}
        aria-describedby={unknown ? errorId : undefined}
        value={value}
        onChange={(e) => {
          onChange(e.target.value)
          setFiltering(true)
          openMenu()
          setActive(-1)
        }}
        onFocus={openMenu}
        onClick={openMenu}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        placeholder={defaultModel ? `默认 ${defaultModel}` : 'provider:model'}
        autoComplete="off"
        spellCheck={false}
        className={`${className} pr-9 font-mono ${unknown ? 'border-red-400! focus:ring-red-500/10! dark:border-red-700!' : ''}`}
      />
      <ChevronDown
        className={`pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/70 transition-transform ${open ? 'rotate-180' : ''}`}
        aria-hidden
      />
      {showMenu &&
        createPortal(
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            style={menuStyle}
            onMouseDown={(e) => e.preventDefault()}
            className="fixed z-[70] animate-menu-in overflow-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg motion-reduce:animate-none"
          >
            {filtered.map((m, i) => {
              const selected = m === value
              return (
                <li
                  key={m}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={selected}
                  // mousedown 先于 input blur，避免列表在点击前就被关掉
                  onMouseDown={(e) => {
                    e.preventDefault()
                    choose(m)
                  }}
                  onMouseEnter={() => setActive(i)}
                  className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 font-mono text-[13px] ${
                    i === active ? 'bg-accent' : ''
                  } ${selected ? 'text-brand-strong' : 'text-foreground/85'}`}
                >
                  <span className="truncate">{m}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {m === defaultModel && <span className="font-sans text-xs text-muted-foreground">默认</span>}
                    {selected && <Check className="h-3.5 w-3.5" aria-hidden />}
                  </span>
                </li>
              )
            })}
            {loading && !filtered.length && <li className="px-2.5 py-1.5 text-xs text-muted-foreground/70">正在读取模型列表…</li>}
          </ul>,
          document.body,
        )}
      {unknown && (
        <p id={errorId} className="mt-1 text-xs text-red-600 dark:text-red-400">
          模型列表里没有「{value.trim()}」，请从下拉列表中选择{defaultModel ? '，或清空使用默认模型' : ''}
        </p>
      )}
    </div>
  )
}
