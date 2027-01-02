import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { sessionLogSkills, sessionMcpServers } from '../lib/format'
import { useModal } from '../lib/hooks'
import { defaultLogSourceTab, logSourceProblem, type LogSourceTab } from '../lib/log-source'
import { invalidateSessionSources } from '../lib/query-keys'
import { checkRange, checkTimeWindow } from '../lib/time-input'
import type { SessionDetail } from '../lib/types'
import { useToast } from './Feedback'
import { LogSourcePicker } from './LogSourcePicker'
import { SourcePicker, type SourceValidity } from './SourcePicker'
import { TimeField, TimePresets } from './TimeField'
import { Button, ErrorBox, Spinner } from './ui'

const NO_ISSUES: SourceValidity = { invalid: 0, checking: 0 }

/** 会话中途追加 / 移除日志与源码、调整时间窗口和基线（对应 CLI 的 /add-log、/remove-log、/window、/baseline） */
export function SessionSourcesDialog({ info, onClose }: { info: SessionDetail; onClose: () => void }) {
  const client = useQueryClient()
  const toast = useToast()
  const dialog = useRef<HTMLFormElement>(null)
  const onKeyDown = useModal(dialog, onClose)
  const settings = info.settings as Record<string, string | null>
  const codeOnly = settings.mode === 'code'
  const [logs, setLogs] = useState(() => info.logs.map((l) => l.path))
  const [code, setCode] = useState(() => info.code.map((c) => c.path))
  const [mcp, setMcp] = useState(() => sessionMcpServers(info.settings))
  const [skills, setSkills] = useState(() => sessionLogSkills(info.settings))
  const logSource = { logs, mcp, skills }
  const [logTab, setLogTab] = useState<LogSourceTab>(() => defaultLogSourceTab(logSource))
  const logSkills = useQuery({ queryKey: ['log-skills'], queryFn: api.logSkills, enabled: !codeOnly, staleTime: 30_000 })
  const [since, setSince] = useState(settings.since ?? '')
  const [until, setUntil] = useState(settings.until ?? '')
  const [baseline, setBaseline] = useState(settings.baseline ?? '')
  const [logValidity, setLogValidity] = useState(NO_ISSUES)
  const [codeValidity, setCodeValidity] = useState(NO_ISSUES)
  const timezone = settings.timezone || 'UTC'

  const save = useMutation({
    mutationFn: () =>
      api.updateSources(
        info.name,
        codeOnly
          ? { code }
          : {
              logs,
              code,
              mcp,
              log_skills: skills,
              since: since.trim() || undefined,
              until: until.trim() || undefined,
              baseline: baseline.trim() || undefined,
            },
      ),
    onSuccess: (updated) => {
      invalidateSessionSources(client, { kind: 'owner', name: info.name })
      toast(
        codeOnly
          ? '已更新源码目录，下一次提问生效'
          : updated.pending_change
            ? '已更新，下一次提问时会告知 agent；已生成的报告保持原设置'
            : '已更新来源与范围',
      )
      onClose()
    },
  })

  const { sinceCheck, untilCheck } = checkTimeWindow(since, until)
  const baselineCheck = checkRange(baseline)
  const sourceProblem =
    codeValidity.repositoryIssue ||
    (codeOnly ? !code.length && '请至少选择一个源码目录' : logSourceProblem(logSource, logSkills.data?.skills))
  const blocker = sourceProblem
    ? sourceProblem
    : logValidity.invalid + codeValidity.invalid > 0
      ? '有路径不存在或类型不对'
      : logValidity.checking + codeValidity.checking > 0
        ? '正在检查路径…'
        : [sinceCheck, untilCheck, baselineCheck].some((c) => c && !c.ok)
          ? '时间设置有误'
          : null

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!blocker && !save.isPending) save.mutate()
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px] animate-backdrop-in motion-reduce:animate-none sm:p-4"
      onMouseDown={onClose}
    >
      <form
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sources-title"
        aria-describedby="sources-desc"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onSubmit={onSubmit}
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none animate-dialog-in motion-reduce:animate-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div>
            <h2 id="sources-title" className="font-heading text-base font-semibold text-foreground">
              调整来源与范围
            </h2>
            <p id="sources-desc" className="mt-1 text-sm text-muted-foreground">
              {codeOnly
                ? '至少保留一个源码目录。下一次提问会使用新目录，历史回答仍可查看。'
                : info.turns > 0
                  ? '下一次提问生效，会提醒 agent 按新的来源和范围重新核实；已生成的报告保持原设置。'
                  : '第一次提问时按这里的设置开始分析。'}
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" type="button" onClick={onClose} aria-label="关闭">
            <X className="size-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <div className="space-y-4 rounded-xl border border-border/60 bg-muted/30 p-4">
            {!codeOnly && (
              <LogSourcePicker
                value={logSource}
                onLogs={setLogs}
                onMcp={setMcp}
                onSkills={setSkills}
                onLogValidity={setLogValidity}
                tab={logTab}
                onTab={setLogTab}
                ready={!sourceProblem}
              />
            )}
            <SourcePicker kind="code" required={codeOnly} values={code} onChange={setCode} onValidity={setCodeValidity} />
          </div>

          {!codeOnly && (
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-xs font-medium text-foreground">
                时间范围 <span className="font-normal text-muted-foreground">· 按 {timezone} 解释</span>
              </legend>
              <TimePresets
                timezone={timezone}
                active={!!(since || until)}
                onPick={(s, u) => {
                  setSince(s)
                  setUntil(u)
                }}
                onClear={() => {
                  setSince('')
                  setUntil('')
                }}
              />
              <TimeField
                id="edit-since"
                label="开始时间"
                value={since}
                onChange={setSince}
                placeholder="不填表示从日志开头"
                check={sinceCheck}
              />
              <TimeField
                id="edit-until"
                label="结束时间"
                value={until}
                onChange={setUntil}
                placeholder="不填表示到日志结尾"
                check={untilCheck}
              />
              <TimeField
                id="edit-baseline"
                label="基线时段"
                value={baseline}
                onChange={setBaseline}
                placeholder="用于对比的正常时段，如 13:00~13:30；留空表示不对比"
                check={baselineCheck}
                wide
              />
            </fieldset>
          )}

          {save.error && <ErrorBox error={save.error} />}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-card px-5 py-3.5">
          {blocker && <span className="mr-auto text-xs text-muted-foreground">{blocker}</span>}
          <Button variant="ghost" type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!!blocker || save.isPending}>
            {save.isPending && <Spinner />}
            保存
          </Button>
        </div>
      </form>
    </div>
  )
}
