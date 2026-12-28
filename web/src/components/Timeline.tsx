import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { formatRange, stampParts } from '../lib/format'
import type { Bucket, Timeline as TimelineData } from '../lib/types'
import { SegmentThumb } from './SegmentThumb'

const HEIGHT = 150
const AXIS = 22
const TOP = 10

type Mode = 'all' | 'errors'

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

function tickLabel(bucket: Bucket, spanDays: boolean, timeOnly: boolean, seconds: number) {
  const { date, time } = stampParts(bucket.start)
  const clock = seconds >= 60 ? time.slice(0, 5) : time
  return spanDays && !timeOnly ? `${date.slice(5)} ${clock}` : clock
}

export function TimelineChart({
  data,
  selected,
  onSelect,
}: {
  data: TimelineData
  selected: number | null
  onSelect: (index: number) => void
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [mode, setMode] = useState<Mode>('all')
  const [hover, setHover] = useState<number | null>(null)
  const [kbFocus, setKbFocus] = useState(false)
  const buckets = data.buckets
  const n = buckets.length

  const max = useMemo(() => {
    const values = buckets.map((b) => (mode === 'errors' ? b.error : b.total))
    return Math.max(1, ...values, mode === 'errors' ? data.threshold : 0)
  }, [buckets, mode, data.threshold])

  const spanDays = useMemo(() => {
    if (!n) return false
    return stampParts(buckets[0].start).date !== stampParts(buckets[n - 1].start).date
  }, [buckets, n])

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
      <p className="px-4 py-8 text-center text-sm text-zinc-500">
        日志里没有识别到时间戳，无法绘制时间线。可以在 .log-agent.toml 里用 [[log_formats]] 定义格式。
      </p>
    )
  }

  const plot = HEIGHT - AXIS - TOP
  const barWidth = width / n
  const gap = barWidth > 4 ? 1 : 0
  const y = (value: number) => (value / max) * plot
  // 浮层只在鼠标悬停或键盘切换时出现，避免默认选中尖峰时常驻遮挡柱顶
  const tooltipIndex = hover ?? (kbFocus ? selected : null)
  const announced = kbFocus && selected !== null ? buckets[selected] : null

  function onKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setKbFocus(true)
    const current = selected ?? (event.key === 'ArrowLeft' ? n : -1)
    onSelect(Math.max(0, Math.min(n - 1, current + (event.key === 'ArrowLeft' ? -1 : 1))))
  }

  return (
    <div className="px-4 pb-3 pt-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <Legend color="bg-red-500" label={`ERROR ${data.totals.error.toLocaleString()}`} />
          <Legend color="bg-amber-400" label={`WARN ${data.totals.warn.toLocaleString()}`} />
          {mode === 'all' && <Legend color="bg-zinc-300 dark:bg-zinc-600" label={`全部 ${data.totals.events.toLocaleString()}`} />}
        </div>
        <div role="group" aria-label="时间线显示模式" className="relative inline-flex rounded-lg bg-muted p-0.5">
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
      </div>

      <div ref={ref} className="relative w-full select-none" onMouseLeave={() => setHover(null)}>
        <div className="sr-only" aria-live="polite">
          {announced
            ? `${formatRange(announced.start, announced.end, data.time_only)}，ERROR ${announced.error}，WARN ${announced.warn}，共 ${announced.total}${announced.spike ? '，错误尖峰' : ''}`
            : ''}
        </div>
        {width > 0 && (
          <svg
            width={width}
            height={HEIGHT}
            role="img"
            aria-label="错误时间线，点击柱子或使用左右方向键查看该时段详情"
            tabIndex={0}
            onKeyDown={onKey}
            onBlur={() => setKbFocus(false)}
            className="block rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {[0.5, 1].map((f) => (
              <line
                key={f}
                x1={0}
                x2={width}
                y1={TOP + plot - plot * f}
                y2={TOP + plot - plot * f}
                className="stroke-zinc-100 dark:stroke-zinc-800"
              />
            ))}
            {buckets.map((b, i) => {
              const x = i * barWidth
              const errorH = y(b.error)
              const warnH = mode === 'all' ? y(b.warn) : 0
              const otherH = mode === 'all' ? y(Math.max(0, b.total - b.error - b.warn)) : 0
              const base = TOP + plot
              return (
                <g
                  key={i}
                  onMouseEnter={() => {
                    setKbFocus(false)
                    setHover(i)
                  }}
                  onClick={() => onSelect(i)}
                  className="cursor-pointer"
                >
                  <rect
                    x={x}
                    y={TOP}
                    width={Math.max(barWidth, 1)}
                    height={plot}
                    className={
                      i === selected
                        ? 'fill-brand-100 dark:fill-brand-950'
                        : b.spike
                          ? 'fill-red-50 dark:fill-red-950/40'
                          : i === hover
                            ? 'fill-zinc-100 dark:fill-zinc-800'
                            : 'fill-transparent'
                    }
                  />
                  <g
                    className="bar-morph animate-grow-y"
                    style={{ transformOrigin: `0 ${base}px`, animationDelay: `${Math.round((i / n) * 260)}ms` }}
                  >
                    <rect
                      x={x + gap}
                      y={base - otherH - warnH - errorH}
                      width={Math.max(barWidth - 2 * gap, 0.5)}
                      height={otherH}
                      className="fill-zinc-300 dark:fill-zinc-600"
                    />
                    <rect
                      x={x + gap}
                      y={base - warnH - errorH}
                      width={Math.max(barWidth - 2 * gap, 0.5)}
                      height={warnH}
                      className="fill-amber-400"
                    />
                    <rect
                      x={x + gap}
                      y={base - errorH}
                      width={Math.max(barWidth - 2 * gap, 0.5)}
                      height={errorH}
                      className="fill-red-500"
                    />
                  </g>
                  {b.spike && (
                    <path
                      style={{ animationDelay: '420ms' }}
                      d={`M ${x + barWidth / 2 - 4} ${TOP - 1} l 4 6 l 4 -6 z`}
                      className="animate-fade-in fill-red-600 [animation-fill-mode:backwards] dark:fill-red-400"
                    />
                  )}
                </g>
              )
            })}
            {mode === 'errors' && data.threshold > 0 && (
              <g>
                <line
                  x1={0}
                  x2={width}
                  y1={TOP + plot - y(data.threshold)}
                  y2={TOP + plot - y(data.threshold)}
                  strokeDasharray="4 3"
                  className="stroke-red-300 dark:stroke-red-800"
                />
                <text x={width - 4} y={TOP + plot - y(data.threshold) - 3} textAnchor="end" className="fill-red-400 text-[10px]">
                  尖峰阈值 {Math.ceil(data.threshold)}
                </text>
              </g>
            )}
            <line x1={0} x2={width} y1={TOP + plot} y2={TOP + plot} className="stroke-zinc-300 dark:stroke-zinc-700" />
            {ticks.map((i) => (
              <text
                key={i}
                x={Math.min(Math.max(i * barWidth + barWidth / 2, 24), width - 24)}
                y={HEIGHT - 6}
                textAnchor="middle"
                className="fill-zinc-500 text-[10px] dark:fill-zinc-400"
              >
                {tickLabel(buckets[i], spanDays, data.time_only, data.bucket_seconds)}
              </text>
            ))}
          </svg>
        )}
        {tooltipIndex !== null && buckets[tooltipIndex] && width > 0 && (
          <div
            className="pointer-events-none absolute bottom-full z-20 mb-1.5 rounded-lg border border-border bg-popover/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-md backdrop-blur-xs"
            style={{
              left: Math.min(Math.max(tooltipIndex * barWidth + barWidth / 2 - 96, 0), Math.max(width - 192, 0)),
              width: Math.min(192, width),
            }}
          >
            <div className="num font-medium text-foreground">
              {formatRange(buckets[tooltipIndex].start, buckets[tooltipIndex].end, data.time_only)}
            </div>
            <div className="text-muted-foreground">
              <span className="text-red-600 dark:text-red-400">ERROR {buckets[tooltipIndex].error}</span> · WARN{' '}
              {buckets[tooltipIndex].warn} · 共 {buckets[tooltipIndex].total}
            </div>
            {buckets[tooltipIndex].spike && <div className="text-red-600 dark:text-red-400">错误尖峰 · 点击查看并追问</div>}
          </div>
        )}
      </div>
    </div>
  )
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="num inline-flex items-center gap-1.5">
      <span className={`size-2 rounded-[3px] ${color}`} />
      {label}
    </span>
  )
}
