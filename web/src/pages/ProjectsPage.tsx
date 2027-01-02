import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { Bug, CodeXml, FolderGit2, FolderKanban, GitCompare, Pencil, Plus, ScrollText, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useConfirm, useToast } from '../components/Feedback'
import { LogSourcePicker } from '../components/LogSourcePicker'
import { SourcePicker, type SourceValidity } from '../components/SourcePicker'
import { PageScaffold } from '../components/TopBar'
import { Button, Card, ErrorBox, inputClass, Spinner } from '../components/ui'
import { api } from '../lib/api'
import { readDraft, writeDraft } from '../lib/draft'
import { defaultLogSourceTab, type LogSourceTab } from '../lib/log-source'
import { taskMode, TASK_LABEL } from '../lib/tasks'
import type { Project, TaskMode } from '../lib/types'

const NEW: Project = { id: '', name: '', logs: [], code: [], mcp: [], log_skills: [] }

function ProjectForm({ initial, close }: { initial: Project; close: () => void }) {
  const [item, set] = useState(initial)
  const [codeStatus, setCodeStatus] = useState<SourceValidity>({ invalid: 0, checking: 0 })
  const [logStatus, setLogStatus] = useState<SourceValidity>({ invalid: 0, checking: 0 })
  const source = { logs: item.logs, mcp: item.mcp, skills: item.log_skills }
  const [tab, setTab] = useState<LogSourceTab>(() => defaultLogSourceTab(source))
  const client = useQueryClient()
  const toast = useToast()
  const save = useMutation({
    mutationFn: api.saveProject,
    onSuccess: async (saved) => {
      await client.invalidateQueries({ queryKey: ['projects'] })
      void client.invalidateQueries({ queryKey: ['repositories'] })
      toast('已保存项目「' + saved.name + '」')
      close()
    },
  })
  const hasLogs = !!(item.logs.length || item.mcp.length || item.log_skills.length)
  const blocked =
    !item.name.trim() ||
    (!hasLogs && !item.code.length) ||
    [codeStatus, logStatus].some((s) => s.checking || s.invalid || s.repositoryIssue)
  return (
    <PageScaffold
      title={item.id ? '编辑项目' : '新建项目'}
      width="md"
      description="保存常用来源，创建会话时可以单独调整。已有会话将继续使用原来的来源。"
    >
      <Card className="divide-y divide-border">
        <div className="p-5">
          <label className="block text-sm font-medium" htmlFor="project-name">
            项目名称
          </label>
          <input
            id="project-name"
            autoFocus
            maxLength={80}
            className={inputClass('md', 'mt-2 w-full')}
            placeholder="例如，订单系统"
            value={item.name}
            onChange={(e) => set({ ...item, name: e.target.value })}
          />
        </div>
        <div className="p-5">
          <SourcePicker
            kind="code"
            values={item.code}
            onChange={(code) => set((current) => ({ ...current, code }))}
            onValidity={setCodeStatus}
          />
        </div>
        <div className="p-5">
          <LogSourcePicker
            value={source}
            onLogs={(logs) => set((current) => ({ ...current, logs }))}
            onMcp={(mcp) => set((current) => ({ ...current, mcp }))}
            onSkills={(log_skills) => set((current) => ({ ...current, log_skills }))}
            onLogValidity={setLogStatus}
            tab={tab}
            onTab={setTab}
            ready={hasLogs}
            optional
          />
        </div>
        <div className="space-y-3 p-5">
          {save.error && <ErrorBox error={save.error} />}
          <div className="flex flex-wrap items-center gap-2">
            <p className="mr-auto text-xs text-muted-foreground">至少添加一个源码目录或一种日志来源。</p>
            <Button disabled={save.isPending} onClick={close}>
              取消
            </Button>
            <Button disabled={blocked || save.isPending} variant="primary" onClick={() => save.mutate(item)}>
              {save.isPending && <Spinner />}保存项目
            </Button>
          </div>
        </div>
      </Card>
    </PageScaffold>
  )
}

export default function ProjectsPage() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects })
  const history = useQuery({ queryKey: ['sessions', ''], queryFn: () => api.sessions('') })
  const client = useQueryClient()
  const navigate = useNavigate()
  const confirm = useConfirm()
  const toast = useToast()
  const [editing, setEditing] = useState<Project | null>(null)
  const remove = useMutation({
    mutationFn: api.deleteProject,
    onSuccess: (_, id) => {
      const draft = readDraft()
      if (draft.projectId === id) writeDraft({ ...draft, projectId: '' })
      void client.invalidateQueries({ queryKey: ['projects'] })
      void client.invalidateQueries({ queryKey: ['repositories'] })
      toast('已移除项目，文件和历史会话已保留')
    },
  })
  const begin = (p: Project, mode: TaskMode) => {
    writeDraft({
      ...readDraft(),
      mode,
      projectId: p.id,
      code: p.code,
      logs: p.logs,
      mcp: p.mcp,
      skills: p.log_skills,
      repository: '',
      base: 'HEAD~1',
      head: 'HEAD',
      mergeBase: false,
    })
    void navigate({ to: '/' })
  }
  if (editing) return <ProjectForm initial={editing} close={() => setEditing(null)} />
  const writable = projects.data && !projects.data.read_only
  const items = projects.data?.items ?? []
  return (
    <PageScaffold
      title="项目"
      description="把同一系统的源码与日志放在一起，按项目开始分析或继续之前的会话。"
      actions={
        writable && (
          <Button variant="primary" onClick={() => setEditing(NEW)}>
            <Plus className="size-4" aria-hidden />
            新建项目
          </Button>
        )
      }
    >
      {projects.isPending && <Spinner />}
      {projects.error && <ErrorBox error={projects.error} />}
      {history.error && <ErrorBox error={history.error} />}
      {remove.error && <ErrorBox error={remove.error} />}
      {projects.data && !items.length && (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-6 py-16 text-center">
          <FolderKanban className="size-9 text-brand-strong" aria-hidden />
          <h2 className="font-heading font-semibold">还没有项目</h2>
          <p className="max-w-sm text-sm leading-6 text-muted-foreground">
            {writable ? '可先添加一个仓库做源码问答，再根据需要补充日志来源。' : '当前为只读模式。'}
          </p>
          {writable && <Button onClick={() => setEditing(NEW)}>创建第一个项目</Button>}
        </div>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {items.map((p) => {
          const sessions = history.data?.filter((s) => s.settings.project_id === p.id) ?? []
          const logs = [...p.logs, ...p.mcp.map((m) => 'MCP · ' + m), ...p.log_skills.map((s) => 'Skill · ' + s)]
          return (
            <Card key={p.id} className="min-w-0">
              <div className="space-y-4 p-5">
                <div className="flex items-center gap-2">
                  <FolderKanban className="size-5 shrink-0 text-brand-strong" aria-hidden />
                  <h2 className="mr-auto truncate font-heading text-base font-semibold" title={p.name}>
                    {p.name}
                  </h2>
                  {writable && (
                    <>
                      <Button variant="ghost" size="icon-sm" aria-label={'编辑项目 ' + p.name} onClick={() => setEditing(p)}>
                        <Pencil className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={'删除项目 ' + p.name}
                        disabled={remove.isPending}
                        onClick={async () => {
                          if (
                            await confirm({
                              danger: true,
                              title: '移除项目「' + p.name + '」？',
                              description: '仅移除项目和来源关联，保留仓库、日志文件和已有会话。',
                              confirmLabel: '移除项目',
                            })
                          )
                            remove.mutate(p.id)
                        }}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </>
                  )}
                </div>
                <div className="space-y-2 text-sm">
                  {(
                    [
                      [p.code, '源码', FolderGit2],
                      [logs, '日志', ScrollText],
                    ] as const
                  ).map(([paths, label, Icon]) => {
                    return (
                      <div key={label} className="flex min-w-0 gap-2">
                        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                          <Icon className="size-3.5" aria-hidden />
                          {label} {paths.length}
                        </span>
                        <span className="truncate" title={paths.join('\n')}>
                          {paths.map((path) => path.split(/[\\/]/).pop()).join('、') || '未添加'}
                        </span>
                      </div>
                    )
                  })}
                </div>
                {writable && (
                  <div className="flex flex-wrap gap-2">
                    {!!p.code.length && (
                      <>
                        <Button onClick={() => begin(p, 'code')}>
                          <CodeXml aria-hidden className="size-4" />
                          源码问答
                        </Button>
                        <Button onClick={() => begin(p, 'impact')}>
                          <GitCompare aria-hidden className="size-4" />
                          变更分析
                        </Button>
                      </>
                    )}
                    {!!logs.length && (
                      <Button onClick={() => begin(p, 'diagnose')}>
                        <Bug aria-hidden className="size-4" />
                        问题排查
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {sessions.length > 0 && (
                <details className="border-t border-border px-5 py-3 text-sm">
                  <summary className="cursor-pointer text-muted-foreground">历史会话 · {sessions.length}</summary>
                  <div className="mt-2 max-h-60 overflow-y-auto">
                    {sessions.map((s) => (
                      <Link
                        key={s.name}
                        to="/sessions/$name"
                        params={{ name: s.name }}
                        className="flex items-center gap-3 rounded-md py-2 hover:text-brand-strong"
                      >
                        <span className="shrink-0 text-xs text-muted-foreground">{TASK_LABEL[taskMode(s.settings)]}</span>
                        <span className="truncate">{s.title || s.name}</span>
                      </Link>
                    ))}
                  </div>
                </details>
              )}
            </Card>
          )
        })}
      </div>
    </PageScaffold>
  )
}
