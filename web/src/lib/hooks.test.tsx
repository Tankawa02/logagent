import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCopy, useModal, useStickToBottom } from './hooks'

afterEach(cleanup)

function fakeLayout(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight })
  el.scrollTo = ((opts: ScrollToOptions) => {
    el.scrollTop = opts.top ?? 0
  }) as typeof el.scrollTo
}

function Scroller({ tick, active = true }: { tick: number; active?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const { atBottom } = useStickToBottom(ref, [tick], { active })
  return (
    <div>
      <div ref={ref} data-testid="scroller">
        <div data-testid="content" />
      </div>
      <span>{atBottom ? 'bottom' : 'reading'}</span>
    </div>
  )
}

describe('useStickToBottom', () => {
  it('follows new content only while the user is at the bottom', () => {
    const { rerender } = render(<Scroller tick={0} />)
    const el = screen.getByTestId('scroller')
    fakeLayout(el, { scrollHeight: 1000, clientHeight: 200 })

    rerender(<Scroller tick={1} />)
    expect(el.scrollTop).toBe(1000)

    // 用户往上翻
    el.scrollTop = 100
    fireEvent.scroll(el)
    expect(screen.getByText('reading')).toBeTruthy()
    rerender(<Scroller tick={2} />)
    expect(el.scrollTop).toBe(100)

    // 回到底部附近后恢复跟随
    el.scrollTop = 750
    fireEvent.scroll(el)
    expect(screen.getByText('bottom')).toBeTruthy()
    rerender(<Scroller tick={3} />)
    expect(el.scrollTop).toBe(1000)
  })

  it('does not yank scroll to bottom on width reflow or inactive height growth', () => {
    let cb: ResizeObserverCallback | null = null
    const OriginalRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      constructor(fn: ResizeObserverCallback) {
        cb = fn
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const { rerender } = render(<Scroller tick={0} active={false} />)
      const el = screen.getByTestId('scroller')
      const content = screen.getByTestId('content')
      let scrollHeight = 200
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
      Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 })
      content.getBoundingClientRect = () => ({ width: 800 }) as DOMRect
      el.scrollTop = 0

      // 宽度缩小引起文本折行增高（如打开右侧面板）：不拉到底部
      scrollHeight = 500
      act(() => {
        cb?.([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      expect(el.scrollTop).toBe(0)
      expect(screen.getByText('reading')).toBeTruthy()

      // 恢复贴底后，active=false 时高度变化不拉到底部
      el.scrollTop = 450
      fireEvent.scroll(el)
      scrollHeight = 700
      act(() => {
        cb?.([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      expect(el.scrollTop).toBe(450)

      // active=true（流式输出中）且宽度不变时，高度增长自动跟随到底部
      rerender(<Scroller tick={0} active={true} />)
      el.scrollTop = 650
      fireEvent.scroll(el)
      scrollHeight = 900
      act(() => {
        cb?.([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver)
      })
      expect(el.scrollTop).toBe(900)
    } finally {
      globalThis.ResizeObserver = OriginalRO
    }
  })
})

function Dialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const onKeyDown = useModal(ref, onClose)
  return (
    <div ref={ref} role="dialog" onKeyDown={onKeyDown}>
      <button type="button">first</button>
      <button type="button">last</button>
    </div>
  )
}

function DialogHost({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      {open && (
        <Dialog
          onClose={() => {
            onClose()
            setOpen(false)
          }}
        />
      )}
    </>
  )
}

describe('useModal', () => {
  it('moves focus in, closes on Escape and restores focus', () => {
    const onClose = vi.fn()
    render(<DialogHost onClose={onClose} />)
    const opener = screen.getByText('open')
    opener.focus()
    fireEvent.click(opener)
    expect(document.activeElement).toBe(screen.getByText('first'))

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})

function CopyButton() {
  const { state, copy } = useCopy()
  return (
    <button type="button" onClick={() => void copy('x')}>
      {state}
    </button>
  )
}

describe('useCopy', () => {
  it('reports clipboard failures instead of silently doing nothing', async () => {
    vi.useFakeTimers()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    render(<CopyButton />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button'))
    })
    expect(screen.getByRole('button').textContent).toBe('failed')
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(screen.getByRole('button').textContent).toBe('idle')
    vi.useRealTimers()
  })
})
