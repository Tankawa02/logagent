import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FileArchive, FolderOpen, FolderInput } from 'lucide-react'
import { useRef, useState, type DragEvent } from 'react'
import { api, ApiError } from '../lib/api'
import { filesFromDrop, filesFromInput, packSkill, SKILL_ARCHIVE_ACCEPT, type PickedFile } from '../lib/skill-import'
import type { SkillSource } from '../lib/types'
import { useConfirm, useToast } from './Feedback'
import { Select } from './Select'
import { Button, Card, CardHeader, ErrorBox, Spinner } from './ui'

export function ImportSkill({
  sources,
  onImported,
  onCancel,
}: {
  /** 按优先级从高到低 */
  sources: SkillSource[]
  onImported: (source: string, name: string) => void
  onCancel: () => void
}) {
  const client = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const folderInput = useRef<HTMLInputElement>(null)
  const archiveInput = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState(sources.some((s) => s.key === 'user') ? 'user' : (sources[0]?.key ?? 'user'))
  const [dragging, setDragging] = useState(false)
  const target = sources.find((s) => s.key === source)

  const run = useMutation({
    mutationFn: async (picking: PickedFile[] | Promise<PickedFile[]>) => {
      const archive = await packSkill(await picking)
      try {
        return await api.importSkill(source, archive)
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error
        const ok = await confirm({
          title: '覆盖同名技能？',
          description: `${error.message}。覆盖后，原来的文件（包括你改过的 SKILL.md）会被替换；已安装的依赖和 .env 会保留。`,
          confirmLabel: '覆盖',
          danger: true,
        })
        return ok ? await api.importSkill(source, archive, true) : null
      }
    },
    onSuccess: (result) => {
      if (!result) return
      for (const key of ['skills', 'log-skills', 'skill', 'skill-setup']) void client.invalidateQueries({ queryKey: [key] })
      toast(result.names.length > 1 ? `已导入 ${result.names.length} 个技能` : `已导入技能「${result.names[0]}」`)
      onImported(result.source, result.names[0])
    },
  })

  const onDrop = (event: DragEvent) => {
    event.preventDefault()
    setDragging(false)
    if (!run.isPending) run.mutate(filesFromDrop(event.dataTransfer))
  }

  const pick = (input: HTMLInputElement) => {
    if (input.files?.length) run.mutate(filesFromInput(input.files))
    input.value = ''
  }

  return (
    <Card>
      <CardHeader title="导入技能" />
      <div className="space-y-4 px-4 py-4">
        <div className="space-y-1.5">
          <label htmlFor="import-source" className="text-xs font-medium text-muted-foreground">
            导入到
          </label>
          <Select
            id="import-source"
            value={source}
            onChange={setSource}
            disabled={run.isPending}
            options={sources.map((s) => ({ value: s.key, label: s.label, hint: s.hint }))}
            size="lg"
          />
          {target && <p className="truncate font-mono text-xs text-muted-foreground">{target.directory}</p>}
        </div>

        <div
          onDragOver={(event) => {
            if (run.isPending || !Array.from(event.dataTransfer.types).includes('Files')) return
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
          }}
          onDrop={onDrop}
          aria-busy={run.isPending}
          className={`flex flex-col items-center gap-3 rounded-lg border border-dashed px-4 py-10 text-center transition-colors ${
            dragging ? 'border-primary bg-brand-soft' : 'border-input'
          }`}
        >
          {run.isPending ? (
            <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Spinner />
              正在导入…
            </p>
          ) : (
            <>
              <FolderInput className="size-6 text-muted-foreground" aria-hidden />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">把 skill 文件夹或压缩包拖到这里</p>
                <p className="text-pretty text-xs leading-5 text-muted-foreground">
                  里面要有 SKILL.md，脚本和子目录会原样保留；一次可以导入多个
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                <Button onClick={() => folderInput.current?.click()}>
                  <FolderOpen className="size-4" aria-hidden />
                  选择文件夹
                </Button>
                <Button onClick={() => archiveInput.current?.click()}>
                  <FileArchive className="size-4" aria-hidden />
                  选择压缩包
                </Button>
              </div>
            </>
          )}
          <input
            ref={folderInput}
            type="file"
            hidden
            aria-label="选择 skill 文件夹"
            {...{ webkitdirectory: '' }}
            onChange={(e) => pick(e.currentTarget)}
          />
          <input
            ref={archiveInput}
            type="file"
            hidden
            aria-label="选择 skill 压缩包"
            accept={SKILL_ARCHIVE_ACCEPT}
            onChange={(e) => pick(e.currentTarget)}
          />
        </div>

        {run.error && <ErrorBox error={run.error} />}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-pretty text-xs text-muted-foreground">导入只复制文件，不会运行脚本。请只导入你信任的来源。</p>
          <Button onClick={onCancel} disabled={run.isPending}>
            取消
          </Button>
        </div>
      </div>
    </Card>
  )
}
