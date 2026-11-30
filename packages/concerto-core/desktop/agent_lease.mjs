/**
 * 跨项目单实例租约调度器（纯领域模块，无 IO、无定时器）。
 *
 * 约束：同一台机器上，同一款桌面端在任意时刻最多服务 **1 个项目** 的 **1 个任务**。
 * 这样既保证「一个 Cursor 窗口不会同时被两个项目指挥」，也保证跨项目排队是 FIFO。
 *
 * 状态机：
 *   offline  连接器不可达 / 未安装，不参与租约
 *   idle     可被租用
 *   leased   已归属某个项目（尚未开始执行）
 *   busy     该项目的执行正在进行
 *
 * 所有方法都同步返回结果，方便测试与 UI 立即反馈；释放时会自动把队首交给下一个项目。
 */

const OFFLINE = 'offline'
const IDLE = 'idle'
const LEASED = 'leased'
const BUSY = 'busy'

const nowIso = () => new Date().toISOString()

function createSlot(agentId) {
  return {
    agentId,
    state: IDLE,
    lease: null,
    queue: [],
    updatedAt: nowIso(),
  }
}

function publicLease(lease) {
  return lease ? { ...lease } : null
}

function publicSlot(slot) {
  return {
    agentId: slot.agentId,
    state: slot.state,
    lease: publicLease(slot.lease),
    queue: slot.queue.map((item) => ({ ...item })),
    queueLength: slot.queue.length,
    updatedAt: slot.updatedAt,
  }
}

/**
 * @param {object} options
 * @param {Array<{id:string}>} [options.catalog] Agent 目录，用来初始化槽位
 * @param {() => string} [options.now] 可注入时钟（测试用）
 */
export function createAgentLeaseManager({ catalog = [], now = nowIso } = {}) {
  const slots = new Map()
  const grantListeners = new Set()

  for (const agent of catalog) {
    if (agent?.id) slots.set(agent.id, createSlot(agent.id))
  }

  const ensureSlot = (agentId) => {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return null
    if (!slots.has(id)) slots.set(id, createSlot(id))
    return slots.get(id)
  }

  const touch = (slot) => {
    slot.updatedAt = now()
    return slot
  }

  const notifyGrant = (slot, lease, reason) => {
    for (const listener of grantListeners) {
      try { listener({ agentId: slot.agentId, lease: publicLease(lease), reason }) } catch { /* 单个监听器失败不影响调度 */ }
    }
  }

  /** 把队首授给等待中的项目；返回被授出的租约（没有则 null）。 */
  const grantNext = (slot, reason) => {
    if (slot.state === OFFLINE || slot.lease) return null
    const head = slot.queue.shift()
    if (!head) {
      slot.state = IDLE
      touch(slot)
      return null
    }
    slot.lease = {
      agentId: slot.agentId,
      projectId: head.projectId,
      taskId: head.taskId ?? null,
      grantedAt: now(),
      requestedAt: head.requestedAt,
      reason,
    }
    slot.state = BUSY
    touch(slot)
    notifyGrant(slot, slot.lease, reason)
    return publicLease(slot.lease)
  }

  return {
    /**
     * 申请某桌面端在某个项目下的租约。
     * 幂等：同一项目同一任务重复申请返回既有租约，不会重复排队。
     */
    acquire({ agentId, projectId, taskId = null } = {}) {
      const slot = ensureSlot(agentId)
      if (!slot) return { ok: false, code: 'invalid', detail: 'agentId required' }
      const project = typeof projectId === 'string' ? projectId.trim() : ''
      if (!project) return { ok: false, code: 'invalid', detail: 'projectId required' }
      if (slot.state === OFFLINE) {
        return { ok: false, code: 'offline', detail: `agent "${slot.agentId}" is offline`, state: OFFLINE }
      }
      if (slot.lease && slot.lease.projectId === project) {
        return { ok: true, granted: true, replayed: true, lease: publicLease(slot.lease), state: slot.state }
      }
      if (!slot.lease) {
        slot.lease = {
          agentId: slot.agentId,
          projectId: project,
          taskId,
          grantedAt: now(),
          requestedAt: now(),
          reason: 'acquire',
        }
        slot.state = BUSY
        touch(slot)
        notifyGrant(slot, slot.lease, 'acquire')
        return { ok: true, granted: true, lease: publicLease(slot.lease), state: slot.state }
      }
      const existing = slot.queue.findIndex((item) => item.projectId === project && (item.taskId ?? null) === (taskId ?? null))
      if (existing >= 0) {
        touch(slot)
        return {
          ok: true, granted: false, queued: true, position: existing + 1,
          blockedBy: publicLease(slot.lease), queueLength: slot.queue.length,
        }
      }
      slot.queue.push({ projectId: project, taskId, requestedAt: now() })
      touch(slot)
      return {
        ok: true,
        granted: false,
        queued: true,
        position: slot.queue.length,
        blockedBy: publicLease(slot.lease),
        queueLength: slot.queue.length,
      }
    },

    /** 释放租约；若队列非空，自动交接给队首项目。 */
    release(agentId, { projectId = null } = {}) {
      const slot = ensureSlot(agentId)
      if (!slot) return { ok: false, code: 'invalid', detail: 'agentId required' }
      if (!slot.lease) return { ok: true, released: false, handedOff: null, state: slot.state }
      if (projectId && slot.lease.projectId !== projectId) {
        return {
          ok: false,
          code: 'conflict',
          detail: `agent "${slot.agentId}" is leased by project "${slot.lease.projectId}"`,
          lease: publicLease(slot.lease),
        }
      }
      const previous = publicLease(slot.lease)
      slot.lease = null
      slot.state = IDLE
      touch(slot)
      const handedOff = grantNext(slot, 'handoff')
      return { ok: true, released: true, previous, handedOff, state: slot.state }
    },

    /**
     * 项目结束时回收其全部席位痕迹：释放仍由它持有的租约，并移除它在其它席位上的排队项。
     * 仅按持有者释放不够：项目 B 可能排在项目 A 的队列里，删除 B 时 A 的队列也必须同步移除，
     * 否则队首会指向已不存在的项目，FIFO 交接被幽灵项阻塞。
     */
    releaseProject(projectId) {
      const project = typeof projectId === 'string' ? projectId.trim() : ''
      if (!project) return { ok: false, code: 'invalid', detail: 'projectId required' }
      const released = []
      const dequeued = []
      for (const slot of slots.values()) {
        const queuedBefore = slot.queue.length
        slot.queue = slot.queue.filter((item) => item.projectId !== project)
        if (slot.queue.length !== queuedBefore) dequeued.push(slot.agentId)
        if (slot.lease?.projectId === project) {
          const previous = publicLease(slot.lease)
          slot.lease = null
          slot.state = IDLE
          touch(slot)
          const handedOff = grantNext(slot, 'project_released')
          released.push({ agentId: slot.agentId, previous, handedOff })
          continue
        }
        if (slot.queue.length !== queuedBefore) touch(slot)
      }
      return { ok: true, projectId: project, released, dequeued }
    },

    /** 强制回收：无视当前占用直接拿回，并把队首交给下一个项目。 */
    forceReclaim(agentId, reason = 'force_reclaim') {
      const slot = ensureSlot(agentId)
      if (!slot) return { ok: false, code: 'invalid', detail: 'agentId required' }
      const previous = publicLease(slot.lease)
      slot.lease = null
      slot.state = IDLE
      touch(slot)
      const handedOff = grantNext(slot, reason)
      return { ok: true, reclaimed: Boolean(previous), previous, handedOff }
    },

    /** 连接器探活结果回流：离线时清空租约并让排队者继续等待。 */
    setAvailability(agentId, available) {
      const slot = ensureSlot(agentId)
      if (!slot) return { ok: false, code: 'invalid', detail: 'agentId required' }
      if (available) {
        if (slot.state === OFFLINE) {
          slot.state = IDLE
          touch(slot)
          grantNext(slot, 'back_online')
        }
        return { ok: true, state: slot.state }
      }
      const previous = publicLease(slot.lease)
      slot.lease = null
      slot.state = OFFLINE
      touch(slot)
      return { ok: true, state: slot.state, revoked: previous }
    },

    setBusy(agentId, busy, taskId = null) {
      const slot = ensureSlot(agentId)
      if (!slot) return { ok: false, code: 'invalid', detail: 'agentId required' }
      if (!slot.lease) return { ok: false, code: 'not_found', detail: 'no active lease' }
      if (taskId && slot.lease.taskId && slot.lease.taskId !== taskId) {
        return { ok: false, code: 'conflict', detail: 'lease belongs to another task' }
      }
      slot.state = busy ? BUSY : LEASED
      touch(slot)
      return { ok: true, lease: publicLease(slot.lease), state: slot.state }
    },

    leaseOf(agentId) {
      const slot = slots.get(String(agentId ?? ''))
      return slot ? publicLease(slot.lease) : null
    },

    /** 某项目当前占用了哪些桌面端。 */
    leasesForProject(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : ''
      const leases = []
      for (const slot of slots.values()) {
        if (slot.lease && (!id || slot.lease.projectId === id)) leases.push(publicLease(slot.lease))
      }
      return leases
    },

    snapshot() {
      return [...slots.values()].map(publicSlot)
    },

    onGrant(listener) {
      if (typeof listener !== 'function') return () => {}
      grantListeners.add(listener)
      return () => grantListeners.delete(listener)
    },

    reset() {
      for (const slot of slots.values()) {
        slot.lease = null
        slot.queue = []
        slot.state = IDLE
        touch(slot)
      }
    },
  }
}
