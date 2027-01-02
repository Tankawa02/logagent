import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { Markdown } from '../components/Markdown'
import { ReportView } from '../components/ReportView'
import { api } from '../lib/api'
import { clearDraft, EMPTY_DRAFT, readDraft, writeDraft } from '../lib/draft'
import { followUpsFor } from '../lib/follow-ups'
import { takePendingQuestion } from '../lib/pending'
import type { McpConfigResponse, Meta, Project, SessionSummary, TurnPayload } from '../lib/types'
import { NewSession } from './NewSession'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, Link: 'a' }))

afterEach(() => {
  cleanup()
  clearDraft()
  navigate.mockReset()
})

function setup(projects: Project[] = []) {
  vi.spyOn(api, 'projects').mockResolvedValue({ items: projects, read_only: false })
  vi.spyOn(api, 'meta').mockResolvedValue({ can_chat: true, version: 'test' } as Meta)
  vi.spyOn(api, 'models').mockResolvedValue({ models: [], default: 'demo' })
  vi.spyOn(api, 'sessions').mockResolvedValue([])
  vi.spyOn(api, 'mcp').mockResolvedValue({ servers: [] } as unknown as McpConfigResponse)
  vi.spyOn(api, 'logSkills').mockResolvedValue({ skills: [] })
  vi.spyOn(api, 'fsGlob').mockImplementation(async (dir) => ({ files: dir.endsWith('.log') ? [dir] : [], dir, truncated: false }))
  const create = vi.spyOn(api, 'createSession').mockResolvedValue({ name: 'demo' } as SessionSummary)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <NewSession />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  return create
}

it('isolates code questions from log defaults and invalid diagnostic filters', async () => {
  writeDraft({ ...EMPTY_DRAFT, logs: ['/app.log'], since: 'invalid', code: ['/repo'], skills: ['remote'] })
  const create = setup()
  await screen.findByText('已就绪')
  expect(screen.getByRole('button', { name: '问题排查' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: '源码问答' }))
  expect(screen.queryByText('日志来源')).toBeNull()
  expect(screen.getByText('必选')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('源码问题'), { target: { value: '支付入口？' } })
  expect(readDraft().mode).toBe('code')
  const submit = screen.getByRole('button', { name: '开始提问' }) as HTMLButtonElement
  await waitFor(() => expect(submit.disabled).toBe(false))
  fireEvent.click(submit)
  await waitFor(() => expect(navigate).toHaveBeenCalled())
  expect(create.mock.calls[0][0]).toEqual({ mode: 'code', code: ['/repo'] })
  expect(takePendingQuestion('demo')).toBe('支付入口？')
  expect(readDraft()).toEqual(EMPTY_DRAFT)
})

it('restores the draft mode, requires a repository, and can switch back to diagnosis', async () => {
  writeDraft({ ...EMPTY_DRAFT, mode: 'code', question: '调用链？', logs: ['/app.log'] })
  const create = setup()
  await screen.findByText('已就绪')
  expect(screen.getByRole('button', { name: '开始提问' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getAllByText('请至少选择一个源码目录').length).toBeGreaterThan(0)
  fireEvent.click(screen.getByRole('button', { name: '问题排查' }))
  expect(screen.getByText('日志来源')).toBeTruthy()
  const submit = screen.getByRole('button', { name: '开始分析' }) as HTMLButtonElement
  await waitFor(() => expect(submit.disabled).toBe(false))
  fireEvent.click(submit)
  await waitFor(() => expect(navigate).toHaveBeenCalled())
  expect(create.mock.calls[0][0]).toMatchObject({ logs: ['/app.log'], code: [] })
  expect(takePendingQuestion('demo')).toBe('调用链？')
})

it('renders a clickable code range and code-specific follow-ups without a missing assessment warning', () => {
  const payload = {
    settings: { mode: 'code' },
    report: '支付入口在 `repo/app/order.py:1-3`。',
    structured_status: 'not_applicable',
    status: 'ok',
    usage: {},
    tool_calls: [],
    elapsed_seconds: 1,
    question: '支付入口？',
    generated_at: '2026-10-08',
  } as unknown as TurnPayload
  const onOpen = vi.fn()
  render(<ReportView payload={payload} onOpen={onOpen} />)
  expect(screen.queryByText(/结构化数据不可用/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'repo/app/order.py:1-3' }))
  expect(onOpen).toHaveBeenCalledWith({ source: 'repo/app/order.py', start: 1, end: 3 })
  expect(followUpsFor(payload).join(' ')).toContain('调用链')
})

it('previews one project repository, pins its commits and starts a default impact review without logs', async () => {
  const project = { id: 'one', name: '交易', code: ['/repo', '/payment'], logs: ['/app.log'], mcp: ['logs'], log_skills: [] }
  vi.spyOn(api, 'revisions').mockResolvedValue({ refs: ['main', 'dev'], commits: [], truncated: false })
  const comparison = {
    base: 'HEAD~1',
    head: 'HEAD',
    base_sha: 'a'.repeat(40),
    head_sha: 'b'.repeat(40),
    original_base_sha: 'a'.repeat(40),
    merge_base: false,
    files: 5,
    additions: 12,
    deletions: 9,
    commits: 1,
  }
  const compare = vi.spyOn(api, 'compare').mockResolvedValue(comparison)
  const create = setup([project])
  fireEvent.change(await screen.findByLabelText('选择项目'), { target: { value: 'one' } })
  fireEvent.click(screen.getByRole('button', { name: '变更分析' }))
  fireEvent.change(screen.getByLabelText('本次对比的仓库'), { target: { value: '/payment' } })
  await screen.findByText(/5 个文件/)
  expect(compare).toHaveBeenLastCalledWith('/payment', { base: 'HEAD~1', head: 'HEAD', merge_base: false }, expect.anything())
  const submit = screen.getByRole('button', { name: '分析变更' })
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
  fireEvent.click(submit)
  await waitFor(() => expect(create).toHaveBeenCalled())
  expect(create.mock.calls[0][0]).toEqual({
    mode: 'impact',
    project_id: 'one',
    code: ['/payment'],
    base: 'HEAD~1',
    head: 'HEAD',
    merge_base: false,
    expected_base_sha: comparison.base_sha,
    expected_head_sha: comparison.head_sha,
  })
  await waitFor(() => expect(navigate).toHaveBeenCalled())
  expect(takePendingQuestion('demo')).toContain('兼容性')
})

it('blocks invalid Git ranges and never submits stale preview data', async () => {
  writeDraft({ ...EMPTY_DRAFT, mode: 'impact', code: ['/repo'] })
  vi.spyOn(api, 'revisions').mockResolvedValue({ refs: [], commits: [], truncated: false })
  vi.spyOn(api, 'compare').mockRejectedValue(new Error('基准版本不存在'))
  const create = setup()
  await screen.findByText('基准版本不存在')
  expect(screen.getByRole('button', { name: '分析变更' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '交换版本' }))
  expect(readDraft().base).toBe('HEAD')
  expect(readDraft().head).toBe('HEAD~1')
  expect(create).not.toHaveBeenCalled()
})

it('preserves the revision prefix on shortened file citations', () => {
  const onOpen = vi.fn()
  render(<Markdown text={'`@base/src/log_agent/cli.py:1-3` 和 `@head/src/log_agent/cli.py:7`'} onOpen={onOpen} />)
  fireEvent.click(screen.getByText('@base/…/log_agent/cli.py:1-3'))
  expect(onOpen).toHaveBeenLastCalledWith({ source: '@base/src/log_agent/cli.py', start: 1, end: 3 })
  fireEvent.click(screen.getByText('@head/…/log_agent/cli.py:7'))
  expect(onOpen).toHaveBeenLastCalledWith({ source: '@head/src/log_agent/cli.py', start: 7, end: 7 })
})

it('shows named versions and lets either side select a remote branch from an existing Git snapshot', async () => {
  writeDraft({ ...EMPTY_DRAFT, mode: 'impact', code: ['/cache/orders'] })
  vi.spyOn(api, 'revisions').mockResolvedValue({
    current: 'main',
    snapshot_id: 'snap',
    refs: ['main', 'origin/main'],
    commits: ['c'.repeat(40)],
    truncated: false,
  })
  const branches = vi.spyOn(api, 'repositoryBranches').mockResolvedValue({ branches: ['main', 'feature/order', 'release/v1'] })
  const compare = vi.spyOn(api, 'compare').mockImplementation(async (_path, range) => ({
    ...range,
    current: 'main',
    base_sha: 'a'.repeat(40),
    head_sha: 'b'.repeat(40),
    original_base_sha: 'a'.repeat(40),
    files: 2,
    additions: 20,
    deletions: 1,
    commits: 1,
  }))
  const create = setup()
  await screen.findByText(/2 个文件/)
  expect(branches).toHaveBeenCalledWith('snap')
  const base = screen.getByRole('button', { name: '基准版本' })
  const head = screen.getByRole('button', { name: '目标版本' })
  expect(base.textContent).toBe('main 的上一次提交')
  expect(head.textContent).toBe('main')
  expect(screen.queryByText(/HEAD/)).toBeNull()
  fireEvent.click(head)
  const search = await screen.findByRole('combobox', { name: '搜索目标版本' })
  expect(screen.getByRole('option', { name: /release\/v1/ })).toBeTruthy()
  fireEvent.change(search, { target: { value: 'order' } })
  expect(screen.queryByRole('option', { name: /release\/v1/ })).toBeNull()
  fireEvent.click(screen.getByRole('option', { name: /feature\/order/ }))
  expect(head.textContent).toContain('feature/order')
  fireEvent.click(base)
  fireEvent.click(await screen.findByRole('option', { name: /release\/v1/ }))
  const range = { base: 'origin/release/v1', head: 'origin/feature/order', merge_base: false }
  await waitFor(() => expect(compare).toHaveBeenLastCalledWith('/cache/orders', { ...range, fetch_remote: true }, expect.anything()))
  const submit = screen.getByRole('button', { name: '分析变更' })
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
  fireEvent.click(submit)
  await waitFor(() => expect(create).toHaveBeenCalled())
  expect(create.mock.calls[0][0]).toMatchObject({ ...range, expected_base_sha: 'a'.repeat(40), expected_head_sha: 'b'.repeat(40) })
  expect(create.mock.calls[0][0]).not.toHaveProperty('fetch_remote')
})

it('keeps local comparison and manual revisions available when remote discovery fails', async () => {
  writeDraft({ ...EMPTY_DRAFT, mode: 'impact', code: ['/cached'] })
  vi.spyOn(api, 'revisions').mockResolvedValue({
    current: 'release/v2',
    snapshot_id: 'cache',
    refs: ['release/v2', 'origin/main'],
    commits: [],
    truncated: false,
  })
  vi.spyOn(api, 'repositoryBranches').mockRejectedValue(new Error('offline'))
  const compare = vi.spyOn(api, 'compare').mockRejectedValue(new Error('找不到提交'))
  setup()
  await screen.findByText(/暂时无法获取远程分支/)
  fireEvent.click(screen.getByRole('button', { name: '基准版本' }))
  const input = await screen.findByRole('combobox', { name: '搜索基准版本' })
  fireEvent.change(input, { target: { value: 'v1.2.3' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() =>
    expect(compare).toHaveBeenLastCalledWith('/cached', { base: 'v1.2.3', head: 'HEAD', merge_base: false }, expect.anything()),
  )
})

it('restores a useful comparison when a saved draft selects the same version twice', async () => {
  writeDraft({ ...EMPTY_DRAFT, mode: 'impact', code: ['/repo'], base: 'HEAD~1', head: 'HEAD~1' })
  vi.spyOn(api, 'revisions').mockResolvedValue({ current: 'main', refs: ['main'], commits: [], truncated: false })
  vi.spyOn(api, 'compare').mockRejectedValue(new Error('基准与目标指向相同提交'))
  const branches = vi.spyOn(api, 'repositoryBranches')
  setup()
  fireEvent.click(await screen.findByRole('button', { name: '恢复最近一次提交' }))
  expect(readDraft()).toMatchObject({ base: 'HEAD~1', head: 'HEAD', mergeBase: false })
  expect(screen.getByRole('button', { name: '目标版本' }).textContent).toBe('main')
  expect(branches).not.toHaveBeenCalled()
})
