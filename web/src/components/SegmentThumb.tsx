import { useLayoutEffect, useRef } from 'react'
import { twMerge } from 'tailwind-merge'

/**
 * 分段控件的选中滑块：放在 `relative` 的轨道里，滑到 `data-segment` 等于 active 的按钮下面。
 * 按钮自己要带 `relative`，文字才会盖在滑块上面。active 为空时淡出。
 */
export function SegmentThumb({ active, className = 'rounded-md' }: { active: string | undefined; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const placed = useRef(false)

  useLayoutEffect(() => {
    const thumb = ref.current
    const track = thumb?.parentElement
    if (!thumb || !track) return

    const place = (slide: boolean) => {
      const target =
        active === undefined
          ? undefined
          : [...track.querySelectorAll<HTMLElement>('[data-segment]')].find((el) => el.dataset.segment === active)
      // 第一次出现、或布局变化（文字随宽度显隐）时直接就位，只有切换选项才滑动
      thumb.style.transition = slide && placed.current ? '' : 'opacity 150ms'
      thumb.style.opacity = target ? '1' : '0'
      placed.current = !!target
      if (!target) return
      thumb.style.width = `${target.offsetWidth}px`
      thumb.style.height = `${target.offsetHeight}px`
      thumb.style.transform = `translate(${target.offsetLeft}px, ${target.offsetTop}px)`
    }
    place(true)

    if (typeof ResizeObserver === 'undefined') return
    let first = true
    const observer = new ResizeObserver(() => {
      // observe() 后会立刻回调一次，不能让它打断刚开始的滑动
      if (first) first = false
      else place(false)
    })
    observer.observe(track)
    // 选中项里的计数变长时轨道宽度可能不变，要单独盯着它
    const current = [...track.querySelectorAll<HTMLElement>('[data-segment]')].find((el) => el.dataset.segment === active)
    if (current) observer.observe(current)
    return () => observer.disconnect()
  }, [active])

  return (
    <span
      ref={ref}
      aria-hidden
      className={twMerge(
        'pointer-events-none absolute left-0 top-0 bg-raised opacity-0 shadow-[inset_0_1px_0_var(--edge),0_1px_2px_rgb(0_0_0/0.12)] transition-[transform,width,opacity] duration-200',
        className,
      )}
    />
  )
}
