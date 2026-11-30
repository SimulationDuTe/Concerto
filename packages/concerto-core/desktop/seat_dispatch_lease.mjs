/**
 * 席位租约派发闸门（纯领域模块）。
 *
 * 设计约束：同一台机器上，同一款桌面端在任意时刻只服务 1 个项目。
 * 项目发起受管执行（Worker 派发 / 独立审查派发）前，必须由服务端核对租约归属：
 * - 归属当前项目 → 放行；
 * - 归属其它项目 → 保留指名成员、把当前项目排入 FIFO 队列，返回 lease_busy，不创建执行；
 * - 无租约 → 尝试授予；被抢占时同样排队。
 *
 * 平台托管 / 网页 / 自定义 API 成员不占用本机桌面实例，沿用各自已声明的并发规则。
 */

export const LEASE_EXEMPT_SOURCES = new Set(['hosted', 'web', 'api'])

export function isLeaseGovernedMember(target) {
  return Boolean(target) && !LEASE_EXEMPT_SOURCES.has(target.source)
}

export function leaseQueuedResult(target, lease, queued, taskId) {
  const position = Number.isInteger(queued?.position) ? queued.position : 1
  return {
    ok: false,
    code: 'lease_busy',
    state: 'blocked',
    memberId: target.id,
    taskId: taskId ?? null,
    queuePosition: position,
    queueLength: Number.isInteger(queued?.queueLength) ? queued.queueLength : position,
    blockedBy: lease ? { ...lease } : null,
    detail: `成员 "${target.id}" 正被项目 "${lease?.projectId ?? 'unknown'}" 占用；已保留指名成员并排队（第 ${position} 位），获得席位租约后才能派发`,
  }
}

/**
 * @param {{ leaseOf: Function, acquire: Function }} agentLease
 * @returns {(input: { scope: object, target: object, taskId?: string }) => object} 闸门
 */
export function createSeatLeaseGuard(agentLease) {
  return function ensureSeatLease({ scope, target, taskId = null } = {}) {
    if (!isLeaseGovernedMember(target)) return { ok: true, exempt: true }
    const projectId = scope?.projectId
    if (!projectId) return { ok: false, code: 'precondition_failed', detail: '项目作用域缺失，无法核对席位租约' }
    const lease = agentLease.leaseOf(target.id)
    if (!lease) {
      const acquired = agentLease.acquire({ agentId: target.id, projectId, taskId })
      if (!acquired.ok) {
        return { ok: false, code: acquired.code || 'lease_conflict', detail: acquired.detail || '席位租约申请失败', memberId: target.id }
      }
      if (acquired.granted) return { ok: true, lease: acquired.lease ?? agentLease.leaseOf(target.id) }
      return leaseQueuedResult(target, acquired.blockedBy ?? null, acquired, taskId)
    }
    if (lease.projectId === projectId) return { ok: true, lease }
    const queued = agentLease.acquire({ agentId: target.id, projectId, taskId })
    return leaseQueuedResult(target, lease, queued, taskId)
  }
}
