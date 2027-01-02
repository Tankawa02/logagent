import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { pauseDelete, resumeDelete, undoDelete, useDeferredDelete } from '../lib/deferred-delete'
import { useModal } from '../lib/hooks'
import { prefersReducedMotion } from '../lib/motion'
import { Presence } from './Presence'
import { Button } from './ui'

type ConfirmOptions = {
  title: string
  description?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}
type ToastTone = 'success' | 'error' | 'info'
export type ToastAction = { label: string; onClick: () => void }
export type ToastOptions = { tone?: ToastTone; duration?: number; action?: ToastAction }
type ToastItem = { id: number; message: string; tone: ToastTone; duration?: number; action?: ToastAction; leaving?: boolean }

const ConfirmContext = createContext<((options: ConfirmOptions) => Promise<boolean>) | null>(null)
const ToastContext = createContext<((message: string, toneOrOptions?: ToastTone | ToastOptions) => void) | null>(null)

/** 应用内确认框：返回 Promise<boolean>，用法与 window.confirm 一致但风格统一、可标红危险操作 */
export function useConfirm() {
  const confirm = useContext(ConfirmContext)
  if (!confirm) throw new Error('useConfirm 必须在 FeedbackProvider 内使用')
  return confirm
}

/** 轻提示：右下角短暂出现，读屏通过 aria-live 播报 */
export function useToast() {
  const toast = useContext(ToastContext)
  if (!toast) throw new Error('useToast 必须在 FeedbackProvider 内使用')
  return toast
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<(ConfirmOptions & { resolve: (ok: boolean) => void }) | null>(null)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const nextId = useRef(0)

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setPending((prev) => {
          prev?.resolve(false)
          return { ...options, resolve }
        })
      }),
    [],
  )

  const settle = useCallback((ok: boolean) => {
    setPending((prev) => {
      prev?.resolve(ok)
      return null
    })
  }, [])

  const dismissTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())

  useEffect(() => {
    const timers = dismissTimers.current
    return () => {
      timers.forEach((timer) => clearTimeout(timer))
      timers.clear()
    }
  }, [])

  // 先标记离开、播完退场与折叠动画再真正移除（避免重复调度与卸载后泄漏）
  const scheduleRemove = useCallback((id: number) => {
    if (dismissTimers.current.has(id)) return
    const delay = prefersReducedMotion() ? 0 : 180
    const timer = setTimeout(() => {
      dismissTimers.current.delete(id)
      setToasts((list) => list.filter((t) => t.id !== id))
    }, delay)
    dismissTimers.current.set(id, timer)
  }, [])

  const dismiss = useCallback(
    (id: number) => {
      if (dismissTimers.current.has(id)) return
      setToasts((list) => list.map((t) => (t.id === id ? { ...t, leaving: true } : t)))
      scheduleRemove(id)
    },
    [scheduleRemove],
  )

  const toast = useCallback(
    (message: string, toneOrOptions?: ToastTone | ToastOptions) => {
      const opts: ToastOptions = typeof toneOrOptions === 'string' ? { tone: toneOrOptions } : (toneOrOptions ?? {})
      const id = ++nextId.current
      const evicted: number[] = []
      setToasts((list) => {
        const active = list.filter((t) => !t.leaving)
        const overflow = active.length >= 3 ? active.slice(0, active.length - 2) : []
        const overflowIds = new Set(overflow.map((t) => t.id))
        evicted.push(...overflowIds)
        return [
          ...list.map((t) => (overflowIds.has(t.id) ? { ...t, leaving: true } : t)),
          { id, message, tone: opts.tone ?? 'success', duration: opts.duration, action: opts.action },
        ]
      })
      for (const oldId of evicted) scheduleRemove(oldId)
    },
    [scheduleRemove],
  )

  return (
    <ConfirmContext.Provider value={confirm}>
      <ToastContext.Provider value={toast}>
        {children}
        <Presence>{pending && <ConfirmDialog options={pending} onSettle={settle} />}</Presence>
        <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-center sm:inset-x-auto sm:right-5 sm:items-end">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`grid transition-[grid-template-rows,margin,opacity] duration-150 motion-reduce:transition-none ${
                t.leaving ? 'mb-0 grid-rows-[0fr] opacity-0' : 'mb-2 grid-rows-[1fr] opacity-100'
              }`}
            >
              <div className="min-h-0 overflow-hidden">
                <Presence>{!t.leaving && <Toast item={t} onDismiss={dismiss} />}</Presence>
              </div>
            </div>
          ))}
          <UndoDeleteToast />
        </div>
      </ToastContext.Provider>
    </ConfirmContext.Provider>
  )
}

function ConfirmDialog({ options, onSettle }: { options: ConfirmOptions; onSettle: (ok: boolean) => void }) {
  const dialog = useRef<HTMLDivElement>(null)
  const cancel = useCallback(() => onSettle(false), [onSettle])
  const onKeyDown = useModal(dialog, cancel)
  const { title, description, confirmLabel = '确定', cancelLabel = '取消', danger = false } = options

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-[18vh] backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none"
      onMouseDown={cancel}
    >
      <div
        ref={dialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby={description ? 'confirm-desc' : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-sm animate-dialog-in rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl outline-none motion-reduce:animate-none"
      >
        <div className="flex gap-3">
          {danger && (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-400">
              <AlertTriangle className="size-4" aria-hidden />
            </span>
          )}
          <div className="min-w-0 space-y-1.5">
            <h2 id="confirm-title" className="font-heading text-base font-semibold text-foreground">
              {title}
            </h2>
            {description && (
              <div id="confirm-desc" className="text-sm leading-relaxed text-muted-foreground">
                {description}
              </div>
            )}
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          {/* 危险操作默认聚焦「取消」，避免回车误删 */}
          <Button onClick={cancel} data-autofocus={danger ? '' : undefined}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? 'destructive' : 'primary'} onClick={() => onSettle(true)} data-autofocus={danger ? undefined : ''}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  )
}

const TOAST_STYLE: Record<ToastTone, { icon: typeof Info; className: string }> = {
  success: { icon: CheckCircle2, className: 'text-emerald-600 dark:text-emerald-400' },
  error: { icon: XCircle, className: 'text-red-600 dark:text-red-400' },
  info: { icon: Info, className: 'text-primary' },
}

const TOAST_CARD =
  'pointer-events-auto flex max-w-[min(100%,24rem)] items-center gap-2.5 rounded-xl border border-border bg-card py-2 pl-3 pr-1.5 text-sm text-card-foreground shadow-lg animate-toast-in motion-reduce:animate-none'

function ToastIcon({ tone }: { tone: ToastTone }) {
  const { icon: Icon, className } = TOAST_STYLE[tone]
  return <Icon className={`size-4 shrink-0 ${className}`} aria-hidden />
}

function ToastActionButton({ label, onClick }: ToastAction) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-brand-strong transition-colors hover:bg-brand-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {label}
    </button>
  )
}

/** 会话删除的撤销提示：跟随 deferred-delete 的状态出现和消失，不依赖侧边栏是否展开 */
function UndoDeleteToast() {
  const { pending } = useDeferredDelete()
  return (
    <Presence>
      {pending && (
        <div
          role="status"
          onMouseEnter={pauseDelete}
          onMouseLeave={resumeDelete}
          onFocus={pauseDelete}
          onBlur={resumeDelete}
          className={TOAST_CARD}
        >
          <ToastIcon tone="success" />
          <span className="flex min-w-0 flex-1" title={pending.label}>
            <span className="shrink-0">已删除「</span>
            <span className="truncate">{pending.label}</span>
            <span className="shrink-0">」</span>
          </span>
          <ToastActionButton label="撤销" onClick={undoDelete} />
        </div>
      )}
    </Presence>
  )
}

function Toast({ item, onDismiss }: { item: ToastItem; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false)
  const delay = item.duration ?? (item.tone === 'error' || item.action ? 5000 : 2500)
  useEffect(() => {
    if (paused) return
    const timer = setTimeout(() => onDismiss(item.id), delay)
    return () => clearTimeout(timer)
  }, [item.id, delay, onDismiss, paused])

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className={TOAST_CARD}
    >
      <ToastIcon tone={item.tone} />
      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{item.message}</span>
      {item.action && (
        <ToastActionButton
          label={item.action.label}
          onClick={() => {
            item.action?.onClick()
            onDismiss(item.id)
          }}
        />
      )}
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label="关闭提示"
        className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  )
}
