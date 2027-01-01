import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Columns2,
  Eye,
  FileCode2,
  FileText,
  FolderInput,
  FolderOpen,
  Layers,
  Link2,
  Pencil,
  Plus,
  Save,
  Search,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useConfirm, useToast } from '../components/Feedback'
import { ImportSkill } from '../components/ImportSkill'
import { Markdown } from '../components/Markdown'
import { Presence, usePresenceProps } from '../components/Presence'
import { SegmentThumb } from '../components/SegmentThumb'
import { Select } from '../components/Select'
import { SkillSetup } from '../components/SkillSetup'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, Collapse, Empty, EmptyState, ErrorBox, inputClass, Kbd, ListSkeleton, Notice, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { useModal } from '../lib/hooks'
import { invalidateSkills } from '../lib/query-keys'
import { MOD } from '../lib/shortcuts'
import type { SkillSource, SkillSummary } from '../lib/types'

type ActiveSkill = { source: string; name: string }
type EditorView = 'split' | 'edit' | 'preview'

const ALL_SOURCES = '__all__'
const FIELD = inputClass('md')
const NAME_RULE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const FRONTMATTER = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractDescription(content: string): string {
  const match = FRONTMATTER.exec(content)
  if (!match) return ''
  const line = match[1].split('\n').find((l) => /^\s*description\s*:/.test(l))
  if (!line) return ''
  const raw = line.replace(/^\s*description\s*:\s*/, '').trim()
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    try {
      return raw.startsWith('"') ? String(JSON.parse(raw)) : raw.slice(1, -1)
    } catch {
      return raw.slice(1, -1)
    }
  }
  return raw
}

function skillMonogram(name: string): string {
  const parts = name.split(/[-_.\s]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return name.slice(0, 2).toUpperCase() || 'SK'
}

function template(name: string, description: string): string {
  return `---
name: ${name}
description: ${JSON.stringify(description || '在这里写一句话：什么问题、什么系统该用这本手册')}
---

# ${name}

## 适用场景

- 

## 关键日志字段

- 

## 排查步骤

1. 
2. 

## 常见根因

- 
`
}

/** 列表按生效优先级从高到低展示：后面的来源会覆盖前面的同名 skill */
function byPriority(sources: SkillSource[]): SkillSource[] {
  return [...sources].reverse()
}

function NewSkillModal({
  sources,
  onCreated,
  onClose,
}: {
  sources: SkillSource[]
  onCreated: (source: string, name: string) => void
  onClose: () => void
}) {
  const client = useQueryClient()
  const toast = useToast()
  const dialog = useRef<HTMLFormElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const presence = usePresenceProps()
  const prioritized = byPriority(sources)
  const [source, setSource] = useState(prioritized[0]?.key ?? 'user')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const validName = NAME_RULE.test(name) && name.length <= 64
  const target = sources.find((s) => s.key === source)

  const create = useMutation({
    mutationFn: () => api.createSkill(source, name, template(name, description.trim())),
    onSuccess: (detail) => {
      invalidateSkills(client)
      onCreated(detail.source, detail.name)
      toast(`已创建技能「${detail.name}」`)
    },
  })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (validName && !create.isPending) create.mutate()
  }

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
        aria-labelledby="skill-new-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onSubmit={submit}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="skill-new-title" className="text-base font-semibold text-foreground">
              新建技能手册
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              模型按名称和描述决定何时加载全文，支持后续补充排查脚本与依赖清单。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" type="button" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="space-y-1.5">
            <label htmlFor="skill-source" className="text-xs font-medium text-foreground">
              保存到
            </label>
            <Select
              id="skill-source"
              value={source}
              onChange={setSource}
              options={prioritized.map((s) => ({ value: s.key, label: s.label, hint: s.hint }))}
              size="lg"
            />
            {target && <p className="truncate font-mono text-xs text-muted-foreground">{target.directory}</p>}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="skill-name" className="text-xs font-medium text-foreground">
              名称
            </label>
            <input
              id="skill-name"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
              placeholder="payment-timeout"
              autoFocus
              maxLength={64}
              aria-invalid={name !== '' && !validName}
              aria-describedby="skill-name-hint"
              className={`${FIELD} font-mono`}
            />
            <p
              id="skill-name-hint"
              className={`text-xs ${name && !validName ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
            >
              小写字母、数字和单个连字符，同时作为目录名
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="skill-desc" className="text-xs font-medium text-foreground">
              触发描述
            </label>
            <textarea
              id="skill-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              maxLength={1024}
              placeholder="支付回调超时、对账不一致时使用：网关日志字段、重试逻辑位置、常见根因"
              className={FIELD}
            />
            <p className="text-xs text-muted-foreground">模型只看到名称和这句描述，靠它判断什么时候读全文。</p>
          </div>
          {create.error && <ErrorBox error={create.error} />}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-card px-5 py-3.5">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!validName || create.isPending}>
            {create.isPending ? <Spinner className="size-3" /> : <Plus className="size-3.5" aria-hidden />}
            创建并编辑
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  )
}

function ImportSkillModal({
  sources,
  onImported,
  onClose,
}: {
  sources: SkillSource[]
  onImported: (source: string, name: string) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDivElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const presence = usePresenceProps()

  return createPortal(
    <div
      {...presence}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="skill-import-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id="skill-import-title" className="text-base font-semibold text-foreground">
              导入技能手册
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              拖入含 <code className="font-mono">SKILL.md</code> 的本地目录或压缩包，原样保留脚本与附属文件。
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ImportSkill sources={byPriority(sources)} onImported={onImported} onCancel={onClose} embedded />
        </div>
      </div>
    </div>,
    document.body,
  )
}

function SkillCard({
  skill,
  source,
  highestPriority,
  onOpen,
}: {
  skill: SkillSummary
  source: SkillSource
  highestPriority: boolean
  onOpen: () => void
}) {
  const broken = skill.problems.length > 0
  const shadowed = Boolean(skill.shadowed_by)

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left shadow-card outline-none transition-[border-color,transform,box-shadow] duration-150 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-lift focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:hover:translate-y-0"
    >
      <div className="flex items-start justify-between gap-2">
        <span
          aria-hidden
          className={`flex size-9 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-bold tracking-tight ${
            broken
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              : shadowed
                ? 'bg-muted text-muted-foreground'
                : 'bg-brand-soft text-brand-strong'
          }`}
        >
          {broken ? <AlertTriangle className="size-4" /> : skillMonogram(skill.name)}
        </span>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Badge tone="gray" size="xs">
            {source.label}
          </Badge>
          {highestPriority && (
            <Badge tone="blue" size="xs">
              最高优先
            </Badge>
          )}
          {broken ? (
            <Badge tone="amber" size="xs">
              格式异常
            </Badge>
          ) : shadowed ? (
            <Badge tone="gray" size="xs">
              被覆盖
            </Badge>
          ) : (
            <Badge tone="green" size="xs" dot>
              生效中
            </Badge>
          )}
        </div>
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center gap-1.5">
          <h3
            className={`truncate font-mono text-[13.5px] font-semibold ${
              shadowed ? 'text-muted-foreground line-through' : 'text-foreground'
            }`}
          >
            {skill.name}
          </h3>
          {skill.readonly && <Link2 className="size-3.5 shrink-0 text-muted-foreground" aria-label="符号链接，只读" />}
        </div>
        <p className={`line-clamp-2 text-xs leading-5 ${broken ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'}`}>
          {broken
            ? skill.problems[0]
            : shadowed
              ? `已被「${skill.shadowed_by}」的同名技能覆盖`
              : skill.description || '点击打开编辑或完善触发描述'}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/80 pt-2.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 tabular-nums">
          {skill.files > 1 ? (
            <>
              <FileCode2 className="size-3 text-brand-strong" aria-hidden />
              <span>含脚本 · {skill.files} 文件</span>
            </>
          ) : (
            <>
              <BookOpen className="size-3" aria-hidden />
              <span>Markdown 手册</span>
            </>
          )}
        </span>
        <span className="inline-flex items-center gap-0.5 font-medium text-brand-strong transition-transform group-hover:translate-x-0.5">
          编辑 / 预览
          <ArrowRight className="size-3" aria-hidden />
        </span>
      </div>
    </button>
  )
}

function FocusedSkillEditor({
  source,
  name,
  onBack,
  onDirtyChange,
  onDeleted,
}: {
  source: string
  name: string
  onBack: () => void
  onDirtyChange: (dirty: boolean) => void
  onDeleted: () => void
}) {
  const client = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const detail = useQuery({ queryKey: ['skill', source, name], queryFn: ({ signal }) => api.skill(source, name, signal) })
  const setupQuery = useQuery({
    queryKey: ['skill-setup', source, name],
    queryFn: ({ signal }) => api.skillSetup(source, name, signal),
    enabled: Boolean(detail.data && detail.data.files.length > 1),
  })
  const [draft, setDraft] = useState<string | null>(null)
  const [view, setView] = useState<EditorView>('split')
  const [setupOpen, setSetupOpen] = useState(false)
  const tabBaseId = useId()

  const content = draft ?? detail.data?.content ?? ''
  const dirty = draft !== null && draft !== detail.data?.content

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const save = useMutation({
    mutationFn: () => api.saveSkill(source, name, content),
    onSuccess: (next) => {
      client.setQueryData(['skill', source, name], next)
      setDraft(null)
      invalidateSkills(client)
      toast(`已保存「${name}」，下一轮对话起生效`)
    },
  })

  const remove = useMutation({
    mutationFn: () => api.deleteSkill(source, name),
    onSuccess: () => {
      client.setQueryData<{ sources: SkillSource[] }>(['skills'], (prev) =>
        prev
          ? {
              ...prev,
              sources: prev.sources.map((s) => (s.key === source ? { ...s, skills: s.skills.filter((k) => k.name !== name) } : s)),
            }
          : prev,
      )
      invalidateSkills(client)
      client.removeQueries({ queryKey: ['skill', source, name] })
      client.removeQueries({ queryKey: ['skill-setup', source, name] })
      onDeleted()
      toast(`已删除技能「${name}」`)
    },
  })

  const setupMissingCount =
    (setupQuery.data?.missing_modules.length ?? 0) + (setupQuery.data?.missing_env.filter((e) => e.required).length ?? 0)

  const onEditorKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      if (dirty && !save.isPending && detail.data && !detail.data.readonly) save.mutate()
    }
  }

  if (detail.isLoading) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <TopBar>
          <Button variant="ghost" size="xs" onClick={onBack}>
            <ArrowLeft className="size-3.5" aria-hidden />
            技能库
          </Button>
          <span className="text-muted-foreground">/</span>
          <span className="truncate font-mono text-sm font-semibold text-foreground">{name}</span>
        </TopBar>
        <div className="p-6">
          <ListSkeleton rows={6} label="加载技能内容" />
        </div>
      </div>
    )
  }

  if (detail.error || !detail.data) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <TopBar>
          <Button variant="ghost" size="xs" onClick={onBack}>
            <ArrowLeft className="size-3.5" aria-hidden />
            技能库
          </Button>
        </TopBar>
        <div className="p-6">
          <ErrorBox error={detail.error ?? new Error('无法读取技能内容')} />
        </div>
      </div>
    )
  }

  const data = detail.data
  const body = content.replace(FRONTMATTER, '')
  const frontmatterDesc = extractDescription(content)
  const lineCount = content.split('\n').length

  return (
    <div onKeyDown={onEditorKeyDown} className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div role="tablist" aria-label="编辑视图" className="relative flex rounded-lg bg-muted p-0.5 text-xs">
              <SegmentThumb active={view} className="rounded-md" />
              {(
                [
                  { id: 'split', label: '分屏对照', icon: Columns2 },
                  { id: 'edit', label: '编辑', icon: Pencil },
                  { id: 'preview', label: '预览', icon: Eye },
                ] as const
              ).map((item) => {
                const selected = view === item.id
                const Icon = item.icon
                return (
                  <button
                    key={item.id}
                    id={`${tabBaseId}-tab-${item.id}`}
                    type="button"
                    role="tab"
                    data-segment={item.id}
                    aria-selected={selected}
                    onClick={() => setView(item.id)}
                    className={`relative inline-flex items-center gap-1 rounded-md px-2 py-1 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      selected ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Icon className="size-3" aria-hidden />
                    <span className="hidden sm:inline">{item.label}</span>
                  </button>
                )
              })}
            </div>

            {data.files.length > 1 && (
              <Button
                variant={setupOpen ? 'secondary' : 'ghost'}
                size="xs"
                className="h-7 px-2.5"
                aria-expanded={setupOpen}
                onClick={() => setSetupOpen((v) => !v)}
              >
                <Wrench className="size-3.5" aria-hidden />
                <span>配置与文件 ({data.files.length})</span>
                {setupMissingCount > 0 && <span className="size-1.5 rounded-full bg-amber-500" aria-label="有待配置项" />}
              </Button>
            )}

            {!data.readonly && (
              <>
                <Button
                  variant="danger"
                  size="xs"
                  className="h-7 px-2.5"
                  disabled={remove.isPending}
                  onClick={async () => {
                    const extra = data.files.length > 1 ? `目录里的 ${data.files.length} 个文件会一并删除，` : ''
                    const ok = await confirm({
                      title: `删除技能「${data.name}」？`,
                      description: `${extra}此操作不可撤销。`,
                      confirmLabel: '删除',
                      danger: true,
                    })
                    if (ok) remove.mutate()
                  }}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                  删除
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  className="h-7 px-2.5"
                  disabled={!dirty || save.isPending}
                  onClick={() => save.mutate()}
                  title={`${MOD} + S`}
                >
                  {save.isPending ? <Spinner className="size-3" /> : <Save className="size-3.5" aria-hidden />}
                  <span>保存</span>
                  <Kbd className="ml-0.5 hidden border-white/25 bg-white/15 px-1 text-[10px] text-primary-foreground sm:inline-flex">
                    {MOD}S
                  </Kbd>
                </Button>
              </>
            )}
          </div>
        }
      >
        <Button variant="ghost" size="xs" onClick={onBack} className="-ml-1 text-muted-foreground">
          <ArrowLeft className="size-3.5" aria-hidden />
          返回技能库
        </Button>
        <span className="text-muted-foreground/50" aria-hidden>
          /
        </span>
        <span className="min-w-0 truncate font-mono text-sm font-semibold text-foreground">{data.name}</span>
        <Badge size="xs">{data.source_label}</Badge>
        {data.readonly && (
          <Badge tone="gray" size="xs">
            只读
          </Badge>
        )}
        {dirty && (
          <Badge tone="amber" size="xs" dot>
            未保存
          </Badge>
        )}
      </TopBar>

      {/* Frontmatter 元数据与异常提示条 */}
      {(frontmatterDesc ||
        data.readonly ||
        save.error ||
        remove.error ||
        data.problems.length > 0 ||
        (setupMissingCount > 0 && !setupOpen)) && (
        <div className="shrink-0 space-y-2 border-b border-border bg-muted/25 px-4 py-2.5 sm:px-6">
          {frontmatterDesc && (
            <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">
              <span className="mr-1.5 rounded bg-card px-1.5 py-px font-medium text-foreground/80 ring-1 ring-inset ring-border">
                触发描述
              </span>
              {frontmatterDesc}
            </p>
          )}
          {setupMissingCount > 0 && !setupOpen && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                该技能脚本有 {setupMissingCount} 项依赖或必填环境变量尚未就绪
              </span>
              <Button variant="secondary" size="xs" onClick={() => setSetupOpen(true)}>
                展开配置 →
              </Button>
            </div>
          )}
          {data.readonly && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Link2 className="size-3.5 shrink-0" aria-hidden />
              这是符号链接的技能，只能查看；如需修改，请到链接目标处在本地编辑。
            </p>
          )}
          {save.error && <ErrorBox error={save.error} />}
          {remove.error && <ErrorBox error={`删除失败：${errorText(remove.error)}`} />}
          {data.problems.length > 0 && !save.error && (
            <Notice tone="amber" className="flex gap-2 py-2 text-xs">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <div>
                <p className="font-medium">这本手册目前不会被加载</p>
                <ul className="mt-0.5 list-disc pl-4 leading-5">
                  {data.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            </Notice>
          )}
        </div>
      )}

      {/* 折叠式「配置与文件」工作抽屉 */}
      {data.files.length > 1 && (
        <Collapse open={setupOpen}>
          <div className="max-h-72 overflow-y-auto border-b border-border bg-card">
            <SkillSetup source={source} name={name} readonly={data.readonly} />
            <div className="px-4 py-3 sm:px-6">
              <p className="mb-1.5 text-xs font-semibold text-muted-foreground">技能目录文件（{data.files.length}）</p>
              <ul className="flex flex-wrap gap-1.5">
                {data.files.map((f) => (
                  <li
                    key={f}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/85"
                  >
                    <FileText className="size-3 text-muted-foreground" aria-hidden />
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </Collapse>
      )}

      {/* 主编辑 / 实时预览分屏区 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {view === 'split' ? (
          <div className="grid h-full min-h-0 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            <div className="flex min-h-0 flex-col bg-card">
              <div className="flex shrink-0 items-center justify-between border-b border-border bg-muted/30 px-4 py-1.5 font-mono text-[11px] text-muted-foreground">
                <span>SKILL.md · 源码</span>
                <span className="tabular-nums">{lineCount} 行</span>
              </div>
              <textarea
                value={content}
                onChange={(e) => setDraft(e.target.value)}
                spellCheck={false}
                readOnly={data.readonly}
                aria-label={`${data.name} 的 SKILL.md`}
                className="min-h-[18rem] flex-1 resize-none bg-transparent px-4 py-3 font-mono text-[13px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              />
            </div>
            <div className="flex min-h-0 flex-col bg-background">
              <div className="flex shrink-0 items-center justify-between border-b border-border bg-muted/30 px-4 py-1.5 text-[11px] font-medium text-muted-foreground">
                <span>实时预览</span>
                <span className="font-mono opacity-75">Markdown</span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                {body.trim() ? (
                  <div className="mx-auto max-w-2xl">
                    <Markdown text={body} />
                  </div>
                ) : (
                  <Empty>正文为空</Empty>
                )}
              </div>
            </div>
          </div>
        ) : view === 'edit' ? (
          <div className="flex h-full min-h-0 flex-col bg-card">
            <textarea
              value={content}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              readOnly={data.readonly}
              aria-label={`${data.name} 的 SKILL.md`}
              className="h-full min-h-[24rem] flex-1 resize-none bg-transparent px-5 py-4 font-mono text-[13px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            />
          </div>
        ) : (
          <div className="h-full min-h-0 overflow-y-auto bg-background px-5 py-6">
            {body.trim() ? (
              <div className="mx-auto max-w-3xl">
                <Markdown text={body} />
              </div>
            ) : (
              <Empty>正文为空</Empty>
            )}
          </div>
        )}
      </div>

      {/* 底部文件路径栏 */}
      <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border bg-card px-4 py-2 text-xs tabular-nums text-muted-foreground sm:px-6">
        <span className="flex min-w-0 items-center gap-1">
          <FolderOpen className="size-3 shrink-0" aria-hidden />
          <span className="truncate font-mono" title={data.path}>
            {data.path}
          </span>
        </span>
        {data.files.length > 1 && (
          <span className="flex items-center gap-1" title={data.files.join('\n')}>
            <FileText className="size-3" aria-hidden />
            {data.files.length} 个文件
          </span>
        )}
        {data.updated_at && <span className="ml-auto">更新于 {data.updated_at}</span>}
      </footer>
    </div>
  )
}

export function SkillsPage() {
  const skills = useQuery({ queryKey: ['skills'], queryFn: api.skills })
  const { hash } = useLocation()
  const hashTarget = (hash || '').replace(/^#/, '')
  const confirm = useConfirm()
  const [activeSkill, setActiveSkill] = useState<ActiveSkill | null>(null)
  const [dirty, setDirty] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(() => hashTarget === 'import')
  const [sourceFilter, setSourceFilter] = useState<string>(ALL_SOURCES)
  const [query, setQuery] = useState('')

  const sources = useMemo(() => skills.data?.sources ?? [], [skills.data])
  const prioritized = useMemo(() => byPriority(sources), [sources])
  const total = sources.reduce((sum, s) => sum + s.skills.length, 0)
  const activeCount = sources.reduce((sum, s) => sum + s.skills.filter((k) => !k.problems.length && !k.shadowed_by).length, 0)

  useEffect(() => {
    if (hashTarget === 'import') setImportOpen(true)
  }, [hashTarget])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const leaveEditor = async () => {
    if (dirty) {
      const ok = await confirm({
        title: '放弃未保存的修改？',
        description: '当前技能有未保存的修改，返回技能库后这些修改会丢失。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        danger: true,
      })
      if (!ok) return
    }
    setDirty(false)
    setActiveSkill(null)
  }

  const cards = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const items: { skill: SkillSummary; source: SkillSource; highestPriority: boolean }[] = []
    prioritized.forEach((src, index) => {
      if (sourceFilter !== ALL_SOURCES && src.key !== sourceFilter) return
      for (const skill of src.skills) {
        if (needle) {
          const hay = `${skill.name} ${skill.description} ${src.label}`.toLowerCase()
          if (!hay.includes(needle)) continue
        }
        items.push({ skill, source: src, highestPriority: index === 0 && prioritized.length > 1 })
      }
    })
    return items
  }, [prioritized, sourceFilter, query])

  // 专注左右分屏编辑器视图
  if (activeSkill) {
    return (
      <FocusedSkillEditor
        key={`${activeSkill.source}/${activeSkill.name}`}
        source={activeSkill.source}
        name={activeSkill.name}
        onBack={() => void leaveEditor()}
        onDirtyChange={setDirty}
        onDeleted={() => {
          setDirty(false)
          setActiveSkill(null)
        }}
      />
    )
  }

  // 技能卡片目录视图
  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          skills.data && (
            <>
              <Button size="sm" onClick={() => setNewOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                新建
              </Button>
              <Button variant="primary" size="sm" onClick={() => setImportOpen(true)}>
                <FolderInput className="size-3.5" aria-hidden />
                导入技能
              </Button>
            </>
          )
        }
      >
        <TopBarTitle>技能手册</TopBarTitle>
        {skills.data && (
          <Badge tone="gray" size="xs" className="font-mono tabular-nums">
            {activeCount} / {total} 生效
          </Badge>
        )}
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">
          {skills.isLoading && <ListSkeleton rows={6} label="加载技能" />}
          {skills.error && <ErrorBox error={skills.error} />}

          {skills.data && (
            <>
              {total > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div
                    role="tablist"
                    aria-label="按来源筛选技能"
                    className="relative inline-flex items-center gap-0.5 overflow-x-auto rounded-lg bg-muted p-0.5"
                  >
                    <SegmentThumb active={sourceFilter} className="rounded-md" />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sourceFilter === ALL_SOURCES}
                      data-segment={ALL_SOURCES}
                      onClick={() => setSourceFilter(ALL_SOURCES)}
                      className={`relative inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                        sourceFilter === ALL_SOURCES ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span>全部来源</span>
                      <span className="font-mono text-[11px] tabular-nums opacity-70">{total}</span>
                    </button>
                    {prioritized.map((src) => (
                      <button
                        key={src.key}
                        type="button"
                        role="tab"
                        aria-selected={sourceFilter === src.key}
                        data-segment={src.key}
                        onClick={() => setSourceFilter(src.key)}
                        className={`relative inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          sourceFilter === src.key ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>{src.label}</span>
                        <span className="font-mono text-[11px] tabular-nums opacity-70">{src.skills.length}</span>
                      </button>
                    ))}
                  </div>

                  <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden
                    />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索技能名称或触发描述…"
                      aria-label="搜索技能"
                      className={inputClass('sm', 'pl-8 pr-7 text-xs')}
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        aria-label="清空搜索"
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3.5" aria-hidden />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {total === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-card/60">
                  <EmptyState icon={BookOpen} title="还没有技能手册">
                    <p>团队写好的排查手册，agent 按名称与描述按需读取全文，装多少本都不会撑大上下文。</p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      <Button size="sm" onClick={() => setNewOpen(true)}>
                        <Plus className="size-3.5" aria-hidden />
                        新建手册
                      </Button>
                      <Button variant="primary" size="sm" onClick={() => setImportOpen(true)}>
                        <FolderInput className="size-3.5" aria-hidden />
                        导入技能
                      </Button>
                    </div>
                  </EmptyState>
                </div>
              ) : cards.length === 0 ? (
                <div className="flex animate-fade-in flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card/60 px-6 py-12 text-center">
                  <p className="text-sm font-medium text-foreground">没有匹配的技能手册</p>
                  <Button
                    size="sm"
                    onClick={() => {
                      setSourceFilter(ALL_SOURCES)
                      setQuery('')
                    }}
                  >
                    清除筛选
                  </Button>
                </div>
              ) : (
                <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                  {cards.map(({ skill, source, highestPriority }) => (
                    <SkillCard
                      key={`${source.key}/${skill.name}`}
                      skill={skill}
                      source={source}
                      highestPriority={highestPriority}
                      onOpen={() => setActiveSkill({ source: source.key, name: skill.name })}
                    />
                  ))}
                </div>
              )}

              {/* 底部来源目录摘要 */}
              {prioritized.length > 0 && (
                <div className="rounded-xl border border-border/70 bg-muted/25 px-4 py-3 text-xs text-muted-foreground">
                  <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground/80">
                    <Layers className="size-3.5" aria-hidden />
                    技能加载目录（同名时按从上到下优先级覆盖）
                  </div>
                  <ul className="space-y-1">
                    {prioritized.map((src, idx) => (
                      <li key={src.key} className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground/80">{src.label}</span>
                        {idx === 0 && prioritized.length > 1 && (
                          <Badge tone="blue" size="xs">
                            优先级最高
                          </Badge>
                        )}
                        <code className="truncate font-mono text-[11px]">{src.directory}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <Presence>
        {newOpen && skills.data && (
          <NewSkillModal
            sources={sources}
            onClose={() => setNewOpen(false)}
            onCreated={(src, name) => {
              setNewOpen(false)
              setActiveSkill({ source: src, name })
            }}
          />
        )}
      </Presence>
      <Presence>
        {importOpen && skills.data && (
          <ImportSkillModal
            sources={sources}
            onClose={() => setImportOpen(false)}
            onImported={(src, name) => {
              setImportOpen(false)
              setActiveSkill({ source: src, name })
            }}
          />
        )}
      </Presence>
    </div>
  )
}
