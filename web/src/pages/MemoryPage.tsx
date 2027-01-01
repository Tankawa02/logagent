import { useMutation, useQuery } from '@tanstack/react-query'
import { Brain, Pencil, Search, Sparkles, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useConfirm, useToast } from '../components/Feedback'
import { ListMotion } from '../components/ListMotion'
import {
  CandidateSection,
  KIND_HINT,
  KIND_SHORT,
  KindBadge,
  MEMORY_FIELD,
  SimilarPrompt,
  useRefreshMemory,
} from '../components/MemoryCandidate'
import { ScopeMenu } from '../components/ScopeMenu'
import { SegmentThumb } from '../components/SegmentThumb'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { Badge, Button, EmptyState, ErrorBox, inputClass, Kbd, ListSkeleton, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { formatDay } from '../lib/day'
import { isComposingEvent, MOD } from '../lib/shortcuts'
import type { MemoryIndex, MemoryItem, MemoryKind, MemorySaveResult } from '../lib/types'

const GLOBAL = '__global__'
const MAX = 300
const KINDS: MemoryKind[] = ['preference', 'term', 'fact']
const ORIGIN_LABEL: Record<string, string> = { explicit: '手动添加', suggested: '对话确认' }
function scopeValue(project: string | null): string {
  return project ?? GLOBAL
}

/** 轻量 Quick-Add 记忆输入条：默认单行不占首屏，输入长内容或触发相似冲突时自然展开 */
function MemoryQuickAdd({ index }: { index: MemoryIndex }) {
  const refresh = useRefreshMemory()
  const toast = useToast()
  const [text, setText] = useState('')
  const [kind, setKind] = useState<MemoryKind>('preference')
  const [scope, setScope] = useState(GLOBAL)
  const [similar, setSimilar] = useState<MemoryItem[] | null>(null)

  const save = useMutation({
    mutationFn: (extra: { replace_id?: number; force?: boolean }) =>
      api.addMemory({ text: text.trim(), kind, project: scope === GLOBAL ? null : scope, ...extra }),
    onSuccess: (result: MemorySaveResult) => {
      if (!result.saved) {
        setSimilar(result.similar)
        return
      }
      setSimilar(null)
      setText('')
      toast(result.updated ? '已更新这条记忆' : '已记住')
      refresh()
    },
  })

  const submit = () => {
    if (text.trim() && !save.isPending) save.mutate({})
  }

  const chooseKind = (next: MemoryKind) => {
    setKind(next)
    setSimilar(null)
    // 表达偏好默认全局；术语、事实挂在项目上，与 CLI 的默认归类一致
    if (next === 'preference') setScope(GLOBAL)
    else if (scope === GLOBAL && index.projects.length === 1) setScope(index.projects[0].key)
  }

  const multiline = text.includes('\n') || text.length > 68

  return (
    <section
      aria-labelledby="mem-new"
      className="rounded-xl border border-border bg-card shadow-card transition-[border-color,box-shadow] focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/20"
    >
      <h2 id="mem-new" className="sr-only">
        快速新增记忆
      </h2>
      <form
        className="space-y-2.5 p-3"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="flex items-start gap-2.5 px-1">
          <Sparkles className="mt-1.5 size-4 shrink-0 text-brand-strong/80" aria-hidden />
          <div className="min-w-0 flex-1">
            <label htmlFor="mem-text" className="sr-only">
              记忆内容
            </label>
            <textarea
              id="mem-text"
              rows={multiline ? 2 : 1}
              maxLength={MAX}
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                setSimilar(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) {
                  e.preventDefault()
                  submit()
                }
              }}
              placeholder="快速记住一条偏好、术语或项目事实… 例如：报告先写结论再写证据；“网关”指 account-gateway"
              className="w-full resize-none bg-transparent py-1 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5">
          <div role="radiogroup" aria-label="记忆类型" className="relative inline-flex rounded-lg bg-muted p-0.5">
            <SegmentThumb active={kind} className="rounded-md" />
            {KINDS.map((k) => (
              <label
                key={k}
                data-segment={k}
                title={KIND_HINT[k]}
                className={`relative cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors focus-within:ring-2 focus-within:ring-ring/40 ${
                  kind === k ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <input type="radio" name="mem-kind" value={k} checked={kind === k} onChange={() => chooseKind(k)} className="sr-only" />
                {KIND_SHORT[k]}
              </label>
            ))}
          </div>

          <ScopeMenu
            label="作用范围"
            value={scope}
            onChange={(next) => {
              setScope(next)
              setSimilar(null)
            }}
            options={[{ value: GLOBAL, label: '全局' }, ...index.projects.map((p) => ({ value: p.key, label: p.label, title: p.key }))]}
          />

          <div className="ml-auto flex items-center gap-2.5">
            {text.length > 0 && (
              <span
                className={`font-mono text-[11px] tabular-nums ${
                  text.length > MAX - 30 ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'
                }`}
              >
                {text.length}/{MAX}
              </span>
            )}
            <Button type="submit" variant="primary" size="xs" className="h-7 px-3" disabled={!text.trim() || save.isPending}>
              {save.isPending && <Spinner className="size-3" />}
              <span>记住</span>
              <Kbd className="ml-0.5 hidden border-white/25 bg-white/15 px-1 text-[10px] text-primary-foreground sm:inline-flex">
                {MOD}↵
              </Kbd>
            </Button>
          </div>
        </div>

        {similar && (
          <SimilarPrompt
            similar={similar}
            busy={save.isPending}
            onReplace={(id) => save.mutate({ replace_id: id })}
            onForce={() => save.mutate({ force: true })}
            onCancel={() => setSimilar(null)}
          />
        )}
        {save.error && <ErrorBox error={save.error} />}
      </form>
    </section>
  )
}

function MemoryRow({ memory }: { memory: MemoryItem }) {
  const refresh = useRefreshMemory()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(memory.text)
  const confirm = useConfirm()
  const toast = useToast()
  const update = useMutation({
    mutationFn: () => api.updateMemory(memory.id, text.trim()),
    onSuccess: () => {
      setEditing(false)
      refresh()
      toast('已更新这条记忆')
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteMemory(memory.id),
    onSuccess: () => {
      refresh()
      toast('已删除这条记忆', {
        tone: 'info',
        action: {
          label: '撤销',
          onClick: () => {
            void api
              .addMemory({ text: memory.text, kind: memory.kind, project: memory.project, force: true })
              .then(() => {
                refresh()
                toast('已恢复这条记忆')
              })
              .catch(() => {
                toast('恢复失败，请重新添加', 'error')
              })
          },
        },
      })
    },
  })

  const commit = () => {
    if (update.isPending) return
    if (text.trim() && text.trim() !== memory.text) update.mutate()
    else setEditing(false)
  }
  const cancel = () => {
    setText(memory.text)
    update.reset()
    setEditing(false)
  }

  return (
    <li data-motion-key={memory.id} className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-accent/35">
      <div className="mt-0.5 shrink-0">
        <KindBadge kind={memory.kind} />
      </div>
      <div className="min-w-0 flex-1">
        {editing ? (
          <div className="space-y-2">
            <label htmlFor={`edit-${memory.id}`} className="sr-only">
              编辑记忆
            </label>
            <textarea
              id={`edit-${memory.id}`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposingEvent(e)) commit()
                if (e.key === 'Escape') cancel()
              }}
              rows={2}
              maxLength={MAX}
              autoFocus
              className={`${MEMORY_FIELD} resize-none`}
            />
            <div className="flex gap-2">
              <Button variant="primary" size="xs" disabled={update.isPending || !text.trim()} onClick={commit}>
                保存
              </Button>
              <Button variant="ghost" size="xs" onClick={cancel}>
                取消
              </Button>
            </div>
          </div>
        ) : (
          <>
            <p className="whitespace-pre-wrap text-[13.5px] leading-6 text-foreground [overflow-wrap:anywhere]">{memory.text}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-muted-foreground">
              <span className="font-mono text-[11px]" title={memory.project ?? '对所有项目生效'}>
                {memory.scope_label}
              </span>
              <span>·</span>
              <span>{ORIGIN_LABEL[memory.origin] ?? memory.origin}</span>
              <span>·</span>
              <time dateTime={memory.updated_at}>{formatDay(memory.updated_at)}</time>
            </p>
          </>
        )}
        {(update.error || remove.error) && (
          <div className="mt-2">
            <ErrorBox error={update.error ?? remove.error} />
          </div>
        )}
      </div>
      {!editing && (
        <div className="flex shrink-0 items-center gap-0.5 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            onClick={() => {
              setText(memory.text)
              update.reset()
              setEditing(true)
            }}
            aria-label="编辑这条记忆"
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:text-red-600"
            disabled={remove.isPending}
            onClick={async () => {
              const ok = await confirm({
                title: '删除这条记忆？',
                description: `「${memory.text}」删除后，之后的分析不会再参考它。`,
                confirmLabel: '删除',
                danger: true,
              })
              if (ok) remove.mutate()
            }}
            aria-label="删除这条记忆"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      )}
    </li>
  )
}

function MemoryList({ index }: { index: MemoryIndex }) {
  const [kind, setKind] = useState<MemoryKind | 'all'>('all')
  const [scope, setScope] = useState('all')
  const [q, setQ] = useState('')
  const scopes = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of index.memories) map.set(scopeValue(m.project), m.scope_label)
    return [...map.entries()]
  }, [index.memories])
  const effectiveScope = scope === 'all' || scopes.some(([value]) => value === scope) ? scope : 'all'
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return index.memories.filter(
      (m) =>
        (kind === 'all' || m.kind === kind) &&
        (effectiveScope === 'all' || scopeValue(m.project) === effectiveScope) &&
        (!needle || m.text.toLowerCase().includes(needle)),
    )
  }, [index.memories, kind, effectiveScope, q])
  const counts = useMemo(() => {
    const result: Record<string, number> = { all: index.memories.length }
    for (const m of index.memories) result[m.kind] = (result[m.kind] ?? 0) + 1
    return result
  }, [index.memories])
  const tabs: { id: MemoryKind | 'all'; label: string }[] = [
    { id: 'all', label: '全部' },
    ...KINDS.map((k) => ({ id: k, label: KIND_SHORT[k] })),
  ]

  const clearFilters = () => {
    setKind('all')
    setScope('all')
    setQ('')
  }

  return (
    <section aria-labelledby="mem-saved" className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <h2 id="mem-saved" className="sr-only">
        已保存的记忆
      </h2>
      <div className="flex flex-wrap items-center gap-2.5 border-b border-border bg-muted/30 px-3.5 py-2.5">
        <div role="group" aria-label="按类型筛选" className="relative flex gap-0.5 rounded-lg bg-muted p-0.5">
          <SegmentThumb active={kind} className="rounded-md" />
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              data-segment={t.id}
              aria-pressed={kind === t.id}
              onClick={() => setKind(t.id)}
              className={`relative inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 ${
                kind === t.id ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <span>{t.label}</span>
              <span className="font-mono text-[11px] tabular-nums opacity-70">{counts[t.id] ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:w-44 sm:flex-initial">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="筛选记忆…"
              aria-label="搜索记忆"
              className={inputClass('sm', 'h-7 pl-8 pr-7 text-xs')}
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ('')}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden />
              </button>
            )}
          </div>
          {scopes.length > 1 && (
            <ScopeMenu
              label="按范围筛选"
              prefix="范围"
              align="end"
              value={effectiveScope}
              onChange={setScope}
              options={[{ value: 'all', label: '全部' }, ...scopes.map(([value, label]) => ({ value, label }))]}
            />
          )}
        </div>
      </div>

      <ListMotion order={items.map((m) => m.id).join()} disabled={q.trim() !== ''}>
        {index.memories.length === 0 ? (
          <EmptyState icon={Brain} title="还没有记忆">
            在上方输入条快速添加，或在对话里说“记住……”。
          </EmptyState>
        ) : items.length === 0 ? (
          <div className="flex animate-fade-in flex-col items-center gap-2 px-6 py-12 text-center">
            <p className="text-sm font-medium text-foreground">没有符合条件的记忆</p>
            <Button size="sm" onClick={clearFilters}>
              清除筛选
            </Button>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {items.map((m) => (
              <MemoryRow key={m.id} memory={m} />
            ))}
          </ul>
        )}
      </ListMotion>
    </section>
  )
}

export function MemoryPage() {
  const memory = useQuery({ queryKey: ['memory'], queryFn: api.memory })
  const data = memory.data

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar
        actions={
          data && data.pending.length > 0 ? (
            <Badge tone="amber" size="xs" dot className="tabular-nums">
              {data.pending.length} 条待确认
            </Badge>
          ) : undefined
        }
      >
        <TopBarTitle>长期记忆</TopBarTitle>
        {data && (
          <Badge tone="gray" size="xs" className="font-mono tabular-nums">
            {data.memories.length} 条
          </Badge>
        )}
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
          {memory.isLoading && <ListSkeleton rows={5} label="加载记忆" />}
          {memory.error && <ErrorBox error={memory.error} />}

          {data && (
            <>
              <CandidateSection candidates={data.pending} />
              <MemoryQuickAdd index={data} />
              <MemoryList index={data} />
              <p className="truncate font-mono text-xs text-muted-foreground" title={data.path}>
                存储位置：{data.path}
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
