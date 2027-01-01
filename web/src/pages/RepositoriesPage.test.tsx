import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import { clearDraft } from '../lib/draft'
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
  expect(screen.getByText('2 会话引用')).toBeTruthy()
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
