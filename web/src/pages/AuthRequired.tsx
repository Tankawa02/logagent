import { KeyRound } from 'lucide-react'

export function AuthRequired() {
  return (
    <div className="flex min-h-dvh items-center justify-center overflow-hidden bg-background p-6">
      <div className="relative isolate w-full max-w-md">
        <span className="ambient-glow -inset-x-24 -inset-y-40" aria-hidden />
        <div className="animate-rise space-y-3 rounded-2xl border border-border bg-card p-6 shadow-composer">
          <span className="flex size-9 items-center justify-center rounded-lg bg-brand-soft text-brand-strong">
            <KeyRound className="size-4" aria-hidden />
          </span>
          <h1 className="text-lg font-semibold tracking-tight">需要访问令牌</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            请使用 <code className="rounded bg-muted px-1 text-foreground">log-agent serve</code> 启动时终端里打印的完整链接（带{' '}
            <code className="rounded bg-muted px-1 text-foreground">?token=</code>
            ）打开。同事交接请让会话所有者在会话页点「分享」生成只读链接。
          </p>
        </div>
      </div>
    </div>
  )
}
