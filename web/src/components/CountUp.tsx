import { useEffect, useRef, useState } from 'react'

const DURATION = 700

/** 数字从上一个值滚动到新值；首次出现从 0 开始。要求减少动态效果时直接显示结果 */
export function CountUp({ value, format }: { value: number; format: (value: number) => string }) {
  const [shown, setShown] = useState(0)
  const current = useRef(0)

  useEffect(() => {
    const from = current.current
    const jump = from === value || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const start = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const t = jump ? 1 : Math.min(1, Math.max(0, (now - start) / DURATION))
      current.current = t === 1 ? value : from + (value - from) * (1 - (1 - t) ** 4)
      setShown(current.current)
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value])

  return <>{format(shown)}</>
}
