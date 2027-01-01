import { FileText, ImageIcon, X } from 'lucide-react'
import { useState } from 'react'
import { formatSize, type DisplayAttachment, type PendingAttachment } from '../lib/attachments'

/** 输入框上方：已选好、还没发出的附件，可以逐个移除 */
export function AttachmentTray({ items, onRemove }: { items: PendingAttachment[]; onRemove: (id: string) => void }) {
  if (items.length === 0) return null
  return (
    <ul aria-label="待发送的附件" className="flex flex-wrap gap-2 px-2 pb-1 pt-1">
      {items.map((item) => (
        <li key={item.id} className="group relative animate-pop">
          {item.kind === 'image' && item.preview ? (
            <div className="size-16 overflow-hidden rounded-xl bg-muted ring-1 ring-inset ring-border">
              <img src={item.preview} alt={item.name} className="size-full object-cover" />
            </div>
          ) : (
            <div className="flex h-16 max-w-56 items-center gap-2.5 rounded-xl bg-muted/60 pl-2.5 pr-8 ring-1 ring-inset ring-border">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-strong">
                <FileText className="size-4" aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-xs font-medium text-foreground" title={item.name}>
                  {item.name}
                </span>
                <span className="block text-xs tabular-nums text-muted-foreground">{formatSize(item.size)}</span>
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => onRemove(item.id)}
            aria-label={`移除附件 ${item.name}`}
            title="移除"
            className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full bg-foreground text-background shadow-sm ring-2 ring-card outline-none transition-opacity hover:opacity-85 focus-visible:opacity-100 focus-visible:ring-ring sm:opacity-0 sm:group-hover:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <X className="size-3" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 问题气泡上方：这一问带了哪些附件。历史轮次只存了文件名，没有图片原图 */
export function AttachmentList({ items }: { items: DisplayAttachment[] }) {
  const [expanded, setExpanded] = useState<number | null>(null)
  if (items.length === 0) return null
  return (
    <ul aria-label="附件" className="flex max-w-[85%] flex-wrap justify-end gap-2">
      {items.map((item, index) =>
        item.kind === 'image' && item.preview ? (
          <li key={`${item.name}-${index}`} className={expanded === index ? 'w-full' : undefined}>
            <button
              type="button"
              onClick={() => setExpanded(expanded === index ? null : index)}
              aria-expanded={expanded === index}
              title={expanded === index ? '收起' : '点击放大'}
              className="block overflow-hidden rounded-xl ring-1 ring-inset ring-border outline-none transition-shadow hover:ring-primary/50 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <img
                src={item.preview}
                alt={item.name}
                className={expanded === index ? 'max-h-[70vh] w-full object-contain' : 'h-28 max-w-60 object-cover'}
              />
            </button>
          </li>
        ) : (
          <li
            key={`${item.name}-${index}`}
            className="flex max-w-64 items-center gap-2 rounded-xl bg-card py-1.5 pl-2 pr-3 ring-1 ring-inset ring-border"
          >
            {item.kind === 'image' ? (
              <ImageIcon className="size-4 shrink-0 text-brand-strong" aria-hidden />
            ) : (
              <FileText className="size-4 shrink-0 text-brand-strong" aria-hidden />
            )}
            <span className="min-w-0 truncate text-xs font-medium text-foreground" title={item.name}>
              {item.name}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatSize(item.size)}
              {item.truncated ? ' · 已截断' : ''}
            </span>
          </li>
        ),
      )}
    </ul>
  )
}
