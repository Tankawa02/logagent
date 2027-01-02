import type { Comparison, TaskMode } from './types'

export const TASK_LABEL = { diagnose: '问题排查', code: '源码问答', impact: '变更分析' }

export function taskMode(settings?: Record<string, unknown>): TaskMode {
  const mode = settings?.mode
  return mode === 'code' || mode === 'impact' ? mode : 'diagnose'
}

export function comparisonOf(settings?: Record<string, unknown>) {
  return settings?.comparison as Comparison | undefined
}

export function revisionLabel(ref: string, current = '当前版本') {
  if (ref === 'HEAD') return current
  if (ref === 'HEAD~1') return current + ' 的上一次提交'
  return ref
}

export function rangeLabel(c: Comparison) {
  const base = revisionLabel(c.base, c.current)
  const start = c.merge_base ? '与 ' + base + ' 的共同祖先' : base
  return `${start} (${c.base_sha.slice(0, 8)}) → ${revisionLabel(c.head, c.current)} (${c.head_sha.slice(0, 8)})`
}
