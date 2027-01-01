import { useNavigate } from '@tanstack/react-router'
import { RepositoryPanel } from '../components/RepositoryPanel'
import { TopBar, TopBarTitle } from '../components/TopBar'
import { readDraft, writeDraft } from '../lib/draft'
import { selectSnapshot } from '../lib/repositories'

export function RepositoriesPage() {
  const navigate = useNavigate()
  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar>
        <TopBarTitle>源码仓库</TopBarTitle>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
          <p className="max-w-2xl text-pretty text-xs leading-5 text-muted-foreground">
            切换分支或更新版本会保留原快照；选择「用于分析」将版本带入新建分析，已有会话的源码保持不变。
          </p>
          <RepositoryPanel
            selected={readDraft().code}
            onUse={(item, group) => {
              const draft = readDraft()
              writeDraft({ ...draft, code: selectSnapshot(draft.code, item, group) })
              void navigate({ to: '/' })
            }}
          />
        </div>
      </div>
    </div>
  )
}
