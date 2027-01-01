import type { PointerEvent } from 'react'
import { prefersReducedMotion } from './motion'

type Pending = { raf: number; x: number; y: number }
const pending = new WeakMap<HTMLElement, Pending>()

/** 配合 .spotlight：按帧节流写入指针坐标 CSS 变量，避免高刷屏每帧多次重排与重绘 */
export function trackSpotlight(event: PointerEvent<HTMLElement>) {
  if (prefersReducedMotion()) return
  const el = event.currentTarget
  const existing = pending.get(el)
  if (existing) {
    existing.x = event.clientX
    existing.y = event.clientY
    return
  }
  const state: Pending = { raf: 0, x: event.clientX, y: event.clientY }
  state.raf = requestAnimationFrame(() => {
    pending.delete(el)
    const rect = el.getBoundingClientRect()
    el.style.setProperty('--mx', `${state.x - rect.left}px`)
    el.style.setProperty('--my', `${state.y - rect.top}px`)
  })
  pending.set(el, state)
}
