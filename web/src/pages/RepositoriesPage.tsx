import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { ChevronDown, Download, FolderGit2, GitBranch, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useConfirm, useToast } from '../components/Feedback'
import { Presence, usePresenceProps } from '../components/Presence'
import { CopyPath, SwitchBranch } from '../components/RepositoryPanel'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, Collapse, EmptyState, ErrorBox, inputClass, ListSkeleton, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { readDraft, writeDraft } from '../lib/draft'
import { formatBytes, formatDayTime } from '../lib/format'
import { useModal } from '../lib/hooks'
import {
  formatSessionTitles,
  hasEmbeddedCredentials,
  matchesSnapshotPath,
  refLabel,
  selectSnapshot,
  stripSnapshotPaths,
} from '../lib/repositories'
import type { RepositorySnapshot, TaskMode } from '../lib/types'

type RepoAction =
  | { kind: 'import'; url: string }
  | { kind: 'sync'; item: RepositorySnapshot; body: { ref?: string; url?: string } }
  | { kind: 'clean'; items: RepositorySnapshot[]; oldOnly: boolean; force?: boolean }

function repoMonogram(project: string): string {
  const leaf = project.split('/').pop() || project
  const parts = leaf.split(/[-_.\s]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return leaf.slice(0, 2).toUpperCase() || 'RP'
}

function ImportRepositoryModal({
  busy,
  error,
  onSubmitUrl,
  onClose,
}: {
  busy: boolean
  error: Error | null
  onSubmitUrl: (url: string) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLFormElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const presence = usePresenceProps()
  const [url, setUrl] = useState('')

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!busy && url.trim()) onSubmitUrl(url.trim())
  }

  return createPortal(
    <div
      {...presence}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <form
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="repo-import-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onSubmit={handleSubmit}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="repo-import-title" className="text-base font-semibold text-foreground">
              导入源码仓库
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              支持 GitHub / GitLab 仓库地址，可在末尾附带 <code className="font-mono">#分支名</code> 或标签名。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" type="button" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="space-y-3 px-5 py-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">仓库地址</span>
            <input
              autoFocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={busy}
              placeholder="https://github.com/org/repo#main"
              spellCheck={false}
              className={inputClass('md', 'font-mono')}
            />
          </label>
          <p className="text-xs leading-5 text-muted-foreground">
            请勿在地址中内嵌账号密码或 Token；导入后会保存为本地只读快照，供多次分析复用。
          </p>
          {busy && (
            <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              正在拉取源码快照…
            </p>
          )}
          {error && <ErrorBox error={error} />}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-card px-5 py-3.5">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !url.trim()}>
            {busy ? <Spinner className="size-3" /> : <Download className="size-3.5" aria-hidden />}
            导入仓库
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  )
}

export function RepositoriesPage() {
  const navigate = useNavigate()
  const client = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const [search, setSearch] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [switching, setSwitching] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [draft, setDraft] = useState(readDraft)

  const list = useQuery({ queryKey: ['repositories'], queryFn: api.repositories, staleTime: 0 })
  const items = useMemo(() => list.data?.items ?? [], [list.data])
  const readOnly = list.data?.read_only ?? false

  const action = useMutation({
    mutationFn: async (job: RepoAction) => {
      if (job.kind === 'clean') {
        const ids = job.items.map((i) => i.id)
        const result = job.force ? await api.cleanRepositories(ids, job.oldOnly, true) : await api.cleanRepositories(ids, job.oldOnly)
        return { message: '已清理 ' + job.items.length + ' 个快照，释放 ' + formatBytes(result.freed), importedPath: null }
      }
      const address = job.kind === 'import' ? job.url : job.body.url
      if (address && hasEmbeddedCredentials(address)) throw new Error('请移除仓库地址中的凭据和查询参数。')
      const result = job.kind === 'import' ? await api.importRepository(job.url) : await api.syncRepository(job.item.id, job.body)
      const method = result.method === 'zip' ? 'ZIP，无提交历史' : 'Git'
      if (job.kind === 'sync' && job.item.path === result.path && job.body.ref === undefined && !job.body.url) {
        return { message: '已是最新版本', importedPath: null }
      }
      const label = job.kind === 'import' ? '已导入仓库' : job.body.ref !== undefined ? '已切换分支或标签' : '已更新版本'
      return { message: `${label}（${method}）`, importedPath: job.kind === 'import' ? result.path : null }
    },
    onSuccess: ({ message }, job) => {
      if (job.kind === 'import') {
        setImportOpen(false)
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

  const groups = useMemo(() => {
    const map = new Map<string, RepositorySnapshot[]>()
    for (const item of items) {
      const versions = map.get(item.key)
      if (versions) versions.push(item)
      else map.set(item.key, [item])
    }
    return map
  }, [items])

  const protectedPaths = useMemo(() => [...draft.code, ...draft.logs], [draft])
  const inDraftPaths = useCallback(
    (item: RepositorySnapshot) => protectedPaths.some((path) => matchesSnapshotPath(path, item.path)),
    [protectedPaths],
  )
  const protectedFromBatch = useCallback(
    (item: RepositorySnapshot) => item.sessions > 0 || Boolean(item.active) || inDraftPaths(item),
    [inDraftPaths],
  )

  const old = useMemo(() => items.filter((item) => !item.current && !protectedFromBatch(item)), [items, protectedFromBatch])
  const totalBytes = useMemo(() => items.reduce((sum, item) => sum + item.size, 0), [items])
  const oldBytes = useMemo(() => old.reduce((sum, item) => sum + item.size, 0), [old])
  const oldPct = totalBytes > 0 ? Math.min(100, Math.round((oldBytes / totalBytes) * 100)) : 0

  const needle = search.trim().toLowerCase()
  const visibleGroups = useMemo(
    () =>
      [...groups.values()].filter((group) =>
        group.some((s) => [s.project, s.host, s.version, refLabel(s)].join(' ').toLowerCase().includes(needle)),
      ),
    [groups, needle],
  )

  const activeGroup = useMemo(() => {
    if (!visibleGroups.length) return null
    if (selectedKey) {
      const found = visibleGroups.find((g) => g[0].key === selectedKey)
      if (found) return found
    }
    return visibleGroups[0]
  }, [visibleGroups, selectedKey])

  const busy = action.isPending
  const sumSize = (entries: RepositorySnapshot[]) => formatBytes(entries.reduce((sum, item) => sum + item.size, 0))

  const requestClean = async (entries: RepositorySnapshot[], oldOnly: boolean) => {
    const single = !oldOnly && entries.length === 1 ? entries[0] : null
    const force = Boolean(single && single.sessions > 0)
    const unbindDraft = Boolean(single && inDraftPaths(single))
    if (
      await confirm({
        danger: true,
        title: oldOnly ? '清理所有仓库的闲置旧版本？' : force ? '强制清理被项目或会话引用的快照？' : '清理这个本地快照？',
        description: (
          <div className="space-y-1.5">
            <span className="block break-all">
              {oldOnly ? entries.length + ' 个历史快照' : entries[0].project + ' · ' + refLabel(entries[0]) + ' · ' + entries[0].version}
              ，共 {sumSize(entries)}。
            </span>
            {force && single && (
              <span className="block text-amber-800 dark:text-amber-200">
                共有 {single.sessions} 项引用{formatSessionTitles(single)}
                。清理后历史报告文字会保留，项目中的该目录和旧源码引用将失效。
              </span>
            )}
            {unbindDraft && <span className="block">将同时从「新建分析」草稿中移除该源码。</span>}
            <span className="block">本地文件及其中的修改将永久删除。远程仓库不受影响。</span>
          </div>
        ),
        confirmLabel: force ? '仍要清理' : '确认清理',
      })
    ) {
      action.mutate({ kind: 'clean', items: entries, oldOnly, force })
    }
  }

  const applySnapshot = (item: RepositorySnapshot, group: RepositorySnapshot[], mode?: TaskMode) => {
    const currentDraft = readDraft()
    writeDraft({
      ...currentDraft,
      mode: mode ?? currentDraft.mode,
      ...(mode === 'impact' ? { repository: item.path, base: 'HEAD~1', head: 'HEAD', mergeBase: false } : {}),
      code: selectSnapshot(currentDraft.code, item, group),
    })
    void navigate({ to: '/' })
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          list.data && (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (action.error) action.reset()
                  void list.refetch()
                }}
                disabled={list.isFetching || busy}
                title="刷新本地清单"
              >
                <RefreshCw className={`size-3.5 ${list.isFetching ? 'motion-essential animate-spin' : ''}`} aria-hidden />
                刷新
              </Button>
              {!readOnly && old.length > 0 && (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void requestClean(old, true)}>
                  <Trash2 className="size-3.5" aria-hidden />
                  清理旧版本 · {formatBytes(oldBytes)}
                </Button>
              )}
              {!readOnly && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    action.reset()
                    setImportOpen(true)
                  }}
                >
                  <Plus className="size-3.5" aria-hidden />
                  导入仓库
                </Button>
              )}
            </>
          )
        }
      >
        <TopBarTitle>源码仓库</TopBarTitle>
        {list.data && (
          <Badge tone="gray" size="xs" className="font-mono tabular-nums">
            {groups.size} 仓库 · {formatBytes(totalBytes)}
          </Badge>
        )}
        {readOnly && (
          <Badge tone="amber" size="xs">
            只读
          </Badge>
        )}
      </TopBar>

      {list.isPending && (
        <div className="grid items-start gap-5 p-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
          <ListSkeleton rows={4} label="读取本地仓库" />
          <ListSkeleton rows={5} label="读取本地仓库" className="hidden lg:block" />
        </div>
      )}

      {list.error && (
        <div className="p-4">
          <ErrorBox error={list.error} />
        </div>
      )}

      {list.data && items.length === 0 && (
        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <div className="mx-auto max-w-2xl rounded-xl border border-dashed border-border bg-card/60">
            <EmptyState icon={FolderGit2} title="还没有下载源码仓库">
              <p>导入 GitHub / GitLab 仓库后会在本机保存为只读快照，切换分支或更新版本时保留旧快照，新建分析时可直接引用。</p>
              {!readOnly && (
                <div className="mt-4">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      action.reset()
                      setImportOpen(true)
                    }}
                  >
                    <Download className="size-3.5" aria-hidden />
                    导入第一个仓库
                  </Button>
                </div>
              )}
            </EmptyState>
          </div>
        </div>
      )}

      {list.data && items.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          {/* 左侧仓库清单与磁盘占用栏 */}
          <aside
            aria-label="本地仓库列表"
            className="flex shrink-0 flex-col border-b border-border bg-muted/20 lg:w-80 lg:border-b-0 lg:border-r"
          >
            <div className="border-b border-border p-3">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="筛选本地仓库、分支或版本…"
                  aria-label="搜索仓库"
                  className={inputClass('sm', 'pl-8 pr-7 text-xs')}
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    aria-label="清空搜索"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
              {visibleGroups.length === 0 ? (
                <p className="px-2 py-8 text-center text-xs text-muted-foreground">没有匹配的本地仓库</p>
              ) : (
                <ul className="space-y-1">
                  {visibleGroups.map((group) => {
                    const head = group[0]
                    const isSelected = activeGroup?.[0].key === head.key
                    const inDraft = group.some((s) => draft.code.includes(s.path))
                    return (
                      <li key={head.key}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedKey(head.key)
                            setSwitching('')
                          }}
                          aria-current={isSelected ? 'true' : undefined}
                          className={`flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                            isSelected ? 'bg-card shadow-card ring-1 ring-inset ring-border' : 'hover:bg-accent/60'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1.5">
                              {inDraft && <span className="size-1.5 shrink-0 rounded-full bg-primary" title="已在新建草稿中选中" />}
                              <span className="truncate text-[13px] font-semibold text-foreground" title={head.project}>
                                {head.project}
                              </span>
                            </span>
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground">
                              {group.length}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
                            <span className="inline-flex min-w-0 items-center gap-1 truncate">
                              <GitBranch className="size-3 shrink-0" aria-hidden />
                              <span className="truncate">{refLabel(head)}</span>
                            </span>
                            <span className="shrink-0 tabular-nums">{sumSize(group)}</span>
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            {/* 底部缓存配额条 */}
            <div className="shrink-0 space-y-2 border-t border-border bg-background/60 px-3.5 py-3 text-xs">
              <div className="flex items-center justify-between gap-2 tabular-nums">
                <span className="text-muted-foreground">总缓存占用</span>
                <span className="font-mono font-semibold text-foreground">{formatBytes(totalBytes)}</span>
              </div>
              <div
                className="flex h-1.5 overflow-hidden rounded-full bg-muted"
                title={`当前及引用快照 ${100 - oldPct}% · 可清理旧版本 ${oldPct}%`}
              >
                <div className="bg-primary transition-all" style={{ width: `${100 - oldPct}%` }} />
                {oldPct > 0 && <div className="bg-amber-500 transition-all" style={{ width: `${oldPct}%` }} />}
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                {old.length > 0 ? (
                  <span className="text-amber-700 dark:text-amber-300">
                    闲置旧版本 {old.length} 个（{formatBytes(oldBytes)} 可释放）
                  </span>
                ) : (
                  <span className="text-muted-foreground">{items.length} 个快照均为当前版本或已被引用</span>
                )}
              </div>
            </div>
          </aside>

          {/* 右侧仓库详情 + 结构化快照表 */}
          <main className="min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
            {activeGroup ? (
              <div className="mx-auto max-w-4xl space-y-5">
                {busy && !importOpen && (
                  <p
                    role="status"
                    className="flex items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2 text-xs text-muted-foreground"
                  >
                    <Spinner className="size-3" />
                    {action.variables?.kind === 'clean' ? '正在清理本地快照…' : '正在获取最新源码，原快照仍可使用…'}
                  </p>
                )}
                {action.error && !importOpen && <ErrorBox error={action.error} />}

                {/* Hero 头部 */}
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span
                      aria-hidden
                      className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft font-mono text-xs font-bold text-brand-strong"
                    >
                      {repoMonogram(activeGroup[0].project)}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="truncate text-base font-semibold tracking-tight text-foreground" title={activeGroup[0].project}>
                          {activeGroup[0].project}
                        </h2>
                        <Badge tone="gray" size="xs" className="font-mono">
                          {activeGroup[0].host || '旧版快照'}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span>当前默认</span>
                        <code className="rounded bg-muted px-1.5 py-px font-mono text-[11px] text-foreground">
                          {refLabel(activeGroup[0])}
                        </code>
                        <span>·</span>
                        <span className="truncate font-mono text-[11px]" title={activeGroup[0].path}>
                          {activeGroup[0].path}
                        </span>
                        <CopyPath path={activeGroup[0].path} />
                      </div>
                    </div>
                  </div>

                  {!readOnly && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        disabled={busy}
                        aria-expanded={switching === activeGroup[0].id}
                        onClick={() => setSwitching(switching === activeGroup[0].id ? '' : activeGroup[0].id)}
                      >
                        {activeGroup[0].host ? '切换分支' : '补充地址'}
                        <ChevronDown
                          className={`size-3.5 transition-transform duration-200 ${switching === activeGroup[0].id ? 'rotate-180' : ''}`}
                          aria-hidden
                        />
                      </Button>
                      {activeGroup[0].host && (
                        <Button size="sm" disabled={busy} onClick={() => action.mutate({ kind: 'sync', item: activeGroup[0], body: {} })}>
                          <RefreshCw className="size-3.5" aria-hidden />
                          更新版本
                        </Button>
                      )}
                      <Button size="sm" disabled={busy} onClick={() => applySnapshot(activeGroup[0], activeGroup, 'code')}>
                        源码问答
                      </Button>
                      {activeGroup[0].method === 'git' && (
                        <Button size="sm" disabled={busy} onClick={() => applySnapshot(activeGroup[0], activeGroup, 'impact')}>
                          变更分析
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy}
                        onClick={() => applySnapshot(activeGroup[0], activeGroup, 'diagnose')}
                      >
                        用于分析
                      </Button>
                    </div>
                  )}
                </div>

                {/* 内联切换分支抽屉 */}
                <Collapse open={switching === activeGroup[0].id} lazy>
                  <SwitchBranch
                    item={activeGroup[0]}
                    disabled={busy}
                    onSwitch={(body) => action.mutate({ kind: 'sync', item: activeGroup[0], body })}
                  />
                </Collapse>

                {/* 结构化快照列表 */}
                <section aria-label="本地快照列表" className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
                  <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.1fr)_auto_auto] items-center gap-3 border-b border-border bg-muted/35 px-4 py-2 text-[11px] font-semibold text-muted-foreground md:grid">
                    <span>分支 / 标签</span>
                    <span>方式与版本</span>
                    <span>占用与时间</span>
                    <span className="w-24">状态</span>
                    <span className="w-36 text-right">操作</span>
                  </div>
                  <ul className="divide-y divide-border">
                    {activeGroup.map((snap) => {
                      const running = Boolean(snap.active)
                      const inDraft = inDraftPaths(snap)
                      const replaceMode = activeGroup.some((i) => draft.code.includes(i.path) && i.path !== snap.path)
                      return (
                        <li
                          key={snap.id}
                          className={`grid grid-cols-1 items-center gap-2.5 px-4 py-3 text-xs transition-colors hover:bg-accent/30 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.1fr)_auto_auto] md:gap-3 ${
                            snap.current ? 'bg-brand-soft/25' : ''
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <GitBranch
                              className={`size-3.5 shrink-0 ${snap.current ? 'text-brand-strong' : 'text-muted-foreground'}`}
                              aria-hidden
                            />
                            <span className="truncate font-mono font-semibold text-foreground" title={refLabel(snap)}>
                              {refLabel(snap)}
                            </span>
                            {snap.current && (
                              <Badge tone="blue" size="xs">
                                当前
                              </Badge>
                            )}
                          </div>

                          <div className="font-mono text-muted-foreground" title={snap.path}>
                            {snap.method === 'zip' ? 'ZIP' : 'Git'} · {snap.version.slice(0, 8)}
                          </div>

                          <div className="tabular-nums text-muted-foreground">
                            <span>{formatBytes(snap.size)}</span>
                            <span className="mx-1.5" aria-hidden>
                              ·
                            </span>
                            <time dateTime={new Date(snap.updated_at * 1000).toISOString()}>
                              {formatDayTime(new Date(snap.updated_at * 1000).toISOString())}
                            </time>
                          </div>

                          <div className="flex items-center md:w-24">
                            {running ? (
                              <Badge tone="amber" size="xs" dot>
                                分析运行中
                              </Badge>
                            ) : snap.sessions > 0 ? (
                              <Badge tone="green" size="xs" title={snap.session_titles?.join('、') || undefined}>
                                {snap.sessions} 项引用
                              </Badge>
                            ) : inDraft ? (
                              <Badge tone="blue" size="xs">
                                草稿已选
                              </Badge>
                            ) : snap.current ? (
                              <Badge tone="gray" size="xs">
                                默认
                              </Badge>
                            ) : (
                              <Badge tone="amber" size="xs">
                                可清理
                              </Badge>
                            )}
                          </div>

                          <div className="flex items-center gap-1 md:w-36 md:justify-end">
                            <CopyPath path={snap.path} />
                            {!readOnly && (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                title={
                                  running
                                    ? '有分析会话正在运行，暂不可清理'
                                    : snap.sessions > 0
                                      ? '强制清理快照（被项目或会话引用）'
                                      : inDraft
                                        ? '清理快照（同时从新建草稿移出）'
                                        : '清理快照'
                                }
                                aria-label={'清理快照 ' + snap.version}
                                disabled={busy || running}
                                onClick={() => void requestClean([snap], false)}
                              >
                                <Trash2 className="size-3.5 text-muted-foreground" />
                              </Button>
                            )}
                            {!readOnly && (
                              <Button
                                size="xs"
                                variant={snap.current ? 'primary' : 'secondary'}
                                disabled={busy}
                                onClick={() => applySnapshot(snap, activeGroup)}
                              >
                                {replaceMode ? '替换为此版' : '用于分析'}
                              </Button>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>

                <p className="text-xs leading-5 text-muted-foreground">
                  切换分支或更新版本会保留原快照；选择「用于分析」将版本带入新建分析，已有会话的源码保持不变。
                </p>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">从左侧选择一个本地仓库查看快照</div>
            )}
          </main>
        </div>
      )}

      <Presence>
        {importOpen && (
          <ImportRepositoryModal
            busy={busy}
            error={action.error}
            onSubmitUrl={(url) => action.mutate({ kind: 'import', url })}
            onClose={() => {
              if (!busy) setImportOpen(false)
            }}
          />
        )}
      </Presence>
    </div>
  )
}
