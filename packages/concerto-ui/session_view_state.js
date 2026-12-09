/**
 * 统一会话前端纯逻辑层（零 React / DOM 依赖，可直接被 node:test 单测）。
 *
 * 覆盖：
 * 1. 中文输入法（微软拼音等）组合态 Enter 拦截，防选词上屏误发；
 * 2. 跨会话 A → B → A 切换的草稿、阅读位置（scrollTop / pinnedToBottom）与光标选区缓存；
 * 3. Alt+Tab / 最小化恢复后的焦点归属判定（尊重弹窗、抽屉、审批卡片与筛选控件焦点）；
 * 4. SSE 会话事件按 sessionId 严格归属与状态归约；
 * 5. 恢复状态与能力边界诚实展示。
 */

const STORAGE_KEY = 'concerto.sessionUi.v1'
const COMPOSITION_GRACE_MS = 60

/**
 * 判断输入框的 Enter 按键是否应提交发送。
 * 微软拼音在 Windows Chromium 上确认候选词时可能触发：
 * - `isComposing === true`
 * - `keyCode === 229`
 * - 或在 `compositionend` 后数十毫秒内补发一次 `Enter`
 */
export function shouldSubmitOnKeyDown({
  key = '',
  shiftKey = false,
  ctrlKey = false,
  metaKey = false,
  altKey = false,
  isComposing = false,
  keyCode = 0,
  composingRef = false,
  lastCompositionEndMs = -Infinity,
  nowMs = 0,
} = {}) {
  if (key !== 'Enter') return false
  if (shiftKey || ctrlKey || metaKey || altKey) return false
  if (isComposing === true || composingRef === true) return false
  if (keyCode === 229) return false
  if (Number.isFinite(lastCompositionEndMs) && nowMs - lastCompositionEndMs < COMPOSITION_GRACE_MS) {
    return false
  }
  return true
}

/**
 * 决定是否把键盘焦点自动交还给会话输入框。
 * 打开弹窗/抽屉，或用户正在操作审批卡片、提问卡片、筛选/设置控件时，保持当前控件焦点不抢焦。
 */
export function shouldRestoreComposerFocus({
  activeElement = null,
  composerEl = null,
  modalOpen = false,
  drawerOpen = false,
} = {}) {
  if (!composerEl || modalOpen || drawerOpen) return false
  if (composerEl.disabled) return false
  if (!activeElement) return true
  if (activeElement === composerEl) return true
  const tag = String(activeElement.tagName || '').toUpperCase()
  if (tag === 'BODY' || tag === 'HTML') return true
  if (typeof activeElement.closest === 'function') {
    if (activeElement.closest('[data-concerto-keep-focus="true"], dialog, [role="dialog"], .cc-config-drawer, .cc-session-request')) {
      return false
    }
  }
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return false
  return true
}

/**
 * 按上下文键（如 `hub:codex`、`project:p1:opencode`）保存草稿、滚动位置、光标选区和当前选中 sessionId。
 */
export function createSessionUiStateStore({ storage = null } = {}) {
  const memory = new Map()

  const readPersisted = () => {
    if (!storage || typeof storage.getItem !== 'function') return {}
    try {
      const raw = storage.getItem(STORAGE_KEY)
      const parsed = raw ? JSON.parse(raw) : {}
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  const writePersisted = (map) => {
    if (!storage || typeof storage.setItem !== 'function') return
    try {
      const out = {}
      for (const [key, val] of map.entries()) {
        out[key] = {
          draft: typeof val.draft === 'string' ? val.draft : '',
          mentions: Array.isArray(val.mentions) ? val.mentions : [],
          activeSessionId: typeof val.activeSessionId === 'string' ? val.activeSessionId : '',
        }
      }
      storage.setItem(STORAGE_KEY, JSON.stringify(out))
    } catch { /* ignore quota/privacy errors */ }
  }

  const initial = readPersisted()
  for (const [key, val] of Object.entries(initial)) {
    if (!val || typeof val !== 'object') continue
    memory.set(key, {
      draft: typeof val.draft === 'string' ? val.draft : '',
      mentions: Array.isArray(val.mentions) ? val.mentions : [],
      scrollTop: 0,
      pinnedToBottom: true,
      selectionStart: null,
      selectionEnd: null,
      activeSessionId: typeof val.activeSessionId === 'string' ? val.activeSessionId : '',
    })
  }

  const get = (contextKey) => {
    const key = String(contextKey || '')
    const hit = memory.get(key)
    if (hit) return { ...hit }
    return {
      draft: '',
      mentions: [],
      scrollTop: 0,
      pinnedToBottom: true,
      selectionStart: null,
      selectionEnd: null,
      activeSessionId: '',
    }
  }

  const patch = (contextKey, partial = {}) => {
    const key = String(contextKey || '')
    if (!key) return get('')
    const prev = get(key)
    const next = {
      ...prev,
      ...(typeof partial.draft === 'string' ? { draft: partial.draft } : {}),
      ...(Array.isArray(partial.mentions) ? { mentions: partial.mentions } : {}),
      ...(Number.isFinite(partial.scrollTop) ? { scrollTop: Math.max(0, partial.scrollTop) } : {}),
      ...(typeof partial.pinnedToBottom === 'boolean' ? { pinnedToBottom: partial.pinnedToBottom } : {}),
      ...(partial.selectionStart === null || Number.isInteger(partial.selectionStart) ? { selectionStart: partial.selectionStart } : {}),
      ...(partial.selectionEnd === null || Number.isInteger(partial.selectionEnd) ? { selectionEnd: partial.selectionEnd } : {}),
      ...(typeof partial.activeSessionId === 'string' ? { activeSessionId: partial.activeSessionId } : {}),
    }
    memory.set(key, next)
    if (typeof partial.draft === 'string' || typeof partial.activeSessionId === 'string') {
      writePersisted(memory)
    }
    return { ...next }
  }

  return { get, patch }
}

/** 渲染进程共享实例：A → B → A 切换时即使组件重新挂载也完整保留草稿与滚动位置。 */
export const sharedSessionUiStore = createSessionUiStateStore({
  storage: typeof globalThis !== 'undefined' ? (globalThis.localStorage ?? null) : null,
})

/**
 * 合并一张委派任务卡：同一 taskId 只保留一份，较旧的迟到事件不得覆盖新状态。
 */
export function mergeDelegationCard(list, card) {
  if (!card?.taskId) return Array.isArray(list) ? list : []
  const current = Array.isArray(list) ? list : []
  const index = current.findIndex((item) => item.taskId === card.taskId)
  if (index < 0) return [...current, card]
  const previous = current[index]
  if (previous?.updatedAt && card?.updatedAt && String(card.updatedAt) < String(previous.updatedAt)) return current
  const next = [...current]
  next[index] = { ...previous, ...card }
  return next
}

function withDelegationCards(messages, cards) {
  if (!Array.isArray(cards) || cards.length === 0) return messages
  return (messages ?? []).map((message) => {
    if (message.role !== 'user' || !message.turnId) return message
    const incoming = cards.filter((card) => card?.turnId === message.turnId)
    if (incoming.length === 0) return message
    let list = Array.isArray(message.delegations) ? message.delegations : []
    for (const card of incoming) list = mergeDelegationCard(list, card)
    return { ...message, delegations: list }
  })
}

function withMessageLink(messages, event, key) {
  const request = event?.request
  if (!request) return messages
  return (messages ?? []).map((message) => {
    if (message.id === event.messageId || (!event.messageId && message.turnId === event.turnId)) {
      return { ...message, [key]: request }
    }
    return message
  })
}

export function mergeSessionSnapshot(previous, incoming) {
  if (!previous || !incoming || previous.id !== incoming.id) return incoming
  const prevByMessage = new Map((previous.messages ?? []).map((m) => [m.id, m]))
  const prevByTurn = new Map((previous.messages ?? []).map((m) => [m.turnId, m]))
  return {
    ...incoming,
    messages: (incoming.messages ?? []).map((message) => {
      const old = prevByMessage.get(message.id) ?? prevByTurn.get(message.turnId)
      if (!old) return message
      let delegations = message.delegations
      if (Array.isArray(old.delegations) && old.delegations.length > 0) {
        delegations = Array.isArray(delegations) ? delegations : []
        for (const card of old.delegations) delegations = mergeDelegationCard(delegations, card)
      }
      return {
        ...message,
        ...(old.consultations?.length ? {
          consultations: old.consultations.reduce(mergeConsultation, message.consultations ?? []),
        } : {}),
        ...(delegations?.length ? { delegations } : {}),
        ...(!message.delegationRequest && old.delegationRequest ? { delegationRequest: old.delegationRequest } : {}),
        ...(!message.planProposalId && old.planProposalId ? { planProposalId: old.planProposalId } : {}),
        ...(!message.bindingRequest && old.bindingRequest ? { bindingRequest: old.bindingRequest } : {}),
      }
    }),
  }
}

/**
 * 将单条 SSE 事件归约到当前会话对象。
 * 强约束：如果事件的 `sessionId` 不匹配当前会话，原样返回，杜绝串话与审批串归属。
 */
export function applySessionEvent(session, event) {
  if (!session || !event || typeof event !== 'object') return session
  if (event.sessionId && event.sessionId !== session.id) return session

  const type = String(event.type || '')

  if (type === 'consultation.updated' && event.consultation) {
    return {
      ...session,
      messages: (session.messages ?? []).map((message) => message.id === event.messageId
        ? { ...message, consultations: mergeConsultation(message.consultations ?? [], event.consultation) }
        : message),
    }
  }

  if (type === 'delegation.updated') {
    const messages = withDelegationCards(session.messages ?? [], event.cards)
    return messages === session.messages ? session : { ...session, messages }
  }

  if (type === 'delegation.request.updated') {
    return { ...session, messages: withMessageLink(session.messages ?? [], event, 'delegationRequest') }
  }

  if (type === 'plan.proposal.linked') {
    return { ...session, messages: withMessageLink(session.messages ?? [], { ...event, request: event.proposalId }, 'planProposalId') }
  }

  if (type === 'binding.requested' || type === 'binding.applied') {
    return { ...session, messages: withMessageLink(session.messages ?? [], event, 'bindingRequest') }
  }

  if (type === 'turn.started') {
    const msgs = [...(session.messages ?? [])]
    for (const incoming of [event.userMessage, event.assistantMessage]) {
      if (incoming?.id && !msgs.some((m) => m.id === incoming.id)) msgs.push(incoming)
    }
    return {
      ...session,
      ...(event.session ?? {}),
      messages: msgs,
    }
  }

  if (type === 'session.phase') {
    return {
      ...session,
      phase: event.phase ?? session.phase,
      ...(event.status ? { status: event.status } : {}),
    }
  }

  if (type === 'session.state') {
    return {
      ...session,
      ...(event.session ?? {}),
      messages: session.messages ?? [],
    }
  }

  if (type === 'message.delta') {
    const delta = typeof event.delta === 'string' ? event.delta : ''
    if (!delta) return session
    const msgs = (session.messages ?? []).map((m) => (
      m.id === event.messageId
        ? { ...m, text: `${m.text || ''}${delta}`, status: 'streaming' }
        : m
    ))
    return { ...session, status: session.status === 'connecting' ? 'running' : session.status, messages: msgs }
  }

  if (type === 'message.updated') {
    const msgs = (session.messages ?? []).map((m) => (
      m.id === event.messageId
        ? { ...m, text: typeof event.text === 'string' ? event.text : m.text }
        : m
    ))
    return { ...session, messages: msgs }
  }

  if (type === 'message.system' && event.message) {
    const msgs = [...(session.messages ?? [])]
    if (!msgs.some((m) => m.id === event.message.id)) msgs.push(event.message)
    return { ...session, messages: msgs }
  }

  if (type === 'tool.event' && event.event) {
    const msgs = (session.messages ?? []).map((m) => {
      if (m.id !== event.messageId) return m
      const existing = Array.isArray(m.toolEvents) ? m.toolEvents : []
      if (existing.some((item) => item.id === event.event.id)) return m
      return { ...m, toolEvents: [...existing, event.event] }
    })
    return { ...session, messages: msgs }
  }

  if (type === 'request.created' && event.request) {
    const reqs = [...(session.pendingRequests ?? []).filter((r) => r.requestId !== event.request.requestId), event.request]
    return {
      ...session,
      status: event.request.kind === 'question' ? 'waiting_input' : 'waiting_approval',
      pendingRequests: reqs,
    }
  }

  if (type === 'request.resolved' && event.requestId) {
    const reqs = (session.pendingRequests ?? []).map((r) => (
      r.requestId === String(event.requestId)
        ? { ...r, status: 'resolved', decision: event.decision ?? r.decision, optionId: event.optionId ?? r.optionId }
        : r
    ))
    const stillPending = reqs.some((r) => r.status === 'pending')
    return {
      ...session,
      ...(event.session ?? {}),
      status: stillPending ? session.status : (event.session?.status ?? 'running'),
      pendingRequests: reqs,
      messages: session.messages ?? [],
    }
  }

  if (type === 'turn.completed' || type === 'turn.settled') {
    const msgs = (session.messages ?? []).map((m) => {
      if (m.id !== event.messageId || m.status !== 'streaming') return m
      if (type === 'turn.completed') return { ...m, status: 'completed' }
      const st = event.result?.status
      if (st === 'interrupted') return { ...m, status: 'interrupted' }
      if (event.result?.ok) return { ...m, status: 'completed' }
      return { ...m, status: 'error', error: event.result?.detail || m.error || '执行未正常完成' }
    })
    return {
      ...session,
      ...(event.session ?? {}),
      messages: msgs,
    }
  }

  return session
}

function mergeConsultation(list, record) {
  const current = list.find((item) => item.id === record.id)
  if (!current) return [...list, record]
  if (current.updatedAt > record.updatedAt || (current.status !== 'running' && record.status === 'running')) return list
  return list.map((item) => item.id === record.id ? record : item)
}

/** 根据后端实际能力与状态生成诚实的恢复状态说明。 */
export function describeResumeStatus(session) {
  if (!session) return { tone: 'idle', label: '未初始化', detail: '', canRetryResume: false, canReset: false }
  const supportsResume = session.capabilities?.resume === true
  if (session.resumeState === 'resumed') {
    return {
      tone: 'live',
      label: '已恢复原会话',
      detail: session.resumeDetail || `已接续原生会话 ${session.nativeSessionId ?? ''}`,
      canRetryResume: false,
      canReset: true,
    }
  }
  if (session.resumeState === 'failed') {
    return {
      tone: 'error',
      label: '恢复失败',
      detail: session.resumeDetail || '原会话恢复失败，历史已保留',
      canRetryResume: supportsResume && Boolean(session.nativeSessionId),
      canReset: true,
    }
  }
  if (!supportsResume || session.resumeState === 'unsupported') {
    return {
      tone: 'warn',
      label: '不支持恢复',
      detail: session.resumeDetail || '当前连接器不支持跨重启恢复，仅保留本地历史',
      canRetryResume: false,
      canReset: true,
    }
  }
  if (session.resumeState === 'ready' && session.nativeSessionId) {
    return {
      tone: 'ready',
      label: session.connected ? '原生会话已绑定' : '可恢复原会话',
      detail: session.resumeDetail || `原生标识：${session.nativeSessionId.slice(0, 12)}`,
      canRetryResume: false,
      canReset: true,
    }
  }
  return {
    tone: 'idle',
    label: '新会话',
    detail: session.resumeDetail || '首轮完成后支持跨重启恢复',
    canRetryResume: false,
    canReset: false,
  }
}

/* ------------------------------------------------------------------ */
/* 项目（cwd）分组与原生历史线程合并（对齐 T3 Code / Codex 左侧栏体验）    */
/* ------------------------------------------------------------------ */

export function normalizeProjectPathKey(cwd) {
  const raw = typeof cwd === 'string' ? cwd.trim() : ''
  if (!raw) return '__no_cwd__'
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (!trimmed) return raw.toLowerCase()
  return trimmed.replace(/\\/g, '/').toLowerCase()
}

export function isTempProjectPath(cwd) {
  const normalized = normalizeProjectPathKey(cwd)
  if (normalized === '__no_cwd__') return false
  return /(?:^|\/)(?:temp|tmp)(?:\/|$)/i.test(normalized)
    || /\/appdata\/local\/temp(?:\/|$)/i.test(normalized)
    || /concerto-(?:smoke|test|accept|verify|phase|probe|demo)/i.test(normalized)
}

export function folderDisplayName(cwd) {
  const raw = typeof cwd === 'string' ? cwd.trim().replace(/[\\/]+$/, '') : ''
  if (!raw) return '未指定目录'
  const parts = raw.split(/[\\/]+/).filter(Boolean)
  if (parts.length === 0) return raw
  return parts[parts.length - 1]
}

/**
 * 将 Concerto 已持久化会话与原厂历史线程（如 Codex `thread/list`、OpenCode `session/list`）
 * 合并并按项目工作目录（cwd）分组。已导入 Concerto 的原厂线程自动去重，不重复列出。
 */
export function groupSessionsByProject({
  sessions = [],
  nativeSessions = [],
  hideTempDirs = false,
} = {}) {
  const byNativeId = new Set()
  const groups = new Map()

  const ensureGroup = (cwd) => {
    const key = normalizeProjectPathKey(cwd)
    let group = groups.get(key)
    if (!group) {
      const cleanCwd = typeof cwd === 'string' ? cwd.trim() : ''
      group = {
        key,
        cwd: cleanCwd,
        folderName: folderDisplayName(cleanCwd),
        isTemp: isTempProjectPath(cleanCwd),
        latestUpdatedAt: '',
        items: [],
      }
      groups.set(key, group)
    }
    return group
  }

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s?.id) continue
    if (s.nativeSessionId) byNativeId.add(String(s.nativeSessionId))
    const group = ensureGroup(s.cwd)
    const updatedAt = String(s.updatedAt || s.createdAt || '')
    if (updatedAt > group.latestUpdatedAt) group.latestUpdatedAt = updatedAt
    group.items.push({
      kind: 'concerto',
      id: s.id,
      nativeSessionId: s.nativeSessionId || null,
      title: s.title || `${s.agentId || 'Agent'} 会话`,
      preview: s.lastMessagePreview || '',
      cwd: s.cwd || '',
      updatedAt,
      messageCount: Number(s.messageCount ?? s.messages?.length ?? 0),
      status: s.status || 'idle',
      connected: Boolean(s.connected),
      importedSessionId: s.id,
      raw: s,
    })
  }

  for (const n of Array.isArray(nativeSessions) ? nativeSessions : []) {
    const nid = typeof n?.nativeSessionId === 'string' ? n.nativeSessionId.trim() : ''
    if (!nid) continue
    if (byNativeId.has(nid)) continue
    if (n.importedSessionId && Array.isArray(sessions) && sessions.some((s) => s.id === n.importedSessionId)) {
      continue
    }
    const group = ensureGroup(n.cwd)
    const updatedAt = String(n.updatedAt || n.createdAt || '')
    if (updatedAt > group.latestUpdatedAt) group.latestUpdatedAt = updatedAt
    group.items.push({
      kind: 'native',
      id: `native:${nid}`,
      nativeSessionId: nid,
      title: n.title || n.preview || `原厂会话 ${nid.slice(0, 8)}`,
      preview: n.preview || '',
      cwd: n.cwd || '',
      updatedAt,
      messageCount: 0,
      status: 'native',
      connected: false,
      importedSessionId: n.importedSessionId || null,
      raw: n,
    })
  }

  const out = []
  for (const group of groups.values()) {
    if (hideTempDirs && group.isTemp && !group.items.some((item) => item.kind === 'concerto')) {
      continue
    }
    group.items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    out.push(group)
  }

  out.sort((a, b) => {
    if (a.isTemp !== b.isTemp) return a.isTemp ? 1 : -1
    return String(b.latestUpdatedAt || '').localeCompare(String(a.latestUpdatedAt || ''))
  })

  return out
}
