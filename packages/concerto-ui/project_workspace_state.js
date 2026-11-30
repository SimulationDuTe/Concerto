/**
 * 项目工作区的本地界面状态（纯逻辑，零 React / DOM 依赖）。
 *
 * 只保存“用户上次看到哪里”：项目默认打开哪位成员的会话、项目面板是否展开。
 * 任务、审批、成果与审查事实仍由 Team Runtime 投影提供，这里不复制业务状态。
 */

const VIEW_KEY = 'concerto.projectView.v1'
const PANEL_KEY = 'concerto.projectPanel.v1'

function storageOf(explicit) {
  if (explicit && typeof explicit.getItem === 'function') return explicit
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function readMap(key, storage) {
  const store = storageOf(storage)
  if (!store) return {}
  try {
    const raw = store.getItem(key)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeMap(key, map, storage) {
  const store = storageOf(storage)
  if (!store) return
  try {
    store.setItem(key, JSON.stringify(map))
  } catch { /* 配额或隐私模式失败不阻断会话 */ }
}

/** 读取全部项目的视图选择：projectId -> agentId | 'team'。 */
export function readProjectViewMap(storage) {
  return readMap(VIEW_KEY, storage)
}

export function readProjectView(projectId, storage) {
  if (!projectId) return ''
  const value = readProjectViewMap(storage)[projectId]
  return typeof value === 'string' ? value : ''
}

export function writeProjectView(projectId, view, storage) {
  if (!projectId || typeof view !== 'string' || !view) return
  const map = readProjectViewMap(storage)
  map[projectId] = view
  writeMap(VIEW_KEY, map, storage)
}

/**
 * 项目默认进入会话：
 * 1. 上次选择仍在当前编队内时恢复；
 * 2. 否则进入 Commander；
 * 3. 没有可用 Commander 时回落到现有编队/连接入口（团队页）。
 * 无效席位（成员已移除、旧版 'team' 选择）不继续沿用。
 */
export function resolveProjectView(project, savedView) {
  const roster = project?.roster || {}
  const seats = new Set([
    roster.commander,
    ...(Array.isArray(roster.workers) ? roster.workers : []),
    ...(Array.isArray(roster.reviewers) ? roster.reviewers : []),
  ].filter(Boolean))
  const saved = typeof savedView === 'string' ? savedView : ''
  if (saved && saved !== 'team' && seats.has(saved)) return saved
  if (roster.commander) return roster.commander
  return 'team'
}

/** 读取全部项目的面板展开状态：projectId -> boolean。 */
export function readProjectPanelMap(storage) {
  const raw = readMap(PANEL_KEY, storage)
  const out = {}
  for (const [projectId, value] of Object.entries(raw)) {
    if (value === true) out[projectId] = true
  }
  return out
}

export function isProjectPanelOpen(projectId, storage) {
  if (!projectId) return false
  return readProjectPanelMap(storage)[projectId] === true
}

export function writeProjectPanelOpen(projectId, open, storage) {
  if (!projectId) return
  const map = readProjectPanelMap(storage)
  if (open) map[projectId] = true
  else delete map[projectId]
  writeMap(PANEL_KEY, map, storage)
}
