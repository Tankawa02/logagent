import type { TurnPayload } from './types'

const GENERIC = ['这些失败的请求有什么共同点？', '给出修复建议和验证步骤', '还有没有被忽略的其他异常？']

const MAX = 3

function clip(text: string, length = 36): string {
  const flat = text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat
}

/**
 * 优先用收尾模型针对本轮报告预测的追问。没有时根据结构化报告拼：先追问还没确认的根因和未决问题，
 * 再落到修复验证；报告缺失或没有结构化结果时退回通用追问。
 */
export function followUpsFor(payload: TurnPayload | undefined | null): string[] {
  if (payload?.status === 'error') return []
  if (payload?.follow_ups?.length) return payload.follow_ups.slice(0, MAX)
  if (payload?.settings?.mode === 'impact')
    return ['有哪些调用方可能受到影响？', '哪些兼容性问题需要在发布前确认？', '按优先级列出回归步骤和预期结果。']
  if (payload?.settings?.mode === 'code')
    return ['从入口到这里的完整调用链是什么？', '哪些配置会改变这段逻辑？', '有哪些测试覆盖了这些分支？']
  const analysis = payload?.analysis
  if (!analysis) return GENERIC
  const result: string[] = []
  const push = (text: string) => {
    if (result.length < MAX && !result.includes(text)) result.push(text)
  }

  for (const issue of analysis.issues) {
    const weak = issue.root_cause_hypotheses.find((h) => h.confidence !== 'high')
    if (weak) push(`「${clip(issue.title, 24)}」的根因还能怎么进一步确认？`)
    if (issue.open_questions[0]) push(clip(issue.open_questions[0], 48))
  }
  for (const question of analysis.open_questions) push(clip(question, 48))
  const issue = analysis.issues[0]
  if (issue && issue.verification_steps.length === 0) push(`针对「${clip(issue.title, 24)}」给出修复建议和验证步骤`)
  if (analysis.next_steps[0]) push(`展开说说：${clip(analysis.next_steps[0])}`)
  if (analysis.assessment === 'clear') push('还有没有被忽略的其他异常？')
  for (const fallback of GENERIC) push(fallback)
  return result
}
