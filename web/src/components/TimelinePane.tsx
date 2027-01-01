import { useQuery } from '@tanstack/react-query'
import { BarChart3, MessageSquarePlus, PlugZap, SlidersHorizontal, X } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, scopeKey, type Scope } from '../lib/api'
import { baseName, formatRange, formatWidth, shortRange, shortStamp } from '../lib/format'
import { bucketAt } from '../lib/time-jump'
import type { Bucket, SourceTarget, Timeline } from '../lib/types'
import { Select } from './Select'
import { SegmentThumb } from './SegmentThumb'
import { spansDays, TimelineChart, type TimelineMode } from './Timeline'
import { Badge, Button, Empty, ErrorBox, Spinner } from './ui'

const BUCKET_CHOICES = [60, 120, 240]
const SPIKE_CHIPS = 8
/** 面板比这窄时默认用少一档的格子：柱子不会细成条形码，精度仍可手动调 */
const NARROW_PANE = 640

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
  remoteSource,
  at,
  onOpen,
  onAsk,
  onEditSources,
}: {
  scope: Scope
  canAsk: boolean
  /** 会话不靠日志文件时，日志是从哪查的 */
  remoteSource?: 'MCP' | 'Skill'
  at?: string
  onOpen: (target: SourceTarget) => void
  onAsk: (question: string) => void
  onEditSources?: () => void
}) {
  const root = useRef<HTMLDivElement>(null)
  /** 量到面板宽度之前是 null，先不请求，免得白取一次 */
  const [buckets, setBuckets] = useState<number | null>(null)
  useLayoutEffect(() => {
    setBuckets(root.current && root.current.clientWidth < NARROW_PANE ? 60 : 120)
  }, [])
  /** undefined：还没手动选过，跟随回答里点的时间点或错误最多的时段；null：用户关掉了详情 */
  const [picked, setPicked] = useState<number | null | undefined>(undefined)
  const [mode, setMode] = useState<TimelineMode>('all')
  const [pickedFor, setPickedFor] = useState(at)
  if (pickedFor !== at) {
    setPickedFor(at)
    setPicked(undefined)
  }
  const timeline = useQuery({
    queryKey: [...scopeKey(scope), 'timeline', buckets],
    queryFn: ({ signal }) => api.timeline(scope, buckets!, signal),
    enabled: buckets !== null,
    staleTime: 60_000,
  })
  const data = timeline.data
  const focused = useMemo(() => (data && at ? bucketAt(data.buckets, at) : null), [data, at])
  const rawSelected = picked !== undefined ? picked : (focused ?? (data ? peakBucket(data) : null))
  const selected = rawSelected !== null && data && rawSelected >= 0 && rawSelected < data.buckets.length ? rawSelected : null
  const setSelected = setPicked
  const bucket = selected !== null ? data?.buckets[selected] : undefined
  const multiDay = useMemo(() => (data ? spansDays(data) : false), [data])
  const noFiles = Boolean(data && data.files.length === 0)
  const hasBuckets = Boolean(data && data.buckets.length > 0)
  const closeDetail = useCallback(() => setPicked(null), [])
  const askBucket = useCallback(() => {
    if (bucket && data) onAsk(spikeQuestion(bucket, data))
  }, [bucket, data, onAsk])

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        {data && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {data.bucket_seconds > 0 ? `每格 ${formatWidth(data.bucket_seconds)} · ` : ''}时区 {data.timezone}
          </span>
        )}
        {timeline.isFetching && <Spinner />}
        {!noFiles && (
          <div className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            {hasBuckets && (
              <div role="group" aria-label="时间线显示模式" className="relative mr-1.5 inline-flex rounded-lg bg-muted p-0.5">
                <SegmentThumb active={mode} />
                {(['all', 'errors'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    data-segment={value}
                    aria-pressed={mode === value}
                    onClick={() => setMode(value)}
                    className={`relative rounded-md px-2 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      mode === value ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {value === 'all' ? '全部日志' : '只看错误'}
                  </button>
                ))}
              </div>
            )}
            <label htmlFor="timeline-buckets">精度</label>
            <Select
              id="timeline-buckets"
              size="sm"
              align="right"
              value={String(buckets ?? 120)}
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
              {remoteSource ? <PlugZap className="size-5" aria-hidden /> : <BarChart3 className="size-5" aria-hidden />}
            </span>
            <p className="mt-3 text-sm font-medium text-foreground">
              {remoteSource ? `日志通过 ${remoteSource} 查询，暂无本地时间线` : '当前会话尚未关联日志文件'}
            </p>
            <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
              {remoteSource
                ? '查询结果自动保存到本地后，这里会绘制错误时间线与尖峰分布；也可以直接添加日志文件。'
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
            <TimelineInteractiveSection
              key={buckets ?? 120}
              data={data}
              mode={mode}
              multiDay={multiDay}
              selected={selected}
              onSelect={setSelected}
            />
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
                multiDay={multiDay}
                canAsk={canAsk}
                onOpen={onOpen}
                onAsk={askBucket}
                onClose={closeDetail}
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

/** 悬停态局限在尖峰标签与柱状图内部，鼠标滑过柱子时不触发头部和 BucketDetail 重渲染 */
function TimelineInteractiveSection({
  data,
  mode,
  multiDay,
  selected,
  onSelect,
}: {
  data: Timeline
  mode: TimelineMode
  multiDay: boolean
  selected: number | null
  onSelect: (index: number) => void
}) {
  const [hover, setHover] = useState<number | null>(null)
  return (
    <>
      {!!data.spikes.length && (
        <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3">
          <span className="micro-label mr-0.5">错误尖峰</span>
          {data.spikes.slice(0, SPIKE_CHIPS).map((i) => {
            const b = data.buckets[i]
            if (!b) return null
            return (
              <button
                key={i}
                type="button"
                aria-pressed={selected === i}
                aria-label={`${formatRange(b.start, b.end, data.time_only)}，${b.error} 条错误`}
                onClick={() => onSelect(i)}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                className={`num inline-flex h-6 items-center gap-1.5 rounded-md border px-1.5 text-[11px] transition-[background-color,box-shadow,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected === i
                    ? 'border-rose-500/40 bg-rose-500/20 text-rose-800 ring-1 ring-rose-400/60 dark:bg-rose-500/25 dark:text-rose-200'
                    : 'border-rose-500/25 bg-rose-500/8 text-rose-700 hover:bg-rose-500/15 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/20'
                }`}
              >
                {shortStamp(b.start, data.bucket_seconds, multiDay)}
                <span className="opacity-70">×{b.error}</span>
              </button>
            )
          })}
          {data.spikes.length > SPIKE_CHIPS && (
            <span className="text-[11px] text-muted-foreground">还有 {data.spikes.length - SPIKE_CHIPS} 处，见图上标记</span>
          )}
        </div>
      )}
      <TimelineChart data={data} mode={mode} selected={selected} hover={hover} onHover={setHover} onSelect={onSelect} />
    </>
  )
}

const BucketDetail = memo(function BucketDetail({
  bucket,
  data,
  multiDay,
  canAsk,
  onOpen,
  onAsk,
  onClose,
}: {
  bucket: Bucket
  data: Timeline
  multiDay: boolean
  canAsk: boolean
  onOpen: (target: SourceTarget) => void
  onAsk: () => void
  onClose: () => void
}) {
  const firstError = bucket.first_error[0]
  const first = bucket.first[0]
  const jump = firstError ?? first
  const range = formatRange(bucket.start, bucket.end, data.time_only)
  return (
    <section
      aria-label="所选时段"
      className="@container mx-4 mb-4 animate-fade-in overflow-hidden rounded-xl border border-border/60 bg-card shadow-card"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border/60 bg-muted/40 py-1.5 pl-3 pr-1.5">
        <span className="num text-xs font-medium text-foreground" title={range}>
          {shortRange(bucket.start, bucket.end, data.bucket_seconds, multiDay)}
        </span>
        {bucket.spike && (
          <Badge dot tone="red">
            错误尖峰
          </Badge>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {jump && (
            <Button
              className="h-7 bg-transparent px-2.5 text-xs shadow-none"
              onClick={() => onOpen({ source: jump.source, start: jump.line, end: jump.line })}
            >
              {firstError ? '跳到第一条错误' : '跳到该时段日志'}
            </Button>
          )}
          {canAsk && bucket.error > 0 && (
            <Button
              variant="primary"
              className="h-7 px-2.5 text-xs transition-[background-color,box-shadow,scale] hover:shadow-lift"
              onClick={onAsk}
            >
              <MessageSquarePlus className="hidden size-3.5 @lg:block" aria-hidden />
              追问这个时段
            </Button>
          )}
          <Button variant="ghost" size="icon-xs" className="text-muted-foreground" onClick={onClose} aria-label="关闭时段详情">
            <X className="size-3.5" />
          </Button>
        </div>
      </header>
      <p className="flex items-center gap-4 border-b border-border/40 px-3 py-1.5 text-[11px] tabular-nums text-muted-foreground">
        <span className={bucket.error ? 'text-red-700 dark:text-red-300' : ''}>
          ERROR <span className="num">{bucket.error}</span>
        </span>
        <span className={bucket.warn ? 'text-amber-700 dark:text-amber-300' : ''}>
          WARN <span className="num">{bucket.warn}</span>
        </span>
        <span>
          共 <span className="num">{bucket.total}</span>
        </span>
      </p>
      {bucket.top.length > 0 && (
        <ul className="divide-y divide-border/40">
          {bucket.top.map((t) => (
            <li key={t.signature}>
              <button
                type="button"
                onClick={() => onOpen({ source: t.source, start: t.line, end: t.line })}
                title={`查看首次出现的原文\n${t.signature}`}
                className="group flex w-full items-center gap-3 px-3 py-1.5 text-left text-xs leading-5 transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="num w-9 shrink-0 text-right text-red-700 dark:text-red-300">×{t.count}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-foreground/85 group-hover:text-foreground">{t.signature}</span>
                <span className="num shrink-0 text-[11px] text-muted-foreground group-hover:text-brand-strong">
                  {baseName(t.source)}:{t.line}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {bucket.error === 0 && <p className="px-3 py-2.5 text-xs text-muted-foreground">该时段没有 ERROR / FATAL 日志。</p>}
    </section>
  )
})
