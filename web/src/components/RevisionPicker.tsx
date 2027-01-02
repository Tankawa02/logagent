import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, GitBranch, GitCommitHorizontal, Search } from 'lucide-react'
import { useState } from 'react'
import { isComposingEvent } from '../lib/shortcuts'
import { revisionLabel } from '../lib/tasks'
import type { GitRevisions } from '../lib/types'
import { inputClass, Spinner } from './ui'

interface Choice {
  ref: string
  name: string
  detail: string
}

function choices(revisions: GitRevisions, branches: string[], search: string): Choice[] {
  const { current, refs, snapshot_id: managed, commits } = revisions
  const remote = new Set(branches.map((name) => 'origin/' + name))
  const all: Choice[] = [
    { ref: 'HEAD', name: revisionLabel('HEAD', current), detail: managed ? '当前快照' : '当前版本' },
    { ref: 'HEAD~1', name: revisionLabel('HEAD~1', current), detail: '' },
    ...refs.filter((ref) => ref !== current && !remote.has(ref)).map((ref) => ({ ref, name: ref, detail: '本地已有' })),
    ...branches.map((name) => ({ ref: 'origin/' + name, name, detail: '远程分支' })),
    ...commits.map((ref) => ({ ref, name: ref.slice(0, 12), detail: '提交' })),
  ]
  const needle = search.toLowerCase()
  const filtered = all.filter(({ ref, name }) => ref.toLowerCase().includes(needle) || name.toLowerCase().includes(needle))
  if (search && !filtered.some(({ ref, name }) => ref === search || name === search)) {
    filtered.push({ ref: search, name: search, detail: '使用输入的版本' })
  }
  return filtered
}

/** 每次打开时展示所有候选。搜索文字只用于筛选，选中或确认后才开始查询差异。 */
export function RevisionPicker({
  id,
  label,
  value,
  onChange,
  revisions,
  branches,
  loading,
  offline,
}: {
  id: string
  label: string
  value: string
  onChange: (ref: string) => void
  revisions?: GitRevisions
  branches: string[]
  loading: boolean
  offline: boolean
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [highlight, setHighlight] = useState(-1)
  const options = open && revisions ? choices(revisions, branches, search.trim()) : []
  const selected = revisionLabel(value, revisions?.current)
  const active = options[highlight]
  function select(ref: string) {
    setOpen(false)
    onChange(ref)
  }
  return (
    <div className="min-w-0 space-y-1">
      <label className="block text-xs text-muted-foreground" htmlFor={id}>
        {label}
      </label>
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          setSearch('')
          setHighlight(-1)
        }}
      >
        <Popover.Trigger
          id={id}
          type="button"
          disabled={!revisions}
          aria-label={label}
          title={selected}
          className={inputClass('sm', 'flex w-full items-center gap-1.5 text-left')}
        >
          <GitBranch aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{selected || '选择版本'}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="start"
            sideOffset={5}
            collisionPadding={12}
            aria-label={'选择' + label}
            className="z-50 flex max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[max(20rem,var(--radix-popover-trigger-width))] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg"
          >
            <div className="flex items-center gap-2 border-b border-border px-3">
              <Search aria-hidden className="size-4 text-muted-foreground" />
              <input
                role="combobox"
                aria-label={'搜索' + label}
                aria-expanded="true"
                aria-controls={id + '-list'}
                aria-activedescendant={active ? id + '-' + highlight : undefined}
                value={search}
                placeholder="搜索分支、标签或输入提交号"
                className="min-w-0 flex-1 bg-transparent py-2.5 text-sm outline-none"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => {
                  setSearch(e.target.value)
                  setHighlight(-1)
                }}
                onKeyDown={(e) => {
                  if (isComposingEvent(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const exact = options.find((o) => o.ref === search.trim() || o.name === search.trim())
                    const choice = active ?? exact ?? (search.trim() ? options[0] : undefined)
                    if (choice) select(choice.ref)
                  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    const next = e.key === 'ArrowDown' ? Math.min(highlight + 1, options.length - 1) : Math.max(0, highlight - 1)
                    setHighlight(next)
                    document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' })
                  }
                }}
              />
            </div>
            {loading && (
              <p className="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
                <Spinner />
                正在获取远程分支…
              </p>
            )}
            {offline && <p className="px-3 pt-2 text-xs text-muted-foreground">远程分支暂不可用，已列出缓存版本</p>}
            <div role="listbox" id={id + '-list'} aria-label={label} className="min-h-0 overflow-auto p-1">
              {options.map((o, i) => {
                const Icon = o.ref === 'HEAD~1' || /^[0-9a-f]{40,64}$/.test(o.ref) ? GitCommitHorizontal : GitBranch
                return (
                  <button
                    type="button"
                    role="option"
                    id={id + '-' + i}
                    key={o.ref}
                    aria-selected={o.ref === value}
                    title={o.name}
                    tabIndex={-1}
                    className={
                      'flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-muted aria-selected:text-brand-strong ' +
                      (active === o ? 'bg-muted' : '')
                    }
                    onClick={() => select(o.ref)}
                  >
                    <Icon aria-hidden className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-all">{o.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{o.detail}</span>
                    {o.ref === value && <Check className="size-4 shrink-0" aria-hidden />}
                  </button>
                )
              })}
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  )
}
