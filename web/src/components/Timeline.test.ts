import { describe, expect, it } from 'vitest'
import { barLayout } from './Timeline'

describe('barLayout', () => {
  it('keeps bars on whole pixels, inside their slot, with a gap once there is room', () => {
    for (const slot of [2, 4.05, 8.1, 40]) {
      for (let i = 0; i < 30; i++) {
        const { left, width } = barLayout(i, slot)
        expect(Number.isInteger(left) && Number.isInteger(width)).toBe(true)
        expect(width).toBeGreaterThanOrEqual(1)
        expect(width).toBeLessThan(slot)
        expect(barLayout(i + 1, slot).left).toBeGreaterThan(left + width)
      }
    }
  })
})
