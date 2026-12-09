/**
 * 桌面工作台专用客户端：bootstrap、项目创建/改名/关闭、全局暂停。
 * 统一走 api.js 的 request()，自动带上启动 token 与同源凭证。
 */
import { request } from './api.js'

export const fetchDesktopBootstrap = () => request('/desktop/bootstrap')

export const createDesktopProject = (payload) => request('/desktop/projects', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const updateDesktopRoster = (projectId, roster) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/roster`,
  { method: 'PATCH', body: JSON.stringify(roster) },
)

export const saveConversationRole = (role) => request('/desktop/roles', {
  method: 'POST',
  body: JSON.stringify(role),
})

export const setDefaultConversationRole = (defaultRoleId) => request('/desktop/roles', {
  method: 'PATCH',
  body: JSON.stringify({ defaultRoleId }),
})

export const updateDesktopProjectSettings = (projectId, settings) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/settings`,
  { method: 'PATCH', body: JSON.stringify(settings) },
)

export const removeDesktopProject = (projectId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}`,
  { method: 'DELETE' },
)

/** 只关闭工作区标签（项目、任务与席位租约保留）。 */
export const closeDesktopProjectTab = (projectId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/close-tab`,
  { method: 'POST' },
)

/** 从已有项目重新打开标签。 */
export const openDesktopProjectTab = (projectId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/open-tab`,
  { method: 'POST' },
)

export const fetchExternalCommanders = (projectId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/external-commanders`,
)

export const createExternalCommander = (projectId, displayName) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/external-commanders`,
  { method: 'POST', body: JSON.stringify({ displayName }) },
)

export const revokeExternalCommander = (projectId, grantId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/external-commanders/${encodeURIComponent(grantId)}`,
  { method: 'DELETE' },
)

export const fetchExternalCommanderConfig = (projectId, grantId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}/external-commanders/${encodeURIComponent(grantId)}/config`,
)

export const setAutomationPause = (paused) => request('/desktop/automation-pause', {
  method: 'POST',
  body: JSON.stringify({ paused: Boolean(paused) }),
})

/* ------------------------------------------------------------------ */
/* Phase 2：本机扫描与 MCP 注入                                        */
/* ------------------------------------------------------------------ */

export const fetchDesktopDiscovery = (refresh = false) => request(`/desktop/discovery${refresh ? '?refresh=1' : ''}`)

export const fetchNativeMcpLink = (agentId) => request(`/desktop/native-mcp-link?agentId=${encodeURIComponent(agentId)}`)

export const setNativeMcpLink = (agentId, connected) => request('/desktop/native-mcp-link', {
  method: connected ? 'POST' : 'DELETE',
  body: JSON.stringify({ agentId }),
})

export const previewAgentMcp = (agentId) => request('/desktop/mcp/preview', {
  method: 'POST',
  body: JSON.stringify({ agentId }),
})

export const injectAgentMcp = (agentId) => request('/desktop/mcp/inject', {  method: 'POST',
  body: JSON.stringify({ agentId }),
})

export const removeAgentMcp = (agentId) => request('/desktop/mcp/remove', {
  method: 'POST',
  body: JSON.stringify({ agentId }),
})

export const rollbackAgentMcp = (agentId) => request('/desktop/mcp/rollback', {
  method: 'POST',
  body: JSON.stringify({ agentId }),
})

/** 应用内配置型端（豆包）的 stdio 连接器参数：一律由服务端按真实 stateDir 生成，前端不拼路径。 */
export const fetchManualMcpConfig = (agentId) => request('/desktop/mcp/manual-config', {
  method: 'POST',
  body: JSON.stringify({ agentId }),
})

/** 原生目录选择（Electron preload 提供）；浏览器调试时回退为手填路径。 */
export async function pickDirectory() {
  try {
    if (globalThis.concertoDesktop?.pickDirectory) {
      const picked = await globalThis.concertoDesktop.pickDirectory()
      return typeof picked === 'string' && picked ? picked : null
    }
  } catch {
    return null
  }
  return null
}

export const hasNativeBridge = () => Boolean(globalThis.concertoDesktop)

/* ------------------------------------------------------------------ */
/* Phase 3：窗口贴合 / 分级唤醒 / 豆包轻回流                            */
/* ------------------------------------------------------------------ */

/**
 * 贴合 / 脱离 / 隐藏全部外部 Agent 窗口。
 * Electron 内优先走 preload IPC（主进程知道内容区屏幕原点与 DPI），浏览器调试回退到 HTTP。
 */
export async function dockDesktopAgent(payload = {}) {
  if (globalThis.concertoDesktop?.dockAgent) return globalThis.concertoDesktop.dockAgent(payload)
  return request('/desktop/dock', { method: 'POST', body: JSON.stringify(payload) })
}

export async function undockDesktopAgent(agentId) {
  if (globalThis.concertoDesktop?.dockAgent) return globalThis.concertoDesktop.dockAgent({ agentId, action: 'undock' })
  return request('/desktop/dock', { method: 'POST', body: JSON.stringify({ agentId, action: 'undock' }) })
}

export async function hideDockedDesktopAgents() {
  if (globalThis.concertoDesktop?.hideDocked) return globalThis.concertoDesktop.hideDocked()
  return request('/desktop/dock', { method: 'POST', body: JSON.stringify({ action: 'hide_all' }) })
}

export function launchDesktopAgent(payload = {}) {
  if (globalThis.concertoDesktop?.launchAgent) return globalThis.concertoDesktop.launchAgent(payload)
  return Promise.resolve({ ok: false, code: 'unsupported', detail: '仅 Electron 桌面可拉起本机 Agent' })
}

export const triggerDesktopAgent = (payload) => request('/desktop/trigger', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const requestLiteTaskPrompt = (payload) => request('/desktop/lite/prompt', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const submitLiteReply = (payload) => request('/desktop/lite/submit', {
  method: 'POST',
  body: JSON.stringify(payload),
})

/* ------------------------------------------------------------------ */
/* Phase 4：全局中心（Skill 分类库 / MCP 网关 / 一键聚合）               */
/* ------------------------------------------------------------------ */

export function fetchGlobalSkills({ category = '', keyword = '' } = {}) {
  const params = new URLSearchParams()
  if (category) params.set('category', category)
  if (keyword) params.set('keyword', keyword)
  const qs = params.toString()
  return request(`/desktop/global/skills${qs ? `?${qs}` : ''}`)
}

export const saveGlobalSkill = (payload) => request('/desktop/global/skills', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const deleteGlobalSkill = (id) => request('/desktop/global/skills', {
  method: 'DELETE',
  body: JSON.stringify({ id }),
})

export const syncGlobalSkills = (payload = {}) => request('/desktop/global/skills/sync', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const fetchGlobalMcp = () => request('/desktop/global/mcp')

export const upsertGlobalMcp = (payload) => request('/desktop/global/mcp', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const deleteGlobalMcp = (id) => request('/desktop/global/mcp', {
  method: 'DELETE',
  body: JSON.stringify({ id }),
})

export const previewGlobalMcpConverge = (payload = {}) => request('/desktop/global/mcp/converge', {
  method: 'POST',
  body: JSON.stringify({ ...payload, preview: true }),
})

export const convergeGlobalMcp = (payload = {}) => request('/desktop/global/mcp/converge', {
  method: 'POST',
  body: JSON.stringify({ ...payload, preview: false }),
})

export const rollbackGlobalMcp = (payload = {}) => request('/desktop/global/mcp/rollback', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export function fetchGlobalStatus(agentId = '') {
  return request(`/desktop/global/status${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
}

export const saveProjectMounts = (projectId, mounts, options = {}) => request('/desktop/global/mounts', {
  method: 'POST',
  body: JSON.stringify({ projectId, mounts, ...options }),
})

export const harvestScan = (payload = {}) => request('/desktop/global/harvest/scan', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const harvestApply = (payload = {}) => request('/desktop/global/harvest/apply', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const harvestRollback = (rollbackToken) => request('/desktop/global/harvest/rollback', {
  method: 'POST',
  body: JSON.stringify({ rollbackToken }),
})

/** Phase 5：本机 7+2 端只读联调体检（`probe` 才会 ping Win32 桥梁）。 */
export function fetchDesktopDiagnostics({ probe = false, refresh = false } = {}) {
  const params = new URLSearchParams()
  if (probe) params.set('probe', '1')
  if (refresh) params.set('refresh', '1')
  const qs = params.toString()
  return request(`/desktop/diagnostics${qs ? `?${qs}` : ''}`)
}

/* ------------------------------------------------------------------ */
/* Phase 6：统一协议会话（Codex app-server / OpenCode ACP）              */
/* ------------------------------------------------------------------ */

export function fetchDesktopSessions({ agentId = '', projectId = '', scope = '' } = {}) {
  const params = new URLSearchParams()
  if (agentId) params.set('agentId', agentId)
  if (projectId) params.set('projectId', projectId)
  if (scope) params.set('scope', scope)
  const qs = params.toString()
  return request(`/desktop/sessions${qs ? `?${qs}` : ''}`)
}

export const openDesktopSession = (payload) => request('/desktop/sessions', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const fetchDesktopSession = (sessionId) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}`)
export const fetchDesktopProjectHistory = (sessionId) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}/project-history`)

export const updateDesktopSession = (sessionId, patch) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
})

export const sendDesktopSessionMessage = (sessionId, payload) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}/messages`, {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const respondDesktopSessionRequest = (sessionId, payload) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}/respond`, {
  method: 'POST',
  body: JSON.stringify(payload),
})

/** 自由会话确认项目后转交原消息（同一 requestId 重放返回原转交结果）。 */
export const confirmDesktopProjectBinding = (sessionId, payload) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}/binding`, {
  method: 'POST',
  body: JSON.stringify(payload),
})

/** 计划批准后继续同一委派请求，不重新填写分工。 */
export const continueDesktopDelegation = (sessionId, requestId) => request(
  `/desktop/sessions/${encodeURIComponent(sessionId)}/delegations/${encodeURIComponent(requestId)}/continue`,
  { method: 'POST', body: JSON.stringify({}) },
)

export const cancelDesktopSession = (sessionId) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}/cancel`, {
  method: 'POST',
  body: JSON.stringify({}),
})

/** Runtime 权威的任务取消：未领取原子取消；已领取只记录请求并等待停止确认。 */
export const cancelDesktopTask = (input) => request('/desktop/tasks/cancel', {
  method: 'POST',
  body: JSON.stringify(input),
})

export const deleteDesktopSession = (sessionId) => request(`/desktop/sessions/${encodeURIComponent(sessionId)}`, {
  method: 'DELETE',
})

export function fetchNativeDesktopSessions({ agentId = '', refresh = false, limit = 80 } = {}) {
  const params = new URLSearchParams()
  if (agentId) params.set('agentId', agentId)
  if (refresh) params.set('refresh', '1')
  if (Number.isInteger(limit) && limit > 0) params.set('limit', String(limit))
  const qs = params.toString()
  return request(`/desktop/sessions/native${qs ? `?${qs}` : ''}`)
}

export const importNativeDesktopSession = (payload) => request('/desktop/sessions/import-native', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export function probeDesktopAgentProtocol({ agentId = '', refresh = false } = {}) {
  const params = new URLSearchParams()
  if (agentId) params.set('agentId', agentId)
  if (refresh) params.set('refresh', '1')
  return request(`/desktop/sessions/probe?${params.toString()}`)
}

export const bindAgentProtocol = (agentId, payload) => request(`/desktop/agents/${encodeURIComponent(String(agentId ?? ''))}/protocol`, {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const clearAgentProtocol = (agentId) => request(`/desktop/agents/${encodeURIComponent(String(agentId ?? ''))}/protocol`, {
  method: 'DELETE',
})

export const probeCustomConnector = (payload) => request('/connectors/probe', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const saveCustomConnector = (payload) => request('/connectors/custom', {
  method: 'POST',
  body: JSON.stringify(payload),
})

export const deleteCustomConnector = (id) => request(`/connectors/custom?id=${encodeURIComponent(String(id ?? ''))}`, {
  method: 'DELETE',
})

export function subscribeDesktopSessionEvents(sessionId, onEvent) {
  if (typeof EventSource === 'undefined' || !sessionId) return () => {}
  const boot = globalThis.__CONCERTO_BOOT__ ?? {}
  const base = boot.apiBase || boot.base || '/concerto'
  const token = boot.token ? `?token=${encodeURIComponent(boot.token)}` : ''
  const url = `${base}/desktop/sessions/${encodeURIComponent(sessionId)}/events${token}`
  const es = new EventSource(url)
  es.onmessage = (evt) => {
    try {
      const parsed = JSON.parse(evt.data)
      onEvent?.(parsed)
    } catch { /* ignore malformed frame */ }
  }
  return () => {
    try { es.close() } catch { /* ignore */ }
  }
}
