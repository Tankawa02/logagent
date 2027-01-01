/**
 * 生成随机 ID。`crypto.randomUUID()` 仅在安全上下文（HTTPS / localhost）可用，
 * 通过局域网 HTTP 访问 `log-agent serve --host 0.0.0.0` 时会退回 `getRandomValues`。
 */
export function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export function randomId(prefix: string, compact = false): string {
  const id = randomUuid()
  return `${prefix}-${compact ? id.replace(/-/g, '').slice(0, 16) : id}`
}
