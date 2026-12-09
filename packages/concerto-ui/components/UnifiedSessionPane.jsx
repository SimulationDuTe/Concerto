import React from 'react'
import {
  cancelDesktopSession,
  cancelDesktopTask,
  confirmDesktopProjectBinding,
  continueDesktopDelegation,
  deleteDesktopSession,
  fetchDesktopProjectHistory,
  fetchDesktopSession,
  fetchDesktopSessions,
  fetchNativeDesktopSessions,
  hasNativeBridge,
  importNativeDesktopSession,
  openDesktopSession,
  pickDirectory,
  probeDesktopAgentProtocol,
  respondDesktopSessionRequest,
  sendDesktopSessionMessage,
  subscribeDesktopSessionEvents,
  updateDesktopSession,
} from '../desktop.js'
import {
  applySessionEvent,
  describeResumeStatus,
  groupSessionsByProject,
  mergeSessionSnapshot,
  sharedSessionUiStore,
  shouldRestoreComposerFocus,
  shouldSubmitOnKeyDown,
} from '../session_view_state.js'
import { DelegationRequestCard, DelegationTaskCard, ProjectBindingCard } from './DelegationCard.jsx'
import { ConversationArtifactReader, ConversationExecutionMap, ConversationPlan, ConversationTaskControls } from './ConversationRecords.jsx'
import { AgentGlyph } from './AgentGlyph.jsx'
import { draftMentionAtCaret, remapDraftMentions } from '../conversation_mentions.js'
import ProjectStatusBar from './ProjectStatusBar.jsx'
import { protocolProbeLabel } from '../desktop_canvas.js'

const STATUS_TEXT = {
  idle: '就绪',
  connecting: '正在连接…',
  running: '执行中…',
  waiting_approval: '等待审批',
  waiting_input: '等待回答',
  stopping: '正在停止…',
  error: '发生错误',
  disconnected: '已断开（可恢复）',
}

const CONSULTATION_STATUS = {
  running: '等待回复',
  completed: '已回复',
  failed: '咨询失败',
  interrupted: '咨询中断',
}

function ConsultationCard({ record }) {
  return (
    <section className="cc-delegation-card cc-consultation-card" data-concerto-consultation={record.id}
      aria-label={`向 ${record.targetName} 咨询`}>
      <div className="cc-delegation-head">
        <AgentGlyph agentId={record.targetAgentId} avatar={record.targetAvatar} size={19} />
        <strong className="cc-delegation-title">{record.targetName} 的咨询</strong>
        <span className="cc-delegation-state" role="status" data-tone={record.status === 'completed' ? 'done' : 'muted'}>
          {CONSULTATION_STATUS[record.status]}
        </span>
      </div>
      <p className="cc-consultation-question">{record.question}</p>
      {record.answer && <div className="cc-session-msg-body">{record.answer}{record.truncated ? '…（答复已截断）' : ''}</div>}
      {record.detail && <p className="cc-inline-error">{record.detail}</p>}
    </section>
  )
}

function ProjectHistory({ sessionId, fileSessionId, roleKind, snapshot, onRefresh, onCancelTask, cancelBusy }) {
  const [history, setHistory] = React.useState(null)
  const load = async () => {
    setHistory({ loading: true })
    try {
      const out = await fetchDesktopProjectHistory(sessionId)
      setHistory({ cards: out.cards })
    } catch (error) {
      setHistory({ error: error.message })
    }
  }
  return (
    <details className="cc-conversation-history" data-concerto-project-history onToggle={(event) => { if (event.currentTarget.open) load() }}>
      <summary>项目历史</summary>
      {history?.loading && <p role="status">正在读取历史任务…</p>}
      {history?.error && (
        <p role="alert">{history.error} <button type="button" className="cc-ghost-btn" onClick={load}>重试</button></p>
      )}
      {history?.cards?.length === 0 && <p>没有缺少原对话的历史任务。</p>}
      {history?.cards?.map((card) => {
        const task = snapshot?.tasks?.find((item) => item.taskId === card.taskId)
        const active = task && !['completed', 'cancelled', 'failed'].includes(task.state)
        const canAct = active && roleKind === 'commander'
        const current = active ? { ...card, state: task.state, viewState: task.viewState } : card
        return (
          <DelegationTaskCard key={card.taskId} card={current} sessionId={sessionId} fileSessionId={fileSessionId} historical
            actionControls={canAct ? <ConversationTaskControls snapshot={snapshot} taskId={card.taskId} sessionId={sessionId} onRefresh={onRefresh} /> : null}
            onCancelTask={canAct ? onCancelTask : undefined} cancelBusy={cancelBusy} />
        )
      })}
    </details>
  )
}

const PHASE_TEXT = {
  connecting: '启动本地协议进程…',
  'session.resuming': '正在恢复原会话…',
  'initialize.sent': '协议握手中…',
  'initialize.ack': '握手完成…',
  'thread.resume.sent': '恢复 Codex 会话…',
  'thread.resumed': 'Codex 会话已恢复',
  'thread.ack': 'Codex 会话已建立',
  'session.load': '恢复 OpenCode 会话…',
  'session.resumed': 'OpenCode 会话已恢复',
  'session.new': '创建 OpenCode 会话…',
  'turn.sent': '已发送，等待响应…',
  'turn.ack': '思考与执行中…',
  'session.prompt': '思考与执行中…',
  stopping: '正在停止当前轮次…',
}

function formatClock(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

function formatShortDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  }
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function ApprovalCard({ req, busy, onRespond }) {
  const payload = req.payload ?? {}
  const title = payload.toolCall?.title || payload.command || payload.method || '请求执行审批'
  const files = Array.isArray(payload.files) ? payload.files : []
  const options = Array.isArray(req.options) && req.options.length > 0
    ? req.options
    : [
        { optionId: 'accept', kind: 'allow_once', label: '批准执行' },
        { optionId: 'decline', kind: 'reject_once', label: '拒绝' },
      ]

  return (
    <div
      className="cc-session-request"
      data-concerto-session-request={req.requestId}
      data-kind="approval"
      data-status={req.status}
      data-concerto-keep-focus="true"
    >
      <div className="cc-session-request-head">
        <span className="cc-badge" data-kind={req.status === 'pending' ? 'lite' : 'protocol'}>
          {req.status === 'pending' ? '待审批' : `已处理 · ${req.decision || req.optionId || ''}`}
        </span>
        <strong className="cc-session-request-title">{String(title)}</strong>
        {payload.decisionScope ? <span className="cc-inline-hint">{String(payload.decisionScope)}</span> : null}
      </div>
      {payload.command && payload.command !== title ? (
        <pre className="cc-session-code">{String(payload.command)}</pre>
      ) : null}
      {payload.reason ? <p className="cc-session-request-note">{String(payload.reason)}</p> : null}
      {files.length > 0 ? (
        <div className="cc-chips">
          {files.map((file) => <span key={file} className="cc-chip">{file}</span>)}
        </div>
      ) : null}
      {req.status === 'pending' ? (
        <div className="cc-chips">
          {options.map((opt) => {
            const isAllow = /allow|accept|approve/i.test(`${opt.kind} ${opt.optionId}`)
            return (
              <button
                key={opt.optionId}
                type="button"
                className={isAllow ? 'cc-primary-btn' : 'cc-ghost-btn'}
                data-concerto-approval-option={opt.optionId}
                disabled={busy}
                onClick={() => onRespond(req.requestId, {
                  decision: isAllow ? 'accept' : 'decline',
                  optionId: opt.optionId,
                })}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function QuestionCard({ req, busy, onRespond }) {
  const questions = Array.isArray(req.payload?.questions) ? req.payload.questions : []
  const [answers, setAnswers] = React.useState(() => {
    const init = {}
    for (const q of questions) {
      const id = String(q?.id || 'q1')
      init[id] = ''
    }
    return init
  })
  const composingRef = React.useRef(false)
  const lastCompEndRef = React.useRef(-Infinity)

  const submit = () => {
    if (busy) return
    const packed = {}
    for (const q of questions) {
      const id = String(q?.id || 'q1')
      const val = String(answers[id] ?? '').trim()
      if (val) packed[id] = { answers: [val] }
    }
    if (Object.keys(packed).length === 0) return
    onRespond(req.requestId, { answers: packed })
  }

  return (
    <div
      className="cc-session-request"
      data-concerto-session-request={req.requestId}
      data-kind="question"
      data-status={req.status}
      data-concerto-keep-focus="true"
    >
      <div className="cc-session-request-head">
        <span className="cc-badge" data-kind={req.status === 'pending' ? 'lite' : 'protocol'}>
          {req.status === 'pending' ? '等待回答' : '已回答'}
        </span>
        <strong className="cc-session-request-title">Agent 需要你的确认</strong>
      </div>
      {questions.map((q, idx) => {
        const id = String(q?.id || `q${idx + 1}`)
        const opts = Array.isArray(q?.options) ? q.options : []
        return (
          <div key={id} className="cc-session-question-item">
            <p className="cc-session-request-note">{String(q?.question || '请补充说明')}</p>
            {req.status === 'pending' && opts.length > 0 ? (
              <div className="cc-chips">
                {opts.map((opt) => {
                  const val = String(opt?.label ?? opt?.value ?? opt ?? '')
                  return (
                    <button
                      key={val}
                      type="button"
                      className={answers[id] === val ? 'cc-primary-btn' : 'cc-ghost-btn'}
                      onClick={() => setAnswers((prev) => ({ ...prev, [id]: val }))}
                    >
                      {val}
                    </button>
                  )
                })}
              </div>
            ) : null}
            {req.status === 'pending' ? (
              <input
                className="cc-input"
                value={answers[id] ?? ''}
                placeholder="输入回答…"
                onCompositionStart={() => { composingRef.current = true }}
                onCompositionEnd={() => { composingRef.current = false; lastCompEndRef.current = performance.now() }}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [id]: e.target.value }))}
                onKeyDown={(e) => {
                  if (shouldSubmitOnKeyDown({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    ctrlKey: e.ctrlKey,
                    metaKey: e.metaKey,
                    altKey: e.altKey,
                    isComposing: e.nativeEvent?.isComposing,
                    keyCode: e.keyCode,
                    composingRef: composingRef.current,
                    lastCompositionEndMs: lastCompEndRef.current,
                    nowMs: performance.now(),
                  })) {
                    e.preventDefault()
                    submit()
                  }
                }}
              />
            ) : null}
          </div>
        )
      })}
      {req.status === 'pending' ? (
        <div className="cc-chips">
          <button type="button" className="cc-primary-btn" disabled={busy} onClick={submit}>
            提交回答
          </button>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 统一协议会话画布（主工作台与项目席位共用）。
 *
 * 重点保障：
 * - A → B → A 切换保留草稿、滚动位置、光标选区并恢复输入框焦点；
 * - Alt+Tab 切出再切回、最小化再恢复后继续保持输入与滚动；
 * - 微软拼音等中文输入法组合态 Enter 只上屏候选词，绝不误发送；
 * - 后台流式输出、工具进度、审批和提问严格按 sessionId + turnId 归属。
 */
export default function UnifiedSessionPane({
  mode = 'hub',
  agent,
  project = null,
  roleKind = null,
  selectedConversationId = '',
  projectConversation = false,
  mentionCandidates = [],
  onProjectSessions,
  configOpen = false,
  modalOpen = false,
  onConfigureProtocol,
  onOpenNativeApp,
  onOpenProjectSession = null,
  onCreateProject = null,
  snapshot = null,
  members = [],
  onRefreshProject,
  onProjectChanged,
  onNotice,
}) {
  const contextKey = mode === 'project' && project?.projectId
    ? `project:${project.projectId}:${selectedConversationId || (projectConversation ? 'chat' : agent?.id || '')}`
    : `hub:${agent?.id ?? ''}`

  const savedUi = sharedSessionUiStore.get(contextKey)
  const [sessions, setSessions] = React.useState([])
  const [nativeSessions, setNativeSessions] = React.useState([])
  const [nativeSupported, setNativeSupported] = React.useState(true)
  const [nativeLoading, setNativeLoading] = React.useState(false)
  const [nativeError, setNativeError] = React.useState('')
  const [importingNativeId, setImportingNativeId] = React.useState('')
  const [probeState, setProbeState] = React.useState({ loading: false, ok: null, bound: true, detail: '', protocol: '', code: '' })
  const [sidebarOpen, setSidebarOpen] = React.useState(mode === 'hub')
  const [hideTempDirs, setHideTempDirs] = React.useState(true)
  const [collapsedGroups, setCollapsedGroups] = React.useState({})
  const [session, setSession] = React.useState(null)
  const [loading, setLoading] = React.useState(true)
  const [draft, setDraft] = React.useState(savedUi.draft)
  const [draftMentions, setDraftMentions] = React.useState(savedUi.mentions)
  const [caret, setCaret] = React.useState(null)
  const [mentionIndex, setMentionIndex] = React.useState(0)
  const [closedMention, setClosedMention] = React.useState('')
  const mentionMatch = projectConversation ? draftMentionAtCaret(draft, caret, draftMentions) : null
  const mentionKey = mentionMatch ? `${mentionMatch.start}:${mentionMatch.end}:${mentionMatch.query}` : ''
  const suggestions = mentionMatch && closedMention !== mentionKey
    ? mentionCandidates.filter((candidate) => candidate.name.toLowerCase().includes(mentionMatch.query)
      || candidate.id.toLowerCase().includes(mentionMatch.query)).slice(0, 8)
    : []
  const activeSuggestion = Math.min(mentionIndex, suggestions.length - 1)
  const mentionListId = React.useId()
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')

  const scrollRef = React.useRef(null)
  const composerRef = React.useRef(null)
  const composingRef = React.useRef(false)
  const lastCompositionEndRef = React.useRef(-Infinity)
  const restoredScrollRef = React.useRef(false)
  const contextKeyRef = React.useRef(contextKey)
  contextKeyRef.current = contextKey

  const saveUiState = React.useCallback((partial) => {
    sharedSessionUiStore.patch(contextKeyRef.current, partial)
  }, [])

  const focusComposerIfAppropriate = React.useCallback(() => {
    const el = composerRef.current
    if (!el) return
    if (!shouldRestoreComposerFocus({
      activeElement: document.activeElement,
      composerEl: el,
      modalOpen,
      drawerOpen: configOpen,
    })) return
    el.focus({ preventScroll: true })
    const saved = sharedSessionUiStore.get(contextKeyRef.current)
    const len = el.value.length
    const start = Number.isInteger(saved.selectionStart) ? Math.min(saved.selectionStart, len) : len
    const end = Number.isInteger(saved.selectionEnd) ? Math.min(saved.selectionEnd, len) : start
    try { el.setSelectionRange(start, end) } catch { /* ignore */ }
  }, [modalOpen, configOpen])

  const loadList = React.useCallback(async () => {
    if (!agent?.id) return []
    const out = await fetchDesktopSessions({
      ...(mode === 'project' ? {} : { agentId: agent.id }),
      scope: mode === 'project' ? 'project' : 'hub',
      ...(mode === 'project' && project?.projectId ? { projectId: project.projectId } : {}),
    })
    if (out?.ok && Array.isArray(out.sessions)) {
      setSessions(out.sessions)
      if (mode === 'project') onProjectSessions?.(project.projectId, out.sessions)
      return out.sessions
    }
    return []
  }, [agent?.id, mode, project?.projectId, onProjectSessions])

  const loadNativeHistory = React.useCallback(async (forceRefresh = false) => {
    if (!agent?.id) return []
    setNativeLoading(true)
    setNativeError('')
    try {
      const out = await fetchNativeDesktopSessions({ agentId: agent.id, refresh: forceRefresh, limit: 80 })
      if (!out?.ok) {
        setNativeSupported(false)
        setNativeSessions([])
        setNativeError(out?.detail || '')
        return []
      }
      setNativeSupported(out.supported !== false)
      const list = Array.isArray(out.sessions) ? out.sessions : []
      setNativeSessions(list)
      return list
    } catch (err) {
      setNativeError(err instanceof Error ? err.message : String(err))
      return []
    } finally {
      setNativeLoading(false)
    }
  }, [agent?.id])

  const runProtocolProbe = React.useCallback(async (forceRefresh = false) => {
    if (!agent?.id) return
    setProbeState((prev) => ({ ...prev, loading: true }))
    try {
      const out = await probeDesktopAgentProtocol({ agentId: agent.id, refresh: forceRefresh })
      setProbeState({
        loading: false,
        ok: Boolean(out?.ok),
        bound: out?.bound !== false,
        detail: out?.detail || '',
        protocol: out?.protocol || '',
        code: out?.code || '',
      })
    } catch (err) {
      setProbeState({
        loading: false,
        ok: false,
        bound: true,
        detail: err instanceof Error ? err.message : String(err),
        protocol: '',
        code: 'probe_error',
      })
    }
  }, [agent?.id])

  React.useEffect(() => {
    runProtocolProbe(false)
  }, [runProtocolProbe, agent?.connectorId, agent?.protocolBinding?.updatedAt])

  // 侧栏打开时同步本机原厂历史会话（Codex thread/list、OpenCode session/list）
  React.useEffect(() => {
    setNativeSessions([])
    setNativeSupported(true)
    setNativeError('')
    if (!sidebarOpen || !agent?.id) return undefined
    let cancelled = false
    loadNativeHistory(false).catch(() => {
      if (!cancelled) setNativeLoading(false)
    })
    return () => { cancelled = true }
  }, [agent?.id, sidebarOpen, loadNativeHistory])

  // 打开或恢复该上下文的会话（A → B → A 立即拿到后台最新进度与审批）
  React.useEffect(() => {
    let cancelled = false
    restoredScrollRef.current = false
    setLoading(true)
    setError('')
    const currentSaved = sharedSessionUiStore.get(contextKey)
    setDraft(currentSaved.draft)
    setDraftMentions(currentSaved.mentions)
    setCaret(null)
    setClosedMention('')

    const init = async () => {
      try {
        const list = await loadList()
        if (cancelled) return
        const preferredId = selectedConversationId || currentSaved.activeSessionId
        if (preferredId && list.some((item) => item.id === preferredId)) {
          const fetched = await fetchDesktopSession(preferredId)
          if (!cancelled && fetched.project?.runId && fetched.project.runId !== project?.runId) onProjectChanged?.(fetched.project)
          if (!cancelled && fetched?.ok && fetched.session) {
            setSession(fetched.session)
            setLoading(false)
            return
          }
        }
        if (selectedConversationId) throw new Error('所选对话无法打开，请从项目树重新选择。')
        const opened = await openDesktopSession({
          ...(projectConversation ? { projectConversation: true } : { agentId: agent.id }),
          scope: mode === 'project' ? 'project' : 'hub',
          ...(mode === 'project' && project?.projectId ? { projectId: project.projectId, cwd: project.cwd, roleKind } : {}),
        })
        if (cancelled) return
        if (!opened?.ok) throw new Error(opened?.detail || '无法初始化会话')
        setSession(opened.session)
        saveUiState({ activeSessionId: opened.session.id })
        await loadList()
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    init()
    return () => { cancelled = true }
  }, [contextKey, selectedConversationId, projectConversation, agent?.id, mode, project?.projectId, project?.cwd, project?.runId, roleKind, loadList, saveUiState, onProjectChanged])

  // 订阅该会话的 SSE 事件流（严格按 sessionId 过滤）
  React.useEffect(() => {
    const sid = session?.id
    if (!sid) return undefined
    const unsub = subscribeDesktopSessionEvents(sid, (event) => {
      if (!event || (event.sessionId && event.sessionId !== sid)) return
      setSession((prev) => (prev && prev.id === sid ? applySessionEvent(prev, event) : prev))
      if (event.type === 'project.collaboration.bound') onProjectChanged?.(event.project)
      if (event.type === 'turn.completed' || event.type === 'turn.settled') {
        loadList().catch(() => {})
      }
    })
    return () => unsub()
  }, [session?.id, loadList, onProjectChanged])

  // 挂载/切回后恢复滚动位置与输入框焦点
  React.useLayoutEffect(() => {
    if (loading || !session) return
    const scroller = scrollRef.current
    const saved = sharedSessionUiStore.get(contextKey)
    if (scroller && !restoredScrollRef.current) {
      restoredScrollRef.current = true
      if (saved.pinnedToBottom) {
        scroller.scrollTop = scroller.scrollHeight
      } else {
        scroller.scrollTop = saved.scrollTop
      }
    } else if (scroller && saved.pinnedToBottom) {
      scroller.scrollTop = scroller.scrollHeight
    }
  }, [loading, session?.id, session?.messages?.length, session?.pendingRequests?.length, contextKey])

  // 切换回来、关闭抽屉、Alt+Tab 回来、最小化还原时恢复输入框焦点
  React.useEffect(() => {
    if (loading || !session) return undefined
    const raf = requestAnimationFrame(() => focusComposerIfAppropriate())
    const onWinFocus = () => {
      requestAnimationFrame(() => focusComposerIfAppropriate())
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        requestAnimationFrame(() => focusComposerIfAppropriate())
      }
    }
    window.addEventListener('focus', onWinFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('focus', onWinFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loading, session?.id, focusComposerIfAppropriate])

  const onTimelineScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    saveUiState({
      scrollTop: el.scrollTop,
      pinnedToBottom: distance <= 28,
    })
  }

  const syncSelection = (el) => {
    if (!el) return
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null)
    saveUiState({
      selectionStart: el.selectionStart,
      selectionEnd: el.selectionEnd,
    })
  }

  const insertMention = (candidate) => {
    if (!mentionMatch || !candidate) return
    const { start, end } = mentionMatch
    const label = candidate.name
    const next = draft.slice(0, start) + '@' + label + ' ' + draft.slice(end)
    const offset = start + label.length + 2
    const mentions = remapDraftMentions(draft, next, draftMentions)
      .concat({ id: candidate.id, label, start, end: offset - 1 })
      .sort((a, b) => a.start - b.start)
    setDraft(next)
    setDraftMentions(mentions)
    setCaret(null)
    saveUiState({ draft: next, mentions, selectionStart: offset, selectionEnd: offset })
    requestAnimationFrame(() => {
      composerRef.current?.focus({ preventScroll: true })
      composerRef.current?.setSelectionRange(offset, offset)
    })
  }

  const createFreshSession = async (overrideCwd = null) => {
    if (!agent?.id || busy) return
    setBusy('new')
    setError('')
    try {
      const targetCwd = typeof overrideCwd === 'string' && overrideCwd.trim()
        ? overrideCwd.trim()
        : (mode === 'project' && project?.cwd ? project.cwd : (session?.cwd || ''))
      const out = await openDesktopSession({
        agentId: agent.id,
        scope: mode === 'project' ? 'project' : 'hub',
        forceNew: true,
        ...(mode === 'project' && project?.projectId
          ? { projectId: project.projectId, cwd: targetCwd, roleKind }
          : (targetCwd ? { cwd: targetCwd } : {})),
      })
      if (!out?.ok) throw new Error(out?.detail || '新建会话失败')
      restoredScrollRef.current = false
      setSession(out.session)
      saveUiState({ activeSessionId: out.session.id, scrollTop: 0, pinnedToBottom: true })
      await loadList()
      onNotice?.(`已新建 ${agent.name} 会话`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
      requestAnimationFrame(() => focusComposerIfAppropriate())
    }
  }

  const switchSession = async (nextId) => {
    if (!nextId || nextId === session?.id) return
    setError('')
    try {
      const out = await fetchDesktopSession(nextId)
      if (!out?.ok) throw new Error(out?.detail || '加载会话失败')
      restoredScrollRef.current = false
      setSession(out.session)
      saveUiState({ activeSessionId: nextId })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const openNativeSession = async (item) => {
    if (!item?.nativeSessionId || importingNativeId || busy) return
    setImportingNativeId(item.nativeSessionId)
    setError('')
    try {
      const out = await importNativeDesktopSession({
        agentId: agent.id,
        nativeSessionId: item.nativeSessionId,
        title: item.title,
        cwd: item.cwd,
        scope: mode === 'project' ? 'project' : 'hub',
        ...(mode === 'project' && project?.projectId ? { projectId: project.projectId, roleKind } : {}),
      })
      if (!out?.ok || !out.session) throw new Error(out?.detail || '导入原厂会话失败')
      restoredScrollRef.current = false
      setSession(out.session)
      saveUiState({ activeSessionId: out.session.id, scrollTop: 0, pinnedToBottom: true })
      await loadList()
      if (out.hydrated) {
        onNotice?.(`已加载原厂会话「${out.session.title}」（${out.session.messages?.length ?? 0} 条记录）`)
      } else {
        onNotice?.(`已关联原厂会话「${out.session.title}」，发送消息将直接续聊原上下文`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingNativeId('')
      requestAnimationFrame(() => focusComposerIfAppropriate())
    }
  }

  const removeCurrentSession = async () => {
    if (!session?.id || busy) return
    setBusy('delete')
    setError('')
    try {
      await deleteDesktopSession(session.id)
      const list = await loadList()
      if (list.length > 0) {
        await switchSession(list[0].id)
      } else {
        await createFreshSession()
      }
      onNotice?.('已关闭并移除该会话')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const patchSettings = async (patch) => {
    if (!session?.id) return
    setError('')
    try {
      const out = await updateDesktopSession(session.id, patch)
      if (!out?.ok) throw new Error(out?.detail || '更新会话设置失败')
      setSession(out.session)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const [delegationAction, setDelegationAction] = React.useState('')
  const planGate = snapshot?.goalCompletion ? null : snapshot?.planGate
  const planOrigin = planGate?.planRef && (session?.messages ?? []).find((message) => message.role === 'user'
    && message.origin !== 'plan-resume'
    && (message.planProposalId === planGate.proposalId
      || (planGate.resume?.sourceSessionId === session.id && message.id === planGate.resume.sourceMessageId)))
  const renderPlan = () => planGate?.planRef && (
    <ConversationPlan key={planGate.proposalId} gate={planGate} sessionId={session.id}
      canApprove={roleKind === 'commander'} onRefresh={onRefreshProject} />
  )
  const revealInTimeline = (target) => {
    if (!target) return
    const timeline = scrollRef.current
    timeline.scrollTop += target.getBoundingClientRect().top - timeline.getBoundingClientRect().top
    target.querySelector('summary')?.focus({ preventScroll: true })
  }
  const revealTodo = (item) => {
    const timeline = scrollRef.current
    if (!timeline) return
    const selector = item.planProposalId
      ? `[data-concerto-plan="${CSS.escape(item.planProposalId)}"]`
      : `[data-concerto-delegation-task="${CSS.escape(item.taskId)}"]`
    let target = timeline.querySelector(selector)
    if (!target && item.taskId) {
      target = timeline.querySelector('details[data-concerto-project-history]')
      if (target) target.open = true
    }
    revealInTimeline(target)
  }

  const continueDelegationRequest = async (request) => {
    if (!session?.id || delegationAction) return
    setDelegationAction(`continue:${request?.requestId || ''}`)
    setError('')
    try {
      const out = await continueDesktopDelegation(session.id, request?.requestId)
      if (!out?.ok) throw new Error(out?.detail || '继续委派失败')
      onNotice?.(out.taskId ? `已创建任务 ${out.taskId}（${out.status || 'pending'}）` : '委派请求已更新')
      const fresh = await fetchDesktopSession(session.id)
      if (fresh?.ok) setSession(fresh.session)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDelegationAction('')
    }
  }

  const confirmProjectBinding = async (requestId, projectId) => {
    if (!session?.id || delegationAction) return
    setDelegationAction(`binding:${requestId}`)
    setError('')
    try {
      const out = await confirmDesktopProjectBinding(session.id, { requestId, projectId })
      if (!out?.ok) throw new Error(out?.detail || '转交项目失败')
      const result = {
        projectId: out.projectId,
        projectSessionId: out.projectSessionId,
        turnId: out.turnId,
        messageId: out.messageId,
      }
      setSession((prev) => prev ? {
        ...prev,
        messages: (prev.messages ?? []).map((message) => (
          message.bindingRequest?.requestId === requestId
            ? { ...message, bindingRequest: { ...message.bindingRequest, status: 'applied', result } }
            : message
        )),
      } : prev)
      onNotice?.(out.replayed ? '已复用原转交结果' : '原消息已提交到项目会话')
      onOpenProjectSession?.(out.projectId, agent?.id, out.projectSessionId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDelegationAction('')
    }
  }

  const send = async (overrideText = null, resumeMode = 'auto') => {
    if (!session?.id || busy) return
    const text = overrideText !== null ? overrideText : draft
    if (!text.trim()) return
    setBusy('send')
    setError('')
    try {
      const out = await sendDesktopSessionMessage(session.id, { text, resumeMode, ...(overrideText === null && projectConversation ? { mentions: draftMentions } : {}) })
      if (!out?.ok) throw new Error(out?.detail || '发送失败')
      if (overrideText === null) {
        setDraft('')
        setDraftMentions([])
        setCaret(null)
        saveUiState({ draft: '', mentions: [], selectionStart: 0, selectionEnd: 0, pinnedToBottom: true })
      }
      setSession((prev) => mergeSessionSnapshot(prev, out.session))
      loadList().catch(() => {})
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
      requestAnimationFrame(() => focusComposerIfAppropriate())
    }
  }

  const stop = async () => {
    if (!session?.id || busy) return
    setBusy('stop')
    setError('')
    try {
      const out = await cancelDesktopSession(session.id)
      if (!out?.ok) throw new Error(out?.detail || '停止失败')
      setSession(out.session)
      onNotice?.('已停止当前轮次')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
      requestAnimationFrame(() => focusComposerIfAppropriate())
    }
  }

  const respondRequest = async (requestId, payload) => {
    if (!session?.id || busy) return
    setBusy('respond')
    setError('')
    try {
      const out = await respondDesktopSessionRequest(session.id, { requestId, ...payload })
      if (!out?.ok) throw new Error(out?.detail || '回复请求失败')
      setSession(out.session)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const cancelDelegationTask = async (card) => {
    if (!session?.id || !card?.taskId || busy) return
    setBusy('cancel')
    setError('')
    try {
      const out = await cancelDesktopTask({
        sessionId: session.id,
        taskId: card.taskId,
        executionId: card.executionId || undefined,
        reason: '用户在原消息任务卡请求取消',
      })
      if (!out?.ok) throw new Error(out?.detail || '取消任务失败')
      const fresh = await fetchDesktopSession(session.id)
      if (fresh?.ok && fresh.session) setSession(fresh.session)
      onNotice?.(out.state === 'cancelled'
        ? '任务已取消'
        : '已请求取消，等待成员确认停止')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const isRunning = Boolean(session && ['connecting', 'running', 'waiting_approval', 'waiting_input', 'stopping'].includes(session.status))
  const resumeInfo = describeResumeStatus(session)
  const caps = session?.capabilities ?? agent?.connectorCapabilities ?? null
  const pendingReqs = (session?.pendingRequests ?? []).filter((r) => r.status === 'pending')
  const lastUserMsg = [...(session?.messages ?? [])].reverse().find((m) => m.role === 'user' && m.origin !== 'plan-resume')
  const allProjectGroups = React.useMemo(
    () => groupSessionsByProject({ sessions, nativeSessions, hideTempDirs: false }),
    [sessions, nativeSessions],
  )
  const hasRealProject = allProjectGroups.some((g) => !g.isTemp)
  const effectiveHideTemp = hideTempDirs && hasRealProject
  const projectGroups = React.useMemo(
    () => (effectiveHideTemp
      ? groupSessionsByProject({ sessions, nativeSessions, hideTempDirs: true })
      : allProjectGroups),
    [sessions, nativeSessions, effectiveHideTemp, allProjectGroups],
  )
  const hiddenTempCount = allProjectGroups.length - projectGroups.length
  const totalNativeCount = nativeSessions.length

  return (
    <div
      className="cc-session-layout"
      data-concerto-session-pane={contextKey}
      data-session-id={session?.id ?? ''}
      data-session-status={session?.status ?? 'loading'}
      data-sidebar-open={sidebarOpen ? 'true' : 'false'}
    >
      {sidebarOpen ? (
        <aside className="cc-session-sidebar" data-concerto-session-sidebar="true" data-concerto-keep-focus="true">
          <div className="cc-session-sidebar-head">
            <div className="cc-session-sidebar-title">
              <strong>项目与会话</strong>
              {totalNativeCount > 0 ? (
                <span className="cc-badge" data-kind="protocol" title="已从本机原厂进程同步历史线程">
                  原厂 {totalNativeCount}
                </span>
              ) : null}
            </div>
            <div className="cc-chips">
              <button
                type="button"
                className="cc-ghost-btn cc-session-mini-btn"
                data-concerto-action="session-sync-native"
                disabled={nativeLoading}
                title="重新扫描本机原厂项目与历史会话"
                onClick={() => loadNativeHistory(true)}
              >
                {nativeLoading ? '同步中…' : '同步'}
              </button>
              <button
                type="button"
                className="cc-ghost-btn cc-session-mini-btn"
                disabled={Boolean(busy)}
                title="在当前目录新建会话"
                onClick={() => createFreshSession()}
              >
                + 新建
              </button>
            </div>
          </div>

          <div className="cc-session-sidebar-body">
            {projectGroups.length === 0 ? (
              <p className="cc-empty-note cc-session-sidebar-note">
                {nativeLoading ? '正在读取本机历史会话…' : '暂无历史会话，点击上方「+ 新建」开始。'}
              </p>
            ) : projectGroups.map((group) => {
              const isCollapsed = Boolean(collapsedGroups[group.key])
              return (
                <section
                  key={group.key}
                  className="cc-session-group"
                  data-concerto-project-group={group.folderName}
                >
                  <div className="cc-session-group-head">
                    <button
                      type="button"
                      className="cc-session-group-toggle"
                      title={group.cwd || '未指定目录'}
                      onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
                    >
                      <span className="cc-session-group-caret">{isCollapsed ? '▸' : '▾'}</span>
                      <span className="cc-session-group-name">{group.folderName}</span>
                      <span className="cc-inline-hint">{group.items.length}</span>
                    </button>
                    {group.cwd ? (
                      <button
                        type="button"
                        className="cc-session-group-add"
                        title={`在 ${group.folderName} 新建会话`}
                        disabled={Boolean(busy)}
                        onClick={() => createFreshSession(group.cwd)}
                      >
                        +
                      </button>
                    ) : null}
                  </div>
                  {!isCollapsed ? (
                    <div className="cc-session-group-items">
                      {group.items.map((item) => {
                        const isActive = item.kind === 'concerto' && item.id === session?.id
                        const isImporting = item.kind === 'native' && importingNativeId === item.nativeSessionId
                        const isItemRunning = item.kind === 'concerto'
                          && ['connecting', 'running', 'waiting_approval', 'waiting_input'].includes(item.status)
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className="cc-session-item"
                            data-active={isActive ? 'true' : 'false'}
                            data-kind={item.kind}
                            data-concerto-session-item={item.kind === 'native' ? item.nativeSessionId : item.id}
                            disabled={Boolean(importingNativeId)}
                            title={item.title}
                            onClick={() => {
                              if (item.kind === 'native') {
                                openNativeSession(item)
                              } else {
                                switchSession(item.id)
                              }
                            }}
                          >
                            <span className="cc-session-item-row">
                              <span className="cc-session-item-title">
                                {isImporting ? '正在加载历史…' : item.title}
                              </span>
                              <span className="cc-session-item-meta">
                                {formatShortDate(item.updatedAt)}
                              </span>
                            </span>
                            <span className="cc-session-item-sub">
                              {item.kind === 'native' ? (
                                <span className="cc-session-origin-tag" data-kind="native">原厂</span>
                              ) : isItemRunning ? (
                                <span className="cc-session-origin-tag" data-kind="live">运行中</span>
                              ) : (
                                <span className="cc-session-origin-tag" data-kind="local">
                                  {item.messageCount > 0 ? `${item.messageCount} 条` : '新会话'}
                                </span>
                              )}
                              {item.nativeSessionId ? (
                                <span className="cc-inline-hint">{item.nativeSessionId.slice(0, 8)}</span>
                              ) : null}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </section>
              )
            })}
          </div>

          <div className="cc-session-sidebar-foot">
            {hiddenTempCount > 0 ? (
              <button
                type="button"
                className="cc-ghost-btn cc-session-mini-btn"
                onClick={() => setHideTempDirs(false)}
              >
                显示临时目录（{hiddenTempCount}）
              </button>
            ) : (hasRealProject && allProjectGroups.some((g) => g.isTemp) ? (
              <button
                type="button"
                className="cc-ghost-btn cc-session-mini-btn"
                onClick={() => setHideTempDirs(true)}
              >
                隐藏临时目录
              </button>
            ) : null)}
            {nativeError ? (
              <span className="cc-inline-hint" title={nativeError}>原厂列表暂不可用</span>
            ) : (!nativeSupported ? (
              <span className="cc-inline-hint">当前连接器仅保留 Concerto 会话</span>
            ) : null)}
          </div>
        </aside>
      ) : null}

      <div className="cc-session" data-concerto-project-status={mode === 'project' && project?.runId ? 'true' : undefined}>
        <div className="cc-session-bar" data-concerto-keep-focus="true">
          {mode === 'project' ? (
            <span className="cc-project-conversation-title">{session?.title || agent?.name}</span>
          ) : <div className="cc-session-bar-group">
            <button
              type="button"
              className="cc-ghost-btn cc-session-mini-btn"
              data-concerto-action="session-toggle-sidebar"
              aria-pressed={sidebarOpen}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              {sidebarOpen ? '收起历史' : `项目与历史${totalNativeCount > 0 ? ` (${totalNativeCount})` : ''}`}
            </button>
            <select
              className="cc-session-select"
              aria-label="选择会话"
              data-concerto-session-select="true"
              value={session?.id ?? ''}
              onChange={(e) => switchSession(e.target.value)}
            >
              {sessions.map((item, idx) => (
                <option key={item.id} value={item.id}>
                  {`${item.title ? item.title.slice(0, 20) : `会话 ${sessions.length - idx}`}${item.nativeSessionId ? ` · ${item.nativeSessionId.slice(0, 8)}` : ''}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="cc-ghost-btn cc-session-mini-btn"
              data-concerto-action="session-new"
              disabled={Boolean(busy)}
              onClick={() => createFreshSession()}
            >
              + 新建
            </button>
            {sessions.length > 1 ? (
              <button
                type="button"
                className="cc-ghost-btn cc-session-mini-btn"
                data-concerto-action="session-delete"
                disabled={Boolean(busy)}
                onClick={removeCurrentSession}
              >
                删除
              </button>
            ) : null}
          </div>}

        <div className="cc-session-bar-group">
          <span
            className="cc-badge"
            data-kind={isRunning ? 'mcp' : (session?.status === 'error' ? 'lite' : 'protocol')}
            data-concerto-session-status-badge="true"
          >
            {STATUS_TEXT[session?.status] ?? session?.status ?? '加载中'}
          </span>
          <span
            className="cc-badge"
            data-kind={resumeInfo.tone === 'error' ? 'lite' : (resumeInfo.tone === 'live' || resumeInfo.tone === 'ready' ? 'protocol' : 'mcp')}
            data-concerto-resume-state={session?.resumeState ?? 'new'}
            title={resumeInfo.detail}
          >
            {resumeInfo.label}
          </span>
          {mode === 'project' && roleKind ? (
            <span className="cc-badge" data-kind="mcp" title="项目席位已自动绑定受管 Concerto 工具与工作目录">
              {roleKind === 'commander' ? '指挥者工具已授权' : (roleKind === 'reviewer' ? '审查只读授权' : '工作者工具已授权')}
            </span>
          ) : null}
        </div>

        <div className="cc-session-bar-group cc-session-bar-right">
          {mode === 'project' ? (
            <span className="cc-session-cwd" title={session?.cwd || project?.cwd || ''}>
              目录：{session?.cwd || project?.cwd || '未设置'}
            </span>
          ) : (
            <button
              type="button"
              className="cc-ghost-btn cc-session-mini-btn cc-session-cwd-btn"
              disabled={isRunning || !hasNativeBridge()}
              title={session?.cwd ? `工作目录：${session.cwd}` : '选择工作目录'}
              onClick={async () => {
                const picked = await pickDirectory()
                if (picked) patchSettings({ cwd: picked })
              }}
            >
              目录：{session?.cwd ? session.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : '默认'}
            </button>
          )}
          {projectConversation ? (
            <span className="cc-session-cwd" title="项目消息使用只读上下文。授权的执行任务在独立工作区写入。">协作写入使用隔离工作区</span>
          ) : <select
            className="cc-session-select"
            aria-label="沙盒权限"
            disabled={isRunning || roleKind === 'reviewer'}
            value={session?.sandbox ?? 'workspace-write'}
            onChange={(e) => patchSettings({ sandbox: e.target.value })}
          >
            <option value="workspace-write">工作区可写</option>
            <option value="read-only">只读沙盒</option>
            <option value="danger-full-access">完全权限</option>
          </select>}
          <select
            className="cc-session-select"
            aria-label="审批策略"
            disabled={isRunning}
            value={session?.approvals ?? 'ask'}
            onChange={(e) => patchSettings({ approvals: e.target.value })}
          >
            <option value="ask">执行前询问</option>
            <option value="accept">自动批准</option>
            <option value="decline">拒绝写操作</option>
          </select>
        </div>
      </div>

      {mode === 'project' && project?.runId ? (
        <ProjectStatusBar
          project={project}
          snapshot={snapshot}
          members={members}
          sessionId={session?.id}
          onOpenTodo={revealTodo}
        />
      ) : null}

      <div
        className="cc-session-timeline"
        ref={scrollRef}
        onScroll={onTimelineScroll}
        data-concerto-session-timeline="true"
      >
        {loading ? (
          <div className="cc-session-empty">
            <p className="cc-empty-note">正在加载 {agent?.name ?? agent?.id} 会话…</p>
          </div>
        ) : !session ? (
          <div className="cc-session-empty">
            <p className="cc-dock-empty-title">会话初始化失败</p>
            <p className="cc-inline-error">{error || '无法连接本地协议服务'}</p>
          </div>
        ) : (
          <ConversationArtifactReader sessionId={session.id}>
            {project?.runId && snapshot?.tasks?.length > 0 && (
              <>
                <ConversationExecutionMap key={`map:${session.id}`} sessionId={project.sessionId} snapshot={snapshot}
                  onSelectTask={(taskId) => {
                    const task = scrollRef.current?.querySelector(`[data-concerto-delegation-task="${CSS.escape(taskId)}"]`)
                    revealInTimeline(task)
                  }} />
                <ProjectHistory key={session.id} sessionId={session.id} fileSessionId={project.sessionId} roleKind={roleKind}
                  snapshot={snapshot} onRefresh={onRefreshProject} onCancelTask={cancelDelegationTask} cancelBusy={busy === 'cancel'} />
              </>
            )}
            {!planOrigin && renderPlan()}
            {!probeState.loading && probeState.ok === false ? (
              <div className="cc-session-banner" data-concerto-protocol-setup="true" data-concerto-keep-focus="true">
                <div className="cc-session-request-head">
                  <span className="cc-badge" data-kind="lite">
                    {probeState.bound === false ? '未绑定统一协议' : protocolProbeLabel(probeState, { bound: probeState.bound !== false })}
                  </span>
                  <strong className="cc-session-request-title">{agent?.name ?? agent?.id} · 统一协议接入引导</strong>
                </div>
                <p className="cc-session-request-note">
                  {probeState.detail || '当前端尚未检测到可用的本地协议进程，可立即绑定本地 ACP / CLI 命令或 OpenAI 兼容 API（DeepSeek / 豆包方舟 / Gemini / OpenRouter / Ollama）。'}
                </p>
                <div className="cc-chips">
                  {typeof onConfigureProtocol === 'function' && !agent?.customConnector ? (
                    <button
                      type="button"
                      className="cc-primary-btn"
                      data-concerto-action="configure-protocol"
                      onClick={() => onConfigureProtocol(agent)}
                    >
                      绑定协议 / API
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cc-ghost-btn"
                    data-concerto-action="reprobe-protocol"
                    onClick={() => runProtocolProbe(true)}
                  >
                    重新检测
                  </button>
                  {typeof onOpenNativeApp === 'function' ? (
                    <button
                      type="button"
                      className="cc-ghost-btn"
                      data-concerto-action="fallback-native-app"
                      onClick={onOpenNativeApp}
                    >
                      打开原厂桌面窗口
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {(session.messages ?? []).length === 0 ? (
              <div className="cc-session-empty" data-concerto-session-empty="true">
                <p className="cc-dock-empty-title">{projectConversation ? '开始聊这个项目' : (agent?.name ?? agent?.id)}</p>
                <p className="cc-empty-note">
                  {mode === 'project'
                    ? (projectConversation ? '输入 @ 可点名角色，也可以直接说想请谁帮忙。' : `此对话使用「${project?.name ?? ''}」的本地目录。`)
                    : '由 Concerto 直接承载多轮对话、流式进度、审批与停止；切换其他 Agent 时后台继续运行，草稿与滚动位置自动保留。'}
                </p>
                {caps && !projectConversation ? (
                  <div className="cc-chips">
                    {caps.streaming ? <span className="cc-chip">流式输出</span> : null}
                    {caps.resume ? <span className="cc-chip">跨重启恢复</span> : <span className="cc-chip">暂不支持恢复</span>}
                    {caps.approval ? <span className="cc-chip">原生审批</span> : null}
                    {caps.cancel ? <span className="cc-chip">可随时停止</span> : null}
                    {caps.dynamicTools && (mode !== 'project' || roleKind) ? <span className="cc-chip">受管工具桥</span> : null}
                  </div>
                ) : null}
              </div>
            ) : (
              (session.messages ?? []).filter((msg) => !(msg.role === 'user' && msg.origin === 'plan-resume')).map((msg) => (
                <article
                  key={msg.id}
                  className="cc-session-msg"
                  data-concerto-msg-role={msg.role}
                  data-concerto-msg-status={msg.status}
                >
                  <header className="cc-session-msg-head">
                    {msg.speaker && <AgentGlyph agentId={msg.speaker.id} avatar={msg.speaker.avatar} size={22} />}
                    <strong>
                      {msg.role === 'user' ? '你' : (msg.role === 'system' ? '系统通知' : (msg.speaker?.name ?? agent?.name ?? agent?.id))}
                    </strong>
                    {msg.role === 'user' && msg.mentions?.map((mention) => <span className="cc-chip" key={mention.start}>@{mention.name}</span>)}
                    <span className="cc-inline-hint">{formatClock(msg.createdAt)}</span>
                    {msg.status === 'streaming' ? (
                      <span className="cc-badge" data-kind="mcp">
                        {PHASE_TEXT[session.phase] || '生成中…'}
                      </span>
                    ) : msg.status === 'interrupted' ? (
                      <span className="cc-badge" data-kind="lite">已停止</span>
                    ) : msg.status === 'error' ? (
                      <span className="cc-badge" data-kind="lite">出错</span>
                    ) : null}
                  </header>

                  {Array.isArray(msg.toolEvents) && msg.toolEvents.length > 0 ? (
                    <div className="cc-session-tools" data-concerto-session-tools="true">
                      {msg.toolEvents.map((ev) => (
                        <details key={ev.id} className="cc-session-tool-item">
                          <summary className="cc-session-tool-summary">
                            <span className="cc-badge" data-kind={ev.status === 'failed' ? 'lite' : (ev.status === 'completed' ? 'protocol' : 'mcp')}>
                              {ev.kind === 'command' ? '命令' : (ev.kind === 'file' ? '文件' : (ev.kind === 'concerto_tool' ? '协作工具' : '进度'))}
                            </span>
                            <span className="cc-session-tool-title">{ev.title}</span>
                            {Number.isInteger(ev.exitCode) ? (
                              <span className="cc-inline-hint">exit {ev.exitCode}</span>
                            ) : null}
                          </summary>
                          {ev.output ? <pre className="cc-session-code">{ev.output}</pre> : null}
                        </details>
                      ))}
                    </div>
                  ) : null}

                  {msg.text ? (
                    <div className="cc-session-msg-body">{msg.text}</div>
                  ) : msg.status === 'streaming' ? (
                    <div className="cc-session-msg-body cc-empty-note">{PHASE_TEXT[session.phase] || '等待模型输出…'}</div>
                  ) : null}

                  {msg.error ? <p className="cc-inline-error">{msg.error}</p> : null}

                  {msg.id === planOrigin?.id && renderPlan()}
                  {msg.consultations?.map((record) => <ConsultationCard key={record.id} record={record} />)}
                  {Array.isArray(msg.delegations) ? msg.delegations.map((card) => (
                    <DelegationTaskCard
                      key={card.taskId}
                      card={card}
                      sessionId={session.id}
                      fileSessionId={project?.sessionId}
                      actionControls={roleKind === 'commander' ? (
                        <ConversationTaskControls snapshot={snapshot} taskId={card.taskId} sessionId={session.id} onRefresh={onRefreshProject} />
                      ) : null}
                      onCancelTask={roleKind === 'commander' ? () => cancelDelegationTask(card) : undefined}
                      cancelBusy={busy === 'cancel'}
                    />
                  )) : null}

                  {msg.delegationRequest ? (
                    <DelegationRequestCard
                      request={msg.delegationRequest}
                      busy={delegationAction === `continue:${msg.delegationRequest.requestId}`}
                      onContinue={() => continueDelegationRequest(msg.delegationRequest)}
                    />
                  ) : null}

                  {msg.bindingRequest ? (
                    <ProjectBindingCard
                      request={msg.bindingRequest}
                      busy={delegationAction === `binding:${msg.bindingRequest.requestId}`}
                      onConfirm={confirmProjectBinding}
                      onCreateProject={() => onCreateProject?.()}
                      onOpenProjectSession={(projectId, projectSessionId) => onOpenProjectSession?.(projectId, agent?.id, projectSessionId)}
                    />
                  ) : null}
                </article>
              ))
            )}

            {pendingReqs.map((req) => (
              req.kind === 'question' ? (
                <QuestionCard key={req.requestId} req={req} busy={Boolean(busy)} onRespond={respondRequest} />
              ) : (
                <ApprovalCard key={req.requestId} req={req} busy={Boolean(busy)} onRespond={respondRequest} />
              )
            ))}

            {(session.lastError || session.resumeState === 'failed') ? (
              <div className="cc-session-banner" data-concerto-session-banner="true" data-concerto-keep-focus="true">
                <p className="cc-inline-error">{session.lastError || resumeInfo.detail}</p>
                <div className="cc-chips">
                  {resumeInfo.canRetryResume && lastUserMsg ? (
                    <button
                      type="button"
                      className="cc-ghost-btn"
                      data-concerto-action="session-retry-resume"
                      disabled={Boolean(busy)}
                      onClick={() => send(lastUserMsg.text, 'retry_resume')}
                    >
                      重试恢复原会话
                    </button>
                  ) : null}
                  {lastUserMsg && session.resumeState === 'failed' ? (
                    <button
                      type="button"
                      className="cc-primary-btn"
                      data-concerto-action="session-resend-fresh"
                      disabled={Boolean(busy)}
                      onClick={() => send(lastUserMsg.text, 'fresh')}
                    >
                      以新会话重新发送
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cc-ghost-btn"
                    data-concerto-action="session-banner-new"
                    disabled={Boolean(busy)}
                    onClick={() => createFreshSession()}
                  >
                    新建会话
                  </button>
                </div>
              </div>
            ) : null}
          </ConversationArtifactReader>
        )}
      </div>

      <div className="cc-session-composer" data-concerto-session-composer="true">
        {suggestions.length > 0 && (
          <div className="cc-mention-list" id={mentionListId} role="group" aria-label="点名角色">
            {suggestions.map((role, index) => (
              <button type="button" key={role.id} aria-pressed={index === activeSuggestion} disabled={draftMentions.length >= 16}
                onMouseDown={(event) => event.preventDefault()} onClick={() => insertMention(role)}>
                <AgentGlyph agentId={role.id} avatar={role.avatar} connector={role.connectorId} size={24} />
                <span>{role.name}</span>
                {role.agentName && role.agentName !== role.name && <small>{role.agentName}</small>}
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={composerRef}
          className="cc-input cc-session-input"
          rows={2}
          value={draft}
          disabled={loading || !session}
          data-concerto-session-input="true"
          aria-label={projectConversation ? '项目消息' : '消息'}
          aria-controls={suggestions.length ? mentionListId : undefined}
          placeholder={projectConversation ? '聊聊这个项目，输入 @ 点名角色' : `向 ${agent?.name ?? agent?.id ?? 'Agent'} 发送消息…（Enter 发送，Shift+Enter 换行）`}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => {
            composingRef.current = false
            lastCompositionEndRef.current = performance.now()
          }}
          onChange={(e) => {
            const val = e.target.value
            const mentions = remapDraftMentions(draft, val, draftMentions)
            setDraft(val)
            setDraftMentions(mentions)
            setCaret(e.target.selectionStart)
            setMentionIndex(0)
            setClosedMention('')
            saveUiState({ draft: val, mentions, selectionStart: e.target.selectionStart, selectionEnd: e.target.selectionEnd })
          }}
          onSelect={(e) => syncSelection(e.target)}
          onKeyUp={(e) => syncSelection(e.target)}
          onKeyDown={(e) => {
            if (suggestions.length && !composingRef.current && !e.nativeEvent?.isComposing && e.keyCode !== 229) {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setClosedMention(mentionKey)
                return
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const direction = e.key === 'ArrowDown' ? 1 : -1
                setMentionIndex((activeSuggestion + direction + suggestions.length) % suggestions.length)
                return
              }
            }
            if (!shouldSubmitOnKeyDown({
              key: e.key,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              isComposing: e.nativeEvent?.isComposing,
              keyCode: e.keyCode,
              composingRef: composingRef.current,
              lastCompositionEndMs: lastCompositionEndRef.current,
              nowMs: performance.now(),
            })) return
            e.preventDefault()
            if (suggestions.length) {
              if (draftMentions.length < 16) insertMention(suggestions[activeSuggestion])
              return
            }
            if (!isRunning && draft.trim()) send()
          }}
        />
        <div className="cc-session-composer-foot">
          <span className="cc-inline-hint">
            {error
              ? <span className="cc-inline-error" role="alert">{error}</span>
              : (isRunning
                ? (PHASE_TEXT[session?.phase] || '运行中：切换到其他 Agent 不会中断当前执行')
                : 'Enter 发送 · Shift+Enter 换行 · 微软拼音选词 Enter 不误发')}
          </span>
          <div className="cc-chips">
            {isRunning ? (
              <button
                type="button"
                className="cc-ghost-btn"
                data-concerto-action="session-stop"
                disabled={busy === 'stop'}
                onClick={stop}
              >
                {busy === 'stop' ? '停止中…' : '停止'}
              </button>
            ) : null}
            <button
              type="button"
              className="cc-primary-btn"
              data-concerto-action="session-send"
              disabled={loading || !session || isRunning || busy === 'send' || !draft.trim()}
              onClick={() => send()}
            >
              {busy === 'send' ? '发送中…' : '发送'}
            </button>
          </div>
        </div>
      </div>
      </div>
    </div>
  )
}
