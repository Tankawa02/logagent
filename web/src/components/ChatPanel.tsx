import { useChat, type UIMessage } from '@tanstack/ai-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  Check,
  Clock,
  Copy,
  FileSearch,
  ListPlus,
  Paperclip,
  RotateCcw,
  ScanSearch,
  Square,
  Upload,
  X,
} from 'lucide-react'
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { api, scopeKey } from '../lib/api'
import {
  ACCEPT,
  INLINE_ACCEPT,
  AttachmentReadError,
  DEFAULT_ATTACHMENT_QUESTION,
  LOG_UPLOAD_MAX_BYTES,
  MAX_ATTACHMENTS,
  TOTAL_ATTACHMENTS_MAX_BYTES,
  readAttachment,
  shouldUploadAsSessionLog,
  toDisplay,
  toUpload,
  type DisplayAttachment,
  type PendingAttachment,
} from '../lib/attachments'
import { followUpsFor } from '../lib/follow-ups'
import { ASSESSMENT, CHECK_STATUS, formatDayTime, formatGenerated, visibleReport } from '../lib/format'
import { useCopy, useStickToBottom } from '../lib/hooks'
import { randomId } from '../lib/id'
import { liveChatConnection } from '../lib/live-chat'
import { takePendingQuestion } from '../lib/pending'
import { invalidateSessionSources } from '../lib/query-keys'
import { isComposingEvent, PRIMARY_INPUT_ATTR } from '../lib/shortcuts'
import { useSmoothText } from '../lib/smooth-text'
import { createThoughtStore } from '../lib/thought'
import { ChangeStats } from './ChangeRange'
import type { Comparison, LiveRun, SessionMemory, SourceTarget, TurnBrief } from '../lib/types'
import { ActivityTimeline, type ToolActivity } from './ActivityTimeline'
import { AttachmentList, AttachmentTray } from './ChatAttachments'
import { useToast } from './Feedback'
import { FINISH_PHASES, FinishingStatus, type FinishPhase } from './FinishingStatus'
import { Markdown } from './Markdown'
import { Presence } from './Presence'
import { MemoryConfirm, MemoryStatus } from './SessionMemory'
import { Badge, Button, Collapse, ErrorBox, Spinner } from './ui'

export interface AskRequest {
  text: string
  nonce: number
}

const ARG_KEYS = [
  'query',
  'pattern',
  'sql',
  'service',
  'app',
  'namespace',
  'pod',
  'uri',
  'field',
  'extract_regex',
  'key',
  'base',
  'rel_path',
  'path',
  'value',
  'mode',
  'description',
  'code_dir',
  'since',
]

function describeArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  for (const key of ARG_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value) {
      const text = key === 'path' || key === 'code_dir' ? value.split(/[\\/]/).pop() || value : value
      return text.length > 60 ? `${text.slice(0, 59)}…` : text
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if ((typeof value === 'string' && value) || typeof value === 'number' || typeof value === 'boolean') {
      const text = `${key}=${value}`
      return text.length > 60 ? `${text.slice(0, 59)}…` : text
    }
  }
  return ''
}

function historyMessages(turns: TurnBrief[]): UIMessage[] {
  return turns.flatMap((t) => [
    { id: `turn-${t.turn}-q`, role: 'user' as const, parts: [{ type: 'text' as const, content: t.question }] },
    {
      id: `turn-${t.turn}-a`,
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, content: t.summary || '（本轮没有保存一句话结论，点下方查看完整回答）' }],
      metadata: { turn: t.turn },
    },
  ])
}

type QueuedQuestion = { text: string; files: PendingAttachment[]; paused?: boolean }

interface ChatComposerHandle {
  fillInput: (text: string) => void
  focus: () => void
  restoreQueued: (item: QueuedQuestion) => boolean
}

export const ChatPanel = memo(function ChatPanel({
  session,
  codeOnly = false,
  comparison,
  turns,
  live,
  ask,
  onTurnSaved,
  onShowTurn,
  onOpen,
}: {
  session: string
  codeOnly?: boolean
  comparison?: Comparison
  turns: TurnBrief[]
  /** 打开页面时服务端正在跑的那一轮（切走后再切回来），需要接回去继续显示 */
  live: LiveRun | null
  ask: AskRequest | null
  onTurnSaved: (turn: number) => void
  onShowTurn: (turn: number) => void
  onOpen: (target: SourceTarget, turn?: number) => void
}) {
  const [tools, setTools] = useState<ToolActivity[]>([])
  const thoughts = useMemo(() => createThoughtStore(), [])
  /** 本轮开始的时刻；切回来接上时用服务端记的，不从零重新计时 */
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  // 重答时问题文字可以完全相同。用本次用户消息的 id 绑定存档，不按文本或最后一条回答猜轮号。
  const activeQuestion = useRef('')
  // 同步防连点锁 + 覆盖 sendMessage / reload 的收尾窗口：ChatClient 会先回调
  // onLoadingChange(false)，等内部清理结束后才把 sendInFlight 置回 false；把 sending
  // 并入 isLoading，避免紧随其后的续发或「仍然发送」命中 queue:'drop' 被静默丢弃。
  const [sending, setSending] = useState(false)
  const submittingRef = useRef(false)
  const sendTokenRef = useRef(0)
  const [saved, setSaved] = useState<Record<string, Pick<TurnBrief, 'turn' | 'status'>>>({})
  const [stopping, setStopping] = useState(false)
  const [phase, setPhase] = useState<FinishPhase | null>(null)
  /** 分析进行中提的问题（输入框回车 / 时间线「问这一段」）先排队，只有本轮成功存档后才能自动发出 */
  const [queued, setQueued] = useState<QueuedQuestion | null>(null)
  /** 本页发出的问题带了哪些附件（含图片预览），按消息 id 记；历史轮次从会话存档里取 */
  const [sentFiles, setSentFiles] = useState<Record<string, DisplayAttachment[]>>({})
  const [retrying, setRetrying] = useState(false)
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  )
  const root = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<ChatComposerHandle>(null)
  const titleNotice = useRef<{ base: string; cleanup: () => void } | null>(null)
  // 滚动条的位置始终留着（scrollbar-gutter），输入框右侧让出同样的宽度，才能和消息列左右对齐
  const [gutter, setGutter] = useState(0)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el) setGutter(el.offsetWidth - el.clientWidth)
  }, [])
  const client = useQueryClient()
  const toast = useToast()
  const memoryKey = useMemo(() => ['memory', 'session', session] as const, [session])
  const memory = useQuery({ queryKey: memoryKey, queryFn: ({ signal }) => api.sessionMemory(session, signal) })

  useEffect(
    () => () => {
      sendTokenRef.current += 1
      titleNotice.current?.cleanup()
    },
    [],
  )

  // 服务端还标着「进行中」、但历史里已经有这一轮（刚存档、还没收尾）时不再接，否则同一轮会出现两遍
  const liveTurn = live?.saved_turn ?? live?.turn
  const alreadySaved = typeof liveTurn === 'number' && turns.some((t) => t.turn >= liveTurn)
  const resumeQuestion = live?.active && !alreadySaved ? (live.question ?? '') : null
  // connection / initialMessages 变化会重建 ChatClient：只在切换会话时创建一次
  const connection = useMemo(() => liveChatConnection(session), [session])
  const initialMessages = useMemo(() => {
    const history = historyMessages(turns)
    if (resumeQuestion === null) return history
    // 还没存档的那一轮：先把问题摆上，reload() 会接回服务端的事件流，把过程和回答重放出来
    return [
      ...history,
      { id: `live-${live?.run_id ?? 'run'}-q`, role: 'user' as const, parts: [{ type: 'text' as const, content: resumeQuestion }] },
    ]
  }, [session]) // eslint-disable-line react-hooks/exhaustive-deps
  const briefs = useMemo(() => new Map(turns.map((t) => [t.turn, t])), [turns])
  const savedFiles = useMemo(() => {
    const map = new Map<string, DisplayAttachment[]>(turns.map((t) => [`turn-${t.turn}-q`, t.attachments ?? []]))
    if (live?.attachments?.length) map.set(`live-${live.run_id ?? 'run'}-q`, live.attachments)
    return map
  }, [turns, live?.attachments, live?.run_id])

  const {
    messages: streamMessages,
    sendMessage,
    reload,
    isLoading: chatLoading,
    error,
  } = useChat({
    connection,
    threadId: session,
    initialMessages,
    queue: 'drop',
    onCustomEvent: (name, value) => {
      const data = (value ?? {}) as Record<string, any>
      if (name === 'log_agent.draft') {
        thoughts.apply('draft', Boolean(data.reset), String(data.delta ?? ''))
      } else if (name === 'log_agent.thinking') {
        thoughts.apply('thinking', Boolean(data.reset), String(data.delta ?? ''))
      } else if (name === 'log_agent.tool_start') {
        setTools((list) => [
          ...list,
          {
            id: data.id,
            name: data.name,
            label: data.label,
            detail: describeArgs(data.args),
            note: data.note,
            startedAt: typeof data.started_at === 'number' ? data.started_at : undefined,
            done: false,
          },
        ])
      } else if (name === 'log_agent.tool_returned') {
        setTools((list) => list.map((t) => (t.id === data.id && !t.done ? { ...t, returned: true, seconds: data.seconds } : t)))
      } else if (name === 'log_agent.subtool') {
        setTools((list) =>
          list.map((t) =>
            t.id === data.id
              ? { ...t, sub: { count: (t.sub?.count ?? 0) + 1, label: data.label || data.name, detail: describeArgs(data.args) } }
              : t,
          ),
        )
      } else if (name === 'log_agent.tool_end') {
        setTools((list) => {
          const done = {
            summary: data.summary,
            failed: data.failed,
            incomplete: data.incomplete,
            seconds: data.seconds,
            subagent: data.subagent,
            done: true,
          }
          // 子代理内部的工具没有单独的 start 事件，结束时直接补一行
          if (data.subagent || !list.some((t) => t.id === data.id)) {
            return [
              ...list,
              { id: `${data.id}-${list.length}`, name: data.name, label: data.label, detail: describeArgs(data.args), ...done },
            ]
          }
          return list.map((t) => (t.id === data.id ? { ...t, ...done } : t))
        })
      } else if (name === 'log_agent.turn' && typeof data.turn === 'number') {
        const questionId = activeQuestion.current
        setSaved((prev) => ({ ...prev, [questionId]: { turn: data.turn, status: data.status } }))
        onTurnSaved(data.turn)
      } else if (name === 'log_agent.phase' && FINISH_PHASES.has(data.phase)) {
        setPhase(data.phase as FinishPhase)
      } else if (name === 'log_agent.memory') {
        // 本轮登记了新的候选：重新拉取，待确认的直接显示在回答下方
        void client.invalidateQueries({ queryKey: memoryKey })
      } else if (name === 'log_agent.error') {
        setServerError(String(data.message ?? '未知错误'))
      }
    },
  })

  const isLoading = chatLoading || sending

  // 首个文本块前被中断时，流中可能完全没有 assistant 消息。只在显示层补卡片，不把占位文本发回模型。
  const messages = useMemo(
    () =>
      streamMessages.flatMap((message, index): UIMessage[] => {
        if (message.role !== 'user' || !saved[message.id] || streamMessages[index + 1]?.role === 'assistant') return [message]
        return [message, { id: `saved-${message.id}`, role: 'assistant', parts: [] }]
      }),
    [streamMessages, saved],
  )

  /** 发出或排队；返回 false 表示没收下（空问题，或已经有一个在排队），调用方要保留输入 */
  function submit(text: string, retry?: { extra: string }, attached: PendingAttachment[] = []): boolean {
    const question = text.trim() || (attached.length > 0 ? DEFAULT_ATTACHMENT_QUESTION : '')
    if (!question) return false
    if (isLoading || submittingRef.current) {
      if (queued !== null || retry) return false
      setQueued({ text: question, files: attached })
      return true
    }
    const token = ++sendTokenRef.current
    submittingRef.current = true
    setSending(true)
    setTools([])
    thoughts.reset()
    setStartedAt(Date.now())
    setPhase(null)
    setServerError(null)
    setRetrying(false)
    scrollToBottom('auto')
    // 附件只随这一次请求上传（不放进消息本身），否则之后每次追问都会把整段历史里的图片重新传一遍
    const id = randomId('user')
    activeQuestion.current = id
    if (attached.length > 0) setSentFiles((map) => ({ ...map, [id]: attached.map(toDisplay) }))
    const body: Record<string, unknown> = {}
    // 重答：问题原样存档，服务端在发给模型的消息前加上「重新核实」和补充要求
    if (retry) body.retry = retry
    if (attached.length > 0) body.attachments = attached.map(toUpload)
    Promise.resolve(sendMessage({ content: question, id }, Object.keys(body).length > 0 ? { body } : undefined))
      .catch(() => {})
      .finally(() => {
        if (sendTokenRef.current !== token) return
        submittingRef.current = false
        setSending(false)
      })
    return true
  }

  // 接回切走前还没跑完的那一轮；延迟一拍，StrictMode 的二次挂载只会真正接一次
  useEffect(() => {
    if (resumeQuestion === null) return
    const timer = setTimeout(() => {
      const token = ++sendTokenRef.current
      submittingRef.current = true
      setSending(true)
      setTools([])
      thoughts.reset()
      setStartedAt(live?.started ? live.started * 1000 : Date.now())
      setPhase(null)
      setServerError(null)
      activeQuestion.current = initialMessages.at(-1)!.id
      connection.resumeNext(live?.run_id)
      Promise.resolve(reload())
        .catch(() => {})
        .finally(() => {
          if (sendTokenRef.current !== token) return
          submittingRef.current = false
          setSending(false)
        })
    }, 0)
    return () => clearTimeout(timer)
  }, [session]) // eslint-disable-line react-hooks/exhaustive-deps

  const wasLoading = useRef(false)
  useEffect(() => {
    if (isLoading) {
      wasLoading.current = true
      return
    }
    setStopping(false)
    setPhase(null)
    if (!wasLoading.current) return
    wasLoading.current = false
    // 流断开也会结束 loading，不能据此判定成功。暂停的追问不会被后续一次无关的成功顺带发出。
    const status = saved[activeQuestion.current]?.status
    const success = status === 'ok' && !error && !serverError && !stopping
    if (queued && !queued.paused) {
      if (success) {
        setQueued(null)
        submit(queued.text, undefined, queued.files)
        return
      }
      setQueued({ ...queued, paused: true })
    }
    notifyFinished(
      status === 'interrupted' ? '分析已中断' : success ? '分析完成' : status === 'error' || serverError ? '分析失败' : '请确认分析状态',
    )
    // 焦点还在对话区（或哪儿都不在）时放回输入框，方便直接追问；用户正在面板里看东西就不打扰
    const active = document.activeElement
    if (!active || active === document.body || root.current?.contains(active)) composer.current?.focus()
  }, [isLoading]) // eslint-disable-line react-hooks/exhaustive-deps

  // 切到别的标签页等结果时，靠标签页标题（以及已授权的桌面通知）提示跑完了
  function notifyFinished(label: string) {
    if (!document.hidden) return
    const base = titleNotice.current?.base ?? document.title
    titleNotice.current?.cleanup()
    document.title = `${label} · ${base}`
    const restore = () => {
      if (document.hidden) return
      cleanup()
    }
    const cleanup = () => {
      document.title = base
      document.removeEventListener('visibilitychange', restore)
      if (titleNotice.current?.cleanup === cleanup) titleNotice.current = null
    }
    titleNotice.current = { base, cleanup }
    document.addEventListener('visibilitychange', restore)
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(`log-agent ${label}`, { body: lastQuestion || undefined, tag: `log-agent-${session}` })
    }
  }

  function enableNotifications() {
    if (typeof Notification === 'undefined') return
    void Notification.requestPermission().then(setNotifyPermission)
  }

  // 分析在服务端独立运行，断开连接不会中断它，所以不能靠断开来「停止」：
  // 带上 run_id 明确告诉服务端停哪一轮（请求还没到也会先记下），然后继续接收，直到它按中断收尾、存档
  function requestStop() {
    setStopping(true)
    api.stopChat(session, connection.currentRunId()).catch((err: unknown) => {
      setStopping(false)
      setServerError(`停止失败：${err instanceof Error ? err.message : String(err)}，分析仍在进行，可以再点一次停止。`)
    })
  }

  useEffect(() => {
    if (!ask) return
    if (!submit(ask.text)) {
      composer.current?.fillInput(ask.text)
      toast('已有一条追问在排队，问题已填入输入框', 'info')
    }
  }, [ask?.nonce]) // eslint-disable-line react-hooks/exhaustive-deps

  // 新建分析页交接过来的第一个问题；延迟一拍，StrictMode 的二次挂载只会真正发一次
  useEffect(() => {
    const timer = setTimeout(() => {
      const question = takePendingQuestion(session)
      if (question) submit(question)
    }, 0)
    return () => clearTimeout(timer)
  }, [session]) // eslint-disable-line react-hooks/exhaustive-deps

  const { atBottom, scrollToBottom } = useStickToBottom(
    scroller,
    [messages.length, tools.length, isLoading, phase, memory.data?.pending.length],
    {
      active: isLoading,
    },
  )

  const fillInput = useCallback((text: string) => {
    composer.current?.fillInput(text)
  }, [])

  // 追问随最近一轮的存档一起返回；和报告面板共用同一份查询缓存，结合刚收到的 saved 轮号避免短暂闪烁旧追问
  const latestSavedTurn = saved[activeQuestion.current]?.turn ?? 0
  const latestTurn = Math.max(turns.at(-1)?.turn ?? 0, latestSavedTurn) || undefined
  const ownerScope = useMemo(() => ({ kind: 'owner' as const, name: session }), [session])
  const latestPayload = useQuery({
    queryKey: [...scopeKey(ownerScope), 'turn', latestTurn],
    queryFn: ({ signal }) => api.turn(ownerScope, latestTurn!, signal),
    enabled: latestTurn !== undefined && !isLoading,
  })
  const followUps = useMemo(() => followUpsFor(latestPayload.data), [latestPayload.data])
  const latestSavedRecord = saved[activeQuestion.current]
  const latestTurnStatus =
    latestPayload.data?.status ??
    (latestSavedTurn && latestSavedTurn >= (turns.at(-1)?.turn ?? 0) ? latestSavedRecord?.status : undefined) ??
    turns.at(-1)?.status
  const latestFailed = Boolean(serverError || error || latestTurnStatus === 'error')

  const toggleRetry = useCallback(() => setRetrying((v) => !v), [])
  const { lastAssistant, lastUserIndex, questions, lastQuestion, answering } = useMemo(() => {
    let assistant: UIMessage | undefined
    let assistantIndex = -1
    let userIndex = -1
    const qs: string[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'assistant') {
        assistant = m
        assistantIndex = i
      } else if (m.role === 'user') {
        userIndex = i
        const text = m.parts
          .map((p) => (p.type === 'text' ? p.content : ''))
          .join('')
          .trim()
        if (text) qs.push(text)
      }
    }
    const isAnswering =
      isLoading &&
      assistant !== undefined &&
      assistantIndex > userIndex &&
      assistant.parts.some((p) => p.type === 'text' && p.content.trim() !== '')
    return {
      lastAssistant: assistant,
      lastUserIndex: userIndex,
      questions: qs,
      lastQuestion: qs.at(-1) ?? '',
      answering: isAnswering,
    }
  }, [messages, isLoading])
  const showActivity = isLoading || tools.length > 0

  return (
    <div ref={root} className="@container flex h-full min-h-0 flex-col">
      <div className="relative isolate min-h-0 flex-1">
        {/* 点阵只在两侧留白处可见，正文正下方是干净的纸面 */}
        <div
          aria-hidden
          className="dot-grid pointer-events-none absolute inset-0 -z-10 hidden [mask-composite:intersect] [mask-image:linear-gradient(90deg,#000,transparent_22%,transparent_78%,#000),linear-gradient(#000_70%,transparent)] @4xl:block"
        />
        <div ref={scroller} className="h-full overflow-auto [scrollbar-gutter:stable]">
          <div className="mx-auto max-w-3xl px-4 pb-10 pt-8 sm:px-6">
            {comparison && (
              <div className="mb-5">
                <ChangeStats value={comparison} />
              </div>
            )}
            {messages.length === 0 && !isLoading && (
              <div className="stagger relative isolate py-20 text-center">
                <span className="ambient-glow inset-x-0 -top-10 h-80" aria-hidden />
                <span className="mx-auto flex size-12 items-center justify-center rounded-2xl border border-border bg-card text-brand-strong shadow-lift">
                  <ScanSearch className="size-5" aria-hidden />
                </span>
                <h2 className="mt-4 text-lg font-semibold tracking-tight text-foreground">
                  {comparison ? '想重点看哪些改动？' : codeOnly ? '想了解哪段源码？' : '从哪里开始查？'}
                </h2>
                <p className="mx-auto mt-1.5 max-w-sm text-balance text-sm leading-6 text-muted-foreground">
                  {comparison
                    ? '可以询问接口变化、发布风险或需要回归的场景。'
                    : codeOnly
                      ? '在下方提问，了解项目结构、调用链或业务规则。'
                      : '在下方描述现象，agent 会读取这个会话的日志与源码开始排查。'}
                </p>
              </div>
            )}
            {messages.flatMap((message, index) => {
              const text = message.parts.map((p) => (p.type === 'text' ? p.content : '')).join('')
              const historicTurn = (message.metadata as { turn?: number } | undefined)?.turn
              const persisted = index > 0 ? saved[messages[index - 1].id] : undefined
              const turn = historicTurn ?? persisted?.turn
              const isLast = message === lastAssistant && index > lastUserIndex
              const node =
                message.role === 'user' ? (
                  <div
                    key={message.id}
                    className={`flex flex-col items-end gap-2 ${index > 0 ? 'mt-8 border-t border-border pt-8' : ''} ${
                      message.id.startsWith('user-') ? 'animate-message-in' : ''
                    }`}
                  >
                    <AttachmentList items={sentFiles[message.id] ?? savedFiles.get(message.id) ?? []} />
                    <h2 className="max-w-[85%] whitespace-pre-wrap break-words text-pretty rounded-2xl rounded-br-md bg-brand-soft px-4 py-2.5 text-[15px] font-normal leading-relaxed text-foreground shadow-[inset_0_1px_0_var(--edge)] ring-1 ring-inset ring-primary/15">
                      <span className="sr-only">问题：</span>
                      {text}
                    </h2>
                  </div>
                ) : (
                  <AssistantMessage
                    codeOnly={codeOnly}
                    key={message.id}
                    text={text}
                    brief={turn !== undefined ? briefs.get(turn) : undefined}
                    historic={historicTurn !== undefined}
                    savedStatus={persisted?.status}
                    // 进入收尾阶段说明正文已经写完，光标和「正在回答」就该停了
                    streaming={isLoading && !phase && isLast}
                    onOpen={onOpen}
                    onShowTurn={onShowTurn}
                    turn={turn}
                    onRetry={isLast && !isLoading && lastQuestion ? toggleRetry : undefined}
                    retrying={isLast && retrying}
                  />
                )
              if (index === lastUserIndex && showActivity) {
                return [
                  node,
                  <div key={`activity-${message.id}`} className="mt-6 animate-message-in">
                    <ActivityTimeline tools={tools} thoughts={thoughts} startedAt={startedAt} running={isLoading} answering={answering} />
                  </div>,
                ]
              }
              return [node]
            })}
            <Collapse open={Boolean(retrying && !isLoading && lastQuestion)} lazy>
              {lastQuestion && (
                <RetryForm
                  question={lastQuestion}
                  onCancel={() => setRetrying(false)}
                  onRetry={(extra) => submit(lastQuestion, { extra })}
                />
              )}
            </Collapse>
            {isLoading && phase && !stopping && (
              <div className="mt-5">
                <FinishingStatus phase={phase} />
              </div>
            )}
            {(serverError || error) && (
              <div className="mt-6 space-y-2">
                <ErrorBox error={serverError ?? error} />
                {!isLoading && lastQuestion && (
                  <Button variant="secondary" size="sm" className="rounded-full text-xs" onClick={() => submit(lastQuestion)}>
                    <RotateCcw className="size-3.5" aria-hidden />
                    重新提问
                  </Button>
                )}
              </div>
            )}
            {!isLoading && memory.data && (
              <div className="mt-6">
                <MemoryConfirm memory={memory.data} />
              </div>
            )}
            {!isLoading && messages.length > 0 && !latestPayload.isLoading && !latestFailed && followUps.length > 0 && (
              <section aria-labelledby="related-heading" className="mt-10">
                <h3 id="related-heading" className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium text-foreground">
                  <span className="inline-flex shrink-0 items-center gap-2">
                    <ListPlus className="h-4 w-4 text-brand-strong" aria-hidden />
                    相关追问
                  </span>
                  <span className="text-xs font-normal text-muted-foreground">点问题填入输入框可再修改，点右侧箭头直接提问</span>
                </h3>
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-card">
                  {followUps.map((s) => (
                    <li key={s} className="group/ask flex items-center gap-2 pr-2 transition-colors hover:bg-accent/60">
                      <button
                        type="button"
                        onClick={() => fillInput(s)}
                        title="填入输入框，改一改再发送"
                        className="min-w-0 flex-1 py-2.5 pl-4 text-left text-sm text-foreground/85 transition-colors hover:text-foreground"
                      >
                        {s}
                      </button>
                      <button
                        type="button"
                        onClick={() => submit(s)}
                        aria-label={`直接提问：${s}`}
                        title="直接提问"
                        className="group shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-primary hover:text-primary-foreground group-hover/ask:text-brand-strong"
                      >
                        <ArrowRight
                          className="size-4 transition-transform group-hover:translate-x-0.5 motion-reduce:group-hover:translate-x-0"
                          aria-hidden
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
        <Presence>
          {!atBottom && (
            <button
              type="button"
              onClick={() => scrollToBottom()}
              className="animate-toast-in absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:animate-none"
            >
              <ArrowDown className="size-3.5" aria-hidden />
              {isLoading ? '回到最新输出' : '回到底部'}
            </button>
          )}
        </Presence>
      </div>

      <ChatComposer
        codeOnly={codeOnly}
        ref={composer}
        session={session}
        ownerScope={ownerScope}
        gutter={gutter}
        isLoading={isLoading}
        stopping={stopping}
        phase={phase}
        queued={queued}
        questions={questions}
        memory={memory.data}
        notifyPermission={notifyPermission}
        onSubmit={submit}
        onStop={requestStop}
        onEnableNotifications={enableNotifications}
        onSendQueued={() => {
          if (queued && submit(queued.text, undefined, queued.files)) setQueued(null)
        }}
        onEditQueued={() => {
          if (queued && composer.current?.restoreQueued(queued)) setQueued(null)
        }}
        onCancelQueued={() => setQueued(null)}
      />
    </div>
  )
})

/** 将高频输入的打字、附件与拖拽状态隔离在独立组件里，避免每次击键重渲染整段历史对话 */
const ChatComposer = forwardRef<
  ChatComposerHandle,
  {
    session: string
    codeOnly: boolean
    ownerScope: { kind: 'owner'; name: string }
    gutter: number
    isLoading: boolean
    stopping: boolean
    phase: FinishPhase | null
    queued: QueuedQuestion | null
    questions: string[]
    memory?: SessionMemory
    notifyPermission: NotificationPermission | 'unsupported'
    onSubmit: (text: string, retry?: { extra: string }, attached?: PendingAttachment[]) => boolean
    onStop: () => void
    onEnableNotifications: () => void
    onSendQueued: () => void
    onEditQueued: () => void
    onCancelQueued: () => void
  }
>(function ChatComposer(
  {
    session,
    codeOnly,
    ownerScope,
    gutter,
    isLoading,
    stopping,
    phase,
    queued,
    questions,
    memory,
    notifyPermission,
    onSubmit,
    onStop,
    onEnableNotifications,
    onSendQueued,
    onEditQueued,
    onCancelQueued,
  },
  ref,
) {
  const [input, setInput] = useState('')
  const [files, setFiles] = useState<PendingAttachment[]>([])
  const [fileError, setFileError] = useState<string | null>(null)
  const [readingFiles, setReadingFiles] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const filesRef = useRef<PendingAttachment[]>(files)
  filesRef.current = files
  const readingRef = useRef(0)
  const errorSeqRef = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const client = useQueryClient()
  const toast = useToast()

  const fillInput = useCallback((text: string) => {
    setInput(text)
    setHistoryIndex(null)
    requestAnimationFrame(() => {
      const el = textarea.current
      if (!el) return
      el.focus()
      el.setSelectionRange(text.length, text.length)
    })
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      fillInput,
      focus: () => textarea.current?.focus({ preventScroll: true }),
      restoreQueued: (item) => {
        const currentFiles = filesRef.current
        if (item.files.length + currentFiles.length + readingRef.current > MAX_ATTACHMENTS) {
          setFileError(`合并后附件超过 ${MAX_ATTACHMENTS} 个，请先移除部分附件`)
          return false
        }
        const totalBytes = [...item.files, ...currentFiles].reduce((sum, f) => sum + f.size, 0)
        if (totalBytes > TOTAL_ATTACHMENTS_MAX_BYTES) {
          setFileError(`合并后附件总大小超过 ${TOTAL_ATTACHMENTS_MAX_BYTES / (1024 * 1024)} MB，请先移除部分附件`)
          return false
        }
        if (item.files.length > 0) setFiles((current) => [...item.files, ...current].slice(0, MAX_ATTACHMENTS))
        fillInput(input.trim() ? `${item.text}\n${input}` : item.text)
        return true
      },
    }),
    [fillInput, input],
  )

  async function addFiles(list: FileList | File[]) {
    const incoming = Array.from(list)
    if (incoming.length === 0) return

    const seq = ++errorSeqRef.current
    const toUploadLogs: File[] = []
    const toInline: File[] = []
    for (const file of incoming) {
      if (shouldUploadAsSessionLog(file)) toUploadLogs.push(file)
      else toInline.push(file)
    }

    const errors: string[] = []

    const inlineWork = async () => {
      if (toInline.length === 0) return
      const room = MAX_ATTACHMENTS - filesRef.current.length - readingRef.current
      if (room <= 0) {
        errors.push(`一次最多附 ${MAX_ATTACHMENTS} 个文件`)
        return
      }
      const accepted = toInline.slice(0, room)
      if (toInline.length > room) {
        errors.push(`一次最多附 ${MAX_ATTACHMENTS} 个文件，多出的没有添加`)
      }
      readingRef.current += accepted.length
      setReadingFiles(readingRef.current)
      let results: PromiseSettledResult<PendingAttachment>[]
      try {
        results = await Promise.allSettled(accepted.map((file, index) => readAttachment(file, index)))
      } finally {
        readingRef.current = Math.max(0, readingRef.current - accepted.length)
        setReadingFiles(readingRef.current)
      }
      const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      const failed = results.flatMap((r) =>
        r.status === 'rejected' ? [r.reason instanceof AttachmentReadError ? r.reason.message : '有文件读取失败'] : [],
      )
      errors.push(...failed)
      if (ok.length > 0) {
        let total = filesRef.current.reduce((sum, f) => sum + f.size, 0)
        const kept: PendingAttachment[] = []
        for (const item of ok) {
          if (total + item.size > TOTAL_ATTACHMENTS_MAX_BYTES) {
            errors.push(`附件总大小不能超过 ${TOTAL_ATTACHMENTS_MAX_BYTES / (1024 * 1024)} MB，「${item.name}」未添加`)
            continue
          }
          total += item.size
          kept.push(item)
        }
        if (kept.length > 0) setFiles((current) => [...current, ...kept].slice(0, MAX_ATTACHMENTS))
      }
    }

    const logUploadWork = async () => {
      if (toUploadLogs.length === 0) return
      if (codeOnly) {
        errors.push('当前任务仅支持图片和小文本附件，不能上传日志包或大文本。')
        return
      }
      if (isLoading) {
        errors.push('分析正在进行，请等本轮结束后再上传日志文件或压缩包')
        return
      }
      readingRef.current += toUploadLogs.length
      setReadingFiles(readingRef.current)
      let totalExtracted = 0
      let totalAdded = 0
      let hasArchive = false
      let skippedBin = 0
      try {
        for (const file of toUploadLogs) {
          if (file.size === 0) {
            errors.push(`「${file.name}」是空文件`)
            continue
          }
          if (file.size > LOG_UPLOAD_MAX_BYTES) {
            errors.push(`「${file.name}」超过 ${LOG_UPLOAD_MAX_BYTES / (1024 * 1024)} MB 上限`)
            continue
          }
          try {
            const res = await api.uploadSessionLog(session, file)
            totalExtracted += res.upload.extracted
            totalAdded += res.added
            if (res.upload.archive) hasArchive = true
            skippedBin += res.upload.skipped_binary
          } catch (err) {
            errors.push(err instanceof Error ? err.message : `上传「${file.name}」失败`)
          }
        }
        if (totalExtracted > 0) {
          invalidateSessionSources(client, ownerScope)
          const skipNote = skippedBin > 0 ? `（跳过 ${skippedBin} 个二进制文件）` : ''
          if (totalAdded > 0) {
            toast(
              hasArchive
                ? `已解压并加入 ${totalAdded} 个日志文件到本会话来源${skipNote}，可直接提问排查`
                : `已上传并加入 ${totalAdded} 个日志文件到本会话来源`,
            )
          } else {
            toast('上传的日志已在当前会话来源中', 'info')
          }
        }
      } finally {
        readingRef.current = Math.max(0, readingRef.current - toUploadLogs.length)
        setReadingFiles(readingRef.current)
      }
    }

    await Promise.all([inlineWork(), logUploadWork()])
    if (errors.length > 0) {
      setFileError(errors.join('；'))
    } else if (errorSeqRef.current === seq) {
      setFileError(null)
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(event.clipboardData.files)
    if (pasted.length === 0) return
    // 只有文件（截图）时拦下默认行为；同时带文字的照常粘贴文字
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    void addFiles(pasted)
  }

  function hasFiles(event: DragEvent) {
    return Array.from(event.dataTransfer.types).includes('Files')
  }

  function onDragOver(event: DragEvent<HTMLFormElement>) {
    if (!hasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    if (!dragging) setDragging(true)
  }

  function onDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
  }

  function onDrop(event: DragEvent<HTMLFormElement>) {
    if (!hasFiles(event)) return
    event.preventDefault()
    setDragging(false)
    void addFiles(event.dataTransfer.files)
    textarea.current?.focus()
  }

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault()
    if (readingFiles > 0) return
    if (onSubmit(input, undefined, files)) {
      setInput('')
      setFiles([])
      setFileError(null)
      setHistoryIndex(null)
    }
  }

  function browseHistory(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || questions.length === 0) return
    const browsing = historyIndex !== null && input === questions[historyIndex]
    if (input !== '' && !browsing) return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = browsing ? Math.max(0, historyIndex! - 1) : questions.length - 1
      setHistoryIndex(next)
      setInput(questions[next])
    } else if (browsing) {
      event.preventDefault()
      const next = historyIndex! + 1
      setHistoryIndex(next < questions.length ? next : null)
      setInput(next < questions.length ? questions[next] : '')
    }
  }

  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposingEvent(event)) return
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      browseHistory(event)
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    handleFormSubmit(event)
  }

  return (
    <div style={{ paddingRight: gutter }} className="bg-gradient-to-t from-background via-background to-transparent pb-4 pt-2">
      <div className="mx-auto max-w-3xl space-y-2 px-4 sm:px-6">
        {queued !== null && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-2xl border border-brand-200 bg-brand-50 py-1.5 pl-3 pr-1.5 text-xs text-brand-800 dark:border-brand-900 dark:bg-brand-950/40 dark:text-brand-200"
          >
            <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate" title={queued.text}>
              {queued.paused ? '已暂停，未发送：' : '本轮成功后自动提问：'}
              {queued.text}
              {queued.files.length > 0 ? `（附 ${queued.files.length} 个文件）` : ''}
            </span>
            {queued.paused && !isLoading && (
              <button
                type="button"
                className="shrink-0 rounded-lg px-2 py-1 font-medium hover:bg-brand-100 dark:hover:bg-brand-900/50"
                onClick={onSendQueued}
              >
                仍然发送
              </button>
            )}
            <button
              type="button"
              onClick={onEditQueued}
              className="shrink-0 rounded-lg px-2 py-1 font-medium hover:bg-brand-100 dark:hover:bg-brand-900/50"
            >
              改一下
            </button>
            <button
              type="button"
              onClick={onCancelQueued}
              aria-label="取消排队的问题"
              className="shrink-0 rounded-lg p-1 hover:bg-brand-100 dark:hover:bg-brand-900/50"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        )}
        {fileError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 py-1.5 pl-3 pr-1.5 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
          >
            <span className="min-w-0 flex-1 py-0.5 leading-relaxed">{fileError}</span>
            <button
              type="button"
              onClick={() => setFileError(null)}
              aria-label="关闭提示"
              className="shrink-0 rounded-lg p-1 hover:bg-red-100 dark:hover:bg-red-900/50"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        )}
        <form
          onSubmit={handleFormSubmit}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={`relative rounded-3xl border bg-card p-2 shadow-composer transition-[border-color,box-shadow] duration-300 focus-within:border-primary/50 focus-within:shadow-composer-active focus-within:ring-4 focus-within:ring-primary/10 ${
            dragging ? 'border-primary ring-4 ring-primary/15' : 'border-input hover:border-primary/30'
          }`}
        >
          {dragging && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center gap-2 rounded-[1.35rem] border-2 border-dashed border-brand-300 bg-brand-50/90 text-sm font-medium text-brand-800 dark:border-brand-700 dark:bg-brand-950/80 dark:text-brand-200"
            >
              <Upload className="h-4 w-4" />
              {codeOnly ? '松开即可添加图片或文本附件' : '松开即可添加附件或解压日志包'}
            </div>
          )}
          <AttachmentTray items={files} onRemove={(id) => setFiles((current) => current.filter((f) => f.id !== id))} />
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={codeOnly ? INLINE_ACCEPT : ACCEPT}
            tabIndex={-1}
            aria-hidden
            className="sr-only"
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <label htmlFor="chat-input" className="sr-only">
            追问
          </label>
          <textarea
            id="chat-input"
            ref={textarea}
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              setHistoryIndex(null)
            }}
            onKeyDown={onKey}
            onPaste={onPaste}
            rows={1}
            {...{ [PRIMARY_INPUT_ATTR]: '' }}
            placeholder={
              !isLoading
                ? '继续追问…'
                : queued !== null
                  ? queued.paused
                    ? '有一条追问已暂停'
                    : '已有一个问题在排队，本轮成功后发送'
                  : phase
                    ? '正在收尾…现在输入的问题会在成功后自动发送'
                    : '分析进行中…现在输入的问题会在本轮成功后自动发送'
            }
            className="block max-h-48 min-h-10 w-full resize-none bg-transparent px-3 py-2 text-[15px] leading-relaxed outline-none [field-sizing:content] placeholder:text-zinc-400"
          />
          <div className="flex items-center justify-between gap-2 pl-1">
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                disabled={files.length + readingFiles >= MAX_ATTACHMENTS}
                aria-label="添加图片或文件"
                title={
                  files.length + readingFiles >= MAX_ATTACHMENTS
                    ? `一次最多附 ${MAX_ATTACHMENTS} 个文件`
                    : codeOnly
                      ? '添加图片或文本附件'
                      : '添加图片、文本附件，或上传 .zip / .tar.gz / .gz 及大日志文件（也可直接粘贴或拖进来）'
                }
                className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:hover:bg-transparent"
              >
                {readingFiles > 0 ? <Spinner /> : <Paperclip className="size-4" aria-hidden />}
              </button>
              {memory && <MemoryStatus memory={memory} />}
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {isLoading ? (
                <button
                  type="button"
                  onClick={onStop}
                  disabled={stopping}
                  aria-label={stopping ? '正在停止' : '停止'}
                  title={stopping ? '正在停止，等当前步骤结束后保存已输出的部分' : '停止本轮'}
                  className="flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-[color,background-color,opacity,scale] duration-150 hover:opacity-90 active:scale-[0.96] motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50"
                >
                  {stopping ? <Spinner /> : <Square className="size-3.5 fill-current" />}
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={(!input.trim() && files.length === 0) || readingFiles > 0}
                  title={readingFiles > 0 ? '正在读取附件…' : input.trim() || files.length > 0 ? '发送' : '先输入追问内容或添加附件'}
                  aria-label="发送"
                  className="group/send flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_2px_rgb(0_0_0/0.12)] transition-[color,background-color,scale] duration-150 hover:bg-primary/90 active:scale-[0.96] motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none"
                >
                  <ArrowUp className="size-4 transition-transform duration-200 group-hover/send:-translate-y-0.5 motion-reduce:group-hover/send:translate-y-0" />
                </button>
              )}
            </div>
          </div>
        </form>
        {/* 一直占一行：空闲时是按键提示，分析中换成「离开也不会中断」，切换时输入框不跳 */}
        <p className="flex min-h-4 flex-wrap items-center justify-center text-center text-xs text-muted-foreground">
          {stopping ? (
            '正在停止，当前步骤结束后会保存已输出的部分。'
          ) : isLoading ? (
            '离开页面不会中断分析，回来可接着看。'
          ) : (
            <span className="pointer-coarse:hidden">
              Enter 发送 · Shift+Enter 换行{!input && questions.length > 0 ? ' · ↑ 上一问' : ' · 可粘贴截图'}
            </span>
          )}
          {isLoading && !stopping && notifyPermission === 'default' && (
            <button
              type="button"
              onClick={onEnableNotifications}
              className="ml-1.5 inline-flex items-center gap-1 font-medium text-brand-700 hover:underline dark:text-brand-300"
            >
              <Bell className="h-3 w-3" aria-hidden />
              完成时通知我
            </button>
          )}
        </p>
      </div>
    </div>
  )
})

// memo：流式输出时只有正在写的那条回答需要重新渲染，历史回答的 props 都不变
const AssistantMessage = memo(function AssistantMessage({
  text: fullText,
  codeOnly,
  brief,
  historic,
  streaming = false,
  savedStatus,
  turn,
  onOpen,
  onShowTurn,
  onRetry,
  retrying = false,
}: {
  text: string
  codeOnly: boolean
  brief?: TurnBrief
  historic: boolean
  /** 正在流式输出：按帧匀速放出文字，而不是跟着网络一阵一阵地蹦 */
  streaming?: boolean
  savedStatus?: TurnBrief['status']
  turn?: number
  onOpen: (target: SourceTarget, turn?: number) => void
  onShowTurn: (turn: number) => void
  onRetry?: () => void
  retrying?: boolean
}) {
  const text = useSmoothText(fullText, streaming)
  const { state: copyState, copy } = useCopy()
  const status = brief?.status ?? savedStatus
  const openCitation = useCallback((target: SourceTarget) => onOpen(target, turn), [onOpen, turn])
  return (
    <article
      className={`mt-6 overflow-hidden rounded-2xl border border-border bg-card shadow-card ${historic ? '' : 'animate-message-in'} ${
        streaming ? 'is-streaming' : ''
      }`}
    >
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-4 py-2">
        <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
          <ScanSearch className="size-4 text-brand-strong" aria-hidden />
          {streaming ? <span className="text-shimmer">正在回答</span> : '回答'}
        </span>
        {(brief?.assessment || brief?.evidence_status || status === 'error' || status === 'interrupted') && (
          <div className="flex flex-wrap gap-1.5">
            {brief?.assessment && (
              <Badge dot tone={ASSESSMENT[brief.assessment].tone}>
                {ASSESSMENT[brief.assessment].label}
              </Badge>
            )}
            {brief?.evidence_status && (
              <Badge dot tone={CHECK_STATUS[brief.evidence_status].tone}>
                {CHECK_STATUS[brief.evidence_status].label}
              </Badge>
            )}
            {status === 'error' && <Badge tone="red">出错</Badge>}
            {status === 'interrupted' && <Badge tone="amber">已中断</Badge>}
          </div>
        )}
        {turn !== undefined && (
          <span className="num ml-auto text-[11px] text-muted-foreground" title={formatGenerated(brief?.generated_at)}>
            #{turn}
            {brief?.generated_at ? ` · ${formatDayTime(brief.generated_at)}` : ''}
          </span>
        )}
      </div>
      {text && (
        <div className="answer-lead px-4 py-4">
          <Markdown text={historic ? text : visibleReport(text)} onOpen={openCitation} streaming={streaming} />
        </div>
      )}
      <div className={`flex flex-wrap items-center gap-1 border-t border-border px-2 py-1.5 ${streaming ? 'hidden' : ''}`}>
        {turn !== undefined && (
          <button
            type="button"
            onClick={() => onShowTurn(turn)}
            className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-medium text-brand-700 transition-colors hover:bg-brand-50 dark:text-brand-300 dark:hover:bg-brand-950/40"
          >
            <FileSearch className="h-3.5 w-3.5" aria-hidden />
            {codeOnly ? `查看第 ${turn} 轮完整回答` : historic ? `查看第 ${turn} 轮报告与证据` : `已保存为第 ${turn} 轮 · 查看结构化报告`}
          </button>
        )}
        {text && (!historic || !!brief?.summary) && (
          <button
            type="button"
            onClick={() => void copy(historic ? text : visibleReport(text))}
            aria-label={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : historic ? '复制结论' : '复制回答'}
            title={copyState === 'failed' ? '复制失败：浏览器拒绝了剪贴板访问' : undefined}
            className="flex items-center gap-1 rounded-full p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            {copyState === 'copied' ? (
              <Check className="h-3.5 w-3.5 animate-pop text-emerald-600" />
            ) : copyState === 'failed' ? (
              <>
                <X className="h-3.5 w-3.5 text-red-600" />
                <span className="text-xs text-red-600">复制失败</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            aria-expanded={retrying}
            aria-controls="retry-form"
            title="重新核实证据再回答一次，可以附上补充要求"
            className={`flex items-center gap-1 rounded-full px-2 py-1.5 text-xs transition-colors ${
              retrying
                ? 'bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100'
                : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200'
            }`}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            重新回答
          </button>
        )}
      </div>
    </article>
  )
})

function RetryForm({ question, onRetry, onCancel }: { question: string; onRetry: (extra: string) => void; onCancel: () => void }) {
  const [extra, setExtra] = useState('')
  const [submitted, setSubmitted] = useState(false)
  function send(event?: { preventDefault: () => void }) {
    event?.preventDefault()
    if (submitted) return
    setSubmitted(true)
    onRetry(extra.trim())
  }
  return (
    <form id="retry-form" onSubmit={send} className="mt-4 space-y-2 rounded-2xl border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">
        重新回答「<span className="text-foreground">{question.length > 60 ? `${question.slice(0, 59)}…` : question}</span>
        」， agent 会重新核实证据，不直接沿用上一次的结论。
      </p>
      <label htmlFor="retry-extra" className="sr-only">
        补充要求
      </label>
      <textarea
        id="retry-extra"
        autoFocus
        rows={2}
        value={extra}
        onChange={(e) => setExtra(e.target.value)}
        onKeyDown={(e) => {
          if (isComposingEvent(e)) return
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          } else if (e.key === 'Enter' && !e.shiftKey) {
            send(e)
          }
        }}
        placeholder="补充要求（可选），例如请重点说明判断依据"
        className="block w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring focus:ring-4 focus:ring-ring/15"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={submitted}>
          取消
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={submitted}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          重新回答
        </Button>
      </div>
    </form>
  )
}
