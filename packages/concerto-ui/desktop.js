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
