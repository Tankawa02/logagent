import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { AlertTriangle, BookOpen, FileText, FolderInput, FolderOpen, Layers, Link2, Plus, Save, Trash2 } from 'lucide-react'
import { useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Markdown } from '../components/Markdown'
import { useConfirm, useToast } from '../components/Feedback'
import { ImportSkill } from '../components/ImportSkill'
import { SegmentThumb } from '../components/SegmentThumb'
import { Select } from '../components/Select'
import { SkillSetup } from '../components/SkillSetup'
import { TopBar, TopBarTitle } from '../components/TopBar'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Empty,
  EmptyState,
  ErrorBox,
  inputClass,
  Kbd,
  ListSkeleton,
  Notice,
  Spinner,
} from '../components/ui'
import { api } from '../lib/api'
import { invalidateSkills } from '../lib/query-keys'
import { MOD } from '../lib/shortcuts'
import type { SkillSource, SkillSummary } from '../lib/types'

type Selection = { kind: 'skill'; source: string; name: string } | { kind: 'new' } | { kind: 'import' } | null

const FIELD = inputClass('md')
const NAME_RULE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const FRONTMATTER = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/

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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

function SkillRow({ skill, active, onSelect }: { skill: SkillSummary; active: boolean; onSelect: () => void }) {
  const broken = skill.problems.length > 0
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? 'true' : undefined}
        className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${
          active ? 'bg-card shadow-card ring-1 ring-inset ring-border' : 'hover:bg-accent/60'
        }`}
      >
        {broken ? (
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-label="格式有问题" />
        ) : (
          <BookOpen className={`mt-0.5 size-3.5 shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`} aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate font-mono text-xs font-medium ${skill.shadowed_by ? 'text-muted-foreground line-through' : 'text-foreground'}`}
          >
            {skill.name}
          </span>
          <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
            {broken ? skill.problems[0] : skill.shadowed_by ? `被「${skill.shadowed_by}」的同名技能覆盖` : skill.description}
          </span>
        </span>
        {skill.readonly && <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="符号链接，只读" />}
        {skill.files > 1 && (
          <span
            className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            title={`目录包含 ${skill.files} 个文件`}
          >
            {skill.files} 文件
          </span>
        )}
      </button>
    </li>
  )
}

function SourceList({
  sources,
  selection,
  onSelect,
}: {
  sources: SkillSource[]
  selection: Selection
  onSelect: (next: Selection) => void
}) {
  return (
    <div className="px-2 pb-3">
      {byPriority(sources).map((source, index) => (
        <section key={source.key} className="pt-3" aria-labelledby={`source-${source.key}`}>
          <div className="flex items-center justify-between gap-2 px-2">
            <h3 id={`source-${source.key}`} className="flex items-center gap-1.5 text-xs font-medium text-foreground/80">
              {source.label}
              {index === 0 && sources.length > 1 && (
                <span className="rounded bg-brand-soft px-1.5 font-normal text-brand-strong">优先级最高</span>
              )}
            </h3>
            <span className="text-xs tabular-nums text-muted-foreground">{source.skills.length}</span>
          </div>
          <p className="truncate px-2 font-mono text-xs text-muted-foreground" title={source.directory}>
            {source.directory}
          </p>
          {source.skills.length === 0 ? (
            <p className="px-2 pt-2 text-xs text-muted-foreground">{source.exists ? '目录里还没有技能' : '目录尚不存在，新建时自动创建'}</p>
          ) : (
            <ul className="mt-1.5 space-y-0.5">
              {source.skills.map((skill) => (
                <SkillRow
                  key={skill.name}
                  skill={skill}
                  active={selection?.kind === 'skill' && selection.source === source.key && selection.name === skill.name}
                  onSelect={() => onSelect({ kind: 'skill', source: source.key, name: skill.name })}
                />
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  )
}

function NewSkillForm({
  sources,
  onCreated,
  onCancel,
}: {
  sources: SkillSource[]
  onCreated: (source: string, name: string) => void
  onCancel: () => void
}) {
  const client = useQueryClient()
  const [source, setSource] = useState(sources[0]?.key ?? 'user')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const validName = NAME_RULE.test(name) && name.length <= 64
  const target = sources.find((s) => s.key === source)
  const toast = useToast()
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

  return (
    <Card>
      <CardHeader title="新建技能" />
      <form onSubmit={submit} className="space-y-4 px-4 py-4">
        <div className="space-y-1.5">
          <label htmlFor="skill-source" className="text-xs font-medium text-foreground">
            保存到
          </label>
          <Select
            id="skill-source"
            value={source}
            onChange={setSource}
            options={byPriority(sources).map((s) => ({ value: s.key, label: s.label, hint: s.hint }))}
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
          <p id="skill-name-hint" className={`text-xs ${name && !validName ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
            小写字母、数字和单个连字符，同时作为目录名
          </p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="skill-desc" className="text-xs font-medium text-foreground">
            描述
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
          <p className="text-xs text-muted-foreground">模型只看到名称和这句描述，靠它判断什么时候读全文</p>
        </div>
        {create.error && <ErrorBox error={create.error} />}
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" variant="primary" disabled={!validName || create.isPending}>
            {create.isPending ? <Spinner className="h-3 w-3" /> : <Plus className="h-4 w-4" aria-hidden />}
            创建并编辑
          </Button>
        </div>
      </form>
    </Card>
  )
}

function SkillEditor({
  source,
  name,
  onDirtyChange,
  onDeleted,
}: {
  source: string
  name: string
  onDirtyChange: (dirty: boolean) => void
  onDeleted: () => void
}) {
  const client = useQueryClient()
  const detail = useQuery({ queryKey: ['skill', source, name], queryFn: ({ signal }) => api.skill(source, name, signal) })
  const [draft, setDraft] = useState<string | null>(null)
  const [tab, setTab] = useState<'edit' | 'preview'>('edit')
  const tabBaseId = useId()
  const content = draft ?? detail.data?.content ?? ''
  const dirty = draft !== null && draft !== detail.data?.content

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const confirm = useConfirm()
  const toast = useToast()
  const save = useMutation({
    mutationFn: () => api.saveSkill(source, name, content),
    onSuccess: (data) => {
      client.setQueryData(['skill', source, name], data)
      setDraft(null)
      invalidateSkills(client)
      toast(`已保存「${name}」，下一轮对话起生效`)
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteSkill(source, name),
    onSuccess: () => {
      // 同步从缓存列表剔除刚删掉的 skill，避免删除首个技能时 effect 用旧缓存再次选中它触发 404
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

  if (detail.isLoading) {
    return <ListSkeleton rows={6} label="加载技能内容" />
  }
  if (detail.error) return <ErrorBox error={detail.error} />
  const data = detail.data!
  const body = content.replace(FRONTMATTER, '')
  const frontmatterDesc = extractDescription(content)

  const onEditorKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      if (dirty && !save.isPending && !data.readonly) save.mutate()
    }
  }

  return (
    <div onKeyDown={onEditorKeyDown}>
      <Card className="flex min-h-0 flex-col overflow-hidden">
        <div className="space-y-1.5 border-b border-border bg-muted/30 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate font-mono text-sm font-semibold text-foreground">{data.name}</h2>
            <Badge size="xs">{data.source_label}</Badge>
            {data.files.length > 1 && (
              <Badge tone="gray" size="xs" className="tabular-nums" title={data.files.join('\n')}>
                {data.files.length} 个文件
              </Badge>
            )}
            {dirty && (
              <Badge tone="amber" size="xs" dot>
                未保存
              </Badge>
            )}
            <div className="ml-auto flex items-center gap-2">
              <div role="tablist" aria-label="视图" className="relative flex rounded-md bg-muted p-0.5 text-xs">
                <SegmentThumb active={tab} className="rounded" />
                {(['edit', 'preview'] as const).map((key) => {
                  const selected = tab === key
                  return (
                    <button
                      key={key}
                      id={`${tabBaseId}-tab-${key}`}
                      type="button"
                      role="tab"
                      data-segment={key}
                      tabIndex={selected ? 0 : -1}
                      aria-selected={selected}
                      aria-controls={`${tabBaseId}-panel-${key}`}
                      onClick={() => setTab(key)}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                          e.preventDefault()
                          const next = key === 'edit' ? 'preview' : 'edit'
                          setTab(next)
                          document.getElementById(`${tabBaseId}-tab-${next}`)?.focus()
                        }
                      }}
                      className={`relative rounded px-2 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      {key === 'edit' ? '编辑' : '预览'}
                    </button>
                  )
                })}
              </div>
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
          </div>
          {frontmatterDesc && <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">{frontmatterDesc}</p>}
        </div>

        {(data.readonly || save.error || remove.error || data.problems.length > 0) && (
          <div className="space-y-2 border-b border-border px-4 py-3">
            {data.readonly && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Link2 className="size-4 shrink-0" aria-hidden />
                这是符号链接的技能，只能查看；如需修改，请到链接目标处在本地编辑。
              </p>
            )}
            {save.error && <ErrorBox error={save.error} />}
            {remove.error && <ErrorBox error={`删除失败：${errorText(remove.error)}`} />}
            {data.problems.length > 0 && !save.error && (
              <Notice tone="amber" className="flex gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <div>
                  <p className="font-medium">这本手册目前不会被加载</p>
                  <ul className="mt-0.5 list-disc pl-4 text-xs leading-5">
                    {data.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
              </Notice>
            )}
          </div>
        )}

        {data.files.length > 1 && <SkillSetup source={source} name={name} readonly={data.readonly} />}

        {tab === 'edit' ? (
          <div
            id={`${tabBaseId}-panel-edit`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-edit`}
            className="flex flex-1 animate-tab-in flex-col motion-reduce:animate-none"
          >
            <textarea
              value={content}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              readOnly={data.readonly}
              aria-label={`${data.name} 的 SKILL.md`}
              className="min-h-[28rem] flex-1 resize-y bg-transparent px-4 py-3 font-mono text-[13px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            />
          </div>
        ) : (
          <div
            id={`${tabBaseId}-panel-preview`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-preview`}
            className="min-h-[28rem] flex-1 animate-tab-in overflow-auto px-5 py-4 motion-reduce:animate-none"
          >
            {body.trim() ? (
              <div className="mx-auto max-w-3xl">
                <Markdown text={body} />
              </div>
            ) : (
              <Empty>正文为空</Empty>
            )}
          </div>
        )}

        <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-xs tabular-nums text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1">
            <FolderOpen className="size-3 shrink-0" aria-hidden />
            <span className="truncate font-mono" title={data.path}>
              {data.path}
            </span>
          </span>
          {data.files.length > 1 && (
            <span className="flex items-center gap-1" title={data.files.join('\n')}>
              <FileText className="h-3 w-3" aria-hidden />
              {data.files.length} 个文件
            </span>
          )}
          {data.updated_at && <span className="ml-auto">更新于 {data.updated_at}</span>}
        </footer>
      </Card>
    </div>
  )
}

export function SkillsPage() {
  const skills = useQuery({ queryKey: ['skills'], queryFn: api.skills })
  const { hash } = useLocation()
  const [selection, setSelection] = useState<Selection>(hash === 'import' ? { kind: 'import' } : null)
  const [dirty, setDirty] = useState(false)
  const sources = useMemo(() => skills.data?.sources ?? [], [skills.data])
  const total = sources.reduce((sum, s) => sum + s.skills.length, 0)
  const active = sources.reduce((sum, s) => sum + s.skills.filter((k) => !k.problems.length && !k.shadowed_by).length, 0)

  useEffect(() => {
    if (hash === 'import') setSelection({ kind: 'import' })
  }, [hash])

  useEffect(() => {
    if (!sources.length) return
    if (selection?.kind === 'new' || selection?.kind === 'import') return
    const exists =
      selection?.kind === 'skill' && sources.some((s) => s.key === selection.source && s.skills.some((k) => k.name === selection.name))
    if (exists) return
    const first = byPriority(sources).find((s) => s.skills.length)
    setSelection(first ? { kind: 'skill', source: first.key, name: first.skills[0].name } : null)
  }, [sources, selection])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const confirm = useConfirm()
  const select = async (next: Selection) => {
    if (dirty) {
      const ok = await confirm({
        title: '放弃未保存的修改？',
        description: '当前技能有未保存的修改，离开后这些修改会丢失。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        danger: true,
      })
      if (!ok) return
    }
    setDirty(false)
    setSelection(next)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          <>
            <Button size="sm" onClick={() => select({ kind: 'new' })}>
              <Plus className="size-3.5" aria-hidden />
              新建
            </Button>
            <Button variant="primary" size="sm" onClick={() => select({ kind: 'import' })}>
              <FolderInput className="size-3.5" aria-hidden />
              导入技能
            </Button>
          </>
        }
      >
        <TopBarTitle>技能手册</TopBarTitle>
        {skills.data && (
          <Badge tone="gray" size="xs" className="font-mono tabular-nums">
            {active} / {total} 生效
          </Badge>
        )}
      </TopBar>

      {skills.isLoading && (
        <div className="grid items-start gap-5 p-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
          <ListSkeleton rows={4} label="加载技能" />
          <ListSkeleton rows={6} label="加载技能" className="hidden lg:block" />
        </div>
      )}
      {skills.error && (
        <div className="p-4">
          <ErrorBox error={skills.error} />
        </div>
      )}

      {skills.data && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          <aside
            aria-label="技能列表"
            className="shrink-0 border-b border-border bg-muted/20 lg:w-80 lg:overflow-y-auto lg:border-b-0 lg:border-r"
          >
            <div className="flex items-center justify-between gap-2 px-4 pb-1 pt-3">
              <h2 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Layers className="size-3.5" aria-hidden />
                来源
              </h2>
              <span className="text-xs tabular-nums text-muted-foreground">
                {active} / {total} 生效
              </span>
            </div>
            <SourceList sources={sources} selection={selection} onSelect={select} />
          </aside>

          <div className="min-w-0 flex-1 p-4 lg:overflow-y-auto">
            {selection?.kind === 'import' ? (
              <ImportSkill
                sources={byPriority(sources)}
                onCancel={() => setSelection(null)}
                onImported={(source, name) => setSelection({ kind: 'skill', source, name })}
              />
            ) : selection?.kind === 'new' ? (
              <NewSkillForm
                sources={sources}
                onCancel={() => setSelection(null)}
                onCreated={(source, name) => setSelection({ kind: 'skill', source, name })}
              />
            ) : selection?.kind === 'skill' ? (
              <SkillEditor
                key={`${selection.source}/${selection.name}`}
                source={selection.source}
                name={selection.name}
                onDirtyChange={setDirty}
                onDeleted={() => {
                  setDirty(false)
                  setSelection(null)
                }}
              />
            ) : (
              <Card>
                <EmptyState icon={BookOpen} title="还没有技能">
                  点「导入技能」添加现成的 skill 文件夹或压缩包，或点「新建」自己写一本排查手册。
                </EmptyState>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
