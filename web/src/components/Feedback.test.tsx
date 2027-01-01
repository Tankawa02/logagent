import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scheduleDelete, undoDelete } from '../lib/deferred-delete'
import { FeedbackProvider } from './Feedback'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  act(() => undoDelete())
  cleanup()
  vi.useRealTimers()
})

describe('会话删除的撤销提示', () => {
  it('点撤销后不会真正删除，提示随之消失', () => {
    const remove = vi.fn(async () => {})
    render(<FeedbackProvider>{null}</FeedbackProvider>)
    act(() => scheduleDelete({ name: 's1', label: '支付失败' }, remove, 5000))
    expect(screen.getByRole('status').textContent).toContain('已删除「支付失败」')

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    act(() => vi.advanceTimersByTime(6000))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.queryByText('支付失败')).toBeNull()
  })

  it('到时间后执行删除并收起提示', () => {
    const remove = vi.fn(async () => {})
    render(<FeedbackProvider>{null}</FeedbackProvider>)
    act(() => scheduleDelete({ name: 's1', label: '支付失败' }, remove, 5000))
    act(() => vi.advanceTimersByTime(5000))
    expect(remove).toHaveBeenCalledOnce()
    act(() => vi.advanceTimersByTime(200))
    expect(screen.queryByText('支付失败')).toBeNull()
  })

  it('鼠标悬停时暂停倒计时，移出后按剩余时间继续', () => {
    const remove = vi.fn(async () => {})
    render(<FeedbackProvider>{null}</FeedbackProvider>)
    act(() => scheduleDelete({ name: 's1', label: '支付失败' }, remove, 5000))
    const status = screen.getByRole('status')

    act(() => vi.advanceTimersByTime(2000))
    fireEvent.mouseEnter(status)
    act(() => vi.advanceTimersByTime(10_000))
    expect(remove).not.toHaveBeenCalled()

    fireEvent.mouseLeave(status)
    act(() => vi.advanceTimersByTime(2999))
    expect(remove).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(remove).toHaveBeenCalledOnce()
  })
})
