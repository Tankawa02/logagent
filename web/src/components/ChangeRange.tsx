import { useQuery } from '@tanstack/react-query'
import { ArrowRightLeft, GitCompare, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { rangeLabel } from '../lib/tasks'
import { RevisionPicker } from './RevisionPicker'
import type { Comparison, ComparisonInput } from '../lib/types'
import { Button, inputClass, Spinner } from './ui'

export function useChangeRange(path: string, range: ComparisonInput) {
  const key = JSON.stringify([path, range.base, range.head, range.merge_base])
  const [stable, setStable] = useState(key)
  useEffect(() => {
    const timeout = setTimeout(() => setStable(key), 350)
    return () => clearTimeout(timeout)
  }, [key])
  const refs = useQuery({
    queryKey: ['revisions', path],
    queryFn: ({ signal }) => api.revisions(path, signal),
    enabled: !!path,
    retry: false,
    staleTime: 30_000,
  })
  const snapshot = refs.data?.snapshot_id
  const branches = useQuery({
    queryKey: ['remote-branches', snapshot],
    queryFn: () => api.repositoryBranches(snapshot!),
    enabled: !!snapshot,
    retry: false,
    staleTime: 30_000,
  })
  // 选择远端分支才拉取历史。远端不可用时仍能对比已缓存的引用。
  const wantsRemote = !!snapshot && [range.base, range.head].some((ref) => ref.startsWith('origin/'))
  const fetchRemote = wantsRemote && !branches.error
  const ready = !!(path && range.base.trim() && range.head.trim() && stable === key && refs.data && !(wantsRemote && branches.isPending))
  const request = fetchRemote ? { ...range, fetch_remote: true } : range
  const preview = useQuery({
    queryKey: ['compare', path, request],
    queryFn: ({ signal }) => api.compare(path, request, signal),
    refetchOnWindowFocus: false,
    enabled: ready,
    retry: false,
    staleTime: 30_000,
  })
  const error = refs.error ?? preview.error
  return {
    refs: refs.data,
    branches: branches.data?.branches ?? [],
    loadingBranches: branches.isFetching,
    offline: !!branches.error,
    fetchingBranch: fetchRemote && preview.isFetching,
    comparison: ready && !error && !preview.isFetching ? preview.data : undefined,
    error: error?.message,
    refresh: () => {
      void refs.refetch()
      if (snapshot) void branches.refetch()
      if (ready) void preview.refetch()
    },
  }
}

export function ChangeStats({ value }: { value: Comparison }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-brand-soft px-3 py-2 text-xs text-brand-strong">
      <GitCompare aria-hidden className="size-4 shrink-0" />
      <span className="mr-auto break-all font-mono" title={value.base_sha + ' → ' + value.head_sha}>
        {rangeLabel(value)}
      </span>
      <span>
        目标新增 {value.commits} 个提交 · {value.files} 个文件
      </span>
      <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">+{value.additions}</span>
      <span className="font-mono tabular-nums text-red-700 dark:text-red-300">−{value.deletions}</span>
    </div>
  )
}

export function ChangeRange({
  path,
  paths,
  select,
  value,
  change,
  preview,
}: {
  path: string
  paths: string[]
  select: (p: string) => void
  value: ComparisonInput
  change: (v: ComparisonInput) => void
  preview: ReturnType<typeof useChangeRange>
}) {
  function input(side: 'base' | 'head') {
    return (
      <RevisionPicker
        id={'git-' + side}
        label={side === 'base' ? '基准版本' : '目标版本'}
        value={value[side]}
        onChange={(ref) => change({ ...value, [side]: ref })}
        revisions={preview.refs}
        branches={preview.branches}
        loading={preview.loadingBranches}
        offline={preview.offline}
      />
    )
  }
  return (
    <section aria-label="版本对比" className="space-y-3 border-t border-border px-4 py-4 sm:px-5">
      {paths.length > 1 && (
        <label className="block space-y-1 text-xs text-muted-foreground">
          本次对比的仓库
          <select className={inputClass('sm', 'block w-full')} value={path} onChange={(e) => select(e.target.value)}>
            {paths.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="grid grid-cols-[1fr_auto] items-end gap-2 sm:grid-cols-[1fr_auto_1fr_auto]">
        {input('base')}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="交换版本"
          title="交换版本"
          onClick={() => change({ ...value, base: value.head, head: value.base })}
        >
          <ArrowRightLeft className="size-4 rotate-90 sm:rotate-0" aria-hidden />
        </Button>
        {input('head')}
        <Button
          type="button"
          disabled={!path}
          variant="ghost"
          size="icon-sm"
          title="刷新版本"
          aria-label="刷新版本"
          onClick={preview.refresh}
        >
          <RefreshCw className="size-4" aria-hidden />
        </Button>
      </div>
      {preview.refs?.snapshot_id && (
        <p className="text-xs text-muted-foreground">
          {preview.offline ? '暂时无法获取远程分支，仍可对比本地已有版本。' : '选择远程分支时会拉取对应历史，当前快照保持不变。'}
        </p>
      )}
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={value.merge_base}
          onChange={(e) => change({ ...value, merge_base: e.target.checked })}
          className="accent-primary"
        />
        从共同祖先开始对比，适用于分支或 PR
      </label>
      <div role="status" className="text-xs text-muted-foreground">
        {!path ? (
          '选择包含 Git 历史的目录，默认对比最近一次提交。'
        ) : !value.base.trim() || !value.head.trim() ? (
          '请填写两个版本'
        ) : preview.error ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-red-700 dark:text-red-300">{preview.error}</span>
            {preview.refs && (value.base !== 'HEAD~1' || value.head !== 'HEAD' || value.merge_base) && (
              <button
                type="button"
                className="text-brand-strong underline underline-offset-2"
                onClick={() => change({ base: 'HEAD~1', head: 'HEAD', merge_base: false })}
              >
                恢复最近一次提交
              </button>
            )}
          </div>
        ) : preview.comparison ? (
          <ChangeStats value={preview.comparison} />
        ) : (
          <span className="inline-flex items-center gap-2">
            <Spinner />
            {preview.fetchingBranch ? '正在拉取对比分支…' : '正在核对版本…'}
          </span>
        )}
      </div>
    </section>
  )
}
