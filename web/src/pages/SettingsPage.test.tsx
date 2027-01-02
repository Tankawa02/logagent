import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import type { McpConfigResponse, SettingField, Settings } from '../lib/types'
import { SettingsPage } from './SettingsPage'

let mockHash = ''

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ hash: mockHash, pathname: '/settings' }),
  Link: ({ children, to, hash, ...rest }: { children: ReactNode; to: string; hash?: string }) => (
    <a href={hash ? `${to}#${hash}` : to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  mockHash = ''
})

function field(value: SettingField['value'], def: SettingField['default'] = value): SettingField {
  return {
    value,
    effective: value ?? def,
    default: def,
    source: value === null ? 'default' : 'user',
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
  api_key: { set: true, masked: 'sk-••••8f2a', source: 'file', locked: false, saved: true },
  google_api_key: { set: false, masked: null, source: null, locked: false, saved: false, env: null },
  fields: {
    model: field('openai:gpt-4.1', 'openai:gpt-4.1'),
    subagent_model: field(null, ''),
    post_model: field(null, ''),
    fallback_models: field(null, ''),
    base_url: field('https://llm-gateway.example.com/v1', ''),
    google_base_url: field(null, ''),
    timeout: field(120, 120),
    max_retries: field(3, 3),
    timezone: field('Asia/Shanghai', 'UTC'),
    memory: field('suggest', 'suggest'),
    experience_reflection: field(true, false),
  },
}

const sampleMcp: McpConfigResponse = {
  config_path: '/home/user/.log-agent/config.toml',
  credentials_path: '/home/user/.log-agent/credentials.toml',
  project_config: null,
  defaults: {
    default_timeout: 30,
    connect_timeout: 10,
    max_output_chars: 12000,
    default_servers: null,
    user_default_timeout: null,
    user_connect_timeout: null,
    user_max_output_chars: null,
  },
  servers: [
    {
      name: 'sls-prod',
      transport: 'http',
      enabled: true,
      read_only: true,
      strict_read_only: false,
      command: null,
      args: [],
      cwd: null,
      env: {},
      masked_env: {},
      url: 'https://user:***@sls.internal/mcp',
      url_redacted: true,
      headers: { 'X-Env': 'prod' },
      masked_headers: { Authorization: '••••token' },
      allow_tools: ['query_*'],
      deny_tools: [],
      timeout: null,
      connect_timeout: null,
      max_output_chars: null,
      description: '生产日志',
      target_preview: 'https://sls.internal/mcp',
      source: 'user',
      editable: true,
      overridden_by_project: false,
      default_active: true,
    },
  ],
  secrets: [],
}

async function setup(hash = '') {
  mockHash = hash
  vi.spyOn(api, 'settings').mockResolvedValue(sampleSettings)
  vi.spyOn(api, 'mcp').mockResolvedValue(sampleMcp)
  vi.spyOn(api, 'models').mockResolvedValue({ default: 'openai:gpt-4.1', models: ['openai:gpt-4.1', 'openai:gpt-4.1-mini'] })
  const saveSettings = vi.spyOn(api, 'saveSettings').mockResolvedValue({
    ...sampleSettings,
    fields: { ...sampleSettings.fields, timeout: field(180, 120) },
  })
  const saveMcpServer = vi.spyOn(api, 'saveMcpServer').mockResolvedValue({
    ...sampleMcp,
    servers: [{ ...sampleMcp.servers[0], enabled: false, default_active: false }],
  })

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <SettingsPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByRole('tablist', { name: '设置分类' })
  return { saveSettings, saveMcpServer }
}

it('shows floating dirty save pill only when modified and preserves edits across tabs', async () => {
  const { saveSettings } = await setup()
  expect(screen.queryByText(/未保存修改/)).toBeNull()

  const timeoutInput = screen.getByLabelText('超时（秒）')
  fireEvent.change(timeoutInput, { target: { value: '180' } })
  expect(screen.getByText(/未保存修改/)).toBeTruthy()

  // 切到「分析与智能」再切回「模型与连接」，修改应保留
  fireEvent.click(screen.getByRole('tab', { name: '分析与智能' }))
  expect(screen.getByText('长期记忆策略')).toBeTruthy()
  expect(screen.getByText(/未保存修改/)).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: /保存/ }))
  await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ values: { timeout: 180 } }))
})

it('maps URL hashes directly to their target tab and preserves redacted secrets on MCP quick toggle', async () => {
  const { saveMcpServer } = await setup('#mcp')
  await screen.findByText('sls-prod')

  fireEvent.click(screen.getByRole('switch', { name: '停用 sls-prod' }))
  await waitFor(() =>
    expect(saveMcpServer).toHaveBeenCalledWith(
      'sls-prod',
      expect.objectContaining({
        enabled: false,
        preserve_url: true,
        preserve_headers: ['Authorization'],
        headers: { 'X-Env': 'prod', Authorization: '' },
      }),
    ),
  )
})

it('opens behavior tab directly when linked with #experience', async () => {
  await setup('#experience')
  expect(screen.getByText('长期记忆策略')).toBeTruthy()
  expect(screen.getByText('在线经验复盘')).toBeTruthy()
})

it('configures, tests, and saves Google Gemini key, base url, and model', async () => {
  const testConnection = vi.spyOn(api, 'testConnection').mockResolvedValue({
    ok: true,
    message: '返回“ok”',
    latency: 0.35,
    served_model: 'gemini-2.5-pro-001',
    model: 'google_genai:gemini-2.5-pro',
    endpoint: 'gemini-gw.example.com',
  })
  const { saveSettings } = await setup()

  // 切换连接凭证面板至 Google Gemini
  fireEvent.click(screen.getByRole('button', { name: 'Google Gemini' }))
  fireEvent.change(screen.getByLabelText('Google API Key'), { target: { value: 'AIzaSyTestKey1234567890' } })
  fireEvent.change(screen.getByLabelText('Google 接口地址'), { target: { value: 'https://gemini-gw.example.com/v1beta' } })

  // 一键切换主分析模型为 Google Gemini
  fireEvent.click(screen.getByRole('button', { name: '设为 google_genai:gemini-2.5-pro' }))

  // 测试连接应带上未保存的 Google 凭证
  fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
  await waitFor(() =>
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'google_genai:gemini-2.5-pro',
        provider: 'google_genai',
        google_base_url: 'https://gemini-gw.example.com/v1beta',
        google_api_key: 'AIzaSyTestKey1234567890',
      }),
    ),
  )

  // 保存时写入 google_base_url、model 与 google_api_key
  fireEvent.click(screen.getByRole('button', { name: /保存/ }))
  await waitFor(() =>
    expect(saveSettings).toHaveBeenCalledWith({
      values: {
        model: 'google_genai:gemini-2.5-pro',
        google_base_url: 'https://gemini-gw.example.com/v1beta',
      },
      google_api_key: 'AIzaSyTestKey1234567890',
    }),
  )
})
