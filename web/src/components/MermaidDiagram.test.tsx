import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Markdown } from './Markdown'

vi.mock('../lib/theme', () => ({ useResolvedDark: () => false }))

// jsdom 没有 SVG 字体度量能力，只替换官方脚本，其余走实际的 Markdown、加载和绘图流程。
const initialize = vi.fn()
const draw = vi.fn(async (_id: string, source: string, host: HTMLElement) => {
  expect(host.isConnected).toBe(true)
  if (source === 'invalid') throw new Error('parse error')
  return { svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>入口层</text></svg>' }
})
const source = 'flowchart TD\n  subgraph 入口层\n    CLI["cli.py<br/>命令行"] --> WEB\n  end'
const fenced = (text: string) => '~~~mermaid\n' + text + '\n~~~'

beforeEach(() => {
  vi.stubGlobal('mermaid', { initialize, render: draw })
  const append = document.head.append.bind(document.head)
  vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
    append(...nodes)
    for (const node of nodes) {
      if (node instanceof HTMLScriptElement && node.src.includes('mermaid.tiny')) fireEvent.load(node)
    }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('waits for the streaming block, preserves ordinary code and renders a static image', async () => {
  const intro = '~~~python\nprint("ok")\n~~~\n\n'
  const { rerender, container } = render(<Markdown text={intro + '~~~mermaid\nflowchart TD\n  CLI'} streaming />)
  expect(screen.getByText('正在生成图表…')).toBeTruthy()
  expect(draw).not.toHaveBeenCalled()
  rerender(<Markdown text={intro + fenced(source)} />)
  const image = await screen.findByRole('img', { name: 'Mermaid 图表' })
  expect(image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
  expect(container.querySelector('pre code.language-python')?.textContent).toContain('print("ok")')
  expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', htmlLabels: false }))
  expect(draw).toHaveBeenCalledTimes(1)
  expect(draw.mock.calls[0][1]).toBe(source)
  expect(draw.mock.calls[0][2].isConnected).toBe(false)
  fireEvent.click(screen.getByText('查看源码'))
  expect(container.querySelector('pre code.language-mermaid')?.textContent).toBe(source)
  fireEvent.click(screen.getByText('查看图表'))
  fireEvent.click(screen.getByLabelText('放大查看图表'))
  const dialog = screen.getByRole('dialog', { name: '图表预览' })
  fireEvent.click(screen.getByLabelText('放大图表'))
  expect(screen.getByText('125%')).toBeTruthy()
  fireEvent.keyDown(dialog, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draw).toHaveBeenCalledTimes(1)
})

it('shows source for an invalid diagram without breaking the next diagram', async () => {
  render(<Markdown text={fenced('invalid') + '\n\n' + fenced(source)} />)
  await screen.findByRole('img', { name: 'Mermaid 图表' })
  expect(screen.getByText('invalid').tagName).toBe('CODE')
  expect(screen.getByText(/图表无法渲染/)).toBeTruthy()
  expect(draw.mock.calls.map(([, , host]) => host.isConnected)).toEqual([false, false])
})

it('leaves configuration directives, front matter and oversized diagrams as code', async () => {
  const inputs = ['%%{init: {"securityLevel":"loose"}}%%\n' + source, '---\ntitle: demo\n---\n' + source, 'a'.repeat(50_001)]
  render(<Markdown text={inputs.map(fenced).join('\n\n')} />)
  expect(await screen.findAllByText(/图表无法渲染/)).toHaveLength(3)
  expect(draw).not.toHaveBeenCalled()
})
