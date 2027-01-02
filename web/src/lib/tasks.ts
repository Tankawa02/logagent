import type { Comparison, TaskMode } from './types'

export const TASK_LABEL = { diagnose: '问题排查', code: '源码问答', impact: '变更分析' }

export function taskMode(settings?: Record<string, unknown>): TaskMode {
  const mode = settings?.mode
  return mode === 'code' || mode === 'impact' ? mode : 'diagnose'
}

export function comparisonOf(settings?: Record<string, unknown>) {
  return settings?.comparison as Comparison | undefined
}

export function rangeLabel(c: Comparison) {
  return `${c.merge_base ? '共同祖先' : c.base} (${c.base_sha.slice(0, 8)}) → ${c.head} (${c.head_sha.slice(0, 8)})`
}
