import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { usePresenceOpen } from '../components/Presence'
import { prefersReducedMotion, scrollBehavior } from './motion'
import { isComposingEvent } from './shortcuts'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isElementVisible(node: HTMLElement): boolean {
  if (typeof node.checkVisibility === 'function') {
    return node.checkVisibility({ visibilityProperty: true })
  }
  return node.offsetParent !== null
}

/** 离底部这么近就算「在看最新」，流式输出时继续跟随 */
const STICK_THRESHOLD = 80

/**
 * 只有用户本来就停在底部附近时才跟随新内容滚动；往上翻看时不打扰，
 * 由调用方根据 `atBottom` 显示「回到最新」。
 * 仅因容器变窄（例如展开右侧面板或拖拽分栏）引起文本折行增高时，不强制拉到底部，以免把当前阅读的内容顶出视野。
 */
export function useStickToBottom(ref: RefObject<HTMLElement | null>, deps: unknown[], { active = true }: { active?: boolean } = {}) {
  const pinned = useRef(true)
  const activeRef = useRef(active)
  activeRef.current = active
  const [atBottom, setAtBottom] = useState(true)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD
      pinned.current = near
      setAtBottom(near)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [ref])

  useLayoutEffect(() => {
    const el = ref.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, deps) // eslint-disable-line react-hooks/exhaustive-deps

  // 流式回答在 memo 过的子组件里逐帧变长，父组件的 deps 不会变：直接盯内容高度。
  // ResizeObserver 在布局之后、绘制之前回调，跟随滚动不会闪一帧；宽度变化引发的折行重排除外。
  useEffect(() => {
    const el = ref.current
    const content = el?.firstElementChild
    if (!el || !content || typeof ResizeObserver === 'undefined') return
    let lastWidth = content.getBoundingClientRect().width
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? content.getBoundingClientRect().width
      if (Math.abs(nextWidth - lastWidth) > 1) {
        lastWidth = nextWidth
        const near = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD
        pinned.current = near
        setAtBottom(near)
        return
      }
      if (activeRef.current && pinned.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [ref])

  const scrollToBottom = useCallback(
    (behavior?: ScrollBehavior) => {
      const el = ref.current
      if (!el) return
      pinned.current = true
      setAtBottom(true)
      el.scrollTo({ top: el.scrollHeight, behavior: behavior ?? scrollBehavior() })
    },
    [ref],
  )

  return { atBottom, scrollToBottom }
}

/**
 * 模态框的键盘行为：打开时把焦点移进来，Tab 在框内循环，Esc 关闭，关闭后焦点回到原来的位置。
 * 与 Presence 联动：开始退场时立刻还回焦点，避免 180ms 卸载后再从新打开的弹窗里把焦点抢走。
 * 返回的 onKeyDown 挂在对话框根元素上。
 */
export function useModal(ref: RefObject<HTMLElement | null>, onClose: () => void, { trap = true, enabled = true } = {}) {
  const presenceOpen = usePresenceOpen()
  const active = enabled && presenceOpen

  useEffect(() => {
    if (!active) return
    const previous = document.activeElement as HTMLElement | null
    const el = ref.current
    if (el && !el.contains(document.activeElement)) {
      const first = el.querySelector<HTMLElement>('[data-autofocus]') ?? el.querySelector<HTMLElement>(FOCUSABLE)
      ;(first ?? el).focus()
    }
    return () => {
      if (!previous || !document.contains(previous)) return
      const current = document.activeElement
      if (!current || current === document.body || el?.contains(current)) {
        previous.focus()
      }
    }
  }, [ref, active])

  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented || isComposingEvent(event)) return
        event.stopPropagation()
        onClose()
        return
      }
      if (!trap || event.key !== 'Tab' || !ref.current) return
      const items = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isElementVisible)
      if (items.length === 0) {
        event.preventDefault()
        ref.current.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    },
    [ref, onClose, trap],
  )
}

export function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const onChange = () => setMatches(list.matches)
    onChange()
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])
  return matches
}

/** 值变成 undefined 后再保留 ms 毫秒：关闭面板时内容还在，才有东西可播退场动画 */
export function useLinger<T>(value: T | undefined, ms: number): T | undefined {
  const [kept, setKept] = useState(value)
  if (value !== undefined && value !== kept) setKept(value)
  useEffect(() => {
    if (value !== undefined) return
    if (prefersReducedMotion()) {
      setKept(undefined)
      return
    }
    const timer = setTimeout(() => setKept(undefined), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return value ?? kept
}

function legacyCopy(text: string): boolean {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  const selection = document.getSelection()
  const savedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  textarea.select()
  try {
    return document.execCommand('copy')
  } finally {
    textarea.remove()
    if (selection && savedRange) {
      selection.removeAllRanges()
      selection.addRange(savedRange)
    }
  }
}

/** 复制到剪贴板（非 HTTPS 局域网环境自动降级到 execCommand），提示 1.5 秒后消失 */
export function useCopy() {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
    }
  }, [])
  const copy = useCallback(async (text: string) => {
    clearTimeout(timer.current)
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else if (!legacyCopy(text)) {
        throw new Error('copy failed')
      }
      if (!mounted.current) return
      setState('copied')
    } catch {
      if (!mounted.current) return
      setState('failed')
    }
    timer.current = setTimeout(() => {
      if (mounted.current) setState('idle')
    }, 1500)
  }, [])
  return { state, copy }
}
