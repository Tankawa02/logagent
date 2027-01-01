import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { clearDraft, EMPTY_DRAFT, writeDraft } from '../lib/draft'
import { selectSnapshot } from '../lib/repositories'
import type { RepositorySnapshot } from '../lib/types'
import { FeedbackProvider } from './Feedback'
import { RepositoryPanel } from './RepositoryPanel'

afterEach(cleanup)
afterEach(clearDraft)

const head: RepositorySnapshot = {
  id: 'head',
  key: 'team',
  path: '/cache/head',
  host: 'github.com',
  project: 'team/api',
  ref: 'main',
  branch: 'main',
  current: true,
  method: 'git',
  sessions: 0,
  version: '123456789abc',
  size: 2048,
  updated_at: 1700000000,
}
const old: RepositorySnapshot = { ...head, id: 'old', path: '/cache/old', current: false, ref: 'v1', version: '987654321abc' }

async function setup(items: RepositorySnapshot[] = [head, old], selected: string[] = [], readOnly = false) {
  const index = vi.spyOn(api, 'repositories').mockResolvedValue({ items, read_only: readOnly })
  const use = vi.fn()
  const sync = vi.spyOn(api, 'syncRepository').mockResolvedValue({ path: head.path, method: 'git' })
  const branches = vi.spyOn(api, 'repositoryBranches').mockResolvedValue({ branches: ['release/v2'] })
  const clean = vi.spyOn(api, 'cleanRepositories').mockResolvedValue({ freed: 2048 })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedbackProvider>
        <RepositoryPanel selected={selected} onUse={use} />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  await screen.findByText(head.project)
  return { index, use, sync, branches, clean }
}

it('lists local snapshots offline, reuses history and preserves the order of other sources', async () => {
  const { use, branches, sync } = await setup()
  fireEvent.click(screen.getByText(/历史版本/))
  fireEvent.click(screen.getAllByText('用于分析')[1])
  expect(use).toHaveBeenCalledWith(old, [head, old])
  expect(selectSnapshot(['/local', head.path, '/second'], old, [head, old])).toEqual(['/local', old.path, '/second'])
  expect(branches).not.toHaveBeenCalled()
  expect(sync).not.toHaveBeenCalled()
})

it('fetches branch names on demand and supports manual refs when Git is unavailable', async () => {
  const { branches, sync, index } = await setup()
  branches.mockRejectedValueOnce(new Error('Git missing'))
  fireEvent.click(screen.getByText('切换分支'))
  await screen.findByText(/可手动输入/)
  fireEvent.change(screen.getByLabelText('分支或标签'), { target: { value: 'release/v2' } })
  fireEvent.click(screen.getByText('切换'))
  await waitFor(() => expect(sync).toHaveBeenCalledWith(head.id, { ref: 'release/v2' }))
  await waitFor(() => expect(index).toHaveBeenCalledTimes(2))
  fireEvent.click(screen.getByText('更新版本'))
  await waitFor(() => expect(sync).toHaveBeenLastCalledWith(head.id, {}))
})

it('confirms cleanup and submits only unreferenced old versions outside the draft', async () => {
  const pinned = { ...old, id: 'pinned', version: 'pinned', sessions: 1 }
  const draft = { ...old, id: 'draft', path: '/draft', version: 'draft' }
  const local = { ...old, id: 'local', path: '/local', version: 'local' }
  writeDraft({ ...EMPTY_DRAFT, logs: ['/local/build.log'] })
  const { clean } = await setup([head, old, pinned, draft, local], ['/draft/src'])
  fireEvent.click(screen.getByText(/清理旧版本/))
  expect(clean).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('确认清理'))
  await waitFor(() => expect(clean).toHaveBeenCalledWith([old.id], true))
})

it('keeps remote actions and cleanup unavailable in read-only mode', async () => {
  await setup([head], [], true)
  expect(screen.queryByText('切换分支')).toBeNull()
  expect(screen.queryByText('更新版本')).toBeNull()
  expect(screen.queryByText('导入仓库')).toBeNull()
  expect(screen.queryByText('用于分析')).toBeNull()
  expect(screen.queryByText(/清理旧版本/)).toBeNull()
})
