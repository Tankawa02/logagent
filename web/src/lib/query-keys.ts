import type { QueryClient } from '@tanstack/react-query'
import { scopeKey, type Scope } from './api'

/** 跨功能共享后端状态时的统一缓存失效图，避免某处改动后其它页面看到陈旧数据 */

export function invalidateSettings(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ['meta'] })
  void client.invalidateQueries({ queryKey: ['models'] })
  void client.invalidateQueries({ queryKey: ['experience'] })
  void client.invalidateQueries({ queryKey: ['memory'] })
}

export function invalidateMcpServers(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ['mcp'] })
  void client.invalidateQueries({ queryKey: ['log-skills'] })
}

export function invalidateMcpSecrets(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ['mcp'] })
  void client.invalidateQueries({ queryKey: ['skill-setup'] })
}

export function invalidateSkills(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ['skills'] })
  void client.invalidateQueries({ queryKey: ['log-skills'] })
}

export function invalidateSessionSources(client: QueryClient, scope: Scope) {
  void client.invalidateQueries({ queryKey: [...scopeKey(scope), 'session'] })
  void client.invalidateQueries({ queryKey: [...scopeKey(scope), 'timeline'] })
  void client.invalidateQueries({ queryKey: ['sessions'] })
  if (scope.kind === 'owner') {
    void client.invalidateQueries({ queryKey: ['memory', 'session', scope.name] })
  }
}
