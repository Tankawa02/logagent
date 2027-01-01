import { useEffect, useRef, useState } from 'react'

/** 每帧至少放出这么多字，积压时按比例加速，积压再多也能在约半秒内追上 */
const MIN_STEP = 2
const CATCH_UP_DIVISOR = 6

/** 下一帧要显示到第几个字符：不会切开代理对（emoji 等），避免闪一下乱码 */
export function nextLength(text: string, from: number): number {
  if (from >= text.length) return text.length
  let next = Math.min(text.length, from + Math.max(MIN_STEP, Math.ceil((text.length - from) / CATCH_UP_DIVISOR)))
  const last = text.charCodeAt(next - 1)
  if (last >= 0xd800 && last <= 0xdbff && next < text.length) next++
  return next
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/**
 * 模型的增量是一阵一阵到的（网络和推理都会攒批），直接显示就是「一顿一顿」地蹦字。
 * 流式进行中用单个 rAF 循环按帧匀速放出来（避免每次 token 到来都 cancel/重建帧）；
 * 结束（active 变为 false）或用户要求减少动态效果时立刻显示全文。
 */
export function useSmoothText(text: string, active: boolean): string {
  const reduced = prefersReducedMotion()
  const [length, setLength] = useState(() => (active && !reduced ? 0 : text.length))
  const textRef = useRef(text)
  textRef.current = text
  const lengthRef = useRef(length)
  const frameRef = useRef<number | null>(null)

  if (length > text.length) {
    lengthRef.current = text.length
    setLength(text.length)
  } else {
    lengthRef.current = length
  }

  useEffect(() => {
    if (!active || reduced) {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      return
    }
    if (lengthRef.current >= textRef.current.length || frameRef.current !== null) return
    const tick = () => {
      frameRef.current = null
      const target = textRef.current
      const next = nextLength(target, lengthRef.current)
      lengthRef.current = next
      setLength(next)
      if (next < target.length) {
        frameRef.current = requestAnimationFrame(tick)
      }
    }
    frameRef.current = requestAnimationFrame(tick)
  }, [active, reduced, text])

  useEffect(() => {
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [])

  return active && !reduced ? text.slice(0, Math.min(length, text.length)) : text
}
