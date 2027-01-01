import type {
  ConnectionTestResult,
  ConsolidationResult,
  ExperienceHistory,
  ExperienceIndex,
  ExperienceItem,
  Settings,
  SettingsUpdate,
  CreateSessionBody,
  FeedbackRating,
  FsGlob,
  FsListing,
  LiveRun,
  LogSkill,
  McpConfigResponse,
  McpSecretItem,
  McpServerPayload,
  McpTestResult,
  MemoryIndex,
  MemoryItem,
  MemoryKind,
  MemorySaveResult,
  SessionMemory,
  Meta,
  ModelList,
  Place,
  RepositoryImport,
  RepositorySnapshot,
  SessionDetail,
  SessionSourcesBody,
  SessionSummary,
  SessionUploadResult,
  Share,
  SkillDetail,
  SkillSetupStatus,
  SkillSource,
  SourceContext,
  Timeline,
  TraceItem,
  TurnFeedback,
  TurnPayload,
  UploadResult,
} from './types'

/** 本人视图走 /api/sessions/<name>，分享链接走 /api/share/<token>，其余接口完全相同 */
export type Scope = { kind: 'owner'; name: string } | { kind: 'share'; token: string }

export const CSRF_HEADERS = { 'X-Log-Agent-Request': '1' }

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export function scopeBase(scope: Scope): string {
  return scope.kind === 'owner' ? `/api/sessions/${encodeURIComponent(scope.name)}` : `/api/share/${encodeURIComponent(scope.token)}`
}

export function scopeKey(scope: Scope): string[] {
  return scope.kind === 'owner' ? ['owner', scope.name] : ['share', scope.token]
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
  })
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`
    try {
      const body = await response.json()
      if (typeof body?.detail === 'string') message = body.detail
    } catch {
      /* 非 JSON 错误页 */
    }
    throw new ApiError(response.status, message)
  }
  return response.json() as Promise<T>
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, String(value))
  return search.toString()
}

export const api = {
  meta: () => request<Meta>('/api/meta'),
  sessions: (q = '') => request<SessionSummary[]>(`/api/sessions?${query({ q })}`),
  session: (scope: Scope) => request<SessionDetail>(scopeBase(scope)),
  turn: (scope: Scope, turn: number) => request<TurnPayload>(`${scopeBase(scope)}/turns/${turn}`),
  timeline: (scope: Scope, buckets: number) => request<Timeline>(`${scopeBase(scope)}/timeline?${query({ buckets })}`),
  source: (scope: Scope, source: string, start: number, end: number, before: number, after: number, turn?: number) =>
    request<SourceContext>(`${scopeBase(scope)}/source?${query({ source, start, end, before, after, turn })}`),
  exportUrl: (scope: Scope, turn: number, format: 'markdown' | 'json', view = 'detailed') =>
    `${scopeBase(scope)}/export?${query({ turn, format, view })}`,
  shares: (name: string) => request<Share[]>(`/api/sessions/${encodeURIComponent(name)}/shares`),
  createShare: (name: string, ttlHours: number | null) =>
    request<Share>(`/api/sessions/${encodeURIComponent(name)}/shares`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ ttl_hours: ttlHours }),
    }),
  revokeShare: (name: string, id: string) =>
    request<{ revoked: string }>(`/api/sessions/${encodeURIComponent(name)}/shares/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: CSRF_HEADERS,
    }),
  updateSources: (name: string, body: SessionSourcesBody) =>
    request<SessionSummary>(`/api/sessions/${encodeURIComponent(name)}/sources`, {
      method: 'PUT',
      headers: { ...CSRF_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  setFeedback: (name: string, turn: number, rating: FeedbackRating, comment = '') =>
    request<{ turn: number; feedback: TurnFeedback | null }>(`/api/sessions/${encodeURIComponent(name)}/turns/${turn}/feedback`, {
      method: 'PUT',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ rating, comment }),
    }),
  clearFeedback: (name: string, turn: number) =>
    request<{ turn: number; feedback: null }>(`/api/sessions/${encodeURIComponent(name)}/turns/${turn}/feedback`, {
      method: 'DELETE',
      headers: CSRF_HEADERS,
    }),
  evalCaseUrl: (name: string, turn: number) => `/api/sessions/${encodeURIComponent(name)}/turns/${turn}/eval-case`,
  chatUrl: (name: string) => `/api/sessions/${encodeURIComponent(name)}/chat`,
  chatStreamUrl: (name: string) => `/api/sessions/${encodeURIComponent(name)}/chat/stream`,
  liveRun: (name: string) => request<LiveRun>(`/api/sessions/${encodeURIComponent(name)}/chat/live`),
  stopChat: (name: string, runId: string | undefined) =>
    request<{ stopped: boolean; pending?: boolean; finished?: boolean }>(`/api/sessions/${encodeURIComponent(name)}/chat/stop`, {
      method: 'POST',
      headers: { ...CSRF_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: runId ?? null }),
    }),
  fsList: (path: string, opts: { hidden?: boolean; q?: string; dirs?: boolean; sort?: 'name' | 'mtime' } = {}) =>
    request<FsListing>(
      `/api/fs/list?${query({
        path,
        hidden: opts.hidden ? 'true' : undefined,
        q: opts.q || undefined,
        dirs: opts.dirs ? 'true' : undefined,
        sort: opts.sort === 'mtime' ? 'mtime' : undefined,
      })}`,
    ),
  fsGlob: (pattern: string) => request<FsGlob>(`/api/fs/glob?${query({ pattern })}`),
  repositories: () => request<{ items: RepositorySnapshot[]; read_only: boolean }>('/api/repositories'),
  importRepository: (url: string) =>
    request<RepositoryImport>('/api/repositories', {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ url }),
    }),
  repositoryBranches: (id: string) =>
    request<{ branches: string[] }>(`/api/repositories/${encodeURIComponent(id)}/branches`, { method: 'POST', headers: CSRF_HEADERS }),
  syncRepository: (id: string, body: { ref?: string; url?: string }) =>
    request<RepositoryImport>(`/api/repositories/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify(body),
    }),
  cleanRepositories: (ids: string[], oldOnly: boolean) =>
    request<{ freed: number }>('/api/repositories/clean', {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ ids, old_only: oldOnly }),
    }),
  places: () => request<Place[]>('/api/fs/places'),
  uploadLog: (file: File) =>
    request<UploadResult>(`/api/uploads?${query({ filename: file.name || 'upload.log' })}`, {
      method: 'POST',
      headers: { ...CSRF_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: file,
    }),
  uploadSessionLog: (name: string, file: File) =>
    request<SessionUploadResult>(`/api/sessions/${encodeURIComponent(name)}/uploads?${query({ filename: file.name || 'upload.log' })}`, {
      method: 'POST',
      headers: { ...CSRF_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: file,
    }),
  models: () => request<ModelList>('/api/models'),
  trace: (session?: string, limit = 300) => request<TraceItem[]>(`/api/trace?${query({ session, limit })}`),
  createSession: (body: CreateSessionBody) =>
    request<SessionSummary>('/api/sessions', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  patchSession: (name: string, body: { title?: string; pinned?: boolean }) =>
    request<SessionSummary>(`/api/sessions/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: CSRF_HEADERS,
      body: JSON.stringify(body),
    }),
  deleteSession: (name: string) =>
    request<{ deleted: boolean }>(`/api/sessions/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: CSRF_HEADERS,
      // 可撤销删除在关页面时才提交，keepalive 保证卸载期间请求仍会发出
      keepalive: true,
    }),

  skills: () => request<{ sources: SkillSource[] }>('/api/skills'),
  logSkills: () => request<{ skills: LogSkill[] }>('/api/log-skills'),
  skill: (source: string, name: string) => request<SkillDetail>(skillUrl(source, name)),
  createSkill: (source: string, name: string, content: string) =>
    request<SkillDetail>('/api/skills', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify({ source, name, content }) }),
  importSkill: (source: string, archive: File, overwrite = false) =>
    request<{ source: string; names: string[] }>(
      `/api/skills/import?${query({ source, filename: archive.name, overwrite: overwrite ? 'true' : undefined })}`,
      { method: 'POST', headers: { ...CSRF_HEADERS, 'Content-Type': 'application/octet-stream' }, body: archive },
    ),
  skillSetup: (source: string, name: string) => request<SkillSetupStatus>(`${skillUrl(source, name)}/setup`),
  installSkill: (source: string, name: string) =>
    request<SkillSetupStatus>(`${skillUrl(source, name)}/install`, { method: 'POST', headers: CSRF_HEADERS }),
  saveSkill: (source: string, name: string, content: string) =>
    request<SkillDetail>(skillUrl(source, name), { method: 'PUT', headers: CSRF_HEADERS, body: JSON.stringify({ content }) }),
  deleteSkill: (source: string, name: string) =>
    request<{ deleted: string }>(skillUrl(source, name), { method: 'DELETE', headers: CSRF_HEADERS }),

  settings: () => request<Settings>('/api/settings'),
  saveSettings: (body: SettingsUpdate) =>
    request<Settings>('/api/settings', { method: 'PUT', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  testConnection: (body: { model?: string; base_url?: string; api_key?: string }) =>
    request<ConnectionTestResult>('/api/settings/test', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify(body) }),

  mcp: () => request<McpConfigResponse>('/api/mcp'),
  saveMcpDefaults: (body: { default_timeout: number | null; connect_timeout: number | null; max_output_chars: number | null }) =>
    request<McpConfigResponse>('/api/mcp/defaults', { method: 'PUT', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  saveMcpServer: (name: string, body: McpServerPayload) =>
    request<McpConfigResponse>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: CSRF_HEADERS,
      body: JSON.stringify(body),
    }),
  deleteMcpServer: (name: string) =>
    request<McpConfigResponse>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: CSRF_HEADERS,
    }),
  testMcp: (body: { name?: string; server_name?: string; server?: McpServerPayload }) =>
    request<McpTestResult>('/api/mcp/test', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  setMcpSecret: (name: string, value: string) =>
    request<{ secrets: McpSecretItem[] }>(`/api/mcp/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ value }),
    }),
  deleteMcpSecret: (name: string) =>
    request<{ deleted: boolean; secrets: McpSecretItem[] }>(`/api/mcp/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: CSRF_HEADERS,
    }),

  memory: () => request<MemoryIndex>('/api/memory'),
  sessionMemory: (name: string) => request<SessionMemory>(`/api/sessions/${encodeURIComponent(name)}/memory`),
  addMemory: (body: { text: string; kind: MemoryKind; project: string | null; replace_id?: number; force?: boolean }) =>
    request<MemorySaveResult>('/api/memory', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  updateMemory: (id: number, text: string) =>
    request<MemoryItem>(`/api/memory/${id}`, { method: 'PATCH', headers: CSRF_HEADERS, body: JSON.stringify({ text }) }),
  deleteMemory: (id: number) => request<{ deleted: number }>(`/api/memory/${id}`, { method: 'DELETE', headers: CSRF_HEADERS }),
  acceptCandidate: (id: number, body: { text?: string; replace_id?: number; force?: boolean } = {}) =>
    request<MemorySaveResult>(`/api/memory/candidates/${id}/accept`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify(body),
    }),
  rejectCandidate: (id: number, permanent: boolean) =>
    request<{ rejected: number }>(`/api/memory/candidates/${id}/reject`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ permanent }),
    }),
  experience: () => request<ExperienceIndex>('/api/experience'),
  experienceHistory: (id: number) => request<ExperienceHistory>(`/api/experience/${id}/history`),
  addExperience: (body: { title: string; trigger: string; strategy: string; project: string | null }) =>
    request<{ created: boolean; entry: ExperienceItem }>('/api/experience', {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify(body),
    }),
  updateExperience: (id: number, body: { title?: string; trigger?: string; strategy?: string }) =>
    request<ExperienceItem>(`/api/experience/${id}`, { method: 'PATCH', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
  setExperienceStatus: (id: number, status: 'candidate' | 'active' | 'retired') =>
    request<ExperienceItem>(`/api/experience/${id}/status`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ status }),
    }),
  deleteExperience: (id: number) => request<{ deleted: number }>(`/api/experience/${id}`, { method: 'DELETE', headers: CSRF_HEADERS }),
  consolidateExperience: (project: string | null) =>
    request<ConsolidationResult>('/api/experience/consolidate', {
      method: 'POST',
      headers: CSRF_HEADERS,
      body: JSON.stringify({ project }),
    }),
  mergeExperience: (body: {
    keep: number
    ids: number[]
    title: string
    trigger: string
    strategy: string
    reason: string
    model: string
  }) => request<ExperienceItem>('/api/experience/merge', { method: 'POST', headers: CSRF_HEADERS, body: JSON.stringify(body) }),
}

function skillUrl(source: string, name: string): string {
  return `/api/skills/${encodeURIComponent(source)}/${encodeURIComponent(name)}`
}
