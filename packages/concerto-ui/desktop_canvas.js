/**
 * 桌面工作台画布策略（纯函数，零 React / DOM 依赖）。
 *
 * 这里集中回答两个问题，App 与 AgentWorkspaceView 共用，避免「主工作台无脑隐藏窗口」回归：
 * 1. 当前右侧画布是否是一个具体 Agent 的真实承载区（`computeCanvasMode`）；
 * 2. 该承载区是否值得尝试自动贴合原生窗口（`shouldAttemptDock`）。
 */

export const HUB_TAB = 'hub'
export const TEAM_VIEW = 'team'

const text = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 计算右侧画布模式：
 * - `hidden`：总览欢迎页 / 项目乐团总览 / 全局中心 / 选角舞台 / 命令面板 / 配置抽屉打开 / 统一协议会话态；
 * - `agent`：当前展示的是某个具体 Agent 的原生窗口承载区（主工作台或项目内皆然）。
 */
export function computeCanvasMode({
  tab,
  view,
  selectedAgentId,
  center = false,
  stage = false,
  palette = false,
  configOpen = false,
  surfaceMode = 'native',
  hubTab = HUB_TAB,
  teamView = TEAM_VIEW,
} = {}) {
  if (center || stage || palette || configOpen || surfaceMode === 'session') return 'hidden'
  const agentId = text(selectedAgentId)
  if (!agentId) return 'hidden'
  if (text(tab) === hubTab) return 'agent'
  return text(view) && text(view) !== teamView ? 'agent' : 'hidden'
}

/**
 * 判定一个 Agent 默认展示统一协议会话还是原厂桌面兼容窗口。
 * 统一协议会话优先（对齐 T3 Code）：所有启用 unifiedSession 的端默认直接进入 Concerto 统一会话，
 * 绝不自动贴合/劫持外部桌面窗口；原厂应用仅在用户主动切换时打开。
 */
export function defaultSurfaceMode(agent) {
  if (agent?.unifiedSession === true) return 'session'
  return 'native'
}

/**
 * 是否应该尝试自动贴合：
 * - 必须处于具体 Agent 承载区且存在原生 Electron 桥；
 * - 只有「正在运行 / 有已知 PID / 已安装」的端才尝试，避免给未安装端制造无谓的失败提示。
 * 真正的窗口存在性由主进程 findWindow 决定，找不到时 UI 走干净空态与「启动并贴合」。
 */
export function shouldAttemptDock({ canvasActive, hasBridge, agent } = {}) {
  if (!canvasActive || !hasBridge) return false
  if (!agent || !text(agent.id)) return false
  if (agent.windowsAppId) return agent.windowsAppInstalled === true
  if (agent.nativeEmbedding) return agent.launchable === true
  if (Array.isArray(agent.pids) && agent.pids.length > 0) return true
  if (agent.running === true) return true
  return agent.installed === true
}

/** 统一协议探测结果文案：配置页、会话入口和运行态角标必须使用同一套阻塞理由。 */
export function protocolProbeLabel(probe, { bound = true } = {}) {
  if (!bound) return '未绑定统一协议'
  if (!probe) return '待协议握手'
  if (probe.ok === true) return '协议握手通过'
  if (probe.code === 'binary_missing') return '未检测到 ACP 可执行文件'
  if (probe.code === 'handshake_failed') return '协议握手失败'
  return probe.detail ? `协议未就绪：${probe.detail}` : '协议未就绪'
}

/** 运行态文案与状态点颜色（优先统一协议探测、MCP 心跳、进程、安装态）。 */
export function agentRunState(agent) {
  if (!agent) return { key: 'unknown', label: '未知' }
  if (agent.protocolBinding?.mode === 'api' || (agent.customConnector && agent.customMode === 'api')) {
    return { key: 'mcp', label: 'API 协议就绪' }
  }
  if (agent.connectorAvailable === false) {
    return { key: 'absent', label: protocolProbeLabel({ ok: false, code: 'binary_missing', detail: agent.connectorBlockedReason }) }
  }
  if (agent.unifiedSession) {
    const probe = agent.connectorProbe ?? null
    if (!probe) return { key: 'installed', label: '待协议握手' }
    return {
      key: probe.ok === true ? 'mcp' : 'absent',
      label: protocolProbeLabel(probe),
    }
  }
  if (agent.lastMcpSeenAt) return { key: 'mcp', label: 'MCP 活跃' }
  if (agent.nativeEmbedding && !agent.launchable) return { key: 'absent', label: '未检测到桌面 App' }
  if (agent.running) return { key: 'running', label: '运行中' }
  if (agent.installed) return { key: 'installed', label: '已安装' }
  return { key: 'absent', label: '未运行' }
}

/** 「配置与连接」是否需要轻提示点：支持 MCP 但尚未见任何 Hub 心跳。 */
export function needsConfigHint(agent) {
  if (!agent) return false
  if (agent.capabilities?.mcp !== true) return false
  return !agent.lastMcpSeenAt && agent.mcpStatus !== 'configured'
}
