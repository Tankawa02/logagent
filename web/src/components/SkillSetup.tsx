import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Package } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { invalidateMcpSecrets } from '../lib/query-keys'
import type { SkillMissingEnv } from '../lib/types'
import { useConfirm, useToast } from './Feedback'
import { Button, ErrorBox, Spinner } from './ui'

function EnvField({ item, onSaved }: { item: SkillMissingEnv; onSaved: () => void }) {
  const [value, setValue] = useState('')
  const toast = useToast()
  const save = useMutation({
    mutationFn: (secret: string) => api.setMcpSecret(item.name, secret),
    onSuccess: () => {
      setValue('')
      toast(`已保存 ${item.name}`)
      onSaved()
    },
  })
  const id = `skill-env-${item.name}`
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!save.isPending && value.trim()) save.mutate(value)
  }
  return (
    <li>
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="w-full truncate font-mono text-xs text-foreground sm:w-56" title={item.name}>
          {item.name}
          {!item.required && <span className="ml-1.5 font-sans text-muted-foreground">可选</span>}
        </label>
        <input
          id={id}
          type={item.secret ? 'password' : 'text'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button type="submit" disabled={!value.trim() || save.isPending}>
          保存
        </Button>
      </form>
      {save.error && <ErrorBox error={save.error} />}
    </li>
  )
}

/** skill 自带的脚本还缺什么才能运行；什么都不缺时不显示 */
export function SkillSetup({ source, name, readonly }: { source: string; name: string; readonly: boolean }) {
  const client = useQueryClient()
  const confirm = useConfirm()
  const toast = useToast()
  const [showOptional, setShowOptional] = useState(false)
  const key = ['skill-setup', source, name]
  const setup = useQuery({ queryKey: key, queryFn: ({ signal }) => api.skillSetup(source, name, signal) })
  const install = useMutation({
    mutationFn: () => api.installSkill(source, name),
    onSuccess: (data) => {
      client.setQueryData(key, data)
      toast(data.missing_modules.length ? '依赖已安装，但还有模块缺失' : '依赖已安装', data.missing_modules.length ? 'info' : 'success')
    },
  })

  if (setup.error) return <ErrorBox error={setup.error} />
  if (!setup.data) return null
  const { missing_modules: modules, missing_env: env, declared, packages: inferred, can_install: canInstall } = setup.data
  const required = env.filter((item) => item.required)
  const optional = env.filter((item) => !item.required)
  const unknown = modules.filter((item) => !item.package).map((item) => item.module)
  if (modules.length === 0 && env.length === 0) return null

  const requestInstall = async () => {
    const packages = declared.length ? declared : inferred
    const extra = declared.length ? '；脚本用到但没声明的常用包也会补上' : ''
    const ok = await confirm({
      title: `为「${name}」安装 Python 依赖？`,
      description: `将安装：${packages.slice(0, 15).join('、')}${packages.length > 15 ? ` 等 ${packages.length} 项` : ''}${extra}。装在这个 skill 自己的 .venv 里，不影响 log-agent。`,
      confirmLabel: '安装',
    })
    if (ok) install.mutate()
  }

  return (
    <section aria-label="运行脚本前的准备" className="space-y-4 border-b border-border px-4 py-3">
      {modules.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">缺少 {modules.length} 个 Python 依赖</p>
              <p className="break-words font-mono text-xs leading-5 text-muted-foreground">{modules.map((m) => m.module).join('、')}</p>
            </div>
            {canInstall && !readonly && (
              <Button variant="primary" onClick={requestInstall} disabled={install.isPending}>
                {install.isPending && <Spinner className="size-3" />}
                {install.isPending ? '正在安装…' : '安装依赖'}
              </Button>
            )}
          </div>
          {unknown.length > 0 && declared.length === 0 && (
            <p className="text-pretty text-xs leading-5 text-muted-foreground">
              无法确定 <span className="font-mono">{unknown.join('、')}</span> 对应的包名，不会自动安装。请向 skill 提供方要一份
              requirements.txt，放进技能目录后再安装。
            </p>
          )}
          {install.error && <ErrorBox error={install.error} />}
        </div>
      )}

      {env.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-start gap-3">
            <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {required.length > 0 ? `有 ${required.length} 个环境变量还没设置` : '脚本支持一些可选的环境变量'}
              </p>
              <p className="text-pretty text-xs leading-5 text-muted-foreground">保存在本机凭据文件里，只传给写明了变量名的 skill。</p>
            </div>
            {optional.length > 0 && (
              <Button variant="ghost" size="xs" onClick={() => setShowOptional((v) => !v)} aria-expanded={showOptional}>
                {showOptional ? '收起可选项' : `可选 ${optional.length} 项`}
              </Button>
            )}
          </div>
          <ul className="space-y-2">
            {(showOptional ? env : required).map((item) => (
              <EnvField key={item.name} item={item} onSaved={() => invalidateMcpSecrets(client)} />
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
