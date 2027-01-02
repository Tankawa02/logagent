// 与 src/log_agent/report.py（schema_version 2）和 web/app.py 返回结构一一对应

export type Assessment = 'finding' | 'clear' | 'unknown'
export type Confidence = 'high' | 'medium' | 'low'
export type EvidenceStatus = 'verified' | 'shifted' | 'mismatch' | 'unresolved'

export interface RepositorySnapshot {
  id: string
  key: string
  path: string
  project: string
  host: string
  method: 'git' | 'zip'
  version: string
  ref: string | null
  branch: string
  updated_at: number
  size: number
  sessions: number
  current: boolean
  active?: boolean
  session_titles?: string[]
}

export type RepositoryImport = Pick<RepositorySnapshot, 'path' | 'method'>

export interface Evidence {
  source: string
  line_start: number
  line_end: number
  excerpt: string
}

export interface Hypothesis {
  explanation: string
  confidence: Confidence
  reasoning: string
}

export interface Issue {
  title: string
  symptoms: string
  impact: string
  evidence: Evidence[]
  root_cause_hypotheses: Hypothesis[]
  open_questions: string[]
  recommendations: string[]
  reproduction_conditions: string[]
  verification_steps: string[]
}

export interface Analysis {
  assessment: Assessment
  confidence: Confidence
  conclusion: string
  impact: string
  next_steps: string[]
  issues: Issue[]
  open_questions: string[]
}

export interface EvidenceItem {
  issue: number
  index: number
  source: string
  line_start: number
  line_end: number
  status: EvidenceStatus
  note: string
  actual_start: number | null
  actual_end: number | null
}

export interface EvidenceCheck {
  status: 'verified' | 'incomplete' | 'mismatch' | 'failed' | 'unverifiable'
  total: number
  verified: number
  shifted: number
  mismatch: number
  unresolved: number
  items: EvidenceItem[]
  error?: string
}

export interface ToolCall {
  name: string
  args: Record<string, unknown>
  summary: string
  failed: boolean
  seconds: number
  subagent: string
  note: string
  /** 相对本轮开始的秒数；旧记录没有 */
  started?: number | null
  /** 本轮结束时仍在运行；seconds 只量到结束那一刻 */
  incomplete?: boolean
  /** 返回给模型的原文（截断到上限）；旧记录没有 */
  output?: string
  output_chars?: number | null
  call_id?: string
}

/** 截断存档的文本：chars 是原始长度，大于 text.length 表示被截断 */
export interface ClippedText {
  text: string
  chars: number
}

export interface ToolRequest {
  name: string
  args: Record<string, unknown>
  id: string
}

export interface TraceMessage extends ClippedText {
  role: 'system' | 'user' | 'assistant' | 'tool' | string
  name?: string
  tool_call_id?: string
  tool_requests?: ToolRequest[]
}

export interface LlmCall {
  started: number
  seconds: number
  first_token: number | null
  /** 流中途断开时为 null（用量未知） */
  input: number | null
  output: number | null
  tool_calls: number | null
  model: string
  finish_reason: string
  incomplete?: boolean
  reasoning_tokens?: number | null
  /** 以下为 trace 明细，旧记录没有 */
  input_messages?: TraceMessage[]
  input_full?: boolean
  input_count?: number
  output_text?: ClippedText
  reasoning?: ClippedText
  tool_requests?: ToolRequest[]
}

export interface TraceItem {
  session: string
  title: string
  turn: number
  question: string
  model: string
  status: 'ok' | 'error' | 'interrupted'
  error: string | null
  generated_at: string | null
  /** 旧版恢复的轮次没有保存耗时与用量，为 null */
  elapsed_seconds: number | null
  usage: { input: number; output: number; total: number; cache_read?: number } | null
  /** 本轮费用（美元）；价格未知或旧会话为 null */
  cost_usd?: number | null
  tool_count: number
  failed_tools: number
  incomplete_tools: number
  tool_seconds: number
  tools: Record<string, number>
  llm_calls: number | null
  budget_hit: boolean
  legacy: boolean
}

export interface TurnPayload {
  turn: number
  schema_version?: number
  analysis: Analysis | null
  structured_status: 'valid' | 'invalid' | 'missing' | 'not_applicable'
  evidence_check: EvidenceCheck | null
  generated_at: string | null
  question: string
  logs: string[]
  code: string[]
  settings: Record<string, unknown>
  model: string
  status: 'ok' | 'error' | 'interrupted'
  error: string | null
  summary: string | null
  confidence: string | null
  budget_hit?: boolean
  elapsed_seconds: number
  usage: Usage
  tool_calls: ToolCall[]
  llm_calls?: LlmCall[]
  report: string
  provenance?: string
  /** inline：模型在正文末尾写的附录；extracted：正文写完后单独抽取 */
  structured_source?: 'inline' | 'extracted' | null
  evidence_repair?: EvidenceRepair | null
  cost?: TurnCost | null
  similar_cases?: SimilarCase[]
  /** 收尾模型预测的追问；旧会话、终端里跑的轮次和生成失败时为空或缺失 */
  follow_ups?: string[]
}

export interface Usage {
  input?: number
  output?: number
  total?: number
  cache_read?: number
  cache_write?: number
  reasoning?: number
}

export interface TurnCost {
  usd: number | null
  complete: boolean
  unpriced_tokens?: number
  sources?: string[]
}

export interface EvidenceRepair {
  adopted: boolean
  shifted_fixed?: number
  relocated?: number
  model_fixed?: number
  dropped?: number
  error?: string
}

export interface SimilarCase {
  session: string
  turn: number
  title: string
  conclusion: string
  confidence: string
  created_at: string
  matched: string[]
  correction: string
  confirmed: boolean
  same_project: boolean
}

export type FeedbackRating = 'up' | 'down' | 'wrong'

export interface TurnFeedback {
  rating: FeedbackRating
  comment: string
  created_at: string
}

export interface TurnBrief {
  /** 本人视图才有：这一轮的回答反馈 */
  feedback?: TurnFeedback | null
  turn: number
  question: string
  generated_at: string | null
  status: string | null
  summary: string | null
  assessment: Assessment | null
  confidence: Confidence | null
  evidence_status: EvidenceCheck['status'] | null
  issues: number
  /** 网页对话里随问题上传的附件：只存文件名、类型和大小 */
  attachments?: AttachmentMeta[]
}

export interface AttachmentMeta {
  name: string
  kind: 'image' | 'text'
  size: number
  truncated?: boolean
}

export interface SourceRef {
  path: string
  name: string
  exists?: boolean
}

export interface SessionSummary {
  name: string
  /** analyze 单次分析存档 / chat 多轮对话 */
  origin: 'analyze' | 'chat'
  title: string
  logs: SourceRef[]
  code: SourceRef[]
  model: string
  turns: number
  total_tokens: number
  created_at: string
  updated_at: string
  settings: Record<string, unknown>
  /** 只在会话列表里返回 */
  pinned?: boolean
  /** 只在会话列表里返回：已记录的费用合计（美元），没有任何一轮能计价时为 null */
  cost_usd?: number | null
  /** 来源 / 范围在会话中途改过、还没在下一次提问里告知模型 */
  pending_change?: boolean
  last?: TurnBrief | null
}

export interface SessionDetail extends SessionSummary {
  read_only: boolean
  turn_list: TurnBrief[]
}

export interface Meta {
  version: string
  authenticated: boolean
  can_chat: boolean
  share_base: string
  loopback: boolean
  db: string | null
  default_model: string | null
}

export type SettingKey =
  | 'model'
  | 'subagent_model'
  | 'post_model'
  | 'fallback_models'
  | 'base_url'
  | 'google_base_url'
  | 'timeout'
  | 'max_retries'
  | 'timezone'
  | 'memory'
  | 'experience_reflection'
export type SettingSource = 'default' | 'user' | 'user_section' | 'project' | 'env' | 'cli'
export type SettingValue = string | number | boolean | null

export interface SettingField {
  /** 用户级 config.toml 顶层的值；网页保存的就是它 */
  value: SettingValue
  effective: SettingValue
  default: SettingValue
  source: SettingSource
  origin: string | null
  locked: boolean
  env: string | null
}

export interface ApiKeyInfo {
  set: boolean
  masked: string | null
  source: 'env' | 'file' | null
  locked: boolean
  saved: boolean
  env?: string | null
}

export interface Settings {
  config_path: string
  credentials_path: string
  project_config: string | null
  read_only: boolean
  can_chat: boolean
  api_key: ApiKeyInfo
  google_api_key: ApiKeyInfo
  fields: Record<SettingKey, SettingField>
}

export interface SettingsUpdate {
  values: Partial<Record<SettingKey, SettingValue>>
  api_key?: string
  clear_api_key?: boolean
  google_api_key?: string
  clear_google_api_key?: boolean
}

export interface ConnectionTestResult {
  ok: boolean
  message: string
  latency: number
  served_model?: string
  model: string
  endpoint: string
}

export interface FsEntry {
  name: string
  path: string
  kind: 'dir' | 'file'
  size: number | null
  mtime: number
}

export interface FsListing {
  path: string
  parent: string | null
  sep: string
  /** 服务端已应用的筛选词（小写） */
  query?: string
  entries: FsEntry[]
  /** 筛选后的条目总数，可能大于 entries.length */
  total?: number
  truncated: boolean
}

/** 服务端正在跑（或刚跑完）的一轮，和浏览器连接无关 */
export interface LiveRun {
  active: boolean
  question?: string
  attachments?: AttachmentMeta[]
  run_id?: string
  /** 这一轮存档后的轮次号；会话历史里已有它就说明已经存档，不用再接 */
  turn?: number | null
  saved_turn?: number | null
  started?: number
  finished_at?: number | null
}

export interface FsGlob {
  files: string[]
  dir: string
  truncated: boolean
}

export interface Place {
  label: string
  path: string
  kind: 'home' | 'cwd' | 'recent-log' | 'recent-code' | 'drive' | 'root'
}

export interface ModelList {
  default: string
  models: string[]
}

export type TaskMode = 'diagnose' | 'code' | 'impact'

export interface Project {
  id: string
  name: string
  code: string[]
  logs: string[]
  mcp: string[]
  log_skills: string[]
}

export interface GitRevisions {
  current?: string
  snapshot_id?: string | null
  refs: string[]
  commits: string[]
  truncated: boolean
}

export interface ComparisonInput {
  base: string
  head: string
  merge_base: boolean
}

export interface Comparison extends ComparisonInput {
  current?: string
  base_sha: string
  head_sha: string
  original_base_sha: string
  commits: number
  files: number
  additions: number
  deletions: number
}

export interface CreateSessionBody extends Partial<ComparisonInput> {
  project_id?: string
  expected_base_sha?: string
  expected_head_sha?: string
  mode?: TaskMode
  logs?: string[]
  code: string[]
  mcp?: string[]
  log_skills?: string[]
  model?: string
  since?: string
  until?: string
  timezone?: string
  baseline?: string
  encoding?: string
}

export interface SessionSourcesBody {
  logs?: string[]
  code: string[]
  mcp?: string[]
  log_skills?: string[]
  since?: string
  until?: string
  baseline?: string
}

export interface LineRef {
  source: string
  line: number
}

export interface Bucket {
  index: number
  start: string
  end: string
  start_ts: number
  total: number
  warn: number
  error: number
  first: LineRef[]
  first_error: LineRef[]
  top: { signature: string; count: number; source: string; line: number }[]
  spike?: boolean
}

export interface Timeline {
  timezone: string
  time_only: boolean
  bucket_seconds: number
  start?: string
  end?: string
  buckets: Bucket[]
  spikes: number[]
  threshold: number
  totals: { events: number; warn: number; error: number }
  files: { source: string; name: string; events?: number; first?: string | null; last?: string | null; error?: string }[]
}

export interface SourceContext {
  revision?: string
  kind: 'log' | 'code'
  source: string
  name: string
  path: string
  line_start: number
  line_end: number
  first: number
  last: number
  total_lines: number | null
  has_more: boolean
  lines: { n: number; text: string }[]
}

export interface Share {
  id: string
  name: string
  hint: string
  created_at: string
  expires_at: string | null
  url?: string
  token?: string
}

/** 右侧原文面板要打开的位置 */
export interface SourceTarget {
  source: string
  start: number
  end: number
  /** 来自哪条证据（issue-index），用于高亮左侧卡片 */
  evidenceKey?: string
  /** 外部 MCP 证据摘录（分享视图或无 tool output 时兜底展示） */
  excerpt?: string
}

export interface SkillSummary {
  name: string
  description: string
  /** 非空时 deepagents 会跳过这本手册 */
  problems: string[]
  /** 被更高优先级来源里的同名 skill 覆盖时，为那个来源的名称 */
  shadowed_by: string | null
  files: number
  updated_at: string | null
  /** 符号链接的 skill：只能查看，需在链接目标处编辑 */
  readonly: boolean
}

/** 可以选作日志来源的 skill */
export interface LogSkill {
  name: string
  description: string
  source_label: string
  scripts: string[]
  /** 名称和描述看起来是用来查日志的（或 frontmatter 里声明了 log-source: true） */
  log_query: boolean
  /** 自带查询脚本，不依赖日志文件和 MCP 就能查 */
  runnable: boolean
  mentions_mcp: boolean
  /** 手册里用到的、已经配置好的 MCP 服务 */
  mcp: string[]
}

export interface SkillSource {
  key: string
  label: string
  hint: string
  directory: string
  exists: boolean
  skills: SkillSummary[]
}

export interface SkillMissingEnv {
  name: string
  /** 脚本里没有给默认值 */
  required: boolean
  secret: boolean
}

/** skill 自带脚本的运行条件 */
export interface SkillSetupStatus {
  /** requirements.txt / pyproject.toml 里声明的依赖 */
  declared: string[]
  /** 按脚本里的 import 推断、点安装时会装的包 */
  packages: string[]
  /** package 为 null：无法确定 PyPI 包名，不会自动安装 */
  missing_modules: { module: string; package: string | null }[]
  can_install: boolean
  missing_env: SkillMissingEnv[]
}

export interface SkillDetail {
  source: string
  source_label: string
  name: string
  path: string
  content: string
  problems: string[]
  files: string[]
  updated_at: string | null
  readonly: boolean
}

export type MemoryKind = 'preference' | 'term' | 'fact'

export interface MemoryItem {
  id: number
  kind: MemoryKind
  kind_label: string
  project: string | null
  scope_label: string
  text: string
  origin: string
  created_at: string
  updated_at: string
}

export interface MemoryCandidate {
  id: number
  kind: MemoryKind
  kind_label: string
  project: string | null
  scope_label: string
  text: string
  signal: string
  reason: string
  occurrences: number
  first_seen: string
  last_seen: string
}

export interface MemoryIndex {
  path: string
  kinds: { key: MemoryKind; label: string }[]
  projects: { key: string; label: string }[]
  memories: MemoryItem[]
  pending: MemoryCandidate[]
}

/** 对话页：本会话每轮带上的记忆（全局 + 本项目），以及本会话里提出、等确认的候选 */
export interface SessionMemory {
  mode: 'suggest' | 'explicit' | 'off'
  project: string | null
  project_label: string
  available: boolean
  /** 每轮实际注入提示词的记忆 */
  memories: MemoryItem[]
  /** 超出提示词篇幅预算、本轮没有带上的记忆 */
  skipped: MemoryItem[]
  pending: MemoryCandidate[]
}

/** 发现相似记忆时不保存，返回相似项让用户选择新增还是替换 */
export type MemorySaveResult = { saved: true; updated?: boolean; memory: MemoryItem } | { saved: false; similar: MemoryItem[] }

export type ExperienceStatus = 'candidate' | 'active' | 'retired' | 'promoted'

export interface ExperienceItem {
  id: number
  project: string | null
  scope: string
  title: string
  trigger: string
  strategy: string
  status: ExperienceStatus
  helpful: number
  harmful: number
  origin: 'eval' | 'online' | 'manual'
  batch: string
  sources: string[]
  created_at: string
  updated_at: string
  promotable: boolean
}

export interface ExperienceStep {
  name: string
  args: string
  failed: boolean
  subagent: boolean
}

export interface ExperienceTurnContext {
  question?: string
  assessment?: string
  confidence?: string
  conclusion?: string
  issues?: string[]
  evidence?: { total: number; verified: number; shifted: number; mismatch: number; unresolved: number }
  step_count?: number
  steps?: ExperienceStep[]
  budget_hit?: boolean
  truth?: {
    assessment: string
    root_cause: string[]
    keywords: string[]
    score: number | null
    assessment_ok: boolean | null
    root_cause_hit: boolean | null
    evidence_rate: number | null
  } | null
}

export interface ExperienceDraftOut {
  title: string
  trigger: string
  strategy: string
  scope: 'global' | 'project'
}

export interface ExperienceRun {
  id: number
  origin: 'eval' | 'online'
  source: string
  project: string | null
  link: { session?: string; turn?: number; case?: string; batch?: string } | null
  context: ExperienceTurnContext
  outcome: string
  injected: { id: number; title: string }[]
  route: string
  reflection: { votes?: { id: number; verdict: 'helpful' | 'harmful' | 'unused' }[]; new?: ExperienceDraftOut[] }
  summary: { added?: number[]; merged?: number[]; confirmed?: number[]; rejected?: string[]; retired?: number[] }
  model: string
  created_at: string
}

export interface GateGroup {
  before: number | null
  after: number | null
}

export type ExperienceEvent = {
  id: number
  run_id: number | null
  created_at: string
} & (
  | { kind: 'created'; detail: { origin: string; source: string; status: string; batch: string; scope?: string } }
  | { kind: 'merged'; detail: { origin: string; source: string; counted_helpful: boolean; draft: Omit<ExperienceDraftOut, 'scope'> } }
  | { kind: 'confirmed'; detail: { origin: string; source: string; counted_helpful: boolean } }
  | { kind: 'helpful' | 'harmful'; detail: { source: string } }
  | { kind: 'status'; detail: { from: ExperienceStatus; to: ExperienceStatus; by: string; into?: number } }
  | {
      kind: 'consolidated'
      detail: {
        before: { title: string; trigger: string; strategy: string; status: ExperienceStatus; helpful: number; harmful: number }
        absorbed: {
          id: number
          title: string
          trigger: string
          strategy: string
          status: ExperienceStatus
          helpful: number
          harmful: number
        }[]
        reason: string
        model: string
      }
    }
  | {
      kind: 'gate'
      detail: {
        batch: string
        accepted: boolean
        dry_run: boolean
        tolerance: number
        model?: string
        groups: { train: GateGroup; holdout: GateGroup; all: GateGroup }
        cases: { case: string; split: 'train' | 'holdout'; before: number | null; after: number | null }[]
        candidates: number[]
      }
    }
  | { kind: 'edited'; detail: { before: { title: string; trigger: string; strategy: string } } }
)

export interface ConsolidationProposal {
  keep: number
  ids: number[]
  title: string
  trigger: string
  strategy: string
  reason: string
  shared_step: string
  status: 'candidate' | 'active'
  members: ExperienceItem[]
}

export interface ConsolidationResult {
  project: string | null
  scanned: number
  proposals: ConsolidationProposal[]
  rejected: string[]
  model: string
}

export interface ExperienceHistory {
  entry: ExperienceItem
  events: ExperienceEvent[]
  runs: ExperienceRun[]
}

export interface ExperienceIndex {
  path: string
  enabled: boolean
  reflection: boolean
  statuses: { key: ExperienceStatus; label: string }[]
  origins: { key: string; label: string }[]
  projects: { key: string; label: string }[]
  entries: ExperienceItem[]
}

export interface UploadResult {
  archive: boolean
  name: string
  files: string[]
  extracted: number
  skipped_binary: number
  skipped_empty: number
  skipped_links: number
  total_bytes: number
}

export interface SessionUploadResult {
  upload: UploadResult
  added: number
  session: SessionSummary
}

export type McpTransport = 'stdio' | 'http' | 'sse'

export interface McpServer {
  name: string
  transport: McpTransport
  enabled: boolean
  read_only: boolean
  strict_read_only: boolean
  command: string | null
  args: string[]
  cwd: string | null
  env: Record<string, string>
  masked_env: Record<string, string>
  url: string | null
  url_redacted: boolean
  headers: Record<string, string>
  masked_headers: Record<string, string>
  allow_tools: string[]
  deny_tools: string[]
  timeout: number | null
  connect_timeout: number | null
  max_output_chars: number | null
  description: string
  target_preview: string
  source: 'user' | 'project' | 'user_overridden'
  editable: boolean
  overridden_by_project: boolean
  default_active: boolean
}

export interface McpSecretItem {
  name: string
  masked: string
  overridden_by_env: boolean
}

export interface McpDefaults {
  default_timeout: number
  connect_timeout: number
  max_output_chars: number
  default_servers: string[] | null
  user_default_timeout: number | null
  user_connect_timeout: number | null
  user_max_output_chars: number | null
}

export interface McpConfigResponse {
  config_path: string
  credentials_path: string
  project_config: string | null
  defaults: McpDefaults
  servers: McpServer[]
  secrets: McpSecretItem[]
}

export interface McpServerPayload {
  transport: McpTransport
  enabled: boolean
  read_only: boolean
  strict_read_only: boolean
  command?: string | null
  args?: string[]
  cwd?: string | null
  env?: Record<string, string>
  url?: string | null
  headers?: Record<string, string>
  allow_tools?: string[]
  deny_tools?: string[]
  timeout?: number | null
  connect_timeout?: number | null
  max_output_chars?: number | null
  description?: string
  preserve_env?: string[]
  preserve_headers?: string[]
  preserve_url?: boolean
}

export interface McpTestTool {
  exposed_name: string
  raw_name: string
  description: string
  reason: string
}

export interface McpTestFilteredTool {
  raw_name: string
  reason: string
  description: string
}

export interface McpTestResource {
  uri: string
  name: string
  description: string
  mime_type: string
}

export interface McpTestResult {
  ok: boolean
  name: string
  transport: string
  target: string
  latency_s: number
  server_info: string
  error: string
  tools: McpTestTool[]
  filtered_tools: McpTestFilteredTool[]
  resources_count: number
  resource_templates_count: number
  resources: McpTestResource[]
}
