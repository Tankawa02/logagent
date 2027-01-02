import { useQuery } from '@tanstack/react-query'
import { ArrowRightLeft, GitCompare, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { rangeLabel } from '../lib/tasks'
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
  const ready = !!(path && range.base.trim() && range.head.trim() && stable === key && refs.data)
  const preview = useQuery({
    queryKey: ['compare', path, range],
    queryFn: ({ signal }) => api.compare(path, range, signal),
    enabled: ready,
    retry: false,
    staleTime: 30_000,
  })
  const error = refs.error ?? preview.error
  return {
    refs: refs.data,
    comparison: ready && !error && !preview.isFetching ? preview.data : undefined,
    error: error?.message,
    refresh: () => {
      void refs.refetch()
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
      <label className="min-w-0 flex-1 space-y-1 text-xs text-muted-foreground">
        <span>{side === 'base' ? '基准版本' : '目标版本'}</span>
        <input
          className={inputClass('sm', 'w-full font-mono')}
          list="git-revisions"
          id={'git-' + side}
          value={value[side]}
          placeholder="分支、标签或提交号"
          autoComplete="off"
          onChange={(e) => change({ ...value, [side]: e.target.value })}
        />
      </label>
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
      <div className="flex items-end gap-2">
        {input('base')}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="交换版本"
          title="交换版本"
          onClick={() => change({ ...value, base: value.head, head: value.base })}
        >
          <ArrowRightLeft className="size-4" aria-hidden />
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
      <datalist id="git-revisions">
        {[...new Set(['HEAD~1', 'HEAD', ...(preview.refs?.refs ?? [])])].map((r) => (
          <option key={r} value={r} />
        ))}
        {preview.refs?.commits.map((sha) => (
          <option key={sha} value={sha}>
            {sha.slice(0, 10)}
          </option>
        ))}
      </datalist>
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
          <span className="text-red-700 dark:text-red-300">{preview.error}</span>
        ) : preview.comparison ? (
          <ChangeStats value={preview.comparison} />
        ) : (
          <span className="inline-flex items-center gap-2">
            <Spinner />
            正在核对版本…
          </span>
        )}
      </div>
    </section>
  )
}
