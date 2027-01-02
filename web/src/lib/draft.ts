/**
 * 新建分析页的未提交输入。只存在 sessionStorage：切到别的页面再回来、刷新都还在，
 * 关掉标签页就丢掉，不会把半成品长期留在浏览器里。
 */

import type { TaskMode } from './types'

export interface NewSessionDraft {
  mode: TaskMode
  projectId: string
  base: string
  head: string
  mergeBase: boolean
  repository: string
  question: string
  logs: string[]
  code: string[]
  /** null 表示用户尚未手动改动 MCP 选择（页面按服务端默认启用项自动预选） */
  mcp: string[] | null
  skills: string[]
  model: string
  since: string
  until: string
  timezone: string
  baseline: string
  encoding: string
}

const KEY = 'log-agent:new-session-draft'

export const EMPTY_DRAFT: NewSessionDraft = {
  mode: 'diagnose',
  projectId: '',
  base: 'HEAD~1',
  head: 'HEAD',
  mergeBase: false,
  repository: '',
  question: '',
  logs: [],
  code: [],
  mcp: null,
  skills: [],
  model: '',
  since: '',
  until: '',
  timezone: '',
  baseline: '',
  encoding: '',
}

export function readDraft(): NewSessionDraft {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return EMPTY_DRAFT
    const parsed = JSON.parse(raw) as Partial<NewSessionDraft>
    return {
      ...EMPTY_DRAFT,
      ...Object.fromEntries(
        Object.entries(parsed).filter(([k, v]) => k in EMPTY_DRAFT && typeof v === typeof EMPTY_DRAFT[k as keyof NewSessionDraft]),
      ),
      mode: parsed.mode === 'impact' || parsed.mode === 'code' ? parsed.mode : 'diagnose',
      logs: Array.isArray(parsed.logs) ? parsed.logs.filter((p): p is string => typeof p === 'string') : [],
      code: Array.isArray(parsed.code) ? parsed.code.filter((p): p is string => typeof p === 'string') : [],
      mcp: Array.isArray(parsed.mcp) ? parsed.mcp.filter((p): p is string => typeof p === 'string') : null,
      skills: Array.isArray(parsed.skills) ? parsed.skills.filter((p): p is string => typeof p === 'string') : [],
    }
  } catch {
    return EMPTY_DRAFT
  }
}

export function writeDraft(draft: NewSessionDraft) {
  try {
    const empty = Object.entries(draft).every(([key, value]) => {
      if (Array.isArray(value)) return value.length === 0
      return value === EMPTY_DRAFT[key as keyof NewSessionDraft]
    })
    if (empty) sessionStorage.removeItem(KEY)
    else sessionStorage.setItem(KEY, JSON.stringify(draft))
  } catch {
    // 隐私模式下写不了，只是不保留草稿
  }
}

export function clearDraft() {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // 同上
  }
}
