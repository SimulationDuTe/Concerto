import React from 'react'
import { h, request } from '../api.js'
import { UiIcon } from './UiIcon.js'
import {
  QUICK_ASK_AUTO_COLLAPSE_MS,
  addQuickPhrase,
  buildQuickAskRequest,
  clampQuickAskPos,
  describeQuickAskContext,
  describeQuickAskDelivery,
  normalizeQuickAskContext,
  normalizeQuickAskTargetMode,
  normalizeSelectionQuote,
  quickAskAnchorLabel,
  quickAskQuotePreview,
  readQuickAskPhrases,
  readQuickAskPos,
  removeQuickPhrase,
  writeQuickAskPhrases,
  writeQuickAskPos,
} from '../../concerto-core/domain/quick_ask.mjs'

const NARROW_QUERY = '(max-width: 640px)'

function safeStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function isNarrowViewport() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.(NARROW_QUERY).matches)
  } catch {
    return false
  }
}

function makeCommandId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `quick-ask-${crypto.randomUUID()}`
  } catch {
    /* ignore */
  }
  return `quick-ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 划选文字一键追问浮标：只在团队视图内的有效选区（4–400 字）上方浮现，
 * 并自动向上查找最近的任务/看板/实时执行锚点，供调用方补全插话上下文。
 *
 * 浮标位置用视口坐标（position: fixed），因此滚动、窗口缩放与关闭浮层都必须清理，
 * 否则会出现“文字已滚走、按钮还悬浮在原处”的错位。
 */
export function useSelectionAsk({ onAsk, enabled = true } = {}) {
  const [bubble, setBubble] = React.useState(null)
  const onAskRef = React.useRef(onAsk)
  const bubbleRef = React.useRef(null)
  onAskRef.current = onAsk
  bubbleRef.current = bubble

  React.useEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined
    let frame = 0

    const clear = () => {
      if (bubbleRef.current) setBubble(null)
    }

    const readSelection = () => {
      if (typeof window === 'undefined') return null
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
      const text = normalizeSelectionQuote(sel.toString())
      if (!text) return null
      const anchorNode = sel.anchorNode
      const host = anchorNode && (anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement)
      if (!host || typeof host.closest !== 'function') return null
      if (!host.closest('[data-concerto-team-view]')) return null
      if (host.closest('input, textarea, select, [contenteditable="true"], [data-concerto-quick-ask]')) return null
      const taskNode = host.closest('[data-concerto-task-id], [data-concerto-kanban-task], [data-concerto-live-now-exec]')
      const range = sel.getRangeAt(0)
      const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
      const rect = rects && rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect()
      if (!rect || (!rect.width && !rect.height)) return null
      const left = Math.min(Math.max(rect.left + rect.width / 2, 96), Math.max(96, window.innerWidth - 96))
      return {
        text,
        left,
        top: Math.max(rect.top, 48),
        taskId: taskNode?.getAttribute?.('data-concerto-task-id') || taskNode?.getAttribute?.('data-concerto-kanban-task') || '',
        executionId: taskNode?.getAttribute?.('data-concerto-live-now-exec') || '',
      }
    }

    const handleUp = (event) => {
      if (event?.target && typeof event.target.closest === 'function' && event.target.closest('[data-concerto-selection-ask]')) return
      setBubble(readSelection())
    }
    const handleDown = (event) => {
      if (event?.target && typeof event.target.closest === 'function' && event.target.closest('[data-concerto-selection-ask]')) return
      clear()
    }
    const handleScroll = () => clear()
    const handleResize = () => clear()
    const scheduleUp = (event) => {
      if (frame) window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => { frame = 0; handleUp(event) })
    }

    document.addEventListener('mouseup', scheduleUp)
    document.addEventListener('keyup', scheduleUp)
    document.addEventListener('mousedown', handleDown)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)
    return () => {
      if (frame && typeof window !== 'undefined') window.cancelAnimationFrame(frame)
      document.removeEventListener('mouseup', scheduleUp)
      document.removeEventListener('keyup', scheduleUp)
      document.removeEventListener('mousedown', handleDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [enabled])

  const accept = React.useCallback(() => {
    const current = bubbleRef.current
    setBubble(null)
    try {
      if (typeof window !== 'undefined') window.getSelection?.()?.removeAllRanges?.()
    } catch {
      /* ignore */
    }
    if (current) onAskRef.current?.(current)
  }, [])

  const dismiss = React.useCallback(() => setBubble(null), [])

  return { bubble, accept, dismiss }
}

/**
 * QuickAskPopover：轻量浮层小对话框（不铺满屏幕、不阻塞主画布滚动）。
 *
 * 交互要点：
 * - 标题栏拖动移动，双击复位到右下默认锚点；位置记忆在 localStorage。
 * - 窄屏（<=640px）由 CSS 接管为贴底居中，此时忽略拖拽位置，保证水平不溢出。
 * - Enter 发送（中文 IME 组合期间不误发）、Shift+Enter 换行、Escape 关闭。
 * - 默认发送成功后 1.2s 自动收起；勾选「固定窗口」保持展开便于连续插话。
 */
export function QuickAskPopover({
  sessionId,
  context = null,
  activeExecution = null,
  defaultTargetMode = 'commander',
  targetMode = null,
  themeVars = null,
  onClose,
  onSent,
}) {
  const normalized = React.useMemo(() => normalizeQuickAskContext(context), [context])
  const memberTarget = activeExecution?.memberId || ''
  const [mode, setMode] = React.useState(() => normalizeQuickAskTargetMode(defaultTargetMode ?? targetMode ?? 'commander'))
  const [anchor, setAnchor] = React.useState(normalized)
  const [quote, setQuote] = React.useState(normalized.quote)
  const [draft, setDraft] = React.useState('')
  const [phrases, setPhrases] = React.useState(() => readQuickAskPhrases(safeStorage()))
  const [phraseDraft, setPhraseDraft] = React.useState('')
  const [phraseHint, setPhraseHint] = React.useState('')
  const [manageOpen, setManageOpen] = React.useState(false)
  const [pinned, setPinned] = React.useState(false)
  const [sending, setSending] = React.useState(false)
  const [receipt, setReceipt] = React.useState(null)
  const [pos, setPos] = React.useState(() => readQuickAskPos(safeStorage()))
  const [narrow, setNarrow] = React.useState(isNarrowViewport)

  const panelRef = React.useRef(null)
  const dragRef = React.useRef(null)
  const commandIdRef = React.useRef(null)
  const composingRef = React.useRef(false)
  const collapseTimerRef = React.useRef(null)

  React.useEffect(() => {
    setAnchor(normalized)
    setQuote(normalized.quote)
    setReceipt(null)
  }, [normalized])

  // 呼出上下文变化（例如从另一个运行中卡片打开）时重置通道，避免沿用上一张卡片的意图。
  React.useEffect(() => {
    setMode(normalizeQuickAskTargetMode(defaultTargetMode ?? targetMode ?? 'commander'))
  }, [activeExecution?.executionId, activeExecution?.memberId, defaultTargetMode, targetMode])

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mq = window.matchMedia(NARROW_QUERY)
    const onChange = () => setNarrow(Boolean(mq.matches))
    onChange()
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange)
    else mq.addListener?.(onChange)
    return () => {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onChange)
      else mq.removeListener?.(onChange)
    }
  }, [])

  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape') return
      if (composingRef.current) return
      event.stopPropagation?.()
      onClose?.()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  React.useEffect(() => () => {
    if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current)
  }, [])

  function clearCollapseTimer() {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current)
      collapseTimerRef.current = null
    }
  }

  function onDragStart(event) {
    if (narrow || event.button !== 0) return
    if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
    const rect = panelRef.current?.getBoundingClientRect?.()
    if (!rect) return
    event.preventDefault()
    dragRef.current = { startX: event.clientX, startY: event.clientY, originX: rect.left, originY: rect.top, last: null }
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      /* ignore */
    }
  }

  function onDragMove(event) {
    const drag = dragRef.current
    if (!drag) return
    const box = panelRef.current
    const next = clampQuickAskPos(
      { x: drag.originX + event.clientX - drag.startX, y: drag.originY + event.clientY - drag.startY },
      {
        width: typeof window !== 'undefined' ? window.innerWidth : 0,
        height: typeof window !== 'undefined' ? window.innerHeight : 0,
        boxWidth: box?.offsetWidth || 0,
        boxHeight: box?.offsetHeight || 0,
      },
    )
    drag.last = next
    setPos(next)
  }

  function onDragEnd() {
    const drag = dragRef.current
    dragRef.current = null
    if (drag?.last) writeQuickAskPos(safeStorage(), drag.last)
  }

  function resetPosition() {
    dragRef.current = null
    setPos(null)
    writeQuickAskPos(safeStorage(), null)
  }

  function clearAnchor() {
    setAnchor({ taskId: '', taskTitle: '', memberId: '', executionId: '', quote: '', sourceLabel: '' })
    setQuote('')
    // 没有任务锚点就无法直达成员，通道必须退回指挥者，否则请求会因缺 taskId 被拒。
    setMode('commander')
  }

  function applyPhrase(phrase) {
    setDraft((prev) => {
      const current = String(prev || '').replace(/\s+$/, '')
      if (!current) return phrase
      if (current.endsWith(phrase)) return current
      return `${current} ${phrase}`
    })
  }

  function submitPhrase(event) {
    event.preventDefault()
    const result = addQuickPhrase(phrases, phraseDraft)
    setPhrases(result.phrases)
    setPhraseHint(result.added ? '' : (result.reason === 'duplicate' ? '短语已存在' : (result.reason === 'limit' ? '短语数量已达上限' : '请输入短语')))
    if (result.added) {
      writeQuickAskPhrases(safeStorage(), result.phrases)
      setPhraseDraft('')
    }
  }

  function dropPhrase(phrase) {
    const next = removeQuickPhrase(phrases, phrase)
    setPhrases(next)
    writeQuickAskPhrases(safeStorage(), next)
    setPhraseHint('')
  }

  const canSend = Boolean(String(draft || '').trim()) && !sending

  async function send() {
    if (!canSend) return
    if (!commandIdRef.current) commandIdRef.current = makeCommandId()
    const spec = buildQuickAskRequest({
      sessionId,
      context: { ...anchor, quote, memberId: anchor.memberId || memberTarget },
      text: draft,
      commandId: commandIdRef.current,
      targetMode: mode,
    })
    if (!spec) return
    clearCollapseTimer()
    setSending(true)
    setReceipt(null)
    try {
      const res = await request(spec.path, { method: 'POST', body: JSON.stringify(spec.body) })
      commandIdRef.current = null
      // 引用块只属于这一条插话，送达即消费，避免下一条复用同一段划选内容。
      setQuote('')
      setDraft('')
      // 回执严格按服务端真实 delivery 说话：能直达就说直达，只能转交就说转交。
      setReceipt({ ok: true, text: describeQuickAskDelivery(res, { memberId: anchor.memberId || memberTarget }) })
      onSent?.()
      if (!pinned) {
        collapseTimerRef.current = setTimeout(() => {
          collapseTimerRef.current = null
          onClose?.()
        }, QUICK_ASK_AUTO_COLLAPSE_MS)
      }
    } catch (err) {
      setReceipt({ ok: false, text: `发送失败：${err?.message || '请稍后重试'}` })
    } finally {
      setSending(false)
    }
  }

  function onInputKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent?.isComposing || event.isComposing || composingRef.current) return
    event.preventDefault()
    send()
  }

  const anchorLabel = quickAskAnchorLabel(anchor)
  const fullAnchor = describeQuickAskContext(anchor)
  const anchored = Boolean(fullAnchor || anchor.executionId)
  const style = !narrow && pos ? { left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' } : undefined
  const rootStyle = { ...(themeVars || {}), ...(style || {}) }

  return h('section', {
    ref: panelRef,
    className: 'concerto-surface concerto-quick-ask',
    style: rootStyle,
    role: 'dialog',
    'aria-modal': 'false',
    'aria-label': mode === 'member' ? '向执行中成员插话' : '向指挥者插话',
    'data-concerto-quick-ask': 'true',
    'data-anchor-kind': anchored ? 'anchored' : 'global',
  },
  h('div', {
    className: 'concerto-quick-ask-head',
    title: '拖动标题栏可移动，双击复位到右下角',
    onPointerDown: onDragStart,
    onPointerMove: onDragMove,
    onPointerUp: onDragEnd,
    onPointerCancel: onDragEnd,
    onDoubleClick: resetPosition,
  },
  h('strong', { className: 'concerto-quick-ask-head-title' }, mode === 'member' ? '💬 直达成员' : '💬 插话'),
  h('div', { className: 'concerto-quick-ask-head-actions' },
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--ghost concerto-quick-ask-pin',
      'aria-pressed': pinned,
      title: pinned ? '已固定：发送后保留窗口' : '固定窗口：发送后不自动收起',
      onClick: () => setPinned((v) => !v),
    }, h(UiIcon, { name: 'pin', size: 13, filled: pinned }), '固定窗口'),
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--ghost concerto-btn--icon',
      'aria-label': '关闭插话窗口',
      title: '关闭（Esc）',
      onClick: () => onClose?.(),
    }, h(UiIcon, { name: 'close' })))),

  h('div', { className: 'concerto-quick-ask-anchor' },
    h('span', {
      className: 'concerto-chip concerto-quick-ask-anchor-chip',
      title: fullAnchor || anchor.executionId || '未锚定具体任务，将发给指挥者',
    }, anchored ? anchorLabel : '全局指挥者'),
    anchored && h('button', {
      type: 'button',
      className: 'concerto-link',
      onClick: clearAnchor,
    }, '切回全局指挥者')),

  // 双通道分段开关：只有锚定了活跃执行时才出现，避免给静态任务一个点了会降级的假按钮。
  activeExecution && h('div', {
    className: 'concerto-quick-ask-targets',
    'data-concerto-quick-ask-target': 'true',
    role: 'group',
    'aria-label': '插话目标',
  },
  h('button', {
    type: 'button',
    className: 'concerto-quick-ask-target',
    'aria-pressed': mode === 'member',
    disabled: !anchor.taskId,
    title: anchor.taskId ? `直接注入 ${activeExecution.memberId || '执行成员'} 当前会话` : '需要锚定具体任务才能直达成员',
    onClick: () => setMode('member'),
  }, `🎯 直达成员（${activeExecution.memberId || '执行成员'}）`),
  h('button', {
    type: 'button',
    className: 'concerto-quick-ask-target',
    'aria-pressed': mode === 'commander',
    title: '发给指挥者，由它决定如何转达',
    onClick: () => setMode('commander'),
  }, '🎼 发给指挥者')),

  quote && h('div', { className: 'concerto-quick-ask-quote' },
    h('span', { className: 'concerto-quick-ask-quote-text', title: quote }, `“${quickAskQuotePreview(quote)}”`),
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--ghost concerto-btn--icon',
      'aria-label': '移除引用片段',
      title: '移除引用片段',
      onClick: () => setQuote(''),
    }, h(UiIcon, { name: 'close', size: 12 }))),

  h('div', { className: 'concerto-quick-ask-phrases', 'aria-label': '快捷插话短语' },
    phrases.map((phrase) => h('button', {
      key: phrase,
      type: 'button',
      className: 'concerto-chip concerto-quick-ask-phrase',
      title: `填入：${phrase}`,
      onClick: () => applyPhrase(phrase),
    }, phrase)),
    h('button', {
      type: 'button',
      className: 'concerto-link',
      onClick: () => { setManageOpen((v) => !v); setPhraseHint('') },
    }, manageOpen ? '收起短语' : '管理短语')),

  manageOpen && h('form', { className: 'concerto-quick-ask-manage', onSubmit: submitPhrase },
    h('div', { className: 'concerto-quick-ask-manage-row' },
      h('input', {
        className: 'concerto-input',
        value: phraseDraft,
        placeholder: '新增一条常用插话短语…',
        'aria-label': '新增快捷短语',
        onChange: (event) => setPhraseDraft(event.target.value),
      }),
      h('button', { type: 'submit', className: 'concerto-btn' }, '添加')),
    phraseHint && h('p', { className: 'concerto-quiet', role: 'status' }, phraseHint),
    h('ul', { className: 'concerto-quick-ask-manage-list' },
      phrases.length === 0 && h('li', { className: 'concerto-quiet' }, '还没有短语，可添加常用插话。'),
      phrases.map((phrase) => h('li', { key: phrase },
        h('span', null, phrase),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost concerto-btn--icon',
          'aria-label': `删除短语：${phrase}`,
          title: '删除短语',
          onClick: () => dropPhrase(phrase),
        }, h(UiIcon, { name: 'close', size: 12 })))))),

  h('textarea', {
    className: 'concerto-textarea concerto-quick-ask-input',
    value: draft,
    rows: 3,
    autoFocus: true,
    placeholder: anchored ? `针对 ${anchorLabel} 插话…（Enter 发送，Shift+Enter 换行）` : '向指挥者插话…（Enter 发送，Shift+Enter 换行）',
    'aria-label': '插话内容',
    onChange: (event) => setDraft(event.target.value),
    onKeyDown: onInputKeyDown,
    onCompositionStart: () => { composingRef.current = true },
    onCompositionEnd: () => { composingRef.current = false },
  }),

  h('div', { className: 'concerto-quick-ask-foot' },
    h('span', { className: 'concerto-quiet' }, 'Enter 发送 · Shift+Enter 换行'),
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--primary',
      disabled: !canSend,
      onClick: send,
    }, sending ? '发送中…' : '发送')),

  receipt && h('p', {
    className: receipt.ok ? 'concerto-quick-ask-receipt' : 'concerto-field-error',
    role: 'status',
    'data-ok': receipt.ok ? 'true' : 'false',
  }, receipt.text))
}
