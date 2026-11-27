/**
 * 触发引擎契约（Phase 2 的占位实现，Phase 1 零副作用）。
 *
 * 目标形态：按目录里的 triggerOrder 依次尝试「协议直连 → CDP → UIA」把一段意图
 * 送达外部桌面端（新建对话、粘贴任务、点击发送、读取回复）。
 *
 * Phase 1 只做「计划」：根据 Agent 能力与租约状态给出可执行顺序与预计耗时，
 * 不启动浏览器、不注入键鼠、不加载 FFI。
 *
 * 契约：
 *   plan(agentId)            -> { ok, agentId, order:[{channel, ready, detail}] }
 *   describe(agentId)        -> { ok, channels, capabilities }
 *   fire({ agentId, intent })-> { ok:false, code:'phase2_stub', plan }  // 永不产生副作用
 */

const CHANNEL_LABEL = Object.freeze({
  protocol: '协议直连（ACP / app-server）',
  cdp: 'CDP 调试端口',
  uia: 'UIA 键鼠模拟',
})

export function createTriggerEngine({ agentLease = null, catalog = [] } = {}) {
  const findAgent = (agentId) => {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return null
    return catalog.find((item) => item.id === id) ?? null
  }

  const channelReady = (agent, channel) => {
    if (!agent) return false
    if (channel === 'protocol') return agent.capabilities?.protocol === true
    if (channel === 'cdp') return agent.capabilities?.mcp === true || agent.capabilities?.codeWorkspace === true
    if (channel === 'uia') return agent.capabilities?.mcp !== true
    return false
  }

  const plan = (agentId) => {
    const agent = findAgent(agentId)
    if (!agent) return { ok: false, code: 'not_found', detail: `agent "${agentId}" is not in catalog` }
    const lease = agentLease?.leaseOf(agent.id) ?? null
    const order = (agent.triggerOrder ?? []).map((channel) => ({
      channel,
      label: CHANNEL_LABEL[channel] ?? channel,
      ready: channelReady(agent, channel),
      detail: lease
        ? `单实例租约归项目 ${lease.projectId}，需等待释放`
        : (channelReady(agent, channel) ? 'Phase 2 接入' : '当前端不支持该通道'),
    }))
    return {
      ok: true,
      agentId: agent.id,
      phase: 2,
      order,
      lease,
      ready: order.some((item) => item.ready),
    }
  }

  return {
    plan,
    describe(agentId) {
      const agent = findAgent(agentId)
      if (!agent) return { ok: false, code: 'not_found', detail: `agent "${agentId}" is not in catalog` }
      return {
        ok: true,
        agentId: agent.id,
        name: agent.name,
        capabilities: { ...agent.capabilities },
        channels: (agent.triggerOrder ?? []).map((channel) => ({
          channel,
          label: CHANNEL_LABEL[channel] ?? channel,
          ready: channelReady(agent, channel),
        })),
      }
    },
    fire({ agentId, intent } = {}) {
      const planned = plan(agentId)
      return {
        ok: false,
        code: 'phase2_stub',
        detail: 'Phase 1 只提供触发契约与计划，真实键鼠/协议触发将在 Phase 2 接入',
        intent: typeof intent === 'string' ? intent.slice(0, 200) : null,
        plan: planned,
      }
    },
  }
}
