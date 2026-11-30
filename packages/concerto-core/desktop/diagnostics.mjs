/**
 * 本机 7+2 端只读联调诊断（Phase 5）。
 *
 * 纯函数：只吃扫描结果 / 目录 / Junction 状态 / 桥梁能力，不读盘、不写盘、不拉起任何软件。
 * 输出一张「安装 / 进程 / MCP / Skill 映射 / 触发通道 / 就绪度」矩阵，
 * 供 `scripts/diagnose-desktop.mjs`、`GET /desktop/diagnostics` 与「本机联调体检」视图共用。
 */

const LEVEL_ORDER = { blocked: 0, partial: 1, ready: 2 }

const LEVEL_LABEL = {
  ready: '就绪',
  partial: '待补齐',
  blocked: '未接入',
}

const MCP_LABEL = {
  configured: '已收敛到 concerto',
  not_configured: '可安全接入（未注入）',
  invalid_config: '配置损坏',
  app_managed: '应用内配置（一次填入，重启自动连线）',
  unsupported: '无本地 MCP 配置（走轻回流）',
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function junctionsOf(junctionStatus) {
  const byAgent = new Map()
  for (const item of Array.isArray(junctionStatus) ? junctionStatus : []) {
    const agentId = text(item?.agentId)
    if (!agentId) continue
    const entry = byAgent.get(agentId) ?? { kind: [], targets: [], mapped: 0, managed: 0, live: 0 }
    if (item.kind) entry.kind.push(item.kind)
    if (item.dir) entry.targets.push({ kind: item.kind ?? 'skills', dir: item.dir })
    entry.managed += Number(item.managed) || 0
    entry.live += Number(item.live) || 0
    entry.mapped += Number(item.live) || 0
    byAgent.set(agentId, entry)
  }
  return byAgent
}

function triggerChannels(agent, bridgeCapabilities, platform) {
  const order = Array.isArray(agent.triggerOrder) && agent.triggerOrder.length > 0 ? agent.triggerOrder : ['uia']
  // UIA 走常驻 Win32 桥梁（懒启动）：只要平台是 win32 且桥梁未被显式标记不支持，即视为可用。
  const effectivePlatform = bridgeCapabilities?.platform ?? platform
  const bridgeReady = effectivePlatform === 'win32' && bridgeCapabilities?.supported !== false
  const available = order.filter((channel) => {
    if (channel === 'protocol') return agent.capabilities?.protocol === true
    if (channel === 'uia') return bridgeReady
    return true
  })
  return {
    order: [...order],
    available,
    primary: available[0] ?? null,
    note: available.length > 0 ? '' : '当前平台没有可用触发通道（仅可人工接管）',
  }
}

function readinessOf({
  installed, running, mcpStatus, mcpRequired, skillMapped, hasSkillTargets = true, inferredFromProcess = false,
  appManaged = false, mcpConnected = false,
}) {
  const blockers = []
  const hints = []
  if (!installed) blockers.push('未检测到安装')
  if (inferredFromProcess) hints.push('安装路径未命中，按运行中的进程判定已安装')
  if (installed && !running) hints.push('进程未运行（派发前需启动）')
  if (mcpRequired && mcpStatus === 'invalid_config') blockers.push('MCP 配置损坏，需先修复')
  if (mcpRequired && mcpStatus === 'not_configured') hints.push('MCP 尚未注入 concerto 入口')
  // 应用内配置型：不是 blocker；没心跳时给一次性的「去应用里配一次」指引。
  if (appManaged && !mcpConnected) {
    hints.push('在豆包应用内「新增自定义连接器」填入 Concerto 提供的 stdio 命令（一次配置，重启不失效）')
  }
  if (hasSkillTargets && !skillMapped) hints.push('尚未建立 Skill 分类映射')

  let level = 'ready'
  if (blockers.length > 0) level = 'blocked'
  else if (hints.length > 0) level = 'partial'
  return { level, label: LEVEL_LABEL[level], blockers, hints }
}

/**
 * @param {object} input
 * @param {object} input.discovery `discoverDesktopAgents()` 结果
 * @param {Array<object>} [input.catalog] 合并后的端目录（含自定义 Manifest）
 * @param {Array<object>} [input.junctionStatus] `skillJunctions.status()` 结果
 * @param {object} [input.bridgeCapabilities] `win32Bridge.capabilities()`
 * @param {{ok:boolean,pid?:number,detail?:string}} [input.bridgeProbe] `win32Bridge.ping()`（只读）
 * @param {number|null} [input.userIdleMs] `win32Bridge.getUserIdleMs()`（只读）
 * @param {object} [input.global] 唯一真源健康度摘要
 * @param {string} [input.now] ISO 时间（测试注入）
 */
export function buildDesktopDiagnostics({
  discovery = {},
  catalog = [],
  junctionStatus = [],
  bridgeCapabilities = null,
  bridgeProbe = null,
  userIdleMs = null,
  global = null,
  mcpSeen = {},
  now = new Date().toISOString(),
} = {}) {
  const scannedAgents = Array.isArray(discovery.agents) ? discovery.agents : []
  const byId = new Map(scannedAgents.map((agent) => [text(agent.id), agent]))
  const junctionMap = junctionsOf(junctionStatus)

  const catalogIds = new Set(catalog.map((agent) => agent.id))
  const ordered = [
    ...catalog,
    ...scannedAgents.filter((agent) => !catalogIds.has(text(agent.id))),
  ]

  const agents = ordered.filter((agent) => text(agent.id)).map((agent) => {
    const id = text(agent.id)
    const scan = byId.get(id) ?? {}
    const running = scan.running === true
    const native = agent.nativeEmbedding === true && discovery.platform === 'win32'
    // 进程在跑但安装路径探测未命中（绿色版 / 自定义目录 / PATH 不可见）时，按进程判定已安装，避免误报「未接入」。
    const inferredFromProcess = !native && running && scan.installed !== true
    const installed = native ? scan.launchable === true : scan.installed === true || inferredFromProcess
    const capabilities = agent.capabilities ?? scan.capabilities ?? {}
    const mcpRequired = capabilities.mcp === true
    const mcpStatus = scan.mcpStatus ?? (mcpRequired ? 'not_configured' : 'unsupported')
    const appManaged = mcpStatus === 'app_managed' || agent.mcpConfigMode === 'app_managed'
    const lastSeenAt = (mcpSeen && mcpSeen[id]) || scan.lastMcpSeenAt || null
    const mcpConnected = Boolean(lastSeenAt)
    const skill = junctionMap.get(id) ?? null
    const skillTargets = skill ? skill.targets : (agent.skillTargets ?? []).map((target) => ({ ...target }))
    const trigger = triggerChannels({ ...agent, capabilities }, bridgeCapabilities, discovery.platform ?? process.platform)
    const readiness = readinessOf({
      installed,
      running,
      mcpStatus,
      mcpRequired,
      skillMapped: Boolean(skill && skill.mapped > 0),
      hasSkillTargets: skillTargets.length > 0,
      inferredFromProcess,
      appManaged,
      mcpConnected,
    })
    return {
      id,
      name: agent.name ?? scan.name ?? id,
      shortBadge: agent.shortBadge ?? scan.shortBadge ?? id.slice(0, 2).toUpperCase(),
      tier: agent.tier ?? scan.tier ?? 'candidate',
      category: agent.category ?? scan.category ?? 'ide',
      source: agent.source ?? 'builtin',
      dispatchable: agent.dispatchable !== false,
      installed,
      executablePath: (native ? scan.launchPath : scan.executablePath) ?? null,
      running,
      pids: Array.isArray(scan.pids) ? scan.pids : [],
      mcp: {
        required: mcpRequired,
        status: mcpStatus,
        label: MCP_LABEL[mcpStatus] ?? mcpStatus,
        configPath: scan.mcpConfigPath || (Array.isArray(agent.mcpConfigPaths) ? agent.mcpConfigPaths[0] ?? '' : ''),
        converged: mcpStatus === 'configured',
        appManaged,
        connected: mcpConnected,
        lastSeenAt,
      },
      skill: {
        targets: skill ? skill.targets : (agent.skillTargets ?? []).map((target) => ({ ...target })),
        kinds: skill ? [...new Set(skill.kind)] : [...new Set((agent.skillTargets ?? []).map((target) => target.kind))],
        mapped: skill?.mapped ?? 0,
        managed: skill?.managed ?? 0,
      },
      trigger,
      readiness,
    }
  })

  const summary = {
    total: agents.length,
    ready: agents.filter((agent) => agent.readiness.level === 'ready').length,
    partial: agents.filter((agent) => agent.readiness.level === 'partial').length,
    blocked: agents.filter((agent) => agent.readiness.level === 'blocked').length,
    installed: agents.filter((agent) => agent.installed).length,
    running: agents.filter((agent) => agent.running).length,
    mcpConfigured: agents.filter((agent) => agent.mcp.converged).length,
    skillMapped: agents.filter((agent) => agent.skill.mapped > 0).length,
    dispatchable: agents.filter((agent) => agent.dispatchable).length,
    candidate: agents.filter((agent) => agent.tier === 'candidate').length,
  }

  return {
    ok: true,
    readOnly: true,
    phase: 5,
    generatedAt: now,
    platform: discovery.platform ?? process.platform,
    agents,
    summary,
    bridge: {
      capabilities: bridgeCapabilities ?? null,
      probe: bridgeProbe
        ? { ok: bridgeProbe.ok === true, pid: bridgeProbe.pid ?? null, detail: bridgeProbe.detail ?? '' }
        : null,
      userIdleMs: Number.isFinite(userIdleMs) ? userIdleMs : null,
    },
    global: global ?? null,
    errors: Array.isArray(discovery.errors) ? discovery.errors : [],
  }
}

const mark = (flag) => (flag ? '✅' : '—')

function renderJunctionCell(agent) {
  if (!agent.skill.targets.length) return '无目标'
  const kinds = agent.skill.kinds.map((kind) => (kind === 'rules' ? '.mdc 投影' : 'Junction')).join(' + ')
  return `${kinds} · ${agent.skill.mapped}/${agent.skill.managed || agent.skill.mapped}`
}

function renderTriggerCell(agent) {
  if (!agent.trigger.order.length) return '—'
  const order = agent.trigger.order.map((channel) => (
    agent.trigger.available.includes(channel) ? channel.toUpperCase() : `~~${channel.toUpperCase()}~~`
  )).join(' → ')
  return order
}

/** Markdown 诊断表（给人看的真机体检报告）。 */
export function renderDiagnosticsMarkdown(report) {
  const rows = (report.agents ?? []).map((agent) => (
    `| ${agent.name}（${agent.id}，${agent.tier}） | ${mark(agent.installed)} | ${agent.running ? `✅ ${agent.pids.join(', ')}` : '—'} | ${agent.mcp.label} | ${renderJunctionCell(agent)} | ${renderTriggerCell(agent)} | ${agent.readiness.label}${agent.readiness.blockers.length ? `：${agent.readiness.blockers.join('；')}` : ''} |`
  ))
  const s = report.summary ?? {}
  const g = report.global ?? {}
  const bridge = report.bridge ?? {}
  const caps = bridge.capabilities ?? {}
  const corruptList = Array.isArray(g.corrupt)
    ? g.corrupt
    : Object.entries(g.corrupt && typeof g.corrupt === 'object' ? g.corrupt : {})
      .filter(([, flagged]) => flagged === true)
      .map(([key]) => key)
  return [
    '# Concerto 本机桌面端联调体检（只读）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 平台：${report.platform} · Phase ${report.phase} · 只读：${report.readOnly ? '是' : '否'}`,
    `- 汇总：共 ${s.total ?? 0} 端 · 就绪 ${s.ready ?? 0} · 待补齐 ${s.partial ?? 0} · 未接入 ${s.blocked ?? 0} · 已装 ${s.installed ?? 0} · 运行中 ${s.running ?? 0} · MCP 已收敛 ${s.mcpConfigured ?? 0} · Skill 已映射 ${s.skillMapped ?? 0}`,
    `- Win32 桥梁：${caps.supported === false ? '不支持' : `支持（${caps.platform ?? report.platform}）`}${bridge.probe ? ` · ping ${bridge.probe.ok ? `ok pid=${bridge.probe.pid}` : `失败 ${bridge.probe.detail}`}` : ''}${bridge.userIdleMs !== null ? ` · 空闲 ${bridge.userIdleMs}ms` : ''}`,
    `- 全局唯一真源：${g.stateDir ?? '—'} · Skill ${g.skillCount ?? 0} · 上游 MCP ${g.mcpServers ?? 0} · 密库 ${g.secrets ?? 0} 条${corruptList.length ? ` · 损坏 ${corruptList.join(', ')}` : ''}`,
    '',
    '| 桌面端 | 安装 | 进程 | MCP | Skill 映射 | 触发通道 | 就绪度 |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    '> 本报告纯只读：不写任何配置、不移动窗口、不操作键盘/剪贴板。',
    '',
  ].join('\n')
}

export function worstLevel(agents = []) {
  return agents
    .map((agent) => agent.readiness?.level ?? 'blocked')
    .sort((a, b) => LEVEL_ORDER[a] - LEVEL_ORDER[b])[0] ?? 'ready'
}
