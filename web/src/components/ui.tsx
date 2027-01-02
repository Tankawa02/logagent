import type { LucideIcon } from 'lucide-react'
import { useState, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react'
import { twMerge } from 'tailwind-merge'
import { TONE_CLASS, type Tone } from '../lib/format'
import { StatusDot } from './StatusDot'

/** dot：表示状态（完成 / 出错 / 核对结果）时带一个状态点；普通标签不带 */
export function Badge({
  tone = 'gray',
  size = 'sm',
  dot = false,
  live = false,
  children,
  title,
  className = '',
}: {
  tone?: Tone
  size?: 'sm' | 'xs'
  dot?: boolean
  live?: boolean
  children: ReactNode
  title?: string
  className?: string
}) {
  return (
    <span
      title={title}
      className={twMerge(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium ring-1 ring-inset',
        size === 'xs' ? 'px-1.5 py-px text-[11px] leading-4' : 'px-2 py-0.5 text-xs',
        TONE_CLASS[tone],
        className,
      )}
    >
      {dot && <StatusDot tone={tone} live={live} />}
      {children}
    </span>
  )
}

const INPUT_BASE =
  'w-full rounded-lg border border-input bg-background text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground aria-[invalid=true]:border-red-400 dark:aria-[invalid=true]:border-red-700'

const INPUT_SIZE = {
  sm: 'h-8 px-2.5 text-[13px]',
  md: 'h-9 px-3 text-sm',
} as const

/** 全站单行输入框统一类名（经 twMerge 自动去冲突） */
export function inputClass(size: keyof typeof INPUT_SIZE = 'md', className = '') {
  return twMerge(INPUT_BASE, INPUT_SIZE[size], className)
}

/** 全站多行文本框统一类名 */
export function textareaClass(className = '') {
  return twMerge(INPUT_BASE, 'px-3 py-2 text-sm leading-6', className)
}

/** 快捷键键帽统一样式 */
export function Kbd({ children, className = '', ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      {...props}
      className={twMerge(
        'inline-flex min-w-5 items-center justify-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground',
        className,
      )}
    >
      {children}
    </kbd>
  )
}

const NOTICE_TONE = {
  amber: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200',
  info: 'border-primary/25 bg-brand-soft/60 text-foreground',
  red: 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300',
} as const

/** 提示 / 警告条统一外壳 */
export function Notice({
  tone = 'amber',
  className = '',
  children,
}: {
  tone?: keyof typeof NOTICE_TONE
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={twMerge(
        'min-w-0 max-w-full break-words rounded-xl border px-3.5 py-2.5 text-sm leading-relaxed [overflow-wrap:anywhere]',
        NOTICE_TONE[tone],
        className,
      )}
    >
      {children}
    </div>
  )
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl border border-border bg-card text-card-foreground shadow-card ${className}`}>{children}</section>
}

/** fill：标题占满剩余宽度、可截断，操作按钮始终和标题同一行（标题是长路径等可变内容时用） */
export function CardHeader({ title, children, fill = false }: { title: ReactNode; children?: ReactNode; fill?: boolean }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
      <h2 className={`min-w-0 max-w-full text-sm font-semibold text-foreground ${fill ? 'flex-1 basis-0' : ''}`}>{title}</h2>
      {children && <div className={`flex flex-wrap items-center gap-2 ${fill ? 'shrink-0' : ''}`}>{children}</div>}
    </div>
  )
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'destructive'
  size?: 'sm' | 'xs' | 'md' | 'icon' | 'icon-sm' | 'icon-xs'
}

const BUTTON_VARIANT = {
  primary:
    'bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_2px_rgb(0_0_0/0.12)] hover:bg-[color-mix(in_oklab,var(--primary)_90%,var(--foreground))]',
  secondary: 'border border-border bg-card text-foreground shadow-card hover:border-input hover:bg-accent',
  ghost: 'text-foreground/80 hover:bg-accent hover:text-foreground',
  danger:
    'border border-red-200 bg-background text-red-700 hover:bg-red-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10',
  destructive: 'bg-red-600 text-white shadow-xs hover:bg-red-700 dark:hover:bg-red-500',
} as const

const BUTTON_SIZE = {
  md: 'h-9 px-4',
  sm: 'h-8 px-3',
  xs: 'h-6 gap-1 px-2 text-xs',
  icon: 'size-9',
  'icon-sm': 'size-8',
  'icon-xs': 'size-6',
} as const

/** 调用方传入的 className 会覆盖默认的圆角、内边距等（用 tailwind-merge 去掉冲突的类） */
export function buttonClass(variant: keyof typeof BUTTON_VARIANT = 'secondary', size: keyof typeof BUTTON_SIZE = 'sm', className = '') {
  return twMerge(
    'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-sm font-medium transition-[color,background-color,border-color,scale] duration-150 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[0.98] motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-50',
    BUTTON_VARIANT[variant],
    BUTTON_SIZE[size],
    className,
  )
}

export function Button({ variant = 'secondary', size = 'sm', className = '', ...props }: ButtonProps) {
  return <button type="button" className={buttonClass(variant, size, className)} {...props} />
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={twMerge(
        'motion-essential inline-block size-3.5 animate-spin rounded-full border-2 border-current/25 border-t-current',
        className,
      )}
    />
  )
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden className={`skeleton block rounded-md ${className}`} />
}

/** 页面级加载占位：形状接近真实内容，加载完成时不会整块跳动 */
export function PageSkeleton({ label = '加载中' }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="mx-auto w-full max-w-3xl animate-appear space-y-8 px-4 pt-10 sm:px-6">
      <span className="sr-only">{label}…</span>
      <div className="space-y-3">
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
      </div>
      <div className="space-y-2.5">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
      </div>
      <div className="space-y-2.5">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    </div>
  )
}

const ROW_WIDTHS = ['w-3/4', 'w-2/3', 'w-5/6', 'w-1/2', 'w-4/5', 'w-3/5']

/** 卡片 + 行列表占位（记忆、skill、对话列表等） */
export function ListSkeleton({
  rows = 4,
  label = '加载中',
  className = '',
  decorative = false,
}: {
  rows?: number
  label?: string
  className?: string
  decorative?: boolean
}) {
  return (
    <div
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
      className={`animate-appear rounded-xl border border-border bg-card ${className}`}
    >
      {!decorative && <span className="sr-only">{label}…</span>}
      <div className="border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-28" />
      </div>
      <div className="divide-y divide-border">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="space-y-2 px-4 py-3.5">
            <Skeleton className={`h-3.5 ${ROW_WIDTHS[i % ROW_WIDTHS.length]}`} />
            <Skeleton className="h-3 w-24" />
          </div>
        ))}
      </div>
    </div>
  )
}

/** 表单卡片占位（设置页） */
export function FormSkeleton({ fields = 4, label = '加载中' }: { fields?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="animate-appear rounded-xl border border-border bg-card">
      <span className="sr-only">{label}…</span>
      <div className="border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-24" />
      </div>
      <div className="grid gap-5 px-4 py-5 sm:grid-cols-2">
        {Array.from({ length: fields }, (_, i) => (
          <div key={i} className="space-y-2">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-8 w-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

/** 统计卡片 + 列表占位（Trace 概览） */
export function StatsSkeleton({ label = '加载中' }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="animate-appear space-y-5">
      <span className="sr-only">{label}…</span>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-2 rounded-xl border border-border bg-card px-4 py-3">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-6 w-20" />
          </div>
        ))}
      </div>
      <ListSkeleton rows={5} decorative />
    </div>
  )
}

/** 应用外壳占位：首次读取服务信息时，先画出侧边栏和内容区轮廓 */
export function ShellSkeleton() {
  return (
    <div className="flex h-dvh bg-sidebar">
      <div aria-hidden className="hidden w-64 shrink-0 space-y-6 px-3 py-4 md:block">
        <Skeleton className="h-6 w-28" />
        <Skeleton className="h-9 w-full rounded-full" />
        <div className="space-y-2.5">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className={`h-4 ${ROW_WIDTHS[i]}`} />
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col md:py-2 md:pr-2">
        <div className="min-h-0 flex-1 bg-background md:rounded-2xl md:border md:border-border md:shadow-sm">
          <PageSkeleton label="正在连接服务" />
        </div>
      </div>
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="animate-fade-in px-4 py-10 text-center text-sm text-muted-foreground">{children}</div>
}

/** 带图标的空状态：说明这里会有什么、下一步做什么 */
export function EmptyState({
  icon: Icon,
  title,
  children,
  className = '',
}: {
  icon: LucideIcon
  title: string
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={`relative isolate flex animate-fade-in flex-col items-center overflow-hidden px-6 py-12 text-center ${className}`}>
      <span className="ambient-glow -top-20 left-1/2 h-56 w-[26rem] -translate-x-1/2" aria-hidden />
      <span className="flex size-11 animate-pop items-center justify-center rounded-full bg-brand-soft text-brand-strong">
        <Icon className="size-5" aria-hidden />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">{title}</p>
      {children && <div className="mt-1 max-w-lg text-pretty text-[13px] leading-6 text-muted-foreground">{children}</div>}
    </div>
  )
}

export function ErrorBox({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : String(error)
  return (
    <div
      role="alert"
      className="min-w-0 max-w-full whitespace-pre-wrap break-words rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm leading-relaxed text-red-700 [overflow-wrap:anywhere] dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
    >
      {message}
    </div>
  )
}

export function List({ items, empty = '待确认 / 暂无信息' }: { items: string[]; empty?: string }) {
  if (!items.length) return <p className="text-sm text-muted-foreground/70">{empty}</p>
  return (
    <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-foreground/80">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  )
}

/**
 * 轻量展开/收起过渡：用 CSS grid-template-rows 动画，关闭时隐藏可见性以免 Tab 焦点落入折叠内容。
 * lazy：第一次展开时才挂载内容，用于内容很长或挂载后会发请求的折叠区。
 */
export function Collapse({
  open,
  id,
  lazy = false,
  className = '',
  children,
}: {
  open: boolean
  id?: string
  lazy?: boolean
  className?: string
  children: ReactNode
}) {
  const [opened, setOpened] = useState(open)
  if (open && !opened) setOpened(true)
  return (
    <div
      id={id}
      aria-hidden={!open}
      inert={!open}
      className={`grid transition-[grid-template-rows,opacity,visibility] duration-200 motion-reduce:transition-none ${
        open ? 'visible grid-rows-[1fr] opacity-100' : 'invisible grid-rows-[0fr] opacity-0'
      } ${className}`}
    >
      <div className="min-h-0 overflow-hidden">{(!lazy || opened) && children}</div>
    </div>
  )
}

/** 统一开关控件（设置页与 MCP 表单共用，替代原生 checkbox） */
export function Switch({
  id,
  checked,
  disabled,
  onChange,
  label,
  hint,
}: {
  id?: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
  label: string
  hint?: string
}) {
  return (
    <div className="flex items-start gap-2.5">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={id ? undefined : label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 ${
          checked ? 'bg-primary' : 'bg-input'
        }`}
      >
        <span
          aria-hidden
          className={`inline-block size-4 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
            checked ? 'translate-x-4.5' : 'translate-x-0.5'
          }`}
        />
      </button>
      <span className="min-w-0 cursor-pointer select-none" onClick={() => !disabled && onChange(!checked)}>
        <span className="block text-[13px] leading-5 text-foreground">{label}</span>
        {hint && <span className="block text-xs leading-4 text-muted-foreground">{hint}</span>}
      </span>
    </div>
  )
}
