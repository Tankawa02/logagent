import type { PointerEvent } from 'react'

/** 配合 .spotlight：把指针在卡片里的位置写成 CSS 变量，不触发 React 渲染 */
export function trackSpotlight(event: PointerEvent<HTMLElement>) {
  const el = event.currentTarget
  const rect = el.getBoundingClientRect()
  el.style.setProperty('--mx', `${event.clientX - rect.left}px`)
  el.style.setProperty('--my', `${event.clientY - rect.top}px`)
}
