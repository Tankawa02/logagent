import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import { clearDraft, readDraft } from '../lib/draft'
import type { McpConfigResponse, Project, SessionSummary } from '../lib/types'
import ProjectsPage from './ProjectsPage'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, Link: 'a' }))

afterEach(() => {
  cleanup()
  clearDraft()
  vi.restoreAllMocks()
  navigate.mockReset()
})

const project = { id: 'one', name: '交易', code: ['/orders'], logs: [], mcp: [], log_skills: [] }
function setup(items: Project[], readOnly = false) {
  vi.spyOn(api, 'projects').mockImplementation(async () => ({ items, read_only: readOnly }))
  vi.spyOn(api, 'sessions').mockResolvedValue([
    { name: 'checkout', title: '下单流程', settings: { project_id: 'one', mode: 'code' } },
    { name: 'unrelated', title: '其他会话', settings: {} },
  ] as SessionSummary[])
  vi.spyOn(api, 'fsGlob').mockImplementation(async (dir) => ({ dir, files: [], truncated: false }))
  vi.spyOn(api, 'mcp').mockResolvedValue({ servers: [] } as unknown as McpConfigResponse)
  vi.spyOn(api, 'logSkills').mockResolvedValue({ skills: [] })
  const save = vi.spyOn(api, 'saveProject').mockImplementation(async (item) => {
    const saved = { ...item, id: item.id || 'one' }
    items = [saved]
    return saved
  })
  const remove = vi.spyOn(api, 'deleteProject').mockImplementation(async () => {
    items = []
    return { ok: true }
  })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <ProjectsPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  return { save, remove }
}

it('creates and renames a project while keeping the original session association', async () => {
  const { save } = setup([])
  fireEvent.click(await screen.findByText('新建项目'))
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: project.name } })
  expect(screen.getByText('保存项目').closest('button')?.disabled).toBe(true)
  const input = screen.getByLabelText('输入源码目录路径或仓库地址')
  fireEvent.change(input, { target: { value: '/orders' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(screen.getByText('保存项目').closest('button')?.disabled).toBe(false))
  fireEvent.click(screen.getByText('保存项目'))
  fireEvent.click(await screen.findByLabelText('编辑项目 交易'))
  expect(save.mock.calls[0][0]).toEqual({ ...project, id: '' })
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '订单' } })
  await waitFor(() => expect(screen.getByText('保存项目').closest('button')?.disabled).toBe(false))
  fireEvent.click(screen.getByText('保存项目'))
  await screen.findByLabelText('编辑项目 订单')
  expect(save.mock.calls[1][0]).toEqual({ ...project, name: '订单' })
  fireEvent.click(screen.getByText('历史会话 · 1'))
  expect(screen.getByText('下单流程')).toBeTruthy()
  expect(screen.queryByText('其他会话')).toBeNull()
})

it('launches a review and clears only the draft association when removing its project', async () => {
  const { remove } = setup([project])
  fireEvent.click(await screen.findByText('变更分析'))
  expect(navigate).toHaveBeenCalledWith({ to: '/' })
  expect(readDraft()).toMatchObject({ mode: 'impact', code: project.code, projectId: project.id })
  fireEvent.click(screen.getByLabelText('删除项目 交易'))
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: '移除项目' }))
  await screen.findByText('还没有项目')
  expect(remove.mock.calls[0][0]).toBe(project.id)
  expect(readDraft()).toMatchObject({ code: project.code, projectId: '' })
})

it('keeps history accessible without editing controls in read-only mode', async () => {
  setup([project], true)
  await screen.findByText('历史会话 · 1')
  expect(screen.queryByText('新建项目')).toBeNull()
  expect(screen.queryByLabelText('删除项目 交易')).toBeNull()
  expect(screen.queryByRole('button', { name: '变更分析' })).toBeNull()
})
