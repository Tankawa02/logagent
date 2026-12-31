import { LOG_UPLOAD_MAX_BYTES } from './attachments'

export interface PickedFile {
  path: string
  file: File
}

export const SKILL_ARCHIVE_ACCEPT = '.zip,.skill,.tar,.tar.gz,.tgz,.tar.bz2,.tbz2,.tar.xz,.txz'

/** 不属于 skill 内容、又可能有上万个文件的目录；后端同样会跳过 */
const SKIPPED_DIRS = new Set(['.git', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'])

function isSkipped(path: string): boolean {
  return path.split('/').some((part) => SKIPPED_DIRS.has(part)) || path.endsWith('.DS_Store')
}

function isArchive(name: string): boolean {
  const lower = name.toLowerCase()
  return SKILL_ARCHIVE_ACCEPT.split(',').some((suffix) => lower.endsWith(suffix))
}

export function filesFromInput(list: FileList): PickedFile[] {
  return Array.from(list, (file) => ({ path: file.webkitRelativePath || file.name, file })).filter(({ path }) => !isSkipped(path))
}

async function readEntry(entry: FileSystemEntry): Promise<PickedFile[]> {
  const path = entry.fullPath.replace(/^\/+/, '')
  if (isSkipped(path)) return []
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
    return [{ path, file }]
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  const children: FileSystemEntry[] = []
  // readEntries 每次最多返回 100 项，要读到空为止
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (batch.length === 0) break
    children.push(...batch)
  }
  return (await Promise.all(children.map(readEntry))).flat()
}

export async function filesFromDrop(data: DataTransfer): Promise<PickedFile[]> {
  // DataTransfer 在第一次 await 之后就失效，必须先同步取出全部 entry
  const entries = Array.from(data.items, (item) => item.webkitGetAsEntry()).filter((entry) => entry !== null)
  return (await Promise.all(entries.map(readEntry))).flat()
}

/** 单个压缩包原样上传；文件夹打包成 zip，保留目录结构 */
export async function packSkill(picked: PickedFile[]): Promise<File> {
  if (picked.length === 0) throw new Error('没有可导入的文件')
  const tooLarge = `内容超过 ${LOG_UPLOAD_MAX_BYTES / (1024 * 1024)} MB 上限，请先移除数据文件或 node_modules`
  if (picked.reduce((sum, { file }) => sum + file.size, 0) > LOG_UPLOAD_MAX_BYTES) throw new Error(tooLarge)
  if (picked.length === 1 && isArchive(picked[0].file.name)) return picked[0].file
  if (!picked.some(({ path }) => path === 'SKILL.md' || path.endsWith('/SKILL.md'))) {
    throw new Error('没有找到 SKILL.md：请选择包含 SKILL.md 的 skill 文件夹')
  }
  const { zipSync } = await import('fflate')
  const contents = await Promise.all(picked.map(async ({ path, file }) => [path, new Uint8Array(await file.arrayBuffer())] as const))
  return new File([zipSync(Object.fromEntries(contents), { level: 1 })], 'skill.zip', { type: 'application/zip' })
}
