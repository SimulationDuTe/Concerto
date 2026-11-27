/**
 * 桌面端 Agent 目录（声明式，Phase 5 收口）。
 *
 * 只描述「这台机器上有哪些可以承载 Concerto 席位的桌面端」以及它们的能力边界：
 * - tier: primary（7 款主力）/ candidate（2 款候选）
 * - category: ide（编码工作区）/ chat_mcp（对话式 + MCP）/ chat_lite（轻量对话，无 MCP）
 * - capabilities: mcp / protocol / codeWorkspace / canLead / canWork / canReview
 * - triggerOrder: 接入顺序（协议优先，其次 CDP，最后 UIA）
 * - dispatchable: 是否允许在项目里正式入座并派发（候选端 Phase 5 起为 true，仍保留 tier 徽章）
 * - installHints / processNames / mcpConfigPaths / skillTargets: 探测与投放规则
 *
 * 目录本身不产生任何副作用，UI 与租约调度器都只读它。
 * 用户自定义端见 `agent_manifest.mjs`：`<stateDir>/agents/*.json` 合并进同一份目录。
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
    installHints: Object.freeze([...(spec.installHints ?? [])]),
    mcpConfigPaths: Object.freeze([...(spec.mcpConfigPaths ?? [])]),
    skillTargets: Object.freeze((spec.skillTargets ?? []).map((target) => Object.freeze({ kind: target.kind, dir: target.dir }))),
    connectorId: spec.connectorId ?? null,
    dispatchable: spec.dispatchable !== false,
    source: 'builtin',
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
    installHints: ['%LOCALAPPDATA%/Programs/Antigravity', '~/AppData/Local/Programs/Antigravity'],
    mcpConfigPaths: ['~/.antigravity/mcp.json'],
    skillTargets: [{ kind: 'skills', dir: '~/.antigravity/skills' }],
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
    installHints: ['%LOCALAPPDATA%/Programs/cursor', '%LOCALAPPDATA%/Programs/Cursor'],
    mcpConfigPaths: ['~/.cursor/mcp.json'],
    skillTargets: [
      { kind: 'skills', dir: '~/.cursor/skills' },
      { kind: 'rules', dir: '~/.cursor/rules' },
    ],
    note: '以 MCP 配置注入 + 工作区贴合承载；Skill 走标准目录 Junction，另影子投影 `.cursor/rules/concerto-*.mdc`。',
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
    installHints: ['%LOCALAPPDATA%/Programs/DeepSeek Harness', '~/AppData/Local/Programs/DeepSeek Harness'],
    mcpConfigPaths: ['~/.dsh/mcp.json'],
    skillTargets: [{ kind: 'skills', dir: '~/.dsh/skills' }],
    note: '原 DSH 插件宿主已退役；桌面端以独立应用形式接入。',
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
    skillTargets: [{ kind: 'skills', dir: '~/.codex/skills' }],
    connectorId: 'codex',
    note: '命令行协议直连（app-server），可直接派发任务并回传执行流。',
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
    installHints: ['%LOCALAPPDATA%/Programs/Doubao', '~/AppData/Local/Programs/Doubao'],
    mcpConfigPaths: [],
    skillTargets: [],
    note: '轻量对话端：没有 MCP 与编码工作区，适合非编码生成/调研，靠轻回流结构化收卷。',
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
    installHints: ['%LOCALAPPDATA%/AnthropicClaude', '%LOCALAPPDATA%/Programs/Claude'],
    mcpConfigPaths: ['~/AppData/Roaming/Claude/claude_desktop_config.json'],
    skillTargets: [{ kind: 'skills', dir: '~/.claude/skills' }],
    connectorId: 'claude',
    note: 'Claude Code CLI 协议通道已接入；桌面窗口贴合与 MCP 注入均已打通。',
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
    installHints: ['%LOCALAPPDATA%/Programs/Trae', '~/AppData/Local/Programs/Trae'],
    mcpConfigPaths: ['~/.trae/mcp.json'],
    skillTargets: [{ kind: 'skills', dir: '~/.trae/skills' }],
    note: 'IDE 工作区端：适合工作者与审查者席位。',
  }),
  entry({
    id: 'huawei-madao',
    name: '华为码道',
    shortBadge: 'MD',
    tier: CANDIDATE,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: true },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Madao.exe', 'CodeArts.exe', 'HuaweiCodeArts.exe', 'madao'],
    installHints: [
      '%LOCALAPPDATA%/Programs/Huawei CodeArts',
      '%LOCALAPPDATA%/Programs/CodeArts',
      '%ProgramFiles%/Huawei/CodeArts',
      '~/AppData/Local/Programs/Huawei CodeArts',
    ],
    mcpConfigPaths: [
      '%APPDATA%/Huawei/CodeArts/mcp.json',
      '~/.madao/mcp.json',
      '~/.codearts/mcp.json',
    ],
    skillTargets: [
      { kind: 'skills', dir: '~/.madao/skills' },
      { kind: 'skills', dir: '~/.codearts/skills' },
    ],
    note: '候选端（Phase 5 正式派发）：IDE 工作区 + 标准 MCP 配置；保留候选徽章以便与 7 款主力区分。',
  }),
  entry({
    id: 'kiro',
    name: 'Kiro',
    shortBadge: 'KI',
    tier: CANDIDATE,
    category: 'ide',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: true },
    triggerOrder: ['cdp', 'uia'],
    processNames: ['Kiro.exe', 'kiro'],
    installHints: ['%LOCALAPPDATA%/Programs/Kiro', '~/AppData/Local/Programs/Kiro', '%ProgramFiles%/Kiro'],
    mcpConfigPaths: ['~/.kiro/mcp.json', '%APPDATA%/Kiro/mcp.json'],
    skillTargets: [
      { kind: 'skills', dir: '~/.kiro/skills' },
      { kind: 'rules', dir: '~/.kiro/steering' },
    ],
    note: '候选端（Phase 5 正式派发）：规格驱动开发，Skill 走 Junction，`.kiro/steering` 走受管投影。',
  }),
])

/** 返回目录副本（深冻结，调用方无法改坏共享目录）。 */
export function buildAgentCatalog() {
  return CATALOG.map((item) => ({
    ...item,
    capabilities: { ...item.capabilities },
    triggerOrder: [...item.triggerOrder],
    processNames: [...item.processNames],
    installHints: [...item.installHints],
    mcpConfigPaths: [...item.mcpConfigPaths],
    skillTargets: item.skillTargets.map((target) => ({ ...target })),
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
