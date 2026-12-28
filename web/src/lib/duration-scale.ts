const NICE_SECONDS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800]

/**
 * 耗时柱高（0–100）。排查耗时常常相差几十倍，按比例画时一轮特别久的会把其余全压成贴地的短线；
 * 开平方后长短次序不变，短的几轮也能互相比较。真实数值由参考线和悬停读数给出。
 */
export function durationHeight(seconds: number, max: number): number {
  if (max <= 0 || seconds <= 0) return 0
  return Math.sqrt(Math.min(1, seconds / max)) * 100
}

/** 参考线取整数时长，最多两条：一条在中间偏下，一条在偏上，彼此和顶端都留出写标签的距离 */
export function durationTicks(max: number): number[] {
  const between = (low: number, high: number) =>
    NICE_SECONDS.filter((s) => durationHeight(s, max) >= low && durationHeight(s, max) <= high).pop()
  const lower = between(28, 50)
  const upper = between(62, 88)
  return [lower, upper].filter((s): s is number => s !== undefined)
}

/** 参考线标签：都是整数，不带小数和「0s」尾巴 */
export function tickText(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  return seconds < 3600 ? `${seconds / 60}m` : `${seconds / 3600}h`
}
