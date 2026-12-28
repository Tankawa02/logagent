import { TURN_STATUS } from '../lib/format'
import { Badge } from './ui'

/** 耗时条的颜色跟着状态走 */
export const STATUS_BAR: Record<string, string> = {
  ok: 'bg-primary',
  error: 'bg-red-500',
  interrupted: 'bg-amber-500',
}

export function TraceStatusBadge({ status }: { status: string }) {
  const meta = TURN_STATUS[status] ?? TURN_STATUS.ok
  return (
    <Badge tone={meta.tone} dot>
      {meta.label}
    </Badge>
  )
}
