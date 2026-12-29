import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ListMotion } from './ListMotion'

type Call = { el: HTMLElement; frames: Keyframe[]; animation: { onfinish: (() => void) | null; cancel: () => void } }

let calls: Call[]
let reduced: boolean

/** jsdom 不做布局：用所在 <li> 在列表里的序号当作位置，一行 10px */
const rowTop = (el: Element) => [...el.ownerDocument.querySelectorAll('li')].indexOf(el as HTMLLIElement) * 10

beforeEach(() => {
  calls = []
  reduced = false
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
  Element.prototype.animate = function (this: HTMLElement, frames: Keyframe[]) {
    const animation = { onfinish: null, cancel: vi.fn() }
    calls.push({ el: this, frames, animation })
    return animation as unknown as Animation
  } as unknown as typeof Element.prototype.animate
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return (this.tagName === 'LI' ? new DOMRect(0, rowTop(this), 100, 10) : new DOMRect(0, 0, 100, 0)) as DOMRect
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'animate')
})

const view = (names: string[]) => (
  <ListMotion order={names.join()}>
    <ul>
      {names.map((name) => (
        <li key={name} id={name} data-motion-key={name}>
          {name}
        </li>
      ))}
    </ul>
  </ListMotion>
)

describe('ListMotion', () => {
  it('首次出现和顺序没变的重渲染都不播放', () => {
    const { rerender } = render(view(['a', 'b']))
    rerender(view(['a', 'b']))
    expect(calls).toEqual([])
  })

  it('换顺序时从旧位置滑到新位置', () => {
    const { rerender } = render(view(['a', 'b']))
    rerender(view(['b', 'a']))
    const moved = Object.fromEntries(calls.map((c) => [c.el.textContent, c.frames[0].transform]))
    expect(moved).toEqual({ a: 'translate(0px, -10px)', b: 'translate(0px, 10px)' })
  })

  it('移除的条目留下一个不可交互的副本，播完后清理', () => {
    const { rerender } = render(view(['a', 'b']))
    rerender(view(['b']))
    const ghost = calls.find((c) => c.el.textContent === 'a')!
    expect(ghost.el.closest('[inert]')).not.toBeNull()
    expect(ghost.el.id).toBe('')
    ghost.animation.onfinish!()
    expect(screen.queryByText('a')).toBeNull()
  })

  it('要求减少动态效果时直接切换', () => {
    reduced = true
    const { rerender } = render(view(['a', 'b']))
    rerender(view(['b']))
    expect(calls).toEqual([])
    expect(screen.queryByText('a')).toBeNull()
  })
})
