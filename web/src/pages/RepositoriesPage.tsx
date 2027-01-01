import { useNavigate } from '@tanstack/react-router'
import { RepositoryPanel } from '../components/RepositoryPanel'
import { PageScaffold } from '../components/TopBar'
import { readDraft, writeDraft } from '../lib/draft'
import { selectSnapshot } from '../lib/repositories'

export function RepositoriesPage() {
  const navigate = useNavigate()
  return (
    <PageScaffold
      title="源码仓库"
      description="切换分支或更新版本会保留原快照。选择「用于分析」将版本带入新建分析，已有会话的源码保持不变。"
    >
      <RepositoryPanel
        selected={readDraft().code}
        onUse={(item, group) => {
          const draft = readDraft()
          writeDraft({ ...draft, code: selectSnapshot(draft.code, item, group) })
          void navigate({ to: '/' })
        }}
      />
    </PageScaffold>
  )
}
