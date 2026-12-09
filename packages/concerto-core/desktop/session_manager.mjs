/**
 * 统一桌面会话管理器（Phase 6 · 协议接入优先）。
 *
 * 借鉴 T3 Code 的协议接入边界：
 * - 桌面渲染层通过 HTTP + SSE 与本模块交换统一会话事件（按 sessionId 与 turnId 严格归属）；
 * - 本模块直接复用现有 ConnectorRegistry（Codex app-server / OpenCode ACP 等），不另起 Agent Loop；
 * - 持久化 Concerto 会话 ↔ 原生会话标识（threadId / acpSessionId）、工作目录、对话历史与能力声明；
 * - 支持热连接多轮续聊（afterTurn），重启后按连接器实际能力走真恢复（thread/resume / session/load）；
 *   恢复失败时诚实报告失败并保留历史，由用户决定重试恢复或新建会话；
 * - 退出工作台时停止接收新请求，关闭全部受管协议会话并核验子进程树已真实退出。
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONNECTOR_EVENT } from '../connector/contract.mjs'

const MAX_MESSAGES = 200
const MAX_TOOL_EVENTS_PER_MSG = 60
const DEFAULT_SANDBOX = 'workspace-write'
const DEFAULT_APPROVALS = 'ask'

/**
 * Project Commander 的开发者契约。Codex/ACP 的原生 system prompt 不知道
 * Concerto 的 Runtime 事件边界，容易把“等任务完成”理解成持续 get_task + sleep。
 * 这段契约在 thread/start 时注入，让派发回执成为本轮可结束的授权。
 */
export const PROJECT_COMMANDER_DEVELOPER_INSTRUCTIONS = [
  '[Concerto Project Commander — Turn Contract]',
  'Concerto Runtime is the source of truth for task, execution, review, approval and wake state. The project chat is a UI projection of those facts.',
  'When delegate_task, dispatch_task or dispatch_tasks_batch returns accepted=true / nextAction=end_turn:',
  '- End this assistant turn immediately. Do not call get_task, do not run sleep or any wait loop, and do not call dispatch_review while the worker is running.',
  '- Runtime owns progress. Worker settlement, verification gates, automatic independent review, the original message and the project panel update without another commander turn.',
  '- Runtime starts a new turn only when a decision is needed: a review needs an assignee, a review settles and needs adjudication, a gate fails, a dependency/cascade needs action, or a member question arrives.',
  '- If nextAction=await_user, stop and let the user act (plan approval, pause, or an explicit decision).',
  '- If a review wake reports reviewDispatch.status=needs_assignment, use dispatch_review with an eligible reviewer; otherwise do not dispatch the same review again.',
  '- Prefer delegate_task for ordinary worker delegation: it creates one task, dispatches it, and binds the receipt to the original message. Use low-level create_task / dispatch_task only when the task already exists.',
].join('\n')

const nowIso = () => new Date().toISOString()

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function killProcessTree(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 3000,
        windowsHide: true,
      })
      return
    } catch { /* fall through */ }
  }
  try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
}

async function waitForPidExit(pid, timeoutMs = 1500) {
  if (!Number.isInteger(pid) || pid <= 0) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 60))
  }
  return !isPidAlive(pid)
}

function normalizeSandbox(value, roleKind = null) {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') return value
  if (roleKind === 'reviewer') return 'read-only'
  return DEFAULT_SANDBOX
}

function normalizeApprovals(value) {
  if (value === 'ask' || value === 'accept' || value === 'decline') return value
  return DEFAULT_APPROVALS
}

function sanitizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `msg-${randomUUID().slice(0, 8)}`
  const role = raw.role === 'user' || raw.role === 'assistant' || raw.role === 'system' ? raw.role : 'assistant'
  const status = raw.status === 'streaming' ? 'interrupted' : (typeof raw.status === 'string' ? raw.status : 'completed')
  return {
    id,
    role,
    text: typeof raw.text === 'string' ? raw.text : '',
    ...(raw.speaker && typeof raw.speaker === 'object' ? { speaker: structuredClone(raw.speaker) } : {}),
    ...(raw.recipient && typeof raw.recipient === 'object' ? { recipient: structuredClone(raw.recipient) } : {}),
    ...(Array.isArray(raw.mentions) ? { mentions: structuredClone(raw.mentions) } : {}),
    turnId: typeof raw.turnId === 'string' ? raw.turnId : null,
    status,
    error: typeof raw.error === 'string' ? raw.error : '',
    toolEvents: Array.isArray(raw.toolEvents) ? raw.toolEvents.slice(-MAX_TOOL_EVENTS_PER_MSG) : [],
    ...(typeof raw.transferId === 'string' && raw.transferId ? { transferId: raw.transferId } : {}),
    ...(typeof raw.origin === 'string' && raw.origin ? { origin: raw.origin } : {}),
    ...(raw.resumeOf && typeof raw.resumeOf === 'object' ? { resumeOf: structuredClone(raw.resumeOf) } : {}),
    ...(raw.delegationRequest && typeof raw.delegationRequest === 'object' ? { delegationRequest: raw.delegationRequest } : {}),
    ...(typeof raw.planProposalId === 'string' ? { planProposalId: raw.planProposalId } : {}),
    ...(raw.bindingRequest && typeof raw.bindingRequest === 'object' ? { bindingRequest: raw.bindingRequest } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
  }
}

function sanitizeSession(raw, getCapabilities) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  const agentId = typeof raw.agentId === 'string' && raw.agentId.trim() ? raw.agentId.trim() : ''
  const connectorId = typeof raw.connectorId === 'string' && raw.connectorId.trim() ? raw.connectorId.trim() : agentId
  if (!id || !agentId) return null
  const caps = getCapabilities(connectorId)
  const nativeSessionId = typeof raw.nativeSessionId === 'string' && raw.nativeSessionId.trim() ? raw.nativeSessionId.trim() : null
  const nativeSessionHasTurn = raw.nativeSessionHasTurn === true && Boolean(nativeSessionId)
  const messages = Array.isArray(raw.messages) ? raw.messages.map(sanitizeMessage).filter(Boolean).slice(-MAX_MESSAGES) : []
  const hadActive = ['running', 'connecting', 'waiting_approval', 'waiting_input', 'stopping'].includes(raw.status)
  let resumeState = 'new'
  let resumeDetail = ''
  if (nativeSessionId && nativeSessionHasTurn) {
    if (caps?.resume === true) {
      resumeState = 'ready'
      resumeDetail = `重启后可恢复原会话（${nativeSessionId.slice(0, 12)}）`
    } else {
      resumeState = 'unsupported'
      resumeDetail = '当前连接器不支持会话恢复，可查看历史或新建会话'
    }
  } else if (messages.length > 0) {
    resumeState = caps?.resume === true ? 'new' : 'unsupported'
    resumeDetail = caps?.resume === true ? '上次会话未产生可恢复快照，将继续为新上下文' : '当前连接器不支持会话恢复'
  }
  return {
    id,
    agentId,
    connectorId,
    scope: raw.scope === 'project' ? 'project' : 'hub',
    ...(raw.projectConversation === true ? {
      projectConversation: true,
      routeKey: typeof raw.routeKey === 'string' ? raw.routeKey : '',
      roleSessions: raw.roleSessions && typeof raw.roleSessions === 'object' ? { ...raw.roleSessions } : {},
    } : {}),
    projectId: typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim() : null,
    roleKind: ['commander', 'worker', 'reviewer'].includes(raw.roleKind) ? raw.roleKind : null,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `${agentId} 会话`,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    sandbox: raw.projectConversation === true ? 'read-only' : normalizeSandbox(raw.sandbox, raw.roleKind),
    approvals: normalizeApprovals(raw.approvals),
    nativeSessionId,
    nativeSessionHasTurn,
    resumeState,
    resumeDetail,
    status: hadActive ? 'disconnected' : 'idle',
    phase: hadActive ? 'disconnected' : 'idle',
    lastError: hadActive ? '工作台已重启，先前运行中的连接已断开。可直接继续发送以尝试恢复原会话，或新建会话。' : '',
    capabilities: caps,
    messages,
    pendingRequests: [],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
  }
}

function defaultApprovalOptions(payload) {
  if (Array.isArray(payload?.options) && payload.options.length > 0) {
    return payload.options.map((o) => ({
      optionId: String(o.optionId ?? o.id ?? o.kind ?? ''),
      kind: String(o.kind ?? ''),
      label: String(o.name ?? o.label ?? o.kind ?? o.optionId ?? '确认'),
    })).filter((o) => o.optionId)
  }
  return [
    { optionId: 'accept', kind: 'allow_once', label: '批准执行' },
    { optionId: 'decline', kind: 'reject_once', label: '拒绝' },
  ]
}

/**
 * 创建统一桌面会话管理器。
 *
 * @param {object} options
 * @param {string} options.stateDir 状态根目录（落盘到 <stateDir>/desktop/sessions.json）
 * @param {object} options.connectorRegistry 连接器注册表
 * @param {Array} [options.catalog] Agent 目录
 * @param {string} [options.defaultCwd] 默认工作目录
 * @param {Function} [options.resolveProjectTools] `(session) => { dynamicTools, onToolCall, cwd } | null`
 * @param {object} [options.logger]
 */
export function createDesktopSessionManager({
  stateDir = '',
  filePath = '',
  connectorRegistry,
  catalog = [],
  defaultCwd = '',
  resolveAgentConnector = null,
  resolveProjectTools = null,
  resolveConversationTurn = null,
  logger = console,
} = {}) {
  const targetPath = filePath || (stateDir ? join(stateDir, 'desktop', 'sessions.json') : '')
  const sessions = new Map()
  const live = new Map() // sessionId -> { handle, pid, turnId, assistantMessageId, waitingNextTurn, resolveNextTurn, closing }
  const nativeHistoryCache = new Map() // agentId -> { at, result }
  const probeCache = new Map() // agentId -> { at, result }
  const subscribers = new Set()
  let closingAll = false

  const catalogById = (agentId) => (Array.isArray(catalog) ? catalog.find((item) => item.id === agentId) ?? null : null)

  const resolveConnectorId = (agentId, explicitConnectorId = '') => {
    if (typeof explicitConnectorId === 'string' && explicitConnectorId.trim()) return explicitConnectorId.trim()
    if (typeof resolveAgentConnector === 'function') {
      const dynamicId = resolveAgentConnector(agentId)
      if (typeof dynamicId === 'string' && dynamicId.trim()) return dynamicId.trim()
    }
    const agent = catalogById(agentId)
    return agent?.connectorId || agentId
  }

  const getCapabilities = (connectorId) => {
    const adapter = connectorRegistry?.get?.(connectorId)
    if (!adapter?.capabilities) return null
    return { ...adapter.capabilities }
  }

  const publicSession = (session, { includeMessages = true } = {}) => {
    if (!session) return null
    const liveEntry = live.get(session.id)
    const caps = getCapabilities(session.connectorId) ?? session.capabilities ?? null
    const base = {
      id: session.id,
      agentId: session.agentId,
      connectorId: session.connectorId,
      scope: session.scope,
      ...(session.projectConversation ? { projectConversation: true } : {}),
      projectId: session.projectId,
      roleKind: session.roleKind,
      title: session.title,
      cwd: session.cwd,
      sandbox: session.sandbox,
      approvals: session.approvals,
      nativeSessionId: session.nativeSessionId,
      nativeSessionHasTurn: session.nativeSessionHasTurn === true,
      resumeState: session.resumeState,
      resumeDetail: session.resumeDetail,
      status: session.status,
      phase: session.phase,
      lastError: session.lastError,
      capabilities: caps,
      connected: Boolean(liveEntry),
      activePid: liveEntry?.pid ?? null,
      activeTurnId: liveEntry?.turnId ?? null,
      pendingRequests: session.pendingRequests.map((req) => ({ ...req })),
      messageCount: session.messages.length,
      lastMessagePreview: session.messages.length > 0 ? String(session.messages.at(-1)?.text ?? '').slice(0, 120) : '',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
    if (includeMessages) {
      base.messages = session.messages.map((m) => ({
        ...m,
        toolEvents: Array.isArray(m.toolEvents) ? m.toolEvents.map((e) => ({ ...e })) : [],
        ...(m.delegationRequest ? { delegationRequest: structuredClone(m.delegationRequest) } : {}),
        ...(m.planProposalId ? { planProposalId: m.planProposalId } : {}),
        ...(m.bindingRequest ? { bindingRequest: structuredClone(m.bindingRequest) } : {}),
        ...(Array.isArray(m.delegations) ? { delegations: structuredClone(m.delegations) } : {}),
      }))
    }
    return base
  }

  const persist = () => {
    if (!targetPath) return
    try {
      const payload = {
        version: 1,
        sessions: [...sessions.values()].map((s) => ({
          id: s.id,
          agentId: s.agentId,
          connectorId: s.connectorId,
          scope: s.scope,
          ...(s.projectConversation ? {
            projectConversation: true, routeKey: s.routeKey, roleSessions: s.roleSessions,
          } : {}),
          projectId: s.projectId,
          roleKind: s.roleKind,
          title: s.title,
          cwd: s.cwd,
          sandbox: s.sandbox,
          approvals: s.approvals,
          nativeSessionId: s.nativeSessionId,
          nativeSessionHasTurn: s.nativeSessionHasTurn === true,
          resumeState: s.resumeState,
          resumeDetail: s.resumeDetail,
          status: s.status,
          phase: s.phase,
          lastError: s.lastError,
          messages: s.messages.slice(-MAX_MESSAGES),
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
      }
      mkdirSync(dirname(targetPath), { recursive: true })
      const tmp = `${targetPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(tmp, targetPath)
    } catch (error) {
      logger?.warn?.('[session-manager] persist failed:', String(error?.message || error))
    }
  }

  const load = () => {
    if (!targetPath || !existsSync(targetPath)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(targetPath, 'utf8'))
    } catch {
      try { renameSync(targetPath, `${targetPath}.corrupt-${Date.now()}`) } catch { /* ignore */ }
      return
    }
    for (const raw of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
      const item = sanitizeSession(raw, getCapabilities)
      if (item) sessions.set(item.id, item)
    }
  }

  const emit = (event) => {
    const stamped = { ...event, at: event.at ?? nowIso() }
    for (const fn of [...subscribers]) {
      try { fn(stamped) } catch { /* ignore subscriber errors */ }
    }
  }

  load()

  const list = ({ agentId = '', projectId = '', scope = '' } = {}) => {
    const out = []
    for (const session of sessions.values()) {
      if (agentId && session.agentId !== agentId) continue
      if (scope && session.scope !== scope) continue
      if (projectId && session.projectId !== projectId) continue
      if (scope === 'hub' && session.projectId) continue
      out.push(publicSession(session, { includeMessages: false }))
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }

  const get = (sessionId) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    const session = id ? sessions.get(id) : null
    if (!session) return { ok: false, code: 'not_found', detail: `会话 "${id}" 不存在` }
    return { ok: true, session: publicSession(session, { includeMessages: true }) }
  }

  const openOrCreate = (input = {}) => {
    if (closingAll) {
      return { ok: false, code: 'closing', detail: '工作台正在关闭，不再开启新会话' }
    }
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : ''
    if (!agentId) return { ok: false, code: 'invalid', detail: 'agentId required' }
    const connectorId = resolveConnectorId(agentId, input.connectorId)
    const adapter = connectorRegistry?.get?.(connectorId)
    const knownCatalogAgent = catalogById(agentId)
    if (!adapter && !knownCatalogAgent) {
      return { ok: false, code: 'unsupported_connector', detail: `未找到 "${agentId}" 对应的协议连接器 (${connectorId})` }
    }
    const scope = input.scope === 'project' || input.projectId ? 'project' : 'hub'
    const projectId = scope === 'project' && typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : null
    const roleKind = scope === 'project' && ['commander', 'worker', 'reviewer'].includes(input.roleKind)
      ? input.roleKind
      : null
    const projectConversation = scope === 'project' && input.projectConversation === true
    const requestedCwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : ''
    const resolvedCwd = requestedCwd || defaultCwd || process.cwd()

    // 若未强制新建，优先复用同一 (agentId, scope, projectId) 最近一次会话。
    if (input.forceNew !== true) {
      const existing = [...sessions.values()]
        .filter((s) => s.scope === scope && s.projectId === projectId
          && (projectConversation ? s.projectConversation : !s.projectConversation && s.agentId === agentId))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
      if (existing) {
        if (requestedCwd && !live.has(existing.id) && existing.messages.length === 0) {
          existing.cwd = requestedCwd
        }
        if (roleKind) existing.roleKind = roleKind
        if (input.sandbox && !projectConversation) existing.sandbox = normalizeSandbox(input.sandbox, roleKind)
        if (input.approvals) existing.approvals = normalizeApprovals(input.approvals)
        if (!projectConversation && !live.has(existing.id) && connectorId && existing.connectorId !== connectorId) {
          existing.connectorId = connectorId
        }
        existing.capabilities = getCapabilities(existing.connectorId)
        existing.updatedAt = nowIso()
        persist()
        return { ok: true, reused: true, session: publicSession(existing, { includeMessages: true }) }
      }
    }

    const agent = catalogById(agentId)
    const id = `sess-${randomUUID().slice(0, 10)}`
    const at = nowIso()
    const caps = getCapabilities(connectorId)
    const session = {
      id,
      agentId,
      connectorId,
      scope,
      ...(projectConversation ? { projectConversation: true, routeKey: '', roleSessions: {} } : {}),
      projectId,
      roleKind,
      title: typeof input.title === 'string' && input.title.trim()
        ? input.title.trim()
        : (projectConversation ? '项目对话' : `${agent?.name ?? agentId}${scope === 'project' ? ' · 项目会话' : ' · 会话'}`),
      cwd: resolvedCwd,
      sandbox: projectConversation ? 'read-only' : normalizeSandbox(input.sandbox, roleKind),
      approvals: normalizeApprovals(input.approvals),
      nativeSessionId: null,
      nativeSessionHasTurn: false,
      resumeState: caps?.resume === true ? 'new' : 'unsupported',
      resumeDetail: caps?.resume === true ? '新会话（首轮完成后支持跨重启恢复）' : '当前连接器不支持会话恢复',
      status: 'idle',
      phase: 'idle',
      lastError: '',
      capabilities: caps,
      messages: [],
      pendingRequests: [],
      createdAt: at,
      updatedAt: at,
    }
    sessions.set(id, session)
    persist()
    emit({ type: 'session.created', sessionId: id, session: publicSession(session, { includeMessages: false }) })
    return { ok: true, reused: false, session: publicSession(session, { includeMessages: true }) }
  }

  const updateSettings = (sessionId, patch = {}) => {
    const session = sessions.get(String(sessionId ?? '').trim())
    if (!session) return { ok: false, code: 'not_found', detail: '会话不存在' }
    if (live.has(session.id) && session.status !== 'idle') {
      return { ok: false, code: 'conflict', detail: '会话运行中，无法修改工作目录或策略' }
    }
    if (typeof patch.cwd === 'string' && patch.cwd.trim() && session.scope !== 'project') {
      session.cwd = patch.cwd.trim()
    }
    if (patch.sandbox && !session.projectConversation) session.sandbox = normalizeSandbox(patch.sandbox, session.roleKind)
    if (patch.approvals) session.approvals = normalizeApprovals(patch.approvals)
    if (typeof patch.title === 'string' && patch.title.trim()) session.title = patch.title.trim()
    session.updatedAt = nowIso()
    persist()
    emit({ type: 'session.state', sessionId: session.id, session: publicSession(session, { includeMessages: false }) })
    return { ok: true, session: publicSession(session, { includeMessages: true }) }
  }

  const pushToolEvent = (session, message, toolEvent) => {
    if (!message) return
    const item = {
      id: `te-${randomUUID().slice(0, 8)}`,
      at: nowIso(),
      ...toolEvent,
    }
    message.toolEvents = [...(message.toolEvents ?? []), item].slice(-MAX_TOOL_EVENTS_PER_MSG)
    message.updatedAt = item.at
    session.updatedAt = item.at
    emit({
      type: 'tool.event',
      sessionId: session.id,
      turnId: message.turnId,
      messageId: message.id,
      event: item,
    })
  }

  const sendMessage = (sessionId, input = {}) => {
    if (closingAll) {
      return { ok: false, code: 'closing', detail: '工作台正在关闭，不再接收新消息' }
    }
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    const session = sessions.get(id)
    if (!session) return { ok: false, code: 'not_found', detail: `会话 "${id}" 不存在` }
    const rawText = typeof input.text === 'string' ? input.text : ''
    const text = rawText.trim()
    if (!text) return { ok: false, code: 'invalid', detail: '消息内容不能为空' }
    // 自由会话转交：同一 transferId 只提交一次；重试/双击返回原消息与轮次。
    const transferId = typeof input.transferId === 'string' && input.transferId.trim() ? input.transferId.trim() : ''
    if (transferId) {
      const existing = session.messages.find((m) => m.role === 'user' && m.transferId === transferId)
      if (existing) {
        return {
          ok: true,
          replayed: true,
          turnId: existing.turnId,
          userMessage: { ...existing },
          assistantMessage: session.messages.find((m) => m.role === 'assistant' && m.turnId === existing.turnId) ?? null,
          session: publicSession(session, { includeMessages: true }),
        }
      }
    }

    if (['connecting', 'running', 'waiting_approval', 'waiting_input', 'stopping'].includes(session.status)) {
      return { ok: false, code: 'conflict', detail: '当前回合尚未结束，请等待完成、处理待办审批或点击停止' }
    }

    const route = (session.projectConversation || session.scope === 'hub') && resolveConversationTurn
      ? resolveConversationTurn(session, { ...input, text: rawText }) : null
    if (route && !route.ok) return route
    const turnAgentId = route?.speaker.id ?? session.agentId
    const resolvedConnectorId = resolveConnectorId(turnAgentId)
    const chosenAdapter = connectorRegistry?.get?.(resolvedConnectorId)
    if (route && !chosenAdapter) {
      return { ok: false, code: 'unsupported_connector', detail: `「${route.speaker.name}」的运行端尚未连接。` }
    }
    if (route) {
      const nextKey = JSON.stringify([turnAgentId, resolvedConnectorId, route.model || '', route.duties || ''])
      if (session.routeKey !== nextKey || input.resumeMode === 'fresh') {
        const previous = live.get(session.id)
        if (previous) {
          live.delete(session.id)
          previous.closing = true
          previous.resolveNextTurn?.(null)
          try { previous.handle?.dispose?.() } catch (error) {
            logger?.warn?.('[session-manager] participant cleanup failed:', String(error?.message || error))
          }
        }
        if (session.routeKey && session.nativeSessionId) {
          session.roleSessions[session.routeKey] = {
            nativeSessionId: session.nativeSessionId, nativeSessionHasTurn: session.nativeSessionHasTurn,
          }
        }
        const saved = input.resumeMode === 'fresh' ? null : session.roleSessions[nextKey]
        session.nativeSessionId = saved?.nativeSessionId ?? null
        session.nativeSessionHasTurn = saved?.nativeSessionHasTurn === true
        session.resumeState = session.nativeSessionHasTurn ? 'ready' : 'new'
        session.resumeDetail = ''
        session.routeKey = nextKey
        session.connectorId = resolvedConnectorId
        session.capabilities = getCapabilities(resolvedConnectorId)
      }
    }
    if (resolvedConnectorId && resolvedConnectorId !== session.connectorId && !live.has(session.id)) {
      session.connectorId = resolvedConnectorId
      session.capabilities = getCapabilities(resolvedConnectorId)
    }
    const adapter = connectorRegistry?.get?.(session.connectorId)
    if (!adapter) {
      return {
        ok: false,
        code: 'unsupported_connector',
        detail: `${catalogById(session.agentId)?.name ?? session.agentId} 尚未绑定统一协议入口，请点击「绑定协议 / API」接入本地 ACP/CLI 或 OpenAI 兼容 API`,
      }
    }

    const resumeMode = input.resumeMode === 'fresh' || input.resumeMode === 'retry_resume' ? input.resumeMode : 'auto'
    if (resumeMode === 'fresh') {
      session.nativeSessionId = null
      session.nativeSessionHasTurn = false
      session.resumeState = adapter.capabilities?.resume ? 'new' : 'unsupported'
      session.resumeDetail = adapter.capabilities?.resume ? '已切换为新原生会话' : '当前连接器不支持会话恢复'
    }

    const turnId = `turn-${randomUUID().slice(0, 8)}`
    const at = nowIso()
    const origin = typeof input.origin === 'string' && input.origin ? input.origin.trim().slice(0, 40) : ''
    const resumeOf = input.resumeOf && typeof input.resumeOf === 'object'
      ? structuredClone(input.resumeOf)
      : null
    const userMessage = {
      id: `msg-${randomUUID().slice(0, 8)}`,
      role: 'user',
      text: route ? rawText : text,
      ...(route ? { recipient: route.speaker, mentions: route.mentions, text: rawText } : {}),
      turnId,
      status: 'completed',
      error: '',
      toolEvents: [],
      ...(transferId ? { transferId } : {}),
      ...(origin ? { origin } : {}),
      ...(resumeOf ? { resumeOf } : {}),
      createdAt: at,
      updatedAt: at,
    }
    const assistantMessage = {
      id: `msg-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      text: '',
      turnId,
      status: 'streaming',
      ...(route ? { speaker: route.speaker } : {}),
      error: '',
      toolEvents: [],
      createdAt: at,
      updatedAt: at,
    }
    session.messages = [...session.messages, userMessage, assistantMessage].slice(-MAX_MESSAGES)
    session.lastError = ''
    session.updatedAt = at

    const liveEntry = live.get(session.id)
    if (liveEntry && liveEntry.waitingNextTurn && typeof liveEntry.resolveNextTurn === 'function') {
      session.status = 'running'
      session.phase = 'turn.sent'
      liveEntry.turnId = turnId
      liveEntry.assistantMessageId = assistantMessage.id
      liveEntry.resumeOf = resumeOf
      liveEntry.waitingNextTurn = false
      const resolver = liveEntry.resolveNextTurn
      liveEntry.resolveNextTurn = null
      persist()
      emit({
        type: 'turn.started',
        sessionId: session.id,
        turnId,
        userMessage,
        assistantMessage,
        session: publicSession(session, { includeMessages: false }),
      })
      resolver({
        prompt: route?.prompt ?? text,
        accepted() {
          session.phase = 'turn.ack'
          emit({ type: 'session.phase', sessionId: session.id, turnId, phase: 'turn.ack' })
        },
      })
      return { ok: true, turnId, userMessage, assistantMessage, session: publicSession(session, { includeMessages: true }) }
    }

    // 冷启动（或重启后恢复）
    const wantResume = resumeMode !== 'fresh'
      && Boolean(session.nativeSessionId)
      && session.nativeSessionHasTurn === true
      && adapter.capabilities?.resume === true
    const toolSession = route ? { ...session, agentId: turnAgentId, roleKind: null } : session
    const resolvedTools = typeof resolveProjectTools === 'function'
      ? resolveProjectTools(toolSession)
      : null
    // 自由会话默认没有受管工具；只有显式声明 allowHub 的受限工具集才注入。
    const projectBinding = session.scope === 'project'
      ? resolvedTools
      : (resolvedTools?.allowHub === true ? resolvedTools : null)
    const developerInstructions = session.scope === 'project' && (route || session.roleKind === 'commander')
      ? PROJECT_COMMANDER_DEVELOPER_INSTRUCTIONS
      : null
    const effectiveCwd = projectBinding?.cwd || session.cwd || defaultCwd || process.cwd()
    session.cwd = effectiveCwd
    session.status = 'connecting'
    session.phase = wantResume ? 'session.resuming' : 'connecting'
    if (wantResume) {
      session.resumeState = 'ready'
      session.resumeDetail = `正在恢复原会话（${session.nativeSessionId.slice(0, 12)}）…`
    }
    persist()

    const currentAssistant = () => session.messages.find((m) => m.id === entry.assistantMessageId) ?? null

    const entry = {
      handle: null,
      pid: null,
      turnId,
      assistantMessageId: assistantMessage.id,
      resumeOf,
      waitingNextTurn: false,
      resolveNextTurn: null,
      closing: false,
    }
    live.set(session.id, entry)

    emit({
      type: 'turn.started',
      sessionId: session.id,
      turnId,
      userMessage,
      assistantMessage,
      session: publicSession(session, { includeMessages: false }),
    })

    const onEvent = (ev) => {
      if (entry.closing && live.get(session.id) !== entry) return
      if (!ev || typeof ev !== 'object') return
      const msg = currentAssistant()
      const activeTurn = entry.turnId

      if (ev.type === 'execution.phase') {
        session.phase = String(ev.phase || '')
        if (['turn.ack', 'session.prompt', 'turn.sent'].includes(session.phase) && session.status === 'connecting') {
          session.status = 'running'
        }
        emit({ type: 'session.phase', sessionId: session.id, turnId: activeTurn, phase: session.phase, status: session.status })
        return
      }

      if (ev.type === 'session.resumed') {
        const sid = ev.threadId || ev.sessionId || ev.nativeSessionRef?.sessionId || session.nativeSessionId
        if (sid) session.nativeSessionId = String(sid)
        session.resumeState = 'resumed'
        session.resumeDetail = `已恢复原会话（${String(session.nativeSessionId || '').slice(0, 12)}）`
        session.updatedAt = nowIso()
        persist()
        emit({ type: 'session.state', sessionId: session.id, turnId: activeTurn, session: publicSession(session, { includeMessages: false }) })
        return
      }

      if (ev.type === 'session.resume_failed') {
        session.resumeState = 'failed'
        session.resumeDetail = `恢复原会话失败：${String(ev.detail || '未知错误')}（历史已保留，可重试恢复或新建会话）`
        session.updatedAt = nowIso()
        persist()
        emit({ type: 'session.state', sessionId: session.id, turnId: activeTurn, session: publicSession(session, { includeMessages: false }) })
        return
      }

      if (ev.type === CONNECTOR_EVENT.started) {
        const nativeId = ev.nativeSessionRef?.sessionId || ev.threadId || null
        const pid = ev.nativeSessionRef?.pid ?? ev.pid ?? entry.handle?.pid ?? null
        if (nativeId) session.nativeSessionId = String(nativeId)
        if (Number.isInteger(pid)) entry.pid = pid
        if (ev.resumed === true) {
          session.resumeState = 'resumed'
          session.resumeDetail = `已恢复原会话（${String(session.nativeSessionId || '').slice(0, 12)}）`
        } else if (adapter.capabilities?.resume === true && session.resumeState !== 'failed') {
          session.resumeState = 'ready'
          session.resumeDetail = session.nativeSessionId ? `会话已绑定（${session.nativeSessionId.slice(0, 12)}）` : '会话已连接'
        }
        session.status = 'running'
        session.updatedAt = nowIso()
        persist()
        emit({ type: 'session.state', sessionId: session.id, turnId: activeTurn, session: publicSession(session, { includeMessages: false }) })
        return
      }

      if (ev.type === CONNECTOR_EVENT.outputDelta) {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (!delta || !msg) return
        if (session.status === 'connecting') session.status = 'running'
        msg.text += delta
        msg.updatedAt = nowIso()
        session.updatedAt = msg.updatedAt
        emit({ type: 'message.delta', sessionId: session.id, turnId: activeTurn, messageId: msg.id, delta })
        return
      }

      if (ev.type === CONNECTOR_EVENT.outputMessage) {
        const full = typeof ev.text === 'string' ? ev.text : ''
        if (!msg) return
        if (full && (!msg.text || full.length >= msg.text.length)) {
          msg.text = full
          msg.updatedAt = nowIso()
          session.updatedAt = msg.updatedAt
          emit({ type: 'message.updated', sessionId: session.id, turnId: activeTurn, messageId: msg.id, text: msg.text })
        }
        return
      }

      if (ev.type === 'execution.progress') {
        pushToolEvent(session, msg, {
          kind: ev.kind || 'tool',
          title: String(ev.title || ev.kind || '工具执行中'),
          status: String(ev.status || 'in_progress'),
          toolCallId: ev.toolCallId ?? ev.itemId ?? null,
        })
        return
      }

      if (ev.type === CONNECTOR_EVENT.commandCompleted) {
        pushToolEvent(session, msg, {
          kind: 'command',
          title: String(ev.command || '命令执行'),
          status: ev.exitCode === 0 ? 'completed' : 'failed',
          exitCode: Number.isInteger(ev.exitCode) ? ev.exitCode : null,
          output: typeof ev.output === 'string' ? ev.output.slice(0, 1200) : '',
        })
        return
      }

      if (ev.type === CONNECTOR_EVENT.fileChanged) {
        const paths = Array.isArray(ev.changes)
          ? ev.changes.map((c) => c?.path).filter(Boolean)
          : (ev.path ? [String(ev.path)] : [])
        pushToolEvent(session, msg, {
          kind: 'file',
          title: paths.length > 0 ? `文件变更：${paths.join(', ')}` : '文件变更',
          status: 'completed',
          paths,
        })
        return
      }

      if (ev.type === 'tool.called') {
        pushToolEvent(session, msg, {
          kind: 'concerto_tool',
          title: `Concerto 工具 · ${String(ev.tool || '')}`,
          status: ev.ok === false ? 'failed' : 'completed',
        })
        return
      }

      if (ev.type === CONNECTOR_EVENT.approvalRequested) {
        const req = {
          requestId: String(ev.requestId),
          kind: 'approval',
          turnId: activeTurn,
          payload: ev.payload ?? {},
          options: defaultApprovalOptions(ev.payload),
          status: 'pending',
          decision: null,
          optionId: null,
          createdAt: nowIso(),
          resolvedAt: null,
        }
        session.pendingRequests = [...session.pendingRequests.filter((r) => r.requestId !== req.requestId), req]
        session.status = 'waiting_approval'
        session.updatedAt = req.createdAt
        emit({ type: 'request.created', sessionId: session.id, turnId: activeTurn, request: req })
        return
      }

      if (ev.type === 'approval.resolved') {
        const key = String(ev.requestId)
        const existing = session.pendingRequests.find((r) => r.requestId === key)
        if (existing) {
          existing.status = 'resolved'
          existing.decision = ev.decision ?? null
          existing.resolvedAt = nowIso()
        }
        if (!session.pendingRequests.some((r) => r.status === 'pending')
            && (session.status === 'waiting_approval' || session.status === 'waiting_input')) {
          session.status = 'running'
        }
        emit({ type: 'request.resolved', sessionId: session.id, turnId: activeTurn, requestId: key, decision: ev.decision ?? null })
        return
      }

      if (ev.type === CONNECTOR_EVENT.questionRequested) {
        const req = {
          requestId: String(ev.requestId),
          kind: 'question',
          turnId: activeTurn,
          payload: ev.payload ?? {},
          options: [],
          status: 'pending',
          answers: null,
          createdAt: nowIso(),
          resolvedAt: null,
        }
        session.pendingRequests = [...session.pendingRequests.filter((r) => r.requestId !== req.requestId), req]
        session.status = 'waiting_input'
        session.updatedAt = req.createdAt
        emit({ type: 'request.created', sessionId: session.id, turnId: activeTurn, request: req })
      }
    }

    const afterTurn = async (turnRef) => {
      if (entry.closing && live.get(session.id) !== entry) return null
      const msg = currentAssistant()
      const finishedTurnId = entry.turnId
      if (turnRef?.threadId) session.nativeSessionId = String(turnRef.threadId)
      else if (turnRef?.sessionId) session.nativeSessionId = String(turnRef.sessionId)
      if (session.nativeSessionId) session.nativeSessionHasTurn = true
      if (msg) {
        if (!msg.text && typeof turnRef?.text === 'string' && turnRef.text) msg.text = turnRef.text
        msg.status = 'completed'
        msg.updatedAt = nowIso()
      }
      session.status = 'idle'
      session.phase = 'idle'
      session.updatedAt = nowIso()
      persist()
      // Approval subscriptions can immediately resume the original turn during emit.
      const nextTurn = entry.closing || closingAll ? null : new Promise((resolve) => {
        entry.waitingNextTurn = true
        entry.resolveNextTurn = resolve
      })
      emit({
        type: 'turn.completed',
        sessionId: session.id,
        turnId: finishedTurnId,
        messageId: msg?.id ?? null,
        session: publicSession(session, { includeMessages: false }),
      })
      return nextTurn
    }

    try {
      const handle = adapter.start({
        cwd: effectiveCwd,
        prompt: route?.prompt ?? text,
        sandbox: route ? 'read-only' : session.sandbox,
        ...(route?.model ? { model: route.model } : {}),
        approvals: session.approvals,
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(wantResume ? { resumeSessionId: session.nativeSessionId, strictResume: true } : {}),
        persistThread: true,
        ...(projectBinding?.dynamicTools?.length ? {
          dynamicTools: projectBinding.dynamicTools,
          // 轮次上下文只在调用发生时读取 entry.turnId：长驻进程复用同一闭包，
          // 但每一轮都会更新 entry.turnId，来源归属因此跟随真实活动轮次。
          onToolCall: (name, args) => projectBinding.onToolCall(name, args, {
            sessionId: session.id,
            turnId: entry.turnId,
            resumeOf: entry.resumeOf ?? null,
            status: session.status,
          }),
        } : {}),
        onEvent,
        ...(adapter.capabilities?.nextTurnQuestion ? { afterTurn } : {}),
      })
      entry.handle = handle
      if (Number.isInteger(handle?.pid)) entry.pid = handle.pid

      Promise.resolve(handle.completion)
        .then((result) => {
          if (entry.closing && live.get(session.id) !== entry) return
          if (live.get(session.id) === entry) live.delete(session.id)
          const msg = currentAssistant()
          if (result?.threadId && !session.nativeSessionId) session.nativeSessionId = String(result.threadId)
          if (result?.sessionId && !session.nativeSessionId) session.nativeSessionId = String(result.sessionId)
          if (session.nativeSessionId && result?.code !== 'resume_failed' && result?.code !== 'resume_unsupported') {
            if (result?.ok || (msg && (msg.text || msg.toolEvents.length > 0))) {
              session.nativeSessionHasTurn = true
            }
          }
          for (const req of session.pendingRequests) {
            if (req.status === 'pending') {
              req.status = 'resolved'
              req.decision = 'expired'
              req.resolvedAt = nowIso()
            }
          }
          if (msg && msg.status === 'streaming') {
            if (!msg.text && typeof result?.text === 'string' && result.text) msg.text = result.text
            if (result?.status === 'interrupted') {
              msg.status = 'interrupted'
            } else if (result?.ok) {
              msg.status = 'completed'
            } else {
              msg.status = 'error'
              msg.error = String(result?.detail || '执行未正常完成')
            }
            msg.updatedAt = nowIso()
          }
          if (result?.code === 'resume_failed' || result?.code === 'resume_unsupported') {
            session.resumeState = result.code === 'resume_unsupported' ? 'unsupported' : 'failed'
            session.resumeDetail = `恢复原会话失败：${String(result.detail || '')}`
            session.status = 'error'
            session.phase = 'resume_failed'
            session.lastError = session.resumeDetail
          } else if (result?.status === 'interrupted' || entry.closing) {
            session.status = 'idle'
            session.phase = 'stopped'
            session.lastError = ''
          } else if (result?.ok) {
            session.status = 'idle'
            session.phase = 'idle'
            session.lastError = ''
          } else {
            session.status = 'error'
            session.phase = 'error'
            session.lastError = String(result?.detail || '会话意外结束')
          }
          session.updatedAt = nowIso()
          persist()
          emit({
            type: 'turn.settled',
            sessionId: session.id,
            turnId: entry.turnId,
            messageId: msg?.id ?? null,
            result: { ok: Boolean(result?.ok), status: result?.status ?? 'unknown', code: result?.code ?? null, detail: result?.detail ?? '' },
            session: publicSession(session, { includeMessages: false }),
          })
        })
        .catch((error) => {
          if (entry.closing && live.get(session.id) !== entry) return
          if (live.get(session.id) === entry) live.delete(session.id)
          const msg = currentAssistant()
          const detail = String(error?.message || error)
          if (msg && msg.status === 'streaming') {
            msg.status = 'error'
            msg.error = detail
            msg.updatedAt = nowIso()
          }
          session.status = 'error'
          session.phase = 'error'
          session.lastError = detail
          session.updatedAt = nowIso()
          persist()
          emit({
            type: 'turn.settled',
            sessionId: session.id,
            turnId: entry.turnId,
            messageId: msg?.id ?? null,
            result: { ok: false, status: 'error', detail },
            session: publicSession(session, { includeMessages: false }),
          })
        })

      return { ok: true, turnId, userMessage, assistantMessage, session: publicSession(session, { includeMessages: true }) }
    } catch (error) {
      live.delete(session.id)
      const detail = String(error?.message || error)
      assistantMessage.status = 'error'
      assistantMessage.error = detail
      session.status = 'error'
      session.phase = 'error'
      session.lastError = detail
      session.updatedAt = nowIso()
      persist()
      return { ok: false, code: 'start_failed', detail, session: publicSession(session, { includeMessages: true }) }
    }
  }

  const respond = async (sessionId, input = {}) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    const session = sessions.get(id)
    if (!session) return { ok: false, code: 'not_found', detail: '会话不存在' }
    const requestId = String(input.requestId ?? '').trim()
    if (!requestId) return { ok: false, code: 'invalid', detail: 'requestId required' }
    const req = session.pendingRequests.find((r) => r.requestId === requestId && r.status === 'pending')
    if (!req) return { ok: false, code: 'not_found', detail: '该审批或提问请求已不在待处理状态' }
    const entry = live.get(id)
    if (!entry?.handle || typeof entry.handle.respond !== 'function') {
      return { ok: false, code: 'precondition_failed', detail: '当前会话进程未连接，无法回复请求' }
    }
    try {
      if (req.kind === 'approval') {
        const decision = input.decision === 'accept' || input.decision === 'allow' ? 'accept' : 'decline'
        const payload = input.optionId ? { decision, optionId: String(input.optionId) } : { decision }
        await entry.handle.respond(requestId, payload)
        req.status = 'resolved'
        req.decision = decision
        req.optionId = input.optionId ? String(input.optionId) : null
        req.resolvedAt = nowIso()
      } else {
        const answers = input.answers && typeof input.answers === 'object' ? input.answers : {}
        await entry.handle.respond(requestId, { answers })
        req.status = 'resolved'
        req.answers = answers
        req.resolvedAt = nowIso()
      }
      if (!session.pendingRequests.some((r) => r.status === 'pending')
          && (session.status === 'waiting_approval' || session.status === 'waiting_input')) {
        session.status = 'running'
      }
      session.updatedAt = nowIso()
      persist()
      emit({
        type: 'request.resolved',
        sessionId: id,
        turnId: req.turnId,
        requestId,
        decision: req.decision ?? null,
        optionId: req.optionId ?? null,
        session: publicSession(session, { includeMessages: false }),
      })
      return { ok: true, request: { ...req }, session: publicSession(session, { includeMessages: true }) }
    } catch (error) {
      return { ok: false, code: 'respond_failed', detail: String(error?.message || error) }
    }
  }

  const cancel = async (sessionId) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    const session = sessions.get(id)
    if (!session) return { ok: false, code: 'not_found', detail: '会话不存在' }
    const entry = live.get(id)
    if (!entry) {
      session.status = 'idle'
      session.phase = 'idle'
      persist()
      return { ok: true, stopped: true, session: publicSession(session, { includeMessages: true }) }
    }
    session.status = 'stopping'
    session.phase = 'stopping'
    emit({ type: 'session.state', sessionId: id, turnId: entry.turnId, session: publicSession(session, { includeMessages: false }) })
    entry.closing = true
    if (entry.waitingNextTurn && typeof entry.resolveNextTurn === 'function') {
      const fn = entry.resolveNextTurn
      entry.resolveNextTurn = null
      entry.waitingNextTurn = false
      fn(null)
    }
    try {
      if (typeof entry.handle?.cancel === 'function') {
        await Promise.race([
          entry.handle.cancel(),
          new Promise((r) => setTimeout(r, 1500)),
        ])
      }
    } catch { /* ignore */ }
    const settled = await Promise.race([
      Promise.resolve(entry.handle?.completion).then(() => true).catch(() => true),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
    if (!settled) {
      try { entry.handle?.dispose?.() } catch { /* ignore */ }
      if (Number.isInteger(entry.pid) && isPidAlive(entry.pid)) {
        killProcessTree(entry.pid)
        await waitForPidExit(entry.pid, 1000)
      }
    }
    return { ok: true, stopped: true, session: publicSession(session, { includeMessages: true }) }
  }

  const remove = async (sessionId) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sessions.has(id)) return { ok: false, code: 'not_found', detail: '会话不存在' }
    await cancel(id)
    sessions.delete(id)
    persist()
    emit({ type: 'session.deleted', sessionId: id })
    return { ok: true, deleted: id }
  }

  const pushSystemNotice = (sessionId, text) => {
    const session = sessions.get(String(sessionId ?? '').trim())
    if (!session || !text) return false
    const at = nowIso()
    const msg = {
      id: `msg-${randomUUID().slice(0, 8)}`,
      role: 'system',
      text: String(text),
      turnId: null,
      status: 'completed',
      error: '',
      toolEvents: [],
      createdAt: at,
      updatedAt: at,
    }
    session.messages = [...session.messages, msg].slice(-MAX_MESSAGES)
    session.updatedAt = at
    persist()
    emit({ type: 'message.system', sessionId: session.id, message: msg })
    return true
  }

  /** 只更新消息上的受管关联字段（委派请求/项目转交），不改变对话正文与顺序。 */
  const updateMessage = (sessionId, messageId, patch = {}) => {
    const session = sessions.get(String(sessionId ?? '').trim())
    if (!session) return { ok: false, code: 'not_found', detail: '会话不存在' }
    const message = session.messages.find((m) => m.id === messageId)
    if (!message) return { ok: false, code: 'not_found', detail: '消息不存在' }
    const at = nowIso()
    if (patch.delegationRequest && typeof patch.delegationRequest === 'object') {
      message.delegationRequest = structuredClone(patch.delegationRequest)
    }
    if (typeof patch.planProposalId === 'string') message.planProposalId = patch.planProposalId
    if (patch.bindingRequest && typeof patch.bindingRequest === 'object') {
      message.bindingRequest = structuredClone(patch.bindingRequest)
    }
    message.updatedAt = at
    session.updatedAt = at
    persist()
    return { ok: true, message: { ...message } }
  }

  const bindProjectRole = (sessionId, projectId, roleKind) => {
    const session = sessions.get(sessionId)
    if (session?.scope !== 'project' || session.projectId !== projectId || (session.roleKind && session.roleKind !== roleKind)) {
      return { ok: false, code: 'unauthorized', detail: '会话与项目角色不匹配。' }
    }
    session.roleKind = roleKind
    persist()
    return { ok: true }
  }

  /** 供桌面服务把 Runtime 事实广播到该会话的 SSE 订阅者。 */
  const publish = (event) => {
    if (!event || typeof event !== 'object') return false
    emit(event)
    return true
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    subscribers.add(listener)
    return () => { subscribers.delete(listener) }
  }

  const activeProcessSummary = () => [...live.entries()].map(([sessionId, entry]) => {
    const session = sessions.get(sessionId)
    return {
      sessionId,
      agentId: session?.agentId ?? '',
      connectorId: session?.connectorId ?? '',
      pid: entry.pid ?? entry.handle?.pid ?? null,
      alive: isPidAlive(entry.pid ?? entry.handle?.pid ?? null),
    }
  })

  /** 关闭所有受管协议会话，等待并核验子进程真实退出（工作台退出路径调用）。 */
  const closeAll = async ({ timeoutMs = 4000 } = {}) => {
    closingAll = true
    const entries = [...live.entries()]
    const trackedPids = []
    for (const [sessionId, entry] of entries) {
      const session = sessions.get(sessionId)
      const pid = entry.pid ?? entry.handle?.pid ?? null
      if (Number.isInteger(pid) && pid > 0) {
        trackedPids.push({ sessionId, agentId: session?.agentId ?? '', pid })
      }
      entry.closing = true
      if (entry.waitingNextTurn && typeof entry.resolveNextTurn === 'function') {
        const fn = entry.resolveNextTurn
        entry.resolveNextTurn = null
        entry.waitingNextTurn = false
        fn(null)
      }
      try { entry.handle?.dispose?.() } catch { /* ignore */ }
    }
    await Promise.race([
      Promise.allSettled(entries.map(([, entry]) => entry.handle?.completion)),
      new Promise((r) => setTimeout(r, Math.min(timeoutMs, 1500))),
    ])
    const remaining = []
    for (const item of trackedPids) {
      if (isPidAlive(item.pid)) {
        killProcessTree(item.pid)
        const exited = await waitForPidExit(item.pid, Math.min(timeoutMs, 2000))
        if (!exited) remaining.push(item)
      }
    }
    live.clear()
    persist()
    return {
      ok: remaining.length === 0,
      closedCount: entries.length,
      trackedPids,
      alivePids: remaining,
    }
  }

  const listNativeHistory = async ({ agentId = '', forceRefresh = false, limit = 80 } = {}) => {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return { ok: false, code: 'invalid', detail: 'agentId required', sessions: [] }
    const connectorId = resolveConnectorId(id)
    const adapter = connectorRegistry?.get?.(connectorId)
    if (!adapter) {
      return { ok: true, supported: false, sessions: [] }
    }
    const fetcher = typeof adapter.listThreads === 'function'
      ? () => adapter.listThreads({ limit, cwd: defaultCwd })
      : (typeof adapter.listSessions === 'function' ? () => adapter.listSessions({ cwd: defaultCwd }) : null)
    if (!fetcher) {
      return { ok: true, supported: false, sessions: [] }
    }
    const cached = nativeHistoryCache.get(id)
    const fresh = cached && !forceRefresh && (Date.now() - cached.at < 15000)
    const raw = fresh ? cached.result : await fetcher()
    if (!fresh && raw?.ok) {
      nativeHistoryCache.set(id, { at: Date.now(), result: raw })
    }
    if (!raw?.ok) {
      return { ok: false, supported: raw?.supported !== false, code: raw?.code || 'list_failed', detail: raw?.detail || '读取原厂会话列表失败', sessions: [] }
    }
    const importedByNativeId = new Map()
    for (const s of sessions.values()) {
      if (s.agentId === id && s.nativeSessionId && s.scope === 'hub') {
        importedByNativeId.set(s.nativeSessionId, s.id)
      }
    }
    const items = (Array.isArray(raw.sessions) ? raw.sessions : []).map((item) => ({
      ...item,
      agentId: id,
      connectorId,
      importedSessionId: importedByNativeId.get(item.nativeSessionId) ?? null,
    }))
    return { ok: true, supported: raw.supported !== false, sessions: items }
  }

  const importNativeSession = async (input = {}) => {
    if (closingAll) {
      return { ok: false, code: 'closing', detail: '工作台正在关闭，不再导入会话' }
    }
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : ''
    const nativeSessionId = typeof input.nativeSessionId === 'string' ? input.nativeSessionId.trim() : ''
    if (!agentId || !nativeSessionId) {
      return { ok: false, code: 'invalid', detail: 'agentId and nativeSessionId required' }
    }
    const connectorId = resolveConnectorId(agentId, input.connectorId)
    const adapter = connectorRegistry?.get?.(connectorId)
    if (!adapter) {
      return { ok: false, code: 'unsupported_connector', detail: `未找到 "${agentId}" 对应的协议连接器` }
    }
    const scope = input.scope === 'project' || input.projectId ? 'project' : 'hub'
    const projectId = scope === 'project' && typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : null
    const roleKind = scope === 'project' && ['commander', 'worker', 'reviewer'].includes(input.roleKind)
      ? input.roleKind
      : null

    const existing = [...sessions.values()].find(
      (s) => s.agentId === agentId && s.nativeSessionId === nativeSessionId && s.scope === scope && s.projectId === projectId,
    )

    const reader = typeof adapter.readThread === 'function'
      ? () => adapter.readThread(nativeSessionId, { cwd: input.cwd || defaultCwd })
      : (typeof adapter.readSession === 'function'
        ? () => adapter.readSession(nativeSessionId, { cwd: input.cwd || defaultCwd })
        : null)

    let hydrated = null
    if (reader && (!existing || (existing.messages.length === 0 && !live.has(existing.id)) || input.refresh === true)) {
      const readRes = await reader()
      if (readRes?.ok) hydrated = readRes
    }

    const hydratedMeta = hydrated?.session ?? hydrated?.thread ?? null

    if (existing) {
      if (hydrated && !live.has(existing.id)) {
        const msgs = (Array.isArray(hydrated.messages) ? hydrated.messages : []).map(sanitizeMessage).filter(Boolean).slice(-MAX_MESSAGES)
        if (msgs.length > existing.messages.length) existing.messages = msgs
        if (hydratedMeta?.cwd && !existing.cwd) existing.cwd = hydratedMeta.cwd
        if (hydratedMeta?.title && existing.title.endsWith('会话')) existing.title = hydratedMeta.title
      }
      existing.nativeSessionHasTurn = true
      existing.capabilities = getCapabilities(existing.connectorId)
      if (existing.resumeState === 'new' && existing.capabilities?.resume) {
        existing.resumeState = 'ready'
        existing.resumeDetail = `已关联原厂会话（${nativeSessionId.slice(0, 12)}），发送消息将直接续聊`
      }
      existing.updatedAt = nowIso()
      persist()
      return {
        ok: true,
        reused: true,
        hydrated: Boolean(hydrated && Array.isArray(hydrated.messages) && hydrated.messages.length > 0),
        session: publicSession(existing, { includeMessages: true }),
      }
    }

    const caps = getCapabilities(connectorId)
    const id = `sess-${randomUUID().slice(0, 10)}`
    const at = hydratedMeta?.updatedAt || input.updatedAt || nowIso()
    const resolvedCwd = (typeof hydratedMeta?.cwd === 'string' && hydratedMeta.cwd.trim())
      ? hydratedMeta.cwd.trim()
      : (typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : (defaultCwd || process.cwd()))
    const resolvedTitle = (typeof input.title === 'string' && input.title.trim())
      ? input.title.trim()
      : (hydratedMeta?.title || `${agentId} · ${nativeSessionId.slice(0, 8)}`)
    const messages = (Array.isArray(hydrated?.messages) ? hydrated.messages : [])
      .map(sanitizeMessage)
      .filter(Boolean)
      .slice(-MAX_MESSAGES)

    const session = {
      id,
      agentId,
      connectorId,
      scope,
      projectId,
      roleKind,
      title: resolvedTitle,
      cwd: resolvedCwd,
      sandbox: normalizeSandbox(input.sandbox, roleKind),
      approvals: normalizeApprovals(input.approvals),
      nativeSessionId,
      nativeSessionHasTurn: true,
      resumeState: caps?.resume === true ? 'ready' : 'unsupported',
      resumeDetail: caps?.resume === true
        ? `已载入原厂会话（${nativeSessionId.slice(0, 12)}），发送消息将直接续聊`
        : '当前连接器不支持会话恢复，仅展示历史记录',
      status: 'idle',
      phase: 'idle',
      lastError: '',
      capabilities: caps,
      messages,
      pendingRequests: [],
      createdAt: hydrated?.session?.createdAt || at,
      updatedAt: at,
    }
    sessions.set(id, session)
    persist()
    emit({ type: 'session.created', sessionId: id, session: publicSession(session, { includeMessages: false }) })
    return {
      ok: true,
      reused: false,
      hydrated: messages.length > 0,
      session: publicSession(session, { includeMessages: true }),
    }
  }

  const invalidateProbe = (agentId = '') => {
    const key = typeof agentId === 'string' ? agentId.trim() : ''
    if (key) {
      probeCache.delete(key)
      nativeHistoryCache.delete(key)
    } else {
      probeCache.clear()
      nativeHistoryCache.clear()
    }
  }

  const probeAgent = async ({ agentId = '', forceRefresh = false } = {}) => {
    const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : ''
    if (!cleanAgentId) return { ok: false, code: 'invalid', detail: 'agentId required' }
    const cached = probeCache.get(cleanAgentId)
    if (!forceRefresh && cached && Date.now() - cached.at < 10_000) {
      return cached.result
    }
    const connectorId = resolveConnectorId(cleanAgentId)
    const adapter = connectorRegistry?.get?.(connectorId)
    const catalogAgent = catalogById(cleanAgentId)
    if (!adapter) {
      const result = {
        ok: false,
        bound: false,
        agentId: cleanAgentId,
        connectorId: null,
        protocol: null,
        code: 'unbound',
        detail: `${catalogAgent?.name ?? cleanAgentId} 尚未绑定本地协议或 API 入口，点击「绑定协议 / API」即可开启统一会话`,
      }
      probeCache.set(cleanAgentId, { at: Date.now(), result })
      return result
    }
    try {
      const probed = await adapter.probe({ cwd: defaultCwd || process.cwd() })
      const result = {
        ok: Boolean(probed?.ok),
        bound: true,
        agentId: cleanAgentId,
        connectorId,
        protocol: adapter.protocol || null,
        mode: adapter.mode || null,
        bin: probed?.bin || null,
        version: probed?.version || null,
        code: probed?.ok ? 'ready' : (probed?.code || 'unavailable'),
        detail: probed?.ok
          ? (probed?.version || `${adapter.displayName || connectorId} 协议已就绪`)
          : (probed?.detail || `${adapter.displayName || connectorId} 未就绪`),
        capabilities: adapter.capabilities ? { ...adapter.capabilities } : null,
      }
      probeCache.set(cleanAgentId, { at: Date.now(), result })
      return result
    } catch (err) {
      const result = {
        ok: false,
        bound: true,
        agentId: cleanAgentId,
        connectorId,
        protocol: adapter.protocol || null,
        code: 'probe_error',
        detail: err instanceof Error ? err.message : String(err),
      }
      probeCache.set(cleanAgentId, { at: Date.now(), result })
      return result
    }
  }

  const peekProbe = ({ agentId = '' } = {}) => {
    const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : ''
    if (!cleanAgentId) return null
    return probeCache.get(cleanAgentId)?.result ?? null
  }

  return {
    filePath: targetPath,
    list,
    get,
    openOrCreate,
    listNativeHistory,
    importNativeSession,
    probeAgent,
    peekProbe,
    invalidateProbe,
    updateSettings,
    sendMessage,
    respond,
    cancel,
    remove,
    pushSystemNotice,
    updateMessage,
    bindProjectRole,
    publish,
    subscribe,
    activeProcessSummary,
    closeAll,
  }
}
