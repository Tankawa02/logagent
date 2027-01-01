import type { LogSkill } from './types'

export type LogSourceTab = 'file' | 'mcp' | 'skill'

export interface LogSourceSelection {
  logs: string[]
  mcp: string[]
  skills: string[]
}

export const NO_LOG_SOURCE = '先选一种日志来源：日志文件、MCP 或 Skill'

/** 日志来源还缺什么；三种来源有一种能用且不含失效 Skill 就返回 null。catalog 未加载完时不下结论，由服务端兜底校验 */
export function logSourceProblem({ logs, mcp, skills }: LogSourceSelection, catalog: LogSkill[] | undefined): string | null {
  if (catalog && skills.length > 0) {
    const names = new Set(catalog.map((s) => s.name))
    const missing = skills.filter((name) => !names.has(name))
    if (missing.length > 0) return `所选 Skill「${missing[0]}」已不可用，请先在 Skill 标签页移除`
  }
  if (logs.length > 0 || mcp.length > 0) return null
  if (skills.length === 0) return NO_LOG_SOURCE
  if (!catalog || catalog.some((s) => s.runnable && skills.includes(s.name))) return null
  return '所选 Skill 没有查询脚本，需要再选一个 MCP 或日志文件'
}

export function logSourceProblemTab(selection: LogSourceSelection, catalog: LogSkill[] | undefined, fallback: LogSourceTab): LogSourceTab {
  if (catalog && selection.skills.length > 0) {
    const names = new Set(catalog.map((s) => s.name))
    if (selection.skills.some((name) => !names.has(name))) return 'skill'
    if (
      selection.logs.length === 0 &&
      selection.mcp.length === 0 &&
      !catalog.some((s) => s.runnable && selection.skills.includes(s.name))
    ) {
      return 'skill'
    }
  }
  return fallback
}

/** 没有手动切换过时，停在已经有选择的那一类上 */
export function defaultLogSourceTab({ logs, mcp, skills }: LogSourceSelection): LogSourceTab {
  if (logs.length > 0) return 'file'
  if (skills.length > 0) return 'skill'
  return mcp.length > 0 ? 'mcp' : 'file'
}

/** 勾选 skill 时，把它的手册用到的、已配置好的 MCP 一起选上 */
export function mcpWithSkill(mcp: string[], skill: LogSkill): string[] {
  return [...new Set([...mcp, ...skill.mcp])]
}

/** MCP / skill 查询后自动保存的日志：只属于当时那次查询，不当作可复用的日志来源 */
export function isQueriedLog(path: string): boolean {
  return /[\\/](?:uploads[\\/](?:mcp|skills)|mcp-logs|skill-logs)[\\/]/.test(path)
}
