/**
 * 桌面端 Agent 目录（声明式）。
 *
 * 只描述「这台机器上有哪些可以承载 Concerto 席位的桌面端」以及它们的能力边界：
 * - tier: primary（7 款主力）/ candidate（2 款候选）
 * - category: ide（编码工作区）/ chat_mcp（对话式 + MCP）/ chat_lite（轻量对话，无 MCP）
 * - capabilities: mcp / protocol / codeWorkspace / canLead / canWork / canReview
 * - triggerOrder: 后续阶段尝试接入的顺序（协议优先，其次 CDP，最后 UIA）
 *
 * connectorId 表示 Phase 1 已经能直接驱动的连接器；为空表示 Phase 2 才接入。
 * 目录本身不产生任何副作用，UI 与租约调度器都只读它。
 */

const PRIMARY = 'primary'
const CANDIDATE = 'candidate'

function entry(spec) {
  return Object.freeze({
    id: spec.id,
    name: spec.name,
    shortBadge: spec.shortBadge,
    tier: spec.tier,
    category: spec.category,
    capabilities: Object.freeze({
      mcp: Boolean(spec.capabilities.mcp),
      protocol: Boolean(spec.capabilities.protocol),
      codeWorkspace: Boolean(spec.capabilities.codeWorkspace),
      canLead: Boolean(spec.capabilities.canLead),
      canWork: Boolean(spec.capabilities.canWork),
      canReview: Boolean(spec.capabilities.canReview),
    }),
    triggerOrder: Object.freeze([...(spec.triggerOrder ?? [])]),
    processNames: Object.freeze([...(spec.processNames ?? [])]),
    mcpConfigPaths: Object.freeze([...(spec.mcpConfigPaths ?? [])]),
    connectorId: spec.connectorId ?? null,
    note: spec.note ?? '',
  })
}

const CATALOG = Object.freeze([
  entry({
    id: 'antigravity',
    name: 'Antigravity',
    shortBadge: 'AG',
    tier: PRIMARY,
    category: 'ide',
    capabilities: { mcp: true, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['protocol', 'cdp', 'uia'],
    processNames: ['Antigravity.exe', 'antigravity'],
    mcpConfigPaths: ['~/.antigravity/mcp.json'],
    connectorId: 'antigravity',
    note: 'ACP 协议直连，可通过 MCP 工具桥完整承担指挥者/工作者/审查者席位。',
  }),
  entry({
    id: 'cursor',
    name: 'Cursor',
    shortBadge: 'CU',
    tier: PRIMARY,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Cursor.exe', 'Cursor'],
    mcpConfigPaths: ['~/.cursor/mcp.json'],
    note: '以 MCP 配置注入 + 工作区贴合承载；进程级自动派发在 Phase 2 接入。',
  }),
  entry({
    id: 'dsh',
    name: 'DeepSeek Harness',
    shortBadge: 'DSH',
    tier: PRIMARY,
    category: 'chat_mcp',
    capabilities: { mcp: true, protocol: false, codeWorkspace: false, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['uia', 'cdp'],
    processNames: ['DeepSeek Harness.exe', 'dsh'],
    mcpConfigPaths: ['~/.dsh/mcp.json'],
    note: '原 DSH 插件宿主已退役；桌面端以独立应用形式接入，Phase 2 完成配置注入。',
  }),
  entry({
    id: 'codex',
    name: 'Codex CLI',
    shortBadge: 'CX',
    tier: PRIMARY,
    category: 'chat_mcp',
    capabilities: { mcp: true, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['protocol'],
    processNames: ['codex.exe', 'codex'],
    mcpConfigPaths: ['~/.codex/config.toml'],
    connectorId: 'codex',
    note: '命令行协议直连（app-server），Phase 1 可直接派发任务并回传执行流。',
  }),
  entry({
    id: 'doubao',
    name: '豆包',
    shortBadge: 'DB',
    tier: PRIMARY,
    category: 'chat_lite',
    capabilities: { mcp: false, protocol: false, codeWorkspace: false, canLead: false, canWork: true, canReview: false },
    triggerOrder: ['uia'],
    processNames: ['Doubao.exe', 'doubao'],
    mcpConfigPaths: [],
    note: '轻量对话端：没有 MCP，也没有编码工作区，适合承担「非编码」类纯生成、调研与讨论任务。',
  }),
  entry({
    id: 'claude-desktop',
    name: 'Claude Desktop',
    shortBadge: 'CL',
    tier: PRIMARY,
    category: 'chat_mcp',
    capabilities: { mcp: true, protocol: false, codeWorkspace: false, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['uia', 'cdp'],
    processNames: ['Claude.exe', 'Claude Desktop'],
    mcpConfigPaths: ['~/AppData/Roaming/Claude/claude_desktop_config.json'],
    connectorId: 'claude',
    note: 'Claude Code CLI 协议通道已接入；桌面窗口贴合在 Phase 3 完成。',
  }),
  entry({
    id: 'trae',
    name: 'Trae',
    shortBadge: 'TR',
    tier: PRIMARY,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: true },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Trae.exe', 'Trae'],
    mcpConfigPaths: ['~/.trae/mcp.json'],
    note: 'IDE 工作区端：适合工作者与审查者席位，进程级派发 Phase 2 接入。',
  }),
  entry({
    id: 'huawei-madao',
    name: '华为码道',
    shortBadge: 'MD',
    tier: CANDIDATE,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: false },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Madao.exe', 'CodeArts'],
    mcpConfigPaths: ['~/.madao/mcp.json'],
    note: '候选端：能力面仍在确认，Phase 1 仅展示，不可派发。',
  }),
  entry({
    id: 'kiro',
    name: 'Kiro',
    shortBadge: 'KI',
    tier: CANDIDATE,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: false },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Kiro.exe', 'Kiro'],
    mcpConfigPaths: ['~/.kiro/mcp.json'],
    note: '候选端：规格驱动开发，Phase 1 仅展示，不可派发。',
  }),
])

/** 返回目录副本（深冻结，调用方无法改坏共享目录）。 */
export function buildAgentCatalog() {
  return CATALOG.map((item) => ({
    ...item,
    capabilities: { ...item.capabilities },
    triggerOrder: [...item.triggerOrder],
    processNames: [...item.processNames],
    mcpConfigPaths: [...item.mcpConfigPaths],
  }))
}

export function getCatalogAgent(agentId, catalog = CATALOG) {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return null
  return catalog.find((item) => item.id === id) ?? null
}

export function primaryAgents(catalog = CATALOG) {
  return catalog.filter((item) => item.tier === PRIMARY)
}

export function candidateAgents(catalog = CATALOG) {
  return catalog.filter((item) => item.tier === CANDIDATE)
}

/** 能力徽章文案：UI 用它渲染「MCP全自动 / 协议直连 / 轻量对话」。 */
export function capabilityBadge(agent) {
  if (!agent) return { key: 'unknown', label: '未知能力' }
  if (agent.capabilities?.mcp) return { key: 'mcp', label: 'MCP 全自动' }
  if (agent.capabilities?.protocol) return { key: 'protocol', label: '协议直连' }
  return { key: 'lite', label: '轻量对话' }
}

export const PRIMARY_AGENT_IDS = Object.freeze(primaryAgents().map((item) => item.id))
export const CANDIDATE_AGENT_IDS = Object.freeze(candidateAgents().map((item) => item.id))
