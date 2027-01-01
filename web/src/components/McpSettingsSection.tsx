import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  ChevronDown,
  CircleAlert,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  Shield,
  ShieldOff,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../lib/api'
import { useModal } from '../lib/hooks'
import { invalidateMcpSecrets, invalidateMcpServers } from '../lib/query-keys'
import type { McpConfigResponse, McpServer, McpServerPayload, McpTestResult, McpTransport } from '../lib/types'
import { useConfirm, useToast } from './Feedback'
import { Presence, usePresenceProps } from './Presence'
import { SegmentThumb } from './SegmentThumb'
import { Badge, Button, Collapse, EmptyState, ErrorBox, inputClass, Spinner, Switch } from './ui'

const FIELD = inputClass('md')

const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'Streamable HTTP',
  sse: 'SSE',
}

interface KvRow {
  id: number
  key: string
  value: string
  masked?: string
}

function splitPatterns(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function serverMonogram(name: string): string {
  const parts = name.split(/[-_./\s]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return name.slice(0, 2).toUpperCase() || 'MC'
}

/** 构造保留所有脱敏凭据（env / headers / url）的完整保存 payload，用于列表上的快捷启停开关 */
function payloadWithEnabled(srv: McpServer, enabled: boolean): McpServerPayload {
  const env: Record<string, string> = { ...(srv.env ?? {}) }
  const preserveEnv = Object.keys(srv.masked_env ?? {})
  for (const key of preserveEnv) {
    if (!(key in env)) env[key] = ''
  }

  const headers: Record<string, string> = { ...(srv.headers ?? {}) }
  const preserveHeaders = Object.keys(srv.masked_headers ?? {})
  for (const key of preserveHeaders) {
    if (!(key in headers)) headers[key] = ''
  }

  return {
    transport: srv.transport,
    enabled,
    read_only: srv.read_only,
    strict_read_only: srv.read_only && srv.strict_read_only,
    command: srv.transport === 'stdio' ? (srv.command ?? null) : null,
    args: srv.transport === 'stdio' ? (srv.args ?? []) : [],
    cwd: srv.transport === 'stdio' ? (srv.cwd ?? null) : null,
    env: srv.transport === 'stdio' ? env : {},
    preserve_env: srv.transport === 'stdio' ? preserveEnv : [],
    url: srv.transport !== 'stdio' ? (srv.url ?? null) : null,
    preserve_url: srv.transport !== 'stdio' && Boolean(srv.url_redacted),
    headers: srv.transport !== 'stdio' ? headers : {},
    preserve_headers: srv.transport !== 'stdio' ? preserveHeaders : [],
    allow_tools: srv.allow_tools ?? [],
    deny_tools: srv.deny_tools ?? [],
    timeout: srv.timeout ?? null,
    connect_timeout: srv.connect_timeout ?? null,
    max_output_chars: srv.max_output_chars ?? null,
    description: srv.description ?? '',
  }
}

export function McpSettingsSection() {
  const client = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const mcp = useQuery({ queryKey: ['mcp'], queryFn: api.mcp, staleTime: 0 })
  const [editing, setEditing] = useState<{ mode: 'create' } | { mode: 'edit'; server: McpServer } | null>(null)
  const [testResults, setTestResults] = useState<Record<string, McpTestResult>>({})
  const [testingNames, setTestingNames] = useState<Set<string>>(() => new Set())
  const [testErrors, setTestErrors] = useState<Record<string, string>>({})
  const [togglingName, setTogglingName] = useState<string | null>(null)

  const clearServerTest = (name: string) => {
    setTestResults((prev) => {
      if (!(name in prev)) return prev
      const next = { ...prev }
      delete next[name]
      return next
    })
    setTestErrors((prev) => {
      if (!(name in prev)) return prev
      const next = { ...prev }
      delete next[name]
      return next
    })
  }

  const testServer = useMutation({
    mutationFn: (name: string) => api.testMcp({ name }),
    onMutate: (name) => {
      setTestingNames((prev) => {
        const next = new Set(prev)
        next.add(name)
        return next
      })
      setTestErrors((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
    },
    onSuccess: (result, name) => {
      setTestResults((prev) => ({ ...prev, [name]: result }))
    },
    onError: (err: Error, name) => {
      setTestErrors((prev) => ({ ...prev, [name]: err.message }))
    },
    onSettled: (_data, _error, name) => {
      setTestingNames((prev) => {
        if (!prev.has(name)) return prev
        const next = new Set(prev)
        next.delete(name)
        return next
      })
    },
  })

  const toggleServer = useMutation({
    mutationFn: ({ srv, nextEnabled }: { srv: McpServer; nextEnabled: boolean }) =>
      api.saveMcpServer(srv.name, payloadWithEnabled(srv, nextEnabled)),
    onMutate: ({ srv }) => {
      setTogglingName(srv.name)
    },
    onSuccess: (next, { srv, nextEnabled }) => {
      client.setQueryData(['mcp'], next)
      invalidateMcpServers(client)
      toast(nextEnabled ? `已启用 MCP 服务「${srv.name}」` : `已停用 MCP 服务「${srv.name}」`)
    },
    onError: (err: Error) => {
      toast(err.message, 'error')
    },
    onSettled: () => {
      setTogglingName(null)
    },
  })

  const deleteServer = useMutation({
    mutationFn: (name: string) => api.deleteMcpServer(name),
    onSuccess: (next, name) => {
      client.setQueryData(['mcp'], next)
      clearServerTest(name)
      invalidateMcpServers(client)
      toast(`已删除 MCP 服务「${name}」`)
    },
  })

  async function requestDeleteServer(name: string) {
    const ok = await confirm({
      title: `删除 MCP 服务「${name}」？`,
      description: '将从用户级 ~/.log-agent/config.toml 中移除该服务配置；已保存的密钥不会一并删除。',
      confirmLabel: '删除',
      danger: true,
    })
    if (ok) deleteServer.mutate(name)
  }

  const data = mcp.data

  return (
    <section id="mcp" aria-labelledby="mcp-title" className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="mcp-title" className="text-[15px] font-semibold tracking-tight text-foreground">
              MCP 数据源
            </h2>
            <Badge tone="blue" size="xs">
              即时生效
            </Badge>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            接入通用 MCP 服务（stdio / Streamable HTTP / SSE），直连远程日志、指标、文档或其他数据源；修改立即写入配置，无需点底部保存。
          </p>
        </div>
        <Button type="button" variant="primary" size="sm" onClick={() => setEditing({ mode: 'create' })} disabled={mcp.isLoading}>
          <Plus className="size-3.5" aria-hidden />
          添加 MCP 服务
        </Button>
      </div>

      {mcp.isLoading && (
        <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-6 text-xs text-muted-foreground">
          <Spinner />
          正在读取 MCP 配置…
        </div>
      )}
      {mcp.error && <ErrorBox error={mcp.error} />}

      {data && (
        <>
          {/* 1. 服务卡片列表 */}
          {data.servers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-card/60">
              <EmptyState icon={PlugZap} title="还没有配置 MCP 服务">
                <p>接入本地命令（stdio）或远程 HTTP / SSE MCP 服务，新建分析时即可直接勾选使用。</p>
                <div className="mt-4">
                  <Button type="button" variant="secondary" size="sm" onClick={() => setEditing({ mode: 'create' })}>
                    <Plus className="size-3.5" aria-hidden />
                    添加第一个 MCP 服务
                  </Button>
                </div>
              </EmptyState>
            </div>
          ) : (
            <div className="space-y-2.5">
              {data.servers.map((srv) => {
                const result = testResults[srv.name]
                const errText = testErrors[srv.name]
                const testing = testingNames.has(srv.name)
                const canQuickToggle = srv.editable && !srv.overridden_by_project
                const toggling = togglingName === srv.name
                return (
                  <div
                    key={srv.name}
                    className="rounded-xl border border-border bg-card p-4 shadow-card transition-colors hover:border-input"
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span
                          aria-hidden
                          className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-bold tracking-tight ${
                            srv.enabled ? 'bg-brand-soft text-brand-strong' : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {serverMonogram(srv.name)}
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`font-mono text-[13.5px] font-semibold ${
                                srv.enabled ? 'text-foreground' : 'text-muted-foreground'
                              }`}
                            >
                              {srv.name}
                            </span>
                            <Badge tone="blue" size="xs">
                              {TRANSPORT_LABELS[srv.transport]}
                            </Badge>
                            {srv.enabled ? (
                              srv.default_active ? (
                                <Badge tone="green" size="xs" dot>
                                  默认启用
                                </Badge>
                              ) : (
                                <Badge tone="gray" size="xs">
                                  按需勾选
                                </Badge>
                              )
                            ) : (
                              <Badge tone="gray" size="xs">
                                已停用
                              </Badge>
                            )}
                            {srv.read_only ? (
                              <Badge tone="gray" size="xs">
                                <Shield className="size-3" aria-hidden />
                                {srv.strict_read_only ? '严格只读' : '只读'}
                              </Badge>
                            ) : (
                              <Badge tone="amber" size="xs">
                                <ShieldOff className="size-3" aria-hidden />
                                读写
                              </Badge>
                            )}
                            {srv.source === 'project' && (
                              <Badge tone="amber" size="xs">
                                项目配置（只读）
                              </Badge>
                            )}
                            {srv.overridden_by_project && (
                              <Badge tone="amber" size="xs">
                                已被项目配置覆盖
                              </Badge>
                            )}
                          </div>
                          <p className="truncate font-mono text-xs text-muted-foreground" title={srv.target_preview}>
                            {srv.target_preview || '—'}
                          </p>
                          {srv.description && <p className="text-xs leading-5 text-muted-foreground">{srv.description}</p>}
                          {(srv.allow_tools.length > 0 || srv.deny_tools.length > 0) && (
                            <p className="font-mono text-[11px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                              {srv.allow_tools.length > 0 && `allow: ${srv.allow_tools.join(', ')}`}
                              {srv.allow_tools.length > 0 && srv.deny_tools.length > 0 && ' · '}
                              {srv.deny_tools.length > 0 && `deny: ${srv.deny_tools.join(', ')}`}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5 sm:shrink-0 sm:border-t-0 sm:pt-0">
                        <Button type="button" variant="secondary" size="xs" disabled={testing} onClick={() => testServer.mutate(srv.name)}>
                          {testing ? <Spinner className="size-3" /> : <PlugZap className="size-3.5" aria-hidden />}
                          测试连接
                        </Button>
                        {srv.editable && (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditing({ mode: 'edit', server: srv })}
                              aria-label={`编辑 ${srv.name}`}
                            >
                              <Pencil className="size-3.5" aria-hidden />
                              编辑
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={deleteServer.isPending}
                              onClick={() => void requestDeleteServer(srv.name)}
                              aria-label={`删除 ${srv.name}`}
                            >
                              <Trash2 className="size-3.5 text-muted-foreground" aria-hidden />
                            </Button>
                          </>
                        )}
                        {canQuickToggle && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={srv.enabled}
                            aria-label={`${srv.enabled ? '停用' : '启用'} ${srv.name}`}
                            title={srv.enabled ? '点击停用此服务' : '点击启用此服务'}
                            disabled={toggling}
                            onClick={() => toggleServer.mutate({ srv, nextEnabled: !srv.enabled })}
                            className={`relative ml-1 inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 ${
                              srv.enabled ? 'bg-primary' : 'bg-input'
                            }`}
                          >
                            <span
                              aria-hidden
                              className={`inline-block size-4 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
                                srv.enabled ? 'translate-x-4.5' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    {errText && (
                      <p className="mt-2.5 flex items-center gap-1.5 text-xs text-red-700 dark:text-red-300">
                        <CircleAlert className="size-3.5 shrink-0" aria-hidden />
                        {errText}
                      </p>
                    )}
                    {result && <TestResultBanner result={result} />}
                  </div>
                )
              })}
            </div>
          )}

          {deleteServer.error && <ErrorBox error={deleteServer.error} />}

          {/* 2. MCP 密钥管理 */}
          <McpSecretsBlock
            data={data}
            onUpdated={(secrets) => {
              client.setQueryData<McpConfigResponse | undefined>(['mcp'], (prev) => (prev ? { ...prev, secrets } : prev))
              invalidateMcpSecrets(client)
            }}
          />

          {/* 3. 全局默认参数 */}
          <McpDefaultsBlock data={data} onUpdated={(next) => client.setQueryData(['mcp'], next)} />
        </>
      )}

      <Presence>
        {editing && (
          <McpServerModal
            mode={editing.mode}
            server={editing.mode === 'edit' ? editing.server : undefined}
            onSaved={(next, savedName) => {
              client.setQueryData(['mcp'], next)
              clearServerTest(savedName)
              invalidateMcpServers(client)
              setEditing(null)
              toast(editing.mode === 'create' ? `已添加 MCP 服务「${savedName}」` : `已保存 MCP 服务「${savedName}」`)
            }}
            onClose={() => setEditing(null)}
          />
        )}
      </Presence>
    </section>
  )
}

function TestResultBanner({ result }: { result: McpTestResult }) {
  const [expanded, setExpanded] = useState(false)
  const hasDetails = result.tools.length > 0 || result.filtered_tools.length > 0 || result.resources.length > 0

  if (!result.ok) {
    return (
      <div className="mt-3 animate-tab-in rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 motion-reduce:animate-none dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
        <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          连接失败 · {result.latency_s.toFixed(2)}s
        </span>
        {result.error && <p className="mt-1 break-words font-mono text-[11px] [overflow-wrap:anywhere]">{result.error}</p>}
      </div>
    )
  }

  return (
    <div className="mt-3 animate-tab-in rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 text-xs motion-reduce:animate-none dark:border-emerald-500/30 dark:bg-emerald-500/10">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex flex-wrap items-center gap-1.5 tabular-nums text-emerald-700 dark:text-emerald-300">
          <Check className="size-3.5 shrink-0" aria-hidden />
          <span className="font-medium">连接成功 · {result.latency_s.toFixed(2)}s</span>
          {result.server_info && <span className="font-mono text-[11px] opacity-80">· {result.server_info}</span>}
          <span>· 可用工具 {result.tools.length} 个</span>
          {result.filtered_tools.length > 0 && (
            <span className="text-amber-700 dark:text-amber-300">· 已拦截 {result.filtered_tools.length} 个</span>
          )}
          {result.resources_count + result.resource_templates_count > 0 && (
            <span>· 资源 {result.resources_count + result.resource_templates_count} 个</span>
          )}
        </span>
        {hasDetails && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-800 hover:underline dark:text-emerald-200"
          >
            {expanded ? '收起明细' : '查看工具明细'}
            <ChevronDown className={`size-3 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden />
          </button>
        )}
      </div>

      <Collapse open={expanded}>
        <div className="mt-2.5 space-y-2 border-t border-emerald-200/70 pt-2 dark:border-emerald-500/20">
          {result.tools.length > 0 && (
            <div>
              <p className="mb-1 text-[11px] font-medium text-emerald-800 dark:text-emerald-200">放行工具</p>
              <ul className="space-y-1">
                {result.tools.map((t) => (
                  <li key={t.exposed_name} className="flex flex-wrap items-baseline gap-1.5 text-[11px]">
                    <code className="font-mono font-medium text-foreground">{t.raw_name}</code>
                    <span className="text-muted-foreground">→ {t.exposed_name}</span>
                    <span className="text-muted-foreground">({t.reason})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.filtered_tools.length > 0 && (
            <div>
              <p className="mb-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">已拦截工具</p>
              <ul className="space-y-1">
                {result.filtered_tools.map((b) => (
                  <li key={b.raw_name} className="flex flex-wrap items-baseline gap-1.5 text-[11px]">
                    <code className="font-mono text-muted-foreground line-through">{b.raw_name}</code>
                    <span className="text-amber-700 dark:text-amber-300">{b.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.resources.length > 0 && (
            <div>
              <p className="mb-1 text-[11px] font-medium text-foreground">可读资源</p>
              <ul className="space-y-1">
                {result.resources.map((r) => (
                  <li key={r.uri} className="flex flex-wrap items-baseline gap-1.5 text-[11px]">
                    <code className="font-mono text-foreground">{r.uri}</code>
                    {r.description && <span className="text-muted-foreground">{r.description}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  )
}

function McpSecretsBlock({ data, onUpdated }: { data: McpConfigResponse; onUpdated: (secrets: McpConfigResponse['secrets']) => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [visible, setVisible] = useState(false)

  const saveSecret = useMutation({
    mutationFn: ({ secretName, secretValue }: { secretName: string; secretValue: string }) => api.setMcpSecret(secretName, secretValue),
    onSuccess: (res, { secretName }) => {
      onUpdated(res.secrets)
      setName('')
      setValue('')
      setVisible(false)
      toast(`已保存密钥「${secretName}」`)
    },
  })

  const removeSecret = useMutation({
    mutationFn: (secretName: string) => api.deleteMcpSecret(secretName),
    onSuccess: (res, secretName) => {
      onUpdated(res.secrets)
      toast(`已删除密钥「${secretName}」`)
    },
  })

  async function requestDeleteSecret(secretName: string) {
    const ok = await confirm({
      title: `删除密钥「${secretName}」？`,
      description: '删除后，使用 ${' + secretName + '} 占位符的 MCP 服务将无法解析该密钥（除非同名环境变量已设置）。',
      confirmLabel: '删除',
      danger: true,
    })
    if (ok) removeSecret.mutate(secretName)
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
          <h3 className="text-xs font-semibold text-foreground">MCP 密钥管理</h3>
          <Badge tone="gray" size="xs" className="tabular-nums">
            {data.secrets.length} 项
          </Badge>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">credentials.toml · 0600</span>
      </div>

      <div className="space-y-3 p-4">
        <p className="text-xs leading-5 text-muted-foreground">
          单独保存在 <code className="font-mono [overflow-wrap:anywhere]">{data.credentials_path}</code>，从不回传原文。在服务配置的{' '}
          <code className="font-mono">env</code> / <code className="font-mono">headers</code> / <code className="font-mono">url</code> 中用{' '}
          <code className="font-mono">{'${变量名}'}</code> 引用；同名环境变量优先。
        </p>

        {data.secrets.length > 0 && (
          <ul className="divide-y divide-border rounded-lg border border-border bg-background/50">
            {data.secrets.map((sec) => (
              <li key={sec.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">{sec.name}</code>
                  <span className="font-mono text-muted-foreground">{sec.masked}</span>
                  {sec.overridden_by_env && (
                    <Badge tone="gray" size="xs">
                      环境变量优先
                    </Badge>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={removeSecret.isPending}
                  onClick={() => void requestDeleteSecret(sec.name)}
                >
                  删除
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="grid gap-2 sm:grid-cols-[220px_minmax(0,1fr)_auto]">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={saveSecret.isPending}
            placeholder="变量名，如 LOG_API_TOKEN"
            autoComplete="off"
            spellCheck={false}
            className={`${FIELD} font-mono`}
            aria-label="MCP 密钥变量名"
          />
          <div className="relative min-w-0">
            <input
              type={visible ? 'text' : 'password'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={saveSecret.isPending}
              placeholder="输入密钥值（保存后仅显示掩码）"
              autoComplete="new-password"
              spellCheck={false}
              className={`${FIELD} pr-9 font-mono`}
              aria-label="MCP 密钥值"
            />
            <button
              type="button"
              onClick={() => setVisible((v) => !v)}
              aria-label={visible ? '隐藏密钥' : '显示密钥'}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
            >
              {visible ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
            </button>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={!name.trim() || !value.trim() || saveSecret.isPending}
            onClick={() => saveSecret.mutate({ secretName: name.trim(), secretValue: value })}
          >
            {saveSecret.isPending && <Spinner className="size-3" />}
            保存密钥
          </Button>
        </div>
        {(saveSecret.error || removeSecret.error) && <ErrorBox error={(saveSecret.error || removeSecret.error)!} />}
      </div>
    </div>
  )
}

function McpDefaultsBlock({ data, onUpdated }: { data: McpConfigResponse; onUpdated: (next: McpConfigResponse) => void }) {
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const serverDefaultTimeout = data.defaults.user_default_timeout != null ? String(data.defaults.user_default_timeout) : ''
  const serverConnectTimeout = data.defaults.user_connect_timeout != null ? String(data.defaults.user_connect_timeout) : ''
  const serverMaxChars = data.defaults.user_max_output_chars != null ? String(data.defaults.user_max_output_chars) : ''
  const [defaultTimeout, setDefaultTimeout] = useState(serverDefaultTimeout)
  const [connectTimeout, setConnectTimeout] = useState(serverConnectTimeout)
  const [maxChars, setMaxChars] = useState(serverMaxChars)
  const [dirty, setDirty] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)

  useEffect(() => {
    if (dirty) return
    setDefaultTimeout(serverDefaultTimeout)
    setConnectTimeout(serverConnectTimeout)
    setMaxChars(serverMaxChars)
  }, [dirty, serverDefaultTimeout, serverConnectTimeout, serverMaxChars])

  const save = useMutation({
    mutationFn: () =>
      api.saveMcpDefaults({
        default_timeout: defaultTimeout.trim() ? Number(defaultTimeout) : null,
        connect_timeout: connectTimeout.trim() ? Number(connectTimeout) : null,
        max_output_chars: maxChars.trim() ? Number(maxChars) : null,
      }),
    onSuccess: (next) => {
      onUpdated(next)
      setDirty(false)
      setSavedNotice(true)
      toast('已保存 MCP 全局默认参数')
    },
  })

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/35"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SlidersHorizontal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-xs font-semibold text-foreground">全局默认超时与输出截断</span>
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            调用 {data.defaults.default_timeout}s · 握手 {data.defaults.connect_timeout}s · 上限{' '}
            {data.defaults.max_output_chars.toLocaleString()} 字
          </span>
        </div>
        <ChevronDown className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      <Collapse open={open}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!save.isPending) save.mutate()
          }}
          className="space-y-3 border-t border-border p-4"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1">
              <span className="block text-xs text-muted-foreground">调用超时（秒）</span>
              <input
                type="number"
                min={1}
                max={3600}
                step="any"
                value={defaultTimeout}
                onChange={(e) => {
                  setDefaultTimeout(e.target.value)
                  setDirty(true)
                  setSavedNotice(false)
                }}
                placeholder={`默认 ${data.defaults.default_timeout}`}
                className={`${FIELD} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-xs text-muted-foreground">连接握手超时（秒）</span>
              <input
                type="number"
                min={1}
                max={3600}
                step="any"
                value={connectTimeout}
                onChange={(e) => {
                  setConnectTimeout(e.target.value)
                  setDirty(true)
                  setSavedNotice(false)
                }}
                placeholder={`默认 ${data.defaults.connect_timeout}`}
                className={`${FIELD} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-xs text-muted-foreground">单次返回上限（字符）</span>
              <input
                type="number"
                min={500}
                max={500000}
                step={1}
                value={maxChars}
                onChange={(e) => {
                  setMaxChars(e.target.value)
                  setDirty(true)
                  setSavedNotice(false)
                }}
                placeholder={`默认 ${data.defaults.max_output_chars}`}
                className={`${FIELD} font-mono`}
              />
            </label>
          </div>
          <div className="flex items-center gap-3">
            <Button type="submit" variant="secondary" size="xs" disabled={save.isPending}>
              {save.isPending && <Spinner className="size-3" />}
              保存默认参数
            </Button>
            {savedNotice && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-300">
                <Check className="size-3.5" aria-hidden />
                已保存
              </span>
            )}
          </div>
          {save.error && <ErrorBox error={save.error} />}
        </form>
      </Collapse>
    </div>
  )
}

function initialKv(map: Record<string, string>, masked: Record<string, string>): KvRow[] {
  const keys = Array.from(new Set([...Object.keys(map), ...Object.keys(masked)]))
  return keys.map((key, idx) => ({
    id: idx + 1,
    key,
    value: map[key] ?? '',
    masked: masked[key],
  }))
}

function McpServerModal({
  mode,
  server,
  onSaved,
  onClose,
}: {
  mode: 'create' | 'edit'
  server?: McpServer
  onSaved: (next: McpConfigResponse, savedName: string) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLFormElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const nextId = useRef(100)

  const [name, setName] = useState(server?.name ?? '')
  const [transport, setTransport] = useState<McpTransport>(server?.transport ?? 'stdio')
  const [enabled, setEnabled] = useState(server?.enabled ?? true)
  const [readOnly, setReadOnly] = useState(server?.read_only ?? true)
  const [strictReadOnly, setStrictReadOnly] = useState(server?.strict_read_only ?? false)
  const [command, setCommand] = useState(server?.command ?? '')
  const [argsText, setArgsText] = useState((server?.args ?? []).join('\n'))
  const [cwd, setCwd] = useState(server?.cwd ?? '')
  const [envRows, setEnvRows] = useState<KvRow[]>(() => initialKv(server?.env ?? {}, server?.masked_env ?? {}))
  const [url, setUrl] = useState(server?.url ?? '')
  const [urlTouched, setUrlTouched] = useState(false)
  const [headerRows, setHeaderRows] = useState<KvRow[]>(() => initialKv(server?.headers ?? {}, server?.masked_headers ?? {}))
  const [allowText, setAllowText] = useState((server?.allow_tools ?? []).join(', '))
  const [denyText, setDenyText] = useState((server?.deny_tools ?? []).join(', '))
  const [timeout, setTimeoutVal] = useState(server?.timeout != null ? String(server.timeout) : '')
  const [description, setDescription] = useState(server?.description ?? '')
  const [draftTest, setDraftTest] = useState<McpTestResult | null>(null)

  function buildPayload(): McpServerPayload {
    const env: Record<string, string> = {}
    const preserveEnv: string[] = []
    for (const row of envRows) {
      const k = row.key.trim()
      if (!k) continue
      if (!row.value && row.masked) {
        env[k] = ''
        preserveEnv.push(k)
      } else {
        env[k] = row.value
      }
    }

    const headers: Record<string, string> = {}
    const preserveHeaders: string[] = []
    for (const row of headerRows) {
      const k = row.key.trim()
      if (!k) continue
      if (!row.value && row.masked) {
        headers[k] = ''
        preserveHeaders.push(k)
      } else {
        headers[k] = row.value
      }
    }

    return {
      transport,
      enabled,
      read_only: readOnly,
      strict_read_only: readOnly && strictReadOnly,
      command: transport === 'stdio' ? command.trim() : null,
      args:
        transport === 'stdio'
          ? argsText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      cwd: transport === 'stdio' ? cwd.trim() || null : null,
      env: transport === 'stdio' ? env : {},
      preserve_env: transport === 'stdio' ? preserveEnv : [],
      url: transport !== 'stdio' ? url.trim() : null,
      preserve_url: transport !== 'stdio' && Boolean(server?.url_redacted && !urlTouched),
      headers: transport !== 'stdio' ? headers : {},
      preserve_headers: transport !== 'stdio' ? preserveHeaders : [],
      allow_tools: splitPatterns(allowText),
      deny_tools: splitPatterns(denyText),
      timeout: timeout.trim() ? Number(timeout) : null,
      connect_timeout: server?.connect_timeout ?? null,
      max_output_chars: server?.max_output_chars ?? null,
      description: description.trim(),
    }
  }

  const save = useMutation({
    mutationFn: () => api.saveMcpServer(name.trim(), buildPayload()),
    onSuccess: (next) => onSaved(next, name.trim()),
  })

  const test = useMutation({
    mutationFn: () =>
      api.testMcp({
        name: mode === 'edit' ? server?.name : undefined,
        server_name: name.trim() || 'draft',
        server: buildPayload(),
      }),
    onMutate: () => setDraftTest(null),
    onSuccess: (res) => setDraftTest(res),
  })

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!save.isPending && canSubmit) save.mutate()
  }

  const presence = usePresenceProps()
  const canSubmit =
    name.trim() !== '' &&
    (transport === 'stdio' ? command.trim() !== '' : url.trim() !== '' || Boolean(server?.url_redacted && !urlTouched))

  return createPortal(
    <div
      {...presence}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <form
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-modal-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onSubmit={onSubmit}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="mcp-modal-title" className="truncate text-base font-semibold text-foreground">
              {mode === 'create' ? '添加 MCP 服务' : `编辑 MCP 服务 · ${server?.name}`}
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              保存到用户级 <code className="font-mono">~/.log-agent/config.toml</code>，支持先测试连接再保存。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" type="button" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-xs font-medium text-foreground">服务名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={mode === 'edit'}
                placeholder="如 logs、metrics、k8s（不含 __）"
                className={`${FIELD} font-mono`}
                required
              />
            </label>
            <div className="space-y-1">
              <span className="block text-xs font-medium text-foreground">传输协议</span>
              <div className="relative grid grid-cols-3 gap-0.5 rounded-lg bg-muted p-0.5">
                <SegmentThumb active={transport} className="rounded-md" />
                {(['stdio', 'http', 'sse'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    data-segment={t}
                    aria-pressed={transport === t}
                    onClick={() => setTransport(t)}
                    className={`relative rounded-md px-2 py-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      transport === t ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t === 'stdio' ? 'stdio' : t.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {transport === 'stdio' ? (
            <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="block text-xs font-medium text-foreground">启动命令（command）</span>
                  <input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="如 uvx、npx、python"
                    className={`${FIELD} font-mono`}
                    required
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs font-medium text-foreground">工作目录（cwd，可选）</span>
                  <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="默认当前目录" className={`${FIELD} font-mono`} />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="block text-xs font-medium text-foreground">命令参数（args，每行一个）</span>
                <textarea
                  rows={2}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={'your-mcp-server\n--read-only'}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                />
              </label>
              <KvEditor
                label="环境变量（env）"
                hint="敏感值建议写成 ${VAR_NAME}，保存后可在设置页「MCP 密钥管理」中单独录入"
                rows={envRows}
                onChange={setEnvRows}
                onAdd={() => {
                  nextId.current += 1
                  setEnvRows((prev) => [...prev, { id: nextId.current, key: '', value: '' }])
                }}
              />
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
              <label className="block space-y-1">
                <span className="block text-xs font-medium text-foreground">
                  服务地址（URL）
                  {server?.url_redacted && !urlTouched && (
                    <span className="ml-2 font-normal text-amber-700 dark:text-amber-300">（地址中含已脱敏凭据，不修改则保留原值）</span>
                  )}
                </span>
                <input
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value)
                    setUrlTouched(true)
                  }}
                  placeholder={transport === 'http' ? 'https://mcp.example.com/mcp' : 'https://mcp.example.com/sse'}
                  className={`${FIELD} font-mono`}
                  required
                />
              </label>
              <KvEditor
                label="请求头（headers）"
                hint="如 Authorization = Bearer ${METRICS_TOKEN}，密钥可在设置页「MCP 密钥管理」中单独录入"
                rows={headerRows}
                onChange={setHeaderRows}
                onAdd={() => {
                  nextId.current += 1
                  setHeaderRows((prev) => [...prev, { id: nextId.current, key: '', value: '' }])
                }}
              />
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-xs font-medium text-foreground">简介（给模型看，可选）</span>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="如：生产集群日志查询"
                className={FIELD}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-xs font-medium text-foreground">调用超时（秒，可选）</span>
              <input
                type="number"
                min={1}
                max={3600}
                step="any"
                value={timeout}
                onChange={(e) => setTimeoutVal(e.target.value)}
                placeholder="留空使用全局默认"
                className={FIELD}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-xs font-medium text-foreground">允许工具白名单（allow_tools）</span>
              <input
                value={allowText}
                onChange={(e) => setAllowText(e.target.value)}
                placeholder="逗号分隔通配符，如 query_*, get_*"
                className={`${FIELD} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className="block text-xs font-medium text-foreground">禁止工具黑名单（deny_tools）</span>
              <input
                value={denyText}
                onChange={(e) => setDenyText(e.target.value)}
                placeholder="逗号分隔通配符，如 *_admin, delete_*"
                className={`${FIELD} font-mono`}
              />
            </label>
          </div>

          <div className="space-y-3 rounded-xl border border-border bg-muted/20 px-4 py-3">
            <Switch checked={enabled} onChange={setEnabled} label="默认启用" hint="新建分析时自动预选此 MCP 服务" />
            <Switch checked={readOnly} onChange={setReadOnly} label="只读保护（推荐）" hint="自动拦截破坏性或疑似写操作的工具" />
            {readOnly && (
              <Switch
                checked={strictReadOnly}
                onChange={setStrictReadOnly}
                label="严格只读"
                hint="仅放行显式声明 readOnlyHint=true 或命中 allow_tools 的工具"
              />
            )}
          </div>

          {draftTest && <TestResultBanner result={draftTest} />}
          {(test.error || save.error) && <ErrorBox error={(test.error || save.error)!} />}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-5 py-3.5">
          <Button type="button" variant="secondary" disabled={!canSubmit || test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? <Spinner className="size-3.5" /> : <PlugZap className="size-3.5" aria-hidden />}
            测试连接
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit || save.isPending}>
              {save.isPending && <Spinner />}
              保存
            </Button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  )
}

function KvEditor({
  label,
  hint,
  rows,
  onChange,
  onAdd,
}: {
  label: string
  hint: string
  rows: KvRow[]
  onChange: (next: KvRow[]) => void
  onAdd: () => void
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <button type="button" onClick={onAdd} className="inline-flex items-center gap-1 text-xs text-brand-strong hover:underline">
          <Plus className="size-3" aria-hidden />
          添加一项
        </button>
      </div>
      {rows.length > 0 && (
        <div className="space-y-1.5">
          {rows.map((row) => (
            <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-1.5">
              <input
                value={row.key}
                aria-label={`${label}键名`}
                onChange={(e) => onChange(rows.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))}
                placeholder="键名"
                className={inputClass('sm', 'font-mono text-xs')}
              />
              <input
                value={row.value}
                aria-label={`${label}值`}
                onChange={(e) => onChange(rows.map((r) => (r.id === row.id ? { ...r, value: e.target.value, masked: undefined } : r)))}
                placeholder={row.masked ? `已保存（${row.masked}），留空保留原值` : '值或 ${VAR_NAME}'}
                className={inputClass('sm', 'font-mono text-xs')}
              />
              <button
                type="button"
                onClick={() => onChange(rows.filter((r) => r.id !== row.id))}
                aria-label="移除"
                className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">{hint}</p>
    </div>
  )
}
