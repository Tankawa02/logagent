import { describe, expect, it } from 'vitest'
import { durationHeight, durationTicks, tickText } from './duration-scale'

describe('duration scale', () => {
  it('keeps order and lifts short runs next to a very long one', () => {
    const max = 1662
    const heights = [89, 238, 384, 1039, max].map((s) => durationHeight(s, max))
    expect([...heights].sort((a, b) => a - b)).toEqual(heights)
    expect(heights[0]).toBeGreaterThan(20)
    expect(heights.at(-1)).toBe(100)
    expect(durationHeight(0, max)).toBe(0)
    expect(durationHeight(5, 0)).toBe(0)
  })

  it('picks round, well separated reference lines', () => {
    expect(durationTicks(1662).map(tickText)).toEqual(['5m', '15m'])
    for (const max of [3, 12, 30.4, 75, 400, 5000, 20000]) {
      const at = durationTicks(max).map((s) => durationHeight(s, max))
      expect(at.length).toBeGreaterThan(0)
      expect(Math.max(...at)).toBeLessThanOrEqual(88)
      if (at.length === 2) expect(at[1] - at[0]).toBeGreaterThanOrEqual(12)
    }
  })
})
