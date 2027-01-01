import type { Assessment, Confidence, EvidenceCheck, EvidenceStatus } from './types'

/** 与 report.visible_report 一致：隐藏机器可读附录（包括还在流式输出中的半个围栏） */
const REPORT_FENCE = '```log-agent-report'

export function visibleReport(text: string): string {
  const match = /^```log-agent-report\s*$/m.exec(text)
  if (match) return text.slice(0, match.index).trimEnd()
  // 逐字输出时围栏行还没打完（如 "```log-ag"）：先藏起来，免得一闪而过一个空代码块
  const lastBreak = text.lastIndexOf('\n')
  const tail = text.slice(lastBreak + 1)
  if (tail.startsWith('`') && REPORT_FENCE.startsWith(tail.trimEnd())) return text.slice(0, Math.max(lastBreak, 0)).trimEnd()
  return text
}

/**
 * 时间线返回的是带偏移的 ISO 字符串（按会话时区）。直接截取文本显示，
 * 不经过浏览器时区换算，保证和日志原文里的时间对得上。
 */
export function stampParts(iso: string): { date: string; time: string } {
  const [date, rest = ''] = iso.split('T')
  return { date, time: rest.slice(0, 8) }
}

export function formatRange(start: string, end: string, timeOnly: boolean): string {
  const a = stampParts(start)
  const b = stampParts(end)
  const head = timeOnly ? a.time : `${a.date} ${a.time}`
  return a.date === b.date || timeOnly ? `${head} ~ ${b.time}` : `${head} ~ ${b.date} ${b.time}`
}

/** 图表里用的短时刻：格子不短于 1 分钟时省掉秒，跨天时带上月-日 */
export function shortStamp(iso: string, bucketSeconds: number, withDate: boolean): string {
  const { date, time } = stampParts(iso)
  const clock = bucketSeconds >= 60 ? time.slice(0, 5) : time
  return withDate ? `${date.slice(5)} ${clock}` : clock
}

export function shortRange(start: string, end: string, bucketSeconds: number, withDate: boolean): string {
  const sameDay = stampParts(start).date === stampParts(end).date
  return `${shortStamp(start, bucketSeconds, withDate)} ~ ${shortStamp(end, bucketSeconds, withDate && !sameDay)}`
}

export function formatWidth(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${seconds / 60} 分钟`
  if (seconds < 86400) return `${seconds / 3600} 小时`
  return `${seconds / 86400} 天`
}

export function formatDuration(seconds: number): string {
  if (!seconds) return '0s'
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  return `${m}m${total % 60}s`
}

export function formatTokens(value: number | undefined | null): string {
  const n = Math.round(value ?? 0)
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** 金额（美元）：不足 1 美元保留 4 位，便于看出单轮几分钱的差别；未知时显示破折号 */
export function formatUsd(value: number | undefined | null): string {
  if (value == null) return '—'
  return value < 1 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`
}

/** 输入 tokens 里命中缓存的比例；没有输入或没有缓存统计时为 null */
export function cacheHitRate(usage: { input?: number; cache_read?: number } | null | undefined): number | null {
  if (!usage?.input || usage.cache_read == null) return null
  return usage.cache_read / usage.input
}

/** 去掉 provider 前缀，列表里更紧凑 */
export function shortModel(model: string): string {
  return model.replace(/^[a-z_-]+:/i, '')
}

export const TURN_STATUS: Record<string, { label: string; tone: Tone }> = {
  ok: { label: '完成', tone: 'green' },
  error: { label: '出错', tone: 'red' },
  interrupted: { label: '已中断', tone: 'amber' },
}

const TZ_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i

/** 解析后端返回的时间戳（兼容带时区偏移的 ISO 与无时区的 YYYY-MM-DD HH:MM:SS，后者按浏览器本地时间处理） */
export function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T')
  const ms = Date.parse(normalized)
  return Number.isNaN(ms) ? null : new Date(ms)
}

export function formatGenerated(value: string | null | undefined): string {
  if (!value) return '时间未知'
  const trimmed = value.trim()
  if (TZ_SUFFIX.test(trimmed)) {
    const d = parseTimestamp(trimmed)
    if (d) {
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }
  }
  return trimmed.replace('T', ' ').replace(/(\.\d+)?([+-]\d{2}:?\d{2}|Z)$/i, '')
}

function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 列表里的「今天 14:28 / 昨天 18:40 / 10月9日 16:22」，跨年再带上年份 */
export function formatDayTime(value: string | null | undefined, now: number = Date.now()): string {
  const at = parseTimestamp(value)?.getTime() ?? NaN
  if (Number.isNaN(at)) return formatGenerated(value)
  const d = new Date(at)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000)
  if (days === 0) return `今天 ${hm}`
  if (days === 1) return `昨天 ${hm}`
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === new Date(now).getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md}`
}

export function isToday(value: string | null | undefined, now: number = Date.now()): boolean {
  const at = parseTimestamp(value)?.getTime() ?? NaN
  return !Number.isNaN(at) && startOfDay(at) === startOfDay(now)
}

/** 侧边栏里的「刚刚 / 5 分钟前 / 3 小时前 / 2 天前」，超过一周显示月-日 */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const at = parseTimestamp(iso)?.getTime() ?? NaN
  if (Number.isNaN(at)) return ''
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`
  const d = new Date(at)
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/** 一组路径的短名：默认只显示文件名，重名的往前多带几级目录，直到能区分开 */
export function distinctNames(paths: string[]): string[] {
  const parts = paths.map((path) => path.split(/[\\/]/).filter(Boolean))
  const tail = (i: number, depth: number) => parts[i].slice(-depth).join('/') || paths[i]
  return paths.map((path, i) => {
    for (let depth = 1; depth < parts[i].length; depth++) {
      const name = tail(i, depth)
      if (!paths.some((other, j) => other !== path && tail(j, depth) === name)) return name
    }
    return path
  })
}

export const ASSESSMENT: Record<Assessment, { label: string; tone: Tone }> = {
  finding: { label: '发现问题', tone: 'red' },
  clear: { label: '未发现问题', tone: 'green' },
  unknown: { label: '无法判定', tone: 'gray' },
}

export const CONFIDENCE: Record<Confidence, string> = { high: '高', medium: '中', low: '低' }

export const EVIDENCE: Record<EvidenceStatus, { label: string; tone: Tone; mark: string }> = {
  verified: { label: '已核对原文', tone: 'green', mark: '✓' },
  shifted: { label: '行号偏移', tone: 'amber', mark: '△' },
  mismatch: { label: '与原文不符', tone: 'red', mark: '✗' },
  unresolved: { label: '无法核对', tone: 'gray', mark: '?' },
}

export const CHECK_STATUS: Record<EvidenceCheck['status'], { label: string; tone: Tone }> = {
  verified: { label: '证据全部核对通过', tone: 'green' },
  incomplete: { label: '部分证据无法核对', tone: 'amber' },
  mismatch: { label: '有证据与原文不符', tone: 'amber' },
  failed: { label: '证据均与原文不符', tone: 'amber' },
  unverifiable: { label: '证据无法核对', tone: 'gray' },
}

/** 把路径拆成目录和文件名：长路径展示时文件名完整保留，目录部分可以截断或弱化 */
export function splitPath(path: string): { dir: string; name: string } {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut < 0 ? { dir: '', name: path } : { dir: path.slice(0, cut + 1), name: path.slice(cut + 1) }
}

export type Tone = 'red' | 'amber' | 'green' | 'gray' | 'blue'

export const TONE_CLASS: Record<Tone, string> = {
  // 红色只留给「确认故障 / 出错」；证据层面的问题用琥珀色
  red: 'bg-red-50 text-red-700 ring-red-200 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/30',
  amber: 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30',
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30',
  gray: 'bg-muted text-muted-foreground ring-border',
  blue: 'bg-brand-soft text-brand-strong ring-brand-200 dark:ring-brand-800',
}

/** 报告里反引号包着的 `文件:行号` / `文件:起-止`，与 citations._CITATION 相同的写法 */
export const CITATION = /^([^`\s:]+):(\d+)(?:\s*[-–~]\s*(\d+))?$/

const MCP_SOURCE_RE = /^(?:mcp:\/\/([^/?#\s:]+)(?:\/([^?#\s:]+))?|mcp:([^/?#\s:]+)(?:[:/]([^?#\s:]+))?|mcp__([^_\s][^:\s]*?)__([^:\s]+))$/i

/** 识别 `mcp://<server>/<tool>` / `mcp:<server>/<tool>` / `mcp__<server>__<tool>` */
export function parseMcpSource(source: string): { server: string; tool: string } | null {
  const cleaned = source
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/:\d+(?:\s*[-–~]\s*\d+)?$/, '')
  const match = MCP_SOURCE_RE.exec(cleaned)
  if (!match) return null
  const server = (match[1] || match[3] || match[5] || '').trim()
  const tool = (match[2] || match[4] || match[6] || '').trim()
  return server ? { server, tool } : null
}

/** 解析代理内工具名 `mcp__<server>__<tool>` */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const sep = rest.indexOf('__')
  if (sep <= 0 || sep + 2 >= rest.length) return null
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

/** 从会话 settings 读取已挂载的 MCP 服务列表 */
export function sessionMcpServers(settings: Record<string, unknown> | undefined): string[] {
  return stringList(settings?.mcp)
}

/** 从会话 settings 读取用来查日志的 skill */
export function sessionLogSkills(settings: Record<string, unknown> | undefined): string[] {
  return stringList(settings?.log_skills)
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []
}
