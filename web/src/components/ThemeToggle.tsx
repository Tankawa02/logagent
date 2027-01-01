import { Moon, Sun } from 'lucide-react'
import { toggleResolvedTheme, useResolvedDark, useThemePreference } from '../lib/theme'

/** 侧边栏底部的单按钮：图标表示当前外观，点击在亮 / 暗之间切换 */
export function ThemeCycleButton({ className = '' }: { className?: string }) {
  const preference = useThemePreference()
  const dark = useResolvedDark()
  const Icon = dark ? Moon : Sun
  const label = `${dark ? '暗色' : '亮色'}${preference === 'system' ? '（跟随系统）' : ''}`
  const nextLabel = dark ? '亮色' : '暗色'
  return (
    <button
      type="button"
      onClick={toggleResolvedTheme}
      aria-label={`主题：${label}，点击切换为${nextLabel}`}
      title={`主题：${label}，点击切换为${nextLabel}`}
      className={className}
    >
      <Icon key={dark ? 'moon' : 'sun'} className="h-[18px] w-[18px] animate-pop" aria-hidden />
    </button>
  )
}
