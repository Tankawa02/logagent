import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatPanel } from './ChatPanel'
import { FeedbackProvider } from './Feedback'
import type { TurnBrief } from '../lib/types'

const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scroll)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
})

// 只替换传输层：保留真实的 TanStack 事件解析、消息 ID 和 loading 切换时序。
function setup() {
  HTMLElement.prototype.scrollTo = vi.fn()
  const pending: Array<(res: Response) => void> = []
  vi.stubGlobal('fetch', (url: string) => {
    if (url.endsWith('/chat')) return new Promise<Response>((resolve) => pending.push(resolve))
    return Promise.resolve(Response.json({ memories: [], skipped: [], pending: [] }))
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const show = vi.fn()
  const open = vi.fn()
  const view = (turns: TurnBrief[]) => (
    <QueryClientProvider client={client}>
      <FeedbackProvider>
        <ChatPanel session="demo" turns={turns} live={null} ask={null} onTurnSaved={vi.fn()} onShowTurn={show} onOpen={open} />
      </FeedbackProvider>
    </QueryClientProvider>
  )
  const { rerender } = render(view([]))
  const finish = async (turn: number, status: 'ok' | 'interrupted' | 'error' | 'missing') => {
    await waitFor(() => expect(pending.length).toBe(turn))
    const run = { threadId: 'demo', runId: `run-${turn}` }
    const msg = { messageId: `msg-${turn}` }
    const chunks = [
      { type: 'RUN_STARTED', ...run },
      ...(status === 'ok'
        ? [
            { type: 'TEXT_MESSAGE_START', ...msg, role: 'assistant' },
            { type: 'TEXT_MESSAGE_CONTENT', ...msg, delta: `原文：\`app.log:${turn}\`` },
            { type: 'TEXT_MESSAGE_END', ...msg },
          ]
        : []),
      ...(status === 'missing' ? [] : [{ type: 'CUSTOM', name: 'log_agent.turn', value: { turn, status } }]),
      status === 'error' ? { type: 'RUN_ERROR', ...run, message: '模型请求失败' } : { type: 'RUN_FINISHED', ...run, finishReason: 'stop' },
    ]
    pending[turn - 1](
      new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    )
  }
  return { pending, finish, open, show, update: (turns: TurnBrief[]) => rerender(view(turns)) }
}

function ask(text: string) {
  const el = screen.getByRole('textbox', { name: '追问' })
  fireEvent.change(el, { target: { value: text } })
  fireEvent.keyDown(el, { key: 'Enter' })
}

describe('ChatPanel 存档与排队', () => {
  it('同样的问题连问两轮，成功后只续问一次，之前的证据状态和跳转仍属于原轮', async () => {
    const { pending, finish, open, show, update } = setup()
    ask('定位支付异常')
    await screen.findByRole('button', { name: '停止' })
    ask('定位支付异常')
    await finish(1, 'ok')
    await finish(2, 'ok')
    await screen.findByText(/已保存为第 2 轮/)
    update([
      {
        turn: 1,
        question: '定位支付异常',
        status: 'ok',
        generated_at: null,
        summary: '摘要',
        assessment: 'finding',
        confidence: 'high',
        evidence_status: 'mismatch',
        issues: 1,
      },
    ])
    expect(screen.getByText('有证据与原文不符')).toBeTruthy()
    fireEvent.click(screen.getByText(/已保存为第 1 轮/))
    expect(show).toHaveBeenCalledWith(1)
    fireEvent.click(screen.getByText('app.log:1'))
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ source: 'app.log', start: 1 }), 1)
    expect(pending).toHaveLength(2)
  })

  it('中断前没有回答正文也保留卡片，取回追问时不丢失附件和新草稿', async () => {
    const { finish, pending } = setup()
    ask('查看日志')
    await screen.findByRole('button', { name: '停止' })
    const file = new File(['[ERROR] timeout'], 'trace.txt', { type: 'text/plain' })
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } })
    await screen.findByRole('button', { name: '移除附件 trace.txt' })
    ask('参考附件')
    const input = screen.getByRole('textbox', { name: '追问' }) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '新的草稿' } })
    await finish(1, 'interrupted')
    await screen.findByText('仍然发送')
    expect(screen.getByText(/已保存为第 1 轮/)).toBeTruthy()
    fireEvent.click(screen.getByText('改一下'))
    expect(input.value).toBe('参考附件\n新的草稿')
    expect(screen.getByRole('button', { name: '移除附件 trace.txt' })).toBeTruthy()
    expect(pending).toHaveLength(1)
  })

  it.each(['interrupted', 'error', 'missing'] as const)('%s 时暂停，后续成功也不自动重发', async (status) => {
    const { pending, finish } = setup()
    ask('先查调用链')
    await screen.findByRole('button', { name: '停止' })
    ask('再查下游')
    await finish(1, status)
    await screen.findByText(/已暂停，未发送：再查下游/)
    expect(pending).toHaveLength(1)
    if (status === 'interrupted') expect(screen.getByText('已中断')).toBeTruthy()
    ask('新问题')
    await finish(2, 'ok')
    await screen.findByText(/已保存为第 2 轮/)
    expect(pending).toHaveLength(2)
    fireEvent.click(await screen.findByText('仍然发送'))
    await finish(3, 'ok')
    await screen.findByText(/已保存为第 3 轮/)
    expect(pending).toHaveLength(3)
  })

  it('回答报错时不展示相关追问，且错误提示框支持强制换行避免撑破卡片', async () => {
    const { finish } = setup()
    ask('分析这次接口报错')
    await screen.findByRole('button', { name: '停止' })
    await finish(1, 'error')

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('模型请求失败')
    expect(alert.className).toContain('break-words')
    expect(alert.className).toContain('[overflow-wrap:anywhere]')
    expect(screen.queryByRole('heading', { name: /相关追问/ })).toBeNull()

    // 下一轮回答成功后恢复展示相关追问
    ask('重试一次')
    await finish(2, 'ok')
    await screen.findByText(/已保存为第 2 轮/)
    expect(await screen.findByRole('heading', { name: /相关追问/ })).toBeTruthy()
  })
})
