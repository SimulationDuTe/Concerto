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

export const removeDesktopProject = (projectId) => request(
  `/desktop/projects/${encodeURIComponent(projectId)}`,
  { method: 'DELETE' },
)

export const setAutomationPause = (paused) => request('/desktop/automation-pause', {
  method: 'POST',
  body: JSON.stringify({ paused: Boolean(paused) }),
})

/* ------------------------------------------------------------------ */
/* Phase 2：本机扫描与 MCP 注入                                        */
/* ------------------------------------------------------------------ */

export const fetchDesktopDiscovery = (refresh = false) => request(`/desktop/discovery${refresh ? '?refresh=1' : ''}`)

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
