import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Download, ThumbsDown, ThumbsUp, TriangleAlert } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import type { FeedbackRating, TurnFeedback } from '../lib/types'
import { useToast } from './Feedback'
import { Button, Collapse, textareaClass } from './ui'

const OPTIONS: { rating: FeedbackRating; label: string; icon: typeof ThumbsUp }[] = [
  { rating: 'up', label: '有用', icon: ThumbsUp },
  { rating: 'down', label: '没用', icon: ThumbsDown },
  { rating: 'wrong', label: '根因不对', icon: TriangleAlert },
]

/** 本人视图里每轮报告底部的反馈：有用 / 没用 / 根因不对（附纠正）。纠正会作为历史案例线索喂给之后的同类排查。 */
export function TurnFeedbackBar({
  session,
  turn,
  feedback,
  onSaved,
}: {
  session: string
  turn: number
  feedback: TurnFeedback | null | undefined
  onSaved: () => void
}) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [comment, setComment] = useState(feedback?.comment ?? '')

  const save = useMutation({
    mutationFn: ({ rating, text }: { rating: FeedbackRating | null; text: string }) =>
      rating ? api.setFeedback(session, turn, rating, text) : api.clearFeedback(session, turn),
    onSuccess: (_data, { rating }) => {
      setEditing(false)
      onSaved()
      void queryClient.invalidateQueries({ queryKey: ['feedback'] })
      if (rating === 'wrong') toast('已记录纠正，之后的同类排查会参考它', 'success')
    },
    onError: (error) => toast(`反馈保存失败：${String(error)}`, 'error'),
  })

  const pick = (rating: FeedbackRating) => {
    if (feedback?.rating === rating && rating !== 'wrong') {
      save.mutate({ rating: null, text: '' })
      return
    }
    if (rating === 'wrong') {
      setComment(feedback?.rating === 'wrong' ? feedback.comment : '')
      setEditing(true)
      return
    }
    save.mutate({ rating, text: '' })
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    save.mutate({ rating: 'wrong', text: comment })
  }

  return (
    <div className="space-y-2 border-t border-border px-4 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs text-muted-foreground">这一轮的结论</span>
        {OPTIONS.map(({ rating, label, icon: Icon }) => {
          const active = feedback?.rating === rating
          return (
            <button
              key={rating}
              type="button"
              aria-pressed={active}
              disabled={save.isPending}
              onClick={() => pick(rating)}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs ring-1 ring-inset outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                active
                  ? rating === 'up'
                    ? 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30'
                    : 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30'
                  : 'bg-card text-muted-foreground ring-border hover:bg-accent hover:text-foreground'
              }`}
            >
              <Icon className="size-3.5" aria-hidden />
              {label}
            </button>
          )
        })}
        <a
          href={api.evalCaseUrl(session, turn)}
          className="ml-auto inline-flex items-center gap-1 rounded text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          title="导出为评测案例（case.toml），放进 evals/cases/ 后可用 log-agent eval run 回归"
        >
          <Download className="size-3.5" aria-hidden />
          导出评测案例
        </a>
      </div>
      {feedback?.rating === 'wrong' && !editing && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{feedback.comment ? `纠正：${feedback.comment}` : '已标记为根因不对'}</span>
          <button
            type="button"
            className="rounded underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              setComment(feedback.comment ?? '')
              setEditing(true)
            }}
          >
            {feedback.comment ? '修改' : '补充纠正'}
          </button>
          <button
            type="button"
            disabled={save.isPending}
            className="rounded underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            onClick={() => save.mutate({ rating: null, text: '' })}
          >
            撤销标记
          </button>
        </p>
      )}
      <Collapse open={editing} lazy>
        <form onSubmit={submit} className="space-y-2 pt-0.5">
          <label htmlFor={`fb-${turn}`} className="sr-only">
            真正的根因是什么
          </label>
          <textarea
            id={`fb-${turn}`}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={2}
            maxLength={2000}
            placeholder="真正的根因是什么？会作为历史案例提供给之后的同类排查（可留空）"
            className={textareaClass('resize-y')}
          />
          <div className="flex justify-end gap-2">
            {feedback?.rating === 'wrong' && (
              <Button
                variant="ghost"
                size="xs"
                disabled={save.isPending}
                onClick={() => save.mutate({ rating: null, text: '' })}
                className="mr-auto text-muted-foreground"
              >
                撤销标记
              </Button>
            )}
            <Button variant="ghost" size="xs" onClick={() => setEditing(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" size="xs" disabled={save.isPending}>
              保存纠正
            </Button>
          </div>
        </form>
      </Collapse>
    </div>
  )
}
