/**
 * 项目工作区的本地界面状态（纯逻辑，零 React / DOM 依赖）。
 *
 * 只保存项目默认打开的 Agent 会话。
 * 任务、审批、成果与审查事实仍由 Team Runtime 投影提供，这里不复制业务状态。
 */

const VIEW_KEY = 'concerto.projectView.v1'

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

/** 读取全部项目的会话 Agent 选择。 */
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
 * 3. 没有可用 Commander 时回到项目的对话创建入口。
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
  return ''
}
