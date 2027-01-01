import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { prefersReducedMotion } from '../lib/motion'

const PresenceContext = createContext(true)

/** 退场动画时长；要不短于 styles.css 里 [data-presence='closed'] 的动画 */
const EXIT_MS = 160

/**
 * 给「条件渲染」的弹窗、抽屉、提示条补上退场动画：
 * `<Presence>{open && <Dialog />}</Presence>`。
 * 关闭后把最后一次的内容多留一小会儿播完动画再卸载；这段时间内容不可点、不可聚焦（inert）。
 * 弹窗自己不用改：入场用的 animate-*-in 类在 data-presence="closed" 下自动换成对应的退场动画。
 */
export function Presence({ children }: { children: ReactNode }) {
  const present = Boolean(children)
  const last = useRef<ReactNode>(null)
  if (present) last.current = children
  const [gone, setGone] = useState(!present)

  useEffect(() => {
    if (present) {
      setGone(false)
      return
    }
    if (prefersReducedMotion()) {
      last.current = null
      setGone(true)
      return
    }
    const timer = setTimeout(() => {
      last.current = null
      setGone(true)
    }, EXIT_MS)
    return () => clearTimeout(timer)
  }, [present])

  if (!present && gone) return null
  return (
    <PresenceContext.Provider value={present}>
      <div className="contents" data-presence={present ? 'open' : 'closed'} inert={!present}>
        {present ? children : last.current}
      </div>
    </PresenceContext.Provider>
  )
}

/** 读取当前是否在 Presence 打开状态（退场动画期间为 false） */
export function usePresenceOpen() {
  return useContext(PresenceContext)
}

/** 用 createPortal 渲染的弹窗不在 Presence 的 DOM 里，把返回值展开到自己的根元素上 */
export function usePresenceProps() {
  const present = useContext(PresenceContext)
  return { 'data-presence': present ? 'open' : 'closed', inert: !present } as const
}
