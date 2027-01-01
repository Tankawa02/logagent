import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  Activity,
  Brain,
  CornerDownLeft,
  FolderGit2,
  Keyboard,
  Lightbulb,
  Moon,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { api } from '../lib/api'
import { useDeferredDelete } from '../lib/deferred-delete'
import { ASSESSMENT, relativeTime } from '../lib/format'
import { useModal } from '../lib/hooks'
import { matchesQuery } from '../lib/match'
import { isComposingEvent, MOD } from '../lib/shortcuts'
import { toggleResolvedTheme, useResolvedDark } from '../lib/theme'
import type { SessionSummary } from '../lib/types'
import { openShortcuts } from './ShortcutsDialog'
import { StatusDot } from './StatusDot'
import { ErrorBox, Spinner } from './ui'

const OPEN_EVENT = 'log-agent:palette'

export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT))
}

export function onOpenCommandPalette(handler: () => void) {
  window.addEventListener(OPEN_EVENT, handler)
  return () => window.removeEventListener(OPEN_EVENT, handler)
}

interface Command {
  id: string
  group: string
  label: string
  /** 只参与匹配，不显示（英文名、别名） */
  keywords?: string
  hint?: ReactNode
  detail?: string | null
  icon: ReactNode
  run: () => void
}

const PAGES: {
  to: '/trace' | '/repositories' | '/skills' | '/memory' | '/experience' | '/settings'
  label: string
  keywords: string
  icon: LucideIcon
}[] = [
  { to: '/trace', label: '执行记录', keywords: 'trace 耗时 token 工具', icon: Activity },
  { to: '/repositories', label: '仓库', keywords: 'repository git github gitlab 源码 分支 版本 缓存', icon: FolderGit2 },
  { to: '/skills', label: '技能', keywords: 'skills 排查手册', icon: Sparkles },
  { to: '/memory', label: '记忆', keywords: 'memory 偏好 术语', icon: Brain },
  { to: '/experience', label: '经验', keywords: 'experience 策略', icon: Lightbulb },
  { to: '/settings', label: '设置', keywords: 'settings api key 模型 mcp', icon: Settings },
]

const RECENT = 6

function sourceLine(s: SessionSummary): string {
  const source = s.logs[0]?.name ? `${s.logs[0].name}${s.logs.length > 1 ? ` +${s.logs.length - 1}` : ''}` : '无日志'
  return `${source} · ${relativeTime(s.updated_at)}`
}

/** ⌘K：搜索会话（含历史问题与结论）、跳转页面、执行操作 */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const dialog = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const onDialogKey = useModal(dialog, onClose)
  const dark = useResolvedDark()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [cursor, setCursor] = useState(0)
  const lastPointer = useRef<{ x: number; y: number } | null>(null)
  const deleting = useDeferredDelete().pending?.name

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 180)
    return () => clearTimeout(timer)
  }, [text])

  // 和侧边栏同一组查询键，空搜索直接命中缓存
  const sessions = useQuery({
    queryKey: ['sessions', q],
    queryFn: ({ signal }) => api.sessions(q, signal),
    placeholderData: (previous) => previous,
  })
  const typing = text.trim() !== q || sessions.isPlaceholderData

  const commands = useMemo<Command[]>(() => {
    const go = (action: () => void) => () => {
      onClose()
      action()
    }
    const query = text.trim()
    const found = (sessions.data ?? []).filter((s) => s.name !== deleting)
    const sessionItems = (q ? found.slice(0, 20) : found.slice(0, RECENT)).map((s): Command => ({
      id: `session-${s.name}`,
      group: q ? '会话' : '最近会话',
      label: s.title || '新的分析',
      detail: q ? s.last?.summary : null,
      hint: sourceLine(s),
      icon: <StatusDot tone={s.last?.assessment ? ASSESSMENT[s.last.assessment].tone : 'gray'} />,
      run: go(() => void navigate({ to: '/sessions/$name', params: { name: s.name } })),
    }))
    const actions: Command[] = [
      {
        id: 'new',
        group: '操作',
        label: '新建分析',
        keywords: 'new analysis',
        hint: <kbd className="num">{MOD} Shift O</kbd>,
        icon: <Plus className="size-4" aria-hidden />,
        run: go(() => void navigate({ to: '/' })),
      },
      {
        id: 'theme',
        group: '操作',
        label: dark ? '切换到亮色' : '切换到暗色',
        keywords: 'theme dark light 主题 深色 浅色',
        icon: dark ? <Sun className="size-4" aria-hidden /> : <Moon className="size-4" aria-hidden />,
        run: go(toggleResolvedTheme),
      },
      {
        id: 'shortcuts',
        group: '操作',
        label: '键盘快捷键',
        keywords: 'keyboard shortcuts help 帮助',
        hint: <kbd className="num">?</kbd>,
        icon: <Keyboard className="size-4" aria-hidden />,
        run: go(openShortcuts),
      },
    ]
    const pages = PAGES.map(({ to, label, keywords, icon: Icon }): Command => ({
      id: to,
      group: '前往',
      label,
      keywords,
      icon: <Icon className="size-4" aria-hidden />,
      run: go(() => void navigate({ to })),
    }))
    const fixed = [...actions, ...pages].filter((c) => !query || matchesQuery(`${c.label} ${c.keywords ?? ''}`, query))
    // 搜索时页面和操作排前面：命中很少，而会话可能有几十条；没输入时最近会话最常用
    return query ? [...fixed, ...sessionItems] : [...sessionItems, ...fixed]
  }, [sessions.data, deleting, q, text, dark, navigate, onClose])

  const active = Math.max(0, Math.min(cursor, commands.length - 1))

  function move(next: number) {
    if (!commands.length) return
    const index = (next + commands.length) % commands.length
    setCursor(index)
    list.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (isComposingEvent(event)) return
    if (event.key === 'ArrowDown') move(active + 1)
    else if (event.key === 'ArrowUp') move(active - 1)
    else if (event.key === 'Enter') {
      // 会话结果还没跟上输入时不执行，免得打开上一个关键词的结果
      const target = commands[active]
      if (target && !(typing && target.id.startsWith('session-'))) target.run()
    } else return
    event.preventDefault()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex animate-backdrop-in items-start justify-center bg-black/40 p-3 pt-[12vh] backdrop-blur-[3px] motion-reduce:animate-none"
      onMouseDown={onClose}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="搜索与跳转"
        tabIndex={-1}
        onKeyDown={onDialogKey}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[min(70dvh,34rem)] w-full max-w-xl animate-dialog-in flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-composer outline-none motion-reduce:animate-none"
      >
        <div className="flex h-13 shrink-0 items-center gap-3 border-b border-border px-4">
          {typing ? <Spinner className="shrink-0" /> : <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
          <input
            data-autofocus
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setCursor(0)
            }}
            onKeyDown={onKey}
            role="combobox"
            aria-expanded
            aria-controls="palette-list"
            aria-activedescendant={commands[active] ? `palette-${active}` : undefined}
            aria-label="搜索会话、页面或操作"
            placeholder="搜索会话、页面或操作…"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted-foreground"
          />
          <kbd className="rounded border border-border bg-muted px-1.5 font-mono text-[11px] text-muted-foreground">Esc</kbd>
        </div>

        <div ref={list} id="palette-list" role="listbox" aria-label="结果" className="min-h-0 flex-1 overflow-y-auto p-2">
          {sessions.error && (
            <div className="p-2">
              <ErrorBox error={sessions.error} />
            </div>
          )}
          {commands.length === 0 && !typing && (
            <p className="px-3 py-10 text-center text-sm text-muted-foreground">没有找到「{text.trim()}」，换个关键词试试</p>
          )}
          {commands.map((command, i) => {
            const staleSession = typing && command.id.startsWith('session-')
            return (
              <div key={command.id} role="none">
                {command.group !== commands[i - 1]?.group && (
                  <p className={`micro-label px-2.5 pb-1 ${i === 0 ? 'pt-1' : 'pt-2.5'}`} aria-hidden>
                    {command.group}
                  </p>
                )}
                <div
                  id={`palette-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={staleSession || undefined}
                  onPointerMove={(e) => {
                    const prev = lastPointer.current
                    if (prev && prev.x === e.clientX && prev.y === e.clientY) return
                    lastPointer.current = { x: e.clientX, y: e.clientY }
                    if (i !== active) setCursor(i)
                  }}
                  onClick={() => {
                    if (!staleSession) command.run()
                  }}
                  className={`flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm ${staleSession ? 'cursor-wait opacity-60' : 'cursor-pointer'} ${i === active ? 'bg-accent text-foreground' : 'text-foreground/85'}`}
                >
                  <span
                    className={`flex size-5 shrink-0 items-center justify-center ${i === active ? 'text-brand-strong' : 'text-muted-foreground'}`}
                  >
                    {command.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{command.label}</span>
                    {command.detail && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{command.detail}</span>}
                  </span>
                  {command.hint && (
                    <span className="max-w-44 shrink-0 truncate text-xs tabular-nums text-muted-foreground">{command.hint}</span>
                  )}
                  {i === active && <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
