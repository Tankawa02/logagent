import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Copy, Download, FolderGit2, GitBranch, History, RefreshCw, Search, Trash2 } from 'lucide-react'
import { useCallback, useId, useMemo, useState, type KeyboardEvent } from 'react'
import { api } from '../lib/api'
import { readDraft, writeDraft } from '../lib/draft'
import { formatBytes, formatDayTime } from '../lib/format'
import { useCopy } from '../lib/hooks'
import { formatSessionTitles, hasEmbeddedCredentials, matchesSnapshotPath, refLabel, stripSnapshotPaths } from '../lib/repositories'
import { isComposingEvent } from '../lib/shortcuts'
import type { RepositorySnapshot } from '../lib/types'
import { useConfirm, useToast } from './Feedback'
import { Button, Collapse, EmptyState, ErrorBox, inputClass, Spinner } from './ui'

const FIELD = inputClass('md', 'min-w-0 flex-1')

function enter(event: KeyboardEvent<HTMLInputElement>, submit: () => void) {
  if (event.key !== 'Enter' || isComposingEvent(event)) return
  event.preventDefault()
  submit()
}

export function SwitchBranch({
  item,
  disabled,
  onSwitch,
}: {
  item: RepositorySnapshot
  disabled: boolean
  onSwitch: (body: { ref?: string; url?: string }) => void
}) {
  const [typed, setTyped] = useState('')
  const listId = useId()
  const legacy = !item.host
  const branches = useQuery({
    queryKey: ['remote-branches', item.id],
    queryFn: () => api.repositoryBranches(item.id),
    enabled: !legacy,
    retry: false,
    staleTime: 0,
  })
  const submit = () => {
    if (!disabled && typed.trim()) onSwitch(legacy ? { url: typed.trim() } : { ref: typed.trim() })
  }
  return (
    <div className="space-y-2 rounded-lg bg-muted/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={legacy ? '原仓库地址' : '分支或标签'}
          placeholder={legacy ? '原仓库地址，可加 #分支名' : '选择分支，或输入分支 / 标签名'}
          list={legacy ? undefined : listId}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => enter(e, submit)}
          spellCheck={false}
          disabled={disabled}
          className={FIELD + ' basis-48'}
        />
        <datalist id={listId}>
          {branches.data?.branches.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <Button variant="primary" size="md" onClick={submit} disabled={disabled || !typed.trim()}>
          {legacy ? '重新导入' : '切换'}
        </Button>
        {!legacy && (
          <Button size="md" onClick={() => onSwitch({ ref: '' })} disabled={disabled}>
            默认分支
          </Button>
        )}
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {legacy
          ? '旧快照未记录来源，请填入相同项目的地址。'
          : branches.isFetching
            ? '正在获取远程分支…'
            : branches.error
              ? '无法获取分支列表，可手动输入名称。'
              : '最多列出 500 个远程分支。切换会保留原版本。'}
      </p>
    </div>
  )
}

type Action =
  | { kind: 'import'; url: string }
  | { kind: 'sync'; item: RepositorySnapshot; body: { ref?: string; url?: string } }
  | { kind: 'clean'; items: RepositorySnapshot[]; oldOnly: boolean; force?: boolean }

export function CopyPath({ path }: { path: string }) {
  const { state, copy } = useCopy()
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      onClick={() => void copy(path)}
      title={state === 'failed' ? path : '复制本地路径'}
      aria-label="复制本地路径"
    >
      {state === 'copied' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </Button>
  )
}

export function RepositoryPanel({
  selected,
  onUse,
  compact = false,
}: {
  selected: string[]
  onUse: (item: RepositorySnapshot, group: RepositorySnapshot[]) => void
  compact?: boolean
}) {
  const client = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const [url, setUrl] = useState('')
  const [search, setSearch] = useState('')
  const [switching, setSwitching] = useState('')
  const [expanded, setExpanded] = useState<string[]>([])
  const list = useQuery({ queryKey: ['repositories'], queryFn: api.repositories, staleTime: 0 })
  const action = useMutation({
    mutationFn: async (job: Action) => {
      if (job.kind === 'clean') {
        const ids = job.items.map((i) => i.id)
        const result = job.force ? await api.cleanRepositories(ids, job.oldOnly, true) : await api.cleanRepositories(ids, job.oldOnly)
        return '已清理 ' + job.items.length + ' 个快照，释放 ' + formatBytes(result.freed)
      }
      const address = job.kind === 'import' ? job.url : job.body.url
      if (address && hasEmbeddedCredentials(address)) throw new Error('请移除仓库地址中的凭据和查询参数。')
      const result = job.kind === 'import' ? await api.importRepository(job.url) : await api.syncRepository(job.item.id, job.body)
      const method = result.method === 'zip' ? 'ZIP，无提交历史' : 'Git'
      if (job.kind === 'sync' && job.item.path === result.path && job.body.ref === undefined && !job.body.url) return '已是最新版本'
      return (job.kind === 'import' ? '已导入仓库' : job.body.ref !== undefined ? '已切换分支或标签' : '已更新版本') + '（' + method + '）'
    },
    onSuccess: (message, job) => {
      if (job.kind === 'import') {
        setUrl('')
        setSearch('')
      } else if (job.kind === 'clean') {
        const currentDraft = readDraft()
        const nextCode = stripSnapshotPaths(currentDraft.code, job.items)
        const nextLogs = stripSnapshotPaths(currentDraft.logs, job.items)
        if (nextCode.length !== currentDraft.code.length || nextLogs.length !== currentDraft.logs.length) {
          const nextDraft = { ...currentDraft, code: nextCode, logs: nextLogs }
          writeDraft(nextDraft)
          setDraft(nextDraft)
        }
      }
      setSwitching('')
      toast(message)
    },
    onSettled: async () => {
      await Promise.all(['repositories', 'fs-glob'].map((key) => client.invalidateQueries({ queryKey: [key] })))
    },
  })
  const items = useMemo(() => list.data?.items ?? [], [list.data])
  const readOnly = list.data?.read_only ?? false
  const groups = useMemo(() => {
    const map = new Map<string, RepositorySnapshot[]>()
    for (const item of items) {
      const versions = map.get(item.key)
      if (versions) versions.push(item)
      else map.set(item.key, [item])
    }
    return map
  }, [items])
  const [draft, setDraft] = useState(readDraft)
  const protectedPaths = useMemo(() => [...selected, ...draft.code, ...draft.logs], [selected, draft])
  const protectedVersion = useCallback(
    (item: RepositorySnapshot) =>
      item.sessions > 0 || Boolean(item.active) || protectedPaths.some((path) => matchesSnapshotPath(path, item.path)),
    [protectedPaths],
  )
  const old = useMemo(() => items.filter((item) => !item.current && !protectedVersion(item)), [items, protectedVersion])
  const needle = search.trim().toLowerCase()
  const visible = useMemo(
    () =>
      [...groups.values()].filter((group) =>
        group.some((s) => [s.project, s.host, s.version, refLabel(s)].join(' ').toLowerCase().includes(needle)),
      ),
    [groups, needle],
  )

  if (list.isPending)
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        读取本地仓库…
      </p>
    )
  if (!list.data) return <ErrorBox error={list.error} />
  const busy = action.isPending
  const total = (entries: RepositorySnapshot[]) => formatBytes(entries.reduce((sum, item) => sum + item.size, 0))
  const clean = async (entries: RepositorySnapshot[], oldOnly: boolean) => {
    const single = !oldOnly && entries.length === 1 ? entries[0] : null
    const force = Boolean(single && single.sessions > 0)
    if (
      await confirm({
        danger: true,
        title: oldOnly ? '清理所有仓库的闲置旧版本？' : force ? '强制清理被历史会话引用的快照？' : '清理这个本地快照？',
        description: (
          <div className="space-y-1.5">
            <span className="block break-all">
              {oldOnly ? entries.length + ' 个历史快照' : entries[0].project + ' · ' + refLabel(entries[0]) + ' · ' + entries[0].version}
              ，共 {total(entries)}。
            </span>
            {force && single && (
              <span className="block text-amber-800 dark:text-amber-200">
                当前被 {single.sessions} 个历史会话引用{formatSessionTitles(single)}。清理后报告文字不受影响，仅无法再打开该版本源码原文。
              </span>
            )}
            <span className="block">本地文件及其中的修改将永久删除。远程仓库不受影响。</span>
          </div>
        ),
        confirmLabel: force ? '仍要清理' : '确认清理',
      })
    )
      action.mutate({ kind: 'clean', items: entries, oldOnly, force })
  }
  const submit = () => {
    if (!busy && url.trim()) action.mutate({ kind: 'import', url: url.trim() })
  }

  return (
    <div className="min-w-0 space-y-3">
      {!compact && !readOnly && (
        <div className="flex gap-2">
          <input
            className={FIELD}
            placeholder="GitHub / GitLab 仓库地址，可加 #分支名"
            aria-label="添加仓库地址"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              if (action.error) action.reset()
            }}
            onKeyDown={(e) => enter(e, submit)}
            spellCheck={false}
            disabled={busy}
          />
          <Button className="h-9" variant="primary" onClick={submit} disabled={busy || !url.trim()}>
            <Download className="size-4" />
            导入仓库
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {groups.size} 个仓库 · {items.length} 个快照 · {total(items)}
          {readOnly && ' · 只读'}
        </span>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              if (action.error) action.reset()
              void list.refetch()
            }}
            disabled={list.isFetching || busy}
            title="刷新本地清单"
          >
            <RefreshCw className={list.isFetching ? 'motion-essential size-3.5 animate-spin' : 'size-3.5'} />
            刷新
          </Button>
          {!readOnly && (
            <Button size="xs" disabled={busy || !old.length} onClick={() => void clean(old, true)}>
              <Trash2 className="size-3.5" />
              清理旧版本{old.length > 0 && ' · ' + total(old)}
            </Button>
          )}
        </div>
      </div>
      {(groups.size > 3 || search) && (
        <label className="flex items-center gap-2 rounded-lg border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring/40">
          <Search className="size-4 text-muted-foreground" />
          <input
            type="search"
            aria-label="搜索仓库"
            placeholder="搜索仓库、分支或版本"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => enter(e, () => {})}
            className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
        </label>
      )}
      {busy && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner />
          {action.variables.kind === 'clean' ? '正在清理…' : '正在获取源码，原快照仍可使用…'}
        </p>
      )}
      {(action.error || list.error) && <ErrorBox error={action.error || list.error} />}
      {!visible.length && (
        <EmptyState className={compact ? 'py-4' : ''} icon={FolderGit2} title={items.length ? '没有匹配的仓库' : '还没有下载仓库'}>
          {!items.length && !readOnly && '粘贴仓库地址导入，之后可以直接使用本地版本。'}
        </EmptyState>
      )}
      {visible.map((group) => {
        const [head, ...history] = group
        const open = expanded.includes(head.key) || !!needle
        const renderVersion = (item: RepositorySnapshot, highlight = false) => {
          const active = selected.includes(item.path)
          const selectedInForm = compact && selected.some((path) => matchesSnapshotPath(path, item.path))
          const locked = Boolean(item.active) || selectedInForm
          return (
            <div
              key={item.id}
              className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs ${
                highlight ? 'rounded-lg border border-primary/15 bg-brand-soft/35 px-3 py-2' : 'py-2'
              }`}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 tabular-nums text-muted-foreground">
                <span className="inline-flex max-w-52 items-center gap-1 font-medium text-foreground" title={refLabel(item)}>
                  <GitBranch className={`size-3.5 shrink-0 ${highlight ? 'text-brand-strong' : ''}`} />
                  <span className="truncate">{refLabel(item)}</span>
                </span>
                <span className="font-mono" title={item.path}>
                  {item.method === 'zip' ? 'ZIP' : 'Git'} · {item.version.slice(0, 8)}
                </span>
                <span>{formatBytes(item.size)}</span>
                <span title={new Date(item.updated_at * 1000).toLocaleString()}>
                  {formatDayTime(new Date(item.updated_at * 1000).toISOString())}
                </span>
                {item.sessions > 0 && <span>{item.sessions} 个会话引用</span>}
              </div>
              <div className="ml-auto flex items-center gap-1">
                <CopyPath path={item.path} />
                {!readOnly && (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    title={
                      item.active
                        ? '有分析会话正在运行，暂不可清理'
                        : selectedInForm
                          ? '当前表单已选择此快照，请先取消选择'
                          : item.sessions > 0
                            ? '强制清理快照（被历史会话引用）'
                            : '清理快照'
                    }
                    aria-label={'清理快照 ' + item.version}
                    disabled={busy || locked}
                    onClick={() => void clean([item], false)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                )}
                {!readOnly && (
                  <Button
                    size="xs"
                    variant={item.current ? 'primary' : 'secondary'}
                    disabled={busy || (compact && active)}
                    onClick={() => onUse(item, group)}
                  >
                    {compact && active
                      ? '已选择'
                      : group.some((i) => selected.includes(i.path) && i.path !== item.path)
                        ? '替换为此版'
                        : compact
                          ? '选择'
                          : '用于分析'}
                  </Button>
                )}
              </div>
            </div>
          )
        }
        return (
          <section key={head.key} className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
            <div className="space-y-3 p-3.5 sm:px-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-strong">
                    <FolderGit2 className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 title={head.project} className="truncate text-sm font-semibold text-foreground">
                        {head.project}
                      </h3>
                      <span className="rounded bg-muted px-1.5 py-px font-mono text-[11px] text-muted-foreground">
                        {head.host || '旧版快照'}
                      </span>
                    </div>
                    {!head.host && <p className="truncate text-xs text-muted-foreground">地址未知，可先补充地址</p>}
                  </div>
                </div>
                {!readOnly && (
                  <div className="flex gap-1.5">
                    <Button
                      size="xs"
                      disabled={busy}
                      aria-expanded={switching === head.id}
                      onClick={() => setSwitching(switching === head.id ? '' : head.id)}
                    >
                      {head.host ? '切换分支' : '补充地址'}
                      <ChevronDown
                        className={`size-3.5 transition-transform duration-200 ${switching === head.id ? 'rotate-180' : ''}`}
                        aria-hidden
                      />
                    </Button>
                    {head.host && (
                      <Button size="xs" disabled={busy} onClick={() => action.mutate({ kind: 'sync', item: head, body: {} })}>
                        <RefreshCw className="size-3.5" />
                        更新版本
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {renderVersion(head, !compact)}
              <Collapse open={switching === head.id} lazy>
                <SwitchBranch item={head} disabled={busy} onSwitch={(body) => action.mutate({ kind: 'sync', item: head, body })} />
              </Collapse>
            </div>
            {history.length > 0 && (
              <div className="border-t border-border bg-muted/25 px-3.5 py-1.5 sm:px-4">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!!needle}
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? expanded.filter((key) => key !== head.key) : [...expanded, head.key])}
                >
                  <History className="size-3.5" />
                  历史版本 · {history.length}
                  <ChevronDown className={`size-3.5 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} aria-hidden />
                </Button>
                <Collapse open={open} lazy>
                  <div className="divide-y divide-border/70 pt-1">{history.map((h) => renderVersion(h, false))}</div>
                </Collapse>
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
