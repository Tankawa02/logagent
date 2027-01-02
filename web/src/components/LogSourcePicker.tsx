import { FileText, PlugZap, ScrollText, Sparkles, type LucideIcon } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import { mcpWithSkill, type LogSourceSelection, type LogSourceTab } from '../lib/log-source'
import { LogSkillPicker } from './LogSkillPicker'
import { McpPicker } from './McpPicker'
import { SegmentThumb } from './SegmentThumb'
import { SourcePicker, type SourceValidity } from './SourcePicker'

const TABS: { key: LogSourceTab; label: string; icon: LucideIcon }[] = [
  { key: 'file', label: '日志文件', icon: FileText },
  { key: 'mcp', label: 'MCP', icon: PlugZap },
  { key: 'skill', label: 'Skill', icon: Sparkles },
]

export const logSourceTabId = (tab: LogSourceTab) => `log-source-tab-${tab}`

/** 日志从哪来：日志文件、MCP、Skill 三种任选其一，也可以同时用 */
export function LogSourcePicker({
  value,
  onLogs,
  onMcp,
  onSkills,
  onLogValidity,
  recent,
  tab,
  onTab,
  ready,
  optional = false,
}: {
  value: LogSourceSelection
  onLogs: (next: string[]) => void
  onMcp: (next: string[]) => void
  onSkills: (next: string[]) => void
  onLogValidity: (validity: SourceValidity) => void
  recent?: string[]
  tab: LogSourceTab
  onTab: (tab: LogSourceTab) => void
  optional?: boolean
  ready: boolean
}) {
  const counts: Record<LogSourceTab, number> = { file: value.logs.length, mcp: value.mcp.length, skill: value.skills.length }

  function onKeyDown(event: KeyboardEvent) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const index = TABS.findIndex((t) => t.key === tab)
    const next = TABS[(index + step + TABS.length) % TABS.length].key
    onTab(next)
    document.getElementById(logSourceTabId(next))?.focus()
  }

  return (
    <section aria-labelledby="log-source-label" className="min-w-0">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex items-center gap-2">
          <h3 id="log-source-label" className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
            <ScrollText className="size-3.5 text-muted-foreground" aria-hidden />
            日志来源
          </h3>
          <span className={`rounded px-1.5 text-xs ${ready ? 'bg-muted text-muted-foreground' : 'bg-brand-soft text-brand-strong'}`}>
            {optional ? '可选' : '任选其一'}
          </span>
        </div>
        <div role="tablist" aria-label="日志来源类型" onKeyDown={onKeyDown} className="relative flex gap-0.5 rounded-lg bg-muted p-0.5">
          <SegmentThumb active={tab} className="rounded-md" />
          {TABS.map(({ key, label, icon: Icon }) => {
            const active = key === tab
            return (
              <button
                key={key}
                id={logSourceTabId(key)}
                type="button"
                role="tab"
                data-segment={key}
                aria-selected={active}
                aria-controls={`log-source-panel-${key}`}
                tabIndex={active ? 0 : -1}
                onClick={() => onTab(key)}
                className={`relative inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="size-3.5" aria-hidden />
                {label}
                {counts[key] > 0 && (
                  <span className="num rounded-full bg-brand-soft px-1.5 text-[11px] leading-4 text-brand-strong">
                    {counts[key]}
                    <span className="sr-only"> 个已选</span>
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* 文件面板切走后仍保持挂载：路径检查结果和没提交的输入要留着 */}
      <div role="tabpanel" id="log-source-panel-file" aria-labelledby={logSourceTabId('file')} hidden={tab !== 'file'}>
        <SourcePicker kind="log" values={value.logs} onChange={onLogs} onValidity={onLogValidity} recent={recent} />
      </div>
      <div role="tabpanel" id="log-source-panel-mcp" aria-labelledby={logSourceTabId('mcp')} hidden={tab !== 'mcp'}>
        <McpPicker selected={value.mcp} onChange={onMcp} />
      </div>
      <div role="tabpanel" id="log-source-panel-skill" aria-labelledby={logSourceTabId('skill')} hidden={tab !== 'skill'}>
        <LogSkillPicker
          selected={value.skills}
          onChange={(next, added) => {
            onSkills(next)
            if (added && added.mcp.some((name) => !value.mcp.includes(name))) onMcp(mcpWithSkill(value.mcp, added))
          }}
        />
      </div>
    </section>
  )
}
