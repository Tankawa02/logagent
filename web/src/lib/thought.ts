import { useEffect, useRef, useState } from 'react'
import { visibleReport } from './format'

export interface Thoughts {
  /** 推理模型的思考过程；接口不返回思考内容的模型一直是空的 */
  thinking: string
  /** 工具调用前的旁白，或还没判定为报告的正文 */
  draft: string
}

export interface ThoughtStore {
  subscribe: (listener: () => void) => () => void
  get: () => Thoughts
  /** 展开思考详情时保留最近一段非空思考/旁白，避免清空瞬间面板收起再展开 */
  getDetail: () => string
  apply: (field: keyof Thoughts, reset: boolean, delta: string) => void
  reset: () => void
}

const EMPTY: Thoughts = { thinking: '', draft: '' }
const DETAIL_CHARS = 4000

/** 实时文字独立订阅，避免每个 delta 触发整棵 ChatPanel 重渲染 */
export function createThoughtStore(): ThoughtStore {
  let value = EMPTY
  let lastDetail = ''
  const listeners = new Set<() => void>()
  const set = (next: Thoughts, clearDetail = false) => {
    if (next.thinking === value.thinking && next.draft === value.draft && (!clearDetail || lastDetail === '')) return
    value = next
    if (clearDetail) {
      lastDetail = ''
    } else {
      const live = (next.thinking || visibleReport(next.draft)).slice(-DETAIL_CHARS)
      if (live) lastDetail = live
    }
    for (const listener of listeners) listener()
  }
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get: () => value,
    getDetail: () => lastDetail,
    apply: (field, reset, delta) => set({ ...value, [field]: reset ? '' : value[field] + delta }),
    reset: () => set(EMPTY, true),
  }
}

/** 思考可能有上万字，每个 delta 只扫最后这一段 */
const SCAN_CHARS = 2000
const MIN_OPEN_CHARS = 4
const SENTENCE = /[^。！？；!?;\n]+?(?:[。！？；!?;\n]|\.(?=\s)|$)/g
const HAS_WORD = /[\p{L}\p{N}]{2}/u

function clean(sentence: string): string {
  return sentence
    .replace(/^\s*(?:[#>*-]+|\d+[.、)])\s*/, '')
    .replace(/\*\*|`/g, '')
    .replace(/[。；;.:：\s]+$/, '')
    .trim()
}

/**
 * 取最近一句写完的话，一行就能看懂在想什么。第一句还没写完时先显示半句，免得空着。
 * key 是这句话在全文里的起点：同一句变长时不变，换句才变。
 */
export function latestThought(text: string): { key: string; text: string } | null {
  const base = Math.max(0, text.length - SCAN_CHARS)
  let closed: { key: string; text: string } | null = null
  let open: { key: string; text: string } | null = null
  for (const match of text.slice(base).matchAll(SENTENCE)) {
    const sentence = clean(match[0])
    if (!HAS_WORD.test(sentence)) continue
    const found = { key: String(base + match.index), text: sentence }
    if (base + match.index + match[0].length < text.length || /[。！？；!?;\n]$/.test(match[0])) closed = found
    else if (sentence.length >= MIN_OPEN_CHARS) open = found
  }
  return closed ?? open
}

/** 换句至少间隔 dwell 毫秒：模型想得比人读得快，不限速就是一片闪烁。同一句内的更新直接透传 */
export function usePaced<T extends { key: string }>(next: T, dwell: number): T {
  const [shown, setShown] = useState(next)
  const since = useRef(0)
  useEffect(() => {
    since.current = performance.now()
  }, [shown.key])
  useEffect(() => {
    if (next.key === shown.key) return
    const timer = setTimeout(() => setShown(next), Math.max(0, dwell - (performance.now() - since.current)))
    return () => clearTimeout(timer)
  }, [next, shown.key, dwell])
  return next.key === shown.key ? next : shown
}
