import { afterEach, describe, expect, it, vi } from 'vitest'
import { isArchiveOrGzip, shouldUploadAsSessionLog } from './attachments'
import {
  distinctNames,
  formatBytes,
  formatDuration,
  formatGenerated,
  formatTokens,
  parseMcpSource,
  parseMcpToolName,
  parseTimestamp,
  sessionMcpServers,
  shortRange,
  shortStamp,
  visibleReport,
} from './format'
import { randomId, randomUuid } from './id'
import { discardPendingQuestion, holdPendingQuestion, setPendingQuestion, takePendingQuestion } from './pending'
import { validateWorkspaceSearch } from './workspace-search'

describe('validateWorkspaceSearch', () => {
  it('keeps valid params and drops malformed ones', () => {
    expect(validateWorkspaceSearch({ turn: '3', srcTurn: '3', src: 'log/0', start: 10, end: '12', ev: 'e1', panel: 'source' })).toEqual({
      turn: 3,
      srcTurn: 3,
      src: 'log/0',
      start: 10,
      end: 12,
      ev: 'e1',
      panel: 'source',
    })
    expect(validateWorkspaceSearch({ turn: '-1', start: '1.5', src: '', panel: 'admin' })).toEqual({
      turn: undefined,
      src: undefined,
      start: undefined,
      end: undefined,
      ev: undefined,
      panel: undefined,
    })
  })
})

describe('visibleReport', () => {
  it('hides the structured report block appended to the answer', () => {
    expect(visibleReport('结论\n\n```log-agent-report\n{"a":1}\n```')).toBe('结论')
    expect(visibleReport('普通回答')).toBe('普通回答')
  })
})

describe('pending question handoff', () => {
  afterEach(() => {
    vi.useRealTimers()
    discardPendingQuestion('s')
  })

  it('is taken exactly once', () => {
    setPendingQuestion('s', 'why?')
    expect(takePendingQuestion('s')).toBe('why?')
    expect(takePendingQuestion('s')).toBeUndefined()
  })

  it('survives a StrictMode remount but is dropped when the page really unmounts', () => {
    vi.useFakeTimers()
    setPendingQuestion('s', 'why?')
    const release = holdPendingQuestion('s')
    release()
    holdPendingQuestion('s')
    vi.runAllTimers()
    expect(takePendingQuestion('s')).toBe('why?')

    setPendingQuestion('s', 'again')
    holdPendingQuestion('s')()
    vi.runAllTimers()
    expect(takePendingQuestion('s')).toBeUndefined()
  })
})

describe('attachment upload classification', () => {
  it('routes archives, gzip, and large logs to session upload instead of inline prompt', () => {
    expect(isArchiveOrGzip('logs.zip')).toBe(true)
    expect(isArchiveOrGzip('bundle.TAR.GZ')).toBe(true)
    expect(isArchiveOrGzip('app.log.gz')).toBe(true)
    expect(isArchiveOrGzip('app.log')).toBe(false)

    expect(shouldUploadAsSessionLog(new File(['zip'], 'logs.zip', { type: 'application/zip' }))).toBe(true)
    expect(shouldUploadAsSessionLog(new File(['gz'], 'app.log.gz', { type: 'application/gzip' }))).toBe(true)
    expect(shouldUploadAsSessionLog(new File(['hello'], 'small.log', { type: 'text/plain' }))).toBe(false)
    expect(shouldUploadAsSessionLog(new File(['img'], 'screen.png', { type: 'image/png' }))).toBe(false)
    const big = new File(['x'], 'huge.log', { type: 'text/plain' })
    Object.defineProperty(big, 'size', { value: 3 * 1024 * 1024 })
    expect(shouldUploadAsSessionLog(big)).toBe(true)
  })
})

describe('MCP formatting helpers', () => {
  it('parses MCP evidence sources and exposed tool names', () => {
    expect(parseMcpSource('mcp://logs/query_logs')).toEqual({ server: 'logs', tool: 'query_logs' })
    expect(parseMcpSource('mcp:metrics/get_p99:1')).toEqual({ server: 'metrics', tool: 'get_p99' })
    expect(parseMcpSource('mcp__logs__query_logs')).toEqual({ server: 'logs', tool: 'query_logs' })
    expect(parseMcpSource('app.log')).toBeNull()

    expect(parseMcpToolName('mcp__logs__query_logs')).toEqual({ server: 'logs', tool: 'query_logs' })
    expect(parseMcpToolName('search_logs')).toBeNull()

    expect(sessionMcpServers({ mcp: ['logs', 'metrics'] })).toEqual(['logs', 'metrics'])
    expect(sessionMcpServers({})).toEqual([])
  })
})

describe('timestamp helpers', () => {
  it('converts timezone-aware ISO timestamps into browser local time consistently', () => {
    const iso = '2026-12-01T03:11:35+00:00'
    const d = new Date(Date.parse(iso))
    const pad = (n: number) => String(n).padStart(2, '0')
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    expect(formatGenerated(iso)).toBe(expected)
    expect(formatGenerated('2026-12-01 11:11:35')).toBe('2026-12-01 11:11:35')
    expect(formatGenerated(null)).toBe('时间未知')
    expect(parseTimestamp('2026-12-01 11:11:35')?.getDate()).toBe(1)
  })
})

describe('distinctNames', () => {
  it('shows only the file name unless names collide', () => {
    expect(distinctNames(['/var/log/a.log', '/var/log/b.log'])).toEqual(['a.log', 'b.log'])
    expect(distinctNames(['/srv/order/code', '/srv/sms/code', '/srv/repo'])).toEqual(['order/code', 'sms/code', 'repo'])
  })

  it('keeps adding parents until paths differ, including Windows paths', () => {
    expect(distinctNames(['/a/x/logs/app.log', '/a/y/logs/app.log'])).toEqual(['x/logs/app.log', 'y/logs/app.log'])
    expect(distinctNames(['C:\\one\\app.log', 'C:\\two\\app.log'])).toEqual(['one/app.log', 'two/app.log'])
  })
})

describe('shortStamp / shortRange', () => {
  it('drops seconds for minute-or-longer buckets and adds the date only when asked', () => {
    expect(shortStamp('2026-06-09T14:08:00', 120, false)).toBe('14:08')
    expect(shortStamp('2026-06-09T14:08:05', 5, false)).toBe('14:08:05')
    expect(shortRange('2026-06-11T16:00:00', '2026-06-11T18:00:00', 7200, true)).toBe('06-11 16:00 ~ 18:00')
    expect(shortRange('2026-06-11T23:00:00', '2026-06-12T01:00:00', 7200, true)).toBe('06-11 23:00 ~ 06-12 01:00')
  })
})

describe('formatTokens / formatDuration / formatBytes', () => {
  it('rounds edge values cleanly without producing 1m60s or fractional tokens', () => {
    expect(formatTokens(12.4)).toBe('12')
    expect(formatTokens(999.6)).toBe('1.0k')
    expect(formatDuration(59.96)).toBe('1m0s')
    expect(formatDuration(119.96)).toBe('2m0s')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB')
  })
})

describe('randomUuid / randomId', () => {
  it('falls back cleanly when crypto.randomUUID is unavailable (e.g. LAN HTTP)', () => {
    const original = globalThis.crypto
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues: (arr: Uint8Array) => original.getRandomValues(arr) },
    })
    try {
      const uuid = randomUuid()
      expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(randomId('img', true)).toMatch(/^img-[0-9a-f]{16}$/)
      expect(randomId('msg')).toMatch(/^msg-[0-9a-f-]{36}$/)
    } finally {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: original })
    }
  })
})
