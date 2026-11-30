/**
 * 桌面端 Agent 目录（声明式，Phase 5 收口）。
 *
 * 只描述「这台机器上有哪些可以承载 Concerto 席位的桌面端」以及它们的能力边界：
 * - tier: primary（主力）/ candidate（候选）
 * - category: ide（编码工作区）/ chat_mcp（对话式 + MCP）/ work_mcp（本地工作端，应用内配 MCP）
 *   / work_lite（本地工作端，无本地 MCP 配置）/ chat_lite（轻量对话，既无 MCP 也无工作区）
 * - capabilities: mcp / protocol / codeWorkspace / canLead / canWork / canReview
 * - mcpConfigMode: file（可写的本地明文 mcp.json）/ app_managed（应用内表单配置，无本地文件）
 *   / none（无 MCP）——由 capabilities 与 mcpConfigPaths 推导，也可显式声明
 * - triggerOrder: 接入顺序（协议优先，其次 CDP，最后 UIA）
 * - dispatchable: 是否允许在项目里正式入座并派发（候选端 Phase 5 起为 true，仍保留 tier 徽章）
 * - installHints / processNames / mcpConfigPaths / skillTargets: 探测与投放规则
 *
 * 目录本身不产生任何副作用，UI 与租约调度器都只读它。
 * 用户自定义端见 `agent_manifest.mjs`：`<stateDir>/agents/*.json` 合并进同一份目录。
 */

const PRIMARY = 'primary'
const CANDIDATE = 'candidate'
export const DESKTOP_WINDOW_WAIT_MS = 30_000

function entry(spec) {
  const mcpConfigPaths = [...(spec.mcpConfigPaths ?? [])]
  const mcp = Boolean(spec.capabilities.mcp)
  const mcpConfigMode = spec.mcpConfigMode
    ?? (mcp ? (mcpConfigPaths.length > 0 ? 'file' : 'app_managed') : 'none')
  return Object.freeze({
    id: spec.id,
    name: spec.name,
    shortBadge: spec.shortBadge,
    tier: spec.tier,
    category: spec.category,
    capabilities: Object.freeze({
      mcp,
      protocol: Boolean(spec.capabilities.protocol),
      codeWorkspace: Boolean(spec.capabilities.codeWorkspace),
      canLead: Boolean(spec.capabilities.canLead),
      canWork: Boolean(spec.capabilities.canWork),
      canReview: Boolean(spec.capabilities.canReview),
    }),
    mcpConfigMode,
    triggerOrder: Object.freeze([...(spec.triggerOrder ?? [])]),
    processNames: Object.freeze([...(spec.processNames ?? [])]),
    installHints: Object.freeze([...(spec.installHints ?? [])]),
    mcpConfigPaths: Object.freeze(mcpConfigPaths),
    skillTargets: Object.freeze((spec.skillTargets ?? []).map((target) => Object.freeze({ kind: target.kind, dir: target.dir }))),
    connectorId: spec.connectorId ?? null,
    unifiedSession: spec.unifiedSession !== false,
    nativeEmbedding: true,
    ...(spec.windowsAppId ? { windowsAppId: spec.windowsAppId } : {}),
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
    connectorId: 'cursor',
    note: '默认使用 Concerto 统一协议会话（Cursor ACP 或自定义协议/API），保留原厂桌面与 MCP/Skill 能力。',
  }),
  entry({
    id: 'dsh',
    name: 'DeepSeek Harness',
    shortBadge: 'DSH',
    tier: PRIMARY,
    category: 'chat_mcp',
    capabilities: { mcp: true, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['protocol', 'uia', 'cdp'],
    processNames: ['DeepSeek Harness.exe', 'dsh'],
    installHints: ['%LOCALAPPDATA%/Programs/DeepSeek Harness', '~/AppData/Local/Programs/DeepSeek Harness'],
    mcpConfigPaths: ['~/.dsh/mcp.json'],
    skillTargets: [{ kind: 'skills', dir: '~/.dsh/skills' }],
    connectorId: 'dsh',
    note: '默认使用 Concerto 统一协议会话（`dsh --profile headless --json` 或 OpenAI 兼容 API），保留原厂应用入口。',
  }),
  entry({
    id: 'codex',
    name: 'Codex',
    shortBadge: 'CX',
    tier: PRIMARY,
    category: 'chat_mcp',
    capabilities: { mcp: true, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['protocol'],
    processNames: ['codex.exe', 'codex'],
    windowsAppId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
    mcpConfigPaths: ['~/.codex/config.toml'],
    skillTargets: [{ kind: 'skills', dir: '~/.codex/skills' }],
    connectorId: 'codex',
    unifiedSession: true,
    note: '默认使用 Concerto 统一协议会话（codex app-server），保留原厂桌面入口与历史数据。',
  }),
  entry({
    id: 'doubao',
    name: '豆包',
    shortBadge: 'DB',
    tier: PRIMARY,
    category: 'work_mcp',
    capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    mcpConfigMode: 'app_managed',
    triggerOrder: ['uia'],
    processNames: ['Doubao.exe', 'doubao'],
    installHints: [
      '%LOCALAPPDATA%/Doubao/Application/app',
      '%LOCALAPPDATA%/Doubao/Application',
      '%LOCALAPPDATA%/Programs/Doubao',
      '~/AppData/Local/Doubao/Application',
    ],
    mcpConfigPaths: [],
    skillTargets: [
      { kind: 'skills', dir: '~/AppData/Local/Doubao/User Data/Default/.doubao/agent_mode/workspace/.user_skills' },
    ],
    note: '本地工作端（Agent Mode）：自带沙箱终端与 `<skill-id>/SKILL.md` 用户目录；MCP 走应用内「自定义连接器」填 stdio 命令（定义在账号侧，无本地 mcp.json 可写），接上 Concerto MCP Hub 后可担全部席位。',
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
    unifiedSession: true,
    note: '默认使用 Concerto 统一协议会话（Claude Code stream-json），保留原厂桌面入口与 MCP 注入。',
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
    id: 'workbuddy',
    name: 'WorkBuddy',
    shortBadge: 'WB',
    tier: PRIMARY,
    category: 'work_lite',
    capabilities: { codeWorkspace: true },
    processNames: ['WorkBuddy.exe', 'WorkBuddyAI.exe', 'WorkBuddy AI.exe', 'workbuddy-ai.exe'],
    installHints: ['%LOCALAPPDATA%/Programs/WorkBuddy', '%LOCALAPPDATA%/Programs/WorkBuddy AI', '%LOCALAPPDATA%/Programs/WorkBuddyAI'],
    dispatchable: false,
    note: '腾讯 WorkBuddy 桌面界面可在工作台内打开。',
  }),
  entry({
    id: 'opencode',
    name: 'OpenCode',
    shortBadge: 'OC',
    tier: PRIMARY,
    category: 'ide',
    capabilities: { protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
    triggerOrder: ['protocol'],
    processNames: ['OpenCode.exe', 'opencode-desktop.exe'],
    installHints: ['%LOCALAPPDATA%/Programs/ai.opencode.desktop'],
    connectorId: 'opencode',
    unifiedSession: true,
    note: '默认使用 Concerto 统一协议会话（OpenCode ACP），保留原厂桌面入口与历史数据。',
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
    note: '候选端（Phase 5 正式派发）：IDE 工作区 + 标准 MCP 配置。',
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
    connectorId: 'kiro',
    note: '默认使用 Concerto 统一协议会话（Kiro CLI ACP 或自定义协议/API），保留 `.kiro/steering` 投影。',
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

/** 类别文案（目录与 UI 共用的唯一真源）。 */
export const AGENT_CATEGORY_LABELS = Object.freeze({
  ide: 'IDE（有编码工作区）',
  chat_mcp: '对话式 + MCP',
  work_mcp: '本地工作端 · 应用内 MCP',
  work_lite: '本地工作端（无本地 MCP）',
  chat_lite: '轻量对话',
})

export function categoryLabel(category) {
  const key = typeof category === 'string' ? category.trim() : ''
  return AGENT_CATEGORY_LABELS[key] ?? (key || '未知类别')
}

/** MCP 配置形态：file（可写本地明文文件）/ app_managed（应用内表单配置）/ none（无 MCP）。 */
export function mcpConfigModeOf(agent) {
  if (!agent) return 'none'
  const explicit = typeof agent.mcpConfigMode === 'string' ? agent.mcpConfigMode : ''
  if (explicit) return explicit
  if (agent.capabilities?.mcp !== true) return 'none'
  return (agent.mcpConfigPaths ?? []).length > 0 ? 'file' : 'app_managed'
}

/**
 * 轻回流端：默认走结构化提示词 + 交卷收束的端。
 * - chat_lite / work_lite：没有 MCP 通道，只能用轻回流；
 * - work_mcp（app_managed）：MCP 是主通道，但连接器尚未点亮（或临时失联）时轻回流作为**显式降级兜底**始终可用，
 *   因此这里恒为 true——`/desktop/lite/*` 不会对它报「不是轻回流端」，避免同一端出现互相矛盾的报错。
 */
export function isLiteReflowAgent(agent) {
  if (!agent) return false
  if (agent.capabilities?.protocol === true) return false
  const mode = mcpConfigModeOf(agent)
  if (mode === 'app_managed') return true
  if (agent.capabilities?.mcp === true) return false
  return agent.category === 'chat_lite' || agent.category === 'work_lite'
}

/** 能力徽章文案：UI 用它渲染「MCP全自动 / MCP · 应用内配置 / 协议直连 / 轻量对话」。 */
export function capabilityBadge(agent) {
  if (!agent) return { key: 'unknown', label: '未知能力' }
  const mode = mcpConfigModeOf(agent)
  if (mode === 'app_managed') return { key: 'mcp', label: 'MCP · 应用内配置' }
  if (agent.capabilities?.mcp) return { key: 'mcp', label: 'MCP 全自动' }
  if (agent.capabilities?.protocol) return { key: 'protocol', label: '协议直连' }
  if (agent.category === 'work_lite') return { key: 'work_lite', label: '工作端 · 轻回流' }
  return { key: 'lite', label: '轻量对话' }
}

export const PRIMARY_AGENT_IDS = Object.freeze(primaryAgents().map((item) => item.id))
export const CANDIDATE_AGENT_IDS = Object.freeze(candidateAgents().map((item) => item.id))
