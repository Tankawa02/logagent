import { TASK_LABEL, taskMode } from '../lib/tasks'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import {
  Activity,
  Brain,
  FolderKanban,
  FolderGit2,
  History,
  Keyboard,
  Lightbulb,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScanSearch,
  Search,
  Settings,
  Sparkles,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import { dismissDeleteError, scheduleDelete, useDeferredDelete } from '../lib/deferred-delete'
import { ASSESSMENT, parseTimestamp, relativeTime, sessionLogSkills, sessionMcpServers } from '../lib/format'
import { isComposingEvent, MOD } from '../lib/shortcuts'
import type { SessionSummary } from '../lib/types'
import { openCommandPalette } from './CommandPalette'
import { useToast } from './Feedback'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './Menu'
import { ListMotion } from './ListMotion'
import { SegmentThumb } from './SegmentThumb'
import { openShortcuts } from './ShortcutsDialog'
import { StatusDot } from './StatusDot'
import { ThemeCycleButton } from './ThemeToggle'
import { buttonClass, ErrorBox, Kbd, Skeleton } from './ui'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const GROUP_ORDER = ['置顶', '今天', '昨天', '最近 7 天', '更早'] as const

function formatLocalDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function makeGroupClassifier() {
  const now = new Date()
  const today = formatLocalDay(now)
  const yesterdayDate = new Date(now)
  yesterdayDate.setDate(now.getDate() - 1)
  const yesterday = formatLocalDay(yesterdayDate)
  const weekDate = new Date(now)
  weekDate.setDate(now.getDate() - 7)
  const week = formatLocalDay(weekDate)
  return (stamp: string): string => {
    const parsed = parseTimestamp(stamp)
    const day = parsed ? formatLocalDay(parsed) : stamp.slice(0, 10)
    if (day >= today) return '今天'
    if (day === yesterday) return '昨天'
    if (day >= week) return '最近 7 天'
    return '更早'
  }
}

const NAV: {
  to: '/trace' | '/projects' | '/repositories' | '/skills' | '/memory' | '/experience'
  icon: LucideIcon
  label: string
  hint: string
}[] = [
  { to: '/trace', icon: Activity, label: '执行记录', hint: 'Trace · 模型、耗时与工具调用' },
  { to: '/projects', icon: FolderKanban, label: '项目', hint: '项目管理 · 复用仓库和日志来源' },
  { to: '/repositories', icon: FolderGit2, label: '仓库', hint: '源码仓库 · 分支、版本与本地缓存' },
  { to: '/skills', icon: Sparkles, label: '技能', hint: 'Skills · 排查手册' },
  { to: '/memory', icon: Brain, label: '记忆', hint: 'Memory · 偏好、术语与事实' },
  { to: '/experience', icon: Lightbulb, label: '经验', hint: 'Experience · 从过往排查提炼的策略' },
]

const NAV_ITEM =
  'group/nav relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-sm text-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const NAV_ACTIVE = 'bg-card font-medium text-foreground shadow-card ring-1 ring-border hover:bg-card'
/** 主导航的选中底由滑块画，链接自己只变字重 */
const NAV_CURRENT = 'font-medium text-foreground hover:bg-transparent'
const ICON_BUTTON =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

function LogoMark() {
  return (
    <span
      className="group/logo relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-linear-to-br from-brand-500 to-brand-700 text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.25),0_1px_2px_rgb(0_0_0/0.15)]"
      aria-hidden
    >
      <ScanSearch className="size-[18px]" />
      <span className="absolute inset-y-0 -left-full w-full bg-linear-to-r from-transparent via-white/35 to-transparent transition-transform duration-700 group-hover/home:translate-x-[200%] motion-reduce:hidden" />
    </span>
  )
}

const NEW_HINT = `新建分析（${MOD}+Shift+O）`

/** 折叠后的窄栏：只留图标入口 */
export function SidebarRail({ onExpand }: { onExpand: () => void }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  return (
    <nav aria-label="主导航" className="flex h-full flex-col items-center bg-sidebar text-sidebar-foreground">
      <div className="flex h-14 items-center justify-center">
        <Link to="/" aria-label="log-agent 首页" className="group/home">
          <LogoMark />
        </Link>
      </div>
      <div className="flex flex-col items-center gap-1">
        <button type="button" onClick={onExpand} aria-label="展开侧边栏" title="展开侧边栏" className={`${ICON_BUTTON} mb-1`}>
          <PanelLeftOpen className="size-4" />
        </button>
        <Link
          to="/"
          aria-label="新建分析"
          title={NEW_HINT}
          className="inline-flex size-9 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs transition-colors hover:bg-primary/90"
        >
          <Plus className="size-4" />
        </Link>
      </div>
      <ul className="mt-3 flex flex-col items-center gap-0.5">
        {NAV.map(({ to, icon: Icon, label }) => {
          const active = pathname.startsWith(to)
          return (
            <li key={to}>
              <Link
                to={to}
                title={label}
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                className={`${NAV_ITEM} size-9 justify-center px-0 ${active ? NAV_ACTIVE : ''}`}
              >
                <Icon className={`size-4 ${active ? 'text-brand-strong' : 'text-muted-foreground'}`} aria-hidden />
              </Link>
            </li>
          )
        })}
        <li>
          <button
            type="button"
            onClick={openCommandPalette}
            title={`搜索或跳转（${MOD}+K）`}
            aria-label="搜索或跳转"
            className={`${NAV_ITEM} size-9 justify-center px-0`}
          >
            <Search className="size-4 text-muted-foreground" aria-hidden />
          </button>
        </li>
        <li>
          <button
            type="button"
            onClick={onExpand}
            title="历史会话"
            aria-label="历史会话"
            className={`${NAV_ITEM} size-9 justify-center px-0`}
          >
            <History className="size-4 text-muted-foreground" aria-hidden />
          </button>
        </li>
      </ul>
      <div className="flex-1" />
      <div className="flex w-full flex-col items-center gap-1 border-t border-sidebar-border py-2.5">
        <Link
          to="/settings"
          title="设置"
          aria-label="设置"
          aria-current={pathname.startsWith('/settings') ? 'page' : undefined}
          className={`${NAV_ITEM} size-9 justify-center px-0 ${pathname.startsWith('/settings') ? NAV_ACTIVE : ''}`}
        >
          <Settings className={`size-4 ${pathname.startsWith('/settings') ? 'text-brand-strong' : 'text-muted-foreground'}`} aria-hidden />
        </Link>
        <button type="button" onClick={openShortcuts} title="键盘快捷键（?）" aria-label="键盘快捷键" className={ICON_BUTTON}>
          <Keyboard className="size-4" aria-hidden />
        </button>
        <ThemeCycleButton className={ICON_BUTTON} />
      </div>
    </nav>
  )
}

export function Sidebar({
  onNavigate,
  onCollapse,
  onClose,
}: {
  onNavigate?: () => void
  onCollapse?: () => void
  /** 移动端抽屉里显示关闭按钮 */
  onClose?: () => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const toast = useToast()

  const client = useQueryClient()
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
  const sessions = useQuery({
    queryKey: ['sessions', ''],
    queryFn: ({ signal }) => api.sessions('', signal),
    enabled: !!meta.data?.authenticated,
  })

  const deletion = useDeferredDelete()

  function requestDelete(s: SessionSummary) {
    const label = s.title || s.name
    scheduleDelete({ name: s.name, label }, async () => {
      // 真正提交时先从缓存里拿掉，免得等接口返回的这段时间它又闪回列表
      client.setQueriesData<SessionSummary[]>({ queryKey: ['sessions'] }, (old) => old?.filter((x) => x.name !== s.name))
      try {
        await api.deleteSession(s.name)
      } finally {
        void client.invalidateQueries({ queryKey: ['sessions'] })
      }
    })
    if (pathname === `/sessions/${encodeURIComponent(s.name)}` || pathname === `/sessions/${s.name}`) void navigate({ to: '/' })
  }

  async function patch(s: SessionSummary, body: { title?: string; pinned?: boolean }): Promise<boolean> {
    try {
      await api.patchSession(s.name, body)
      void client.invalidateQueries({ queryKey: ['sessions'] })
      if (body.title !== undefined) void client.invalidateQueries({ queryKey: ['owner', s.name, 'session'] })
      return true
    } catch (error) {
      toast(`${body.title !== undefined ? '重命名' : body.pinned ? '置顶' : '取消置顶'}失败：${errorText(error)}`, 'error')
      return false
    }
  }

  async function rename(s: SessionSummary, title: string) {
    setEditing(null)
    const next = title.trim()
    if (!next || next === s.title) return
    const previous = client.getQueriesData<SessionSummary[]>({ queryKey: ['sessions'] })
    client.setQueriesData<SessionSummary[]>({ queryKey: ['sessions'] }, (old) =>
      old?.map((x) => (x.name === s.name ? { ...x, title: next } : x)),
    )
    const ok = await patch(s, { title: next })
    if (!ok) {
      for (const [key, data] of previous) client.setQueryData(key, data)
      void client.invalidateQueries({ queryKey: ['sessions'] })
    }
  }

  const groups = useMemo(() => {
    const classify = makeGroupClassifier()
    const map = new Map<string, SessionSummary[]>()
    for (const s of sessions.data ?? []) {
      if (s.name === deletion.pending?.name) continue
      const label = s.pinned ? '置顶' : classify(s.updated_at)
      const list = map.get(label)
      if (list) list.push(s)
      else map.set(label, [s])
    }
    // 固定按「置顶 → 今天 → 昨天 → 最近 7 天 → 更早」排序，避免跨时区时分组倒挂
    const rank = (label: string) => {
      const idx = GROUP_ORDER.indexOf(label as (typeof GROUP_ORDER)[number])
      return idx === -1 ? GROUP_ORDER.length : idx
    }
    return [...map.entries()].sort(([a], [b]) => rank(a) - rank(b))
  }, [sessions.data, deletion.pending?.name])
  const canChat = meta.data?.can_chat

  return (
    <nav aria-label="主导航" className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex h-14 shrink-0 items-center gap-2 px-3">
        <Link
          to="/"
          onClick={onNavigate}
          className="group/home flex min-w-0 flex-1 items-center gap-2 rounded-lg"
          aria-label="log-agent 首页"
        >
          <LogoMark />
          <span className="truncate font-heading text-[15px] font-semibold tracking-tight">log-agent</span>
        </Link>
        {onClose ? (
          <button type="button" onClick={onClose} aria-label="关闭导航" className={ICON_BUTTON}>
            <X className="size-4" />
          </button>
        ) : (
          onCollapse && (
            <button type="button" onClick={onCollapse} aria-label="收起侧边栏" title="收起侧边栏" className={ICON_BUTTON}>
              <PanelLeftClose className="size-4" />
            </button>
          )
        )}
      </div>

      <div className="px-3">
        <Link
          to="/"
          onClick={onNavigate}
          title={NEW_HINT}
          className={buttonClass('primary', 'md', 'group w-full justify-start gap-2 rounded-full')}
        >
          <Plus className="size-4 transition-transform duration-300 group-hover:rotate-90 motion-reduce:group-hover:rotate-0" aria-hidden />
          新建分析
          <kbd className="ml-auto rounded bg-primary-foreground/15 px-1.5 py-0.5 font-mono text-xs" aria-hidden>
            {MOD === '⌘' ? '⌘⇧O' : 'Ctrl⇧O'}
          </kbd>
        </Link>
      </div>

      <div className="relative mx-3 mt-3">
        <SegmentThumb active={NAV.find((n) => pathname.startsWith(n.to))?.to} className="rounded-lg bg-card ring-1 ring-border" />
        <ul className="space-y-0.5">
          {NAV.map(({ to, icon: Icon, label, hint }) => {
            const active = pathname.startsWith(to)
            return (
              <li key={to}>
                <Link
                  to={to}
                  onClick={onNavigate}
                  title={hint}
                  aria-current={active ? 'page' : undefined}
                  data-segment={to}
                  className={`${NAV_ITEM} ${active ? NAV_CURRENT : ''}`}
                >
                  <Icon
                    className={`size-4 shrink-0 transition-[color,scale] duration-200 group-hover/nav:scale-110 motion-reduce:group-hover/nav:scale-100 ${active ? 'text-brand-strong' : 'text-muted-foreground'}`}
                    aria-hidden
                  />
                  {label}
                </Link>
              </li>
            )
          })}
        </ul>
      </div>

      <div className="mt-4 px-3">
        <button
          type="button"
          onClick={() => {
            onNavigate?.()
            openCommandPalette()
          }}
          aria-keyshortcuts={MOD === '⌘' ? 'Meta+K' : 'Control+K'}
          className="flex h-9 w-full items-center gap-2 rounded-lg border border-input bg-background px-2.5 text-sm text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Search className="size-4" aria-hidden />
          搜索或跳转
          <Kbd className="ml-auto" aria-hidden>
            {MOD}K
          </Kbd>
        </button>
      </div>

      <div id="session-list" aria-label="会话列表" className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {sessions.isLoading && (
          <div role="status" aria-label="加载会话列表" className="space-y-3 px-2.5 pt-1">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="space-y-1.5">
                <Skeleton className={`h-3.5 ${i % 2 ? 'w-3/5' : 'w-4/5'}`} />
                <Skeleton className="h-2.5 w-2/5" />
              </div>
            ))}
          </div>
        )}
        {deletion.failed && (
          <div role="alert" className="mb-2 space-y-1">
            <ErrorBox error={`删除会话「${deletion.failed.item.label}」失败：${errorText(deletion.failed.error)}`} />
            <button type="button" onClick={dismissDeleteError} className="px-1 text-xs text-muted-foreground hover:underline">
              知道了
            </button>
          </div>
        )}
        {sessions.error && (
          <div role="alert" className="mb-2 space-y-1">
            <ErrorBox
              error={`${sessions.data ? '刷新会话列表失败，下面是上次加载的结果' : '加载会话列表失败'}：${errorText(sessions.error)}`}
            />
            <button
              type="button"
              onClick={() => void sessions.refetch()}
              disabled={sessions.isFetching}
              className="px-1 text-xs text-brand-strong hover:underline disabled:opacity-50"
            >
              {sessions.isFetching ? '重试中…' : '重试'}
            </button>
          </div>
        )}
        {sessions.data?.length === 0 && (
          <p className="px-2.5 py-6 text-center text-sm leading-relaxed text-muted-foreground">还没有会话，点上方「新建分析」开始</p>
        )}
        <ListMotion
          order={groups.map(([label, items]) => `${label}:${items.map((s) => s.name).join()}`).join('|')}
          liftBg="var(--sidebar)"
          className="space-y-3"
        >
          {groups.map(([label, items]) => (
            <section key={label} aria-label={label}>
              <h2 data-motion-key={`group:${label}`} className="micro-label px-2.5 pb-1">
                {label}
              </h2>
              <ul className="space-y-0.5">
                {items.map((s) =>
                  editing === s.name ? (
                    <li key={s.name} data-motion-key={s.name}>
                      <RenameInput initial={s.title} onSave={(title) => void rename(s, title)} onCancel={() => setEditing(null)} />
                    </li>
                  ) : (
                    <SessionRow
                      key={s.name}
                      session={s}
                      active={pathname === `/sessions/${encodeURIComponent(s.name)}` || pathname === `/sessions/${s.name}`}
                      onNavigate={onNavigate}
                      onTogglePin={() => void patch(s, { pinned: !s.pinned })}
                      onRename={() => setEditing(s.name)}
                      onDelete={() => requestDelete(s)}
                    />
                  ),
                )}
              </ul>
            </section>
          ))}
        </ListMotion>
      </div>

      <div className="flex items-center gap-1 border-t border-sidebar-border px-3 py-2.5">
        <Link
          to="/settings"
          onClick={onNavigate}
          title="模型连接、API Key 与默认值"
          aria-current={pathname.startsWith('/settings') ? 'page' : undefined}
          className={`${NAV_ITEM} w-auto flex-1 ${pathname.startsWith('/settings') ? NAV_ACTIVE : ''}`}
        >
          <Settings className="size-4 text-muted-foreground" aria-hidden />
          设置
        </Link>
        {meta.data && (
          <span
            className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground"
            title={`log-agent v${meta.data.version}${meta.data.db ? ` · ${meta.data.db}` : ''}`}
          >
            <StatusDot tone={canChat ? 'green' : 'amber'} />
            {canChat ? '已连接' : '只读'}
          </span>
        )}
        <button type="button" onClick={openShortcuts} title="键盘快捷键（?）" aria-label="键盘快捷键" className={ICON_BUTTON}>
          <Keyboard className="size-4" aria-hidden />
        </button>
        <ThemeCycleButton className={ICON_BUTTON} />
      </div>
    </nav>
  )
}

function SessionRow({
  session: s,
  active,
  onNavigate,
  onTogglePin,
  onRename,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  onNavigate?: () => void
  onTogglePin: () => void
  onRename: () => void
  onDelete: () => void
}) {
  const renaming = useRef(false)
  const tone = s.last?.assessment ? ASSESSMENT[s.last.assessment].tone : 'gray'
  const label = s.title || '新的分析'
  const codeOnly = taskMode(s.settings) !== 'diagnose'
  const status = codeOnly
    ? TASK_LABEL[taskMode(s.settings)]
    : s.last?.assessment
      ? ASSESSMENT[s.last.assessment].label
      : s.turns
        ? '暂无结论'
        : '未提问'
  const mcp = sessionMcpServers(s.settings)
  const skills = sessionLogSkills(s.settings)
  const baseSource = codeOnly
    ? [s.code[0]?.name, s.code.length > 1 ? '+' + (s.code.length - 1) : ''].join(' ').trim()
    : s.logs[0]?.name
      ? `${s.logs[0].name}${s.logs.length > 1 ? ` +${s.logs.length - 1}` : ''}`
      : skills.length > 0
        ? `Skill · ${skills.join(', ')}`
        : mcp.length > 0
          ? `MCP · ${mcp.join(', ')}`
          : '无日志'
  const source = `${baseSource}${s.origin === 'analyze' ? ' · CLI' : ''}`

  return (
    <li
      data-motion-key={s.name}
      className={`group relative rounded-lg transition-colors ${
        active ? 'bg-card shadow-card ring-1 ring-border' : 'hover:bg-sidebar-accent'
      }`}
    >
      <Link
        to="/sessions/$name"
        params={{ name: s.name }}
        onClick={onNavigate}
        onDoubleClick={(e) => {
          e.preventDefault()
          onRename()
        }}
        title={s.title || s.name}
        aria-current={active ? 'page' : undefined}
        className="flex min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:pr-9"
      >
        <StatusDot tone={tone} className="mt-2" />
        <span className="min-w-0 flex-1">
          <span className={`flex items-center gap-1 text-sm ${active ? 'font-medium text-foreground' : 'text-foreground/90'}`}>
            {s.pinned && <Pin className="size-3 shrink-0 text-brand-strong" aria-label="已置顶" />}
            <span className="truncate">{label}</span>
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            <span className={codeOnly ? 'text-brand-strong' : 'sr-only'}>
              {status}
              {codeOnly ? ' · ' : '，'}
            </span>
            {source} ·{' '}
            <time dateTime={s.updated_at} title={s.updated_at.replace('T', ' ').slice(0, 19)} className="tabular-nums">
              {relativeTime(s.updated_at)}
            </time>
          </span>
        </span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`${label} 的更多操作`}
          className={`absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100 ${
            active
              ? 'bg-card/95 shadow-[-8px_0_10px_2px_var(--card)]'
              : 'bg-sidebar-accent/95 shadow-[-8px_0_10px_2px_var(--sidebar-accent)]'
          }`}
        >
          <MoreHorizontal className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-40"
          onCloseAutoFocus={(e) => {
            // 重命名时焦点要留给输入框，不能被还给「…」按钮
            if (renaming.current) e.preventDefault()
            renaming.current = false
          }}
        >
          <DropdownMenuItem onSelect={onTogglePin}>
            {s.pinned ? <PinOff /> : <Pin />}
            {s.pinned ? '取消置顶' : '置顶'}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              renaming.current = true
              onRename()
            }}
          >
            <Pencil />
            重命名
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 />
            删除
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

function RenameInput({ initial, onSave, onCancel }: { initial: string; onSave: (title: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial)
  const done = useRef(false)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // 从下拉菜单触发时菜单关闭会把焦点还给触发按钮，晚一帧再抢回来
    const frame = requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  function finish(save: boolean) {
    if (done.current) return
    done.current = true
    if (save) onSave(value)
    else onCancel()
  }

  return (
    <input
      ref={input}
      value={value}
      maxLength={80}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (isComposingEvent(e)) return
        if (e.key === 'Enter') {
          e.preventDefault()
          finish(true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          finish(false)
        }
      }}
      aria-label="会话标题"
      placeholder="会话标题"
      className="m-0.5 h-9 w-[calc(100%-4px)] rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    />
  )
}
