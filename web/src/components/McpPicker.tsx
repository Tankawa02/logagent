import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Check, Shield, X } from 'lucide-react'
import { api } from '../lib/api'
import { ErrorBox, Spinner } from './ui'

/** 在「新建分析」与「调整来源」里勾选要挂载给本次会话的 MCP 服务 */
export function McpPicker({ selected, onChange }: { selected: string[]; onChange: (next: string[]) => void }) {
  const mcp = useQuery({ queryKey: ['mcp'], queryFn: api.mcp, staleTime: 30_000 })
  const servers = mcp.data?.servers ?? []
  const missing = selected.filter((name) => mcp.data && !servers.some((srv) => srv.name === name))

  if (mcp.isLoading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Spinner className="size-3" />
        读取 MCP 服务列表…
      </div>
    )
  }

  if (mcp.error) {
    return (
      <div className="space-y-2">
        <ErrorBox error={mcp.error} />
        {selected.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {selected.map((name) => (
              <span
                key={name}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-muted-foreground"
              >
                {name}
                <button
                  type="button"
                  onClick={() => onChange(selected.filter((n) => n !== name))}
                  aria-label={`移除 ${name}`}
                  className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    )
  }

  function toggle(name: string) {
    if (selected.includes(name)) onChange(selected.filter((n) => n !== name))
    else onChange([...selected, name])
  }

  return (
    <div className="space-y-2">
      {missing.length > 0 && (
        <div
          role="alert"
          className="space-y-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
        >
          <p>以下已选 MCP 服务已不在当前配置中，保存前请先移除：</p>
          <div className="flex flex-wrap gap-1.5">
            {missing.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => onChange(selected.filter((n) => n !== name))}
                className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-white px-2 py-0.5 font-mono text-xs text-red-700 hover:bg-red-100 dark:border-red-500/40 dark:bg-red-950/40 dark:text-red-200"
              >
                {name}
                <X className="size-3" aria-hidden />
              </button>
            ))}
          </div>
        </div>
      )}
      {servers.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
          <span>还没有配置 MCP 服务。接入后可以直接查询远程日志，不用下载。</span>
          <Link to="/settings" hash="mcp" className="font-medium text-brand-strong hover:underline">
            配置 MCP
          </Link>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {servers.map((srv) => {
              const active = selected.includes(srv.name)
              return (
                <button
                  key={srv.name}
                  type="button"
                  role="checkbox"
                  aria-checked={active}
                  onClick={() => toggle(srv.name)}
                  title={srv.description ? `${srv.name} — ${srv.description} (${srv.target_preview})` : srv.target_preview}
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-[color,background-color,border-color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98] motion-reduce:active:scale-100 ${
                    active
                      ? 'border-primary/40 bg-brand-soft text-brand-strong'
                      : !srv.enabled
                        ? 'border-border/70 bg-background/60 text-muted-foreground/80 hover:bg-accent hover:text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span
                    className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${
                      active ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background'
                    }`}
                    aria-hidden
                  >
                    {active && <Check className="size-2.5" />}
                  </span>
                  <span className="truncate font-mono font-medium">{srv.name}</span>
                  <span className="shrink-0 text-[11px] opacity-75">
                    {srv.transport === 'stdio' ? 'stdio' : srv.transport.toUpperCase()}
                  </span>
                  {srv.read_only && <Shield className="size-3 shrink-0 opacity-65" aria-hidden />}
                  {!srv.enabled && <span className="shrink-0 text-[11px] opacity-70">· 停用</span>}
                </button>
              )
            })}
          </div>
          <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>agent 会通过勾选的服务直接查询远程日志。</span>
            <Link to="/settings" hash="mcp" className="shrink-0 hover:text-brand-strong hover:underline">
              管理 MCP
            </Link>
          </div>
        </>
      )}
    </div>
  )
}
