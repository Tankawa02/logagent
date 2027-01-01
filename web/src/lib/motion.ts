/** 检查用户系统是否开启了「减少动态效果」；在不支持 matchMedia 的测试环境中安全回退为 false */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/** 统一 JS 滚动行为：减少动态效果时立刻定位，避免无视系统偏好 */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth'
}
