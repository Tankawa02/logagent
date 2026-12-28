import type { Tone } from '../lib/format'

const DOT: Record<Tone, string> = {
  red: 'bg-red-500',
  green: 'bg-emerald-500',
  amber: 'bg-amber-500',
  gray: 'bg-muted-foreground/50',
  blue: 'bg-primary',
}

/** 6px 状态点；live 时外圈有一圈慢慢散开的光，只给「正在进行 / 在线」用 */
export function StatusDot({ tone, live = false, className = '' }: { tone: Tone; live?: boolean; className?: string }) {
  return (
    <span className={`relative inline-flex size-1.5 shrink-0 ${className}`} aria-hidden>
      {live && <span className={`absolute inset-0 animate-pulse-ring rounded-full ${DOT[tone]}`} />}
      <span className={`relative size-full rounded-full ${DOT[tone]}`} />
    </span>
  )
}
