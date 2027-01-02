import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlert, CircleCheck, Download, FolderGit2, FolderOpen, History, Plus, Upload, X } from 'lucide-react'
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { api } from '../lib/api'
import { LOG_UPLOAD_ACCEPT, LOG_UPLOAD_MAX_BYTES } from '../lib/attachments'
import { baseName, distinctNames } from '../lib/format'
import { hasEmbeddedCredentials, selectSnapshot, snapshotLabel } from '../lib/repositories'
import { isComposingEvent } from '../lib/shortcuts'
import type { FsGlob } from '../lib/types'
import { useToast } from './Feedback'
import { FileBrowser } from './FileBrowser'
import { Presence } from './Presence'
import { RepositoryPanel } from './RepositoryPanel'
import { Button, Collapse, Spinner } from './ui'

function parentOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : path
}

/** 多行粘贴：去掉空行和包裹路径的引号（终端「复制路径」常带引号） */
export function splitPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(['"])(.*)\1$/, '$2'))
    .filter(Boolean)
}

export interface SourceValidity {
  invalid: number
  checking: number
  repositoryIssue?: string
}

function isRepository(path: string) {
  return path.includes('://') || /^git@/i.test(path)
}

type PathStatus = { state: 'checking' } | { state: 'ok'; matched: number } | { state: 'error'; message: string }

function statusOf(isLog: boolean, data: FsGlob | undefined, error: unknown, pending: boolean): PathStatus {
  if (pending) return { state: 'checking' }
  if (error) return { state: 'error', message: error instanceof Error ? error.message : String(error) }
  if (!data) return { state: 'checking' }
  if (isLog && data.files.length === 0) {
    return { state: 'error', message: '这是一个目录：请选择其中的日志文件，或写成 目录/*.log' }
  }
  if (!isLog && data.files.length > 0) return { state: 'error', message: '这是一个文件：请填写源码所在的目录' }
  return { state: 'ok', matched: data.files.length }
}

const INPUT_ICON_BUTTON =
  'flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'

export function SourcePicker({
  kind,
  values,
  onChange,
  onValidity,
  recent = [],
  required = false,
}: {
  kind: 'log' | 'code'
  values: string[]
  onChange: (next: string[]) => void
  onValidity?: (validity: SourceValidity) => void
  /** 之前会话里用过的路径，点一下就加进来 */
  recent?: string[]
  required?: boolean
}) {
  const [browsing, setBrowsing] = useState(false)
  const [managing, setManaging] = useState(false)
  const client = useQueryClient()
  const [activeUploads, setActiveUploads] = useState(0)
  const uploading = activeUploads > 0
  const [importError, setImportError] = useState<string | null>(null)
  const [fetching, setFetching] = useState(false)
  const [repositories, setRepositories] = useState(new Map<string, { url: string; method: 'git' | 'zip' }>())
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const valuesRef = useRef(values)
  valuesRef.current = values
  const toast = useToast()
  const suggestions = recent.filter((path) => !values.includes(path)).slice(0, 3)
  const suggestionNames = distinctNames(suggestions)
  const [typed, setTyped] = useState('')
  const isLog = kind === 'log'
  const catalog = useQuery({
    queryKey: ['repositories'],
    queryFn: api.repositories,
    enabled: !isLog && values.some((p) => !repositories.has(p) && /-(git|zip)-[0-9a-f]{12}$/.test(p)),
  })
  const remote = !isLog && isRepository(typed.trim())
  const repositoryIssue = fetching ? '正在拉取源码…' : remote ? '请先拉取仓库或清空地址' : undefined
  const label = isLog ? '日志文件' : '源码目录'
  const inputId = `${kind}-path-input`

  // 添加时就去服务端确认路径存在，而不是等点「开始分析」才报错
  const checks = useQueries({
    queries: values.map((path) => ({
      queryKey: ['fs-glob', path],
      queryFn: () => api.fsGlob(path),
      retry: false,
      staleTime: 30_000,
    })),
  })
  const statuses = values.map((_, i) => statusOf(isLog, checks[i]?.data, checks[i]?.error, !!checks[i]?.isPending))
  const invalid = statuses.filter((s) => s.state === 'error').length
  const checking = statuses.filter((s) => s.state === 'checking').length

  useEffect(() => {
    onValidity?.({ invalid, checking, repositoryIssue })
  }, [invalid, checking, repositoryIssue]) // eslint-disable-line react-hooks/exhaustive-deps

  function add(paths: string[]) {
    const cleaned = paths.map((p) => p.trim()).filter(Boolean)
    if (!cleaned.length) return
    const next = [...new Set([...valuesRef.current, ...cleaned])]
    valuesRef.current = next
    onChange(next)
    setImportError(null)
  }

  async function uploadFiles(list: FileList | File[]) {
    if (!isLog) return
    const incoming = Array.from(list)
    if (incoming.length === 0) return
    setImportError(null)
    setActiveUploads((n) => n + 1)
    const added: string[] = []
    const errors: string[] = []
    let archives = 0
    let skippedBin = 0
    try {
      for (const file of incoming) {
        if (file.size === 0) {
          errors.push(`「${file.name}」是空文件`)
          continue
        }
        if (file.size > LOG_UPLOAD_MAX_BYTES) {
          errors.push(`「${file.name}」超过 ${LOG_UPLOAD_MAX_BYTES / (1024 * 1024)} MB 上限`)
          continue
        }
        try {
          const res = await api.uploadLog(file)
          added.push(...res.files)
          if (res.archive) archives += 1
          skippedBin += res.skipped_binary
        } catch (err) {
          errors.push(err instanceof Error ? err.message : `上传「${file.name}」失败`)
        }
      }
      if (added.length > 0) {
        add(added)
        const skipNote = skippedBin > 0 ? `（跳过 ${skippedBin} 个二进制文件）` : ''
        toast(archives > 0 ? `已安全解压并添加 ${added.length} 个日志文件${skipNote}` : `已上传并添加 ${added.length} 个日志文件`)
      }
      if (errors.length > 0) setImportError(errors.join('；'))
    } finally {
      setActiveUploads((n) => Math.max(0, n - 1))
    }
  }

  async function fetchRepository() {
    const url = typed.trim()
    if (fetching) return
    if (hasEmbeddedCredentials(url)) {
      setImportError('请移除仓库地址中的凭据和查询参数，在运行 log-agent 的机器上配置 Git 凭据。')
      return
    }
    setFetching(true)
    setImportError(null)
    try {
      const { path, method } = await api.importRepository(url)
      void client.invalidateQueries({ queryKey: ['repositories'] })
      setRepositories((previous) => new Map(previous).set(path, { url, method }))
      add([path])
      setTyped('')
      if (method === 'zip') toast('Git 未能拉取，已添加 ZIP 快照，无提交历史。', 'info')
      else toast('已用 Git 拉取并添加源码')
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '拉取仓库失败')
    } finally {
      setFetching(false)
    }
  }

  function hasFiles(event: DragEvent) {
    return Array.from(event.dataTransfer.types).includes('Files')
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (!isLog || !hasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    if (!dragging) setDragging(true)
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    if (!isLog || !hasFiles(event)) return
    event.preventDefault()
    setDragging(false)
    void uploadFiles(event.dataTransfer.files)
  }

  function commitTyped() {
    if (remote) {
      void fetchRepository()
    } else if (typed.trim()) {
      add([typed])
      setTyped('')
    }
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || isComposingEvent(event)) return
    event.preventDefault()
    commitTyped()
  }

  const last = values.at(-1)

  return (
    <div className="min-w-0">
      {/* 日志的标题和「任选其一」由外层 LogSourcePicker 统一给出 */}
      {!isLog && (
        <div className="mb-1.5 flex items-center gap-2">
          <label htmlFor={inputId} className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
            <FolderGit2 className="size-3.5 text-muted-foreground" aria-hidden />
            {label}
          </label>
          <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">{required ? '必选' : '可选'}</span>
          <Button
            className="ml-auto text-brand-strong"
            size="xs"
            variant="ghost"
            aria-expanded={managing}
            disabled={remote || fetching}
            onClick={() => setManaging(!managing)}
          >
            {managing ? '收起仓库' : '仓库管理'}
          </Button>
        </div>
      )}

      {values.length > 0 && (
        <ul className="mb-2 space-y-1.5">
          {values.map((value, i) => {
            const status = statuses[i]
            const bad = status.state === 'error'
            const saved = !isLog && catalog.data?.items.find((i) => i.path === value)
            const repo = repositories.get(value) ?? (saved && { url: snapshotLabel(saved), method: saved.method })
            return (
              <li key={value}>
                <div
                  title={value}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 ${
                    bad ? 'border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10' : 'border-border bg-background'
                  }`}
                >
                  {status.state === 'checking' ? (
                    <Spinner className="shrink-0" />
                  ) : bad ? (
                    <CircleAlert className="size-3.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden />
                  ) : (
                    <CircleCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                    <span className="text-foreground">{repo ? repo.url : baseName(value) || value}</span>
                    {!repo && <span className="ml-1.5 text-muted-foreground">{parentOf(value)}</span>}
                  </span>
                  {repo ? (
                    <span className="shrink-0 text-xs text-muted-foreground">{repo.method === 'zip' ? 'ZIP · 无历史' : 'Git'}</span>
                  ) : (
                    status.state === 'ok' && (
                      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                        {isLog ? (status.matched > 1 ? `匹配 ${status.matched} 个文件` : '1 个文件') : '目录'}
                      </span>
                    )
                  )}
                  <span className="sr-only">{bad ? `，有问题：${status.message}` : status.state === 'checking' ? '，正在检查' : ''}</span>
                  <button
                    type="button"
                    disabled={fetching}
                    onClick={() => onChange(values.filter((v) => v !== value))}
                    aria-label={`移除 ${value}`}
                    className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                {bad && (
                  <p role="alert" className="mt-1 break-all pl-1 text-xs text-red-700 dark:text-red-300">
                    {status.message}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <div className="relative" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
        {isLog && (
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={LOG_UPLOAD_ACCEPT}
            tabIndex={-1}
            aria-hidden
            className="sr-only"
            onChange={(e) => {
              if (e.target.files) void uploadFiles(e.target.files)
              e.target.value = ''
            }}
          />
        )}
        <input
          id={inputId}
          value={typed}
          disabled={fetching}
          onChange={(e) => {
            setTyped(e.target.value)
            setImportError(null)
          }}
          onKeyDown={onKey}
          onBlur={remote ? undefined : commitTyped}
          onPaste={(e) => {
            // 一次粘贴多行路径（比如从终端 ls 的输出复制）时逐行添加，而不是挤成一个路径
            const lines = splitPaths(e.clipboardData.getData('text'))
            if (!isLog && lines.some(isRepository)) {
              if (lines.length === 1) return
              e.preventDefault()
              setImportError('远程仓库请逐个粘贴并拉取。')
              return
            }
            if (lines.length < 2) return
            e.preventDefault()
            add(lines)
          }}
          spellCheck={false}
          aria-label={isLog ? '输入日志路径' : '输入源码目录路径或仓库地址'}
          placeholder={isLog ? '~/logs/app.log、*.log 或拖入 .zip' : '本地目录、GitHub / GitLab 仓库或 GitHub PR 地址'}
          className={`h-9 w-full rounded-lg border bg-background pl-3 font-mono text-[13px] outline-none placeholder:font-sans placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40 ${
            isLog || remote ? 'pr-[5.5rem]' : 'pr-16'
          } ${dragging ? 'border-primary ring-2 ring-ring/30' : 'border-input'}`}
        />
        <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
          {isLog && (
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInput.current?.click()}
              aria-label="上传日志或压缩包"
              title="上传本地日志文件或 .zip / .tar.gz 压缩包"
              className={INPUT_ICON_BUTTON}
            >
              {uploading ? <Spinner className="size-3.5" /> : <Upload className="size-4" />}
            </button>
          )}
          {remote ? (
            <Button variant="primary" size="xs" onClick={commitTyped} disabled={fetching}>
              {fetching ? <Spinner /> : <Download className="size-3.5" aria-hidden />}
              {fetching ? '拉取中' : '拉取'}
            </Button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setBrowsing(true)}
                aria-label={isLog ? '浏览文件' : '浏览目录'}
                title={isLog ? '浏览本机文件' : '浏览本机目录'}
                className={INPUT_ICON_BUTTON}
              >
                <FolderOpen className="size-4" />
              </button>
              <button
                type="button"
                onClick={commitTyped}
                disabled={!typed.trim()}
                aria-label={`添加${label}`}
                className={INPUT_ICON_BUTTON}
              >
                <Plus className="size-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {importError && (
        <p role="alert" className="mt-1.5 text-xs text-red-700 dark:text-red-300">
          {importError}
        </p>
      )}

      <Collapse open={!isLog && managing && !remote} lazy>
        <div className="mt-2 max-h-96 overflow-y-auto rounded-xl border border-border bg-muted/30 p-3">
          <RepositoryPanel
            compact
            selected={values}
            onUse={(item, group) => {
              const url = snapshotLabel(item)
              setRepositories((previous) => new Map(previous).set(item.path, { url, method: item.method }))
              onChange(selectSnapshot(values, item, group))
              setManaging(false)
            }}
          />
        </div>
      </Collapse>
      {remote ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {fetching ? '正在拉取源码，Git 不可用时会尝试下载公开 ZIP…' : '支持 HTTPS / SSH，可在地址末尾加 #分支或标签。请勿粘贴令牌。'}
        </p>
      ) : suggestions.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <History className="size-3" aria-hidden />
            最近使用
          </span>
          {suggestions.map((path, i) => (
            <button
              key={path}
              type="button"
              onClick={() => add([path])}
              title={`添加 ${path}`}
              className="max-w-full truncate rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs text-foreground/80 transition-colors hover:border-primary/40 hover:bg-brand-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {suggestionNames[i]}
            </button>
          ))}
        </div>
      ) : (
        values.length === 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            {isLog
              ? '支持本机路径、通配符、直接上传或拖入 .log / .gz / .zip / .tar.gz'
              : required
                ? '可添加多个目录或仓库，跨项目提问'
                : '提供后 agent 会结合代码定位根因'}
          </p>
        )
      )}

      <Presence>
        {browsing && (
          <FileBrowser
            mode={isLog ? 'file' : 'dir'}
            title={isLog ? '选择日志文件' : '选择源码目录'}
            initialPath={last ? (isLog ? parentOf(last) : last) : undefined}
            onClose={() => setBrowsing(false)}
            onConfirm={(paths) => {
              add(paths)
              setBrowsing(false)
            }}
          />
        )}
      </Presence>
    </div>
  )
}
