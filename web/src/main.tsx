import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { createRootRoute, createRoute, createRouter, Outlet, redirect, RouterProvider, useNavigate } from '@tanstack/react-router'
import { Component, lazy, StrictMode, Suspense, useCallback, useMemo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { FeedbackProvider } from './components/Feedback'
import { NotFound } from './components/NotFound'
import { PageSkeleton, ShellSkeleton } from './components/ui'
import { api, ApiError } from './lib/api'
import { validateWorkspaceSearch, type WorkspaceSearch } from './lib/workspace-search'
import { AuthRequired } from './pages/AuthRequired'
import './fonts.css'
import './styles.css'

// 每个页面一个 chunk：分享页只加载只读 Workspace，AppShell 和管理页都不拖慢首屏
const AppShell = lazy(() => import('./components/AppShell').then((m) => ({ default: m.AppShell })))
const ExperiencePage = lazy(() => import('./pages/ExperiencePage').then((m) => ({ default: m.ExperiencePage })))
const MemoryPage = lazy(() => import('./pages/MemoryPage').then((m) => ({ default: m.MemoryPage })))
const NewSession = lazy(() => import('./pages/NewSession').then((m) => ({ default: m.NewSession })))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'))
const RepositoriesPage = lazy(() => import('./pages/RepositoriesPage').then((m) => ({ default: m.RepositoriesPage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })))
const SkillsPage = lazy(() => import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage })))
const TraceDetail = lazy(() => import('./pages/TraceDetail').then((m) => ({ default: m.TraceDetail })))
const TraceList = lazy(() => import('./pages/TraceList').then((m) => ({ default: m.TraceList })))
const Workspace = lazy(() => import('./pages/Workspace').then((m) => ({ default: m.Workspace })))

function PageFallback() {
  return <PageSkeleton />
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error }
  }

  render() {
    if (!this.state.error) return this.props.children
    const message = this.state.error instanceof Error ? this.state.error.message : String(this.state.error)
    return (
      <main className="flex min-h-dvh items-center justify-center bg-background px-4">
        <div role="alert" className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-card">
          <h1 className="text-lg font-semibold text-foreground">页面出现异常</h1>
          <p className="mt-2 break-words text-sm text-muted-foreground">{message || '发生了未预期的渲染错误。'}</p>
          <div className="mt-5 flex justify-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center rounded-lg bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground shadow-xs hover:bg-primary/90"
            >
              刷新页面
            </button>
            <button
              type="button"
              onClick={() => {
                this.setState({ error: null })
                window.location.assign('/')
              }}
              className="inline-flex items-center rounded-lg border border-border bg-card px-3.5 py-1.5 text-sm font-medium text-foreground shadow-xs hover:bg-accent"
            >
              返回首页
            </button>
          </div>
        </div>
      </main>
    )
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      // 4xx（令牌错误、会话不存在、链接过期）重试也没用
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
    },
  },
})

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFound,
})

/** 常见的手误写法直接转到正确页面，而不是落到 404 */
const ALIASES = {
  '/traces': '/trace',
  '/repository': '/repositories',
  '/skill': '/skills',
  '/memories': '/memory',
  '/experiences': '/experience',
  '/setting': '/settings',
} as const
const aliasRoutes = Object.entries(ALIASES).map(([path, to]) =>
  createRoute({
    getParentRoute: () => rootRoute,
    path,
    beforeLoad: ({ search }) => {
      throw redirect({ to, search: search as never, replace: true })
    },
  }),
)

function OwnerLayout() {
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
  if (meta.isLoading) return <ShellSkeleton />
  if (meta.data && !meta.data.authenticated) return <AuthRequired />
  return (
    <Suspense fallback={<ShellSkeleton />}>
      <AppShell>
        <Suspense fallback={<PageFallback />}>
          <Outlet />
        </Suspense>
      </AppShell>
    </Suspense>
  )
}

const ownerRoute = createRoute({ getParentRoute: () => rootRoute, id: 'owner', component: OwnerLayout })

const indexRoute = createRoute({
  getParentRoute: () => ownerRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): { from?: string } => ({
    from: typeof search.from === 'string' && search.from ? search.from : undefined,
  }),
  component: function Index() {
    const { from } = indexRoute.useSearch()
    return <NewSession key={from ?? 'new'} from={from} />
  },
})

const sessionRoute = createRoute({
  getParentRoute: () => ownerRoute,
  path: '/sessions/$name',
  validateSearch: validateWorkspaceSearch,
  component: function OwnerWorkspace() {
    const { name } = sessionRoute.useParams()
    const search = sessionRoute.useSearch()
    const navigate = useNavigate({ from: sessionRoute.fullPath })
    const scope = useMemo(() => ({ kind: 'owner' as const, name }), [name])
    const setSearch = useCallback(
      (next: WorkspaceSearch | ((prev: WorkspaceSearch) => WorkspaceSearch)) => {
        void navigate({ search: next, replace: true })
      },
      [navigate],
    )
    return <Workspace key={name} scope={scope} search={search} setSearch={setSearch} />
  },
  errorComponent: ({ error }) => (error instanceof ApiError && error.status === 401 ? <AuthRequired /> : <p>{String(error)}</p>),
})

const traceRoute = createRoute({
  getParentRoute: () => ownerRoute,
  path: '/trace',
  validateSearch: (search: Record<string, unknown>): { session?: string } => ({
    session: typeof search.session === 'string' && search.session ? search.session : undefined,
  }),
  component: function Trace() {
    const { session } = traceRoute.useSearch()
    return <TraceList key={session ?? 'all'} session={session} />
  },
})

const traceDetailRoute = createRoute({
  getParentRoute: () => ownerRoute,
  path: '/trace/$name/$turn',
  validateSearch: (search: Record<string, unknown>): { span?: string } => ({
    span: typeof search.span === 'string' && search.span ? search.span : undefined,
  }),
  component: function TraceTurn() {
    const { name, turn } = traceDetailRoute.useParams()
    const { span } = traceDetailRoute.useSearch()
    const navigate = useNavigate({ from: traceDetailRoute.fullPath })
    const onSpanChange = useCallback(
      (key: string | undefined) => {
        void navigate({ search: { span: key }, replace: true })
      },
      [navigate],
    )
    return <TraceDetail key={`${name}-${turn}`} name={name} turn={Number(turn)} spanKey={span ?? null} onSpanChange={onSpanChange} />
  },
})

const skillsRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/skills', component: SkillsPage })

const projectsRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/projects', component: ProjectsPage })
const repositoriesRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/repositories', component: RepositoriesPage })

const memoryRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/memory', component: MemoryPage })

const experienceRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/experience', component: ExperiencePage })

const settingsRoute = createRoute({ getParentRoute: () => ownerRoute, path: '/settings', component: SettingsPage })

const shareRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/s/$token',
  validateSearch: validateWorkspaceSearch,
  component: function ShareWorkspace() {
    const { token } = shareRoute.useParams()
    const search = shareRoute.useSearch()
    const navigate = useNavigate({ from: shareRoute.fullPath })
    const scope = useMemo(() => ({ kind: 'share' as const, token }), [token])
    const setSearch = useCallback(
      (next: WorkspaceSearch | ((prev: WorkspaceSearch) => WorkspaceSearch)) => {
        void navigate({ search: next, replace: true })
      },
      [navigate],
    )
    return (
      <div className="h-dvh bg-background">
        <Suspense fallback={<PageFallback />}>
          <Workspace key={token} scope={scope} search={search} setSearch={setSearch} />
        </Suspense>
      </div>
    )
  },
})

const router = createRouter({
  routeTree: rootRoute.addChildren([
    ownerRoute.addChildren([
      indexRoute,
      sessionRoute,
      traceRoute,
      traceDetailRoute,
      projectsRoute,
      repositoriesRoute,
      skillsRoute,
      memoryRoute,
      experienceRoute,
      settingsRoute,
    ]),
    shareRoute,
    ...aliasRoutes,
  ]),
  defaultPreload: false,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <FeedbackProvider>
          <RouterProvider router={router} />
        </FeedbackProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
)
