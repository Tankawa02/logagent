import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { Check, CircleAlert, Cpu, Eye, EyeOff, FolderCog, Lock, PlugZap, RefreshCw, SlidersHorizontal } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useToast } from '../components/Feedback'
import { McpSettingsSection } from '../components/McpSettingsSection'
import { isGoogleModel, isUnknownModel, ModelCombobox, normalizeModel } from '../components/ModelCombobox'
import { Presence, usePresenceProps } from '../components/Presence'
import { SegmentThumb } from '../components/SegmentThumb'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, ErrorBox, FormSkeleton, inputClass, Kbd, Notice, Spinner, Switch } from '../components/ui'
import { api } from '../lib/api'
import { invalidateSettings } from '../lib/query-keys'
import { hasActiveModal, hasMod, MOD } from '../lib/shortcuts'
import type {
  ApiKeyInfo,
  ConnectionTestResult,
  McpConfigResponse,
  Meta,
  ModelList,
  SettingField,
  SettingKey,
  Settings,
  SettingsUpdate,
  SettingValue,
} from '../lib/types'

const FIELD = inputClass('md')

type TabId = 'model' | 'mcp' | 'behavior'

const TABS: { id: TabId; label: string }[] = [
  { id: 'model', label: '模型与连接' },
  { id: 'mcp', label: 'MCP 数据源' },
  { id: 'behavior', label: '分析与智能' },
]

const HASH_TO_TAB: Record<string, TabId> = {
  connection: 'model',
  tiering: 'model',
  request: 'model',
  model: 'model',
  mcp: 'mcp',
  defaults: 'behavior',
  experience: 'behavior',
  behavior: 'behavior',
}

const MODEL_KEYS: ReadonlySet<SettingKey> = new Set([
  'model',
  'subagent_model',
  'post_model',
  'fallback_models',
  'base_url',
  'google_base_url',
  'timeout',
  'max_retries',
])

const BEHAVIOR_KEYS: ReadonlySet<SettingKey> = new Set(['timezone', 'memory', 'experience_reflection'])

const KEYS: SettingKey[] = [
  'model',
  'subagent_model',
  'post_model',
  'fallback_models',
  'base_url',
  'google_base_url',
  'timeout',
  'max_retries',
  'timezone',
  'memory',
  'experience_reflection',
]

type ProviderId = 'openai' | 'google_genai'

/** 开关类配置：页面上用 'true' / 'false' 表示，'' 表示沿用默认值 */
const SWITCH_KEYS: ReadonlySet<SettingKey> = new Set(['experience_reflection'])

function isOn(value: SettingValue): boolean {
  if (typeof value === 'boolean') return value
  return ['on', 'true', '1', 'yes'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  )
}

function splitModels(value: string) {
  return value.split(/[\s,]+/).filter(Boolean)
}

const MEMORY_OPTIONS = [
  { value: 'suggest', label: '主动建议', badge: '推荐', hint: '从对话里提议值得记住的内容，由你确认' },
  { value: 'explicit', label: '只记明确要求的', hint: '只有你说“记住…”时才保存' },
  { value: 'off', label: '关闭', hint: '不读取也不保存长期记忆' },
]

const MEMORY_LABELS: Record<string, string> = {
  suggest: '主动建议',
  explicit: '仅显式记住',
  off: '关闭记忆',
}

type Draft = Record<SettingKey, string>

function text(value: SettingValue): string {
  return value === null || value === undefined ? '' : String(value)
}

function initialDraft(settings: Settings): Draft {
  return Object.fromEntries(
    KEYS.map((key) => {
      const field = settings.fields[key]
      const value = field.locked ? field.effective : field.value
      if (SWITCH_KEYS.has(key)) return [key, value === null || value === undefined || value === '' ? '' : String(isOn(value))]
      return [key, text(value)]
    }),
  ) as Draft
}

export function SettingsPage() {
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: 0 })
  const mcp = useQuery({ queryKey: ['mcp'], queryFn: api.mcp, staleTime: 30_000 })
  const location = useLocation()
  const hashTarget = (location.hash || '').replace(/^#/, '')
  const [activeTab, setActiveTab] = useState<TabId>(() => HASH_TO_TAB[hashTarget] ?? 'model')
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const mapped = HASH_TO_TAB[hashTarget]
    if (mapped) setActiveTab(mapped)
  }, [hashTarget])

  const selectTab = useCallback((next: TabId) => {
    setActiveTab(next)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [])

  if (settings.isLoading) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <TopBar>
          <TopBarTitle>设置</TopBarTitle>
        </TopBar>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6">
            <FormSkeleton fields={8} label="加载设置" />
          </div>
        </div>
      </div>
    )
  }

  if (settings.error || !settings.data) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <TopBar>
          <TopBarTitle>设置</TopBarTitle>
        </TopBar>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
            <ErrorBox error={settings.error ?? new Error('无法读取设置')} />
          </div>
        </div>
      </div>
    )
  }

  return <SettingsWorkspace settings={settings.data} mcp={mcp.data} activeTab={activeTab} onSelectTab={selectTab} scrollRef={scrollRef} />
}

function SettingsWorkspace({
  settings,
  mcp,
  activeTab,
  onSelectTab,
  scrollRef,
}: {
  settings: Settings
  mcp: McpConfigResponse | undefined
  activeTab: TabId
  onSelectTab: (tab: TabId) => void
  scrollRef: React.RefObject<HTMLDivElement | null>
}) {
  const client = useQueryClient()
  const toast = useToast()
  const initial = useMemo(() => initialDraft(settings), [settings])
  const [draft, setDraft] = useState<Draft>(initial)
  const [apiKey, setApiKey] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [googleApiKey, setGoogleApiKey] = useState('')
  const [clearGoogleKey, setClearGoogleKey] = useState(false)
  const [previewedModels, setPreviewedModels] = useState<string[] | null>(null)
  const [credProvider, setCredProvider] = useState<ProviderId>(() =>
    isGoogleModel(initial.model || text(settings.fields.model.effective)) || (!settings.api_key.set && settings.google_api_key.set)
      ? 'google_genai'
      : 'openai',
  )
  const prevInitialRef = useRef(initial)
  const { fields } = settings

  useEffect(() => {
    const prev = prevInitialRef.current
    if (prev === initial) return
    prevInitialRef.current = initial
    setDraft((curr) => {
      const next = { ...curr }
      for (const key of KEYS) {
        if (curr[key].trim() === prev[key].trim()) next[key] = initial[key]
      }
      return next
    })
  }, [initial])

  const set = (key: SettingKey) => (value: string) => {
    setDraft((d) => ({ ...d, [key]: value }))
  }

  const changed = KEYS.filter((key) => !fields[key].locked && draft[key].trim() !== initial[key].trim())
  const openaiKeyChanged = !settings.api_key.locked && (apiKey.trim() !== '' || clearKey)
  const googleKeyChanged = !settings.google_api_key.locked && (googleApiKey.trim() !== '' || clearGoogleKey)
  const keyChanged = openaiKeyChanged || googleKeyChanged
  const dirtyCount = changed.length + (openaiKeyChanged ? 1 : 0) + (googleKeyChanged ? 1 : 0)
  const dirty = dirtyCount > 0
  const modelDirty = keyChanged || changed.some((k) => MODEL_KEYS.has(k))
  const behaviorDirty = changed.some((k) => BEHAVIOR_KEYS.has(k))
  const openaiCredDirty = openaiKeyChanged || changed.includes('base_url')
  const googleCredDirty = googleKeyChanged || changed.includes('google_base_url')

  const models = useQuery({ queryKey: ['models'], queryFn: api.models, staleTime: 300_000, enabled: settings.can_chat })
  const refreshModels = useMutation({
    mutationFn: (_notify?: boolean) =>
      api.previewModels({
        base_url: fields.base_url.locked || !changed.includes('base_url') ? undefined : draft.base_url.trim(),
        api_key: clearKey ? undefined : apiKey.trim() || undefined,
        google_base_url: fields.google_base_url.locked || !changed.includes('google_base_url') ? undefined : draft.google_base_url.trim(),
        google_api_key: clearGoogleKey ? undefined : googleApiKey.trim() || undefined,
      }),
    onSuccess: (res, notify) => {
      setPreviewedModels(res.models)
      if (!changed.includes('base_url') && !changed.includes('google_base_url') && !keyChanged) {
        client.setQueryData(['models'], { default: res.default, models: res.models })
      }
      if (notify) {
        const openaiN = res.counts?.openai ?? 0
        const googleN = res.counts?.google_genai ?? 0
        if (res.models.length === 0) {
          toast('接口未返回模型列表，可直接手动输入模型名')
        } else {
          const parts = [openaiN ? `OpenAI ${openaiN}` : '', googleN ? `Google ${googleN}` : ''].filter(Boolean)
          toast(`已拉取 ${res.models.length} 个模型${parts.length ? `（${parts.join(' · ')}）` : ''}`)
        }
      }
    },
    onError: (err, notify) => {
      if (notify) toast(err instanceof Error ? err.message : '拉取模型列表失败')
    },
  })

  const mainModel = draft.model.trim() || text(fields.model.effective) || text(fields.model.default)
  const mainIsGoogle = isGoogleModel(mainModel)
  const activeProvider: ProviderId = mainIsGoogle ? 'google_genai' : 'openai'
  // 收尾模型留空时沿用子代理模型，子代理也没配才用主模型（与 agent._post_models 一致）
  const postDefault = draft.subagent_model.trim() || mainModel
  const effectiveOpenaiGateway = draft.base_url.trim() || text(fields.base_url.effective) || 'OpenAI 官方接口'
  const effectiveGoogleGateway = draft.google_base_url.trim() || text(fields.google_base_url.effective) || 'Google Gemini 官方接口'
  const effectiveGateway = mainIsGoogle ? effectiveGoogleGateway : effectiveOpenaiGateway
  const activeKeyInfo = mainIsGoogle ? settings.google_api_key : settings.api_key
  const effectiveMemory = draft.memory || text(fields.memory.effective) || 'suggest'
  const effectiveReflection =
    draft.experience_reflection === ''
      ? isOn(fields.experience_reflection.effective ?? fields.experience_reflection.default)
      : draft.experience_reflection === 'true'
  const effectiveTimezone = draft.timezone.trim() || text(fields.timezone.effective) || 'UTC'

  const test = useMutation<ConnectionTestResult>({
    mutationFn: () =>
      api.testConnection({
        model: draft.model.trim() || undefined,
        provider: activeProvider,
        // 未改动 base_url 时传 undefined，由服务端直接使用当前生效配置（避免覆盖项目配置或回传脱敏占位文案）
        base_url: fields.base_url.locked || !changed.includes('base_url') ? undefined : draft.base_url.trim(),
        api_key: clearKey ? undefined : apiKey.trim() || undefined,
        google_base_url: fields.google_base_url.locked || !changed.includes('google_base_url') ? undefined : draft.google_base_url.trim(),
        google_api_key: clearGoogleKey ? undefined : googleApiKey.trim() || undefined,
      }),
    onSuccess: (res) => {
      if (res.ok) refreshModels.mutate(false)
    },
  })

  // 模型列表是按已保存的接口地址拉的；正在改地址或 Key 时列表可能对不上，先不拦
  const validateModel = !changed.includes('base_url') && !changed.includes('google_base_url') && !keyChanged
  const modelOptions = previewedModels ?? models.data?.models ?? []
  const modelsLoading = models.isFetching || refreshModels.isPending
  const checkModels = validateModel && !modelsLoading
  const testedOkModel = test.data?.ok ? normalizeModel(test.data.model) : null
  const modelVerifiedByTest = Boolean(testedOkModel && draft.model.trim() && normalizeModel(draft.model) === testedOkModel)
  const modelUnknown = checkModels && !modelVerifiedByTest && changed.includes('model') && isUnknownModel(draft.model, modelOptions)
  const subagentUnknown = checkModels && changed.includes('subagent_model') && isUnknownModel(draft.subagent_model, modelOptions)
  const postUnknown = checkModels && changed.includes('post_model') && isUnknownModel(draft.post_model, modelOptions)
  const unknownFallbacks =
    checkModels && changed.includes('fallback_models')
      ? splitModels(draft.fallback_models).filter((m) => isUnknownModel(m, modelOptions))
      : []
  const invalidModel = modelUnknown || subagentUnknown || postUnknown || unknownFallbacks.length > 0
  const invalidModelLabel = modelUnknown ? '主分析模型' : subagentUnknown ? '子代理模型' : postUnknown ? '收尾模型' : '备用模型'

  const save = useMutation({
    mutationFn: () => {
      const body: SettingsUpdate = { values: {} }
      for (const key of changed) {
        const raw = draft[key].trim()
        body.values[key] =
          raw === '' ? null : SWITCH_KEYS.has(key) ? raw === 'true' : key === 'timeout' || key === 'max_retries' ? Number(raw) : raw
      }
      if (clearKey) body.clear_api_key = true
      else if (apiKey.trim()) body.api_key = apiKey.trim()
      if (clearGoogleKey) body.clear_google_api_key = true
      else if (googleApiKey.trim()) body.google_api_key = googleApiKey.trim()
      return api.saveSettings(body)
    },
    onSuccess: (next) => {
      const nextDefault = text(next.fields.model.effective) || text(next.fields.model.default)
      setDraft(initialDraft(next))
      setApiKey('')
      setClearKey(false)
      setGoogleApiKey('')
      setClearGoogleKey(false)
      client.setQueryData(['settings'], next)
      client.setQueryData<Meta>(['meta'], (prev) =>
        prev ? { ...prev, can_chat: next.can_chat, default_model: nextDefault || prev.default_model } : prev,
      )
      client.setQueryData<ModelList>(['models'], (prev) =>
        prev || previewedModels ? { default: nextDefault || prev?.default || '', models: previewedModels ?? prev?.models ?? [] } : prev,
      )
      setPreviewedModels(null)
      invalidateSettings(client)
      toast('设置已保存，立即生效')
    },
  })

  const submitSave = useCallback(() => {
    if (dirty && !invalidModel && !save.isPending) save.mutate()
  }, [dirty, invalidModel, save])

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    submitSave()
  }

  function reset() {
    setDraft(initial)
    setApiKey('')
    setClearKey(false)
    setGoogleApiKey('')
    setClearGoogleKey(false)
    setPreviewedModels(null)
    save.reset()
  }

  // ⌘S / Ctrl+S 快捷保存（不在弹窗内时触发）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!hasMod(event) || event.key.toLowerCase() !== 's' || hasActiveModal()) return
      if (!dirty) return
      event.preventDefault()
      submitSave()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dirty, submitSave])

  const mcpServers = mcp?.servers ?? []
  const mcpDefaultActive = mcpServers.filter((s) => s.enabled && s.default_active).length
  const mcpSummary =
    mcp === undefined
      ? '读取中…'
      : mcpServers.length === 0
        ? '暂未配置'
        : mcpDefaultActive > 0
          ? `${mcpDefaultActive} 个默认启用 · 共 ${mcpServers.length} 个`
          : `共 ${mcpServers.length} 个 · 按需勾选`

  const showFloatingBar = dirty || invalidModel || Boolean(save.error)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar>
        <TopBarTitle>设置</TopBarTitle>
        {test.data?.ok ? (
          <Badge tone="green" size="xs" dot className="tabular-nums">
            已连接 · {test.data.latency}s
          </Badge>
        ) : !settings.can_chat ? (
          <Badge tone="amber" size="xs" dot>
            待配置 API Key
          </Badge>
        ) : null}
      </TopBar>

      {/* Vercel 风格顶部分类标签栏 */}
      <div className="shrink-0 border-b border-border bg-background/85 px-4 backdrop-blur sm:px-6">
        <div
          role="tablist"
          aria-label="设置分类"
          className="mx-auto flex max-w-4xl items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id
            const tabDirty = (tab.id === 'model' && modelDirty) || (tab.id === 'behavior' && behaviorDirty)
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectTab(tab.id)}
                className={`relative inline-flex shrink-0 items-center gap-1.5 px-3.5 py-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                  active
                    ? 'font-medium text-foreground after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <span>{tab.label}</span>
                {tab.id === 'mcp' && mcp && (
                  <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[10px] font-medium tabular-nums text-muted-foreground">
                    {mcpServers.length}
                  </span>
                )}
                {tabDirty && <span aria-label="有未保存修改" className="size-1.5 rounded-full bg-amber-500" />}
              </button>
            )
          })}
        </div>
      </div>

      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 pb-24 sm:px-6">
          {/* 顶部三联运行态摘要卡 */}
          <div className="grid gap-3 sm:grid-cols-3">
            <KpiCard
              icon={<Cpu className="size-3.5" aria-hidden />}
              label="主分析模型"
              active={activeTab === 'model'}
              onClick={() => onSelectTab('model')}
              badge={
                test.data?.ok ? (
                  <Badge tone="green" size="xs" dot className="tabular-nums">
                    {test.data.latency}s
                  </Badge>
                ) : settings.can_chat ? (
                  <Badge tone="green" size="xs" dot>
                    已就绪
                  </Badge>
                ) : (
                  <Badge tone="amber" size="xs" dot>
                    未设 Key
                  </Badge>
                )
              }
              value={<span className="font-mono">{mainModel || '未配置'}</span>}
            />
            <KpiCard
              icon={<PlugZap className="size-3.5" aria-hidden />}
              label="MCP 数据源"
              active={activeTab === 'mcp'}
              onClick={() => onSelectTab('mcp')}
              badge={
                <Badge tone="blue" size="xs">
                  即时生效
                </Badge>
              }
              value={mcpSummary}
            />
            <KpiCard
              icon={<SlidersHorizontal className="size-3.5" aria-hidden />}
              label="记忆与复盘"
              active={activeTab === 'behavior'}
              onClick={() => onSelectTab('behavior')}
              badge={
                <Badge tone={effectiveReflection ? 'green' : 'gray'} size="xs" dot={effectiveReflection}>
                  {effectiveReflection ? '复盘开' : '复盘关'}
                </Badge>
              }
              value={`${MEMORY_LABELS[effectiveMemory] ?? effectiveMemory} · ${effectiveTimezone}`}
            />
          </div>

          {!settings.can_chat && !settings.read_only && !keyChanged && (
            <Notice tone="amber" className="flex items-start gap-2.5">
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>还没有可用的 API Key，暂时不能新建分析。在「模型与连接」填写 Key 并保存后即可使用。</span>
            </Notice>
          )}
          {settings.read_only && (
            <div className="rounded-xl border border-border bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
              当前 serve 以 --read-only 启动：可以修改并保存配置，但本次运行不会提供提问功能。
            </div>
          )}

          {/* Tab 1: 模型与连接 */}
          {activeTab === 'model' && (
            <form onSubmit={onSubmit} className="animate-tab-in space-y-5 motion-reduce:animate-none">
              <ConnectionHealthCard
                settings={settings}
                provider={activeProvider}
                keyInfo={activeKeyInfo}
                mainModel={mainModel}
                gateway={effectiveGateway}
                test={test}
              />

              <Panel
                id="connection"
                title="连接凭证"
                headerRight={
                  <div role="group" aria-label="模型提供商" className="relative grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5">
                    <SegmentThumb active={credProvider} className="rounded-md" />
                    {(
                      [
                        { id: 'openai', label: 'OpenAI 兼容', configured: settings.api_key.set, dirty: openaiCredDirty },
                        { id: 'google_genai', label: 'Google Gemini', configured: settings.google_api_key.set, dirty: googleCredDirty },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        data-segment={item.id}
                        aria-pressed={credProvider === item.id}
                        onClick={() => setCredProvider(item.id)}
                        className={`relative inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                          credProvider === item.id ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span
                          aria-hidden
                          className={`size-1.5 rounded-full ${
                            item.dirty ? 'bg-amber-500' : item.configured ? 'bg-emerald-500' : 'bg-muted-foreground/35'
                          }`}
                        />
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                }
              >
                {credProvider === 'openai' ? (
                  <>
                    <ApiKeyField
                      keyInfo={settings.api_key}
                      label="API Key"
                      placeholder="sk-..."
                      envName="OPENAI_API_KEY"
                      value={apiKey}
                      onChange={(v) => {
                        setApiKey(v)
                        setClearKey(false)
                      }}
                      clear={clearKey}
                      onClear={() => {
                        setApiKey('')
                        setClearKey((v) => !v)
                      }}
                    />
                    <Row
                      label="接口地址"
                      field={fields.base_url}
                      hint="OpenAI 兼容网关，如 https://llm-gateway.example.com/v1。留空使用 OpenAI 官方接口。"
                    >
                      {(id) => (
                        <input
                          id={id}
                          value={draft.base_url}
                          onChange={(e) => set('base_url')(e.target.value)}
                          disabled={fields.base_url.locked}
                          placeholder="留空使用 OpenAI 官方接口"
                          inputMode="url"
                          autoComplete="off"
                          spellCheck={false}
                          className={`${FIELD} font-mono sm:max-w-md`}
                        />
                      )}
                    </Row>
                  </>
                ) : (
                  <>
                    <ApiKeyField
                      keyInfo={settings.google_api_key}
                      label="Google API Key"
                      placeholder="AIza..."
                      envName={settings.google_api_key.env || 'GOOGLE_API_KEY'}
                      envHint="GOOGLE_API_KEY（或 GEMINI_API_KEY）"
                      value={googleApiKey}
                      onChange={(v) => {
                        setGoogleApiKey(v)
                        setClearGoogleKey(false)
                      }}
                      clear={clearGoogleKey}
                      onClear={() => {
                        setGoogleApiKey('')
                        setClearGoogleKey((v) => !v)
                      }}
                    />
                    <Row
                      label="Google 接口地址"
                      field={fields.google_base_url}
                      hint="Google Gemini 协议网关（基于 langchain-google-genai），如 https://your-gateway.example.com 或带 /v1beta 后缀。留空使用 Google 官方接口。"
                    >
                      {(id) => (
                        <input
                          id={id}
                          value={draft.google_base_url}
                          onChange={(e) => set('google_base_url')(e.target.value)}
                          disabled={fields.google_base_url.locked}
                          placeholder="留空使用 Google Gemini 官方接口"
                          inputMode="url"
                          autoComplete="off"
                          spellCheck={false}
                          className={`${FIELD} font-mono sm:max-w-md`}
                        />
                      )}
                    </Row>
                    {!mainIsGoogle && !fields.model.locked && (settings.google_api_key.set || googleApiKey.trim() !== '') && (
                      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/25 px-4 py-2.5 text-xs text-muted-foreground">
                        <span>
                          当前主分析模型仍为 <code className="font-mono text-foreground">{mainModel}</code>；如需默认走 Google
                          Gemini，可一键切换。
                        </span>
                        <Button type="button" variant="secondary" size="xs" onClick={() => set('model')('google_genai:gemini-2.5-pro')}>
                          设为 google_genai:gemini-2.5-pro
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </Panel>

              <Panel
                id="tiering"
                title="三级模型分层与请求策略"
                headerRight={
                  <div className="flex items-center gap-2">
                    <span className="hidden text-[11px] text-muted-foreground sm:inline">支持 OpenAI 与 Google 混搭分流</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => refreshModels.mutate(true)}
                      disabled={refreshModels.isPending || (!settings.can_chat && !apiKey.trim() && !googleApiKey.trim())}
                    >
                      <RefreshCw className={`size-3 ${refreshModels.isPending ? 'animate-spin' : ''}`} aria-hidden />
                      <span>拉取模型</span>
                    </Button>
                  </div>
                }
              >
                <div className="grid gap-3 p-4 md:grid-cols-3">
                  <TierCard
                    label="主分析模型"
                    roleBadge={
                      <Badge tone="blue" size="xs">
                        核心
                      </Badge>
                    }
                    field={fields.model}
                    hint="负责根因推理与结论生成，支持 openai: 与 google_genai: 前缀（如 google_genai:gemini-2.5-pro）"
                  >
                    {(id) =>
                      fields.model.locked ? (
                        <input id={id} value={draft.model} disabled className={`${FIELD} font-mono`} />
                      ) : (
                        <ModelCombobox
                          id={id}
                          value={draft.model}
                          onChange={set('model')}
                          options={modelOptions}
                          defaultModel={text(fields.model.default)}
                          loading={modelsLoading}
                          validate={validateModel && !modelVerifiedByTest && changed.includes('model')}
                          className={`${FIELD} font-mono`}
                        />
                      )
                    }
                  </TierCard>

                  <TierCard
                    label="子代理模型"
                    roleBadge={
                      <Badge tone="gray" size="xs">
                        取证
                      </Badge>
                    }
                    field={fields.subagent_model}
                    hint="翻日志与查源码片段，适合更便宜更快的模型；留空同主模型"
                  >
                    {(id) =>
                      fields.subagent_model.locked ? (
                        <input id={id} value={draft.subagent_model} disabled className={`${FIELD} font-mono`} />
                      ) : (
                        <ModelCombobox
                          id={id}
                          value={draft.subagent_model}
                          onChange={set('subagent_model')}
                          options={modelOptions}
                          defaultModel={mainModel}
                          loading={modelsLoading}
                          validate={validateModel && changed.includes('subagent_model')}
                          className={`${FIELD} font-mono`}
                        />
                      )
                    }
                  </TierCard>

                  <TierCard
                    label="收尾模型"
                    roleBadge={
                      <Badge tone="gray" size="xs">
                        整理
                      </Badge>
                    }
                    field={fields.post_model}
                    hint="结构化整理、证据回查与经验复盘；留空沿用子代理模型"
                  >
                    {(id) =>
                      fields.post_model.locked ? (
                        <input id={id} value={draft.post_model} disabled className={`${FIELD} font-mono`} />
                      ) : (
                        <ModelCombobox
                          id={id}
                          value={draft.post_model}
                          onChange={set('post_model')}
                          options={modelOptions}
                          defaultModel={postDefault}
                          loading={modelsLoading}
                          validate={validateModel && changed.includes('post_model')}
                          className={`${FIELD} font-mono`}
                        />
                      )
                    }
                  </TierCard>
                </div>

                <div className="divide-y divide-border">
                  <Row
                    label="备用模型"
                    field={fields.fallback_models}
                    hint="主模型重试后仍失败（限流、5xx、超时）时按顺序切换，主/子代理都生效。逗号分隔，最多 5 个。"
                  >
                    {(id) => (
                      <>
                        <input
                          id={id}
                          value={draft.fallback_models}
                          onChange={(e) => set('fallback_models')(e.target.value)}
                          disabled={fields.fallback_models.locked}
                          placeholder="不配置"
                          autoComplete="off"
                          spellCheck={false}
                          aria-invalid={unknownFallbacks.length > 0 || undefined}
                          className={`${FIELD} font-mono ${unknownFallbacks.length ? 'border-red-400! dark:border-red-700!' : ''}`}
                        />
                        {unknownFallbacks.length > 0 && (
                          <p className="text-xs text-red-600 dark:text-red-400">
                            模型列表里没有：<span className="font-mono">{unknownFallbacks.join(', ')}</span>
                          </p>
                        )}
                      </>
                    )}
                  </Row>

                  {/* 请求超时 & 自动重试合并为紧凑双列 */}
                  <div id="request" className="grid gap-2 px-4 py-4 sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-6">
                    <div className="sm:pt-1">
                      <span className="text-[13px] font-medium text-foreground">请求策略</span>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">单次模型请求超时与失败自动重试</p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <CompactNumberField
                        label="超时（秒）"
                        field={fields.timeout}
                        value={draft.timeout}
                        onChange={set('timeout')}
                        min={1}
                        max={3600}
                        step="any"
                        hint="范围 1–3600"
                      />
                      <CompactNumberField
                        label="自动重试（次）"
                        field={fields.max_retries}
                        value={draft.max_retries}
                        onChange={set('max_retries')}
                        min={0}
                        max={10}
                        step={1}
                        hint="范围 0–10"
                      />
                    </div>
                  </div>
                </div>
              </Panel>

              <ConfigPathsFooter settings={settings} />
            </form>
          )}

          {/* Tab 2: MCP 数据源（独立表单，即时生效） */}
          {activeTab === 'mcp' && (
            <div className="animate-tab-in motion-reduce:animate-none">
              <McpSettingsSection />
            </div>
          )}

          {/* Tab 3: 分析与智能 */}
          {activeTab === 'behavior' && (
            <form onSubmit={onSubmit} className="animate-tab-in space-y-5 motion-reduce:animate-none">
              <Panel
                id="defaults"
                title="长期记忆策略"
                caption="影响之后新开始的提问"
                badge={
                  fields.memory.source !== 'default' && fields.memory.source !== 'user' ? (
                    <Badge tone={fields.memory.locked ? 'gray' : 'amber'} size="xs">
                      {SOURCE_LABEL[fields.memory.source]}
                    </Badge>
                  ) : undefined
                }
              >
                <div className="space-y-3 p-4">
                  <div role="radiogroup" aria-label="长期记忆策略" className="grid gap-3 sm:grid-cols-3">
                    {MEMORY_OPTIONS.map((opt) => {
                      const current = draft.memory || 'suggest'
                      const selected = current === opt.value
                      return (
                        <label
                          key={opt.value}
                          className={`relative flex flex-col justify-between gap-2 rounded-xl border p-3.5 transition-colors focus-within:ring-2 focus-within:ring-ring/40 ${
                            fields.memory.locked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                          } ${
                            selected
                              ? 'border-primary bg-brand-soft/45 ring-1 ring-primary/20'
                              : 'border-border bg-background/60 hover:border-input hover:bg-muted/40'
                          }`}
                        >
                          <input
                            type="radio"
                            name="memory-mode"
                            value={opt.value}
                            checked={selected}
                            disabled={fields.memory.locked}
                            onChange={() => set('memory')(opt.value)}
                            className="sr-only"
                          />
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                              {opt.label}
                              {opt.badge && (
                                <Badge tone="blue" size="xs">
                                  {opt.badge}
                                </Badge>
                              )}
                            </span>
                            <span
                              aria-hidden
                              className={`flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                                selected ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background'
                              }`}
                            >
                              {selected && <Check className="size-2.5 stroke-[3]" />}
                            </span>
                          </div>
                          <p className="text-xs leading-5 text-muted-foreground">{opt.hint}</p>
                        </label>
                      )
                    })}
                  </div>
                  {fields.memory.source !== 'default' && fields.memory.source !== 'user' && <SourceNote field={fields.memory} />}
                </div>
              </Panel>

              <Panel id="experience" title="分析默认值与在线复盘" caption="时区与经验自演化">
                <Row label="默认时区" field={fields.timezone} hint="日志时间不带时区时按这个时区解释，如 Asia/Shanghai 或 +08:00。">
                  {(id) => (
                    <input
                      id={id}
                      value={draft.timezone}
                      onChange={(e) => set('timezone')(e.target.value)}
                      disabled={fields.timezone.locked}
                      placeholder="默认 UTC"
                      autoComplete="off"
                      spellCheck={false}
                      className={`${FIELD} font-mono sm:max-w-xs`}
                    />
                  )}
                </Row>
                <Row
                  label="在线经验复盘"
                  field={fields.experience_reflection}
                  hint={
                    <>
                      每轮结束后多一次收尾模型调用，给用到的经验投票并在证据回查通过时提炼候选经验（需在
                      <Link to="/experience" className="mx-0.5 text-brand-strong hover:underline">
                        排查经验
                      </Link>
                      页确认后生效）。影响之后新开始的提问。
                    </>
                  }
                >
                  {(id) => {
                    const field = fields.experience_reflection
                    const checked =
                      draft.experience_reflection === '' ? isOn(field.effective ?? field.default) : draft.experience_reflection === 'true'
                    return (
                      <Switch
                        id={id}
                        checked={checked}
                        disabled={field.locked}
                        onChange={(next) =>
                          set('experience_reflection')(
                            next ? 'true' : initial.experience_reflection === '' && !isOn(field.effective ?? field.default) ? '' : 'false',
                          )
                        }
                        label={checked ? '已开启' : '已关闭'}
                      />
                    )
                  }}
                </Row>
              </Panel>

              <ConfigPathsFooter settings={settings} />
            </form>
          )}
        </div>

        {/* 悬浮毛玻璃脏态保存胶囊：仅在有未保存改动 / 校验错误 / 保存报错时浮现 */}
        <Presence>
          {showFloatingBar && (
            <FloatingSavePill
              dirtyCount={dirtyCount}
              invalidModel={invalidModel}
              invalidModelLabel={invalidModelLabel}
              error={save.error}
              saving={save.isPending}
              onReset={reset}
              onSave={submitSave}
            />
          )}
        </Presence>
      </div>
    </div>
  )
}

function FloatingSavePill({
  dirtyCount,
  invalidModel,
  invalidModelLabel,
  error,
  saving,
  onReset,
  onSave,
}: {
  dirtyCount: number
  invalidModel: boolean
  invalidModelLabel: string
  error: Error | null
  saving: boolean
  onReset: () => void
  onSave: () => void
}) {
  const presence = usePresenceProps()
  return (
    <div {...presence} className="pointer-events-none sticky bottom-4 z-20 flex justify-center px-4">
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2.5 rounded-full border border-input bg-card/92 py-1.5 pl-4 pr-2 shadow-lift backdrop-blur-md animate-toast-in motion-reduce:animate-none"
      >
        <div className="flex min-w-0 items-center gap-2 text-xs">
          {error ? (
            <span className="inline-flex items-center gap-1.5 text-red-700 dark:text-red-300">
              <CircleAlert className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{error.message}</span>
            </span>
          ) : invalidModel ? (
            <span className="inline-flex items-center gap-1.5 text-red-700 dark:text-red-300">
              <CircleAlert className="size-3.5 shrink-0" aria-hidden />
              <span>{invalidModelLabel}不在可用列表里，请重新选择</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-2 text-foreground">
              <span className="size-2 rounded-full bg-amber-500" aria-hidden />
              <span>
                有 <strong className="font-semibold tabular-nums">{dirtyCount}</strong> 项未保存修改
              </span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="xs" className="rounded-full" onClick={onReset} disabled={dirtyCount === 0 || saving}>
            放弃
          </Button>
          <Button
            type="button"
            variant="primary"
            size="xs"
            className="rounded-full px-3"
            onClick={onSave}
            disabled={dirtyCount === 0 || invalidModel || saving}
          >
            {saving && <Spinner className="size-3" />}
            <span>保存</span>
            <Kbd className="ml-0.5 border-white/25 bg-white/15 px-1 text-[10px] text-primary-foreground">{MOD}S</Kbd>
          </Button>
        </div>
      </div>
    </div>
  )
}

function KpiCard({
  icon,
  label,
  badge,
  value,
  active,
  onClick,
}: {
  icon: ReactNode
  label: string
  badge: ReactNode
  value: ReactNode
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group flex flex-col gap-1.5 rounded-xl border p-3.5 text-left shadow-card outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
        active ? 'border-primary/50 bg-card' : 'border-border bg-card hover:border-input'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          {icon}
          {label}
        </span>
        {badge}
      </div>
      <div className="truncate text-[13.5px] font-semibold text-foreground">{value}</div>
    </button>
  )
}

function ConnectionHealthCard({
  settings,
  provider,
  keyInfo,
  mainModel,
  gateway,
  test,
}: {
  settings: Settings
  provider: ProviderId
  keyInfo: ApiKeyInfo
  mainModel: string
  gateway: string
  test: ReturnType<typeof useMutation<ConnectionTestResult>>
}) {
  const result = test.data
  const failed = Boolean(test.error) || (result != null && !result.ok)
  const providerReady = keyInfo.set && !settings.read_only
  const healthy = result?.ok || (!failed && providerReady)
  const providerLabel = provider === 'google_genai' ? 'Google Gemini' : 'OpenAI 兼容'

  return (
    <div
      className={`rounded-xl border bg-card p-4 shadow-card transition-colors ${
        failed ? 'border-red-200 dark:border-red-500/35' : result?.ok ? 'border-emerald-200 dark:border-emerald-500/35' : 'border-border'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            aria-hidden
            className={`mt-1.5 size-2.5 shrink-0 rounded-full ${
              failed
                ? 'bg-red-500 ring-4 ring-red-500/15'
                : healthy
                  ? 'bg-emerald-500 ring-4 ring-emerald-500/15'
                  : 'bg-amber-500 ring-4 ring-amber-500/15'
            }`}
          />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold text-foreground">
                {test.isPending
                  ? '正在测试模型连接…'
                  : failed
                    ? '接口连接失败'
                    : result?.ok
                      ? '接口已连通'
                      : providerReady
                        ? '接口配置已就绪'
                        : `等待配置 ${providerLabel} API Key`}
              </span>
              <Badge tone="gray" size="xs">
                {providerLabel}
              </Badge>
              {mainModel && (
                <Badge tone="blue" size="xs" className="font-mono">
                  {mainModel}
                </Badge>
              )}
              {result?.ok && (
                <Badge tone="green" size="xs" className="font-mono tabular-nums">
                  {result.latency}s
                </Badge>
              )}
            </div>
            <p className="truncate font-mono text-xs text-muted-foreground">
              {gateway} ·{' '}
              {keyInfo.set
                ? `Key ${keyInfo.masked}${keyInfo.source === 'env' ? '（环境变量）' : '（本机凭证）'}`
                : `未设置 ${providerLabel} API Key`}
            </p>
          </div>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
          {test.isPending ? <Spinner className="size-3.5" /> : <PlugZap className="size-3.5" aria-hidden />}
          测试连接
        </Button>
      </div>

      {/* 测试结果或失败明细内嵌展开 */}
      {(test.error || result) && (
        <div
          aria-live="polite"
          className={`mt-3 animate-tab-in rounded-lg border px-3 py-2 text-xs motion-reduce:animate-none ${
            failed
              ? 'border-red-200 bg-red-50/70 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
              : 'border-emerald-200 bg-emerald-50/60 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
          }`}
        >
          {test.error ? (
            <div className="flex min-w-0 items-start gap-1.5">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{test.error.message}</span>
            </div>
          ) : result ? (
            <div className="min-w-0 space-y-0.5">
              <div className="flex min-w-0 items-start gap-1.5 font-medium tabular-nums">
                {result.ok ? (
                  <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                ) : (
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                  {result.ok ? `连接成功 · ${result.latency}s · ${result.message}` : result.message}
                </span>
              </div>
              <p className="font-mono text-[11px] opacity-80 [overflow-wrap:anywhere]">
                {result.endpoint} · {result.served_model || result.model}
              </p>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

function Panel({
  id,
  title,
  caption,
  badge,
  headerRight,
  children,
}: {
  id: string
  title: string
  caption?: string
  badge?: ReactNode
  headerRight?: ReactNode
  children: ReactNode
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <h2 id={`${id}-title`} className="text-xs font-semibold text-foreground">
            {title}
          </h2>
          {badge}
        </div>
        {headerRight ?? (caption && <span className="text-[11px] text-muted-foreground">{caption}</span>)}
      </div>
      <div className="divide-y divide-border">{children}</div>
    </section>
  )
}

function TierCard({
  label,
  roleBadge,
  field,
  hint,
  children,
}: {
  label: string
  roleBadge: ReactNode
  field: SettingField
  hint: string
  children: (id: string) => ReactNode
}) {
  const id = useId()
  const overridden = field.source !== 'default' && field.source !== 'user'
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-background/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-semibold text-foreground">
          {label}
        </label>
        <div className="flex items-center gap-1">
          {overridden && (
            <Badge tone={field.locked ? 'gray' : 'amber'} size="xs">
              {SOURCE_LABEL[field.source]}
            </Badge>
          )}
          {roleBadge}
        </div>
      </div>
      {children(id)}
      {overridden ? <SourceNote field={field} /> : <p className="text-[11px] leading-4 text-muted-foreground">{hint}</p>}
    </div>
  )
}

function CompactNumberField({
  label,
  field,
  value,
  onChange,
  min,
  max,
  step,
  hint,
}: {
  label: string
  field: SettingField
  value: string
  onChange: (value: string) => void
  min: number
  max: number
  step: number | 'any'
  hint: string
}) {
  const id = useId()
  const overridden = field.source !== 'default' && field.source !== 'user'
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
          {label}
        </label>
        {overridden && (
          <Badge tone={field.locked ? 'gray' : 'amber'} size="xs">
            {SOURCE_LABEL[field.source]}
          </Badge>
        )}
      </div>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={field.locked}
        placeholder={`默认 ${text(field.default)}`}
        className={`${FIELD} font-mono`}
      />
      {overridden ? <SourceNote field={field} /> : <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

const SOURCE_LABEL: Record<string, string> = {
  env: '环境变量',
  cli: '启动参数',
  project: '项目配置',
  user_section: '[chat] 配置段',
}

function SourceNote({ field }: { field: SettingField }) {
  if (field.source === 'env' || field.source === 'cli') {
    return (
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <Lock className="size-3 shrink-0" aria-hidden />由{SOURCE_LABEL[field.source]} <code className="font-mono">{field.origin}</code>{' '}
        指定，网页里不能修改。
      </p>
    )
  }
  if (field.source === 'project' || field.source === 'user_section') {
    return (
      <p className="text-xs leading-5 text-amber-700 dark:text-amber-400">
        当前生效的是 <code className="font-mono [overflow-wrap:anywhere]">{field.origin}</code> 里的值
        {field.effective !== null && (
          <>
            {' '}
            <code className="font-mono">{text(field.effective)}</code>
          </>
        )}
        ，这里保存的值会被它覆盖。
      </p>
    )
  }
  return null
}

const ROW = 'grid gap-2 px-4 py-4 sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-6'

function Row({
  label,
  field,
  hint,
  children,
}: {
  label: string
  field: SettingField
  hint?: ReactNode
  children: (id: string) => ReactNode
}) {
  const id = useId()
  const overridden = field.source !== 'default' && field.source !== 'user'
  return (
    <div className={ROW}>
      <div className="flex flex-wrap items-start gap-1.5 sm:pt-2">
        <label htmlFor={id} className="text-[13px] font-medium text-foreground">
          {label}
        </label>
        {overridden && (
          <Badge tone={field.locked ? 'gray' : 'amber'} size="xs">
            {SOURCE_LABEL[field.source]}
          </Badge>
        )}
      </div>
      <div className="min-w-0 space-y-1.5">
        {children(id)}
        {overridden ? <SourceNote field={field} /> : hint && <p className="text-xs leading-5 text-muted-foreground">{hint}</p>}
      </div>
    </div>
  )
}

function ApiKeyField({
  keyInfo,
  label,
  placeholder,
  envName,
  envHint,
  value,
  onChange,
  clear,
  onClear,
}: {
  keyInfo: ApiKeyInfo
  label: string
  placeholder: string
  envName: string
  envHint?: string
  value: string
  onChange: (value: string) => void
  clear: boolean
  onClear: () => void
}) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const key = keyInfo

  return (
    <div className={ROW}>
      <div className="flex flex-wrap items-start gap-1.5 sm:pt-2">
        <label htmlFor={id} className="text-[13px] font-medium text-foreground">
          {label}
        </label>
        {key.set ? (
          <Badge tone="green" size="xs">
            已设置 <span className="font-mono">{key.masked}</span>
          </Badge>
        ) : (
          <Badge tone="amber" size="xs">
            未设置
          </Badge>
        )}
        {key.source === 'env' && (
          <Badge tone="gray" size="xs">
            环境变量
          </Badge>
        )}
      </div>
      <div className="min-w-0 space-y-1.5">
        {key.locked ? (
          <p className="flex items-center gap-1 pt-1 text-xs text-muted-foreground">
            <Lock className="size-3" aria-hidden />
            由环境变量 <code className="font-mono">{envName}</code> 提供，网页里不能修改。
          </p>
        ) : (
          <>
            <div className="flex gap-2 sm:max-w-md">
              <div className="relative min-w-0 flex-1">
                <input
                  id={id}
                  type={visible ? 'text' : 'password'}
                  value={value}
                  onChange={(e) => onChange(e.target.value)}
                  placeholder={key.saved ? '粘贴新的 Key 替换（留空保持不变）' : placeholder}
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={clear}
                  className={`${FIELD} pr-10 font-mono`}
                />
                <button
                  type="button"
                  onClick={() => setVisible((v) => !v)}
                  aria-label={visible ? '隐藏 Key' : '显示 Key'}
                  className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {key.saved && (
                <Button variant={clear ? 'secondary' : 'danger'} size="md" onClick={onClear}>
                  {clear ? '不清除' : '清除'}
                </Button>
              )}
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              {clear ? (
                '保存后会删除已保存的 Key。'
              ) : (
                <>
                  Key 仅保存在本机（权限 0600），页面不回显完整内容。环境变量 <code className="font-mono">{envHint ?? envName}</code>{' '}
                  存在时优先使用环境变量。
                </>
              )}
            </p>
          </>
        )}
      </div>
    </div>
  )
}

function ConfigPathsFooter({ settings }: { settings: Settings }) {
  return (
    <div className="flex flex-wrap items-start gap-2 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
      <FolderCog className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        配置写入 <code className="font-mono [overflow-wrap:anywhere]">{settings.config_path}</code>，API Key 保存在{' '}
        <code className="font-mono [overflow-wrap:anywhere]">{settings.credentials_path}</code>（仅本人可读写）。
        {settings.project_config && (
          <>
            {' '}
            项目配置 <code className="font-mono [overflow-wrap:anywhere]">{settings.project_config}</code> 优先级更高。
          </>
        )}
      </p>
    </div>
  )
}
