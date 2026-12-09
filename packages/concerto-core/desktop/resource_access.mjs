/**
 * 项目席位资源授权（Phase 6 · 第四步）。
 *
 * 唯一职责：把「服务端已确认的项目 + 成员」翻译成该席位当前可用的
 * Skill 分类、MCP 上游、展示模式和直出上游。模型提交的项目名、角色、
 * 成员或目录都不进入这里；调用方必须先通过租约、会话绑定或 Runtime
 * 执行记录取得可信 project / memberId。
 */
import { normalizeMounts } from './global_registry.mjs'

const SEAT_KEYS = ['commander', 'worker', 'reviewer']

export function roleInProject(project, agentId) {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!project || !id) return null
  if (project.roster?.commander === id) return 'commander'
  if ((project.roster?.workers ?? []).includes(id)) return 'worker'
  if ((project.roster?.reviewers ?? []).includes(id)) return 'reviewer'
  return null
}

/** 普通项目会话从其服务端绑定取得显式项目授权。 */
export function resolveProjectResourceAccess(project, availableServers) {
  if (!project) return { ok: false, code: 'not_found', detail: '项目不存在' }
  const mounts = normalizeMounts(project.mounts)
  return {
    ok: true,
    skillIds: mounts.skillIds ?? [],
    skillCategories: null,
    allowedServers: (mounts.allowedServers ?? []).filter((id) => availableServers.includes(id)),
  }
}

export function canReadGlobalSkill(access, skill) {
  return (access.skillCategories === null || access.skillCategories?.includes(skill.category))
    && (access.skillIds == null || access.skillIds.includes(skill.id))
    && !access.legacyNoProject
}

/**
 * @param {object} project workspaceStore 项目
 * @param {object} input
 * @param {string} input.memberId 服务端可信成员 id
 * @param {string} [input.roleKind] 调用方已确认的角色；与项目编队不一致时拒绝
 * @param {string[]} [input.availableServers] 当前唯一真源里已启用的上游 id
 */
export function resolveSeatResourceAccess(project, { memberId, roleKind = '', availableServers = [] } = {}) {
  const id = typeof memberId === 'string' ? memberId.trim() : ''
  if (!project) return { ok: false, code: 'not_found', detail: '项目不存在' }
  if (!id) return { ok: false, code: 'unauthorized', detail: '缺少可信成员身份' }
  const actualRole = roleInProject(project, id)
  if (!actualRole) return { ok: false, code: 'unauthorized', detail: '该成员已不在项目席位中' }
  if (roleKind && roleKind !== actualRole) {
    return { ok: false, code: 'unauthorized', detail: `成员角色已变化：请求 ${roleKind}，当前 ${actualRole}` }
  }

  const mounts = normalizeMounts(project.mounts)
  const enabled = [...new Set((Array.isArray(availableServers) ? availableServers : [])
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean))]
  // 旧配置没有 allowedServers 字段：沿用「全部已启用上游」的既有语义。
  // 显式 [] 是用户明确撤销全部上游，不能回退成全部。
  const legacyServerAccess = mounts.allowedServers === null
  const allowedServers = legacyServerAccess ? enabled : mounts.allowedServers.filter((serverId) => enabled.includes(serverId))
  // directServers 为空沿用既有「全部获准上游直出」；非空时只保留仍获授权且启用的上游。
  const directServers = mounts.mcpMode !== 'direct'
    ? []
    : (mounts.directServers.length > 0 ? mounts.directServers : allowedServers)
      .filter((serverId) => allowedServers.includes(serverId))

  return {
    ok: true,
    projectId: project.projectId,
    memberId: id,
    roleKind: actualRole,
    seat: actualRole,
    skillCategories: project.onDemandCollaboration ? null : [...(mounts.skillCategories[actualRole] ?? [])],
    skillIds: mounts.skillIds,
    allowedServers,
    explicitServerGrant: mounts.allowedServers,
    legacyServerAccess,
    mcpMode: mounts.mcpMode,
    directServers,
    mounts,
  }
}

export function seatKeys() {
  return [...SEAT_KEYS]
}
