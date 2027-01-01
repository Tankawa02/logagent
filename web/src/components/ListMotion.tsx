import { Component, createRef, type ReactNode } from 'react'
import { prefersReducedMotion } from '../lib/motion'

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
const MOVE_MS = 280
const ENTER_MS = 240
const LEAVE_MS = 180

type Box = { el: HTMLElement; left: number; top: number; width: number; height: number }
type Snapshot = { boxes: Map<string, Box>; height: number }

type Props = {
  /** 条目的 key 按显示顺序拼成的字符串；只有它变化时才播放动画，普通重渲染不测量 */
  order: string
  /** 换组条目浮起时垫上的底色，默认卡片底；侧边栏里传 var(--sidebar) 避免露色块 */
  liftBg?: string
  /** 实时搜索输入等高频筛选时可暂时跳过 FLIP 克隆 */
  disabled?: boolean
  className?: string
  children: ReactNode
}

/**
 * 列表增删、排序、换组时的过渡：留下的条目滑到新位置，新条目浮现，移除的条目原地淡出。
 * 条目用 `data-motion-key` 标记，可以分散在多个子列表里；同一个 key 换了组也会从旧位置滑过去。
 *
 * 不适合表格：行没有底色，互相穿过时文字会叠在一起；脱离 <table> 的行也没有列宽。
 *
 * 用 class 组件是因为只有 getSnapshotBeforeUpdate 能在 DOM 变更前一刻量到真实位置，
 * 事先缓存的位置会被展开、编辑、窗口缩放等变化弄旧。
 */
export class ListMotion extends Component<Props> {
  private root = createRef<HTMLDivElement>()
  private ghosts = createRef<HTMLDivElement>()
  private running = new Map<HTMLElement, Animation>()

  getSnapshotBeforeUpdate(prev: Props): Snapshot | null {
    const root = this.root.current
    // 首次从空列表水合出数据或临时禁用时不播放回流动画
    if (this.props.disabled || !prev.order || prev.order === this.props.order || !root?.animate) return null
    if (prefersReducedMotion()) return null
    return { boxes: measure(root), height: root.offsetHeight }
  }

  componentDidUpdate(_props: Props, _state: unknown, before: Snapshot | null) {
    const root = this.root.current
    if (!before || !root) return
    for (const animation of this.running.values()) animation.cancel()
    this.running.clear()

    const after = measure(root)
    if (after.size === 0) {
      // 列表被筛选为空时直接显示空状态，不留重叠残影
      if (this.ghosts.current) this.ghosts.current.innerHTML = ''
      return
    }
    const origin = root.getBoundingClientRect()
    const onScreen = (box: Box) => origin.top + box.top < window.innerHeight && origin.top + box.top + box.height > 0
    const liftBg = this.props.liftBg ?? 'var(--card)'

    for (const [key, box] of after) {
      const old = before.boxes.get(key)
      if (!old) {
        if (onScreen(box)) this.play(box.el, [{ opacity: 0, transform: 'translateY(-6px) scale(0.99)' }, {}], ENTER_MS)
        continue
      }
      const dx = old.left - box.left
      const dy = old.top - box.top
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      if (!onScreen(box) && !onScreen(old)) continue
      // 换组的条目（元素被重建）要穿过其他条目：途中浮起来并垫上底色，避免文字叠在一起
      const lift = old.el === box.el ? {} : { zIndex: 1, backgroundColor: liftBg }
      this.play(box.el, [{ transform: `translate(${dx}px, ${dy}px)`, ...lift }, { ...lift, offset: 0.85 }, {}], MOVE_MS)
    }
    for (const [key, box] of before.boxes) {
      if (!after.has(key) && onScreen(box)) this.leave(box)
    }

    const height = root.offsetHeight
    if (Math.abs(height - before.height) > 1) {
      root.style.overflow = 'hidden'
      const anim = this.play(root, [{ height: `${before.height}px` }, { height: `${height}px` }], MOVE_MS)
      const clearOverflow = () => {
        if (this.running.get(root) === undefined) root.style.overflow = ''
      }
      anim.onfinish = () => {
        if (this.running.get(root) === anim) this.running.delete(root)
        clearOverflow()
      }
      anim.oncancel = clearOverflow
    }
  }

  private play(el: HTMLElement, frames: Keyframe[], duration: number) {
    const animation = el.animate(frames, { duration, easing: EASE })
    this.running.set(el, animation)
    animation.onfinish = () => {
      if (this.running.get(el) === animation) this.running.delete(el)
    }
    return animation
  }

  private leave({ el, left, top, width, height }: Box) {
    if (!this.ghosts.current) return
    const ghost = el.cloneNode(true) as HTMLElement
    for (const node of [ghost, ...ghost.querySelectorAll('[id]')]) node.removeAttribute('id')
    ghost.removeAttribute('data-motion-key')
    Object.assign(ghost.style, {
      position: 'absolute',
      margin: '0',
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    })
    this.ghosts.current.append(ghost)
    ghost.animate([{}, { opacity: 0, transform: 'scale(0.98)' }], { duration: LEAVE_MS, easing: 'ease-out', fill: 'forwards' }).onfinish =
      () => ghost.remove()
  }

  render() {
    return (
      <div ref={this.root} className={`relative ${this.props.className ?? ''}`}>
        <div ref={this.ghosts} aria-hidden inert className="pointer-events-none absolute inset-0 m-0 list-none" />
        {this.props.children}
      </div>
    )
  }
}

function measure(root: HTMLElement): Map<string, Box> {
  const origin = root.getBoundingClientRect()
  const boxes = new Map<string, Box>()
  for (const el of root.querySelectorAll<HTMLElement>('[data-motion-key]')) {
    // 收起的折叠区里的条目有尺寸但看不见，当作不在列表里
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) continue
    const rect = el.getBoundingClientRect()
    boxes.set(el.dataset.motionKey!, {
      el,
      left: rect.left - origin.left,
      top: rect.top - origin.top,
      width: rect.width,
      height: rect.height,
    })
  }
  return boxes
}
