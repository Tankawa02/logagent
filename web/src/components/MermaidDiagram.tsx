import { Check, CodeXml, Copy, Maximize2, Minus, Plus, Workflow, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useCopy, useModal } from '../lib/hooks'
import { diagramImage } from '../lib/mermaid'
import { useResolvedDark } from '../lib/theme'
import { Button, Spinner } from './ui'

export default function MermaidDiagram({ source }: { source: string }) {
  const dark = useResolvedDark()
  const [image, setImage] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [showCode, setShowCode] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const { copy, state } = useCopy()

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    diagramImage(source, dark, signal).then(
      (src) => {
        if (!signal.aborted) {
          setImage(src)
          setFailed(false)
        }
      },
      () => {
        if (!signal.aborted) setFailed(true)
      },
    )
    return () => controller.abort()
  }, [source, dark])

  return (
    <figure className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
      <figcaption className="flex flex-wrap items-center gap-1 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="mr-auto inline-flex items-center gap-1.5 font-medium">
          <Workflow className="size-4 text-brand-strong" aria-hidden />
          Mermaid
        </span>
        {!failed && (
          <Button variant="ghost" size="xs" onClick={() => setShowCode(!showCode)} aria-pressed={showCode}>
            <CodeXml className="size-3.5" aria-hidden />
            {showCode ? '查看图表' : '查看源码'}
          </Button>
        )}
        <Button variant="ghost" size="xs" onClick={() => void copy(source)}>
          {state === 'copied' ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制源码'}
        </Button>
        {image && !failed && !showCode && (
          <Button variant="ghost" size="icon-xs" aria-label="放大查看图表" title="放大查看图表" onClick={() => setExpanded(true)}>
            <Maximize2 className="size-3.5" aria-hidden />
          </Button>
        )}
      </figcaption>
      {failed && (
        <p role="status" className="px-4 pt-3 text-xs text-muted-foreground">
          图表无法渲染，已显示 Mermaid 源码。
        </p>
      )}
      {showCode || failed ? (
        <pre className="rounded-none! border-0!">
          <code className="language-mermaid">{source}</code>
        </pre>
      ) : image ? (
        <button
          type="button"
          className="block w-full cursor-zoom-in p-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onClick={() => setExpanded(true)}
          title="点击放大"
        >
          <img
            src={image}
            alt="Mermaid 图表"
            className="mx-auto h-auto max-h-[65vh] max-w-full object-contain"
            onError={() => setFailed(true)}
          />
        </button>
      ) : (
        <div role="status" className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
          <Spinner />
          正在绘制图表…
        </div>
      )}
      {expanded && image && <DiagramPreview image={image} onClose={() => setExpanded(false)} />}
    </figure>
  )
}

function DiagramPreview({ image, onClose }: { image: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const onKeyDown = useModal(ref, onClose)
  const [zoom, setZoom] = useState(1)
  return createPortal(
    <div className="fixed inset-0 z-[80] grid place-items-center bg-black/50 p-2 sm:p-5" onMouseDown={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="图表预览"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
        className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-xl outline-none"
      >
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-2">
          <span className="mr-auto flex items-center gap-2 text-sm font-medium">
            <Workflow className="size-4 text-brand-strong" aria-hidden />
            Mermaid
          </span>
          <Button size="icon-sm" variant="ghost" disabled={zoom <= 0.5} aria-label="缩小图表" onClick={() => setZoom(zoom - 0.25)}>
            <Minus className="size-4" />
          </Button>
          <Button size="xs" variant="ghost" className="w-14 tabular-nums" title="恢复适应宽度" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </Button>
          <Button size="icon-sm" variant="ghost" disabled={zoom >= 4} aria-label="放大图表" onClick={() => setZoom(zoom + 0.25)}>
            <Plus className="size-4" />
          </Button>
          <Button size="icon-sm" variant="ghost" data-autofocus aria-label="关闭图表" onClick={onClose}>
            <X className="size-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3">
          <img src={image} alt="Mermaid 图表" className="mx-auto h-auto max-w-none" style={{ width: zoom * 100 + '%' }} />
        </div>
      </div>
    </div>,
    document.body,
  )
}
