import { describe, expect, it } from 'vitest'
import { matchesQuery } from './match'

describe('matchesQuery', () => {
  it('matches every word in any order, ignoring case', () => {
    expect(matchesQuery('执行记录 trace 耗时 Token', 'TOKEN 执行')).toBe(true)
    expect(matchesQuery('执行记录 trace 耗时 Token', 'trace 设置')).toBe(false)
  })
})
