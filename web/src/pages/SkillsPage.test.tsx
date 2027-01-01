import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FeedbackProvider } from '../components/Feedback'
import { api } from '../lib/api'
import type { SkillDetail, SkillSource } from '../lib/types'
import { SkillsPage } from './SkillsPage'

let mockHash = ''

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ hash: mockHash, pathname: '/skills' }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  mockHash = ''
})

const sampleSources: SkillSource[] = [
  {
    key: 'user',
    label: '用户级',
    hint: '本机生效',
    directory: '/home/user/.log-agent/skills',
    exists: true,
    skills: [
      {
        name: 'k8s-oom-playbook',
        description: 'Pod OOMKill 排查手册',
        files: 1,
        problems: [],
        readonly: false,
        shadowed_by: null,
        updated_at: '2026-12-28',
      },
    ],
  },
  {
    key: 'project',
    label: '项目级',
    hint: '当前仓库',
    directory: '/repo/.log-agent/skills',
    exists: true,
    skills: [
      {
        name: 'sls-log-query',
        description: '通过阿里云 SLS 检索错误日志',
        files: 3,
        problems: [],
        readonly: false,
        shadowed_by: null,
        updated_at: '2026-12-28',
      },
    ],
  },
]

const sampleDetail: SkillDetail = {
  source: 'project',
  source_label: '项目级',
  name: 'sls-log-query',
  path: '/repo/.log-agent/skills/sls-log-query',
  content: '---\nname: sls-log-query\ndescription: "通过阿里云 SLS 检索错误日志"\n---\n\n# SLS 查询\n\n使用脚本拉取片段。',
  problems: [],
  files: ['SKILL.md', 'scripts/query.py', 'requirements.txt'],
  updated_at: '2026-12-30',
  readonly: false,
}

async function setup(hash = '') {
  mockHash = hash
  vi.spyOn(api, 'skills').mockResolvedValue({ sources: sampleSources })
  vi.spyOn(api, 'skill').mockResolvedValue(sampleDetail)
  vi.spyOn(api, 'skillSetup').mockResolvedValue({
    missing_modules: [{ module: 'aliyun', package: 'aliyun-log-python-sdk' }],
    missing_env: [],
    declared: ['aliyun-log-python-sdk'],
    packages: [],
    can_install: true,
  })
  const saveSkill = vi.spyOn(api, 'saveSkill').mockResolvedValue(sampleDetail)

  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FeedbackProvider>
        <SkillsPage />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByText('sls-log-query')
  return { saveSkill }
}

it('renders skill gallery with source tabs and search, and enters split editor on card click', async () => {
  const { saveSkill } = await setup()
  expect(screen.getByText('k8s-oom-playbook')).toBeTruthy()
  expect(screen.getByText('含脚本 · 3 文件')).toBeTruthy()

  // 按来源筛选
  fireEvent.click(screen.getByRole('tab', { name: /项目级/ }))
  expect(screen.getByText('sls-log-query')).toBeTruthy()
  expect(screen.queryByText('k8s-oom-playbook')).toBeNull()

  // 点击卡片进入专注分屏编辑器
  fireEvent.click(screen.getByRole('button', { name: /sls-log-query/ }))
  const editor = await screen.findByLabelText('sls-log-query 的 SKILL.md')
  expect(screen.getByText('实时预览')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'SLS 查询' })).toBeTruthy()

  // 修改并保存
  fireEvent.change(editor, { target: { value: sampleDetail.content + '\n\n新增一条说明。' } })
  fireEvent.click(screen.getByRole('button', { name: /保存/ }))
  await waitFor(() => expect(saveSkill).toHaveBeenCalledWith('project', 'sls-log-query', sampleDetail.content + '\n\n新增一条说明。'))

  // 返回技能库，保留之前的来源筛选状态
  fireEvent.click(screen.getByRole('button', { name: '返回技能库' }))
  await screen.findByRole('tablist', { name: '按来源筛选技能' })
  expect(screen.getByText('sls-log-query')).toBeTruthy()
})

it('opens Import modal directly when navigated with #import hash', async () => {
  await setup('#import')
  expect(screen.getByRole('dialog', { name: '导入技能手册' })).toBeTruthy()
})
