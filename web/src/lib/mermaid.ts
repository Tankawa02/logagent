// 使用随 Web 包发布的官方独立脚本，只在首次遇到 Mermaid 时加载。
import scriptUrl from '@mermaid-js/tiny/dist/mermaid.tiny.js?url'

type Mermaid = {
  initialize(options: Record<string, unknown>): void
  render(id: string, source: string, container: HTMLElement): Promise<{ svg: string }>
}

let loading: Promise<Mermaid> | undefined
let sequence = 0
let queue = Promise.resolve()

function loadMermaid() {
  if (!loading) {
    loading = new Promise<Mermaid>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = scriptUrl
      script.onload = () => {
        const api = (window as Window & { mermaid?: Mermaid }).mermaid
        if (api) resolve(api)
        else reject(new Error('Mermaid 未能初始化'))
      }
      script.onerror = () => reject(new Error('Mermaid 加载失败'))
      document.head.append(script)
    }).catch((error) => {
      loading = undefined
      throw error
    })
  }
  return loading
}

export async function diagramImage(source: string, dark: boolean, signal: AbortSignal): Promise<string> {
  // 页面设置由应用控制。拒绝图内配置指令、前置配置和超大输入，保留可复制的原文。
  if (source.length > 50_000 || /%%\s*\{|^\s*---\s*$/m.test(source)) throw new Error('不支持的图表配置或大小')
  const api = await loadMermaid()
  // Mermaid 的主题与布局设置是全局的，初始化和绘制需要作为一组串行执行。
  const drawing = queue.then(async () => {
    signal.throwIfAborted()
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
      maxEdges: 500,
      fontFamily: 'system-ui, sans-serif',
      theme: 'base',
      themeVariables: {
        darkMode: dark,
        background: dark ? '#1a2021' : '#ffffff',
        primaryColor: dark ? '#153e41' : '#e6f7f6',
        primaryBorderColor: dark ? '#49b5b5' : '#16868c',
        primaryTextColor: dark ? '#e4f6f6' : '#123e40',
        lineColor: dark ? '#9cbdbf' : '#527579',
        clusterBkg: dark ? '#222b2c' : '#f7f9f8',
        clusterBorder: dark ? '#485959' : '#c9d7d6',
        titleColor: dark ? '#e4f6f6' : '#123e40',
        edgeLabelBackground: dark ? '#222b2c' : '#ffffff',
        fontSize: '15px',
      },
      flowchart: { htmlLabels: false, useMaxWidth: false, diagramPadding: 14, nodeSpacing: 30, rankSpacing: 45, wrappingWidth: 210 },
    })
    // 排版需要在文档里度量文字。无论绘制是否成功，都销毁临时节点。
    const host = document.createElement('div')
    host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none'
    document.body.append(host)
    try {
      const { svg } = await api.render('logagentDiagram' + ++sequence, source, host)
      // 只以图片显示，既不向应用 DOM 中插入返回的 SVG，也不绑定图内的链接或事件。
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    } finally {
      host.remove()
    }
  })
  queue = drawing.then(
    () => undefined,
    () => undefined,
  )
  return drawing
}
