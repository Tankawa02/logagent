import { useNavigate, useRouterState } from '@tanstack/react-router'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMediaQuery, useModal } from '../lib/hooks'
import { prefersReducedMotion } from '../lib/motion'
import { hasActiveModal, hasMod, isComposingEvent, isEditable, PRIMARY_INPUT_ATTR } from '../lib/shortcuts'
import { CommandPalette, onOpenCommandPalette } from './CommandPalette'
import { ConnectionBanner } from './ConnectionBanner'
import { Presence } from './Presence'
import { onOpenShortcuts, ShortcutsDialog } from './ShortcutsDialog'
import { Sidebar, SidebarRail } from './Sidebar'
import { ShellContext } from './TopBar'

const COLLAPSE_KEY = 'log-agent:sidebar-collapsed'

/** 只有用户手动折叠/展开过才有值；没设置过时按屏宽决定 */
function readCollapsed(): boolean | null {
  try {
    const value = localStorage.getItem(COLLAPSE_KEY)
    return value === '1' ? true : value === '0' ? false : null
  } catch {
    return null
  }
}

/** 换页时主区轻柔淡入（不做纵向位移，避免和页面内 .stagger 叠成双重上浮）；首屏和改查询参数不播 */
function usePageTransition() {
  const main = useRef<HTMLElement>(null)
  const pathname = useRouterState({ select: (s) => s.resolvedLocation?.pathname })
  const previous = useRef(pathname)
  const running = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const from = previous.current
    previous.current = pathname
    if (!from || from === pathname || !main.current?.animate) return
    if (prefersReducedMotion()) return
    running.current?.cancel()
    const anim = main.current.animate([{ opacity: 0.45 }, { opacity: 1 }], {
      duration: 180,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    })
    running.current = anim
    anim.onfinish = () => {
      if (running.current === anim) running.current = null
    }
  }, [pathname])
  return main
}

/** 桌面端折叠/展开侧栏：一次提交最终宽度并用合成层 translateX 补间，避免每帧重排与右侧空白缝 */
function useSidebarGlide(surface: React.RefObject<HTMLDivElement | null>, collapsed: boolean, enabled: boolean) {
  const prev = useRef(collapsed)
  const running = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    if (prev.current === collapsed) return
    prev.current = collapsed
    const el = surface.current
    if (!enabled || !el?.animate || prefersReducedMotion()) return
    const delta = collapsed ? 192 : -192
    running.current?.cancel()
    const anim = el.animate([{ transform: `translateX(${delta}px)` }, { transform: 'none' }], {
      duration: 200,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    })
    running.current = anim
    anim.onfinish = () => {
      if (running.current === anim) running.current = null
    }
  }, [surface, collapsed, enabled])
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [stored, setStored] = useState(readCollapsed)
  // 768–1023px 时 256px 的侧边栏会把主区挤得很窄，默认收成图标栏
  const narrow = !useMediaQuery('(min-width: 1024px)')
  const collapsed = stored ?? narrow
  const [palette, setPalette] = useState(false)
  const [shortcuts, setShortcuts] = useState(false)
  /** 手动折叠 / 展开过才淡入，首屏不播 */
  const [toggled, setToggled] = useState(false)
  const desktop = useMediaQuery('(min-width: 768px)')
  const surfaceRef = useRef<HTMLDivElement>(null)
  useSidebarGlide(surfaceRef, collapsed, desktop && toggled)
  useEffect(() => onOpenShortcuts(() => setShortcuts(true)), [])
  useEffect(() => onOpenCommandPalette(() => setPalette(true)), [])
  const main = usePageTransition()
  const navigate = useNavigate()

  // 全局快捷键：⌘K 搜索与跳转、⌘⇧O 新建分析、/ 聚焦主输入框
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || isComposingEvent(event)) return
      const key = event.key.toLowerCase()
      if (hasMod(event) && !event.shiftKey && !event.altKey && key === 'k') {
        event.preventDefault()
        // 已经有别的弹窗时不再叠一层；面板自己打开时再按一次就关掉
        setPalette((prev) => (prev ? false : !hasActiveModal()))
      } else if (hasMod(event) && event.shiftKey && !event.altKey && key === 'o') {
        if (hasActiveModal()) return
        event.preventDefault()
        setOpen(false)
        void navigate({ to: '/' })
      } else if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditable(event.target)) {
        if (hasActiveModal()) return
        event.preventDefault()
        setShortcuts(true)
      } else if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditable(event.target)) {
        if (hasActiveModal()) return
        const input = document.querySelector<HTMLElement>(`[${PRIMARY_INPUT_ATTR}]`)
        if (!input) return
        event.preventDefault()
        input.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [navigate])

  function toggleCollapsed(next: boolean) {
    setStored(next)
    setToggled(true)
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0')
    } catch {
      // 隐私模式下写不了本地存储，只是不记住折叠状态
    }
  }

  const shell = useMemo(() => ({ openNav: () => setOpen(true) }), [])
  const drawerRef = useRef<HTMLElement>(null)
  const closeNav = useCallback(() => setOpen(false), [])
  const onDrawerKey = useModal(drawerRef, closeNav, { enabled: open })

  return (
    <ShellContext.Provider value={shell}>
      <div className="flex h-dvh w-full overflow-hidden bg-sidebar">
        <aside
          className={`hidden shrink-0 overflow-hidden md:block ${collapsed ? 'w-16' : 'w-64'}`}
          aria-label="侧边栏"
        >
          {/* 里层宽度固定，直接到位并用淡入过渡，主区同步用合成层滑移补间 */}
          <div key={collapsed ? 'rail' : 'full'} className={`h-full ${collapsed ? 'w-16' : 'w-64'} ${toggled ? 'animate-fade-in' : ''}`}>
            {collapsed ? <SidebarRail onExpand={() => toggleCollapsed(false)} /> : <Sidebar onCollapse={() => toggleCollapsed(true)} />}
          </div>
        </aside>

        <Presence>
          {open && (
            <div className="fixed inset-0 z-50 md:hidden">
              <button
                type="button"
                aria-label="关闭导航"
                className="absolute inset-0 bg-black/40 animate-backdrop-in motion-reduce:animate-none"
                onClick={closeNav}
              />
              <aside
                ref={drawerRef}
                role="dialog"
                aria-modal="true"
                aria-label="主导航"
                tabIndex={-1}
                onKeyDown={onDrawerKey}
                className="absolute inset-y-0 left-0 w-72 max-w-[85%] animate-drawer-in shadow-xl outline-none motion-reduce:animate-none"
              >
                <Sidebar onNavigate={closeNav} onClose={closeNav} />
              </aside>
            </div>
          )}
        </Presence>

        {/* 主区是一张浮在侧边栏底色上的纸面，桌面端带一圈留白和圆角 */}
        <div ref={surfaceRef} className="flex min-w-0 flex-1 flex-col md:py-2 md:pr-2">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background md:rounded-2xl md:border md:border-border md:shadow-[inset_0_1px_0_var(--edge),0_1px_3px_hsl(var(--shade)/0.08)]">
            <ConnectionBanner />
            <main ref={main} className="min-h-0 flex-1">
              {children}
            </main>
          </div>
        </div>
        <Presence>{palette && <CommandPalette onClose={() => setPalette(false)} />}</Presence>
        <Presence>{shortcuts && <ShortcutsDialog onClose={() => setShortcuts(false)} />}</Presence>
      </div>
    </ShellContext.Provider>
  )
}
