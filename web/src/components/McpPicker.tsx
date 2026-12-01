import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Check, PlugZap, Shield } from 'lucide-react'
import { api } from '../lib/api'

/** 在「新建分析」与「调整来源」里勾选要挂载给本次会话的 MCP 服务 */
export function McpPicker({
  selected,
  onChange,
  compact = false,
}: {
  selected: string[]
  onChange: (next: string[]) => void
  compact?: boolean
}) {
  const mcp = useQuery({ queryKey: ['mcp'], queryFn: api.mcp, staleTime: 30_000 })
  const servers = mcp.data?.servers ?? []

  if (mcp.isLoading) return null

  if (servers.length === 0) {
    if (compact) {
      return (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <PlugZap className="size-3.5" aria-hidden />
            尚未配置 MCP 服务
          </span>
          <Link to="/settings" hash="mcp" className="font-medium text-brand-strong hover:underline">
            去设置接入 →
          </Link>
        </div>
      )
    }
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <PlugZap className="size-3.5" aria-hidden />
          也可接入 MCP 服务，免下载直连远程日志或其他数据源
        </span>
        <Link to="/settings" hash="mcp" className="font-medium text-brand-strong hover:underline">
          配置 MCP →
        </Link>
      </div>
    )
  }

  function toggle(name: string) {
    if (selected.includes(name)) onChange(selected.filter((n) => n !== name))
    else onChange([...selected, name])
  }

  return (
    <div id="mcp-picker" className={compact ? 'space-y-2' : 'space-y-2 border-t border-border px-4 py-3.5'}>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <PlugZap className="size-3.5 text-brand-strong" aria-hidden />
          MCP 数据源
          <span className="font-normal text-muted-foreground">
            {selected.length > 0 ? `已选 ${selected.length} 个 · 可免选本地日志` : '可选 · 勾选后无需下载日志'}
          </span>
        </span>
        <Link to="/settings" hash="mcp" className="text-xs text-muted-foreground hover:text-brand-strong hover:underline">
          管理 MCP
        </Link>
      </div>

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
              <span className="shrink-0 text-[11px] opacity-75">{srv.transport === 'stdio' ? 'stdio' : srv.transport.toUpperCase()}</span>
              {srv.read_only && <Shield className="size-3 shrink-0 opacity-65" aria-hidden />}
              {!srv.enabled && <span className="shrink-0 text-[11px] opacity-70">· 停用</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}
