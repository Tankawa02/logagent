import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import type { MemoryIndex, SettingField, Settings } from '../lib/types'
import { MemoryPage } from './MemoryPage'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, hash, ...rest }: { children: ReactNode; to: string; hash?: string }) => (
    <a href={hash ? `${to}#${hash}` : to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function field(value: SettingField['value'], def: SettingField['default'] = value): SettingField {
  return { value, effective: value ?? def, default: def, source: 'user', origin: null, env: null, locked: false }
}

const sampleSettings: Settings = {
  config_path: '/home/user/.log-agent/config.toml',
  credentials_path: '/home/user/.log-agent/credentials.toml',
  project_config: null,
  read_only: false,
  can_chat: true,
  api_key: { set: true, masked: 'sk-••••', source: 'file', locked: false, saved: true },
  google_api_key: { set: false, masked: null, source: null, locked: false, saved: false, env: null },
  fields: {
    model: field('openai:gpt-4.1'),
    subagent_model: field(null, ''),
    post_model: field(null, ''),
    fallback_models: field(null, ''),
    base_url: field(null, ''),
    google_base_url: field(null, ''),
    timeout: field(120),
    max_retries: field(3),
    timezone: field('UTC'),
    memory: field('suggest'),
    experience_reflection: field(true),
  },
}

const sampleIndex: MemoryIndex = {
  path: '/home/user/.log-agent/memory.db',
  kinds: [
    { key: 'preference', label: '偏好' },
    { key: 'term', label: '术语' },
    { key: 'fact', label: '事实' },
  ],
  projects: [{ key: 'order-service', label: 'order-service' }],
  pending: [],
  memories: [
    {
      id: 1,
      kind: 'preference',
      kind_label: '偏好',
      project: null,
      scope_label: '全局',
      text: '报告先给根因再列证据',
      origin: 'explicit',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-28T10:00:00Z',
    },
    {
      id: 2,
      kind: 'term',
      kind_label: '术语',
      project: 'order-service',
      scope_label: 'order-service',
      text: '「清分批次」对应 settle-batch-worker',
      origin: 'suggested',
      created_at: '2026-12-25T10:00:00Z',
      updated_at: '2026-12-25T10:00:00Z',
    },
  ],
}

async function setup() {
  vi.spyOn(api, 'memory').mockResolvedValue(sampleIndex)
  vi.spyOn(api, 'settings').mockResolvedValue(sampleSettings)
  const addMemory = vi.spyOn(api, 'addMemory').mockResolvedValue({ saved: true, updated: false, memory: sampleIndex.memories[0] })

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <MemoryPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByText('报告先给根因再列证据')
  return { addMemory }
}

it('groups memories by scope by default and switches cleanly to kind grouping', async () => {
  await setup()
  expect(screen.getByText('策略：主动建议')).toBeTruthy()
  expect(screen.getByRole('region', { name: '全局' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'order-service' })).toBeTruthy()

  fireEvent.click(screen.getByRole('tab', { name: '按类型分组' }))
  expect(screen.getByRole('region', { name: '表达偏好' })).toBeTruthy()
  expect(screen.getByRole('region', { name: '团队术语' })).toBeTruthy()
})

it('filters ledger by kind and search query and submits quick-add memories', async () => {
  const { addMemory } = await setup()
  fireEvent.change(screen.getByLabelText('搜索记忆'), { target: { value: '清分' } })
  expect(screen.getByText('「清分批次」对应 settle-batch-worker')).toBeTruthy()
  expect(screen.queryByText('报告先给根因再列证据')).toBeNull()

  fireEvent.change(screen.getByLabelText('记忆内容'), { target: { value: '优先输出复现命令' } })
  fireEvent.click(screen.getByRole('button', { name: /记住/ }))
  await waitFor(() =>
    expect(addMemory).toHaveBeenCalledWith({
      text: '优先输出复现命令',
      kind: 'preference',
      project: null,
    }),
  )
})
