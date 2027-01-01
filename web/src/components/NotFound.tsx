import { Link, useRouterState } from '@tanstack/react-router'
import { ArrowLeft, Compass, Plus } from 'lucide-react'
import { buttonClass } from './ui'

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
    <main className="flex min-h-dvh items-center justify-center overflow-hidden bg-background px-4">
      <div className="stagger relative isolate w-full max-w-md text-center">
        <span className="ambient-glow -top-32 left-1/2 h-80 w-[36rem] max-w-[100vw] -translate-x-1/2" aria-hidden />
        <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-brand-soft text-brand-strong ring-1 ring-inset ring-primary/20">
          <Compass className="size-6" aria-hidden />
        </span>
        <p className="mt-5 font-mono text-xs text-muted-foreground">404</p>
        <h1 className="mt-1 font-heading text-xl font-semibold tracking-tight text-foreground">页面不存在</h1>
        <p className="mt-2 text-pretty text-sm leading-relaxed text-muted-foreground">
          没有找到{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground [overflow-wrap:anywhere]">{pathname}</code>
          ，链接可能写错了，或者对应的会话已被删除。
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Link to="/" className={buttonClass('primary', 'md', 'rounded-lg')}>
            <Plus className="size-4" aria-hidden />
            新建分析
          </Link>
          <button type="button" onClick={() => history.back()} className={buttonClass('secondary', 'md', 'rounded-lg')}>
            <ArrowLeft className="size-4" aria-hidden />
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
