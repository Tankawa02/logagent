import { memo } from 'react'

/** 示意用的日志量曲线：平稳 → 一处错误尖峰 → 恢复。纯装饰，不代表真实数据 */
const COUNT = 72
const SPIKE = 50
const HEIGHT = 56

const BARS = Array.from({ length: COUNT }, (_, i) => {
  const wave = 0.3 + 0.12 * Math.sin(i * 0.55) + 0.1 * Math.sin(i * 1.9 + 1) + 0.06 * Math.sin(i * 4.3)
  const spike = Math.exp(-((i - SPIKE) ** 2) / 5)
  return { height: Math.min(1, wave + spike * 0.62) * HEIGHT, error: spike > 0.25 }
})

const Bars = memo(function Bars({ className, errorClass }: { className: string; errorClass: string }) {
  return (
    <svg viewBox={`0 0 ${COUNT * 10} ${HEIGHT}`} preserveAspectRatio="none" className="absolute inset-0 size-full">
      {BARS.map((bar, i) => (
        <rect
          key={i}
          x={i * 10 + 2.5}
          y={HEIGHT - bar.height}
          width={5}
          height={bar.height}
          rx={1.5}
          className={bar.error ? errorClass : className}
        />
      ))}
    </svg>
  )
})

const LIT = { className: 'fill-primary/70', errorClass: 'fill-red-500' }

/** 首页输入框上沿的「日志信号带」：光从左到右扫过，柱子依次亮起；系统要求减少动态效果时改为原地明暗 */
export const SignalBand = memo(function SignalBand({ className = '' }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={`pointer-events-none relative [mask-image:linear-gradient(90deg,transparent,#000_18%,#000_82%,transparent)] ${className}`}
    >
      <div className="absolute inset-0 origin-bottom animate-grow-y">
        <Bars className="fill-foreground/[0.09]" errorClass="fill-red-500/35" />
      </div>
      {['', 'scan-late'].map((phase) => (
        <div key={phase} className={`scan-window absolute inset-y-0 left-0 ${phase}`}>
          <div className="scan-content relative h-full">
            <Bars {...LIT} />
          </div>
        </div>
      ))}
      <div className="signal-glow absolute inset-0">
        <Bars {...LIT} />
      </div>
    </div>
  )
})
