import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Check } from 'lucide-react'
import { useState } from 'react'
import { api } from '../lib/api'
import type { LogSkill } from '../lib/types'

function capability(skill: LogSkill): { text: string; ready: boolean } {
  if (skill.runnable) return { text: '可直接查询', ready: true }
  if (skill.mcp.length > 0) return { text: `经 MCP ${skill.mcp.join('、')} 查询`, ready: true }
  return { text: skill.mentions_mcp ? '需先配置 MCP' : '仅手册，需搭配 MCP', ready: false }
}

/** 选择用来查日志的 skill：自带查询脚本的可以单独使用，只有手册的配合 MCP 使用 */
export function LogSkillPicker({ selected, onChange }: { selected: string[]; onChange: (next: string[], added?: LogSkill) => void }) {
  const query = useQuery({ queryKey: ['log-skills'], queryFn: api.logSkills, staleTime: 30_000 })
  const [showAll, setShowAll] = useState(false)

  if (query.isLoading) return <p className="text-xs text-muted-foreground">正在读取 skill…</p>
  if (query.error) {
    return (
      <p role="alert" className="text-xs text-red-700 dark:text-red-300">
        读取 skill 失败：{query.error.message}
      </p>
    )
  }

  const skills = query.data?.skills ?? []
  const missing = selected.filter((name) => !skills.some((s) => s.name === name))
  const others = skills.filter((s) => !s.log_query && !selected.includes(s.name))
  const shown = showAll ? skills : skills.filter((s) => s.log_query || selected.includes(s.name))
  const runsScripts = skills.some((s) => s.runnable && selected.includes(s.name))

  function toggle(skill: LogSkill) {
    if (selected.includes(skill.name)) onChange(selected.filter((n) => n !== skill.name))
    else onChange([...selected, skill.name], skill)
  }

  return (
    <div className="space-y-2">
      {shown.length === 0 && missing.length === 0 && (
        <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs leading-5 text-muted-foreground">
          没有找到能查日志的 skill。日志提供方给了 skill 文件夹或压缩包时，可以{' '}
          <Link to="/skills" hash="import" className="font-medium text-brand-strong hover:underline">
            直接导入
          </Link>
          。
        </p>
      )}

      {(shown.length > 0 || missing.length > 0) && (
        <ul className="max-h-56 space-y-1.5 overflow-y-auto">
          {missing.map((name) => (
            <li
              key={name}
              className="flex items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300"
            >
              <span className="min-w-0 truncate">
                <span className="font-mono">{name}</span> 已不存在或格式有问题
              </span>
              <button
                type="button"
                onClick={() => onChange(selected.filter((n) => n !== name))}
                className="shrink-0 rounded-sm font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                移除
              </button>
            </li>
          ))}
          {shown.map((skill) => {
            const active = selected.includes(skill.name)
            const { text, ready } = capability(skill)
            return (
              <li key={skill.name}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={active}
                  onClick={() => toggle(skill)}
                  title={skill.description}
                  className={`flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                    active ? 'border-primary/40 bg-brand-soft' : 'border-border bg-background hover:bg-accent'
                  }`}
                >
                  <span
                    className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${
                      active ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background'
                    }`}
                    aria-hidden
                  >
                    {active && <Check className="size-2.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[13px] font-medium text-foreground">{skill.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{skill.description}</span>
                  </span>
                  <span className={`shrink-0 text-xs ${ready ? 'text-brand-strong' : 'text-muted-foreground'}`}>{text}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>
          {runsScripts ? '分析时会在本机运行所选 skill 自带的查询脚本，请只选你信任的来源。' : 'agent 会先读手册，再按手册查日志。'}
        </span>
        <span className="flex items-center gap-3">
          {others.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              aria-expanded={showAll}
              className="rounded-sm hover:text-brand-strong hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {showAll ? '只看查日志的' : `其他 ${others.length} 个 skill`}
            </button>
          )}
          <Link to="/skills" hash="import" className="hover:text-brand-strong hover:underline">
            导入
          </Link>
          <Link to="/skills" className="hover:text-brand-strong hover:underline">
            管理 Skill
          </Link>
        </span>
      </div>
    </div>
  )
}
