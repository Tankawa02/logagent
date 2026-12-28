import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Presence } from './Presence'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const view = (open: boolean, text = 'dialog') => <Presence>{open && <p>{text}</p>}</Presence>

describe('Presence', () => {
  it('keeps closed content inert until the exit animation ends, then unmounts it', () => {
    const { rerender } = render(view(true))
    rerender(view(false))
    const wrapper = screen.getByText('dialog').parentElement!
    expect(wrapper.dataset.presence).toBe('closed')
    expect(wrapper.hasAttribute('inert')).toBe(true)
    act(() => void vi.advanceTimersByTime(300))
    expect(screen.queryByText('dialog')).toBeNull()
  })

  it('stays mounted when reopened during the exit', () => {
    const { rerender } = render(view(true))
    rerender(view(false))
    act(() => void vi.advanceTimersByTime(50))
    rerender(view(true, 'again'))
    act(() => void vi.advanceTimersByTime(300))
    expect(screen.getByText('again').parentElement!.dataset.presence).toBe('open')
  })
})
