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
    let lastTrackW = track.offsetWidth
    let lastTrackH = track.offsetHeight
    const observer = new ResizeObserver(() => {
      // 仅当轨道自身尺寸变化（如窗口缩放 / 折叠栏位）时才无过渡重新对齐；
      // 切换选项引起的字重或计数微调不打断正在进行的滑块滑动
      const w = track.offsetWidth
      const h = track.offsetHeight
      if (w === lastTrackW && h === lastTrackH) return
      lastTrackW = w
      lastTrackH = h
      place(false)
    })
    observer.observe(track)
    return () => observer.disconnect()
  }, [active])

  return (
    <span
      ref={ref}
      aria-hidden
      className={twMerge(
        'pointer-events-none absolute left-0 top-0 bg-raised opacity-0 shadow-[inset_0_1px_0_var(--edge),0_1px_2px_rgb(0_0_0/0.12)] transition-[transform,width,height,opacity] duration-200',
        className,
      )}
    />
  )
}
