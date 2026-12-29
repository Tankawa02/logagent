import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createThoughtStore, latestThought, usePaced } from './thought'

afterEach(() => vi.useRealTimers())

describe('latestThought', () => {
  it('显示最近写完的一句，正在写的半句不闪出来', () => {
    expect(latestThought('先看整体分布。再查 KeyErr')?.text).toBe('先看整体分布')
    expect(latestThought('先看整体分布。再查 KeyError。')?.text).toBe('再查 KeyError')
  })

  it('第一句没写完时先显示半句，太短则等一等', () => {
    expect(latestThought('先看')).toBeNull()
    expect(latestThought('先看整体分布')?.text).toBe('先看整体分布')
  })

  it('去掉 Markdown 记号，不拆开小数、文件名和标识符', () => {
    expect(latestThought('**Checking order.py**\n\n')?.text).toBe('Checking order.py')
    expect(latestThought('Latency rose to 1.5s in order_id lookup. Next')?.text).toBe('Latency rose to 1.5s in order_id lookup')
    expect(latestThought('1. 查看 `app.log`\n')?.text).toBe('查看 app.log')
  })

  it('同一句变长时 key 不变，换句才变', () => {
    const a = latestThought('先看整体')
    const b = latestThought('先看整体分布。')
    const c = latestThought('先看整体分布。再查报错。')
    expect(a?.key).toBe(b?.key)
    expect(c?.key).not.toBe(b?.key)
  })

  it('很长的思考也能取到最后一句', () => {
    expect(latestThought('想一想。'.repeat(3000) + '是连接池耗尽。')?.text).toBe('是连接池耗尽')
  })
})

describe('createThoughtStore', () => {
  it('思考和旁白分别清空，内容没变时不通知', () => {
    const store = createThoughtStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.apply('thinking', false, '先看日志')
    store.apply('draft', false, '旁白')
    store.apply('draft', true, '')
    expect(store.get()).toEqual({ thinking: '先看日志', draft: '' })
    store.apply('draft', true, '')
    expect(listener).toHaveBeenCalledTimes(3)
  })
})

describe('usePaced', () => {
  it('换得太快时停留够时间再换，且直接跳到最新一句', () => {
    vi.useFakeTimers()
    const { result, rerender } = renderHook(({ v }) => usePaced(v, 900), { initialProps: { v: { key: 'a', text: 'A' } } })
    rerender({ v: { key: 'b', text: 'B' } })
    act(() => void vi.advanceTimersByTime(400))
    expect(result.current.text).toBe('A')
    rerender({ v: { key: 'c', text: 'C' } })
    act(() => void vi.advanceTimersByTime(500))
    expect(result.current.text).toBe('C')
    rerender({ v: { key: 'c', text: 'C 继续' } })
    expect(result.current.text).toBe('C 继续')
  })
})
