import { Link } from '@tanstack/react-router'
import { Brain, ChevronDown, Lightbulb } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { MemoryItem, SessionMemory } from '../lib/types'
import { CandidateRow, KIND_TONE } from './MemoryCandidate'
import { Presence } from './Presence'
import { Badge } from './ui'

/** 输入框上方的记忆状态：本会话每轮会带上的记忆，点开可查看具体条目 */
export function MemoryStatus({ memory }: { memory: SessionMemory }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const off = memory.mode === 'off'
  const count = memory.memories.length
  const skipped = memory.skipped.length
  const label = off
    ? '记忆已关闭'
    : !memory.available
      ? '记忆库不可用'
      : count
        ? `参考 ${count} 条记忆${skipped ? `（${skipped} 条未带上）` : ''}`
        : '暂无记忆'

  return (
    <div ref={root} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}
        title="agent 每轮都会带上这些记忆（全局 + 本项目）"
        className={`inline-flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          count && !off
            ? 'border-brand-200 bg-brand-soft text-brand-strong hover:border-primary/40 dark:border-brand-800'
            : 'border-border text-muted-foreground hover:border-input hover:text-foreground'
        }`}
      >
        <Brain className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
        <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      <Presence>
        {open && (
          <div
            id={panelId}
            role="region"
            aria-label="本会话使用的记忆"
            className="absolute bottom-full left-0 z-20 mb-2 w-80 max-w-[calc(100vw-2rem)] origin-bottom-left animate-dialog-in overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
          >
            <div className="border-b border-zinc-100 px-3 py-2 dark:border-zinc-800">
              <p className="text-xs font-medium text-zinc-800 dark:text-zinc-100">{off ? '长期记忆已关闭' : '每轮分析都会带上这些记忆'}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {off
                  ? '在配置文件里把 memory 设为 suggest 或 explicit 后重启服务即可开启。'
                  : `范围：全局 + ${memory.project_label}。与本次证据冲突时以证据为准。`}
              </p>
            </div>
            {!off && (
              <ul className="max-h-64 divide-y divide-zinc-100 overflow-auto dark:divide-zinc-800">
                {count === 0 && skipped === 0 && (
                  <li className="px-3 py-3 text-xs text-muted-foreground">
                    还没有保存的记忆。在对话里说「记住……」，或纠正 agent 的理解，它会提议保存。
                  </li>
                )}
                {memory.memories.map((m) => (
                  <MemoryLine key={m.id} memory={m} />
                ))}
                {skipped > 0 && (
                  <li className="bg-zinc-50 px-3 py-2 text-xs text-muted-foreground dark:bg-zinc-950/40">
                    以下 {skipped} 条超出篇幅上限，本轮没有带上。可以在记忆管理里合并或删除不常用的条目。
                  </li>
                )}
                {memory.skipped.map((m) => (
                  <MemoryLine key={m.id} memory={m} muted />
                ))}
              </ul>
            )}
            <div className="border-t border-zinc-100 px-3 py-2 text-right dark:border-zinc-800">
              <Link to="/memory" className="text-xs font-medium text-brand-700 hover:underline dark:text-brand-300">
                管理记忆
              </Link>
            </div>
          </div>
        )}
      </Presence>
    </div>
  )
}

function MemoryLine({ memory, muted = false }: { memory: MemoryItem; muted?: boolean }) {
  return (
    <li className={`space-y-1 px-3 py-2 ${muted ? 'opacity-60' : ''}`}>
      <div className="flex items-center gap-1.5">
        <Badge tone={muted ? 'gray' : KIND_TONE[memory.kind]}>{memory.kind_label}</Badge>
        <span className="text-xs text-zinc-400">{memory.scope_label}</span>
        {muted && <span className="text-xs text-zinc-400">未带上</span>}
      </div>
      <p className="text-xs leading-relaxed text-zinc-700 dark:text-zinc-200">{memory.text}</p>
    </li>
  )
}

/** 对话里提出的记忆候选：本轮结束后直接在对话流里请用户确认，不必再去 Memory 页面 */
export function MemoryConfirm({ memory }: { memory: SessionMemory }) {
  if (memory.mode === 'off' || memory.pending.length === 0) return null
  return (
    <section aria-label="待确认的记忆" className="overflow-hidden rounded-xl border border-primary/25 bg-brand-soft/40">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3">
        <Lightbulb className="size-4 text-brand-strong" aria-hidden />
        <h3 className="text-sm font-semibold text-foreground">要记住这些吗？</h3>
        <span className="text-xs text-muted-foreground">保存后，之后每次分析都会参考</span>
      </header>
      <ul className="space-y-2 p-3">
        {memory.pending.map((c) => (
          <CandidateRow key={c.id} candidate={c} />
        ))}
      </ul>
    </section>
  )
}
