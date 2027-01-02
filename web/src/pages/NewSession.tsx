import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bug,
  ChevronDown,
  CodeXml,
  FolderTree,
  CornerDownLeft,
  GitCompare,
  Network,
  Settings2,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ChangeRange, useChangeRange } from '../components/ChangeRange'
import { comparisonOf, taskMode } from '../lib/tasks'
import { isUnknownModel, ModelCombobox } from '../components/ModelCombobox'
import { LogSourcePicker, logSourceTabId } from '../components/LogSourcePicker'
import { SignalBand } from '../components/SignalBand'
import { SourcePicker, type SourceValidity } from '../components/SourcePicker'
import { StatusDot } from '../components/StatusDot'
import { browserTimezone, FIELD, FIELD_OK, TimeField, TimePresets } from '../components/TimeField'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { buttonClass, Collapse, ErrorBox, Notice, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { clearDraft, EMPTY_DRAFT, readDraft, writeDraft } from '../lib/draft'
import { sessionLogSkills, sessionMcpServers } from '../lib/format'
import { defaultLogSourceTab, isQueriedLog, logSourceProblem, logSourceProblemTab, type LogSourceTab } from '../lib/log-source'
import { scrollBehavior } from '../lib/motion'
import { setPendingQuestion } from '../lib/pending'
import { isComposingEvent, PRIMARY_INPUT_ATTR } from '../lib/shortcuts'
import { trackSpotlight } from '../lib/spotlight'
import { checkRange, checkTimeWindow, checkTimezone } from '../lib/time-input'
import type { SessionSummary } from '../lib/types'

const SUGGESTIONS = [
  { tag: '错误汇总', icon: TriangleAlert, text: '这段时间有哪些错误？按影响大小排序，并给出根因' },
  { tag: '性能', icon: Activity, text: '服务为什么在凌晨出现大量超时？' },
  { tag: '连锁故障', icon: Network, text: '找出最早出现的异常，以及它引发的连锁错误' },
  { tag: '基线对比', icon: GitCompare, text: '对比基线时段，这次多出来的错误是什么？' },
]

const MODES = [
  { mode: 'diagnose', label: '问题排查', icon: Bug },
  { mode: 'code', label: '源码问答', icon: CodeXml },
  { mode: 'impact', label: '变更分析', icon: GitCompare },
] as const

const IMPACT_QUESTION = '分析这次变更的业务影响、兼容性风险和优先回归的场景。'
const IMPACT_SUGGESTIONS = [
  { tag: '发布影响', icon: GitCompare, text: IMPACT_QUESTION },
  { tag: '调用方', icon: Network, text: '哪些接口或调用方会感知到行为变化？' },
  { tag: '回归测试', icon: Activity, text: '按优先级列出需要回归的场景、操作步骤和预期结果。' },
]

const CODE_SUGGESTIONS = [
  { tag: '项目结构', icon: FolderTree, text: '这个项目从哪里启动？梳理核心模块和各自的职责。' },
  { tag: '业务流程', icon: Activity, text: '选一条核心业务流程，说明输入如何一步步变成结果。' },
  { tag: '调用链', icon: Network, text: '从一个典型接口出发，列出完整调用链和对应源码位置。' },
  { tag: '配置规则', icon: Settings2, text: '项目如何加载配置？多个来源同时存在时哪个优先？' },
]

const NO_ISSUES: SourceValidity = { invalid: 0, checking: 0 }
const RECENT_LIMIT = 4

/** 按最近更新的会话排列，取各自用过、仍然存在的日志和源码路径（去重） */
export function recentSources(sessions: SessionSummary[]): { logs: string[]; code: string[] } {
  const sorted = [...sessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  const pick = (refs: (s: SessionSummary) => { path: string; exists?: boolean }[]) => {
    const seen = new Set<string>()
    for (const s of sorted) {
      for (const ref of refs(s)) {
        if (ref.exists === false || isQueriedLog(ref.path) || seen.has(ref.path)) continue
        seen.add(ref.path)
        if (seen.size >= RECENT_LIMIT) return [...seen]
      }
    }
    return [...seen]
  }
  return { logs: pick((s) => s.logs), code: pick((s) => s.code) }
}

export function NewSession({ from }: { from?: string }) {
  const navigate = useNavigate()
  const client = useQueryClient()
  // 复用来源时以来源会话为准；否则接着上次没提交的输入
  const [initial] = useState(() => (from ? EMPTY_DRAFT : readDraft()))
  const [mode, setMode] = useState(initial.mode)
  const impact = mode === 'impact'
  const codeOnly = mode !== 'diagnose'
  const [projectId, setProjectId] = useState(initial.projectId)
  const [repository, setRepository] = useState(initial.repository)
  const [range, setRange] = useState({ base: initial.base, head: initial.head, merge_base: initial.mergeBase })
  const [logs, setLogs] = useState<string[]>(initial.logs)
  const [code, setCode] = useState<string[]>(initial.code)
  const [mcpChoice, setMcpChoice] = useState<string[] | null>(initial.mcp)
  const [skills, setSkills] = useState<string[]>(initial.skills)
  const [chosenTab, setChosenTab] = useState<LogSourceTab | null>(null)
  const [question, setQuestion] = useState(initial.question)
  const [model, setModel] = useState(initial.model)
  const [since, setSince] = useState(initial.since)
  const [until, setUntil] = useState(initial.until)
  const [timezone, setTimezone] = useState(initial.timezone)
  const [baseline, setBaseline] = useState(initial.baseline)
  const [encoding, setEncoding] = useState(initial.encoding)
  const [advanced, setAdvanced] = useState(false)
  const [logValidity, setLogValidity] = useState(NO_ISSUES)
  const [codeValidity, setCodeValidity] = useState(NO_ISSUES)

  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, retry: false })
  const path = code.includes(repository) ? repository : (code[0] ?? '')
  const preview = useChangeRange(impact ? path : '', range)
  function chooseProject(id: string) {
    const item = projects.data?.items.find((p) => p.id === id)
    setProjectId(id)
    create.reset()
    if (!item) return
    setCode(item.code)
    setLogs(item.logs)
    setMcpChoice(item.mcp)
    setSkills(item.log_skills)
    setChosenTab(null)
    setRepository('')
  }

  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
  const mcpConfig = useQuery({ queryKey: ['mcp'], queryFn: api.mcp, enabled: !codeOnly, staleTime: 30_000 })
  const logSkills = useQuery({ queryKey: ['log-skills'], queryFn: api.logSkills, enabled: !codeOnly, staleTime: 30_000 })
  const models = useQuery({ queryKey: ['models'], queryFn: api.models, staleTime: 300_000, enabled: !!meta.data?.can_chat })
  // 和侧边栏同一个查询（搜索词为空），共用缓存
  const history = useQuery({ queryKey: ['sessions', ''], queryFn: () => api.sessions('') })
  const recent = useMemo(() => recentSources(history.data ?? []), [history.data])
  const source = useQuery({
    queryKey: ['owner', from, 'session'],
    queryFn: ({ signal }) => api.session({ kind: 'owner', name: from! }, signal),
    enabled: !!from,
    retry: false,
  })

  // 用户未手动调整 MCP 勾选时，自动预选配置里默认启用的 MCP 服务
  const configuredMcpNames = useMemo(() => new Set((mcpConfig.data?.servers ?? []).map((s) => s.name)), [mcpConfig.data])
  const defaultMcp = useMemo(() => (mcpConfig.data?.servers ?? []).filter((s) => s.default_active).map((s) => s.name), [mcpConfig.data])
  const selectedMcp = useMemo(() => {
    const raw = mcpChoice ?? defaultMcp
    if (!mcpConfig.data) return raw
    return raw.filter((name) => configuredMcpNames.has(name))
  }, [mcpChoice, defaultMcp, mcpConfig.data, configuredMcpNames])

  // 复用来源时只回填一次，避免后台 refetch 覆盖用户后续改动
  const hydratedFrom = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!from || !source.data || hydratedFrom.current === from) return
    hydratedFrom.current = from
    setMode(taskMode(source.data.settings))
    const comparison = comparisonOf(source.data.settings)
    if (comparison) setRange({ base: comparison.base, head: comparison.head, merge_base: comparison.merge_base })
    setProjectId(String(source.data.settings.project_id ?? ''))
    setLogs(source.data.logs.filter((l) => l.exists !== false && !isQueriedLog(l.path)).map((l) => l.path))
    setSkills(sessionLogSkills(source.data.settings))
    setCode(source.data.code.map((c) => c.path))
    setMcpChoice(sessionMcpServers(source.data.settings))
    setModel(source.data.model)
    const s = source.data.settings as Record<string, string | null>
    setSince(s.since ?? '')
    setUntil(s.until ?? '')
    setTimezone(s.timezone ?? '')
    setBaseline(s.baseline ?? '')
    setEncoding(s.encoding ?? '')
  }, [from, source.data])

  useEffect(() => {
    // 复用页在回填完成前不覆写用户原草稿
    if (from && hydratedFrom.current !== from) return
    writeDraft({
      mode,
      projectId,
      repository,
      base: range.base,
      head: range.head,
      mergeBase: range.merge_base,
      question,
      logs,
      code,
      mcp: mcpChoice,
      skills,
      model,
      since,
      until,
      timezone,
      baseline,
      encoding,
    })
  }, [from, mode, projectId, repository, range, question, logs, code, mcpChoice, skills, model, since, until, timezone, baseline, encoding])

  const create = useMutation({
    mutationFn: () =>
      api.createSession(
        codeOnly
          ? {
              mode,
              code: impact ? [path] : code,
              project_id: projectId || undefined,
              model: model || undefined,
              ...(impact
                ? { ...range, expected_base_sha: preview.comparison?.base_sha, expected_head_sha: preview.comparison?.head_sha }
                : {}),
            }
          : {
              project_id: projectId || undefined,
              logs,
              code,
              mcp: selectedMcp,
              log_skills: skills,
              model: model || undefined,
              since: since || undefined,
              until: until || undefined,
              timezone: timezone || undefined,
              baseline: baseline || undefined,
              encoding: encoding || undefined,
            },
      ),
    onSuccess: (session) => {
      setPendingQuestion(session.name, question.trim() || IMPACT_QUESTION)
      clearDraft()
      void client.invalidateQueries({ queryKey: ['sessions'] })
      void navigate({ to: '/sessions/$name', params: { name: session.name } })
    },
  })

  const { sinceCheck, untilCheck } = checkTimeWindow(since, until)
  const timezoneCheck = checkTimezone(timezone)
  const baselineCheck = checkRange(baseline)
  const timeInvalid = !codeOnly && [sinceCheck, untilCheck, timezoneCheck, baselineCheck].some((c) => c && !c.ok)

  const modelUnknown = !models.isFetching && isUnknownModel(model, models.data?.models ?? [])

  const logSource = { logs, mcp: selectedMcp, skills }
  const logTab = chosenTab ?? defaultLogSourceTab(logSource)
  const sourceProblem = !codeOnly && logSourceProblem(logSource, logSkills.data?.skills)
  const sourceProblemTab = logSourceProblemTab(logSource, logSkills.data?.skills, logTab)

  const canChat = !!meta.data?.can_chat
  const firstBadTime = [
    ['since', sinceCheck],
    ['until', untilCheck],
    ['timezone', timezoneCheck],
    ['baseline', baselineCheck],
  ].find(([, c]) => c && typeof c === 'object' && !c.ok)?.[0] as string | undefined
  // 每个原因带上要去的输入框：点一下就跳过去，不用自己找
  function firstBlocker(): { text: string; field?: string; tab?: LogSourceTab; advanced?: boolean } | null {
    if (!canChat) return { text: '还没有配置 API Key，暂时不能提问' }
    if (projectId && projects.data && !projects.data.items.some((p) => p.id === projectId))
      return { text: '原项目已删除，请重新选择项目或取消关联', field: 'project-select' }
    if (!impact && !question.trim()) return { text: codeOnly ? '先写下源码问题' : '先写下要排查的问题', field: 'question' }
    if (sourceProblem) {
      return {
        text: sourceProblem,
        tab: sourceProblemTab,
        field: sourceProblemTab === 'file' ? 'log-path-input' : logSourceTabId(sourceProblemTab),
      }
    }
    if (!codeOnly && logValidity.invalid) {
      return { text: '有日志路径不存在或类型不对，先修正标红的路径', tab: 'file', field: 'log-path-input' }
    }
    if (codeValidity.repositoryIssue) return { text: codeValidity.repositoryIssue, field: 'code-path-input' }
    if (codeOnly && !code.length) return { text: '请至少选择一个源码目录', field: 'code-path-input' }
    if (codeValidity.invalid) return { text: '有源码目录不存在或类型不对，先修正标红的路径', field: 'code-path-input' }
    if ((!codeOnly && logValidity.checking) || codeValidity.checking) return { text: '正在检查路径…' }
    if (impact && !preview.comparison)
      return {
        text: preview.error ? '请检查对比版本' : !range.base.trim() || !range.head.trim() ? '请填写对比版本' : '正在核对版本…',
        field: 'git-base',
      }
    if (timeInvalid) return { text: '时间设置有误', field: firstBadTime, advanced: true }
    if (modelUnknown) return { text: '模型不在可用列表里，请重新选择', field: 'model-input', advanced: true }
    return null
  }
  const block = firstBlocker()
  const blocker = block?.text ?? null
  const ready = !blocker && !create.isPending

  function goToBlocker() {
    if (!block?.field) return
    const id = block.field
    if (block.advanced) setAdvanced(true)
    if (block.tab) setChosenTab(block.tab)
    requestAnimationFrame(() => {
      const el = document.getElementById(id)
      el?.scrollIntoView({ block: 'center', behavior: scrollBehavior() })
      el?.focus({ preventScroll: true })
    })
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (ready) create.mutate()
  }

  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || isComposingEvent(event)) return
    event.preventDefault()
    if (ready) create.mutate()
  }

  const defaultModel = meta.data?.default_model ?? models.data?.default ?? ''
  // 收起时也能看出设了什么，免得漏了某个时间过滤
  const extras = codeOnly
    ? []
    : [
        sinceCheck?.ok || untilCheck?.ok ? `${since.trim() || '开头'} → ${until.trim() || '结尾'}` : null,
        timezone.trim() || null,
        baseline.trim() ? '有基线' : null,
        encoding.trim() ? encoding.trim().toUpperCase() : null,
      ].filter(Boolean)
  // 用户已经开始填了才提示原因；自动预选的默认 MCP 不算用户已操作，空白页首屏保持干净
  const showBlocker =
    !!blocker &&
    canChat &&
    (question.trim() !== '' || code.length > 0 || (!codeOnly && (logs.length > 0 || skills.length > 0 || mcpChoice !== null)))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar>
        <TopBarTitle>新建分析</TopBarTitle>
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {projectId || projects.data?.items.length ? (
            <select
              id="project-select"
              aria-label="选择项目"
              disabled={create.isPending}
              className="h-8 max-w-48 rounded-lg border border-border bg-card px-2 text-sm"
              value={projectId}
              onChange={(e) => chooseProject(e.target.value)}
            >
              <option value="">不关联项目</option>
              {projectId && !projects.data?.items.some((p) => p.id === projectId) && (
                <option value={projectId}>{projects.isPending ? '加载项目…' : '项目已不存在'}</option>
              )}
              {projects.data?.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          ) : null}
          <Link to="/projects" className={buttonClass('ghost', 'xs')}>
            <FolderTree className="size-4" aria-hidden />
            管理项目
          </Link>
        </div>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="group/canvas relative isolate mx-auto max-w-3xl px-4 pb-12 pt-8 sm:px-6 sm:pt-12">
          {/* 画布：点阵向四周淡出，光晕在输入框聚焦时稍亮 */}
          <div
            aria-hidden
            className="dot-grid pointer-events-none absolute -inset-x-40 top-0 -z-10 h-[34rem] [mask-image:radial-gradient(ellipse_60%_65%_at_50%_35%,#000,transparent)]"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute -inset-x-32 -top-24 -z-10 h-[34rem] opacity-80 transition-opacity duration-700 group-has-[#question:focus]/canvas:opacity-100"
          >
            <div className="ambient-glow inset-0 animate-breathe" />
          </div>

          {/* 预留状态胶囊高度，避免 meta 异步返回后把标题整块下推并打乱 stagger */}
          <div className="mb-4 flex min-h-7 justify-center">
            {meta.data && (
              <p className="inline-flex h-7 animate-fade-in items-center gap-2 rounded-full border border-border bg-card/80 px-3 text-xs text-muted-foreground shadow-card backdrop-blur-sm">
                <StatusDot tone={canChat ? 'green' : 'amber'} live={canChat} />
                <span className="font-medium text-foreground">{canChat ? '已就绪' : '只读'}</span>
                <span className="h-3 w-px bg-border" aria-hidden />
                <span className="num">v{meta.data.version}</span>
              </p>
            )}
          </div>
          <div className="stagger text-center">
            <h2 className="text-balance font-heading text-3xl font-semibold tracking-tight text-foreground sm:text-[2.5rem] sm:leading-[1.15]">
              {impact ? '这次变更会影响什么？' : codeOnly ? '想了解哪段源码？' : '要排查什么问题？'}
            </h2>
            <p className="mx-auto mt-3 max-w-2xl text-balance text-[15px] leading-6 text-muted-foreground">
              {impact
                ? '选择一个 Git 仓库，对比两个版本的业务变化、兼容性风险和回归重点。'
                : codeOnly
                  ? '选择一个或多个仓库，了解项目结构、业务流程和调用链。点击文件行号即可查看源码。'
                  : '对照日志与源码定位报错、超时和连锁故障的根因，每条结论都能点回原文核对。'}
            </p>
          </div>

          {meta.data && !canChat && (
            <Notice tone="amber" className="mt-6 flex flex-wrap items-center justify-between gap-3">
              <span role="status">还不能提问：没有配置 API Key（或服务以 --read-only 启动）。</span>
              <Link to="/settings" className={buttonClass('secondary', 'xs', 'border-amber-200 dark:border-amber-500/30')}>
                去设置
                <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            </Notice>
          )}

          {from && source.isLoading && (
            <p role="status" className="mt-4 flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              正在载入原会话来源与设置…
            </p>
          )}
          {from && source.error && (
            <div className="mt-4">
              <ErrorBox error={source.error} />
            </div>
          )}

          <SignalBand className="mx-6 mt-5 h-12 sm:mx-10 sm:h-14" />
          <form
            onSubmit={onSubmit}
            className="animate-rise rounded-2xl border border-input bg-card shadow-composer transition-[border-color,box-shadow] duration-300 [animation-delay:140ms] focus-within:border-primary/50 focus-within:shadow-composer-active focus-within:ring-4 focus-within:ring-primary/10 hover:border-primary/30"
          >
            <div
              role="group"
              aria-label="任务模式"
              className="mx-2 mt-4 inline-flex max-w-full flex-wrap gap-1 rounded-2xl sm:mx-4 sm:rounded-full border border-border bg-muted/60 p-1"
            >
              {MODES.map(({ mode: value, label, icon: Icon }) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={mode === value}
                  disabled={create.isPending}
                  onClick={() => {
                    setMode(value)
                    create.reset()
                    document.getElementById('question')?.focus()
                  }}
                  className={`inline-flex items-center gap-1 rounded-full px-2 sm:px-3.5 py-1.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${mode === value ? 'bg-card text-brand-strong shadow-card' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  <Icon className="size-4" aria-hidden />
                  {label}
                </button>
              ))}
            </div>
            <label htmlFor="question" className="sr-only">
              {codeOnly ? (impact ? '变更分析重点' : '源码问题') : '要排查的问题'}
            </label>
            <textarea
              id="question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={onKey}
              rows={3}
              autoFocus
              {...{ [PRIMARY_INPUT_ATTR]: '' }}
              placeholder={
                impact
                  ? '可选，补充关注点。留空会自动分析业务影响、兼容性和回归风险。'
                  : codeOnly
                    ? '例如，订单提交后，库存扣减和支付回调分别在哪里处理？'
                    : '描述你想排查的问题，例如：下单接口 14:00 之后大量 500，原因是什么？'
              }
              className="block w-full resize-none rounded-t-2xl bg-transparent px-5 pb-2 pt-5 text-base leading-7 text-foreground outline-none placeholder:text-muted-foreground"
            />

            {!codeOnly && (
              <div className="border-t border-border px-4 py-4 sm:px-5">
                <LogSourcePicker
                  value={logSource}
                  onLogs={setLogs}
                  onMcp={setMcpChoice}
                  onSkills={setSkills}
                  onLogValidity={setLogValidity}
                  recent={recent.logs}
                  tab={logTab}
                  onTab={setChosenTab}
                  ready={!sourceProblem}
                />
              </div>
            )}
            <div className="border-t border-border px-4 py-4 sm:px-5">
              <SourcePicker
                kind="code"
                required={codeOnly}
                values={code}
                onChange={setCode}
                onValidity={setCodeValidity}
                recent={recent.code}
              />
            </div>

            {impact && <ChangeRange path={path} paths={code} select={setRepository} value={range} change={setRange} preview={preview} />}
            <Collapse open={advanced} id="advanced-settings">
              <div className="grid gap-3 border-t border-border px-4 py-4 sm:grid-cols-2 sm:px-5">
                <div className="space-y-1.5 sm:col-span-2">
                  <label htmlFor="model-input" className="block text-xs font-medium text-muted-foreground">
                    模型
                  </label>
                  <ModelCombobox
                    id="model-input"
                    value={model}
                    onChange={setModel}
                    options={models.data?.models ?? []}
                    defaultModel={defaultModel}
                    loading={models.isFetching}
                    className={`${FIELD} ${FIELD_OK}`}
                  />
                </div>
                {!codeOnly && (
                  <>
                    <TimePresets
                      timezone={timezone.trim() || browserTimezone()}
                      active={!!(since || until)}
                      onPick={(s, u) => {
                        setSince(s)
                        setUntil(u)
                        // 快捷范围按浏览器所在时区算：没填时区时一并填上，免得按默认的 UTC 解释错位
                        if (!timezone.trim()) setTimezone(browserTimezone())
                      }}
                      onClear={() => {
                        setSince('')
                        setUntil('')
                      }}
                    />
                    <TimeField
                      id="since"
                      label="开始时间"
                      value={since}
                      onChange={setSince}
                      placeholder="如 2026-10-08 14:00 或 14:00"
                      check={sinceCheck}
                    />
                    <TimeField
                      id="until"
                      label="结束时间"
                      value={until}
                      onChange={setUntil}
                      placeholder="不填表示到日志结尾"
                      check={untilCheck}
                    />
                    <TimeField
                      id="timezone"
                      label="时区"
                      value={timezone}
                      onChange={setTimezone}
                      placeholder="如 Asia/Shanghai，默认 UTC"
                      check={timezoneCheck}
                      hint="日志里没写时区的时间按这里解释"
                    />
                    <TimeField
                      id="encoding"
                      label="日志编码"
                      value={encoding}
                      onChange={setEncoding}
                      placeholder="自动识别，如 gbk"
                      check={null}
                    />
                    <TimeField
                      id="baseline"
                      label="基线时段"
                      value={baseline}
                      onChange={setBaseline}
                      placeholder="用于对比的正常时段，如 2026-10-07 14:00~2026-10-07 15:00"
                      check={baselineCheck}
                      wide
                    />
                  </>
                )}
              </div>
            </Collapse>

            <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2.5 sm:px-5">
              <button
                type="button"
                onClick={() => setAdvanced((v) => !v)}
                aria-expanded={advanced}
                aria-controls="advanced-settings"
                title={[model || defaultModel, ...extras].filter(Boolean).join(' · ') || (codeOnly ? '模型' : '模型与时间范围')}
                className={`inline-flex min-w-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  timeInvalid || modelUnknown
                    ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
                    : advanced
                      ? 'border-primary/30 bg-brand-soft text-brand-strong'
                      : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <Settings2 className="size-3.5 shrink-0" aria-hidden />
                <span className="max-w-40 truncate">{model || defaultModel || (codeOnly ? '模型' : '模型与时间范围')}</span>
                {extras.length > 0 && <span className="hidden min-w-0 truncate sm:inline">· {extras.join(' · ')}</span>}
                {timeInvalid ? <span className="shrink-0">· 时间有误</span> : modelUnknown && <span className="shrink-0">· 模型无效</span>}
                <ChevronDown
                  className={`size-3.5 shrink-0 transition-transform duration-200 ${advanced ? 'rotate-180' : ''}`}
                  aria-hidden
                />
              </button>

              <div className="ml-auto flex min-w-0 items-center gap-3">
                <p
                  id="start-blocker"
                  aria-live="polite"
                  className={`min-w-0 truncate text-right text-xs ${showBlocker ? 'hidden sm:block' : 'sr-only'}`}
                >
                  <span className="text-amber-700 dark:text-amber-300">{blocker ?? ''}</span>
                  {showBlocker && block?.field && (
                    <button
                      type="button"
                      onClick={goToBlocker}
                      className="ml-1.5 rounded-sm font-medium text-amber-700 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300"
                    >
                      去填写
                    </button>
                  )}
                </p>
                <button
                  type="submit"
                  disabled={!ready}
                  aria-describedby={blocker ? 'start-blocker' : undefined}
                  title={blocker ?? undefined}
                  className={buttonClass(
                    'primary',
                    'md',
                    'group rounded-full px-4 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none',
                  )}
                >
                  {impact ? '分析变更' : codeOnly ? '开始提问' : '开始分析'}
                  {create.isPending ? (
                    <Spinner />
                  ) : (
                    <CornerDownLeft
                      className="size-3.5 opacity-70 transition-transform duration-200 group-hover:translate-y-0.5 motion-reduce:group-hover:translate-y-0"
                      aria-hidden
                    />
                  )}
                </button>
              </div>
            </div>
          </form>

          {showBlocker && (
            <p className="mt-2 text-xs text-amber-700 sm:hidden dark:text-amber-300">
              {blocker}
              {block?.field && (
                <button
                  type="button"
                  onClick={goToBlocker}
                  className="ml-1.5 rounded-sm font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  去填写
                </button>
              )}
            </p>
          )}
          {create.error && (
            <div className="mt-3">
              <ErrorBox error={create.error} />
            </div>
          )}
          <p className="mt-2 hidden text-center text-xs text-muted-foreground sm:block">
            Enter {impact ? '分析变更' : codeOnly ? '开始提问' : '开始分析'} · Shift + Enter 换行
          </p>

          <Collapse open={!question.trim()} className="-mx-2">
            <section aria-labelledby="try-asking" className="px-2 pb-3 pt-8">
              <h3 id="try-asking" className="micro-label mb-3">
                试试这样问
              </h3>
              <div className="stagger grid gap-3 sm:grid-cols-2">
                {(impact ? IMPACT_SUGGESTIONS : codeOnly ? CODE_SUGGESTIONS : SUGGESTIONS).map(({ tag, text, icon: Icon }) => (
                  <button
                    key={text}
                    type="button"
                    onPointerMove={trackSpotlight}
                    onClick={() => {
                      setQuestion(text)
                      document.getElementById('question')?.focus()
                    }}
                    className="spotlight group flex items-start gap-3 rounded-xl border border-border bg-card p-4 text-left shadow-card transition-[border-color,box-shadow,translate] duration-200 hover:-translate-y-0.5 hover:border-primary/45 hover:shadow-lift focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:hover:translate-y-0"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-colors group-hover:bg-brand-soft group-hover:text-brand-strong">
                      <Icon className="size-4" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2 text-sm font-medium text-foreground">
                        {tag}
                        <ArrowUpRight
                          className="size-3.5 -translate-x-1 translate-y-1 text-brand-strong opacity-0 transition-[opacity,translate] duration-200 group-hover:translate-x-0 group-hover:translate-y-0 group-hover:opacity-100 motion-reduce:translate-x-0 motion-reduce:translate-y-0"
                          aria-hidden
                        />
                      </span>
                      <span className="mt-0.5 block text-[13px] leading-5 text-muted-foreground">{text}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          </Collapse>
        </div>
      </div>
    </div>
  )
}
