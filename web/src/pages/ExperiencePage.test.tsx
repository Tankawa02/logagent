import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import type { ExperienceIndex, SettingField, Settings } from '../lib/types'
import { ExperiencePage } from './ExperiencePage'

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
  return {
    value,
    effective: value ?? def,
    default: def,
    source: 'user',
    origin: null,
    env: null,
    locked: false,
  }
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
    experience_reflection: field(true, false),
  },
}

const sampleIndex: ExperienceIndex = {
  path: '/home/user/.log-agent/experience.db',
  enabled: true,
  reflection: true,
  statuses: [],
  origins: [],
  projects: [{ key: 'order-service', label: 'order-service' }],
  entries: [
    {
      id: 14,
      project: 'order-service',
      scope: 'order-service',
      title: '支付回调 504 突增优先看连接池',
      trigger: 'Nginx 集中出现 504',
      strategy: '先查上游连接池耗尽日志',
      status: 'candidate',
      helpful: 0,
      harmful: 0,
      origin: 'online',
      batch: '',
      sources: [],
      created_at: '2026-12-30T10:00:00Z',
      updated_at: '2026-12-30T10:00:00Z',
      promotable: false,
    },
    {
      id: 9,
      project: null,
      scope: '全局',
      title: 'OOMKill 排查先看 cgroup 上限',
      trigger: 'Pod Exit Code 137',
      strategy: '比对 memory.limit 与 RSS 峰值',
      status: 'active',
      helpful: 7,
      harmful: 0,
      origin: 'manual',
      batch: '',
      sources: [],
      created_at: '2026-12-20T10:00:00Z',
      updated_at: '2026-12-28T10:00:00Z',
      promotable: true,
    },
    {
      id: 2,
      project: null,
      scope: '全局',
      title: '旧版网关超时规则',
      trigger: '旧网关 502',
      strategy: '已过时策略',
      status: 'retired',
      helpful: 1,
      harmful: 2,
      origin: 'manual',
      batch: '',
      sources: [],
      created_at: '2026-11-01T10:00:00Z',
      updated_at: '2026-11-10T10:00:00Z',
      promotable: false,
    },
  ],
}

async function setup() {
  vi.spyOn(api, 'experience').mockResolvedValue(sampleIndex)
  vi.spyOn(api, 'settings').mockResolvedValue(sampleSettings)
  const setStatus = vi.spyOn(api, 'setExperienceStatus').mockResolvedValue({ ...sampleIndex.entries[0], status: 'active' })
  const saveSettings = vi.spyOn(api, 'saveSettings').mockResolvedValue({
    ...sampleSettings,
    fields: { ...sampleSettings.fields, experience_reflection: field(false, false) },
  })

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <ExperiencePage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByText('支付回调 504 突增优先看连接池')
  return { setStatus, saveSettings }
}

it('filters playbook cards by status tab and search query', async () => {
  await setup()
  // 默认「全部有效」展示待确认 + 生效中，不混入已归档
  expect(screen.getByText('OOMKill 排查先看 cgroup 上限')).toBeTruthy()
  expect(screen.queryByText('旧版网关超时规则')).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: /已归档/ }))
  expect(screen.getByText('旧版网关超时规则')).toBeTruthy()
  expect(screen.queryByText('OOMKill 排查先看 cgroup 上限')).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: /全部有效/ }))
  fireEvent.change(screen.getByLabelText('搜索经验'), { target: { value: 'cgroup' } })
  expect(screen.getByText('OOMKill 排查先看 cgroup 上限')).toBeTruthy()
  expect(screen.queryByText('支付回调 504 突增优先看连接池')).toBeNull()
})

it('activates candidate entries inline and toggles online reflection from the summary strip', async () => {
  const { setStatus, saveSettings } = await setup()
  fireEvent.click(screen.getByRole('button', { name: '生效' }))
  await waitFor(() => expect(setStatus).toHaveBeenCalledWith(14, 'active'))

  fireEvent.click(screen.getByRole('switch', { name: '开关在线经验复盘' }))
  await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ values: { experience_reflection: false } }))
})

it('opens Add Experience modal from TopBar action', async () => {
  await setup()
  fireEvent.click(screen.getByRole('button', { name: '新增经验' }))
  expect(screen.getByRole('dialog', { name: '新增排查经验' })).toBeTruthy()
})
