import { ChevronDown } from 'lucide-react'
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { visibleReport } from '../lib/format'
import { latestThought, usePaced, type ThoughtStore } from '../lib/thought'
import { Collapse } from './ui'

const DWELL_MS = 900
const DETAIL_CHARS = 4000

export function formatElapsed(seconds: number): string {
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`
}

/** 每秒跳一次的已用时间；不到 1 秒不显示，很快的工具不会闪一下 0s */
export function Elapsed({ since, className = '' }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.floor((now - since) / 1000)
  return seconds >= 1 ? (
    <span className={`num shrink-0 text-[11px] text-muted-foreground ${className}`}>{formatElapsed(seconds)}</span>
  ) : null
}

function Spark() {
  return (
    <svg viewBox="0 0 16 16" className="spark motion-essential size-4 text-primary" aria-hidden>
      {[0, 60, 120].map((angle) => (
        <line key={angle} x1="8" y1="1.75" x2="8" y2="14.25" transform={`rotate(${angle} 8 8)`} />
      ))}
    </svg>
  )
}

/** 时间线最末端的一行：现在在想什么。点开能看这一步完整的思考 */
export function ThoughtLine({ store, status, startedAt }: { store: ThoughtStore; status: string; startedAt: number | null }) {
  const { thinking, draft } = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [open, setOpen] = useState(false)
  const panelId = useId()

  const narration = visibleReport(draft)
  const source = narration ? 'draft' : 'thinking'
  const thought = latestThought(narration || thinking)
  const line = usePaced(
    thought ? { key: `${source}-${thought.key}`, text: thought.text } : { key: `status-${status}`, text: status },
    DWELL_MS,
  )
  const isStatus = line.key.startsWith('status-')

  // 每一步开始时思考会清空：展开着的面板留住上一段，等新的来了再换，不跟着一开一合
  const live = (thinking || narration).slice(-DETAIL_CHARS)
  const [detail, setDetail] = useState(live)
  if (live && live !== detail) setDetail(live)

  return (
    <div className="px-3.5 pb-3">
      <button
        type="button"
        disabled={!detail}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={detail ? open : undefined}
        aria-controls={detail ? panelId : undefined}
        className="group flex w-full items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Spark />
        </span>
        <span className="h-6 min-w-0 flex-1 overflow-hidden text-[13px] leading-6">
          <span key={line.key} title={line.text} className="block animate-thought-in truncate">
            <span className={isStatus ? 'text-shimmer' : 'text-foreground/85'}>{line.text}</span>
          </span>
        </span>
        {startedAt !== null && <Elapsed since={startedAt} />}
        {detail && (
          <ChevronDown
            className={`size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:text-foreground motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
            aria-hidden
          />
        )}
        {detail && <span className="sr-only">{open ? '收起思考过程' : '展开思考过程'}</span>}
      </button>
      <Collapse id={panelId} open={open && detail !== ''}>
        {/* column-reverse：内容变长时浏览器自己保持贴底，用户往上翻也不会被拽回来 */}
        <div
          tabIndex={open ? 0 : -1}
          role="region"
          aria-label="思考过程"
          className="ml-8 mt-1.5 flex max-h-40 flex-col-reverse overflow-auto rounded-lg bg-muted/60 px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <p className="whitespace-pre-wrap text-pretty text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>
        </div>
      </Collapse>
    </div>
  )
}
