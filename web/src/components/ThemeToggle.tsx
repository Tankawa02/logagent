import { Moon, Sun } from 'lucide-react'
import { useState } from 'react'
import { toggleResolvedTheme, useResolvedDark, useThemePreference } from '../lib/theme'

/** 侧边栏底部的单按钮：图标表示当前外观，点击在亮 / 暗之间切换 */
export function ThemeCycleButton({ className = '' }: { className?: string }) {
  const preference = useThemePreference()
  const dark = useResolvedDark()
  const [popped, setPopped] = useState(false)
  const Icon = dark ? Moon : Sun
  const label = `${dark ? '暗色' : '亮色'}${preference === 'system' ? '（跟随系统）' : ''}`
  const nextLabel = dark ? '亮色' : '暗色'
  return (
    <button
      type="button"
      onClick={() => {
        // 支持 View Transition 时整屏已在交叉淡化，不再用 animate-pop 免得首帧透明导致图标闪烁
        if (!('startViewTransition' in document)) setPopped(true)
        toggleResolvedTheme()
      }}
      aria-label={`主题：${label}，点击切换为${nextLabel}`}
      title={`主题：${label}，点击切换为${nextLabel}`}
      className={className}
    >
      <Icon key={dark ? 'moon' : 'sun'} className={`size-[18px] ${popped ? 'animate-pop' : ''}`} aria-hidden />
    </button>
  )
}
