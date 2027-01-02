import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import { clearDraft, EMPTY_DRAFT, readDraft, writeDraft } from '../lib/draft'
import type { RepositorySnapshot } from '../lib/types'
import { RepositoriesPage } from './RepositoriesPage'

const navigateMock = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock,
}))

afterEach(() => {
  cleanup()
  clearDraft()
  vi.restoreAllMocks()
  navigateMock.mockReset()
})

const orderHead: RepositorySnapshot = {
  id: 'order-head',
  key: 'order',
  path: '/cache/order-head',
  host: 'github.com',
  project: 'acme/order-service',
  ref: 'main',
  branch: 'main',
  current: true,
  method: 'git',
  sessions: 2,
  session_titles: ['支付 504 故障', '连接池排查'],
  active: false,
  version: 'a9f31c02abcd',
  size: 50_000_000,
  updated_at: 1700000000,
}

const orderOld: RepositorySnapshot = {
  ...orderHead,
  id: 'order-old',
  path: '/cache/order-old',
  ref: 'release/v2.4',
  branch: 'release/v2.4',
  current: false,
  sessions: 0,
  version: '7c18e441ffff',
  size: 20_000_000,
}

const gwHead: RepositorySnapshot = {
  id: 'gw-head',
  key: 'gw',
  path: '/cache/gw-head',
  host: 'github.com',
  project: 'acme/account-gateway',
  ref: 'prod',
  branch: 'prod',
  current: true,
  method: 'zip',
  sessions: 0,
  version: 'e120f8890000',
  size: 10_000_000,
  updated_at: 1700000500,
}

async function setup() {
  vi.spyOn(api, 'repositories').mockResolvedValue({ items: [orderHead, orderOld, gwHead], read_only: false })
  const importRepo = vi.spyOn(api, 'importRepository').mockResolvedValue({ path: '/cache/new', method: 'git' })
  const cleanRepos = vi.spyOn(api, 'cleanRepositories').mockResolvedValue({ freed: 20_000_000 })

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <RepositoriesPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByRole('heading', { name: 'acme/order-service' })
  return { importRepo, cleanRepos }
}

it('shows flat snapshot table for selected repo and switches repos from the left rail', async () => {
  await setup()
  // 当前选中 order-service，快照表同时展示 main 和 release/v2.4，无需折叠展开
  expect(screen.getByText('release/v2.4')).toBeTruthy()
  expect(screen.getByText('2 项引用')).toBeTruthy()
  expect(screen.getByText('可清理')).toBeTruthy()

  // 点击左侧切换到 account-gateway
  fireEvent.click(screen.getByRole('button', { name: /acme\/account-gateway/ }))
  expect(screen.getByRole('heading', { name: 'acme/account-gateway' })).toBeTruthy()
  expect(screen.getByText(/ZIP · e120f889/)).toBeTruthy()
})

it('opens Import modal from TopBar and imports repository cleanly', async () => {
  const { importRepo } = await setup()
  fireEvent.click(screen.getByRole('button', { name: '导入仓库' }))
  const dialog = screen.getByRole('dialog', { name: '导入源码仓库' })
  fireEvent.change(dialog.querySelector('input')!, { target: { value: 'https://github.com/acme/pay#main' } })
  fireEvent.submit(dialog)
  await waitFor(() => expect(importRepo).toHaveBeenCalledWith('https://github.com/acme/pay#main'))
})

it('allows force cleaning a referenced snapshot with warning and unbinds draft paths automatically', async () => {
  writeDraft({ ...EMPTY_DRAFT, code: [orderHead.path, '/other/repo'] })
  const { cleanRepos } = await setup()

  fireEvent.click(screen.getByLabelText('清理快照 ' + orderHead.version))
  expect(screen.getByText('强制清理被项目或会话引用的快照？')).toBeTruthy()
  expect(screen.getByText(/支付 504 故障/)).toBeTruthy()
  expect(screen.getByText(/从「新建分析」草稿中移除该源码/)).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '仍要清理' }))
  await waitFor(() => expect(cleanRepos).toHaveBeenCalledWith([orderHead.id], false, true))
  await waitFor(() => expect(readDraft().code).toEqual(['/other/repo']))
})

it('keeps delete disabled when a snapshot is referenced by a currently running session', async () => {
  vi.spyOn(api, 'repositories').mockResolvedValue({
    items: [{ ...orderHead, active: true }],
    read_only: false,
  })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <RepositoriesPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByText('分析运行中')
  const btn = screen.getByLabelText('清理快照 ' + orderHead.version) as HTMLButtonElement
  expect(btn.disabled).toBe(true)
})

it('starts code questions from the current snapshot and preserves other draft sources', async () => {
  writeDraft({ ...EMPTY_DRAFT, code: [orderOld.path, '/another'], logs: ['/a.log'] })
  await setup()
  fireEvent.click(screen.getByRole('button', { name: '源码问答' }))
  expect(readDraft()).toMatchObject({ mode: 'code', logs: ['/a.log'] })
  expect(readDraft().code.sort()).toEqual(['/another', orderHead.path])
  expect(navigateMock).toHaveBeenCalledWith({ to: '/' })
})
