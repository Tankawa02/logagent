import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Spinner } from './ui'

export type FinishPhase = 'structuring' | 'verifying' | 'repairing' | 'reflecting' | 'suggesting' | 'saving'

const STEPS: { phase: FinishPhase; label: string; hint: string }[] = [
  { phase: 'structuring', label: '整理结构化报告', hint: '正文已写完，模型正在生成结论、证据清单等可核对的字段' },
  { phase: 'verifying', label: '核对证据原文', hint: '逐条回到日志与源码里确认引用的行号和内容' },
  { phase: 'repairing', label: '修正证据引用', hint: '有证据与原文对不上，正在对照原文校正行号或摘录' },
  { phase: 'reflecting', label: '复盘经验', hint: '已开启在线经验复盘：总结本轮哪些做法值得以后参考' },
  { phase: 'suggesting', label: '准备追问', hint: '报告已定稿，正在根据还没查清的地方想几个值得接着问的问题' },
  { phase: 'saving', label: '保存本轮', hint: '写入会话记录，完成后可查看结构化报告' },
]

export const FINISH_PHASES: ReadonlySet<string> = new Set(STEPS.map((s) => s.phase))

function useElapsed(key: string) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    setSeconds(0)
    const start = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [key])
  return seconds
}

/** 正文之后到存档之间的收尾进度：这段时间页面上没有新文字，必须明确告诉用户还在跑 */
export function FinishingStatus({ phase }: { phase: FinishPhase }) {
  // 修正只在回查有不符时才发生：其余情况不列出这一步，免得看起来像做过修正
  // 复盘只在设置里开启后才有，同样只在发生时列出
  const steps = STEPS.filter((s) => (s.phase !== 'repairing' && s.phase !== 'reflecting') || phase === s.phase)
  const current = steps.findIndex((s) => s.phase === phase)
  const step = steps[current]
  const seconds = useElapsed(phase)

  return (
    <div className="animate-menu-in rounded-2xl border border-primary/25 bg-brand-soft/50 px-4 py-3">
      <div className="flex items-center gap-2.5 text-brand-strong">
        <Spinner />
        <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <span role="status" aria-live="polite">
            还没结束 · 正在{step.label}
          </span>
          <span aria-hidden className="ml-1.5 font-normal tabular-nums text-muted-foreground">
            {seconds} 秒
          </span>
        </p>
      </div>
      <p className="mt-1 pl-[26px] text-xs leading-5 text-muted-foreground">{step.hint}</p>
      <ol aria-label="收尾步骤" className="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-[26px] text-xs">
        {steps.map((s, i) => {
          const done = i < current
          const active = i === current
          return (
            <li key={s.phase} className="flex items-center gap-1.5">
              {i > 0 && <span className="h-px w-4 bg-border" aria-hidden />}
              <span
                className={`flex items-center gap-1 rounded-full px-2 py-0.5 ${
                  active
                    ? 'bg-card font-medium text-brand-strong ring-1 ring-inset ring-primary/25'
                    : done
                      ? 'text-foreground/80'
                      : 'text-muted-foreground/70'
                }`}
              >
                {done && <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden />}
                {s.label}
                <span className="sr-only">{done ? '（已完成）' : active ? '（进行中）' : '（未开始）'}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
