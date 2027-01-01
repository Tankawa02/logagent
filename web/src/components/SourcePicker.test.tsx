import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { FeedbackProvider } from './Feedback'
import { SourcePicker } from './SourcePicker'

afterEach(cleanup)

function setup() {
  const onValidity = vi.fn()
  const glob = vi.spyOn(api, 'fsGlob').mockImplementation(async (dir) => ({ dir, files: [], truncated: false }))
  const fetch = vi.spyOn(api, 'importRepository')
  function Picker() {
    const [values, setValues] = useState<string[]>([])
    return <SourcePicker kind="code" values={values} onChange={setValues} onValidity={onValidity} />
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedbackProvider>
        <Picker />
      </FeedbackProvider>
    </QueryClientProvider>,
  )
  const input = screen.getByRole('textbox') as HTMLInputElement
  const type = (value: string) => fireEvent.change(input, { target: { value } })
  return { input, type, glob, fetch, onValidity }
}

it('keeps local directories and only registers the downloaded path after an explicit pull', async () => {
  const { input, type, glob, fetch, onValidity } = setup()
  type('/local')
  fireEvent.blur(input)
  expect(glob).toHaveBeenCalledWith('/local')
  const url = 'https://github.com/team/app.git#release/v2'
  type(url)
  fireEvent.blur(input)
  expect(fetch).not.toHaveBeenCalled()
  expect(glob).not.toHaveBeenCalledWith(url)
  expect(onValidity).toHaveBeenLastCalledWith(expect.objectContaining({ repositoryIssue: expect.any(String) }))

  let finish!: (result: { path: string; method: 'zip' }) => void
  fetch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  fireEvent.click(screen.getByRole('button', { name: '拉取' }))
  expect(fetch).toHaveBeenCalledWith(url)
  expect(input.disabled).toBe(true)
  expect(onValidity).toHaveBeenLastCalledWith(expect.objectContaining({ repositoryIssue: '正在拉取源码…' }))
  finish({ path: '/repos/app', method: 'zip' })
  expect(await screen.findByText(/无提交历史/)).toBeTruthy()
  expect(screen.getByTitle('/local')).toBeTruthy()
  expect(screen.getByTitle('/repos/app')).toBeTruthy()
  expect(screen.getByText(url)).toBeTruthy()
  expect(screen.getByText('ZIP · 无历史')).toBeTruthy()
  expect(input.value).toBe('')
  expect(glob).toHaveBeenCalledWith('/repos/app')
  await waitFor(() => expect(onValidity).toHaveBeenLastCalledWith({ invalid: 0, checking: 0, repositoryIssue: undefined }))
})

it('keeps a failed address available for retry and clears the blocker when discarded', async () => {
  const { input, type, glob, fetch, onValidity } = setup()
  const url = 'git@gitlab.com:org/app.git'
  fetch.mockRejectedValueOnce(new Error('请检查 Git 凭据'))
  type(url)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect((await screen.findByRole('alert')).textContent).toContain('Git 凭据')
  expect(input.value).toBe(url)
  expect(input.disabled).toBe(false)
  expect(glob).not.toHaveBeenCalled()
  type('')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(onValidity).toHaveBeenLastCalledWith({ invalid: 0, checking: 0, repositoryIssue: undefined })
})

it('never sends embedded credentials or multi-line repository input to the file browser', () => {
  const { input, type, glob, fetch } = setup()
  type('https://token@github.com/org/app.git')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.getByRole('alert').textContent).toContain('移除')
  type('')
  fireEvent.paste(input, { clipboardData: { getData: () => '/local\nhttps://github.com/org/app.git' } })
  expect(screen.getByRole('alert').textContent).toContain('逐个')
  expect(glob).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})
