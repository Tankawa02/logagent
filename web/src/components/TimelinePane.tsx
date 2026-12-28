import { useQuery } from '@tanstack/react-query'
import { BarChart3, MessageSquarePlus, PlugZap, SlidersHorizontal, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api, scopeKey, type Scope } from '../lib/api'
import { baseName, formatRange, formatWidth, stampParts } from '../lib/format'
import { bucketAt } from '../lib/time-jump'
import type { Bucket, SourceTarget, Timeline } from '../lib/types'
import { Select } from './Select'
import { TimelineChart } from './Timeline'
import { Badge, Button, Empty, ErrorBox, Spinner } from './ui'

const BUCKET_CHOICES = [60, 120, 240]

export function spikeQuestion(bucket: Bucket, data: Timeline): string {
  const range = formatRange(bucket.start, bucket.end, data.time_only)
  const top = bucket.top[0]
  const where = top ? `，主要是「${top.signature}」（${top.count} 次，首次出现在 ${baseName(top.source)}:${top.line}）` : ''
  const others =
    bucket.top.length > 1
      ? `，另有 ${bucket.top
          .slice(1)
          .map((t) => `「${t.signature}」×${t.count}`)
          .join('、')}`
      : ''
  return (
    `请分析 ${range}（${data.timezone}）这段时间的错误尖峰：共 ${bucket.error} 条 ERROR/FATAL${where}${others}。` +
    '这波错误的直接原因和根因是什么？与之前的结论是否一致？'
  )
}

/** 错误最多的那一格；整段日志都没有错误时不默认选中 */
export function peakBucket(data: Timeline): number | null {
  let best: number | null = null
  data.buckets.forEach((b, i) => {
    if (b.error > 0 && (best === null || b.error > data.buckets[best].error)) best = i
  })
  return best
}

export function TimelinePane({
  scope,
  canAsk,
  hasMcp = false,
  at,
  onOpen,
  onAsk,
  onEditSources,
}: {
  scope: Scope
  canAsk: boolean
  hasMcp?: boolean
  at?: string
  onOpen: (target: SourceTarget) => void
  onAsk: (question: string) => void
  onEditSources?: () => void
}) {
  const [buckets, setBuckets] = useState(120)
  /** undefined：还没手动选过，跟随回答里点的时间点或错误最多的时段；null：用户关掉了详情 */
  const [picked, setPicked] = useState<number | null | undefined>(undefined)
  const [pickedFor, setPickedFor] = useState(at)
  if (pickedFor !== at) {
    setPickedFor(at)
    setPicked(undefined)
  }
  const timeline = useQuery({
    queryKey: [...scopeKey(scope), 'timeline', buckets],
    queryFn: () => api.timeline(scope, buckets),
    staleTime: 60_000,
  })
  const data = timeline.data
  const focused = useMemo(() => (data && at ? bucketAt(data.buckets, at) : null), [data, at])
  const selected = picked !== undefined ? picked : (focused ?? (data ? peakBucket(data) : null))
  const setSelected = setPicked
  const bucket = selected !== null ? data?.buckets[selected] : undefined
  const noFiles = Boolean(data && data.files.length === 0)
  const hasBuckets = Boolean(data && data.buckets.length > 0)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        {data && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {data.bucket_seconds > 0 ? `每格 ${formatWidth(data.bucket_seconds)} · ` : ''}时区 {data.timezone}
          </span>
        )}
        {timeline.isFetching && <Spinner />}
        {!noFiles && (
          <div className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            <label htmlFor="timeline-buckets">精度</label>
            <Select
              id="timeline-buckets"
              size="sm"
              align="right"
              value={String(buckets)}
              onChange={(v) => {
                setBuckets(Number(v))
                setSelected(null)
              }}
              options={BUCKET_CHOICES.map((n) => ({ value: String(n), label: `约 ${n} 格` }))}
            />
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {timeline.error && (
          <div className="p-4">
            <ErrorBox error={timeline.error} />
          </div>
        )}
        {timeline.isLoading && <Empty>正在扫描日志…（大文件首次扫描需要一点时间，之后会缓存）</Empty>}
        {data && noFiles && (
          <div className="mx-auto flex max-w-sm flex-col items-center px-6 py-12 text-center">
            <span className="flex size-10 items-center justify-center rounded-xl bg-brand-soft text-brand-strong">
              {hasMcp ? <PlugZap className="size-5" aria-hidden /> : <BarChart3 className="size-5" aria-hidden />}
            </span>
            <p className="mt-3 text-sm font-medium text-foreground">
              {hasMcp ? '当前为纯 MCP 会话，暂无本地时间线' : '当前会话尚未关联日志文件'}
            </p>
            <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
              {hasMcp
                ? '添加本地日志，或当 MCP 工具返回大段远程日志并自动暂存到本地后，这里会自动绘制错误时间线与尖峰分布。'
                : '添加或上传日志文件后，这里会自动识别时间戳并绘制错误时间线。'}
            </p>
            {onEditSources && (
              <Button variant="secondary" size="sm" className="mt-4" onClick={onEditSources}>
                <SlidersHorizontal className="size-3.5" aria-hidden />
                调整来源
              </Button>
            )}
          </div>
        )}
        {data && !noFiles && (
          <>
            {!!data.spikes.length && (
              <div className="flex flex-wrap items-center gap-1 px-4 pt-3">
                <span className="text-xs text-zinc-500">错误尖峰：</span>
                {data.spikes.slice(0, 8).map((i) => {
                  const b = data.buckets[i]
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setSelected(i)}
                      className={`rounded-md px-1.5 py-0.5 text-xs ring-1 ring-inset transition-colors ${
                        selected === i
                          ? 'bg-red-600 text-white ring-red-600'
                          : 'bg-red-50 text-red-700 ring-red-200 hover:bg-red-100 dark:bg-red-950/50 dark:text-red-300 dark:ring-red-900'
                      }`}
                    >
                      {stampParts(b.start).time} · {b.error}
                    </button>
                  )
                })}
              </div>
            )}
            <TimelineChart data={data} selected={selected} onSelect={setSelected} />
            {data.files.some((f) => f.error) && (
              <div className="space-y-2 px-4 pb-3">
                {data.files
                  .filter((f) => f.error)
                  .map((f) => (
                    <ErrorBox key={f.source} error={`${f.name}：${f.error}`} />
                  ))}
              </div>
            )}
            {bucket && (
              <BucketDetail
                bucket={bucket}
                data={data}
                canAsk={canAsk}
                onOpen={onOpen}
                onAsk={() => onAsk(spikeQuestion(bucket, data))}
                onClose={() => setSelected(null)}
              />
            )}
            {!bucket && hasBuckets && (
              <p className="px-4 py-3 text-xs text-muted-foreground">点击柱子查看该时段的错误分布，并可直接跳到原文或针对该时段追问。</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function BucketDetail({
  bucket,
  data,
  canAsk,
  onOpen,
  onAsk,
  onClose,
}: {
  bucket: Bucket
  data: Timeline
  canAsk: boolean
  onOpen: (target: SourceTarget) => void
  onAsk: () => void
  onClose: () => void
}) {
  const firstError = bucket.first_error[0]
  const first = bucket.first[0]
  return (
    <div className="space-y-3 border-t border-border px-4 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium tabular-nums">{formatRange(bucket.start, bucket.end, data.time_only)}</span>
        {bucket.spike && (
          <Badge dot tone="red">
            错误尖峰
          </Badge>
        )}
        <span className="text-xs tabular-nums text-muted-foreground">
          ERROR {bucket.error} · WARN {bucket.warn} · 共 {bucket.total}
        </span>
        <Button variant="ghost" size="icon-sm" className="ml-auto text-muted-foreground" onClick={onClose} aria-label="关闭时段详情">
          <X className="h-4 w-4" />
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {firstError ? (
          <Button onClick={() => onOpen({ source: firstError.source, start: firstError.line, end: firstError.line })}>
            跳到第一条错误
          </Button>
        ) : (
          first && <Button onClick={() => onOpen({ source: first.source, start: first.line, end: first.line })}>跳到该时段日志</Button>
        )}
        {canAsk && bucket.error > 0 && (
          <Button variant="primary" onClick={onAsk}>
            <MessageSquarePlus className="h-4 w-4" aria-hidden />
            追问这个时段
          </Button>
        )}
      </div>
      {bucket.top.length > 0 && (
        <ul className="space-y-1">
          {bucket.top.map((t) => (
            <li key={t.signature} className="flex items-center gap-2 text-xs">
              <span className="w-10 shrink-0 text-right font-semibold tabular-nums text-red-600 dark:text-red-400">×{t.count}</span>
              <button
                type="button"
                onClick={() => onOpen({ source: t.source, start: t.line, end: t.line })}
                className="min-w-0 flex-1 truncate text-left font-mono text-foreground/85 hover:text-brand-strong hover:underline"
                title="查看首次出现的原文"
              >
                {t.signature}
              </button>
              <span className="shrink-0 font-mono text-zinc-400">
                {baseName(t.source)}:{t.line}
              </span>
            </li>
          ))}
        </ul>
      )}
      {bucket.error === 0 && <p className="text-xs text-zinc-500">该时段没有 ERROR / FATAL 日志。</p>}
    </div>
  )
}
