import type { RepositorySnapshot } from './types'

export function refLabel(item: RepositorySnapshot) {
  return item.ref || item.branch || (item.host ? '默认分支' : '分支未知')
}

export function snapshotLabel(item: RepositorySnapshot) {
  return item.project + ' · ' + refLabel(item) + ' · ' + item.version.slice(0, 8)
}

export function hasEmbeddedCredentials(url: string) {
  return url.includes('?') || /:\/\/[^/]*@/.test(url.replace(/^ssh:\/\/git@/i, 'ssh://'))
}

/** 同仓库切换版本时保持来源顺序，其他项目和本地目录原样保留。 */
export function selectSnapshot(paths: string[], item: RepositorySnapshot, group: RepositorySnapshot[]): string[] {
  const previous = new Set(group.map((entry) => entry.path))
  const next = paths.map((path) => (previous.has(path) ? item.path : path))
  return [...new Set([...next, item.path])]
}

export function matchesSnapshotPath(path: string, snapshotPath: string): boolean {
  return path === snapshotPath || path.startsWith(snapshotPath + '/') || path.startsWith(snapshotPath + '\\')
}

export function stripSnapshotPaths(paths: string[], snapshots: RepositorySnapshot[]): string[] {
  return paths.filter((path) => !snapshots.some((snap) => matchesSnapshotPath(path, snap.path)))
}

export function formatSessionTitles(item: RepositorySnapshot): string {
  const titles = item.session_titles ?? []
  if (!titles.length) return ''
  const preview = titles
    .slice(0, 3)
    .map((t) => `「${t}」`)
    .join('、')
  return item.sessions > titles.slice(0, 3).length ? `（${preview} 等）` : `（${preview}）`
}
