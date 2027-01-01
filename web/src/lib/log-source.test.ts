import { describe, expect, it } from 'vitest'
import { defaultLogSourceTab, isQueriedLog, logSourceProblem, logSourceProblemTab, mcpWithSkill, NO_LOG_SOURCE } from './log-source'
import type { LogSkill } from './types'

const skill = (name: string, patch: Partial<LogSkill> = {}): LogSkill => ({
  name,
  description: '',
  source_label: '用户级',
  scripts: [],
  log_query: true,
  runnable: false,
  mentions_mcp: false,
  mcp: [],
  ...patch,
})
const catalog = [skill('sls', { runnable: true, scripts: ['query.py'] }), skill('guide', { mcp: ['logs'] })]
const none = { logs: [], mcp: [], skills: [] }

describe('日志来源', () => {
  it('三种来源有一种能用就可以开始', () => {
    expect(logSourceProblem(none, catalog)).toBe(NO_LOG_SOURCE)
    expect(logSourceProblem({ ...none, logs: ['/a.log'] }, catalog)).toBeNull()
    expect(logSourceProblem({ ...none, mcp: ['logs'] }, catalog)).toBeNull()
    expect(logSourceProblem({ ...none, skills: ['sls'] }, catalog)).toBeNull()
  })

  it('只有手册的 skill 不能单独使用', () => {
    expect(logSourceProblem({ ...none, skills: ['guide'] }, catalog)).toMatch('需要再选一个 MCP')
    expect(logSourceProblem({ ...none, skills: ['guide'], mcp: ['logs'] }, catalog)).toBeNull()
    expect(logSourceProblem({ ...none, skills: ['guide'] }, undefined)).toBeNull()
  })

  it('即使已有本地日志或 MCP，已删除的 skill 也会被拦截并指向 skill 标签', () => {
    const picked = { logs: ['/a.log'], mcp: ['logs'], skills: ['deleted-skill'] }
    expect(logSourceProblem(picked, catalog)).toMatch('已不可用')
    expect(logSourceProblemTab(picked, catalog, 'file')).toBe('skill')
  })

  it('勾选 skill 时带上它用到的 MCP，不重复', () => {
    expect(mcpWithSkill(['logs', 'metrics'], catalog[1])).toEqual(['logs', 'metrics'])
    expect(mcpWithSkill([], catalog[1])).toEqual(['logs'])
  })

  it('默认停在已有选择的那一类', () => {
    expect(defaultLogSourceTab(none)).toBe('file')
    expect(defaultLogSourceTab({ ...none, mcp: ['logs'], skills: ['guide'] })).toBe('skill')
    expect(defaultLogSourceTab({ ...none, mcp: ['logs'] })).toBe('mcp')
  })

  it('识别查询时自动保存的日志', () => {
    expect(isQueriedLog('/home/me/.log-agent/uploads/skills/chat-1/skill-sls-query-x.log')).toBe(true)
    expect(isQueriedLog('C:\\Users\\me\\.log-agent\\uploads\\mcp\\chat-1\\mcp-a.log')).toBe(true)
    expect(isQueriedLog('/home/me/.log-agent/uploads/20261231/app.log')).toBe(false)
  })
})
