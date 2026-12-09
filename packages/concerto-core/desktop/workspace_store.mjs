/**
 * 多项目工作区持久化存储（JSON 原子写）。
 *
 * 管理：
 * - 已开启的项目列表（每个项目绑定 cwd / teamId / sessionId / runId / 角色编队）
 * - 当前激活 Tab（'hub' 主工作台，或某个 projectId）
 * - 全局「暂停自动唤醒」熔断开关
 *
 * 写入策略：先写同目录临时文件再 rename，避免杀进程时留下半截 JSON。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeMounts } from './global_registry.mjs'

const HUB_TAB = 'hub'

const nowIso = () => new Date().toISOString()

function normalizeRoster(roster) {
  const commander = typeof roster?.commander === 'string' && roster.commander.trim() ? roster.commander.trim() : null
  const toIds = (value) => Array.isArray(value)
    ? value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
  return {
    commander,
    workers: toIds(roster?.workers),
    reviewers: toIds(roster?.reviewers),
  }
}

function normalizeConversationRole(raw) {
  if (typeof raw?.id !== 'string' || !/^role-[a-f0-9-]+$/.test(raw.id)
    || typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.agentId !== 'string' || !raw.agentId.trim()) return null
  return {
    id: raw.id,
    name: raw.name.trim().slice(0, 60),
    agentId: raw.agentId.trim(),
    duties: typeof raw.duties === 'string' ? raw.duties.trim().slice(0, 3000) : '',
    avatar: typeof raw.avatar === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(raw.avatar) ? raw.avatar : 'default',
    model: typeof raw.model === 'string' ? raw.model.trim().slice(0, 160) : '',
  }
}

function sanitizeProject(raw) {
  if (!raw || typeof raw !== 'object') return null
  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : ''
  if (!projectId) return null
  return {
    projectId,
    name: typeof raw.name === 'string' ? raw.name : projectId,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    context: typeof raw.context === 'string' ? raw.context : '',
    defaultRoleId: typeof raw.defaultRoleId === 'string' ? raw.defaultRoleId : '',
    teamId: typeof raw.teamId === 'string' ? raw.teamId : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    runId: typeof raw.runId === 'string' ? raw.runId : '',
    ...(raw.onDemandCollaboration === true ? { onDemandCollaboration: true } : {}),
    roster: normalizeRoster(raw.roster),
    mounts: normalizeMounts(raw.mounts),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
  }
}

/**
 * @param {object} options
 * @param {string} options.stateDir 状态根目录（文件落在 <stateDir>/desktop/workspaces.json）
 * @param {string} [options.filePath] 直接指定文件路径（测试用）
 */
export function createWorkspaceStore({ stateDir = '', filePath = '' } = {}) {
  const targetPath = filePath || join(stateDir || '.', 'desktop', 'workspaces.json')
  const state = {
    version: 1,
    activeTab: HUB_TAB,
    automationPaused: false,
    projects: new Map(),
    conversationRoles: new Map(),
    defaultRoleId: '',
    // 仅表示「当前工作区是否打开该项目的标签」；关闭标签不会删除项目记录、任务或席位租约。
    closedTabs: new Set(),
  }

  const load = () => {
    if (!targetPath || !existsSync(targetPath)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(targetPath, 'utf8'))
    } catch {
      // 损坏文件不阻塞启动：保留原文件供人工检查，从空状态继续。
      try { renameSync(targetPath, `${targetPath}.corrupt-${Date.now()}`) } catch { /* ignore */ }
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    state.automationPaused = parsed.automationPaused === true
    state.defaultRoleId = typeof parsed.defaultRoleId === 'string' ? parsed.defaultRoleId : ''
    for (const raw of Array.isArray(parsed.conversationRoles) ? parsed.conversationRoles : []) {
      const role = normalizeConversationRole(raw)
      if (role) state.conversationRoles.set(role.id, role)
    }
    const projects = Array.isArray(parsed.projects) ? parsed.projects : []
    for (const raw of projects) {
      const project = sanitizeProject(raw)
      if (project) state.projects.set(project.projectId, project)
    }
    const tab = typeof parsed.activeTab === 'string' ? parsed.activeTab : HUB_TAB
    state.activeTab = tab === HUB_TAB || state.projects.has(tab) ? tab : HUB_TAB
    const closed = Array.isArray(parsed.closedTabs) ? parsed.closedTabs : []
    for (const raw of closed) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (id && state.projects.has(id)) state.closedTabs.add(id)
    }
  }

  const persist = () => {
    if (!targetPath) return
    const payload = {
      version: 1,
      activeTab: state.activeTab,
      automationPaused: state.automationPaused,
      projects: [...state.projects.values()],
      conversationRoles: [...state.conversationRoles.values()],
      defaultRoleId: state.defaultRoleId,
      closedTabs: [...state.closedTabs],
    }
    mkdirSync(dirname(targetPath), { recursive: true })
    const tmp = `${targetPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, targetPath)
  }

  load()

  return {
    filePath: targetPath,

    listConversationRoles() {
      return [...state.conversationRoles.values()].map((role) => ({ ...role }))
    },

    getConversationRole(id) {
      const role = state.conversationRoles.get(id)
      return role ? { ...role } : null
    },

    saveConversationRole(input) {
      if (input.id && !state.conversationRoles.has(input.id)) {
        return { ok: false, code: 'not_found', detail: '角色已不存在。' }
      }
      const role = normalizeConversationRole({ ...input, id: input.id || `role-${randomUUID()}` })
      if (!role) return { ok: false, code: 'invalid', detail: '请输入角色名称并选择运行端。' }
      state.conversationRoles.set(role.id, role)
      persist()
      return { ok: true, role: { ...role } }
    },

    getDefaultRoleId() { return state.defaultRoleId },

    setDefaultRoleId(id) {
      state.defaultRoleId = id
      persist()
      return { ok: true, defaultRoleId: id }
    },

    listProjects() {
      return [...state.projects.values()].map((project) => ({
        ...project,
        open: !state.closedTabs.has(project.projectId),
        roster: {
          commander: project.roster.commander,
          workers: [...project.roster.workers],
          reviewers: [...project.roster.reviewers],
        },
        mounts: normalizeMounts(project.mounts),
      }))
    },

    getProject(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      const project = id ? state.projects.get(id) : null
      if (!project) return null
      return {
        ...project,
        roster: { ...project.roster, workers: [...project.roster.workers], reviewers: [...project.roster.reviewers] },
        mounts: normalizeMounts(project.mounts),
      }
    },

    createProject(input = {}) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) return { ok: false, code: 'invalid', detail: 'project name is required' }
      const projectId = typeof input.projectId === 'string' && input.projectId.trim()
        ? input.projectId.trim()
        : `proj-${randomUUID().slice(0, 8)}`
      if (state.projects.has(projectId)) {
        return { ok: false, code: 'conflict', detail: `project "${projectId}" already exists` }
      }
      const at = nowIso()
      const project = sanitizeProject({
        projectId,
        name,
        cwd: input.cwd,
        context: input.context,
        defaultRoleId: input.defaultRoleId,
        teamId: input.teamId,
        sessionId: input.sessionId,
        runId: input.runId,
        roster: input.roster,
        mounts: input.mounts,
        createdAt: at,
        updatedAt: at,
      })
      state.projects.set(projectId, project)
      state.closedTabs.delete(projectId)
      state.activeTab = projectId
      persist()
      return {
        ok: true,
        project: { ...project, roster: { ...project.roster }, mounts: normalizeMounts(project.mounts) },
        activeTab: state.activeTab,
      }
    },

    updateProject(projectId, patch = {}) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      const project = state.projects.get(id)
      if (!project) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      if (typeof patch.name === 'string' && patch.name.trim()) project.name = patch.name.trim()
      if (typeof patch.cwd === 'string') project.cwd = patch.cwd
      if (typeof patch.context === 'string') project.context = patch.context
      if (typeof patch.defaultRoleId === 'string') project.defaultRoleId = patch.defaultRoleId
      if (typeof patch.teamId === 'string') project.teamId = patch.teamId
      if (typeof patch.sessionId === 'string') project.sessionId = patch.sessionId
      if (typeof patch.runId === 'string') project.runId = patch.runId
      if (patch.onDemandCollaboration === true) project.onDemandCollaboration = true
      if (patch.roster && typeof patch.roster === 'object') project.roster = normalizeRoster(patch.roster)
      if (patch.mounts && typeof patch.mounts === 'object') project.mounts = normalizeMounts(patch.mounts)
      project.updatedAt = nowIso()
      persist()
      return { ok: true, project: { ...project, roster: { ...project.roster }, mounts: normalizeMounts(project.mounts) } }
    },

    updateRoster(projectId, roster) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      const project = state.projects.get(id)
      if (!project) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      project.roster = normalizeRoster(roster)
      project.updatedAt = nowIso()
      persist()
      return { ok: true, project: { ...project, roster: { ...project.roster }, mounts: normalizeMounts(project.mounts) } }
    },

    /** Phase 4：保存按席位挂载的 Skill 分类与 MCP 聚合模式。 */
    updateMounts(projectId, mounts) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      const project = state.projects.get(id)
      if (!project) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      project.mounts = normalizeMounts(mounts)
      project.updatedAt = nowIso()
      persist()
      return { ok: true, project: { ...project, roster: { ...project.roster }, mounts: normalizeMounts(project.mounts) } }
    },

    /** 只关闭工作区标签：项目记录、Run、任务、成果与席位租约全部保留。 */
    closeTab(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      if (!id || !state.projects.has(id)) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      state.closedTabs.add(id)
      let activeTab = state.activeTab
      if (activeTab === id) {
        const open = [...state.projects.keys()].filter((pid) => !state.closedTabs.has(pid))
        const index = [...state.projects.keys()].indexOf(id)
        const next = open.find((pid) => [...state.projects.keys()].indexOf(pid) > index) ?? open[open.length - 1] ?? HUB_TAB
        activeTab = next
      }
      state.activeTab = activeTab
      persist()
      return { ok: true, closed: id, activeTab: state.activeTab }
    },

    /** 从已有项目重新打开标签；不改变项目自身状态。 */
    openTab(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      if (!id || !state.projects.has(id)) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      state.closedTabs.delete(id)
      state.activeTab = id
      persist()
      return { ok: true, opened: id, activeTab: state.activeTab }
    },

    removeProject(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      if (!state.projects.has(id)) return { ok: false, code: 'not_found', detail: `project "${id}" not found` }
      state.projects.delete(id)
      state.closedTabs.delete(id)
      if (state.activeTab === id) state.activeTab = HUB_TAB
      persist()
      return { ok: true, removed: id, activeTab: state.activeTab }
    },

    getActiveTab() {
      return state.activeTab
    },

    setActiveTab(tab) {
      const next = typeof tab === 'string' && tab.trim() ? tab.trim() : HUB_TAB
      if (next !== HUB_TAB && !state.projects.has(next)) {
        return { ok: false, code: 'not_found', detail: `project "${next}" not found` }
      }
      state.activeTab = next
      persist()
      return { ok: true, activeTab: state.activeTab }
    },

    isAutomationPaused() {
      return state.automationPaused === true
    },

    setAutomationPaused(paused) {
      state.automationPaused = paused === true
      persist()
      return { ok: true, automationPaused: state.automationPaused }
    },

    reload() {
      state.projects.clear()
      state.closedTabs.clear()
      state.activeTab = HUB_TAB
      state.automationPaused = false
      load()
      return { ok: true, projects: state.projects.size, activeTab: state.activeTab }
    },
  }
}

export const WORKSPACE_HUB_TAB = HUB_TAB
