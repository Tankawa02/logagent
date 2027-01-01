import { useQuery } from '@tanstack/react-query'
import { WifiOff } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { api } from '../lib/api'
import { Collapse } from './ui'

function subscribeOnline(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

/**
 * 侧边栏底部的小圆点太不显眼：后端探测失败（含首屏连接失败或中途断开）或浏览器断网时，
 * 在主区顶部给一条明确的提示，恢复后自动收起。
 */
export function ConnectionBanner() {
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine)
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, refetchInterval: 30_000, refetchIntervalInBackground: false })
  const lost = !online || meta.isError

  return (
    <Collapse open={lost} lazy>
      <div
        role="status"
        className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200"
      >
        <WifiOff className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">{online ? '与 log-agent 服务的连接已断开，正在重试…' : '网络已断开，恢复后会自动重新连接。'}</span>
        {online && (
          <button
            type="button"
            onClick={() => void meta.refetch()}
            disabled={meta.isFetching}
            className="shrink-0 rounded-md px-2 py-0.5 text-sm font-medium text-amber-900 underline-offset-2 hover:underline disabled:opacity-50 dark:text-amber-200"
          >
            {meta.isFetching ? '重试中…' : '立即重试'}
          </button>
        )}
      </div>
    </Collapse>
  )
}
