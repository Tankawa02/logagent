import { Link, useRouterState } from '@tanstack/react-router'
import { ArrowLeft, Compass, Plus } from 'lucide-react'

const SHORTCUTS = [
  { to: '/trace', label: '执行记录' },
  { to: '/repositories', label: '仓库' },
  { to: '/skills', label: '技能' },
  { to: '/memory', label: '记忆' },
  { to: '/experience', label: '经验' },
  { to: '/settings', label: '设置' },
] as const

export function NotFound() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-4">
      <div className="stagger relative isolate w-full max-w-md text-center">
        <span className="ambient-glow -top-32 left-1/2 h-80 w-[36rem] max-w-[100vw] -translate-x-1/2" aria-hidden />
        <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-brand-soft text-brand-strong ring-1 ring-inset ring-primary/20">
          <Compass className="h-6 w-6" aria-hidden />
        </span>
        <p className="mt-5 font-mono text-xs text-muted-foreground">404</p>
        <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground">页面不存在</h1>
        <p className="mt-2 text-pretty text-sm leading-relaxed text-muted-foreground">
          没有找到 <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">{pathname}</code>
          ，链接可能写错了，或者对应的会话已被删除。
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" aria-hidden />
            新建分析
          </Link>
          <button
            type="button"
            onClick={() => history.back()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-accent"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            返回上一页
          </button>
        </div>
        <nav aria-label="常用页面" className="mt-8 flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
          {SHORTCUTS.map((s) => (
            <Link key={s.to} to={s.to} className="text-muted-foreground transition-colors hover:text-brand-strong hover:underline">
              {s.label}
            </Link>
          ))}
        </nav>
      </div>
    </main>
  )
}
