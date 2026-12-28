import { useNavigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { durationHeight, durationTicks, tickText } from '../lib/duration-scale'
import { formatDayTime, formatDuration } from '../lib/format'
import type { TraceItem } from '../lib/types'
import { STATUS_BAR } from './TraceStatusBadge'

const MAX_BARS = 80
const MIN_BARS = 3

type Timed = TraceItem & { elapsed_seconds: number; generated_at: string }

/** 按时间排开的每轮耗时：一眼看出哪几轮特别慢、哪几轮出了错，点柱子进详情 */
export function LatencyStrip({ items }: { items: TraceItem[] }) {
  const navigate = useNavigate()
  const [hover, setHover] = useState<number | null>(null)
  const bars = useMemo(
    () =>
      items
        .filter((t): t is Timed => t.elapsed_seconds != null && !!t.generated_at)
        .sort((a, b) => a.generated_at.localeCompare(b.generated_at))
        .slice(-MAX_BARS),
    [items],
  )
  if (bars.length < MIN_BARS) return null
  const max = Math.max(...bars.map((b) => b.elapsed_seconds), 0.001)
  const focus = hover !== null ? bars[hover] : undefined

  return (
    <section className="rounded-xl border border-border bg-card px-4 py-3 shadow-card" aria-label="每轮耗时">
      <div className="flex h-5 items-center gap-3">
        <h2 className="micro-label shrink-0">每轮耗时</h2>
        <p className="ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground" aria-hidden>
          {focus ? (
            <>
              <span className="truncate text-foreground/85">{focus.question || focus.title || focus.session}</span>
              <span className="num shrink-0">{formatDayTime(focus.generated_at)}</span>
              <span className="num shrink-0 font-medium text-foreground">{formatDuration(focus.elapsed_seconds)}</span>
            </>
          ) : (
            <span>
              最近 <span className="num">{bars.length}</span> 轮 · 最长 <span className="num">{formatDuration(max)}</span>
            </span>
          )}
        </p>
      </div>
      {/* 下面的表格是同一份数据的可访问版本，这里不进 Tab 顺序 */}
      <div className="relative mt-3 h-20" aria-hidden>
        {durationTicks(max).map((seconds) => (
          <div
            key={seconds}
            className="absolute inset-x-0 flex translate-y-1/2 items-center gap-2"
            style={{ bottom: `${durationHeight(seconds, max)}%` }}
          >
            <span className="h-px flex-1 bg-border/60" />
            <span className="num w-7 shrink-0 text-right text-[10px] leading-none text-muted-foreground">{tickText(seconds)}</span>
          </div>
        ))}
        {/* 右侧留给参考线标签 */}
        <div className="absolute inset-y-0 left-0 right-9 flex items-end border-b border-border" onPointerLeave={() => setHover(null)}>
          {bars.map((bar, i) => (
            <div
              key={`${bar.session}-${bar.turn}`}
              onPointerEnter={() => setHover(i)}
              onClick={() => void navigate({ to: '/trace/$name/$turn', params: { name: bar.session, turn: String(bar.turn) } })}
              className="flex h-full flex-1 cursor-pointer items-end justify-center"
            >
              <span
                className={`soft-y w-[62%] max-w-8 origin-bottom animate-grow-y rounded-t-[3px] transition-opacity duration-150 ${STATUS_BAR[bar.status] ?? STATUS_BAR.ok} ${
                  hover === null ? 'opacity-80' : hover === i ? 'opacity-100' : 'opacity-35'
                }`}
                style={{
                  height: `max(2px, ${durationHeight(bar.elapsed_seconds, max)}%)`,
                  animationDelay: `${Math.min(i * 12, 400)}ms`,
                }}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
