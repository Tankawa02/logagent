import { useEffect, useRef, useState } from 'react'

const DURATION = 700

function shouldJump(): boolean {
  return typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 数字从上一个值滚动到新值；首次出现从 0 开始。要求减少动态效果时直接显示结果；格式化文本不变时跳过重渲染 */
export function CountUp({ value, format }: { value: number; format: (value: number) => string }) {
  const formatRef = useRef(format)
  formatRef.current = format
  const initial = shouldJump() ? value : 0
  const current = useRef(initial)
  const [rendered, setRendered] = useState(() => format(initial))
  const renderedRef = useRef(rendered)
  renderedRef.current = rendered

  useEffect(() => {
    const from = current.current
    const jump = from === value || shouldJump()
    if (jump) {
      current.current = value
      const nextText = formatRef.current(value)
      if (nextText !== renderedRef.current) setRendered(nextText)
      return
    }
    const start = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / DURATION))
      current.current = t === 1 ? value : from + (value - from) * (1 - (1 - t) ** 4)
      const nextText = formatRef.current(current.current)
      if (nextText !== renderedRef.current) setRendered(nextText)
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value])

  return <>{rendered}</>
}
