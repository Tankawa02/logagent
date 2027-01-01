import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { formatRange, shortRange, shortStamp, stampParts } from '../lib/format'
import type { Bucket, Timeline as TimelineData } from '../lib/types'
import { StatusDot } from './StatusDot'

/** 柱子区高度与时间轴高度（px） */
const PLOT = 116
const AXIS = 22
/** 顶上留一点空，尖峰的光帽不会贴着读数行 */
const HEADROOM = 8

export type TimelineMode = 'all' | 'errors'

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!ref.current) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

/** 日志是否跨天：只在同一天里、或日志本身没有日期时，时段不写日期 */
export function spansDays({ buckets, time_only }: TimelineData): boolean {
  if (!buckets.length || time_only) return false
  return stampParts(buckets[0].start).date !== stampParts(buckets[buckets.length - 1].start).date
}

/** 每格一根柱子，边缘落在整数像素上；缝隙约占三分之一，格子再多也不会糊成条形码 */
export function barLayout(index: number, slot: number): { left: number; width: number } {
  const width = Math.min(14, Math.max(1, Math.floor(slot * 0.68)))
  return { left: Math.round(index * slot + (slot - width) / 2), width }
}

export function TimelineChart({
  data,
  mode,
  selected,
  hover,
  onHover,
  onSelect,
}: {
  data: TimelineData
  mode: TimelineMode
  selected: number | null
  /** 指针所在的格子；由外面持有，悬停尖峰标签时图上同一格也会亮 */
  hover: number | null
  onHover: (index: number | null) => void
  onSelect: (index: number) => void
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [kbFocus, setKbFocus] = useState(false)
  const buckets = data.buckets
  const n = buckets.length

  const max = useMemo(() => {
    const values = buckets.map((b) => (mode === 'errors' ? b.error : b.total))
    return Math.max(1, ...values, mode === 'errors' ? data.threshold : 0)
  }, [buckets, mode, data.threshold])

  const spanDays = useMemo(() => spansDays(data), [data])

  const ticks = useMemo(() => {
    if (!n || !width) return []
    const count = Math.max(2, Math.min(8, Math.floor(width / 110)))
    const step = Math.max(1, Math.round((n - 1) / (count - 1)))
    const result: number[] = []
    for (let i = 0; i < n; i += step) result.push(i)
    return result
  }, [n, width])

  if (!n) {
    return (
      <p className="px-4 py-8 text-center text-sm text-muted-foreground">
        日志里没有识别到时间戳，无法绘制时间线。可以在 .log-agent.toml 里用 [[log_formats]] 定义格式。
      </p>
    )
  }

  const slot = width / n
  /** 标签半宽：首尾标签贴边时往里收，不被裁掉 */
  const tickInset = spanDays ? 36 : 26
  const readout = hover ?? (kbFocus ? selected : null)
  const announced = kbFocus && selected !== null ? buckets[selected] : null

  function indexAt(event: MouseEvent<HTMLElement>): number | null {
    if (width <= 0 || slot <= 0) return null
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left
    return Math.max(0, Math.min(n - 1, Math.floor(x / slot)))
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      setKbFocus(true)
      onHover(null)
      onSelect(event.key === 'Home' ? 0 : n - 1)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setKbFocus(true)
    onHover(null)
    const current = selected ?? (event.key === 'ArrowLeft' ? n : -1)
    onSelect(Math.max(0, Math.min(n - 1, current + (event.key === 'ArrowLeft' ? -1 : 1))))
  }

  return (
    <div className="px-4 pb-3 pt-2">
      <Readout data={data} bucket={readout !== null ? buckets[readout] : undefined} mode={mode} spanDays={spanDays} />

      <div className="sr-only" aria-live="polite">
        {announced
          ? `${formatRange(announced.start, announced.end, data.time_only)}，ERROR ${announced.error}，WARN ${announced.warn}，共 ${announced.total}${announced.spike ? '，错误尖峰' : ''}`
          : ''}
      </div>

      <div
        ref={ref}
        role="slider"
        aria-label="错误时间线，点击柱子或使用左右方向键查看该时段详情"
        aria-valuemin={1}
        aria-valuemax={n}
        aria-valuenow={selected !== null ? selected + 1 : undefined}
        aria-valuetext={
          selected !== null && buckets[selected]
            ? `${formatRange(buckets[selected].start, buckets[selected].end, data.time_only)}，ERROR ${buckets[selected].error}，WARN ${buckets[selected].warn}`
            : undefined
        }
        tabIndex={0}
        onKeyDown={onKey}
        onBlur={() => setKbFocus(false)}
        onMouseMove={(e) => {
          const index = indexAt(e)
          if (index === null) return
          if (kbFocus) setKbFocus(false)
          if (index !== hover) onHover(index)
        }}
        onMouseLeave={() => onHover(null)}
        onClick={(e) => {
          const index = indexAt(e)
          if (index !== null) onSelect(index)
        }}
        className="relative w-full cursor-pointer select-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{ height: HEADROOM + PLOT + AXIS }}
      >
        {width > 0 && (
          <>
            <div className="absolute inset-x-0" style={{ top: HEADROOM, height: PLOT }} aria-hidden>
              {[0, 50].map((top) => (
                <span key={top} className="absolute inset-x-0 h-px bg-border/50" style={{ top: `${top}%` }} />
              ))}
              {selected !== null && <Band index={selected} slot={slot} className="bg-primary/12" />}
              {hover !== null && hover !== selected && <Band index={hover} slot={slot} className="bg-foreground/6" />}
              <Bars buckets={buckets} mode={mode} max={max} slot={slot} />
              {mode === 'errors' && data.threshold > 0 && (
                <span
                  className="absolute inset-x-0 border-t border-dashed border-rose-500/40"
                  style={{ bottom: `${(data.threshold / max) * 100}%` }}
                />
              )}
              <span className="absolute inset-x-0 bottom-0 h-px bg-border" />
              {selected !== null && <Band index={selected} slot={slot} className="top-auto -bottom-px h-0.5 rounded-full bg-primary" />}
            </div>
            {ticks.map((i) => (
              <span
                key={i}
                aria-hidden
                className="num absolute bottom-0 -translate-x-1/2 whitespace-nowrap text-[11px] leading-4 text-muted-foreground"
                style={{ left: Math.min(Math.max(i * slot + slot / 2, tickInset), width - tickInset) }}
              >
                {shortStamp(buckets[i].start, data.bucket_seconds, spanDays)}
              </span>
            ))}
          </>
        )}
      </div>
    </div>
  )
}

/** 某一格的竖向底带；太窄时至少 3px，密集时也看得见 */
function Band({ index, slot, className }: { index: number; slot: number; className: string }) {
  const width = Math.max(3, slot)
  return <span className={`absolute inset-y-0 ${className}`} style={{ left: index * slot + (slot - width) / 2, width }} />
}

/** 悬停只移动底带和读数，柱子不跟着重画；切换「全部/仅错误」用纯合成层 scaleY 过渡，避免重排与首帧错拉伸 */
const Bars = memo(function Bars({ buckets, mode, max, slot }: { buckets: Bucket[]; mode: TimelineMode; max: number; slot: number }) {
  const ratio = (value: number) => (value > 0 ? Math.max(0.02, Math.min(1, value / max)) : 0)
  const all = mode === 'all'
  return buckets.map((b, i) => {
    const { left, width } = barLayout(i, slot)
    const warn = all ? b.warn : 0
    const other = all ? Math.max(0, b.total - b.error - b.warn) : 0
    const total = b.error + warn + other
    const totalScale = ratio(total)
    const warnScale = ratio(b.error + warn)
    const errorScale = ratio(b.error)
    return (
      <div
        key={i}
        className="absolute inset-y-0 origin-bottom animate-grow-y"
        style={{ left, width, animationDelay: `${Math.round((i / buckets.length) * 260)}ms` }}
      >
        <div className="relative h-full w-full overflow-hidden rounded-t-[2px]">
          <span
            className="absolute inset-0 origin-bottom rounded-t-[2px] bg-zinc-400/35 transition-transform duration-300 dark:bg-zinc-600/40"
            style={{ transform: `scaleY(${totalScale})` }}
          />
          <span
            className="soft-y absolute inset-0 origin-bottom rounded-t-[2px] bg-amber-500 transition-transform duration-300"
            style={{ transform: `scaleY(${warnScale})` }}
          />
          <span
            className="soft-y absolute inset-0 origin-bottom rounded-t-[2px] bg-red-500 transition-transform duration-300"
            style={{ transform: `scaleY(${errorScale})` }}
          />
        </div>
        {b.spike && (
          <div
            className="pointer-events-none absolute -inset-x-px inset-y-0 transition-transform duration-300"
            style={{ transform: `translateY(calc(${((1 - totalScale) * 100).toFixed(2)}% - 4px))` }}
          >
            <span className="block h-0.5 w-full rounded-full bg-red-500 shadow-[0_0_6px_1px] shadow-red-500/50 dark:bg-red-400" />
          </div>
        )}
      </div>
    )
  })
})

/**
 * 图上方固定的一行读数：平时是整段日志的合计（兼作图例），指到哪一格就换成哪一格。
 * 每个数字有固定宽度，移动指针时整行不会左右抖，也不会盖住别的内容。
 */
function Readout({ data, bucket, mode, spanDays }: { data: TimelineData; bucket?: Bucket; mode: TimelineMode; spanDays: boolean }) {
  const last = data.buckets[data.buckets.length - 1]
  const first = data.buckets[0]
  const day = bucket || spanDays || data.time_only ? '' : `${stampParts(first.start).date} `
  const range = day + shortRange((bucket ?? first).start, (bucket ?? last).end, data.bucket_seconds, spanDays)
  const counts = bucket ?? { error: data.totals.error, warn: data.totals.warn, total: data.totals.events }
  return (
    <div className="@container mb-1" aria-hidden>
      <div className="flex h-7 items-center gap-3 overflow-hidden whitespace-nowrap text-xs">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className={`num truncate transition-colors ${bucket ? 'text-foreground' : 'text-muted-foreground'}`}>{range}</span>
          {bucket?.spike && <StatusDot tone="red" />}
        </span>
        <Count swatch="bg-rose-500" label="ERROR" value={counts.error} active={!!bucket} />
        <Count swatch="bg-amber-500" label="WARN" value={counts.warn} active={!!bucket} />
        {mode === 'all' ? (
          <Count
            swatch="bg-zinc-400/60 dark:bg-zinc-500/60"
            label="共"
            value={counts.total}
            active={!!bucket}
            className="hidden @sm:flex"
          />
        ) : (
          data.threshold > 0 && (
            <Count
              swatch="h-0 rounded-none border-t border-dashed border-rose-500/70"
              label="阈值"
              value={Math.ceil(data.threshold)}
              active={false}
              className="hidden @sm:flex"
            />
          )
        )}
      </div>
    </div>
  )
}

function Count({
  swatch,
  label,
  value,
  active,
  className = 'flex',
}: {
  swatch: string
  label: string
  value: number
  active: boolean
  className?: string
}) {
  return (
    <span className={`${className} shrink-0 items-center gap-1.5 text-muted-foreground`}>
      <span className={`h-2 w-2 shrink-0 rounded-[2px] ${swatch}`} />
      <span className="text-[11px]">{label}</span>
      <span className={`num min-w-[3ch] transition-colors ${active && value > 0 ? 'text-foreground' : ''}`}>{value.toLocaleString()}</span>
    </span>
  )
}
