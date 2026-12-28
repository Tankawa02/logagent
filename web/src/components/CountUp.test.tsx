import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CountUp } from './CountUp'

afterEach(cleanup)

describe('CountUp', () => {
  // jsdom 没有 matchMedia，走「直接显示结果」的分支；最终值必须精确，不能停在动画中途的小数
  it('settles on the exact value and follows updates', async () => {
    const format = (n: number) => String(n)
    const { container, rerender } = render(<CountUp value={36} format={format} />)
    await waitFor(() => expect(container.textContent).toBe('36'))
    rerender(<CountUp value={7} format={format} />)
    await waitFor(() => expect(container.textContent).toBe('7'))
  })
})
