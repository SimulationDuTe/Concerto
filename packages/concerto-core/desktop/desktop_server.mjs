/**
 * Concerto 桌面工作台服务端。
 *
 * 职责（Phase 1）：
 * 1. 在 127.0.0.1 上以随机端口启动独立 Node HTTP + SSE 服务。
 * 2. 装配团队运行时、团队配置存储、连接器注册表、任务 Runner、界面动作桥、
 *    多项目工作区存储与跨项目单实例租约调度器。
 * 3. 挂载既有 `registerConcertoRoutes` 受管 RPC，并额外提供 `desktop/*` 工作台接口。
 * 4. 托管打包后的渲染器（dist/renderer）静态资源，并提供 `/concerto/desktop/bootstrap`。
 *
 * 安全边界：只监听回环地址；写请求必须同源，或携带启动时生成的随机 authToken。
 */
import http from 'node:http'
import os from 'node:os'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createTeamStore } from '../runtime/team_store.mjs'
import { createTeamRuntime } from '../runtime/team_runtime.mjs'
import {
  COMMANDER_TOOL_SCHEMAS,
  WORKER_TOOL_SCHEMAS,
  REVIEWER_TOOL_SCHEMAS,
  HUB_TOOL_SCHEMAS,
  executeMemberToolCall,
  registerConcertoTools,
} from '../runtime/tools.mjs'
import { buildCloseoutReport } from '../domain/closeout_report.mjs'
import { resolveReviewApprovals } from '../domain/approval_rules.mjs'
import { checkApiEndpoint, listApiModels } from '../connector/commander-runner.mjs'
import { DEFAULT_RUNTIME_PATH } from '../runtime/runtime_storage.mjs'
import { registerConcertoRoutes } from '../runtime/routes.mjs'
import { sameOrigin, sendJson, readJsonBody } from '../runtime/http.mjs'
import { createConnectorRegistry } from '../connector/registry.mjs'
import { createExternalCommanderMcp } from './external_commander.mjs'
import { createCodexAdapter } from '../connector/codex-adapter.mjs'
import { createAcpAdapter } from '../connector/acp-adapter.mjs'
import { createClaudeAdapter } from '../connector/claude-adapter.mjs'
import { createDshAdapter } from '../connector/dsh-adapter.mjs'
import { createCustomConnectorStore, validateCustomConnectorInput, buildCustomConnectorAdapter } from '../connector/custom-store.mjs'
import { createTaskRunner } from '../runtime/runner.mjs'
import { createUiActionBridge, formatUiActionWakePrompt, resolveUiWakeTarget } from '../domain/ui_action_bridge.mjs'
import {
  batchMergeWorktrees,
  createGitWorktree,
  createGitWorktreeWithHost,
  inspectBatchWorktrees,
  inspectGitWorkspace,
  inspectGitWorktreeDelivery,
  inspectGitWorktreeDiff,
  mergeGitWorktree,
  removeGitWorktree,
  runVerificationCommand,
  scopesOverlap,
} from '../runtime/workspace_scope.mjs'
import { expectedCapabilitiesForMember } from '../domain/team_profile.mjs'
import { buildAgentCatalog, isLiteReflowAgent } from './agent_catalog.mjs'
import { loadCustomAgentManifests, mergeAgentCatalog, skillTargetsFromCatalog } from './agent_manifest.mjs'
import { buildDesktopDiagnostics, renderDiagnosticsMarkdown } from './diagnostics.mjs'
import { createAgentLeaseManager } from './agent_lease.mjs'
import { createSeatLeaseGuard } from './seat_dispatch_lease.mjs'
import { createWorkspaceStore } from './workspace_store.mjs'
import { projectMentionInstructions, resolveProjectMentions } from './project_chat.mjs'
import { createWindowDocker } from './window_docker.mjs'
import { createTriggerEngine, checkStaleSubmissions } from './trigger_engine.mjs'
import { createWin32Bridge } from './win32_bridge.mjs'
import { buildLiteTaskPrompt, parseLiteReply, toPublicationData } from './lite_reflow.mjs'
import { discoverDesktopAgents } from './discovery.mjs'
import {
  buildManualMcpConfig,
  convergeToHub,
  injectMcpConfig,
  listConfiguredServers,
  previewConvergeToHub,
  previewMcpInjection,
  removeMcpConfig,
  rollbackConvergeToHub,
  rollbackMcpConfig,
  PROXY_PATH,
} from './mcp_config_injector.mjs'
import { createDesktopMcpHub } from './mcp_hub.mjs'
import { createDesktopSessionManager } from './session_manager.mjs'
import { createPlanResumeCoordinator } from './plan_resume.mjs'
import { createGlobalRegistry, normalizeMounts } from './global_registry.mjs'
import { canReadGlobalSkill, resolveProjectResourceAccess, resolveSeatResourceAccess, roleInProject } from './resource_access.mjs'
import { createSkillJunctions } from './skill_junction.mjs'
import { buildGatewayTools, createMcpGateway } from './mcp_gateway.mjs'
import { CONSULT_AGENT, createAgentConsultations, findCollaborationAgent, LIST_COLLABORATION_AGENTS, NATIVE_CONSULT_AGENT, READ_CONSULTATION } from './agent_consultations.mjs'
import { createNativeMcpLinks } from './native_mcp_links.mjs'
import { createNativeProjectDelivery } from './native_project_delivery.mjs'
import {
  applyHarvestProposal,
  buildHarvestPrompt,
  offlineHarvestProposal,
  parseHarvestProposal,
  scanHostAssets,
  summarizeProposal,
} from './asset_harvester.mjs'

const DEFAULT_STATE_DIR = join(os.homedir(), '.concerto')
const DEFAULT_RENDERER_DIR = resolve(import.meta.dirname, '../../../dist/renderer')

/** 测试注入的家目录：`mcp.homeDir` 优先，其次 `discovery.homeDir`，两者都没有时返回 null。 */
function mcpHome(options) {
  const fromMcp = options?.mcp && typeof options.mcp === 'object' ? options.mcp.homeDir : ''
  if (typeof fromMcp === 'string' && fromMcp) return fromMcp
  const fromDiscovery = options?.discovery && typeof options.discovery === 'object' ? options.discovery.homeDir : ''
  return typeof fromDiscovery === 'string' && fromDiscovery ? fromDiscovery : null
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
})

/**
 * 启动桌面工作台服务。
 *
 * @param {object} options
 * @param {string} [options.stateDir] 配置与运行态目录（默认 ~/.concerto）
 * @param {string} [options.statePath] 团队配置 JSON 路径
 * @param {string} [options.runtimePath] 运行态存储路径（SQLite 或 JSON）
 * @param {string} [options.rendererDir] 渲染器打包产物目录（默认 <repo>/dist/renderer）
 * @param {string} [options.authToken] 显式指定 token（测试用），缺省随机生成
 * @param {number} [options.port] 指定端口（测试用），缺省 0（随机）
 * @param {string} [options.host] 监听地址，只允许回环
 * @param {Function} [options.logger]
 * @returns {Promise<{url:string, port:number, token:string, server:import('node:http').Server, runtime:object, store:object, workspaceStore:object, agentLease:object, close:Function}>}
 */
export function createDesktopApp(options = {}) {
  const customStateDir = typeof options.stateDir === 'string' && options.stateDir.trim() ? options.stateDir.trim() : ''
  const stateDir = customStateDir || DEFAULT_STATE_DIR
  const config = {
    apiBase: '/concerto',
    maxTeams: 64,
    statePath: join(stateDir, 'teams.json'),
    // 指定了隔离 stateDir（测试 / CONCERTO_STATE_DIR）时，runtime.sqlite 也必须落在其内，绝不泄露到真实 ~/.concerto。
    runtimePath: customStateDir ? join(stateDir, 'runtime.sqlite') : DEFAULT_RUNTIME_PATH,
    defaultCwd: '',
    antigravityBin: '',
    claudeBin: '',
    codexBin: '',
    geminiBin: '',
    opencodeBin: '',
    codexPlanModel: '',
    policyRequiresReview: false,
    hostedTimeoutMs: 600000,
    uiActionDebounceMs: 1500,
    ...options.config,
  }
  const rendererDir = typeof options.rendererDir === 'string' && options.rendererDir ? options.rendererDir : DEFAULT_RENDERER_DIR
  const authToken = typeof options.authToken === 'string' && options.authToken ? options.authToken : randomBytes(24).toString('hex')
  const logger = options.logger ?? console

  /** 桌面工作台内的「会话」只是项目指挥官作用域，不再有宿主 Agent 会话。 */
  const hostSessions = new Map()
  const externalSessions = options.sessions && typeof options.sessions.get === 'function' ? options.sessions : null
  const setSession = (id, value) => {
    if (externalSessions && typeof externalSessions.set === 'function') externalSessions.set(id, value)
    else hostSessions.set(String(id), value)
  }
  const dropSession = (id) => {
    if (externalSessions && typeof externalSessions.delete === 'function') externalSessions.delete(id)
    else hostSessions.delete(String(id))
  }
  const hostTools = new Map()
  const host = {
    logger,
    sessions: externalSessions ?? {
      get: (id) => hostSessions.get(String(id)) ?? null,
      list: async () => [...hostSessions.values()],
    },
    agents: { get: () => null },
    agentPresets: null,
    sessionController: null,
    workspaceRegistry: null,
    tools: {
      register(definition) {
        if (!definition || typeof definition.name !== 'string' || !definition.name) return () => {}
        hostTools.set(definition.name, definition)
        return () => { hostTools.delete(definition.name) }
      },
      get: (toolName) => hostTools.get(toolName) ?? null,
      all: () => [...hostTools.values()],
      schemas: () => [...hostTools.values()].map((definition) => ({
        name: definition.name,
        description: definition.description ?? '',
        parameters: definition.parameters ?? definition.inputSchema ?? { type: 'object', properties: {} },
      })),
    },
    get() { return undefined },
    effect(fn) { return fn() },
  }

  /** 极小路由器：与 registerConcertoRoutes 期望的 webServer 接口一致。 */
  const httpRoutes = new Map()
  const webServer = {
    register({ path, handler }) {
      httpRoutes.set(path, handler)
      return () => { httpRoutes.delete(path) }
    },
  }
  host.webServer = webServer

  const rawBase = typeof config.apiBase === 'string' ? config.apiBase : '/concerto'
  const base = rawBase.startsWith('/') ? rawBase.replace(/\/+$/, '') : `/${rawBase}`
  const maxTeams = Number.isInteger(config.maxTeams) ? config.maxTeams : 64
  const defaultCwd = typeof config.defaultCwd === 'string' ? config.defaultCwd : ''

  const store = createTeamStore({
    maxTeams,
    statePath: typeof config.statePath === 'string' ? config.statePath : '',
  })
  const runtime = createTeamRuntime({
    policyRequiresReview: config.policyRequiresReview === true,
    statePath: typeof config.runtimePath === 'string' ? config.runtimePath : '',
  })

  const workspaceStore = createWorkspaceStore({ stateDir })
  // Phase 5：内置 7+2 目录 + `<stateDir>/agents/*.json` 自定义 Manifest（同 id 冲突保护、坏文件容错）。
  const builtinCatalog = buildAgentCatalog()
  const agentManifests = options.agentManifests ?? loadCustomAgentManifests(stateDir, {
    builtinIds: builtinCatalog.map((agent) => agent.id),
    logger,
  })
  const customAgentRecords = Array.isArray(agentManifests?.agents) ? agentManifests.agents : []
  const catalog = mergeAgentCatalog(builtinCatalog, customAgentRecords)
  const agentLease = createAgentLeaseManager({ catalog })
  // 席位租约是跨项目单实例约束，不能只活在内存里：重启后按项目持久化顺序
  // 重新占用各自的席位，后创建的项目按同一规则排队。否则豆包会显示“待领取”
  // 但 Hub 认为它没有归属项目，领取永远返回 project:null。
  for (const project of workspaceStore.listProjects()) {
    const roster = project.roster ?? {}
    const seated = [...new Set([
      roster.commander,
      ...(Array.isArray(roster.workers) ? roster.workers : []),
      ...(Array.isArray(roster.reviewers) ? roster.reviewers : []),
    ].filter(Boolean))]
    for (const agentId of seated) {
      agentLease.acquire({ agentId, projectId: project.projectId, taskId: null })
    }
  }
  // Phase 3：常驻 Win32 桥梁懒启动；非 win32 平台或未启用时 capabilities 诚实返回 unsupported。
  const win32Bridge = options.windowBridge ?? createWin32Bridge({
    platform: options.win32Platform ?? process.platform,
    transport: options.win32Transport ?? null,
    exec: options.win32Exec ?? null,
    logger,
  })
  const windowDocker = createWindowDocker({
    bridge: win32Bridge,
    enabled: options.windowDocking !== false,
    throttleMs: Number.isInteger(options.dockThrottleMs) ? options.dockThrottleMs : undefined,
  })
  const triggerEngine = createTriggerEngine({
    agentLease,
    catalog,
    bridge: win32Bridge,
    automationPaused: () => workspaceStore.isAutomationPaused(),
    protocol: options.triggerProtocol ?? null,
    cdp: options.cdpChannels ?? null,
  })

  /* ---------------- Phase 4：全局唯一真源（Skill 分类库 + MCP 网关 + 一键聚合） ---------------- */
  const globalHomeDir = typeof options.homeDir === 'string' && options.homeDir
    ? options.homeDir
    : (mcpHome(options) ?? os.homedir())
  const registry = createGlobalRegistry({ stateDir })
  const junctions = createSkillJunctions({
    registry,
    homeDir: globalHomeDir,
    platform: options.platform ?? process.platform,
    // Phase 5：投放目标由目录（含自定义 Manifest）推导，新增端无需改代码。
    targets: options.skillTargets ?? skillTargetsFromCatalog(catalog),
    exec: options.linkExec ?? null,
  })
  const mcpGateway = createMcpGateway({
    registry,
    idleTimeoutMs: Number.isInteger(options.gatewayIdleMs) ? options.gatewayIdleMs : undefined,
    env: options.gatewayEnv ?? process.env,
    spawnImpl: options.gatewaySpawn,
    fetchImpl: options.gatewayFetch ?? globalThis.fetch,
    logger,
  })
  /** 一键聚合的内存会话：scanId → 脱敏映射表（明文密钥只活在这里，绝不落盘 / 外发）。 */
  const harvestSessions = new Map()
  /** 已落盘事务的撤销句柄：token → rollback()（仅进程内存，重启即失效）。 */
  const harvestRollbacks = new Map()

  const antigravityBin = typeof config.antigravityBin === 'string' ? config.antigravityBin : ''
  const claudeBin = typeof config.claudeBin === 'string' ? config.claudeBin : ''
  const codexBin = typeof config.codexBin === 'string' ? config.codexBin : ''
  const geminiBin = typeof config.geminiBin === 'string' ? config.geminiBin : ''
  const opencodeBin = typeof config.opencodeBin === 'string' ? config.opencodeBin : ''

  /** Connector 注册表：Runtime 只按 id 取适配器，不认具体后端。 */
  const connectorRegistry = createConnectorRegistry()
  connectorRegistry.register(createAcpAdapter({
    id: 'antigravity',
    displayName: 'Antigravity (agy)',
    bin: antigravityBin,
    binNames: ['agy', 'antigravity'],
    args: ['acp'],
    defaultCwd,
    description: 'Google Antigravity CLI（ACP 协议 + Concerto MCP 工具桥接）',
  }))
  connectorRegistry.register(createClaudeAdapter({ bin: claudeBin, defaultCwd }))
  connectorRegistry.register(createCodexAdapter({ bin: codexBin, defaultCwd, planModel: config.codexPlanModel?.trim() ?? '' }))
  connectorRegistry.register(createAcpAdapter({
    id: 'gemini',
    displayName: 'Gemini CLI',
    bin: geminiBin,
    binNames: ['gemini'],
    args: ['--experimental-acp'],
    defaultCwd,
    description: 'Gemini CLI（ACP 协议 + Concerto MCP 工具桥接）',
  }))
  connectorRegistry.register(createAcpAdapter({
    id: 'opencode',
    displayName: 'OpenCode',
    bin: opencodeBin,
    binNames: ['opencode'],
    args: ['acp'],
    defaultCwd,
    description: 'OpenCode（ACP 协议 + Concerto MCP 工具桥接）',
  }))
  connectorRegistry.register(createDshAdapter({
    bin: typeof config.dshBin === 'string' ? config.dshBin : '',
    defaultCwd,
  }))
  connectorRegistry.register(createAcpAdapter({
    id: 'cursor',
    displayName: 'Cursor Agent',
    bin: typeof config.cursorBin === 'string' ? config.cursorBin : '',
    binNames: ['cursor-agent', 'agent'],
    args: ['acp'],
    defaultCwd,
    extraCandidates: [],
    description: 'Cursor Agent CLI（ACP 协议，支持统一会话）',
  }))
  connectorRegistry.register(createAcpAdapter({
    id: 'kiro',
    displayName: 'Kiro CLI',
    bin: typeof config.kiroBin === 'string' ? config.kiroBin : '',
    binNames: ['kiro-cli', 'kiro'],
    args: ['acp'],
    defaultCwd,
    extraCandidates: [],
    description: 'Kiro CLI（ACP 协议，支持统一会话）',
  }))

  const builtinConnectorIds = new Set(connectorRegistry.list().map((c) => c.id))
  const statePathStr = typeof config.statePath === 'string' ? config.statePath.trim() : ''
  const customConnectorStore = createCustomConnectorStore({
    filePath: statePathStr ? join(dirname(statePathStr), 'connectors.json') : '',
  })
  for (const record of customConnectorStore.list()) {
    if (builtinConnectorIds.has(record.id)) continue
    try {
      connectorRegistry.upsert(buildCustomConnectorAdapter(record, {
        defaultCwd,
        apiKey: customConnectorStore.resolveApiKey(record.id),
      }))
    } catch (error) {
      host.logger?.warn?.(`Skip invalid custom connector "${record.id}": ${error?.message || error}`)
    }
  }

  // 每端协议绑定覆盖（允许为任意内置端绑定本地 ACP/CLI 或 OpenAI 兼容 API，统一走协议会话）
  const agentProtocolStore = createCustomConnectorStore({
    filePath: stateDir ? join(stateDir, 'desktop', 'agent_protocols.json') : '',
  })
  const agentProtoConnectorId = (agentId) => `agent-proto-${String(agentId ?? '').trim()}`
  for (const record of agentProtocolStore.list()) {
    try {
      connectorRegistry.upsert(buildCustomConnectorAdapter(record, {
        defaultCwd,
        apiKey: agentProtocolStore.resolveApiKey(record.id),
      }))
    } catch (error) {
      host.logger?.warn?.(`Skip invalid agent protocol binding "${record.id}": ${error?.message || error}`)
    }
  }

  const resolveAgentConnectorId = (agentId) => {
    const clean = String(agentId ?? '').trim()
    if (!clean) return ''
    const baseId = workspaceStore.getConversationRole(clean)?.agentId || clean
    const overrideId = agentProtoConnectorId(baseId)
    if (agentProtocolStore.get(overrideId) && connectorRegistry.get(overrideId)) {
      return overrideId
    }
    const builtin = catalog.find((item) => item.id === baseId)
    return builtin?.connectorId || baseId
  }

  const saveCustomConnector = (input) => {
    const checked = validateCustomConnectorInput(input, builtinConnectorIds)
    if (!checked.ok) return checked
    try {
      const saved = customConnectorStore.upsert(checked.record, {
        secretApiKey: checked.secretApiKey,
        clearApiKey: checked.clearApiKey,
      })
      connectorRegistry.upsert(buildCustomConnectorAdapter(saved, {
        defaultCwd,
        apiKey: customConnectorStore.resolveApiKey(saved.id),
      }))
      return {
        ok: true,
        connector: connectorRegistry.list().find((c) => c.id === saved.id) ?? saved,
        record: saved,
        connectors: connectorRegistry.list(),
      }
    } catch (error) {
      return { ok: false, code: 'invalid', detail: String(error?.message || error) }
    }
  }

  const deleteCustomConnector = (id) => {
    const key = typeof id === 'string' ? id.trim() : ''
    if (!key) return { ok: false, code: 'invalid', detail: 'connector id required' }
    if (builtinConnectorIds.has(key)) {
      return { ok: false, code: 'forbidden', detail: '内置连接器不可删除' }
    }
    const removed = customConnectorStore.remove(key)
    connectorRegistry.unregister(key)
    if (!removed) return { ok: false, code: 'not_found', detail: `未找到自定义连接器 "${key}"` }
    return { ok: true, id: key, connectors: connectorRegistry.list() }
  }

  const connectorProbeCache = new Map()
  const listConnectorsWithProbe = async () => {
    const now = Date.now()
    const items = connectorRegistry.list()
    return await Promise.all(items.map(async (item) => {
      const cached = connectorProbeCache.get(item.id)
      if (cached && now - cached.at < 15000) {
        return { ...item, probe: cached.probe }
      }
      const adapter = connectorRegistry.get(item.id)
      if (!adapter || typeof adapter.probe !== 'function') {
        return { ...item, probe: { ok: false, code: 'unavailable' } }
      }
      let timer
      try {
        const probe = await Promise.race([
          adapter.probe({ cwd: defaultCwd }),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, code: 'timeout', detail: 'probe timeout' }), 3500) }),
        ])
        connectorProbeCache.set(item.id, { at: Date.now(), probe })
        return { ...item, probe }
      } catch (error) {
        const probe = { ok: false, code: 'error', detail: String(error?.message || error) }
        connectorProbeCache.set(item.id, { at: Date.now(), probe })
        return { ...item, probe }
      } finally {
        clearTimeout(timer)
      }
    }))
  }

  const probeCustomConnectorDraft = async (input) => {
    const checked = validateCustomConnectorInput({
      displayName: input?.displayName || '测试连接器',
      mode: input?.mode || 'acp',
      command: input?.command || '',
      baseUrl: input?.baseUrl || '',
      model: input?.model || '',
      apiKey: input?.apiKey || '',
      apiKeyRef: input?.apiKeyRef || '',
      id: 'draft-probe',
    }, new Set())
    if (!checked.ok) return checked
    try {
      const targetAgentId = typeof input?.targetAgentId === 'string' ? input.targetAgentId.trim() : ''
      const fallbackKey = !checked.secretApiKey && !checked.record.apiKeyRef && targetAgentId
        ? agentProtocolStore.resolveApiKey(agentProtoConnectorId(targetAgentId))
        : ''
      const adapter = buildCustomConnectorAdapter(checked.record, {
        defaultCwd,
        apiKey: checked.secretApiKey || checked.record.apiKeyRef || fallbackKey,
      })
      return await adapter.probe({ cwd: input?.cwd || defaultCwd })
    } catch (error) {
      return { ok: false, code: 'invalid', detail: String(error?.message || error) }
    }
  }

  const safeGet = () => undefined

  // 桌面工作台不承载平台托管成员：与 hosted 相关的探测如实返回不可用。
  async function checkHostedConnection() {
    return { state: 'unknown', reason: 'desktop_hosted_unavailable', checked: ['config'] }
  }

  async function listLlmCatalog() {
    return { ok: true, available: false, providers: [] }
  }

  const checkApiConnection = (input = {}) => checkApiEndpoint({
    ...input,
    apiKey: store.resolveApiKey(input.teamId, { id: input.memberId, apiKey: input.apiKey, apiKeyRef: input.apiKeyRef }),
  })
  const listApiModelsWithSecrets = (input = {}) => listApiModels({
    ...input,
    apiKey: store.resolveApiKey(input.teamId, { id: input.memberId, apiKey: input.apiKey, apiKeyRef: input.apiKeyRef }),
  })

  // 桌面端没有宿主 Workspace 注册表：项目目录与工作区绑定由 workspace_store 维护。
  const findWorkspaceForCwd = () => null
  const ensureWorkspaceForCwd = async () => null

  // executionId -> 该执行真实驻留的宿主 Worker 会话 id（仅执行存活期间有效）。
  const executionHostSessionById = new Map()

  /** Phase 1：平台托管成员已随旧插件宿主退役，这里只返回清晰的能力边界。 */
  const startHosted = async () => ({
    ok: false,
    code: 'hosted_unavailable',
    detail: 'Phase 1 桌面工作台不承载平台托管成员，请为该席位选择外部桌面端连接器',
  })

  const commanderHostSessionByRun = new Map()
  const reviewWakeups = new Set()
  const settledCommanderWakes = new Set()
  const queuedSettlements = new Map()
  let disposing = false

  async function triggerAutoCascade(teamSessionId, sessionId) {
    if (disposing || !sessionId) return []
    const candidates = runtime.findAutoCascadeCandidates(teamSessionId)
    if (!Array.isArray(candidates) || candidates.length === 0) return []
    const snapshot = runtime.getStatus(teamSessionId)
    const teamId = snapshot?.metadata?.teamId || ''
    const workers = (snapshot?.metadata?.members ?? []).filter((m) => m?.roleKind === 'worker')
    if (workers.length === 0) return []
    const busyMembers = new Set(
      (snapshot?.executions ?? [])
        .filter((e) => e?.memberId && ['running', 'waiting_input', 'waiting_approval', 'interrupting'].includes(e.state))
        .map((e) => e.memberId),
    )
    const dispatched = []
    for (const cand of candidates) {
      const fullTask = runtime.getTask({ taskId: cand.taskId }, teamSessionId)?.task
      if (!fullTask) continue
      const isCapableWorker = (w) => {
        if (!w || busyMembers.has(w.id)) return false
        if (w.source === 'external') {
          const cached = connectorProbeCache.get(w.connector)?.probe
          if (cached && !cached.ok) return false
        }
        const cap = inspectMemberCapabilitySync(teamId, w, snapshot)
        return !dispatchBlockReason(w, cap, fullTask, {})
      }
      const preferred = cand.preferredMemberId ? workers.find((w) => w.id === cand.preferredMemberId) : null
      // 点名的任务只交给本人：本人不可用时保持排队，绝不静默改派其他成员。
      if (cand.preferredMemberId) {
        if (!preferred || !isCapableWorker(preferred)) {
          host.logger?.warn?.(`Auto-cascade kept ${cand.taskId} queued: named member ${cand.preferredMemberId} is unavailable`)
          continue
        }
      }
      const target = preferred || workers.find((w) => isCapableWorker(w))
      if (!target) {
        host.logger?.warn?.(`Auto-cascade skipped for ${cand.taskId}: no idle capable worker available`)
        continue
      }
      try {
        const out = await tasks.dispatch({
          sessionId,
          taskId: cand.taskId,
          memberId: target.id,
          commandId: `auto-cascade-${cand.taskId}-${Date.now()}`,
        }, { kind: 'auto_cascade', actorId: 'concerto-dag' })
        if (out?.ok && out.executionId) {
          busyMembers.add(target.id)
          runtime.recordAutoCascade(teamSessionId, {
            taskId: cand.taskId,
            memberId: target.id,
            executionId: out.executionId,
            dependsOn: cand.dependsOn,
          })
          dispatched.push({ taskId: cand.taskId, memberId: target.id, executionId: out.executionId })
        }
      } catch (err) {
        host.logger?.warn?.(`Auto-cascade dispatch failed for ${cand.taskId}: ${err?.message || err}`)
      }
    }
    return dispatched
  }

  async function wakeCommanderAfterSettlement(teamSessionId, settled) {
    if (disposing || !settled?.executionId) return
    const sessionId = commanderHostSessionByRun.get(teamSessionId)
    let snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot || snapshot.goalCompletion || snapshot.paused) return
    const taskForNotice = snapshot.tasks.find((t) => t.taskId === settled.taskId)
    const execForNotice = snapshot.executions.find((e) => e.executionId === settled.executionId)
    if (taskForNotice && typeof sessionManager?.list === 'function') {
      const proj = workspaceStore.listProjects().find((p) => p.runId === teamSessionId)
      if (proj?.roster?.commander) {
        // 优先回到实际发起委派的聊天会话，其次才用最近 Commander 会话兼容旧记录。
        const sourceSessionId = taskForNotice.delegationSource?.desktopSessionId
        const targetSessionId = sourceSessionId && sessionManager.get(sourceSessionId)?.ok
          ? sourceSessionId
          : sessionManager.list({ agentId: proj.roster.commander, projectId: proj.projectId, scope: 'project' })[0]?.id
        if (targetSessionId) {
          const roleLabel0 = settled.roleKind === 'reviewer' ? '独立审查者' : '工作者'
          sessionManager.pushSystemNotice(
            targetSessionId,
            `[任务回执] ${taskForNotice.taskId}「${taskForNotice.title}」的${roleLabel0} ${settled.memberId || execForNotice?.memberId || ''} 执行结束（状态：${taskForNotice.state}，executionId=${settled.executionId}）`,
          )
        }
      }
    }
    const controller = safeGet('sessionController')
    if (!sessionId || !host.sessions?.get?.(sessionId) || typeof controller?.prompt !== 'function') return
    let task = snapshot.tasks.find((t) => t.taskId === settled.taskId)
    const exec = snapshot.executions.find((e) => e.executionId === settled.executionId)
    if (!task || task.state === 'cancelled') return
    if (task.state === 'review' && task.reviewExecutionId) {
      const activeReview = snapshot.executions.find((e) => e.executionId === task.reviewExecutionId)
      if (activeReview && ['running', 'waiting_input', 'waiting_approval', 'interrupting'].includes(activeReview.state)) {
        return
      }
    }
    const wakeKey = `${teamSessionId}:${settled.executionId}`
    if (settledCommanderWakes.has(wakeKey)) return
    settledCommanderWakes.add(wakeKey)

    const hasReviewerMember = Array.isArray(snapshot.metadata?.members) &&
      snapshot.metadata.members.some((m) => m?.roleKind === 'reviewer')
    if (task.state === 'review' && !task.reviewPolicy?.requiresReview && !hasReviewerMember &&
        exec?.state === 'finished' && !task.needsAdjudication && (task.result?.delivery?.evidence?.length > 0)) {
      const autoOut = runtime.submitReview({
        taskId: task.taskId,
        executionId: settled.executionId,
        resultId: task.result.resultId,
        verdict: 'pass',
        reason: task.lastVerification?.ok
          ? `普通任务（requiresReview=false）交付物已通过受管确定性校验与自动验证门禁（${task.lastVerification.command}，exit 0，${task.lastVerification.durationMs}ms），自动完成验收`
          : '普通任务（requiresReview=false）交付物已通过受管确定性校验且原生执行正常结束，自动完成验收',
        evidenceRefs: task.result.artifactRefs ?? [],
        autoAccepted: true,
      }, teamSessionId, { kind: 'member', role: 'commander', id: snapshot.metadata?.commanderId || 'commander' })
      if (autoOut.ok) {
        snapshot = runtime.getStatus(teamSessionId)
        task = snapshot.tasks.find((t) => t.taskId === settled.taskId) ?? task
      }
    }

    // 依赖任务自动瀑布接力（零 Token 延迟）：若本任务已完成，自动派发已就绪的下游任务并暂不唤醒指挥者
    if (task.state === 'completed') {
      const cascaded = await triggerAutoCascade(teamSessionId, sessionId || snapshot.metadata?.commanderSessionId)
      if (cascaded.length > 0) return
    }

    const who = settled.memberId || exec?.memberId || '成员'
    const roleLabel = settled.roleKind === 'reviewer' ? '独立审查者' : '执行成员'
    let directive
    if (task.state === 'review') {
      if (task.reviewDispatch?.status === 'needs_assignment') {
        directive = `自动派审未就绪（${task.reviewDispatch.detail || task.reviewDispatch.code}）。请调用 get_team_status 查看原因，使用 dispatch_review 指定独立审查者或向用户说明阻塞。`
      } else if (!task.reviewPolicy?.requiresReview) {
        const resId = task.result?.resultId ?? ''
        const refsJson = JSON.stringify(task.result?.artifactRefs ?? [])
        const evidenceJson = JSON.stringify(task.result?.delivery?.evidence ?? [])
        const sumJson = JSON.stringify(task.result?.summary ?? '')
        const planInfo = snapshot.planGate?.planRef ? `planRef=${JSON.stringify(snapshot.planGate.planRef)}，` : ''
        directive = [
          `该任务无需独立审查且不需等待用户人工验收（Runtime 已完成交付物确定性校验：resultId="${resId}"，artifactRefs=${refsJson}，deliveryEvidence=${evidenceJson}，summary=${sumJson}，当前 planRevision=${snapshot.planRevision}，goalId="${snapshot.goalId}"，${planInfo}无需再调用 get_task 或 get_team_status）。`,
          `请直接在本轮一步连续调用：1) submit_review（taskId="${task.taskId}", executionId="${settled.executionId}", resultId="${resId}", verdict="pass", evidenceRefs=${refsJson}, reason="交付证据已核验通过"）；2) 用 patch_view_object（op: "upsert_items"）勾选计划清单对应完成项并调用 update_team_view；3) 若无后续待派任务，直接调用 submit_decision（action: "finish_goal", expectedPlanRevision: ${snapshot.planRevision}, payload: { goalId: "${snapshot.goalId}", summary: "...", artifactRefs: ${refsJson} }）结项。`,
        ].join('\n')
      } else {
        directive = '请调用 get_team_status 查看当前审查状态并按需处理。'
      }
    } else if (task.state === 'completed') {
      const refsJson = JSON.stringify(task.result?.artifactRefs ?? [])
      const planInfo = snapshot.planGate?.planRef ? `planRef=${JSON.stringify(snapshot.planGate.planRef)}，` : ''
      directive = `该任务已自动完成确定性交付验收（无需独立审查或用户手动验收，当前 planRevision=${snapshot.planRevision}，goalId="${snapshot.goalId}"，${planInfo}artifactRefs=${refsJson}，summary=${JSON.stringify(task.result?.summary ?? '')}）。无需再调用 get_task 或 submit_review（除非发现问题需记录），请直接在本轮一步调用：1) patch_view_object（op: "upsert_items"）勾选计划清单对应完成项并刷新 update_team_view；2) 如有后续任务继续派发，若全部完成则直接调用 submit_decision（action: "finish_goal", expectedPlanRevision: ${snapshot.planRevision}, payload: { goalId: "${snapshot.goalId}", summary: "...", artifactRefs: ${refsJson} }）结项。`
    } else if (task.state === 'pending') {
      if (task.lastVerification && task.lastVerification.ok === false) {
        const v = task.lastVerification
        const logSnippet = String(v.output || '').slice(-1200)
        directive = [
          `自动验证门禁未通过（命令：\`${v.command}\`，exit ${v.exitCode}，目录：${v.cwd}），Runtime 已自动将任务打回 pending 等待返工。`,
          logSnippet ? `真实错误日志片段：\n\`\`\`\n${logSnippet}\n\`\`\`` : '',
          '请将上述真实报错附带在 dispatch_task.taskContext 中重新派发给执行者修复，直到验证通过。',
        ].filter(Boolean).join('\n')
      } else {
        directive = '该任务已退回 pending（例如审查未通过待返工）。请调用 get_team_status 与 get_task 查看审查意见和返工预算，重新派发或向用户说明情况。'
      }
    } else {
      const reason = task.blockedReason || exec?.unknownReason || '未确认完成'
      directive = `任务当前处于 ${task.state}（${reason}）。请调用 get_team_status 核查原因、刷新 update_team_view，并按情况解除/调整或向用户汇报处理。`
    }

    const text = [
      `[Concerto 执行汇报] 任务 ${task.taskId}「${task.title}」的${roleLabel} ${who} 已结束本次执行（executionId=${settled.executionId}，executionState=${exec?.state ?? 'unknown'}，taskState=${task.state}）。`,
      directive,
    ].join('\n')

    try {
      await controller.prompt({
        requestId: `req-exec-settled-${settled.executionId}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
    } catch (error) {
      host.logger?.warn?.(error)
    }
  }

  const verificationRan = new Set()

  async function runVerificationGateIfConfigured(teamSessionId, settled) {
    if (!settled?.executionId || settled.roleKind === 'reviewer') return
    const key = `${teamSessionId}:${settled.executionId}`
    if (verificationRan.has(key)) return
    const snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot || snapshot.goalCompletion) return
    const teamId = snapshot.metadata?.teamId
    const team = teamId ? store.getTeam(teamId)?.team : null
    const verificationCommand = typeof team?.verificationCommand === 'string' ? team.verificationCommand.trim() : ''
    if (!verificationCommand) return
    const task = snapshot.tasks.find((t) => t.taskId === settled.taskId)
    const exec = snapshot.executions.find((e) => e.executionId === settled.executionId)
    if (!task || task.state !== 'review' || exec?.state !== 'finished' || task.needsAdjudication) return
    if (!task.result?.resultId) return
    const targetCwd = exec.worktree?.path || exec.cwd || snapshot.metadata?.cwd || defaultCwd
    if (!targetCwd) return
    verificationRan.add(key)

    const vRes = await runVerificationCommand({
      command: verificationCommand,
      cwd: targetCwd,
      timeoutMs: team?.verificationTimeoutMs ?? 60000,
    })
    runtime.recordVerificationGate(teamSessionId, {
      taskId: task.taskId,
      executionId: settled.executionId,
      result: vRes,
    })
    if (!vRes.ok) {
      const logTail = String(vRes.output || '').slice(-800)
      const reason = `自动验证门禁失败（\`${vRes.command}\` exit ${vRes.exitCode}）${logTail ? `：\n${logTail}` : ''}`
      runtime.submitReview({
        taskId: task.taskId,
        executionId: settled.executionId,
        resultId: task.result.resultId,
        verdict: 'fail',
        reason,
        evidenceRefs: task.result.artifactRefs ?? [],
      }, teamSessionId, { kind: 'member', role: 'commander', id: snapshot.metadata?.commanderId || 'commander' })
    }
  }

  function wakeAutomaticReview(teamSessionId, settled = null) {
    if (disposing) return
    if (settled?.executionId) {
      const list = queuedSettlements.get(teamSessionId) ?? []
      list.push(settled)
      queuedSettlements.set(teamSessionId, list)
    }
    if (reviewWakeups.has(teamSessionId)) return
    reviewWakeups.add(teamSessionId)
    queueMicrotask(async () => {
      try {
        if (disposing) return
        const drained = queuedSettlements.get(teamSessionId) ?? []
        queuedSettlements.delete(teamSessionId)
        for (const item of drained) {
          await runVerificationGateIfConfigured(teamSessionId, item)
        }
        const pending = runtime.nextAutomaticReview(teamSessionId)
        let autoDispatchedTaskId = null
        if (pending) {
          const { metadata } = runtime.getStatus(teamSessionId)
          const scope = { teamId: metadata.teamId, teamSessionId, sessionId: commanderHostSessionByRun.get(teamSessionId) }
          const out = await tasks.dispatchReview({
            taskId: pending.taskId, commandId: `auto-review-${pending.resultId}`,
            ...(pending.reviewerId ? { memberId: pending.reviewerId } : {}),
          }, { kind: 'runtime', actorId: 'concerto' }, { scope, metadata, pending })
          if (out.ok) autoDispatchedTaskId = pending.taskId
          else runtime.recordReviewDispatchBlock(teamSessionId, pending, out)
        }
        for (const item of drained) {
          if (autoDispatchedTaskId && item.taskId === autoDispatchedTaskId && item.roleKind !== 'reviewer') {
            continue
          }
          await wakeCommanderAfterSettlement(teamSessionId, item)
        }
      } catch (error) {
        host.logger.error(error)
      } finally {
        reviewWakeups.delete(teamSessionId)
        if (!disposing && queuedSettlements.get(teamSessionId)?.length) {
          wakeAutomaticReview(teamSessionId)
        }
      }
    })
  }
  /** 界面动作唤醒：顶栏 CommanderLiveBar 立刻亮起，提示“正在响应界面操作”。 */
  function recordUiWakeHint(teamSessionId, summary = '收到界面操作，正在响应…') {
    try {
      if (teamSessionId) runtime.recordCommanderActivity(teamSessionId, { phase: 'thinking', summary })
    } catch { /* 仅提示用途，失败不影响真实唤醒 */ }
  }

  /** 任务当前是否有活跃 Hosted 执行，并返回其真实宿主会话 id。 */
  function activeHostedExecution(snapshot, taskId) {
    const ACTIVE = ['running', 'waiting_input', 'waiting_approval']
    const exec = [...(snapshot?.executions ?? [])].reverse()
      .find((item) => item?.taskId === taskId && ACTIVE.includes(item.state))
    if (!exec) return null
    const hostSessionId = executionHostSessionById.get(exec.executionId) || ''
    return hostSessionId ? { ...exec, hostSessionId } : null
  }

  async function promptMemberSession(hostSessionId, text) {
    const controller = safeGet('sessionController')
    if (!hostSessionId || typeof controller?.prompt !== 'function' || !host.sessions?.get?.(hostSessionId)) return false
    try {
      await controller.prompt({
        requestId: `req-ui-member-${randomUUID()}`,
        sessionId: hostSessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
      return true
    } catch (error) {
      host.logger?.warn?.(error)
      return false
    }
  }

  async function wakeCommanderWithActions(teamSessionId, actions, { sessionId = null, reason = 'ui_action' } = {}) {
    if (disposing) return false
    const snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot || snapshot.goalCompletion || snapshot.paused) return false
    const sid = sessionId || commanderHostSessionByRun.get(teamSessionId)
    const controller = safeGet('sessionController')
    if (!sid || !host.sessions?.get?.(sid) || typeof controller?.prompt !== 'function') return false
    const text = formatUiActionWakePrompt(actions)
    if (!text) return false
    recordUiWakeHint(teamSessionId)
    try {
      await controller.prompt({
        requestId: `req-ui-${reason}-${randomUUID()}`,
        sessionId: sid,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
      return true
    } catch (error) {
      host.logger?.warn?.(error)
      return false
    }
  }

  // 防抖合并：连续勾选/连续留评只唤醒一次，绝不刷屏打断 Agent 当前回合。
  const uiActionBridge = createUiActionBridge({
    debounceMs: config.uiActionDebounceMs,
    onFlush: async (key, actions) => {
      const teamSessionId = actions[0]?.teamSessionId || key.split(':')[0] || ''
      if (!teamSessionId) return
      const memberActions = actions.filter((action) => action.target === 'member' && action.hostSessionId)
      const commanderActions = actions.filter((action) => action.target !== 'member')
      for (const action of memberActions) {
        const text = [
          `[Concerto 用户界面操作] ${action.summary || '用户更新了共编成果'}`,
          `任务 ${action.taskId || ''}${action.taskTitle ? `「${action.taskTitle}」` : ''}${action.detail ? `：${action.detail}` : ''}`,
          '请调用 get_task 核对变更，并在当前回合内按新口径调整；不要重复用户已经完成的修改。',
        ].join('\n')
        recordUiWakeHint(teamSessionId)
        await promptMemberSession(action.hostSessionId, text)
      }
      if (commanderActions.length > 0) {
        await wakeCommanderWithActions(teamSessionId, commanderActions, { reason: 'debounced_ui' })
      }
    },
    onError: (error) => host.logger?.warn?.(error),
  })

  const runner = createTaskRunner({
    runtime, registry: connectorRegistry, defaultCwd, hostedStart: null, hostedTimeoutMs: config.hostedTimeoutMs ?? 600000,
    // 桌面工作台没有可唤醒的宿主指挥者会话：把成员提问落成 Runtime 事件，交给界面提示与真人/外部指挥者处理。
    async notifyCommander(scope, requestId) {
      try {
        runtime.recordCommanderActivity(scope, {
          phase: 'notice',
          summary: `成员提问待处理：${requestId}`,
        })
      } catch { /* 通知只是尽力而为 */ }
    },
    onExecutionSettled: wakeAutomaticReview,
    onError: (error) => host.logger.error(error),
  })
  const commanderLaunch = new AsyncLocalStorage()
  const startingProjects = new Set()

  const resolveSessionCwd = (session) => {
    if (!session || typeof session !== 'object') return null
    const raw = session?.header?.cwd ?? session?.cwd ?? session?.metadata?.cwd ?? null
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
  }

  /**
   * 成员能力摘要（桌面版）。
   *
   * 外部桌面端成员的能力由连接器注册表与探活缓存决定；平台托管成员在 Phase 1 明确标记为
   * hosted_unavailable，不再假装检查 DSH 预设工具。
   */
  const inspectMemberCapabilitySync = (teamId, member, _snapshot = null, roleKindOverride = null) => {
    const m = { ...member, roleKind: roleKindOverride ?? member?.roleKind ?? 'worker' }
    const persona = typeof m.persona === 'string' && m.persona.trim() ? m.persona.trim() : null
    const expected = expectedCapabilitiesForMember(m)
    if (m.source === 'api') {
      const configured = Boolean(typeof m.baseUrl === 'string' && m.baseUrl.trim() && typeof m.model === 'string' && m.model.trim())
      return {
        memberId: m.id,
        roleKind: m.roleKind,
        source: 'api',
        ...(persona ? { persona } : {}),
        connector: `api:${m.model || 'custom'}`,
        ...expected,
        actualTools: [],
        verificationStatus: configured ? 'connector_registered' : 'connector_missing',
        verifiedAt: new Date().toISOString(),
        detail: configured ? null : `自定义 API 成员 "${m.id}" 缺少 baseUrl 或 model`,
      }
    }
    if (m.source === 'hosted' || m.source === 'web') {
      return {
        memberId: m.id,
        roleKind: m.roleKind,
        source: m.source,
        ...(persona ? { persona } : {}),
        ...expected,
        actualTools: [],
        liveVerified: false,
        verificationStatus: 'hosted_unavailable',
        detail: 'Phase 1 桌面工作台不承载平台托管成员，请为该席位选择外部桌面端连接器',
      }
    }
    const adapter = connectorRegistry.get(m.connector)
    const cachedProbe = m.connector ? connectorProbeCache.get(m.connector)?.probe ?? null : null
    const mcpWorker = m.workerChannel === 'mcp'
    return {
      memberId: m.id,
      roleKind: m.roleKind,
      source: m.source,
      ...(persona ? { persona } : {}),
      connector: m.connector ?? null,
      ...expected,
      verificationStatus: mcpWorker ? 'mcp_channel' : (adapter ? 'connector_registered' : 'connector_missing'),
      ...(cachedProbe ? { probeReady: Boolean(cachedProbe.ok), probeDetail: cachedProbe.userAgent || cachedProbe.detail || null } : {}),
      liveVerified: Boolean(cachedProbe?.ok),
      actualTools: [],
      detail: mcpWorker
        ? '通过成员 MCP Hub 领取、报告进度与交卷；执行和交付状态以 Runtime 事件为准'
        : (adapter
          ? (cachedProbe && !cachedProbe.ok ? `连接器 "${m.connector}" 本机探活未就绪：${cachedProbe.detail || cachedProbe.code}` : null)
          : `外部连接器 "${m.connector ?? ''}" 未在本机注册`),
    }
  }

  const inspectTeamCapabilities = async (teamId, snapshot = null) => {
    const team = store.getTeam(teamId)?.team ?? snapshot?.metadata
    if (!team) return []
    const list = []
    if (team.commander) list.push(inspectMemberCapabilitySync(teamId, team.commander, snapshot, 'commander'))
    for (const member of (team.members ?? [])) {
      list.push(inspectMemberCapabilitySync(teamId, member, snapshot))
    }
    return list
  }

  const inspectTeamCapabilitiesSync = (teamId, snapshot = null) => {
    const team = store.getTeam(teamId)?.team ?? snapshot?.metadata
    if (!team) return []
    const list = []
    if (team.commander) list.push(inspectMemberCapabilitySync(teamId, team.commander, snapshot, 'commander'))
    for (const member of (team.members ?? [])) list.push(inspectMemberCapabilitySync(teamId, member, snapshot))
    return list
  }

  const inspectMemberCapabilityForScope = async (scope) => {
    if (!scope?.teamSessionId || !scope?.memberId) return null
    const snapshot = runtime.getStatus(scope.teamSessionId)
    const meta = snapshot?.metadata
    if (!meta) return null
    const member = meta.commander?.id === scope.memberId
      ? { ...meta.commander, roleKind: 'commander' }
      : (meta.members ?? []).find((m) => m.id === scope.memberId)
    if (!member) return null
    return inspectMemberCapabilitySync(scope.teamId, member, snapshot, scope.roleKind)
  }

  const listTeamsWithCapabilities = () => store.listTeams().map((t) => ({
    ...t,
    memberCapabilities: inspectTeamCapabilitiesSync(t.id, null),
  }))

  const commanderMetadata = (record, projectId, cwd, workspaceId) => ({
    projectId,
    teamId: record.id,
    configVersion: record.version,
    teamName: record.name,
    commanderId: record.team.commander.id,
    requirePlanApproval: true,
    reviewPolicy: {
      version: `${record.id}@v${record.version}/profile-v1:${Number(config.policyRequiresReview === true)}`,
      requiresReview: record.team.policyRequiresReview === true || config.policyRequiresReview === true,
    },
    ...(cwd ? { cwd } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    members: structuredClone(record.team.members),
    commander: structuredClone(record.team.commander),
    ...(typeof record.team.objective === 'string' && record.team.objective.trim() ? { objective: record.team.objective.trim() } : {}),
    ...(Array.isArray(record.team.requiredViews) && record.team.requiredViews.length > 0 ? { requiredViews: structuredClone(record.team.requiredViews) } : {}),
    ...(record.team.dispatchLimits ? { dispatchLimits: structuredClone(record.team.dispatchLimits) } : {}),
  })

  /**
   * 桌面工作台的会话作用域：项目会话在创建时已绑定 Runtime。
   * 这里只读取绑定并补齐 cwd，不再依赖宿主 preset 推断角色。
   */
  const scopeOf = (session) => {
    if (!session) return null
    const sessionId = String(session.id)
    const bound = runtime.getBinding(sessionId)
    if (!bound) return null
    if (bound.roleKind === 'commander') commanderHostSessionByRun.set(bound.teamSessionId, sessionId)
    const sessionCwd = resolveSessionCwd(session)
    if (sessionCwd && !runtime.getStatus(bound.teamSessionId)?.metadata?.cwd) {
      try { runtime.bindSession(sessionId, bound.teamSessionId, { cwd: sessionCwd }) } catch { /* ignore */ }
    }
    return bound
  }
  const projectScopeOf = (session) => {
    const bound = scopeOf(session)
    if (bound) return bound
    if (session?.scope !== 'project' || !session.projectId) return null
    const project = workspaceStore.getProject(session.projectId)
    if (!project) return null
    return {
      teamSessionId: project.runId,
      projectId: project.projectId,
      teamId: project.teamId,
      sessionId: project.sessionId,
      memberId: session.agentId || null,
      roleKind: session.roleKind || null,
    }
  }

  const sessionInfo = (sessionId) => {
    const liveSession = sessionManager.get(String(sessionId))?.session || host.sessions.get(String(sessionId))
    // 桌面项目标签页使用 desk-* 作为项目入口会话；它只存在于 Runtime 绑定里，
    // 重启后不会出现在 sessions.json。这里允许直接按绑定恢复，避免项目页误判为
    // “非受管团队会话”并一直停在读取中。
    const scope = projectScopeOf(liveSession) || runtime.getBinding(String(sessionId))
    if (!scope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    const snapshot = runtime.getStatus(scope.teamSessionId)
    const liveCwd = resolveSessionCwd(liveSession)
    const effectiveCwd = snapshot.metadata?.cwd ?? liveCwd ?? null
    const memberCapabilities = inspectTeamCapabilitiesSync(scope.teamId, snapshot)
    return {
      ok: true,
      ...scope,
      ...snapshot.metadata,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      memberCapabilities,
      snapshot: {
        ...snapshot,
        metadata: {
          ...snapshot.metadata,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          memberCapabilities,
        },
      },
    }
  }

  const collectRuntimeActivities = (teamSessionId, memberId) => {
    const pages = []
    let before = null
    for (let guard = 0; guard < 10; guard += 1) {
      const page = runtime.getMemberActivity(teamSessionId, { memberId, before, limit: 100 })
      if (!page?.ok || !Array.isArray(page.items) || page.items.length === 0) break
      pages.unshift(...page.items)
      if (!page.hasMore || !page.nextBefore) break
      before = page.nextBefore
    }
    return pages
  }

  const memberActivity = (sessionId, query) => {
    const scope = scopeOf(host.sessions.get(String(sessionId)))
    if (!scope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    const snapshot = runtime.getStatus(scope.teamSessionId)
    const meta = snapshot.metadata
    const targetMemberId = query?.memberId ?? ''
    const member = targetMemberId && meta?.commander?.id === targetMemberId
      ? { ...meta.commander, roleKind: 'commander' }
      : meta?.members?.find((m) => m.id === targetMemberId)

    const backendHistoryMode = member?.connector === 'codex'
      ? 'codex_normalized'
      : (member?.source === 'external' && member?.connector ? 'connector_normalized' : 'runtime_only')
    const out = runtime.getMemberActivity(scope.teamSessionId, query)
    return {
      ...out,
      backendHistoryMode,
      historySources: {
        runtime: true,
        dshSessionEvents: false,
        dshDerivedMessages: false,
        liveHostVerified: false,
      },
    }
  }

  /**
   * 固定版本读取也按“当前席位”复核：任务卡可以继续显示历史事实，
   * 但失去项目席位后不得再取得成果正文。
   */
  const readAccessOf = (scope, session) => {
    const snapshot = runtime.getStatus(scope.teamSessionId)
    const projectId = snapshot?.metadata?.projectId
    const project = projectId ? workspaceStore.getProject(projectId) : null
    if (!project) return { ok: true }
    const memberId = scope.memberId || session?.agentId || ''
    if (!memberId) return { ok: true }
    const actualRole = roleInProject(project, memberId)
    if (!actualRole) return { ok: false, code: 'unauthorized', detail: '该成员已不在项目席位中，不能读取成果正文' }
    if (scope.roleKind && scope.roleKind !== actualRole) {
      return { ok: false, code: 'unauthorized', detail: `席位已变化：会话 ${scope.roleKind}，当前 ${actualRole}` }
    }
    return { ok: true }
  }

  const readViewObject = (sessionId, query = {}) => {
    const liveSession = sessionManager.get(String(sessionId))?.session || host.sessions.get(String(sessionId))
    const resolvedScope = projectScopeOf(liveSession)
    if (!resolvedScope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    const access = readAccessOf(resolvedScope, liveSession)
    if (!access.ok) return access
    return runtime.readViewObject(resolvedScope.teamSessionId, query)
  }

  const getSkillsInfo = async (sessionId, query = {}) => {
    const scope = scopeOf(host.sessions.get(String(sessionId)))
    if (!scope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    const caps = await inspectMemberCapabilityForScope(scope)
    const available = runtime.listSkills(scope.teamSessionId, { kind: query.kind || 'all', includeIneligible: query.includeIneligible === true }, {
      roleKind: scope.roleKind,
      capabilities: caps,
    })
    const ledger = runtime.getSkillLedger(scope.teamSessionId)
    return { ok: true, ...ledger, availableSkills: available.skills }
  }

  const importExcalidrawBoard = (sessionId, filename, scene) => {
    const scope = scopeOf(host.sessions.get(sessionId))
    if (!scope) return { ok: false, code: 'not_found', detail: '找不到受管团队会话。' }
    if (scope.roleKind !== 'commander') return { ok: false, code: 'unauthorized', detail: '请在指挥者会话的成果页导入白板。' }
    return runtime.importExcalidrawBoard(scope.teamSessionId, filename, scene)
  }

  const saveUserLayout = (sessionId, input) => {
    const scope = scopeOf(host.sessions.get(String(sessionId)))
    if (!scope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    return runtime.updateViewObjectUserLayout(scope.teamSessionId, input)
  }

  const saveUserViewPreferences = (sessionId, input) => {
    const scope = scopeOf(host.sessions.get(String(sessionId)))
    if (!scope) return { ok: false, code: 'not_found', detail: 'session is not a managed team entry' }
    return runtime.updateUserViewPreferences(scope.teamSessionId, input)
  }

  const reconcileCache = new Map()

  const verifyBackendStopped = async (execution) => {
    const ref = execution?.nativeSessionRef ?? null
    const isHosted = ref?.backend === 'hosted' || String(execution?.connectorId || '').startsWith('hosted:')
    if (isHosted) {
      const nativeSid = ref?.sessionId ? String(ref.sessionId) : ''
      if (!nativeSid) {
        return { checked: false, confirmedStopped: false, kind: 'hosted_unconfirmed', reason: '无 Hosted 原生会话引用，无法核对停止状态' }
      }
      // 严禁把 sessions.get(id) === undefined 视为原生执行已停止：重启后 sessions/agents 为空并不能证明后端已结束
      const agent = host.agents?.get?.(nativeSid)
      if (!agent) {
        return {
          checked: true,
          confirmedStopped: false,
          kind: 'hosted_unconfirmed',
          sessionId: nativeSid,
          reason: `Hosted 成员会话 "${nativeSid}" 未加载于当前宿主 agents（重启后未加载不代表已停止），请保留原工作区并使用隔离恢复`,
        }
      }
      const jobs = safeGet('jobs')
      let activeJob = false
      if (typeof jobs?.list === 'function') {
        try {
          const allJobs = jobs.list()
          if (Array.isArray(allJobs)) {
            activeJob = allJobs.some((j) => j && j.ownerSessionId === nativeSid && !['completed', 'failed', 'cancelled', 'settled'].includes(j.status))
          }
        } catch { /* ignore */ }
      }
      if (agent.status === 'idle' && !activeJob) {
        return {
          checked: true,
          confirmedStopped: true,
          kind: 'hosted_idle',
          sessionId: nativeSid,
          evidence: { kind: 'hosted_idle', verified: true, sessionId: nativeSid, observedAt: new Date().toISOString() },
          reason: `Hosted 成员代理 ${nativeSid} 已确认处于 idle 且无活跃后台作业`,
        }
      }
      return {
        checked: true,
        confirmedStopped: false,
        kind: 'hosted_active',
        sessionId: nativeSid,
        reason: `Hosted 成员代理 ${nativeSid} 状态为 ${String(agent.status)}${activeJob ? '（仍有活跃作业）' : ''}，未确认停止`,
      }
    }

    const backendId = ref?.backend && ref.backend !== 'hosted'
      ? ref.backend
      : (execution?.connectorId && !String(execution.connectorId).startsWith('hosted:') ? execution.connectorId : '')
    if (backendId) {
      const adapter = connectorRegistry.get(backendId)
      if (!adapter || typeof adapter.reconcile !== 'function') {
        return { checked: false, confirmedStopped: false, kind: `${backendId}_unavailable`, reason: `${backendId} adapter reconcile unavailable` }
      }
      const sameHostBoot = (execution?.hostBootId ?? ref?.hostBootId ?? null) === runtime.getHostBootId()
      const rec = await adapter.reconcile(ref, { cwd: execution?.writeScope, sameHostBoot })
      if (rec?.evidence) rec.evidence.verified = Boolean(rec.confirmedStopped)
      return rec
    }

    return { checked: false, confirmedStopped: false, kind: 'unsupported_backend', reason: '无可用的原生后端停止核对通道，保留 unknown' }
  }

  const establishIsolatedDirectory = (previousWriteScope) => {
    try {
      const root = realpathSync(os.tmpdir())
      let previous = ''
      if (typeof previousWriteScope === 'string' && previousWriteScope.trim() !== '') {
        try { previous = realpathSync(previousWriteScope) } catch { previous = previousWriteScope }
      }
      const gitInfo = previous ? inspectGitWorkspace(previous) : null
      if (gitInfo?.isGit && gitInfo.available) {
        const wt = createGitWorktree({
          repositoryRoot: gitInfo.repositoryRoot,
          baseCommit: gitInfo.baseCommit,
          taskId: 'retry',
          executionId: `iso-${randomUUID().slice(0, 8)}`,
        })
        if (wt.ok && (!previous || !scopesOverlap(previous, wt.worktree.path))) {
          return {
            ok: true,
            evidence: {
              kind: 'fresh_directory',
              cwd: wt.worktree.path,
              previous: previous || null,
              worktree: wt.worktree,
              observedAt: new Date().toISOString(),
            },
          }
        }
        if (wt.ok) removeGitWorktree(wt.worktree)
      }
      const probeCandidate = join(root, `concerto-isolated-${randomUUID().slice(0, 8)}`)
      if (previous && scopesOverlap(previous, probeCandidate)) {
        return { ok: false, detail: 'temporary isolation root overlaps the old workspace' }
      }
      const cwd = realpathSync(mkdtempSync(join(root, 'concerto-isolated-')))
      return { ok: true, evidence: { kind: 'fresh_directory', cwd, previous: previous || null, observedAt: new Date().toISOString() } }
    } catch (error) {
      return { ok: false, detail: `cannot establish isolation: ${error.message}` }
    }
  }

  const executeAdjudication = async (scope, input, actor = { kind: 'user', id: 'local-owner' }) => {
    const replay = runtime.replayCommand(scope, input.commandId, { type: 'adjudicate', input })
    if (replay) return replay
    const snapshot = runtime.getStatus(scope)
    const execution = snapshot.executions.find((e) => e.executionId === input.executionId && e.taskId === input.taskId)
    if (!execution || execution.state !== 'unknown') return { ok: false, code: 'precondition_failed', detail: 'unknown execution required' }
    let evidence
    if (input.action === 'confirm_failed') {
      const rec = await verifyBackendStopped(execution)
      reconcileCache.set(execution.executionId, { ...rec, checkedAt: new Date().toISOString() })
      if (rec?.confirmedStopped && rec?.evidence) {
        evidence = rec.evidence
      }
    }
    if (input.action === 'force_release') {
      if (input.confirmUnverifiedRelease !== true || typeof input.reason !== 'string' || !input.reason.trim()) {
        return { ok: false, code: 'precondition_failed', detail: 'confirmUnverifiedRelease and reason required' }
      }
      const rec = await verifyBackendStopped(execution)
      reconcileCache.set(execution.executionId, { ...rec, checkedAt: new Date().toISOString() })
      if (
        rec?.kind === 'hosted_active'
        || rec?.pidAlive === true
        || (rec?.checked === true && !rec?.confirmedStopped && /^codex thread .* is not terminal/.test(String(rec?.reason || '')))
      ) {
        return { ok: false, code: 'precondition_failed', detail: rec.reason || 'backend execution is still active; cannot force release' }
      }
      evidence = rec?.confirmedStopped && rec?.evidence
        ? rec.evidence
        : {
            kind: 'user_force_release',
            verified: false,
            acknowledgedUnverified: true,
            reconcileKind: rec?.kind ?? null,
            reconcileReason: rec?.reason ?? null,
            observedAt: new Date().toISOString(),
          }
    }
    if (input.action === 'retry_isolated') {
      if (execution.quarantined) return { ok: false, code: 'precondition_failed', detail: 'the original workspace already has an adjudication' }
      const isHosted = String(execution.connectorId || '').startsWith('hosted:') || execution.nativeSessionRef?.backend === 'hosted'
      const isBoundedExternal = !isHosted && Boolean(execution.connectorId) && ['read-only', 'workspace-write'].includes(execution.sandbox)
      const isBoundedHosted = isHosted && execution.sandbox !== 'danger-full-access'
      if ((!isBoundedExternal && !isBoundedHosted) || input.externalEffectsReviewed !== true || typeof input.reason !== 'string' || !input.reason.trim()) {
        return { ok: false, code: 'precondition_failed', detail: 'bounded sandbox, reason and externalEffectsReviewed required' }
      }
      const iso = establishIsolatedDirectory(execution.writeScope)
      if (!iso.ok) return { ok: false, code: 'precondition_failed', detail: iso.detail }
      evidence = iso.evidence
    }
    const out = runtime.adjudicate(scope, input, actor, evidence)
    if (out.ok && out.executionState === 'stopped') wakeAutomaticReview(scope)
    if (!out.ok || out.replayed) return out
    if (disposing) return { ...out, agentWake: 'none' }
    const commanderSid = commanderHostSessionByRun.get(scope) || ''
    const cascaded = commanderSid ? await triggerAutoCascade(scope, commanderSid) : []
    const afterSnap = runtime.getStatus(scope)
    const target = resolveUiWakeTarget({
      action: 'adjudicate',
      paused: Boolean(afterSnap?.paused),
      goalCompletion: Boolean(afterSnap?.goalCompletion),
      disposing,
    })
    if (target === 'commander' && commanderSid) {
      const updatedTask = afterSnap?.tasks?.find((t) => t.taskId === input.taskId)
      const actionLabel = {
        confirm_failed: '确认已停止并改派',
        retry_isolated: '带隔离目录重试',
        accept: '接收已验证交付',
        force_release: '强制释放原工作区',
      }[input.action] || input.action
      const woke = await wakeCommanderWithActions(scope, [{
        type: 'adjudicate',
        taskId: input.taskId,
        taskTitle: updatedTask?.title || '',
        summary: `已执行「${actionLabel}」，任务当前状态为 ${updatedTask?.state || out.taskState || 'pending'}`,
        detail: [
          input.reason ? `裁决说明：${input.reason}` : '',
          updatedTask?.retryCwd ? `隔离重试目录：${updatedTask.retryCwd}` : '',
          cascaded.length > 0 ? `已自动接力：${cascaded.map((c) => `${c.taskId}→${c.memberId}`).join('、')}` : '',
        ].filter(Boolean).join('；'),
      }], { sessionId: commanderSid, reason: 'adjudicate' })
      return { ...out, agentWake: cascaded.length > 0 ? 'cascaded' : (woke ? 'woke_commander' : 'none') }
    }
    return { ...out, agentWake: cascaded.length > 0 ? 'cascaded' : 'none' }
  }

  const ownedRun = (input) => {
    // 项目成员会话在重启后可能还没有 Runtime 绑定（只有项目入口 desk-* 有）；
    // 这里必须走 projectScopeOf 的项目回退，否则指挥者的 dispatch_review 会被
    // 误判为“非受管指挥官会话”，而 delegate_task 在同进程内却是正常的。
    const sessionId = String(input?.sessionId ?? '')
    // 原消息卡使用的是统一会话 ID（sess-*），它由 sessionManager 持久化；
    // host.sessions 只保存宿主直连会话。两者都要查，否则取消入口会被误判为
    // “非受管指挥官会话”，明明有 Runtime 绑定却无法取消。
    const liveSession = host.sessions.get(sessionId) || sessionManager.get(sessionId)?.session || null
    const scope = projectScopeOf(liveSession) || runtime.getBinding(sessionId)
    if (!scope || scope.roleKind !== 'commander') return { ok: false, code: 'unauthorized', detail: 'a managed commander session is required' }
    if (typeof input.commandId !== 'string' || !input.commandId) return { ok: false, code: 'invalid', detail: 'commandId required' }
    return { ok: true, scope, metadata: runtime.getStatus(scope.teamSessionId).metadata }
  }

  const haltRun = async (input) => {
    const owned = ownedRun(input)
    if (!owned.ok) return owned
    const { teamSessionId, sessionId } = owned.scope
    const wasPaused = runtime.getStatus(teamSessionId)?.paused === true
    const out = runtime.haltTeam(teamSessionId, input, { kind: 'user', id: 'local-owner' })
    if (out.ok && !out.paused) wakeAutomaticReview(teamSessionId)
    if (!out.ok || out.replayed) return out
    // 只有“用户把团队从暂停恢复”这一种明确意图才自动接力/唤醒；继续暂停不打扰 Agent。
    if (!(wasPaused && out.paused === false)) return out
    if (disposing) return { ...out, agentWake: 'none' }
    const cascaded = await triggerAutoCascade(teamSessionId, sessionId)
    const snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot || snapshot.goalCompletion) return { ...out, agentWake: cascaded.length > 0 ? 'cascaded' : 'none' }
    const pendingTasks = (snapshot.tasks ?? []).filter((task) => task.state === 'pending')
    if (cascaded.length > 0 && pendingTasks.length === 0) return { ...out, agentWake: 'cascaded', cascaded }
    const woke = await wakeCommanderWithActions(teamSessionId, [{
      teamSessionId,
      type: 'resume',
      taskId: pendingTasks[0]?.taskId || '',
      taskTitle: pendingTasks[0]?.title || '',
      summary: cascaded.length > 0
        ? `团队已恢复运行，已自动接力派发 ${cascaded.map((item) => item.taskId).join('、')}；仍有 ${pendingTasks.length} 个待派任务`
        : `团队已恢复运行，当前有 ${pendingTasks.length} 个待派任务`,
    }], { sessionId, reason: 'resume' })
    return { ...out, agentWake: woke ? 'woke_commander' : (cascaded.length > 0 ? 'cascaded' : 'none'), cascaded }
  }

  const approveRunPlan = async (input) => {
    const owned = ownedRun(input)
    if (!owned.ok) return owned
    const { teamSessionId } = owned.scope
    const project = workspaceStore.listProjects().find((item) => item.runId === teamSessionId) ?? null
    const out = await planResume.approve({
      teamSessionId,
      project,
      sourceSessionId: String(input?.sessionId ?? ''),
      proposalId: String(input?.proposalId ?? ''),
      commandId: input?.commandId,
      actor: { kind: 'user', id: 'local-owner' },
    })
    if (!out?.ok) return out
    // 兼容既有界面字段：manual 仅表示本轮没有可启动的受管续接。
    const status = out.planGate?.resume?.status
    const commanderWake = ['started', 'runtime'].includes(status)
      ? 'accepted'
      : (status === 'deferred' ? 'deferred' : 'manual')
    const wake = runtime.recordPlanWake(teamSessionId, out.planGate.proposalId, commanderWake)
    return wake.ok ? { ...out, planGate: wake.planGate } : out
  }

  const setRunDispatchLimits = (input) => {
    const owned = ownedRun(input)
    if (!owned.ok) return owned
    return runtime.setDispatchLimits(owned.scope.teamSessionId, input, { kind: 'user', id: 'local-owner' })
  }

  const editAcceptanceChecklist = async (input) => {
    const owned = ownedRun(input)
    if (!owned.ok) return owned
    const { teamSessionId } = owned.scope
    const out = runtime.editAcceptanceChecklist(teamSessionId, input, { kind: 'user', id: 'local-owner' })
    if (!out.ok || out.replayed) return out
    const snapshot = runtime.getStatus(teamSessionId)
    const taskId = typeof input?.taskId === 'string' ? input.taskId : ''
    const task = (snapshot?.tasks ?? []).find((item) => item.taskId === taskId)
    const hosted = activeHostedExecution(snapshot, taskId)
    const decision = resolveUiWakeTarget({
      action: 'checklist_edited',
      paused: snapshot?.paused === true,
      goalCompletion: Boolean(snapshot?.goalCompletion),
      disposing,
      hostedMemberSessionId: hosted?.hostSessionId || '',
    })
    // 结项 / 暂停 / 卸载时不越权唤醒：用户明确表达“先别动”时必须尊重。
    if (decision === 'none') return { ...out, agentWake: 'none' }
    if (decision === 'skipped_paused') return { ...out, agentWake: 'skipped_paused' }
    const change = out.change ?? {}
    const summary = String(change.label || change.viewType || '用户更新了共编验收成果').slice(0, 600)
    const queueKey = `${teamSessionId}:${taskId || 'run'}:checklist`
    if (decision === 'member') {
      // 成员正在跑：防抖后把变更轻推给该 Worker，避免打断它当前正在写的回合。
      uiActionBridge.schedule(queueKey, {
        teamSessionId,
        target: 'member',
        hostSessionId: hosted.hostSessionId,
        type: 'checklist_edited',
        taskId,
        taskTitle: task?.title || '',
        summary,
      })
      return { ...out, agentWake: 'scheduled_member' }
    }
    uiActionBridge.schedule(queueKey, {
      teamSessionId,
      type: 'checklist_edited',
      taskId,
      taskTitle: task?.title || '',
      summary,
    })
    return { ...out, agentWake: 'scheduled_commander' }
  }

  let askUserQuestions
  host.inject?.(['userQuestions'], (questionCtx) => {
    questionCtx.effect(() => {
      askUserQuestions = (request) => questionCtx.userQuestions.ask(request)
      return () => { askUserQuestions = undefined }
    }, 'concerto: native user questions')
  })

  const offerProjectSkill = async (input, exec, scope) => {
    const ask = askUserQuestions
    if (!ask) return { ok: false, code: 'host_unavailable', detail: 'DSH userQuestions is unavailable' }
    const { teamSessionId, memberId } = scope
    const offered = runtime.offerCloseoutSkill(teamSessionId, input, { kind: 'member', id: memberId, role: 'commander' })
    if (!offered.ok || offered.replayed) return offered

    const questionId = 'save-closeout-skill'
    const choices = { '保存为项目 Skill': 'approved', '不保存': 'declined', '暂不处理': 'deferred' }
    let status
    try {
      const result = await ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [{
          id: questionId,
          question: '是否将本项目中已验证的成功经验整理为项目 Skill？',
          detail: [offered.offer.summary, '', ...offered.offer.sourceRefs].join('\n'),
          options: Object.keys(choices).map((label) => ({ label })),
        }],
      })
      const answer = result.answers.find((item) => item.id === questionId)
      const choice = answer?.selected.length === 1 && !answer.custom ? answer.selected[0] : ''
      status = Object.hasOwn(choices, choice) ? choices[choice] : 'deferred'
    } catch (error) {
      status = error?.code === 'ASK_CANCELLED' ? 'deferred' : 'interrupted'
      if (status === 'interrupted') host.logger.warn(error)
    }
    const actor = status === 'interrupted' ? { kind: 'runtime', id: 'concerto' } : { kind: 'user', id: 'local-owner' }
    return runtime.settleCloseoutSkill(teamSessionId, status, actor)
  }

  const openPlanApprovals = new Set()
  const summarizePlanArtifactForPrompt = (obj) => {
    if (!obj) return []
    const lines = []
    if (typeof obj.summary === 'string' && obj.summary.trim()) lines.push(obj.summary.trim())
    const data = obj.data
    if (obj.type === 'checklist' && Array.isArray(data?.items)) {
      for (const item of data.items.slice(0, 6)) {
        const text = item?.title || item?.label || item?.text
        if (typeof text === 'string' && text.trim()) lines.push(`- ${text.trim()}`)
      }
    } else if (obj.type === 'table' && Array.isArray(data?.rows)) {
      for (const row of data.rows.slice(0, 6)) {
        if (Array.isArray(row) && row.length > 0) lines.push(`- ${row.slice(0, 3).map((cell) => String(cell ?? '')).join(' | ')}`)
      }
    } else if (obj.type === 'diagram' && Array.isArray(data?.nodes)) {
      for (const node of data.nodes.slice(0, 6)) {
        const text = node?.label || node?.title || node?.id
        if (typeof text === 'string' && text.trim()) lines.push(`- ${text.trim()}`)
      }
    } else if (obj.type === 'mindmap' && data?.root) {
      const rootLabel = data.root.label || data.root.text || data.root.title
      if (typeof rootLabel === 'string' && rootLabel.trim()) lines.push(`- ${rootLabel.trim()}`)
      for (const child of (Array.isArray(data.root.children) ? data.root.children : []).slice(0, 5)) {
        const text = child?.label || child?.text || child?.title
        if (typeof text === 'string' && text.trim()) lines.push(`  - ${text.trim()}`)
      }
    }
    return lines.slice(0, 7)
  }

  const submitDecision = async (args, teamSessionId, actor, exec, scope) => {
    let activeTeamSessionId = teamSessionId
    let continuedFrom = null
    const hostSessionId = scope?.sessionId ?? commanderHostSessionByRun.get(teamSessionId) ?? null
    if (
      hostSessionId
      && actor?.kind === 'member'
      && actor?.role === 'commander'
      && (args?.action === 'propose_plan' || args?.action === 'create_task')
    ) {
      const currentStatus = runtime.getStatus(activeTeamSessionId)
      if (currentStatus?.goalCompletion?.state === 'completed') {
        const continued = runtime.continueCompletedRun(hostSessionId, {
          decisionId: args?.decisionId,
          carryBlueprintId: args?.action === 'propose_plan' ? args?.payload?.planId : null,
        })
        if (continued?.ok && continued.rotated && continued.binding?.teamSessionId) {
          continuedFrom = activeTeamSessionId
          activeTeamSessionId = continued.binding.teamSessionId
          commanderHostSessionByRun.set(activeTeamSessionId, hostSessionId)
        }
      }
    }
    const priorProposalId = args?.action === 'propose_plan' ? runtime.getStatus(activeTeamSessionId)?.planGate?.proposalId : null
    const out = await runner.submitDecision(args, activeTeamSessionId, actor)
    if (args?.action === 'propose_plan' && out?.ok && !out.replayed && out.result?.status === 'pending'
      && out.result.proposalId !== priorProposalId && scope?.desktopSessionId) {
      const desktopSessionId = scope.desktopSessionId
      const live = sessionManager.get(desktopSessionId)?.session
      const origin = live?.messages?.find((message) => message.role === 'user' && message.turnId === (scope.delegationTurnId || scope.turnId))
      const proposalId = out.result.proposalId
      if (origin && proposalId && sessionManager.updateMessage(desktopSessionId, origin.id, { planProposalId: proposalId }).ok) {
        sessionManager.publish({ type: 'plan.proposal.linked', sessionId: desktopSessionId, messageId: origin.id, proposalId })
      }
    }
    const withContinuation = (res) => (continuedFrom && res?.ok
      ? { ...res, continuedFromRun: continuedFrom, teamSessionId: activeTeamSessionId }
      : res)
    if (args?.action !== 'propose_plan' || !out?.ok || out.replayed || out.result?.status !== 'pending' || !out.result?.proposalId) {
      return withContinuation(out)
    }
    const ask = askUserQuestions
    if (!ask || !exec?.agent) return withContinuation(out)
    const { proposalId, planRef } = out.result
    if (openPlanApprovals.has(proposalId)) return withContinuation({ ...out, confirmationPrompt: 'already_open' })
    openPlanApprovals.add(proposalId)
    const snapshot = runtime.getStatus(activeTeamSessionId)
    const planObj = snapshot?.viewObjects?.find((item) => item.id === planRef?.id && item.version === planRef?.version)
      || snapshot?.viewObjects?.find((item) => item.id === planRef?.id)
    const summaryLines = summarizePlanArtifactForPrompt(planObj)
    const version = planRef?.version ?? args.planVersion ?? 1
    const title = planRef?.title || planRef?.id || '当前计划'
    const detail = [
      `计划：${planRef?.type || 'blueprint'}:${planRef?.id || args.planId}@v${version}`,
      ...summaryLines,
      '如已在对话卡片确认，可直接选择“暂缓”。',
    ].join('\n')
    const approveLabel = `确认开工 v${version}`
    const deferLabel = '暂缓 / 在对话中确认'
    try {
      const response = await ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [{
          id: 'confirm-plan-kickoff',
          question: `是否确认按计划「${title}」(v${version}) 开工？`,
          detail,
          options: [{ label: approveLabel }, { label: deferLabel }],
        }],
      })
      if (disposing || exec.signal?.aborted) {
        return withContinuation({ ...out, result: runtime.getStatus(activeTeamSessionId).planGate ?? out.result, confirmedViaNativePrompt: false })
      }
      const answer = response?.answers?.find((entry) => entry.id === 'confirm-plan-kickoff')
      const pickedApprove = answer?.selected?.length === 1 && answer.selected[0] === approveLabel && !answer.custom
      if (!pickedApprove) {
        return withContinuation({ ...out, result: runtime.getStatus(activeTeamSessionId).planGate ?? out.result, confirmedViaNativePrompt: false })
      }
      const approved = runtime.approvePlan(
        activeTeamSessionId,
        { proposalId, commandId: `native-plan-${proposalId}` },
        { kind: 'user', id: 'local-owner' },
      )
      return withContinuation({
        ...out,
        result: approved.ok ? approved.planGate : (runtime.getStatus(activeTeamSessionId).planGate ?? out.result),
        confirmedViaNativePrompt: Boolean(approved.ok),
      })
    } catch (error) {
      if (error?.code !== 'ASK_CANCELLED') host.logger?.warn?.(error)
      return withContinuation({ ...out, result: runtime.getStatus(activeTeamSessionId).planGate ?? out.result, confirmedViaNativePrompt: false })
    } finally {
      openPlanApprovals.delete(proposalId)
    }
  }

  const openReviewExemptions = new Set()
  const requestReviewExemption = async (input, exec, { teamSessionId }) => {
    const prepared = runtime.prepareReviewExemption(teamSessionId, input)
    if (!prepared.ok || prepared.replayed) return prepared
    const ask = askUserQuestions
    if (!ask || !exec?.agent) return { ok: false, code: 'host_unavailable', detail: 'DSH userQuestions is unavailable' }
    const { request } = prepared
    const key = JSON.stringify([teamSessionId, request.taskId])
    if (openReviewExemptions.has(key)) return { ok: false, code: 'precondition_failed', detail: 'a review exemption confirmation is already open for this task' }
    openReviewExemptions.add(key)
    const questionId = 'confirm-task-review-exemption'
    const approveLabel = '豁免本任务的强制独立审查'
    try {
      let response
      try {
        response = await ask({
          agent: exec.agent, signal: exec.signal,
          questions: [{
            id: questionId,
            question: `是否豁免「${request.title}」的强制独立审查？`,
            detail: [
              `任务 ${request.taskId} · 策略 ${request.policyVersion}`,
              `申请理由：${request.reason}`,
              '仅适用于本任务。首次派发时冻结决定，交付证据仍须核对。',
            ].join('\n'),
            options: [{ label: '保留强制审查' }, { label: approveLabel }],
          }],
        })
      } catch (error) {
        return { ok: false, code: 'precondition_failed', detail: error.message }
      }
      if (disposing || exec.signal?.aborted) return { ok: false, code: 'precondition_failed', detail: 'the confirmation was interrupted' }
      const answer = response.answers.find((entry) => entry.id === questionId)
      const approved = answer?.selected.length === 1 && answer.selected[0] === approveLabel && !answer.custom
      return runtime.settleReviewExemption(teamSessionId, request, approved, { kind: 'user', id: 'local-owner' })
    } finally {
      openReviewExemptions.delete(key)
    }
  }

  const openMemberQuestions = new Set()
  const askMemberQuestionUser = async ({ requestId }, exec, scope) => {
    const { teamSessionId } = scope
    const request = runtime.getStatus(teamSessionId).requests.find((entry) => entry.requestId === requestId && entry.kind === 'question')
    if (!request || request.status !== 'pending') return { ok: false, code: 'precondition_failed', detail: 'member question is no longer pending in this run' }
    if (!askUserQuestions || !exec?.agent || openMemberQuestions.has(requestId)) {
      return { ok: false, code: 'precondition_failed', detail: 'Native question unavailable or already open. The pending question is also available in the task inspector.' }
    }
    openMemberQuestions.add(requestId)
    try {
      const response = await askUserQuestions({
        agent: exec.agent, signal: exec.signal,
        questions: request.payload.questions.map((question) => ({
          id: question.id, question: question.question,
          detail: `${request.taskId} · ${request.memberId}`,
          ...(question.options?.length ? { options: question.options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) })) } : {}),
        })),
      })
      const answers = Object.fromEntries(response.answers.map(({ id, selected, custom }) => [id, {
        answers: [...selected, ...(custom?.trim() ? [custom.trim()] : [])],
      }]))
      return await runner.answer(teamSessionId, { requestId, commandId: `user-question-${requestId}`, answer: { answers } }, { kind: 'user', id: 'local-owner' })
    } catch (error) {
      return { ok: false, code: 'precondition_failed', detail: error.message }
    } finally {
      openMemberQuestions.delete(requestId)
    }
  }

  const memberDutiesRequest = (input, write) => {
    const scope = scopeOf(host.sessions.get(String(input.sessionId ?? '')))
    if (!scope || scope.roleKind !== 'commander') {
      return { ok: false, code: 'unauthorized', detail: '请在指挥者会话中管理成员职责。' }
    }
    return write
      ? runtime.updateMemberDuties(scope.teamSessionId, input, { kind: 'user', id: 'local-owner' })
      : runtime.readMemberDuties(scope.teamSessionId, input.memberId)
  }

  const detectTaskRequiresWrite = (task, input) => {
    if (input?.sandbox === 'workspace-write' || input?.sandbox === 'danger-full-access') return true
    if (input?.sandbox === 'read-only') return false
    const reqCaps = Array.isArray(task?.requiredCapabilities) ? task.requiredCapabilities : []
    if (reqCaps.some((c) => ['write', 'edit', 'shell', 'exec'].includes(String(c).toLowerCase()))) return true
    const text = `${task?.title ?? ''} ${task?.objective ?? ''}`
    return /\b(write|create|edit|modify|fix|implement|patch|delete|run|execute)\b|写入|修改|编辑|创建|新建|修复|实现|运行|执行/i.test(text)
  }

  const validateSkillAndTaskContextInput = (input) => {
    if (input.taskContext !== undefined && typeof input.taskContext !== 'string') {
      return { ok: false, error: { ok: false, code: 'invalid', detail: 'taskContext must be a string' } }
    }
    if (typeof input.taskContext === 'string' && Buffer.byteLength(input.taskContext, 'utf8') > 16 * 1024) {
      return { ok: false, error: { ok: false, code: 'invalid', detail: 'taskContext exceeds 16 KiB limit' } }
    }
    if (input.skillRefs !== undefined && !Array.isArray(input.skillRefs)) {
      return { ok: false, error: { ok: false, code: 'invalid', detail: 'skillRefs must be an array' } }
    }
    return { ok: true }
  }

  function dispatchBlockReason(target, cap, task, input) {
    if (target.source === 'hosted' || target.source === 'web') {
      return `成员 "${target.id}" 是平台托管/网页成员，Phase 1 桌面工作台无法承载，请改用外部桌面端连接器席位`
    }
    if (target.source === 'api') {
      return (typeof target.baseUrl === 'string' && target.baseUrl.trim() && typeof target.model === 'string' && target.model.trim())
        ? null
        : `自定义 API 成员 "${target.id}" 缺少 baseUrl 或 model 配置`
    }
    const mcpWorker = target.workerChannel === 'mcp'
    if (target.source !== 'hosted' && !mcpWorker) {
      return connectorRegistry.get(target.connector) ? null : `外部成员 "${target.id}" 所需连接器 "${target.connector}" 未注册`
    }
    if (cap.coordinatorOnly || cap.profile === 'none') {
      return `成员 "${target.id}" 配置为仅协调（toolProfile: none），不具备任务执行能力，拒绝派发`
    }
    if (['preset_unreloaded', 'preset_stale', 'preset_broken'].includes(cap.verificationStatus)) {
      return `成员 "${target.id}" 预设工具能力未就绪（${cap.verificationStatus}${cap.detail ? `: ${cap.detail}` : ''}），请先在设置 -> Concerto 重新生成并重载`
    }
    if (!cap.fileWrite && detectTaskRequiresWrite(task, input)) {
      return `成员 "${target.id}" 当前仅具备只读权限（toolProfile: readonly），无法执行写入/修改/执行类任务，拒绝静默回退`
    }
    return null
  }

  // 受单实例租约约束的成员：桌面端连接器席位（协议/MCP/本地工作区）。
  // 平台托管、网页与自定义 API 成员不占用本机桌面实例，沿用各自已声明的并发规则。
  const ensureSeatLease = createSeatLeaseGuard(agentLease)

  function commanderHandoff(task) {
    if (!task || !['running', 'review'].includes(task.state)) return {}
    return {
      accepted: true,
      nextAction: 'end_turn',
      doNotPoll: true,
      runtimeOwnsProgress: true,
      autoReview: task.requiresReview !== false,
      wakeOn: ['execution.settled', 'review.started', 'review.settled', 'decision.required'],
      handoff: 'Dispatch accepted. Runtime owns progress and will update the original message and project panel. End this assistant turn now; do not call get_task, sleep, or dispatch_review while the worker is running. Runtime will start a new turn only when a decision is required.',
    }
  }

  function dispatchResponse(result, teamSessionId = null) {
    // Recording the blockage succeeded; the requested dispatch still failed.
    const normalized = result.ok && result.state === 'blocked'
      ? { ...result, ok: false, code: 'capability_mismatch', detail: result.blockedReason }
      : result
    if (!normalized?.ok || !normalized.taskId || !teamSessionId) return normalized
    const task = runtime.getTask({ taskId: normalized.taskId }, teamSessionId)?.task ?? null
    return { ...normalized, ...commanderHandoff(task) }
  }

  const tasks = {
    async dispatch(input, caller = { kind: 'http_api', actorId: 'local-owner' }) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      const { scope, metadata } = owned
      const members = metadata.members
      if (input.member && input.memberId && input.member !== input.memberId) return { ok: false, code: 'invalid', detail: 'member and memberId conflict' }
      for (const field of ['memberId', 'member']) if (input[field] !== undefined && (typeof input[field] !== 'string' || !input[field].trim())) return { ok: false, code: 'invalid', detail: `${field} must be a non-empty string` }
      const extraValid = validateSkillAndTaskContextInput(input)
      if (!extraValid.ok) return extraValid.error
      const wantedMember = input.memberId ?? input.member ?? ''
      const target = wantedMember ? members.find((m) => m.id === wantedMember)
        : members.find((m) => m.roleKind === 'worker' && (!input.connector || m.connector === input.connector))
      if (!target) return { ok: false, code: 'invalid', detail: 'member is not in the frozen team configuration' }
      if (target.roleKind !== 'worker') return { ok: false, code: 'unsupported', detail: 'use dispatch_review to dispatch a reviewer member' }
      if (input.connector && target.connector !== input.connector) return { ok: false, code: 'invalid', detail: 'connector does not match member' }

      const worktreeMode = input.worktreeMode ?? (metadata.onDemandCollaboration ? 'worktree' : 'auto')
      if (!['auto', 'worktree', 'isolated_clean', 'shared'].includes(worktreeMode)) {
        return { ok: false, code: 'invalid', detail: 'worktreeMode must be auto | worktree | isolated_clean | shared' }
      }

      const foundTask = runtime.getTask({ taskId: input.taskId }, scope.teamSessionId)
      if (!foundTask.ok) return foundTask

      // 同一派发命令的重放必须在创建 Worktree 之前命中已有 Execution，
      // 否则第二次会生成新的临时 Worktree/预绑定 executionId，既浪费目录，
      // 也会让幂等哈希因路径变化而变成 idempotency_conflict。
      const replaySnapshot = runtime.getStatus(scope.teamSessionId)
      const replayedExecution = input.commandId
        ? (replaySnapshot.executions ?? []).find((execution) =>
            execution.taskId === input.taskId && execution.commandId === input.commandId && execution.memberId === target.id)
        : null
      if (replayedExecution) {
        return dispatchResponse({
          ok: true,
          replayed: true,
          taskId: replayedExecution.taskId,
          executionId: replayedExecution.executionId,
          state: replayedExecution.state,
          ...(replayedExecution.worktree ? { worktree: replayedExecution.worktree } : {}),
        }, scope.teamSessionId)
      }

      const liveCmdCwd = resolveSessionCwd(host.sessions.get(scope.sessionId))
      const resolvedCwd = (typeof input.cwd === 'string' && input.cwd.trim() !== '')
        ? input.cwd.trim()
        : (foundTask.task.retryCwd || metadata.cwd || liveCmdCwd || defaultCwd)
      const requestedWriteScope = resolvedCwd
        ? (process.platform === 'win32' ? resolve(resolvedCwd).toLowerCase() : resolve(resolvedCwd))
        : null

      const defaultExternalSandbox = target.roleKind === 'worker' && detectTaskRequiresWrite(foundTask.task, input)
        ? 'workspace-write'
        : 'read-only'
      const resolvedSandbox = target.source === 'hosted'
        ? (input.sandbox ?? 'read-only')
        : (input.sandbox ?? defaultExternalSandbox)
      const requestedSandbox = input.sandbox ?? (target.source === 'hosted' ? 'host-controlled' : resolvedSandbox)

      const replayPrecheck = input.commandId
        ? runtime.replayCommand(scope.teamSessionId, input.commandId, {
            type: 'dispatch',
            taskId: input.taskId,
            memberId: target.id,
            connectorId: target.source === 'hosted' ? `hosted:${target.id}` : target.connector,
            sandbox: requestedSandbox,
            approvals: input.approvals ?? 'ask',
            writeScope: requestedWriteScope,
            ...(input.worktreeMode !== undefined ? { worktreeMode: input.worktreeMode } : {}),
            taskContext: typeof input.taskContext === 'string' && input.taskContext.trim() !== '' ? input.taskContext.trim() : null,
            requestedSkillRefs: input.skillRefs ?? null,
          })
        : null
      if (replayPrecheck) return dispatchResponse(replayPrecheck, scope.teamSessionId)

      const snapshot = runtime.getStatus(scope.teamSessionId)
      const cap = inspectMemberCapabilitySync(scope.teamId, target, snapshot)
      const blockedReason = dispatchBlockReason(target, cap, foundTask.task, input)
      const access = dispatchAccessOf(scope, target.id, target.roleKind)
      if (!access.ok) return access
      const seatScope = seatLeaseScopeOf(scope)
      const seatLease = seatScope ? ensureSeatLease({ scope: seatScope, target, taskId: input.taskId ?? null }) : { ok: true, legacy: true }
      if (!seatLease.ok) return dispatchResponse(seatLease, scope.teamSessionId)
      const skillSplit = blockedReason ? { ok: true, runtimeRefs: input.skillRefs, deliveries: [] } : splitGlobalSkillRefs(input.skillRefs, access)
      if (!skillSplit.ok) return skillSplit
      const skillResolved = blockedReason ? null : runtime.resolveSkillRefsForDispatch(scope.teamSessionId, skillSplit.runtimeRefs, {
        roleKind: target.roleKind, capabilities: cap,
      })
      if (skillResolved && !skillResolved.ok) return skillResolved
      const skillDeliveries = [...(skillSplit.deliveries ?? []), ...(skillResolved?.deliveries ?? [])]

      let effectiveCwd = resolvedCwd
      let preboundExecutionId
      let worktree = null
      let worktreeFallback = null

      if (!blockedReason) {
        const usingQuarantinedRetry = Boolean(!input.cwd && foundTask.task.retryCwd &&
          snapshot.executions?.some((e) => e.state === 'unknown' && e.quarantined))
        if (usingQuarantinedRetry) {
          worktree = foundTask.task.retryWorktree ? structuredClone(foundTask.task.retryWorktree) : null
        } else {
          const isWriteExecution = target.source === 'hosted'
            ? (cap.fileWrite && input.sandbox !== 'read-only' && detectTaskRequiresWrite(foundTask.task, input))
            : (['workspace-write', 'danger-full-access'].includes(resolvedSandbox) ||
              (resolvedSandbox !== 'read-only' && detectTaskRequiresWrite(foundTask.task, input)))
          if (worktreeMode === 'shared') {
            const gitInfo = resolvedCwd ? inspectGitWorkspace(resolvedCwd) : null
            if (gitInfo?.isGit) {
              worktreeFallback = {
                reason: 'explicit_shared',
                detail: '使用共享目录顺序执行（未创建独立 Worktree）',
                repositoryRoot: gitInfo.repositoryRoot,
              }
            }
          } else if (isWriteExecution || worktreeMode === 'worktree' || worktreeMode === 'isolated_clean') {
            const ready = runtime.checkDispatchReady(scope.teamSessionId, input.taskId, {
              memberId: target.id,
              connectorId: target.source === 'hosted' ? `hosted:${target.id}` : target.connector,
              sandbox: target.source === 'hosted' ? 'host-controlled' : resolvedSandbox,
              requestedSandbox,
              approvals: input.approvals ?? 'ask',
              writeScope: requestedWriteScope,
            }, { checkWriteScope: false, isolatedWorktree: true })
            if (!ready.ok) return ready
            const gitInfo = inspectGitWorkspace(resolvedCwd)
            if (!gitInfo.isGit || !gitInfo.available) {
              if (worktreeMode === 'worktree') {
                return { ok: false, code: 'precondition_failed', detail: gitInfo.detail || 'target directory is not an available Git repository' }
              }
              worktreeFallback = {
                reason: gitInfo.reason || 'not_git_repository',
                detail: gitInfo.detail || '',
                ...(gitInfo.repositoryRoot ? { repositoryRoot: gitInfo.repositoryRoot } : {}),
              }
            } else if (gitInfo.dirty && worktreeMode !== 'isolated_clean') {
              const warned = runtime.recordWorktreeDirtyWarning(scope.teamSessionId, input.taskId, gitInfo, {
                kind: caller?.kind || 'http_api',
                id: caller?.actorId || scope.memberId || 'local-owner',
              })
              if (!warned.ok) return warned
              return {
                ok: false,
                code: 'worktree_dirty',
                detail: warned.worktreeWarning.detail,
                worktreeWarning: warned.worktreeWarning,
              }
            } else {
              preboundExecutionId = `exec-${randomUUID()}`
              // 依赖链叠分支（Stacked Worktree）：若上游依赖任务在同一仓库的 Worktree 有已提交改动，则直接基于上游 headCommit 拉出新 Worktree
              let stackedParent = null
              const depIds = Array.isArray(foundTask.task.dependsOn) ? foundTask.task.dependsOn : []
              for (let i = depIds.length - 1; i >= 0; i -= 1) {
                const depTask = (snapshot.tasks ?? []).find((t) => t.taskId === depIds[i])
                const depWt = depTask?.worktree
                if (depTask?.state === 'completed' && depWt?.repositoryRoot) {
                  const sameRepo = (process.platform === 'win32'
                    ? depWt.repositoryRoot.toLowerCase() === gitInfo.repositoryRoot.toLowerCase()
                    : depWt.repositoryRoot === gitInfo.repositoryRoot)
                  if (!sameRepo) continue
                  const liveDepWt = depWt.path && existsSync(depWt.path) ? inspectGitWorktreeDelivery(depWt) : depWt
                  const depHead = liveDepWt?.headCommit || depWt.headCommit || ''
                  if (depHead && depHead !== depWt.baseCommit && depHead !== gitInfo.baseCommit) {
                    stackedParent = { taskId: depTask.taskId, branch: liveDepWt?.branch || depWt.branch || null, headCommit: depHead }
                    break
                  }
                }
              }
              const hostWorktrees = safeGet('worktrees')
              const wt = hostWorktrees?.concertoVerified === true
                ? await createGitWorktreeWithHost({
                    repositoryRoot: gitInfo.repositoryRoot,
                    baseCommit: gitInfo.baseCommit,
                    ...(stackedParent ? { baseRef: stackedParent.headCommit, stackedFromTaskId: stackedParent.taskId, stackedFromBranch: stackedParent.branch } : {}),
                    taskId: input.taskId,
                    executionId: preboundExecutionId,
                    hostWorktrees,
                  })
                : createGitWorktree({
                    repositoryRoot: gitInfo.repositoryRoot,
                    baseCommit: gitInfo.baseCommit,
                    ...(stackedParent ? { baseRef: stackedParent.headCommit, stackedFromTaskId: stackedParent.taskId, stackedFromBranch: stackedParent.branch } : {}),
                    taskId: input.taskId,
                    executionId: preboundExecutionId,
                  })
              if (wt.ok && (!requestedWriteScope || !scopesOverlap(requestedWriteScope, wt.worktree.path))) {
                effectiveCwd = wt.worktree.path
                worktree = {
                  ...wt.worktree,
                  ...(gitInfo.dirty ? { dirtySourceSkipped: true } : {}),
                }
              } else {
                if (wt.ok) removeGitWorktree(wt.worktree)
                if (worktreeMode === 'worktree') {
                  return { ok: false, code: 'precondition_failed', detail: wt.ok ? 'worktree overlaps locked workspace' : (wt.detail || 'git worktree creation failed') }
                }
                worktreeFallback = {
                  reason: wt.ok ? 'worktree_overlaps_workspace' : (wt.reason || 'worktree_create_failed'),
                  detail: wt.ok ? 'temporary worktree overlaps source workspace' : (wt.detail || ''),
                  repositoryRoot: gitInfo.repositoryRoot,
                }
              }
            }
          } else {
            worktreeFallback = {
              reason: 'read_only_task',
              detail: '只读任务共享工作目录，不创建写入 Worktree',
            }
          }
        }
      }

      const dispatchBinding = {
        ...(preboundExecutionId ? { executionId: preboundExecutionId } : {}),
        memberId: target.id,
        roleKind: target.roleKind,
        identity: { roleId: target.roleId ?? target.roleKind, source: target.source, toolProfile: cap.profile },
        memberCapabilities: cap,
        commandId: input.commandId,
        cwd: effectiveCwd,
        requestedWriteScope,
        ...(input.worktreeMode !== undefined ? { worktreeMode: input.worktreeMode } : {}),
        ...(worktree ? { worktree } : {}),
        ...(worktreeFallback ? { worktreeFallback } : {}),
        sandbox: resolvedSandbox,
        requestedSandbox,
        approvals: input.approvals ?? 'ask',
        ...(target.workerChannel === 'mcp' ? { workerChannel: 'mcp' } : {}),
        ...(blockedReason ? { dispatchBlockReason: blockedReason } : {}),
        ...(input.skillRefs !== undefined ? { requestedSkillRefs: input.skillRefs } : {}),
        ...(skillDeliveries.length > 0 ? { skillDeliveries } : {}),
        ...(typeof input.taskContext === 'string' && input.taskContext.trim() !== '' ? { taskContext: input.taskContext.trim() } : {}),
        dispatchedBy: {
          kind: caller?.kind || 'http_api',
          actorId: caller?.actorId || scope.memberId || 'local-owner',
          ...(caller?.callId ? { callId: caller.callId } : {}),
        },
        connectorId: target.source === 'hosted'
          ? `hosted:${target.id}`
          : (target.source === 'api' ? `api:${target.id}` : target.connector),
        ...(target.source === 'hosted'
          ? { hosted: { agentPreset: `${scope.teamId}--${target.id}`, memberId: target.id } }
          : (target.source === 'api'
            ? { apiMember: { baseUrl: target.baseUrl, apiKey: store.resolveApiKey(scope.teamId, target), model: target.model } }
            : { connector: target.connector })),
      }
      // 应用内 MCP 工作端没有可 spawn 的连接器进程：建立受管 Execution 后，
      // 由成员 /concerto/mcp 领取同一任务和 Worktree，执行生命周期仍归 Runtime。
      const out = target.workerChannel === 'mcp'
        ? runtime.startExecution(scope.teamSessionId, input.taskId, dispatchBinding)
        : runner.dispatch({ scope: scope.teamSessionId, taskId: input.taskId, ...dispatchBinding })
      if (worktree && (!out?.ok || !out?.executionId)) {
        removeGitWorktree(worktree)
      }
      return dispatchResponse(out, scope.teamSessionId)
    },
    async dispatchReview(input, caller = { kind: 'http_api', actorId: 'local-owner' }, automatic = null) {
      const owned = automatic ?? ownedRun(input)
      if (!automatic && !owned.ok) return owned
      const { scope, metadata } = owned
      const members = metadata.members
      for (const field of ['memberId', 'member']) if (input[field] !== undefined && (typeof input[field] !== 'string' || !input[field].trim())) return { ok: false, code: 'invalid', detail: `${field} must be a non-empty string` }
      const extraValid = validateSkillAndTaskContextInput(input)
      if (!extraValid.ok) return extraValid.error
      const snapshot = runtime.getStatus(scope.teamSessionId)
      const capabilitiesFor = (member) => inspectMemberCapabilitySync(scope.teamId, member, snapshot, 'reviewer')
      let autoTarget
      if (automatic) {
        const candidates = members.filter((member) => member.roleKind === 'reviewer' && member.id !== automatic.pending.memberId
          && (!automatic.pending.reviewerId || member.id === automatic.pending.reviewerId))
          .filter((member) => {
            if (member.source !== 'hosted') return connectorRegistry.get(member.connector)?.capabilities.dynamicTools === true
            const cap = capabilitiesFor(member)
            return cap.profile === 'readonly' && cap.fileRead && !cap.fileWrite &&
              cap.actualTools.includes('read') && !cap.actualTools.some((tool) => ['write', 'edit', 'apply_patch', 'pwsh', 'bash'].includes(tool)) &&
              !['preset_unreloaded', 'preset_stale', 'preset_broken'].includes(cap.verificationStatus)
          })
        if (candidates.length !== 1) return { ok: false, code: 'capability_mismatch', detail: candidates.length
          ? '有多位可用的独立审查成员，请由指挥者选择。' : '没有可自动派发的只读独立审查成员，请检查团队配置。' }
        autoTarget = candidates[0]
      }
      const wantedMember = input.memberId ?? input.member ?? ''
      const target = autoTarget ?? (wantedMember
        ? members.find((m) => m.id === wantedMember)
        : members.find((m) => m.roleKind === 'reviewer'))
      if (!target) return { ok: false, code: 'invalid', detail: 'reviewer member is not in the frozen team configuration' }
      if (target.roleKind !== 'reviewer') return { ok: false, code: 'invalid', detail: `member "${target.id}" is ${target.roleKind}, not reviewer` }

      const foundTask = runtime.getTask({ taskId: input.taskId }, scope.teamSessionId)
      if (!foundTask.ok) return foundTask

      const cap = capabilitiesFor(target)
      if (target.source === 'hosted') {
        if (cap.coordinatorOnly || cap.profile === 'none') {
          return { ok: false, code: 'capability_mismatch', detail: `审查成员 "${target.id}" 配置为仅协调（toolProfile: none），无法读取工作区证据` }
        }
        if (['preset_unreloaded', 'preset_stale', 'preset_broken'].includes(cap.verificationStatus)) {
          return { ok: false, code: 'capability_mismatch', detail: `审查成员 "${target.id}" 预设未就绪（${cap.verificationStatus}），请先在设置 -> Concerto 重新生成并重载` }
        }
      } else if (target.source === 'api') {
        if (!target.baseUrl || !target.model) {
          return { ok: false, code: 'capability_mismatch', detail: `自定义 API 审查成员 "${target.id}" 缺少 baseUrl 或 model` }
        }
      } else if (!connectorRegistry.get(target.connector)) {
        return { ok: false, code: 'capability_mismatch', detail: `外部审查成员 "${target.id}" 所需连接器 "${target.connector}" 未注册` }
      }

      const access = dispatchAccessOf(scope, target.id, 'reviewer')
      if (!access.ok) return access
      const seatScope = seatLeaseScopeOf(scope)
      const seatLease = seatScope ? ensureSeatLease({ scope: seatScope, target, taskId: foundTask.task.taskId }) : { ok: true, legacy: true }
      if (!seatLease.ok) return seatLease
      const skillSplit = splitGlobalSkillRefs(input.skillRefs, access)
      if (!skillSplit.ok) return skillSplit
      const skillResolved = runtime.resolveSkillRefsForDispatch(scope.teamSessionId, skillSplit.runtimeRefs, {
        roleKind: 'reviewer',
        capabilities: cap,
      })
      if (!skillResolved.ok) return skillResolved
      const skillDeliveries = [...(skillSplit.deliveries ?? []), ...(skillResolved.deliveries ?? [])]

      const liveCmdCwd = resolveSessionCwd(host.sessions.get(scope.sessionId))
      const targetExecId = automatic?.pending.executionId ?? foundTask.task.executionId ?? null
      const targetWorkerExec = targetExecId
        ? (snapshot.executions ?? []).find((e) => e.executionId === targetExecId)
        : null
      const resolvedCwd = foundTask.task.retryCwd || automatic?.pending.cwd || targetWorkerExec?.worktree?.path || targetWorkerExec?.writeScope || metadata.cwd || liveCmdCwd || defaultCwd
      const reviewWorktree = foundTask.task.retryCwd
        ? (foundTask.task.retryWorktree ?? targetWorkerExec?.worktree ?? null)
        : (targetWorkerExec?.worktree ?? foundTask.task.worktree ?? null)
      const reviewFallback = targetWorkerExec?.worktreeFallback ?? foundTask.task.worktreeFallback ?? null

      return runner.dispatchReview({
        scope: scope.teamSessionId,
        taskId: input.taskId,
        memberId: target.id,
        identity: { roleId: target.roleId ?? 'reviewer', source: target.source, toolProfile: cap.profile },
        memberCapabilities: cap,
        commandId: input.commandId,
        ...(automatic ? { targetExecutionId: automatic.pending.executionId, targetResultId: automatic.pending.resultId } : {}),
        cwd: resolvedCwd,
        ...(reviewWorktree ? { worktree: reviewWorktree } : {}),
        ...(reviewFallback ? { worktreeFallback: reviewFallback } : {}),
        approvals: resolveReviewApprovals(input, automatic),
        ...(input.skillRefs !== undefined ? { requestedSkillRefs: input.skillRefs } : {}),
        ...(skillDeliveries.length > 0 ? { skillDeliveries } : {}),
        ...(typeof input.taskContext === 'string' && input.taskContext.trim() !== '' ? { taskContext: input.taskContext.trim() } : {}),
        dispatchedBy: {
          kind: caller?.kind || 'http_api',
          actorId: caller?.actorId || scope.memberId || 'local-owner',
          ...(caller?.callId ? { callId: caller.callId } : {}),
        },
        ...(target.source === 'hosted'
          ? { hosted: { agentPreset: `${scope.teamId}--${target.id}`, memberId: target.id } }
          : (target.source === 'api'
            ? { apiMember: { baseUrl: target.baseUrl, apiKey: store.resolveApiKey(scope.teamId, target), model: target.model } }
            : { connector: target.connector })),
      })
    },
    cancel(input = {}) {
      // 原消息卡/项目面板的取消入口不带 commandId；这里生成一个与任务绑定的稳定 ID，
      // 重复点击仍由 Runtime 的 cancelRequest 幂等吸收，而不是报 commandId required。
      const commandId = typeof input.commandId === 'string' && input.commandId
        ? input.commandId
        : `cancel-${String(input.taskId ?? 'task')}`
      const payload = { ...input, commandId }
      const owned = ownedRun(payload)
      if (!owned.ok) return owned
      if (payload.executionId !== undefined && (typeof payload.executionId !== 'string' || !payload.executionId.trim())) return { ok: false, code: 'invalid', detail: 'executionId must be a non-empty string' }
      return runner.cancel(owned.scope.teamSessionId, payload.taskId, { kind: 'user', id: 'local-owner' }, payload)
    },
    async unblock(input) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      const { teamSessionId, sessionId } = owned.scope
      const out = runtime.unblockTask(teamSessionId, input, { kind: 'user', id: 'local-owner' })
      if (!out.ok || out.replayed) return out
      // 解除阻塞是单次明确意图：不排队、立刻接力或唤醒指挥者，否则用户会以为点了没反应。
      const snapshot = runtime.getStatus(teamSessionId)
      const decision = resolveUiWakeTarget({
        action: 'unblock',
        paused: snapshot?.paused === true,
        goalCompletion: Boolean(snapshot?.goalCompletion),
        disposing,
      })
      if (decision === 'none') return { ...out, agentWake: 'none' }
      if (decision === 'skipped_paused') return { ...out, agentWake: 'skipped_paused' }
      const cascaded = await triggerAutoCascade(teamSessionId, sessionId)
      if (cascaded.length > 0) return { ...out, agentWake: 'cascaded', cascaded }
      const task = (snapshot.tasks ?? []).find((item) => item.taskId === input?.taskId)
      const woke = await wakeCommanderWithActions(teamSessionId, [{
        teamSessionId,
        type: 'unblock',
        taskId: task?.taskId || input?.taskId || '',
        taskTitle: task?.title || '',
        summary: `任务 ${task?.taskId || input?.taskId || ''} 已由用户解除阻塞${input?.reason ? `（${input.reason}）` : ''}`,
        detail: task?.blockedReason ? `原阻塞原因：${task.blockedReason}` : '',
      }], { sessionId, reason: 'unblock' })
      return { ...out, agentWake: woke ? 'woke_commander' : 'none' }
    },
    /**
     * 双通道「随时插话」：能直达就直达，能续跑就续跑，做不到就诚实转交指挥者。
     * 所有送达结论都来自真实 controller.prompt 接受或 afterTurn 的 accepted()，
     * 绝不在没有通道时伪造 delivered。
     */
    async steer(input) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || `steer-${randomUUID()}` })
      if (!owned.ok) return owned
      const { teamSessionId, sessionId } = owned.scope
      const text = typeof input?.text === 'string' ? input.text.trim() : ''
      if (!text) return { ok: false, code: 'invalid', detail: '插话内容不能为空。' }
      const requestedTaskId = typeof input?.taskId === 'string' ? input.taskId.trim() : ''
      const requestedExecutionId = typeof input?.executionId === 'string' ? input.executionId.trim() : ''
      const snapshot = runtime.getStatus(teamSessionId)
      const ACTIVE = ['running', 'waiting_input', 'waiting_approval']
      const requestedExec = requestedExecutionId
        ? (snapshot.executions ?? []).find((item) => item.executionId === requestedExecutionId) || null
        : null
      const taskId = requestedTaskId || requestedExec?.taskId || ''
      if (!taskId) return { ok: false, code: 'invalid', detail: 'taskId 或 executionId 必填。' }
      const task = (snapshot.tasks ?? []).find((item) => item.taskId === taskId)
      if (!task) return { ok: false, code: 'not_found', detail: `task ${taskId} not found` }
      if (['completed', 'cancelled'].includes(task.state)) {
        return { ok: false, code: 'precondition_failed', detail: '此任务已结束，无法再中途插话。' }
      }
      const exec = requestedExec && ACTIVE.includes(requestedExec.state) && requestedExec.taskId === taskId
        ? requestedExec
        : [...(snapshot.executions ?? [])].reverse().find((item) => item.taskId === taskId && ACTIVE.includes(item.state)) || null
      const hostSessionId = exec ? executionHostSessionById.get(exec.executionId) || '' : ''
      // Hosted 执行只走宿主通道：宿主拒绝 steer 与 queue 时必须诚实转交指挥者，
      // 不能落到 runner 的 next-turn 队列（hosted wrapper 无 afterTurn，会假造送达）。
      const canQueue = Boolean(exec && !hostSessionId && runner.canQueueSteer(exec.executionId))
      const intended = hostSessionId ? 'steered_hosted' : (canQueue ? 'queued_next_turn' : 'fallback_commander')
      const memberId = exec?.memberId || task.memberId || (typeof input?.memberId === 'string' ? input.memberId.trim() : '') || null
      // 先落事实（受 commandId 幂等保护）：重试同一 commandId 不会二次注入成员会话。
      const recorded = runtime.recordTaskSteer(teamSessionId, {
        taskId,
        executionId: exec?.executionId ?? null,
        memberId,
        text,
        delivery: intended,
        commandId: input?.commandId,
      }, { kind: 'user', id: 'local-owner' })
      if (!recorded.ok || recorded.replayed) return recorded
      const steer = recorded.steer
      const controller = safeGet('sessionController')
      const steerPrompt = [
        `[Concerto 用户中途插话] 用户在任务 ${taskId}${task.title ? `「${task.title}」` : ''} 执行过程中补充了以下纠偏，请结合它继续当前任务，不要重头重做：`,
        text,
      ].join('\n')

      // 路径 1：Hosted 活跃成员 → 直注该 Worker 会话，注入被拒则降级投递队列。
      if (hostSessionId && typeof controller?.prompt === 'function' && host.sessions?.get?.(hostSessionId)) {
        let usedMode = ''
        try {
          const ack = await controller.prompt({
            requestId: `req-steer-${steer.steerId}`,
            sessionId: hostSessionId,
            mode: 'steer',
            content: [{ type: 'text', text: steerPrompt }],
          }, new AbortController().signal)
          if (ack?.accepted !== false) usedMode = 'steer'
        } catch (error) {
          host.logger?.warn?.(error)
        }
        if (!usedMode) {
          try {
            const ack = await controller.prompt({
              requestId: `req-steer-queue-${steer.steerId}`,
              sessionId: hostSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: steerPrompt }],
            }, new AbortController().signal)
            if (ack?.accepted !== false) usedMode = 'queue'
          } catch (error) {
            host.logger?.warn?.(error)
          }
        }
        if (usedMode) {
          const delivery = usedMode === 'steer' ? 'steered_hosted' : 'queued_hosted'
          const marked = runtime.markSteerDelivered(teamSessionId, taskId, steer.steerId, delivery)
          return {
            ok: true,
            steer: marked.ok ? marked.steer : steer,
            delivery,
            mode: usedMode,
            executionId: exec?.executionId ?? null,
            memberId,
          }
        }
      }

      // 路径 2：支持 next-turn 续跑的外部成员 → 排队，由真实 afterTurn 接受后才标记送达。
      if (canQueue && exec) {
        const queued = runner.queueSteer(teamSessionId, {
          taskId,
          executionId: exec.executionId,
          steerId: steer.steerId,
          text,
        })
        if (queued.ok) {
          return { ok: true, steer, delivery: 'queued_next_turn', mode: 'queued_next_turn', executionId: exec.executionId, memberId }
        }
      }

      // 路径 3：无活跃执行 / API 成员 / 不支持中途注入 → 如实转交指挥者跟进，不静默丢弃。
      const notice = [
        `[Concerto 成员插话转交] 用户在任务 ${taskId}${task.title ? `「${task.title}」` : ''} 执行期间插话，`,
        exec ? '但该成员当前后端不支持中途注入（无下一步续跑通道）。' : '但当前没有活跃执行记录。',
        '请调用 get_team_status 核对状态后，把以下纠偏通过合适通道（下一轮续跑、重新派发或等待成员结束）传达给成员：',
        text,
      ].join('\n')
      let commanderQueued = false
      if (!disposing && typeof controller?.prompt === 'function' && sessionId && host.sessions?.get?.(sessionId)) {
        recordUiWakeHint(teamSessionId, '收到成员插话，已转交指挥者跟进')
        try {
          await controller.prompt({
            requestId: `req-steer-fallback-${steer.steerId}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: notice }],
          }, new AbortController().signal)
          commanderQueued = true
        } catch (error) {
          host.logger?.warn?.(error)
        }
      }
      if (commanderQueued) {
        const marked = runtime.markSteerDelivered(teamSessionId, taskId, steer.steerId, 'fallback_commander')
        return {
          ok: true,
          steer: marked.ok ? marked.steer : steer,
          delivery: 'fallback_commander',
          commanderQueued: true,
          executionId: exec?.executionId ?? null,
          memberId,
        }
      }
      return {
        ok: true,
        steer,
        delivery: 'fallback_commander',
        commanderQueued: false,
        executionId: exec?.executionId ?? null,
        memberId,
        detail: '指挥者会话当前不可用；插话已记录在任务事实上，待指挥者恢复后跟进。',
      }
    },
    async dispatchBatch(input, caller = { kind: 'http_api', actorId: 'local-owner' }) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || `batch-disp-${randomUUID()}` })
      if (!owned.ok) return owned
      const list = Array.isArray(input?.dispatches) ? input.dispatches : []
      if (list.length === 0 || list.length > 8) {
        return { ok: false, code: 'invalid', detail: 'dispatches must contain 1 to 8 items' }
      }
      const results = await Promise.all(list.map(async (item) => {
        const out = await tasks.dispatch({
          sessionId: owned.scope.sessionId,
          ...item,
        }, caller)
        return { taskId: item?.taskId ?? null, memberId: item?.memberId ?? out?.memberId ?? null, ...out }
      }))
      const dispatchedCount = results.filter((r) => r?.ok).length
      return {
        ok: dispatchedCount > 0,
        dispatchedCount,
        failedCount: results.length - dispatchedCount,
        ...(dispatchedCount > 0 ? {
          accepted: true,
          nextAction: 'end_turn',
          doNotPoll: true,
          runtimeOwnsProgress: true,
          handoff: 'All accepted dispatches are owned by Runtime. End this assistant turn now; do not poll get_task or sleep. Runtime will update the original message/project panel and start review when workers settle.',
        } : {}),
        results,
      }
    },
    async failover(input) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || `failover-${randomUUID()}` })
      if (!owned.ok) return owned
      const { scope } = owned
      const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : ''
      const targetMemberId = typeof input?.memberId === 'string' ? input.memberId.trim() : ''
      if (!taskId || !targetMemberId) {
        return { ok: false, code: 'invalid', detail: 'taskId and memberId are required' }
      }
      const found = runtime.getTask({ taskId }, scope.teamSessionId)
      if (!found.ok) return found
      let task = found.task
      if (task.state === 'blocked') {
        const unblocked = runtime.unblockTask(scope.teamSessionId, {
          taskId,
          expectedUpdatedAt: task.updatedAt,
          reason: `跨成员换人接力修复 → ${targetMemberId}`,
          commandId: `failover-unblock-${input?.commandId || Date.now()}`,
        }, { kind: 'user', id: 'local-owner' })
        if (!unblocked.ok) return unblocked
        task = runtime.getTask({ taskId }, scope.teamSessionId).task ?? task
      }
      if (task.state !== 'pending') {
        return { ok: false, code: 'precondition_failed', detail: `仅可对 pending 或 blocked 任务发起换人接力（当前：${task.state}）` }
      }

      const handoffLines = [
        '[跨成员交接上下文 / Failover Handoff]',
        `你正在接手上一位成员（${task.memberId || '前任成员'}，已尝试 ${task.attempt || 0} 次）未通过验收或受阻的任务，请避免重复犯错并直接修复交付。`,
      ]
      if (task.blockedReason) handoffLines.push(`- 阻塞原因：${task.blockedReason}`)
      if (task.review?.verdict === 'fail' && task.review.reason) {
        handoffLines.push(`- 上次审查未通过原因：${task.review.reason}`)
      }
      if (task.lastVerification && task.lastVerification.ok === false) {
        handoffLines.push(`- 验证门禁失败：\`${task.lastVerification.command}\` (exit ${task.lastVerification.exitCode})`)
        if (task.lastVerification.output) {
          handoffLines.push(`- 验证报错日志片段：\n\`\`\`\n${String(task.lastVerification.output).slice(-1500)}\n\`\`\``)
        }
      }
      if (task.worktree?.path) {
        const diffInfo = inspectGitWorktreeDiff(task.worktree, { maxChars: 3500 })
        if (diffInfo?.ok) {
          handoffLines.push(`- 上次尝试 Worktree 分支：${task.worktree.branch || '(detached)'}`)
          if (diffInfo.stat) handoffLines.push(`- 上次改动概览：\n${diffInfo.stat}`)
          if (diffInfo.diff) handoffLines.push(`- 上次改动 Diff 摘录：\n\`\`\`diff\n${diffInfo.diff}\n\`\`\``)
        }
      }
      if (typeof input?.note === 'string' && input.note.trim()) {
        handoffLines.push(`- 用户补充说明：${input.note.trim().slice(0, 600)}`)
      }
      const handoffContext = handoffLines.join('\n').slice(0, 14000)

      return await tasks.dispatch({
        sessionId: scope.sessionId,
        taskId,
        memberId: targetMemberId,
        commandId: input?.commandId || `failover-disp-${taskId}-${Date.now()}`,
        taskContext: handoffContext,
        ...(input?.worktreeMode ? { worktreeMode: input.worktreeMode } : {}),
      }, { kind: 'ui_failover', actorId: 'local-owner' })
    },
    review(input) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      const scope = owned.scope.teamSessionId
      const access = runtime.authorizeTask(scope, input, owned.scope, 'submit_review')
      if (!access.ok) return access
      if (input.verdict === 'fail' && (typeof input.reason !== 'string' || !input.reason.trim())) {
        return { ok: false, code: 'invalid', detail: 'review fail reason required' }
      }
      const reason = typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : (input.verdict === 'pass' ? '用户确认验收通过' : '')
      const out = runtime.submitReview({ ...input, reason }, scope, { kind: 'user', id: 'local-owner' })
      if (out.ok && !out.replayed) {
        const snapshot = runtime.getStatus(scope)
        const sessionId = owned.scope.sessionId
        const controller = safeGet('sessionController')
        const canWake = !disposing && snapshot && !snapshot.goalCompletion && !snapshot.paused
          && sessionId && host.sessions?.get?.(sessionId) && typeof controller?.prompt === 'function'
        if (canWake) {
          const wakeKey = `${scope}:user-review:${input.commandId || out.reviewId || input.taskId}`
          if (!settledCommanderWakes.has(wakeKey)) {
            settledCommanderWakes.add(wakeKey)
            const reviewText = `[Concerto 用户验收结论] 任务 ${input.taskId} 已由用户提交验收结论（verdict=${input.verdict}，taskState=${out.state}）。请调用 get_team_status，同步勾选计划清单并刷新 update_team_view，然后继续派发后续任务或调用 submit_decision(finish_goal) 结项。`
            queueMicrotask(async () => {
              try {
                if (disposing) return
                await controller.prompt({
                  requestId: `req-user-review-${input.commandId || out.reviewId || input.taskId}`,
                  sessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: reviewText }],
                }, new AbortController().signal)
              } catch (error) {
                host.logger?.warn?.(error)
              }
            })
          }
        }
      }
      return out
    },
    async reviewFeedback(input) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      const { teamSessionId, sessionId } = owned.scope
      const out = runtime.reviewFeedback(teamSessionId, input, { kind: 'user', id: 'local-owner' })
      if (!out.ok || out.replayed) return out
      if (!['create', 'reply'].includes(input?.action)) return out
      const snapshot = runtime.getStatus(teamSessionId)
      const taskId = typeof input?.taskId === 'string' ? input.taskId : ''
      const task = (snapshot?.tasks ?? []).find((item) => item.taskId === taskId)
      const hosted = activeHostedExecution(snapshot, taskId)
      const decision = resolveUiWakeTarget({
        action: 'review_feedback',
        paused: snapshot?.paused === true,
        goalCompletion: Boolean(snapshot?.goalCompletion),
        disposing,
        hostedMemberSessionId: hosted?.hostSessionId || '',
      })
      if (decision === 'none') return { ...out, agentWake: 'none' }
      // 尊重用户的暂停意图：暂停期间静默记录意见，不越权唤醒 Agent。
      if (decision === 'skipped_paused') return { ...out, agentWake: 'skipped_paused' }
      const actionSummary = input.action === 'create' ? '用户新增了一条审查意见' : '用户补交了修订证据/回复'
      if (decision === 'member') {
        recordUiWakeHint(teamSessionId)
        const notified = await promptMemberSession(hosted.hostSessionId, [
          `[Concerto 用户审查意见] ${actionSummary}（${taskId}${task?.title ? `「${task.title}」` : ''}）。`,
          String(out.feedback?.text || input?.text || '').slice(0, 1200),
          '请调用 get_task 查看该意见，并在当前回合内按意见修订或说明为何不采纳。',
        ].join('\n'))
        return { ...out, agentWake: notified ? 'notified_member' : 'none' }
      }
      uiActionBridge.schedule(`${teamSessionId}:${taskId || 'run'}:review`, {
        teamSessionId,
        type: 'review_feedback',
        taskId,
        taskTitle: task?.title || '',
        summary: actionSummary,
        detail: String(out.feedback?.text || input?.text || '').slice(0, 600),
      })
      return { ...out, agentWake: 'scheduled_commander' }
    },
    answer(input) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      if (input?.decision === 'accept' && typeof input?.whitelistCommand === 'string' && input.whitelistCommand.trim()) {
        runtime.setApprovalRules(owned.scope.teamSessionId, { addPrefix: input.whitelistCommand.trim() })
      }
      return runner.answer(owned.scope.teamSessionId, input, { kind: 'user', id: 'local-owner' })
    },
    async adjudicate(input) {
      const owned = ownedRun(input)
      if (!owned.ok) return owned
      return executeAdjudication(owned.scope.teamSessionId, input, { kind: 'user', id: 'local-owner' })
    },
  }

  const recovery = {
    listUnknown() {
      return runtime.listRecoveryRuns().map((row) => ({
        ...row,
        originalCommanderSessionAlive: Boolean(row.commanderSessionId && host.sessions?.get?.(row.commanderSessionId)),
        hostedAgentAlive: row.nativeSessionRef?.backend === 'hosted' && row.nativeSessionRef?.sessionId
          ? Boolean(host.agents?.get?.(String(row.nativeSessionRef.sessionId)))
          : false,
        lastReconcile: reconcileCache.get(row.executionId) ?? null,
      }))
    },
    async reconcile(input = {}) {
      const teamSessionId = typeof input.teamSessionId === 'string' && input.teamSessionId ? input.teamSessionId : ''
      const taskId = typeof input.taskId === 'string' && input.taskId ? input.taskId : ''
      const executionId = typeof input.executionId === 'string' && input.executionId ? input.executionId : ''
      if (!teamSessionId || !executionId) return { ok: false, code: 'invalid', detail: 'teamSessionId and executionId required' }
      if (!runtime.listRuns().some((r) => r.teamSessionId === teamSessionId)) return { ok: false, code: 'not_found', detail: 'persisted team run not found' }
      const snap = runtime.getStatus(teamSessionId)
      const ex = (snap.executions ?? []).find((e) => e.executionId === executionId && (!taskId || e.taskId === taskId))
      if (!ex) return { ok: false, code: 'not_found', detail: 'execution not found' }
      if (ex.state !== 'unknown') return { ok: false, code: 'precondition_failed', detail: `execution is in state ${ex.state}` }
      const rec = await verifyBackendStopped(ex)
      const recorded = { ...rec, checkedAt: new Date().toISOString() }
      reconcileCache.set(executionId, recorded)
      return { ok: true, teamSessionId, taskId: ex.taskId, executionId, ...recorded }
    },
    async adjudicate(input = {}) {
      if (typeof input?.commandId !== 'string' || !input.commandId) return { ok: false, code: 'invalid', detail: 'commandId required' }
      let scope = typeof input.teamSessionId === 'string' && input.teamSessionId ? input.teamSessionId : ''
      if (!scope && typeof input.executionId === 'string' && input.executionId) {
        const hit = runtime.listRecoveryRuns().find((r) => r.executionId === input.executionId)
        if (hit) scope = hit.teamSessionId
      }
      if (!scope && typeof input.sessionId === 'string' && input.sessionId) {
        const bound = scopeOf(host.sessions.get(input.sessionId))
        if (!bound || bound.roleKind !== 'commander') return { ok: false, code: 'unauthorized', detail: 'a managed commander session is required' }
        scope = bound.teamSessionId
      }
      if (!scope || !runtime.listRuns().some((r) => r.teamSessionId === scope)) {
        return { ok: false, code: 'not_found', detail: 'persisted team run not found in local runtime' }
      }
      return executeAdjudication(scope, input, { kind: 'user', id: 'local-owner-recovery' })
    },
  }

  const listRuns = () => runtime.listRuns().map((r) => ({
    ...r,
    commanderSessionAlive: Boolean(r.commanderSessionId && host.sessions?.get?.(r.commanderSessionId)),
  }))

  const listProjects = (runs = runtime.listRuns()) => {
    const projects = new Map()
    for (const run of runs.toReversed()) {
      if (!run.projectId || !run.commanderSessionId) continue
      const selected = projects.get(run.projectId)
      if (!selected || (selected.completed && !run.completed)) projects.set(run.projectId, run)
    }
    return [...projects.values()]
  }

  const createTeamSession = async (record, input, project = null) => {
    const controller = safeGet('sessionController')
    if (!controller || typeof controller.create !== 'function') {
      return { ok: false, code: 'host_unavailable', detail: 'sessionController unavailable' }
    }
    const wsReg = safeGet('workspaceRegistry')
    const cwd = (typeof input.cwd === 'string' && input.cwd.trim()) || project?.cwd || ''
    let ws = null
    if (typeof input.workspaceId === 'string' && input.workspaceId.trim() !== '') {
      ws = wsReg?.get?.(input.workspaceId.trim()) ?? null
      if (!ws && wsReg) return { ok: false, code: 'not_found', detail: `workspace "${input.workspaceId}" not found` }
    } else if (cwd) {
      ws = await ensureWorkspaceForCwd(cwd)
      if (!ws && wsReg && typeof wsReg.create === 'function') {
        return { ok: false, code: 'invalid', detail: `目录不可用作工作区：${cwd}` }
      }
    } else if (typeof wsReg?.list === 'function') {
      const existing = wsReg.list()
      if (Array.isArray(existing) && existing.length > 0) ws = existing[0]
    }
    const fallbackCwd = cwd || defaultCwd || undefined
    try {
      const createReq = ws?.id
        ? { workspaceId: ws.id, agentPreset: record.id }
        : { ...(fallbackCwd ? { cwd: fallbackCwd } : {}), agentPreset: record.id }
      const sessionCwd = ws?.path ?? fallbackCwd ?? null
      const launch = { record, projectId: project?.projectId, cwd: sessionCwd, workspaceId: ws?.id, creating: true }
      // DSH can evaluate tool scope during create, before it returns the new session ID.
      const created = await commanderLaunch.run(launch, async () => {
        try { return await controller.create(createReq) } finally { launch.creating = false }
      })
      const sessionId = created?.sessionId ?? created?.value?.sessionId ?? created?.session?.id
      if (!sessionId) return { ok: false, code: 'create_failed', detail: JSON.stringify(created ?? null) }
      const sid = String(sessionId)
      const teamSessionId = `run-${sid}`
      const projectId = project?.projectId ?? `project-${sid}`
      const bound = runtime.bindSession(sid, teamSessionId, commanderMetadata(record, projectId, sessionCwd, ws?.id))
      if (!bound.ok) return bound
      commanderHostSessionByRun.set(teamSessionId, sid)
      if (ws?.attachSession && !(ws.sessionIds ?? []).includes(sid)) {
        try { await ws.attachSession(sid) } catch { /* ignore */ }
      }
      if (typeof input.initialPrompt === 'string' && input.initialPrompt.trim() !== '' && typeof controller.prompt === 'function') {
        await controller.prompt({
          requestId: `req-${randomUUID()}`,
          sessionId: sid,
          mode: 'queue',
          content: [{ type: 'text', text: input.initialPrompt.trim() }],
        })
      }
      return { ok: true, sessionId: sid, teamSessionId, projectId, teamId: record.id, workspaceId: ws?.id ?? null, cwd: sessionCwd }
    } catch (error) {
      return { ok: false, code: 'launch_failed', detail: String(error?.message || error) }
    }
  }

  const launchTeamSession = async (input = {}) => {
    const teamId = typeof input?.teamId === 'string' ? input.teamId.trim() : ''
    if (!teamId) return { ok: false, code: 'invalid', detail: 'teamId required' }
    const record = store.getTeam(teamId)
    const projectId = input.projectId
    if (projectId === undefined) {
      return record ? createTeamSession(record, input) : { ok: false, code: 'not_found', detail: `team "${teamId}" not found` }
    }
    if (typeof projectId !== 'string' || !projectId.trim()) {
      return { ok: false, code: 'invalid', detail: 'projectId must identify an existing project' }
    }
    const project = listProjects().find((run) => run.projectId === projectId)
    if (!project) return { ok: false, code: 'not_found', detail: '找不到所选项目' }
    if (!project.completed) {
      return {
        ok: true, resumed: true, projectId, teamId: project.teamId,
        sessionId: project.commanderSessionId, teamSessionId: project.teamSessionId,
        cwd: project.cwd, workspaceId: project.workspaceId,
      }
    }
    if (!record) return { ok: false, code: 'not_found', detail: `team "${teamId}" not found` }
    if (startingProjects.has(projectId)) return { ok: false, code: 'conflict', detail: '项目正在启动，请稍后再试' }
    startingProjects.add(projectId)
    try { return await createTeamSession(record, input, project) } finally { startingProjects.delete(projectId) }
  }

  const revealSession = async (input = {}) => {
    const requestedRun = typeof input?.teamSessionId === 'string' && input.teamSessionId ? input.teamSessionId : ''
    let sessionId = typeof input?.sessionId === 'string' && input.sessionId ? input.sessionId : ''
    let run = null
    if (requestedRun) {
      run = runtime.listRuns().find((r) => r.teamSessionId === requestedRun) ?? null
      if (!sessionId && run?.commanderSessionId) sessionId = run.commanderSessionId
    } else if (sessionId) {
      const bound = runtime.getBinding(sessionId)
      if (bound) run = runtime.listRuns().find((r) => r.teamSessionId === bound.teamSessionId) ?? null
    }
    if (!sessionId) return { ok: false, code: 'not_found', detail: 'sessionId or teamSessionId required' }
    let attachedWorkspaceId = run?.workspaceId ?? null
    const targetCwd = run?.cwd ?? null
    if (targetCwd) {
      const ws = await ensureWorkspaceForCwd(targetCwd)
      if (ws?.id) {
        attachedWorkspaceId = ws.id
        if (typeof ws.attachSession === 'function' && !(ws.sessionIds ?? []).includes(sessionId)) {
          try { await ws.attachSession(sessionId) } catch { /* already attached or archival state */ }
        }
      }
    }
    return {
      ok: true,
      sessionId,
      teamSessionId: run?.teamSessionId ?? (requestedRun || `run-${sessionId}`),
      workspaceId: attachedWorkspaceId,
      cwd: targetCwd,
      live: Boolean(host.sessions?.get?.(sessionId)),
    }
  }
  /**
   * Phase 1：DSH bundle 生成/重载已随旧插件宿主退役，桌面工作台不再安装插件包。
   * 保留显式的能力边界，方便旧客户端得到明确答复而不是静默失败。
   */
  const spawnSpike = async () => ({
    ok: false,
    code: 'host_unavailable',
    detail: 'Phase 1 桌面工作台不创建平台托管会话（Hosted Agent），请使用外部桌面端连接器',
  })

  // 只读探针：确认桌面服务工作正常（不入库、不安装、不写盘）
  const probe = async () => ({
    ok: true,
    desktop: true,
    apiBase: base,
    stateDir,
    rendererDir,
    streaming: true,
    teams: store.listTeams().length,
    runs: runtime.listRuns().length,
    tools: {
      get_team_status: Boolean(hostTools.get('get_team_status')),
      submit_decision: Boolean(hostTools.get('submit_decision')),
      dispatch_task: Boolean(hostTools.get('dispatch_task')),
      dispatch_review: Boolean(hostTools.get('dispatch_review')),
      report_progress: Boolean(hostTools.get('report_progress')),
      submit_result: Boolean(hostTools.get('submit_result')),
      submit_review: Boolean(hostTools.get('submit_review')),
    },
  })

  const getRunSnapshot = (teamSessionId) => {
    const key = typeof teamSessionId === 'string' ? teamSessionId.trim() : ''
    if (!key || !runtime.listRuns().some((r) => r.teamSessionId === key)) {
      return { ok: false, code: 'not_found', detail: 'team session not found' }
    }
    return { ok: true, teamSessionId: key, snapshot: runtime.getStatus(key) }
  }

  const exportRunReport = ({ sessionId, runId } = {}) => {
    let teamSessionId = typeof runId === 'string' && runId.trim() ? runId.trim() : ''
    if (!teamSessionId && typeof sessionId === 'string' && sessionId.trim()) {
      const owned = ownedRun({ sessionId: sessionId.trim(), commandId: `report-${sessionId.trim()}` })
      if (!owned.ok) return owned
      teamSessionId = owned.scope.teamSessionId
    }
    if (!teamSessionId) return { ok: false, code: 'invalid', detail: 'sessionId or runId is required' }
    const snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot) return { ok: false, code: 'not_found', detail: `run "${teamSessionId}" not found` }
    const team = snapshot.metadata?.teamId ? store.getTeam(snapshot.metadata.teamId)?.team ?? null : null
    return buildCloseoutReport({ snapshot, team })
  }

  const teamMemory = {
    get({ sessionId } = {}) {
      const owned = ownedRun({ sessionId, commandId: `mem-get-${sessionId || 'x'}` })
      if (!owned.ok) return owned
      return runtime.getTeamMemory(owned.scope.teamSessionId)
    },
    upsertSkill(input = {}) {
      const owned = ownedRun({ ...input, commandId: input.commandId || `mem-skill-${Date.now()}` })
      if (!owned.ok) return owned
      return runtime.upsertTeamMemorySkill(owned.scope.teamSessionId, input)
    },
    deleteSkill(input = {}) {
      const owned = ownedRun({ ...input, commandId: input.commandId || `mem-skill-del-${Date.now()}` })
      if (!owned.ok) return owned
      return runtime.deleteTeamMemorySkill(owned.scope.teamSessionId, input)
    },
    upsertExperience(input = {}) {
      const owned = ownedRun({ ...input, commandId: input.commandId || `mem-exp-${Date.now()}` })
      if (!owned.ok) return owned
      return runtime.upsertTeamMemoryExperience(owned.scope.teamSessionId, input)
    },
    deleteExperience(input = {}) {
      const owned = ownedRun({ ...input, commandId: input.commandId || `mem-exp-del-${Date.now()}` })
      if (!owned.ok) return owned
      return runtime.deleteTeamMemoryExperience(owned.scope.teamSessionId, input)
    },
    importMemory(input = {}) {
      const owned = ownedRun({ ...input, commandId: input.commandId || `mem-imp-${Date.now()}` })
      if (!owned.ok) return owned
      return runtime.importTeamMemory(owned.scope.teamSessionId, input)
    },
  }

  const suggestRun = async (input) => {
    const owned = ownedRun(input)
    if (!owned.ok) return owned
    const { teamSessionId, sessionId } = owned.scope
    const saved = runtime.recordUserSuggestion(teamSessionId, {
      text: input?.text,
      taskId: typeof input?.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null,
      commandId: input?.commandId,
    }, { kind: 'user', id: 'local-owner' })
    if (!saved.ok || saved.replayed) return saved

    const promptMsg = `[Concerto 用户团队页实时建议]${saved.suggestion.taskId ? `（关联任务 ${saved.suggestion.taskId}）` : ''} 用户在团队运行期间补充了以下建议，请在当前或下一步调度中采纳并在团队视图/回复中反馈：\n${saved.suggestion.text}`
    let delivery = 'recorded'
    const controller = safeGet('sessionController')
    if (sessionId && typeof controller?.prompt === 'function') {
      try {
        await controller.prompt({
          requestId: `req-suggest-${saved.suggestion.suggestionId}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: promptMsg }],
        }, new AbortController().signal)
        delivery = 'queued_commander'
      } catch (err) {
        host.logger?.warn?.(err)
        delivery = 'recorded'
      }
    }
    return { ...saved, delivery }
  }

  const previewWorkspaceFile = (input) => {
    const owned = ownedRun({ ...input, commandId: input?.commandId || 'preview-read' })
    if (!owned.ok) return owned
    const rawPath = typeof input?.path === 'string' ? input.path.trim() : ''
    if (!rawPath) return { ok: false, code: 'invalid', detail: 'path required' }
    const snapshot = runtime.getStatus(owned.scope.teamSessionId)
    const task = typeof input?.taskId === 'string' && input.taskId.trim()
      ? (snapshot?.tasks ?? []).find((t) => t.taskId === input.taskId.trim())
      : null
    const roots = [
      task?.worktree?.path,
      task?.writeScope,
      snapshot?.metadata?.cwd,
      resolveSessionCwd(host.sessions?.get?.(owned.scope.sessionId)),
      defaultCwd,
    ].filter((r) => typeof r === 'string' && r.trim() && existsSync(r.trim()))
    if (roots.length === 0) return { ok: false, code: 'not_found', detail: '当前运行未绑定可读工作目录' }

    let resolvedTarget = null
    let matchedRoot = null
    for (const root of roots) {
      const realRoot = realpathSync(root.trim())
      const candidate = resolve(realRoot, rawPath)
      if (!existsSync(candidate)) continue
      const realTarget = realpathSync(candidate)
      if (scopesOverlap(realRoot, realTarget) && realTarget.toLowerCase().startsWith(realRoot.toLowerCase())) {
        resolvedTarget = realTarget
        matchedRoot = realRoot
        break
      }
    }
    if (!resolvedTarget) {
      return { ok: false, code: 'not_found', detail: `未在工作区内找到可预览文件：${rawPath}` }
    }
    try {
      const st = statSync(resolvedTarget)
      if (!st.isFile()) return { ok: false, code: 'invalid', detail: '目标路径不是普通文件' }
      const MAX_BYTES = 48 * 1024
      const toRead = Math.min(st.size, MAX_BYTES)
      const slice = Buffer.allocUnsafe(toRead)
      let bytesRead = 0
      if (toRead > 0) {
        const fd = openSync(resolvedTarget, 'r')
        try {
          while (bytesRead < toRead) {
            const n = readSync(fd, slice, bytesRead, toRead - bytesRead, bytesRead)
            if (n <= 0) break
            bytesRead += n
          }
        } finally {
          closeSync(fd)
        }
      }
      const actual = bytesRead === toRead ? slice : slice.subarray(0, bytesRead)
      if (input.expectedSha256) {
        if (st.size > MAX_BYTES) return { ok: false, code: 'precondition_failed', detail: '文件超出可验证预览大小，请对照交付记录中的 SHA-256。' }
        if (createHash('sha256').update(actual).digest('hex') !== input.expectedSha256) {
          return { ok: false, code: 'conflict', detail: '文件内容已变化，无法验证为交付时的版本。' }
        }
      }
      if (actual.subarray(0, 1024).includes(0)) {
        return { ok: false, code: 'invalid', detail: '二进制文件暂不支持文本预览' }
      }
      return {
        ok: true,
        path: resolvedTarget,
        relativePath: rawPath,
        root: matchedRoot,
        sizeBytes: st.size,
        truncated: st.size > MAX_BYTES,
        content: actual.toString('utf8'),
      }
    } catch (error) {
      return { ok: false, code: 'invalid', detail: `读取文件失败：${error?.message || error}` }
    }
  }

  const worktreeActions = {
    resolveWorktree(input) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || 'wt-action' })
      if (!owned.ok) return owned
      const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : ''
      if (!taskId) return { ok: false, code: 'invalid', detail: 'taskId required' }
      const found = runtime.getTask({ taskId }, owned.scope.teamSessionId)
      if (!found.ok) return found
      const wt = found.task?.worktree || null
      if (!wt?.path) return { ok: false, code: 'not_found', detail: '该任务未关联 Git Worktree' }
      return { ok: true, owned, task: found.task, worktree: wt }
    },
    diff(input) {
      const resolved = worktreeActions.resolveWorktree(input)
      if (!resolved.ok) return resolved
      return inspectGitWorktreeDiff(resolved.worktree)
    },
    merge(input) {
      const resolved = worktreeActions.resolveWorktree(input)
      if (!resolved.ok) return resolved
      return mergeGitWorktree(resolved.worktree)
    },
    cleanup(input) {
      const resolved = worktreeActions.resolveWorktree(input)
      if (!resolved.ok) return resolved
      const removed = removeGitWorktree(resolved.worktree)
      return removed
        ? { ok: true, cleaned: true, path: resolved.worktree.path }
        : { ok: false, code: 'invalid', detail: '清理 Worktree 失败（可能仍有进程占用该目录）' }
    },
    collectWorktreeEntries(teamSessionId, filterTaskIds = null) {
      const snap = runtime.getStatus(teamSessionId)
      if (!snap) return []
      const wanted = Array.isArray(filterTaskIds) && filterTaskIds.length > 0 ? new Set(filterTaskIds) : null
      return (snap.tasks ?? [])
        .filter((t) => t.worktree?.path && (!wanted || wanted.has(t.taskId)))
        .map((t) => ({ taskId: t.taskId, title: t.title, state: t.state, worktree: t.worktree }))
    },
    batchInspect(input) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || 'wt-batch-inspect' })
      if (!owned.ok) return owned
      const entries = worktreeActions.collectWorktreeEntries(owned.scope.teamSessionId)
      const inspected = inspectBatchWorktrees(entries)
      const teamId = owned.metadata?.teamId
      const team = teamId ? store.getTeam(teamId)?.team : null
      const verificationCommand = typeof team?.verificationCommand === 'string' ? team.verificationCommand.trim() : ''
      return {
        ...inspected,
        ...(verificationCommand ? { verificationCommand } : {}),
      }
    },
    async batchMerge(input) {
      const owned = ownedRun({ ...input, commandId: input?.commandId || `wt-batch-merge-${Date.now()}` })
      if (!owned.ok) return owned
      const entries = worktreeActions.collectWorktreeEntries(owned.scope.teamSessionId, input?.taskIds)
      if (entries.length === 0) return { ok: false, code: 'not_found', detail: '当前运行没有可合并的 Git Worktree' }
      const wantCleanup = input?.cleanupAfterMerge !== false
      const wantVerify = input?.verifyAfterMerge === true
      const teamId = owned.metadata?.teamId
      const team = teamId ? store.getTeam(teamId)?.team : null
      const verificationCommand = typeof team?.verificationCommand === 'string' ? team.verificationCommand.trim() : ''
      if (wantVerify && verificationCommand) {
        const merged = batchMergeWorktrees(entries, { cleanupAfterMerge: false })
        if (!merged.ok) return merged
        const repoRoot = entries.find((e) => e.worktree?.repositoryRoot)?.worktree?.repositoryRoot || owned.metadata?.cwd || defaultCwd
        const verification = await runVerificationCommand({
          command: verificationCommand,
          cwd: repoRoot,
          timeoutMs: team?.verificationTimeoutMs ?? 60000,
        })
        if (verification.ok && wantCleanup) {
          for (const resItem of merged.results) {
            if (!resItem.ok) continue
            const matched = entries.find((e) => e.taskId === resItem.taskId)
            if (matched?.worktree) {
              resItem.cleaned = removeGitWorktree(matched.worktree)
            }
          }
        }
        return { ...merged, ok: merged.ok && verification.ok, verification }
      }
      return batchMergeWorktrees(entries, { cleanupAfterMerge: wantCleanup })
    },
  }

  const getExecutionStream = ({ sessionId, executionId } = {}) => {
    const owned = ownedRun({ sessionId, commandId: `stream-${executionId || 'x'}` })
    if (!owned.ok) return owned
    return runtime.getExecutionStream(owned.scope.teamSessionId, executionId)
  }

  const setApprovalRules = (input = {}) => {
    const owned = ownedRun({ ...input, commandId: input?.commandId || `approval-rules-${Date.now()}` })
    if (!owned.ok) return owned
    return runtime.setApprovalRules(owned.scope.teamSessionId, input)
  }

  const subscribeSessionEvents = (sessionId, listener) => {
    const sid = String(sessionId || '')
    return runtime.subscribe((ev) => {
      if (!ev) return
      const binding = runtime.getBinding(sid)
      if (!binding) return
      if (ev.teamSessionId === binding.teamSessionId) {
        listener(ev)
      }
    })
  }

  // ---- 挂载受管 RPC 与成员工具（桌面工作台不再安装 DSH 插件包，因此不传 generate/reload）----
  const routeDisposers = registerConcertoRoutes(webServer, base, {
    store,
    checkHostedConnection,
    checkApiConnection,
    listApiModels: listApiModelsWithSecrets,
    listLlmCatalog,
    getSnapshot: getRunSnapshot,
    exportRunReport,
    teamMemory,
    suggestRun,
    probe,
    runtime,
    spawnSpike,
    tasks,
    recovery,
    haltRun,
    approveRunPlan,
    setRunDispatchLimits,
    listRuns,
    listProjects,
    launchTeamSession,
    revealSession,
    listTeamsWithCapabilities,
    sessionInfo,
    subscribeSessionEvents,
    getExecutionStream,
    setApprovalRules,
    worktree: worktreeActions,
    previewFile: previewWorkspaceFile,
    memberActivity,
    readViewObject,
    getSkillsInfo,
    memberDutiesRequest,
    importExcalidrawBoard,
    saveUserLayout,
    editAcceptanceChecklist,
    saveUserViewPreferences,
    structured: (callId) => runtime.getStructured(callId),
    structuredList: () => runtime.listStructured(),
    connectors: {
      registry: connectorRegistry,
      defaultCwd,
      saveCustom: saveCustomConnector,
      deleteCustom: deleteCustomConnector,
      probeDraft: probeCustomConnectorDraft,
      listWithProbe: listConnectorsWithProbe,
    },
    assetsDir: join(rendererDir, 'vendor'),
  })

  /**
   * 项目会话委派：`delegate_task` 的后端实现。
   *
   * 只做薄接线：把一次受管工具调用翻译成既有的 create_task 决策 + tasks.dispatch。
   * - 资格每次重核：项目、席位、运行绑定、活动轮次都来自服务端事实，不采信模型自报身份。
   * - 点名成员固定：memberId 必须命中当前团队配置里的 worker；不换人、不降级。
   * - 幂等：来源标识在本项目 + 本会话 + 本轮次内由内容摘要生成，创建与派发各用稳定 ID；
   *   同一调用重试复用已有任务与已有执行回执，不同内容得到不同任务。
   * - 门禁照旧：计划审批、暂停、依赖、能力、工作区隔离仍由既有链路判定，这里只如实回传。
   */
  const delegateTask = async (input = {}, caller = {}, scope = {}) => {
    const projectId = String(scope?.projectId ?? '').trim()
    const hostSessionId = String(scope?.sessionId ?? '').trim()
    const desktopSessionId = String(scope?.desktopSessionId ?? '').trim()
    const turnId = String(scope?.turnId ?? '').trim()
    // 自动续接回合把任务写回原消息的来源轮次，卡片仍挂在用户最初那次分工下。
    const delegationTurnId = String(scope?.delegationTurnId ?? turnId).trim()
    const memberId = typeof input?.memberId === 'string' ? input.memberId.trim() : ''
    if (!projectId || !hostSessionId || !scope?.teamSessionId) {
      return { ok: false, code: 'unauthorized', detail: 'delegate_task 只能在已绑定项目的指挥者会话中调用' }
    }
    // 轮次缺失时不建立来源，避免把委派记到上一轮或整段会话上。
    if (!turnId) return { ok: false, code: 'invalid', detail: '缺少当前活动轮次，无法建立委派来源' }
    if (!memberId) return { ok: false, code: 'invalid', detail: 'memberId required' }

    const title = typeof input?.title === 'string' ? input.title.trim() : ''
    const objective = typeof input?.objective === 'string' ? input.objective.trim() : ''
    const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()) : [])
    const acceptance = strings(input?.acceptance)
    const constraints = strings(input?.constraints)
    const dependsOn = [...new Set(strings(input?.dependsOn))]
    if (!title) return { ok: false, code: 'invalid', detail: 'title required' }
    if (!objective) return { ok: false, code: 'invalid', detail: 'objective required' }
    if (acceptance.length === 0) return { ok: false, code: 'invalid', detail: 'acceptance requires at least one non-empty criterion' }

    // 1. 资格复核：项目仍在、席位仍是 Commander、运行绑定与本次会话一致。
    const project = workspaceStore.getProject(projectId)
    if (!project) return { ok: false, code: 'unauthorized', detail: '项目已不存在或当前会话已失去项目绑定' }
    if (project.roster?.commander !== scope.memberId) {
      return { ok: false, code: 'unauthorized', detail: '当前会话在项目中不是指挥者，不能委派任务' }
    }
    const binding = runtime.getBinding(project.sessionId)
    if (!binding?.teamSessionId) {
      return { ok: false, code: 'unauthorized', detail: '项目运行绑定不可用，请从项目页重新打开' }
    }
    if (binding.teamSessionId !== scope.teamSessionId || binding.roleKind !== 'commander' || binding.memberId !== scope.memberId) {
      return { ok: false, code: 'unauthorized', detail: '会话运行绑定已失效，请从项目页重新打开' }
    }
    const snapshot = runtime.getStatus(binding.teamSessionId)
    if (!snapshot?.metadata) return { ok: false, code: 'unauthorized', detail: '项目运行尚未就绪' }
    if (snapshot.metadata.commanderId !== scope.memberId) {
      return { ok: false, code: 'unauthorized', detail: '当前会话在项目中不是指挥者，不能委派任务' }
    }

    // 2. 执行者精确匹配：只认当前团队配置里的 worker，不因可选成员更多而换人。
    //    先看项目当前席位（可能刚被移出），再看运行中的冻结编队。
    if (!(project.roster?.workers ?? []).includes(memberId)) {
      return { ok: false, code: 'invalid', detail: `member "${memberId}" is not a worker seat in this project` }
    }
    const members = Array.isArray(snapshot.metadata.members) ? snapshot.metadata.members : []
    const target = members.find((m) => m?.id === memberId)
    if (!target) return { ok: false, code: 'invalid', detail: `member "${memberId}" is not in the frozen team configuration` }
    if (target.roleKind !== 'worker') {
      return { ok: false, code: 'unsupported', detail: `member "${memberId}" is ${target.roleKind}, not worker` }
    }
    const knownTasks = new Set((snapshot.tasks ?? []).map((t) => t.taskId))
    const unknownDeps = dependsOn.filter((id) => !knownTasks.has(id))
    if (unknownDeps.length > 0) {
      return { ok: false, code: 'invalid', detail: `unknown dependsOn task: ${unknownDeps.join(', ')}` }
    }

    // 3. 同一次调用稳定、同一轮不同内容不互相覆盖的来源标识。
    const digest = createHash('sha256').update(JSON.stringify({
      memberId, title, objective, acceptance, constraints, dependsOn,
    })).digest('hex').slice(0, 16)
    const sourceBase = `delegate-${projectId}-${project.sessionId}-${delegationTurnId}${scope.nativeConversation ? '' : `-${digest}`}`
    const source = {
      projectId,
      sessionId: project.sessionId,
      ...(desktopSessionId ? { desktopSessionId } : {}),
      turnId: delegationTurnId,
      decisionId: `${sourceBase}:create`,
      commandId: `${sourceBase}:dispatch`,
      ...(scope?.externalClient && typeof scope.externalClient === 'object'
        ? {
          externalClient: {
            id: String(scope.externalClient.id || '').slice(0, 128),
            name: String(scope.externalClient.name || '').slice(0, 128),
          },
        }
        : {}),
      ...(scope?.externalRequestId ? { externalRequestId: String(scope.externalRequestId).slice(0, 128) } : {}),
      ...(scope.nativeConversation ? { nativeConversation: scope.nativeConversation } : {}),
    }
    const actor = { kind: 'member', id: scope.memberId, role: 'commander' }
    const persistDelegationRequest = (status, extra = {}) => {
      if (!desktopSessionId || scope.batchDelegation) return
      const live = sessionManager?.get?.(desktopSessionId)
      const message = live?.session?.messages?.find((m) => m.role === 'user' && m.turnId === delegationTurnId)
      if (!message) return
      const request = {
        requestId: source.decisionId,
        projectId,
        memberId,
        title,
        objective,
        acceptance,
        constraints,
        dependsOn,
        turnId: delegationTurnId,
        status,
        ...(extra.taskId ? { taskId: extra.taskId } : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
        ...(extra.planGate ? { planGate: extra.planGate } : {}),
        updatedAt: new Date().toISOString(),
      }
      const updated = sessionManager.updateMessage(desktopSessionId, message.id, { delegationRequest: request })
      if (updated.ok) {
        sessionManager.publish({
          type: 'delegation.request.updated',
          sessionId: desktopSessionId,
          turnId: delegationTurnId,
          messageId: message.id,
          request,
        })
      }
    }
    const payload = {
      title,
      objective,
      constraints,
      acceptance,
      dependsOn,
      assigneeRole: 'worker',
      preferredMemberId: memberId,
      ...(scope.nativeConversation ? { requiresReview: true } : {}),
    }

    // 4. 走既有 create_task 决策；计划版本冲突只重读一次，内容不变。
    const submit = (expectedPlanRevision) => submitDecision({
      decisionId: source.decisionId,
      expectedPlanRevision,
      action: 'create_task',
      payload,
    }, binding.teamSessionId, actor, null, { ...scope, sessionId: project.sessionId })
    let created
    try {
      created = await submit(snapshot.planRevision)
      if (!created?.ok && created?.code === 'stale') {
        const fresh = runtime.getStatus(binding.teamSessionId)
        created = await submit(fresh?.planRevision ?? snapshot.planRevision)
      }
    } catch (error) {
      return { ok: false, code: 'invalid', detail: String(error?.message || error), memberId, source }
    }
    if (!created?.ok) {
      const detail = created?.detail || 'task creation was rejected by the runtime'
      const waitingPlan = created?.code === 'precondition_failed' && String(detail).includes('确认当前计划版本')
      if (waitingPlan) {
        persistDelegationRequest('waiting_plan_approval', {
          detail,
          planGate: runtime.getStatus(binding.teamSessionId)?.planGate ?? null,
        })
      }
      return {
        ok: false,
        code: created?.code || 'precondition_failed',
        detail,
        memberId,
        ...(waitingPlan ? { status: 'waiting_plan_approval' } : {}),
        source,
      }
    }
    const activeRunId = created.teamSessionId || binding.teamSessionId
    const taskId = created.result?.taskId
    if (!taskId) return { ok: false, code: 'invalid', detail: 'runtime did not return a taskId', memberId, source }

    // 5. 记录来源轮次（服务端真实轮次）；记录失败时保留已创建任务，重试会补写。
    const linked = runtime.recordDelegationSource(activeRunId, { taskId, memberId, source }, actor)
    if (!linked?.ok) {
      return {
        ok: false, code: linked?.code || 'invalid', detail: linked?.detail || 'failed to record delegation source',
        taskId, memberId, status: 'pending', source,
      }
    }
    persistDelegationRequest('applied', { taskId })

    const receipt = (status, extra = {}) => {
      const after = runtime.getStatus(activeRunId)
      const task = (after?.tasks ?? []).find((t) => t.taskId === taskId) ?? null
      const next = status === 'dispatched'
        ? commanderHandoff(task)
        : (status === 'pending' && ['dependency', 'paused'].includes(extra.gate)
          ? {
              accepted: true,
              nextAction: extra.gate === 'dependency' ? 'end_turn' : 'await_user',
              doNotPoll: true,
              runtimeOwnsProgress: true,
              handoff: extra.gate === 'dependency'
                ? 'Task accepted and queued on its dependency. Runtime will cascade it when the prerequisite completes; end this turn and do not poll.'
                : 'Task accepted but dispatch is paused. Runtime will not advance until the user resumes; end this turn and wait for the user.',
            }
          : {})
      return {
        ok: true,
        taskId,
        memberId: extra.memberId ?? task?.memberId ?? memberId,
        status,
        state: extra.state ?? task?.state ?? 'pending',
        planRevision: after?.planRevision ?? created.planRevision,
        ...(extra.executionId ?? task?.executionId ? { executionId: extra.executionId ?? task?.executionId } : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
        ...(extra.waitingOn?.length ? { waitingOn: extra.waitingOn } : {}),
        ...(extra.gate ? { gate: extra.gate } : {}),
        ...(extra.worktreeWarning ? { worktreeWarning: extra.worktreeWarning } : {}),
        ...(task ? { requiresReview: task.requiresReview !== false } : {}),
        ...next,
        source,
      }
    }

    // 6. 创建成功但未派发的情形：把任务已有状态如实返回，不重复启动。
    const afterCreate = runtime.getStatus(activeRunId)
    const task = (afterCreate?.tasks ?? []).find((t) => t.taskId === taskId)
    if (!task) return { ok: false, code: 'not_found', detail: 'task not found after creation', taskId, memberId, source }
    if (task.state !== 'pending') {
      const settled = ['running', 'review'].includes(task.state) ? 'dispatched' : task.state
      return receipt(settled, { state: task.state, ...(task.blockedReason ? { reason: task.blockedReason } : {}) })
    }
    const pendingDeps = (task.dependsOn ?? []).filter((id) => (afterCreate.tasks ?? []).find((t) => t.taskId === id)?.state !== 'completed')
    if (pendingDeps.length > 0) {
      return receipt('pending', { reason: `等待前置任务完成：${pendingDeps.join('、')}`, waitingOn: pendingDeps, gate: 'dependency' })
    }
    const gate = afterCreate.planGate
    if (gate && gate.status !== 'approved') {
      return receipt('pending', { reason: '请先在项目对话确认当前计划版本，再创建或派发任务。', gate: 'plan_approval' })
    }
    if (afterCreate.paused) {
      return receipt('pending', { reason: '团队已暂停新派发，请先恢复派发。', gate: 'paused' })
    }

    // 7. 走既有派发链路：memberId 固定，工作目录 / Worktree / 能力 / 租约规则不变。
    let dispatched
    try {
      dispatched = await tasks.dispatch({
        sessionId: project.sessionId,
        taskId,
        memberId,
        commandId: source.commandId,
        ...(scope.nativeConversation ? { worktreeMode: 'worktree', sandbox: 'workspace-write' } : {}),
      }, caller)
    } catch (error) {
      return receipt('pending', { reason: `派发未完成：${String(error?.message || error)}` })
    }

    const finalTask = (runtime.getStatus(activeRunId)?.tasks ?? []).find((t) => t.taskId === taskId) ?? null
    const executionId = dispatched?.executionId ?? finalTask?.executionId ?? null
    if (dispatched?.ok && executionId) {
      return receipt('dispatched', { executionId, state: finalTask?.state ?? 'running', memberId: dispatched.memberId ?? memberId })
    }
    if (dispatched?.ok) {
      const state = finalTask?.state ?? 'pending'
      return receipt(state === 'blocked' ? 'blocked' : (state === 'running' ? 'dispatched' : 'pending'), {
        state,
        ...(finalTask?.blockedReason ? { reason: finalTask.blockedReason } : {}),
      })
    }
    const status = finalTask?.state === 'blocked' ? 'blocked' : (finalTask?.state === 'running' ? 'dispatched' : 'pending')
    return receipt(status, {
      state: finalTask?.state,
      ...(finalTask?.executionId ? { executionId: finalTask.executionId } : {}),
      ...(dispatched?.detail || finalTask?.blockedReason ? { reason: dispatched?.detail || finalTask.blockedReason } : {}),
      ...(dispatched?.worktreeWarning ? { worktreeWarning: dispatched.worktreeWarning } : {}),
      ...(finalTask?.state === 'blocked' ? { gate: 'capability' } : {}),
    })
  }

  const memberToolDeps = {
    scopeOf,
    submitDecision,
    delegateTask: (args, caller, scope) => delegateTask(args, caller, scope),
    dispatchTask: (input, caller) => tasks.dispatch(input, caller),
    dispatchTasksBatch: (input, caller) => tasks.dispatchBatch(input, caller),
    dispatchReview: (input, caller) => tasks.dispatchReview(input, caller),
    inspectTeamCapabilities,
    inspectMemberCapability: inspectMemberCapabilityForScope,
    offerProjectSkill,
    requestReviewExemption,
    askQuestion: runner.askQuestion,
    askMemberQuestionUser,
    listGlobalSkills: (args, scope) => listGlobalSkillsFor(args, scope),
    readGlobalSkill: (args, scope) => readGlobalSkillFor(args, scope),
  }

  const toolDisposers = registerConcertoTools(host, runtime, memberToolDeps)

  const externalCommander = createExternalCommanderMcp({
    runtime,
    workspaceStore,
    delegateTask: (args, caller, scope) => delegateTask(args, caller, scope),
    inspectMembers: (project, snapshot) => inspectTeamCapabilitiesSync(project.teamId, snapshot),
    readFixedVersion: (scope, query) => {
      const access = readAccessOf(scope, null)
      if (!access.ok) return access
      return runtime.readViewObject(scope.teamSessionId, query)
    },
    ensureBinding: (project) => {
      if (!project?.teamId || !project?.sessionId || !project?.runId) return null
      const record = store.getTeam(project.teamId)?.team
      if (!record?.team?.commander?.id) return null
      const bound = runtime.bindSession(
        project.sessionId,
        project.runId,
        commanderMetadata(record, project.projectId, project.cwd, project.workspaceId),
      )
      if (!bound.ok) return null
      return runtime.getBinding(project.sessionId)
    },
    stateDir,
  })

  for (const teamSessionId of runtime.runsWithPendingAutomaticReview()) wakeAutomaticReview(teamSessionId)

  /* ------------------------------------------------------------------ */
  /* 桌面工作台领域接口                                                   */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* Phase 2：本机扫描 + MCP 注入 + 常驻 MCP Hub                          */
  /* 扫描默认关闭：只有显式传入 discovery 选项（真实桌面壳或隔离测试）才读本机。 */
  /* ------------------------------------------------------------------ */
  const discoveryOptions = options.discovery && typeof options.discovery === 'object' ? options.discovery : null
  const discoveryEnabled = Boolean(discoveryOptions)
  const mcpOptions = options.mcp && typeof options.mcp === 'object' ? options.mcp : {}
  const injectionOptions = {
    catalog,
    ...mcpOptions,
    ...(mcpOptions.homeDir ?? discoveryOptions?.homeDir ? { homeDir: mcpOptions.homeDir ?? discoveryOptions.homeDir } : {}),
  }
  let latestDiscovery = null
  const scanDiscovery = (forceRefresh = false) => {
    if (!discoveryEnabled) {
      return { ok: true, enabled: false, scannedAt: null, agents: [], installedCount: 0, runningCount: 0, mcpConfiguredCount: 0 }
    }
    const scanned = discoverDesktopAgents({ ...discoveryOptions, catalog, forceRefresh: forceRefresh || discoveryOptions.forceRefresh === true })
    latestDiscovery = { ...scanned, enabled: true }
    return latestDiscovery
  }
  const findDiscoveredAgent = (agentId) => (latestDiscovery ?? scanDiscovery()).agents
    .find((agent) => agent.id === agentId)
  const enabledServerIds = () => registry.listMcpServers()
    .filter((entry) => entry.enabled !== false)
    .map((entry) => entry.id)

  /** 统一的项目席位资源授权入口：会话、Runner、MCP Hub 都复用它。 */
  const resourceAccessOf = (project, memberId, roleKind = '') => resolveSeatResourceAccess(project, {
    memberId,
    roleKind,
    availableServers: enabledServerIds(),
  })

  /** Runtime scope 通常只带 run/sessionId，这里统一还原到项目。 */
  const projectOfScope = (scope = {}) => {
    if (scope.projectId) return workspaceStore.getProject(scope.projectId)
    return workspaceStore.listProjects().find((project) => project.runId === scope.teamSessionId
      || project.sessionId === scope.sessionId) ?? null
  }

  /**
   * 席位租约核对用的项目作用域：Runtime 绑定不带 projectId，必须按 run/session 还原。
   * 旧版团队没有桌面项目，按既有规则放行（租约只约束桌面项目席位）。
   */
  const seatLeaseScopeOf = (scope = {}) => {
    const project = projectOfScope(scope)
    return project?.projectId ? { ...scope, projectId: project.projectId } : null
  }

  /**
   * 旧版团队只有 Runtime 绑定、没有 workspaceStore 项目时，不存在项目级
   * Skill/MCP 授权；此时放行派发，但不下发任何项目级资源。
   */
  const dispatchAccessOf = (scope, memberId, roleKind) => {
    const project = projectOfScope(scope)
    if (!project) {
      return {
        ok: true, projectId: null, memberId, roleKind, seat: roleKind,
        skillCategories: null, allowedServers: null, explicitServerGrant: null,
        legacyServerAccess: true, mcpMode: 'lazy', directServers: [], mounts: null,
        legacyNoProject: true,
      }
    }
    return resourceAccessOf(project, memberId, roleKind)
  }

  /** 受管全局 Skill：列表只回摘要；正文与参考文件每次重新核验当前席位分类。 */
  const listGlobalSkillsFor = (args = {}, scope = {}) => {
    const project = projectOfScope(scope)
    const access = resourceAccessOf(project, scope.memberId, scope.roleKind)
    if (!access.ok) return access
    const wanted = typeof args.category === 'string' ? args.category.trim() : ''
    if (wanted && access.skillCategories && !access.skillCategories.includes(wanted)) {
      return { ok: false, code: 'unauthorized', detail: `当前席位未获准读取分类 "${wanted}"` }
    }
    const skills = registry.listSkills({ category: wanted, keyword: typeof args.keyword === 'string' ? args.keyword : '' })
      .filter((skill) => canReadGlobalSkill(access, skill))
    const categories = registry.listCategories().filter((item) => access.skillCategories
      ? access.skillCategories.includes(item.id) : skills.some((skill) => skill.category === item.id))
    return { ok: true, categories, skills, seat: access.roleKind }
  }

  const readGlobalSkillFor = (args = {}, scope = {}) => {
    const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
    if (!skillId) return { ok: false, code: 'invalid', detail: 'skillId 必填' }
    const project = projectOfScope(scope)
    const access = resourceAccessOf(project, scope.memberId, scope.roleKind)
    if (!access.ok) return access
    const found = registry.getSkill(skillId)
    if (!found.ok) return found
    if (!canReadGlobalSkill(access, found.skill)) {
      return { ok: false, code: 'unauthorized', detail: `当前席位未获准读取 Skill "${skillId}"` }
    }
    if (typeof args.referencePath === 'string' && args.referencePath.trim()) {
      return registry.readSkillReference(skillId, args.referencePath)
    }
    return {
      ok: true,
      skillId,
      skill: found.skill,
      content: found.content,
      references: found.references.map((item) => item.path),
    }
  }

  /** 全局 Skill 引用只冻结版本与摘要；正文不预载，执行中按需 read_global_skill。 */
  const globalSkillDelivery = (skill) => {
    const found = registry.getSkill(skill.id)
    if (!found.ok) return found
    return {
      ok: true,
      delivery: {
        kind: 'global',
        id: found.skill.id,
        version: 1,
        contentHash: createHash('sha256').update(found.content, 'utf8').digest('hex'),
        source: 'global',
        projectId: null,
        title: found.skill.name,
        category: found.skill.category,
        content: '（正文未预载；执行时调用 read_global_skill 按需读取。）',
      },
      category: found.skill.category,
    }
  }

  /**
   * 把派发请求里的 skillRefs 拆成全局库引用与 Runtime 既有引用。
   * 全局引用必须命中当前席位获准分类；未知 id 留给 Runtime 报 not_found。
   */
  const splitGlobalSkillRefs = (skillRefs, access) => {
    if (!Array.isArray(skillRefs)) return { ok: true, runtimeRefs: skillRefs, deliveries: [] }
    const runtimeRefs = []
    const deliveries = []
    const seen = new Set()
    for (const ref of skillRefs) {
      const id = typeof ref === 'string' ? ref.trim().replace(/@v\d+$/, '') : (ref?.id ?? '')
      const kind = typeof ref === 'object' && ref ? ref.kind : undefined
      const known = id ? registry.getSkill(id) : { ok: false }
      if (kind === 'global' || (known.ok && kind === undefined)) {
        if (!known.ok) return { ok: false, code: 'not_found', detail: `global skill "${id}" not found` }
        if (!canReadGlobalSkill(access, known.skill)) {
          return { ok: false, code: 'unauthorized', detail: `当前席位未获准使用 Skill "${id}"` }
        }
        const built = globalSkillDelivery({ id })
        if (!built.ok) return built
        const key = `global:${built.delivery.id}@${built.delivery.version}`
        if (!seen.has(key)) { seen.add(key); deliveries.push(built.delivery) }
        continue
      }
      runtimeRefs.push(ref)
    }
    return { ok: true, runtimeRefs, deliveries }
  }

  const globalSkillIndexFor = (access) => {
    return registry.listSkills()
      .filter((skill) => canReadGlobalSkill(access, skill))
      .map((skill) => globalSkillDelivery(skill))
      .filter((built) => built.ok)
      .map((built) => built.delivery)
  }

  /** 某 Agent 当前归属项目的席位挂载（无租约或已离开席位时为空挂载）。 */
  const mountsOfAgent = (agentId) => {
    const lease = agentLease?.leaseOf?.(String(agentId ?? '').trim()) ?? null
    const project = lease ? workspaceStore.getProject(lease.projectId) : null
    return normalizeMounts(project?.mounts)
  }

  /**
   * Phase 5：本机 7+2 端只读体检。
   * 只读扫描 + 只读 Junction 状态 + 只读桥梁 ping（绝不移动窗口 / 不碰键盘剪贴板 / 不写配置）。
   */
  const desktopDiagnostics = async ({ probeBridge = false, forceRefresh = false } = {}) => {
    const discovery = scanDiscovery(forceRefresh)
    let junctionStatus = []
    try { junctionStatus = junctions.status() } catch { /* 目录不可读时如实降级为空映射 */ }
    const snapshot = (() => {
      try { return registry.snapshot() } catch { return null }
    })()
    const caps = (() => {
      try { return win32Bridge.capabilities() } catch { return null }
    })()
    let bridgeProbe = null
    let userIdleMs = null
    if (probeBridge && caps?.supported) {
      try { bridgeProbe = await win32Bridge.ping() } catch (error) {
        bridgeProbe = { ok: false, detail: String(error?.message || error) }
      }
      try {
        const idle = await win32Bridge.getUserIdleMs()
        if (idle?.ok) userIdleMs = Number(idle.idleMs)
      } catch { /* 空闲时长拿不到不影响体检结论 */ }
    }
    return buildDesktopDiagnostics({
      discovery,
      catalog,
      junctionStatus,
      bridgeCapabilities: caps,
      bridgeProbe,
      userIdleMs,
      mcpSeen: Object.fromEntries(catalog.map((agent) => [agent.id, mcpHub.lastSeenOf(agent.id)]).filter(([, seen]) => seen)),
      global: snapshot
        ? {
            stateDir,
            categories: snapshot.categories?.length ?? 0,
            skillCount: snapshot.skills?.length ?? 0,
            mcpServers: snapshot.mcp?.servers?.length ?? 0,
            secrets: typeof snapshot.mcp?.secrets === 'number' ? snapshot.mcp.secrets : (snapshot.mcp?.secrets?.count ?? 0),
            secretsMode: snapshot.mcp?.secretsMode ?? null,
            corrupt: registry.corruptFlags(),
          }
        : null,
    })
  }

  /** 直出模式：只有项目席位获准且配置直出的上游工具才出现在该 Agent 目录里。 */
  const directToolsForAgent = async (agentId, access = null) => {
    const lease = agentLease?.leaseOf?.(String(agentId ?? '').trim()) ?? null
    const project = lease ? workspaceStore.getProject(lease.projectId) : null
    const grant = access ?? (project ? resourceAccessOf(project, agentId) : null)
    if (!grant?.ok || grant.mcpMode !== 'direct') return []
    if (grant.directServers.length === 0) return []
    return mcpGateway.directTools(grant.directServers, { allowedServers: grant.allowedServers })
  }

  /** 项目级 Junction 规划：按席位精准投放（不同端只看得见自身席位勾选的分类）。 */
  const junctionAssignmentsFor = (project) => {
    const mounts = normalizeMounts(project?.mounts)
    const byAgent = new Map()
    const add = (agentId, categories) => {
      const id = typeof agentId === 'string' ? agentId.trim() : ''
      if (!id) return
      const set = byAgent.get(id) ?? new Set()
      if (mounts.skillIds === null) for (const category of categories ?? []) set.add(category)
      byAgent.set(id, set)
    }
    add(project?.roster?.commander, mounts.skillCategories.commander)
    for (const workerId of project?.roster?.workers ?? []) add(workerId, mounts.skillCategories.worker)
    for (const reviewerId of project?.roster?.reviewers ?? []) add(reviewerId, mounts.skillCategories.reviewer)
    return [...byAgent.entries()].map(([agentId, set]) => ({ agentId, categories: [...set].sort() }))
  }

  /** 合并多项目下的同一 Agent 分类并集，避免后一个项目覆盖前一个项目的受管链接。 */
  const mergeJunctionAssignments = (assignments = []) => {
    const byAgent = new Map()
    for (const item of Array.isArray(assignments) ? assignments : []) {
      const id = typeof item?.agentId === 'string' ? item.agentId.trim() : ''
      if (!id) continue
      const set = byAgent.get(id) ?? new Set()
      for (const category of item.categories ?? []) set.add(category)
      byAgent.set(id, set)
    }
    return [...byAgent.entries()].map(([agentId, set]) => ({ agentId, categories: [...set].sort() }))
  }

  /** MCP Hub 的同一份席位授权：agentId 只用于查租约，项目与角色由服务端绑定给出。 */
  const resourceAccessForAgent = (agentId) => {
    const lease = agentLease?.leaseOf?.(String(agentId ?? '').trim()) ?? null
    if (!lease) return { ok: false, code: 'idle', detail: '该桌面端当前没有归属项目（未上座或被其他项目占用）' }
    const project = workspaceStore.getProject(lease.projectId)
    if (!project) return { ok: false, code: 'not_found', detail: `租约指向的项目 "${lease.projectId}" 不存在` }
    return resourceAccessOf(project, agentId)
  }

  const consultationAdapterFor = (agentId) => {
    const adapter = connectorRegistry.get(resolveAgentConnectorId(agentId))
    return adapter && (adapter.id === 'codex' || ['acp', 'openai-api', 'stream-json'].includes(adapter.protocol)) ? adapter : null
  }
  const collaborationAgents = () => [...new Map([
    ...catalog,
    ...workspaceStore.listConversationRoles(),
    ...customConnectorStore.list().map((record) => ({ id: record.id, name: record.displayName })),
    { id: 'gemini', name: 'Gemini CLI' },
  ].map((agent) => [agent.id, {
    id: agent.id,
    name: agent.name,
    consultation: Boolean(consultationAdapterFor(agent.id)),
    projectWork: Boolean(findAgent(agent.id)?.capabilities.canWork),
    ...(agent.avatar ? { avatar: agent.avatar } : {}),
    ...(agent.agentId ? { agentName: findBaseAgent(agent.agentId)?.name } : {}),
    connectorId: resolveAgentConnectorId(agent.id),
  }])).values()].filter((agent) => agent.consultation || agent.projectWork)

  const consultations = createAgentConsultations({
    statePath: join(stateDir, 'desktop', 'consultations.json'),
    listAgents: () => collaborationAgents().filter((agent) => agent.consultation),
    adapterFor: consultationAdapterFor,
    personaFor: (id) => workspaceStore.getConversationRole(id),
    onChange: (consultation) => {
      if (consultation.sessionId) sessionManager.publish({
        type: 'consultation.updated', sessionId: consultation.sessionId, messageId: consultation.messageId, consultation,
      })
    },
    logger,
  })
  const chatCollaborationNames = new Set([LIST_COLLABORATION_AGENTS.name, CONSULT_AGENT.name, READ_CONSULTATION.name])
  const chatCollaboration = (session, name, args, context) => {
    if (name === LIST_COLLABORATION_AGENTS.name) return { ok: true, agents: collaborationAgents().filter((agent) => agent.id !== session.agentId) }
    if (name === READ_CONSULTATION.name) return consultations.read(session.id, args?.consultationId)
    const live = sessionManager.get(session.id)?.session
    const originalTurn = context.resumeOf?.sourceTurnId || context.turnId
    const message = live?.messages.find((item) => item.role === 'user' && item.turnId === originalTurn && item.origin !== 'plan-resume')
    if (!message) return { ok: false, code: 'invalid', detail: '找不到发起咨询的用户消息。' }
    const reply = consultations.start(args, { owner: live.id, sessionId: live.id, agentId: session.agentId, messageId: message.id })
    return reply.ok && args?.requiredForPlan === true ? consultations.finish(live.id, reply.consultation.id) : reply
  }
  const chatCollaborationSchemas = [LIST_COLLABORATION_AGENTS, CONSULT_AGENT, READ_CONSULTATION]

  const nativeLinks = createNativeMcpLinks({
    stateDir,
    homeDir: injectionOptions.homeDir ?? globalHomeDir,
    env: injectionOptions.env ?? process.env,
  })
  const nativeProjectDelivery = createNativeProjectDelivery({
    workspaceStore, runtime, delegateTask,
    candidates: () => collaborationAgents().map((agent) => ({
      ...agent,
      projectReview: findAgent(agent.id)?.capabilities.canReview === true
        && Boolean(connectorRegistry.get(resolveAgentConnectorId(agent.id))),
    })),
    prepare: (...args) => prepareConversationDelegation(...args),
  })
  const mcpHub = createDesktopMcpHub({
    runtime,
    workspaceStore,
    agentLease,
    authToken,
    toolDeps: memberToolDeps,
    catalog,
    proxyPath: injectionOptions.proxyPath ?? PROXY_PATH,
    nativeLinks,
    nativeProjectDelivery,
    pluginTools: buildGatewayTools(mcpGateway, registry, { resolveAccess: resourceAccessForAgent }),
    standaloneTools: [
      { ...LIST_COLLABORATION_AGENTS, handler: (id) => ({ ok: true, agents: collaborationAgents().filter((agent) => agent.id !== id) }) },
      { ...NATIVE_CONSULT_AGENT, handler: (id, args) => consultations.consultNative(args, id) },
      { ...READ_CONSULTATION, description: 'Read a prior consultation receipt when the user wants to continue or see its answer. Use the consultationId from your earlier tool result.',
        handler: (id, args) => consultations.read(`native:${id}`, args?.consultationId) },
    ],
    directTools: directToolsForAgent,
    callGlobalTool: (payload) => mcpGateway.callTool(payload),
    resolveResourceAccess: (project, { memberId, roleKind }) => resourceAccessOf(project, memberId, roleKind),
  })

  // Phase 6：统一协议会话管理（Codex app-server / OpenCode ACP 等）。
  // 项目席位会话按项目与角色绑定受管 Concerto 工具和工作目录；主工作台自由对话不注入项目工具。
  //
  // 授权不在开会话时一次定死：连接器可能长期复用同一个进程，期间项目席位会被移出或改派。
  // 因此每次工具调用都重新读取项目、席位与运行绑定，调用者身份只取会话自身的 agentId。
  const conversationDelegateSchema = (() => {
    const tool = COMMANDER_TOOL_SCHEMAS.find((item) => item.name === 'delegate_task')
    return {
      ...tool,
      description: 'Use only when the user explicitly asks another named Agent to carry out project work. This prepares managed execution for this project on first use. Resolve the named worker via list_collaboration_agents. If the receipt says waiting_plan_approval, publish a project blueprint and submit propose_plan, then let the user approve in the original chat. After dispatch, end the turn and do not poll.',
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          reviewerId: { type: 'string', description: 'An independent reviewer, when explicitly named by the user while establishing this project’s delivery policy.' },
        },
      },
    }
  })()
  const conversationBatchSchema = {
    ...conversationDelegateSchema,
    name: 'delegate_tasks',
    description: 'When the user assigns several project tasks in one message, use this tool exactly once instead of delegate_task. Assign each task to its named worker and provide the shared independent reviewer if named. If it returns waiting_plan_approval, publish a project blueprint describing all assignments and submit propose_plan. After approval use delegate_tasks again. On acceptance end the turn. Runtime dispatches independent tasks in parallel, starts review, and updates the original message without polling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array', minItems: 2, maxItems: 8,
          items: COMMANDER_TOOL_SCHEMAS.find((tool) => tool.name === 'delegate_task').inputSchema,
        },
        reviewerId: conversationDelegateSchema.inputSchema.properties.reviewerId,
      },
    },
  }
  const initialProjectTools = COMMANDER_TOOL_SCHEMAS.filter((tool) => ['get_team_status', 'publish_view_object', 'submit_decision'].includes(tool.name))
    .concat(conversationDelegateSchema, conversationBatchSchema)
  const projectToolsOf = (project, roleKind) => {
    if (!project.runId) return initialProjectTools
    if (!roleKind) return []
    if (roleKind !== 'commander') return roleKind === 'reviewer' ? REVIEWER_TOOL_SCHEMAS : WORKER_TOOL_SCHEMAS
    const tools = project.onDemandCollaboration
      ? COMMANDER_TOOL_SCHEMAS.map((item) => item.name === 'delegate_task' ? conversationDelegateSchema : item)
      : COMMANDER_TOOL_SCHEMAS
    return [...tools, conversationBatchSchema]
  }
  const projectResourceTools = new Map(buildGatewayTools(mcpGateway, registry, {
    resolveAccess: (session) => {
      const project = workspaceStore.getProject(session.projectId)
      const role = roleInProject(project, session.agentId)
      return role || session.roleKind
        ? resourceAccessOf(project, session.agentId, session.roleKind ?? role)
        : resolveProjectResourceAccess(project, enabledServerIds())
    },
  }).filter((tool) => tool.name !== 'concerto_propose_global_import').map((tool) => [tool.name, tool]))
  const projectChatHistorySchema = {
    name: 'read_project_chat',
    description: 'Read recent user and assistant messages in this project conversation when you need earlier discussion. Omit beforeTurnId to read the latest messages.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { beforeTurnId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 12 } },
    },
  }
  const projectResourceSchemas = [
    {
      name: 'get_project_context',
      description: '按需读取当前项目的共享上下文。遇到需要遵守项目约定或理解已有决策的任务时读取。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    ...[...projectResourceTools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  ]
  async function delegateConversationBatch(project, session, input, context) {
    const turnId = context.resumeOf?.sourceTurnId || context.turnId
    const original = sessionManager.get(session.id)?.session?.messages?.find((message) => message.role === 'user' && message.turnId === turnId)
    if (!original) return { ok: false, code: 'invalid', detail: '找不到原始分工消息。' }
    const previous = original.delegationRequest
    const items = context.resumeOf && previous?.tasks ? previous.tasks : input?.tasks
    const reviewerId = context.resumeOf && previous?.tasks ? previous.reviewerId : input?.reviewerId
    const namedWorkers = collaborationAgents().filter((agent) => agent.projectWork)
    if (!Array.isArray(items) || items.length < 2 || items.length > 8) {
      return { ok: false, code: 'invalid', detail: '一次分工需要 2 至 8 项任务。' }
    }
    const tasks = []
    for (const item of items) {
      const found = findCollaborationAgent(namedWorkers, item?.memberId)
      if (!found.ok) return found
      if (found.agent.id === session.agentId || ![item.title, item.objective].every((text) => typeof text === 'string' && text.trim())
        || !Array.isArray(item.acceptance) || !item.acceptance.some((text) => typeof text === 'string' && text.trim())) {
        return { ok: false, code: 'invalid', detail: '每项分工需要另一位执行 Agent、标题、目标和验收条件。' }
      }
      tasks.push({
        memberId: found.agent.id, title: item.title, objective: item.objective, acceptance: item.acceptance,
        constraints: Array.isArray(item.constraints) ? item.constraints : [],
        dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn : [],
      })
    }
    if (!project.runId || project.onDemandCollaboration) {
      for (const item of tasks) {
        const out = prepareConversationDelegation(project, session, { ...item, reviewerId })
        if (!out.ok) return out
        project = out.project
      }
    }
    const binding = runtime.getBinding(project.sessionId)
    if (project.roster?.commander !== session.agentId || binding?.memberId !== session.agentId
      || binding.roleKind !== 'commander') {
      return { ok: false, code: 'unauthorized', detail: '项目指挥会话已失去绑定。' }
    }
    const requestId = `batch-${createHash('sha256').update(JSON.stringify([session.id, turnId, tasks, reviewerId])).digest('hex').slice(0, 24)}`
    const snapshot = runtime.getStatus(binding.teamSessionId)
    const knownTasks = new Set((snapshot.tasks ?? []).map((task) => task.taskId))
    if (tasks.some((task) => (task.dependsOn ?? []).some((id) => !knownTasks.has(id)))) {
      return { ok: false, code: 'invalid', detail: '分工包含不属于此项目的前置任务。' }
    }
    const persist = (status, detail, receipts = []) => {
      const request = {
        requestId, projectId: project.projectId, turnId, title: `${tasks.length} 项协作任务`,
        memberId: tasks.map((task) => task.memberId).join('、'), tasks, reviewerId, status, detail, receipts,
        planGate: snapshot.planGate, updatedAt: new Date().toISOString(),
      }
      sessionManager.updateMessage(session.id, original.id, { delegationRequest: request })
      sessionManager.publish({ type: 'delegation.request.updated', sessionId: session.id, turnId, messageId: original.id, request })
    }
    if (snapshot.planGate && snapshot.planGate.status !== 'approved') {
      const detail = '请发布一份包含全部分工的项目计划，并在原对话确认开工。'
      persist('waiting_plan_approval', detail)
      return { ok: false, code: 'precondition_failed', status: 'waiting_plan_approval', detail, requestId }
    }
    persist('ready', '')
    const scope = {
      ...binding, projectId: project.projectId, sessionId: project.sessionId, desktopSessionId: session.id, teamId: project.teamId,
      turnId, batchDelegation: true,
    }
    const caller = { kind: 'model', actorId: session.agentId, roleKind: 'commander', hostSessionId: project.sessionId }
    const receipts = []
    for (const item of tasks) receipts.push(await delegateTask(item, caller, scope))
    const accepted = receipts.every((receipt) => receipt.ok && receipt.status !== 'blocked')
    const detail = accepted ? '' : '部分分工受阻。检查各任务回执后可在原对话继续。'
    persist(accepted ? 'applied' : 'ready', detail, receipts)
    return { ok: accepted, accepted, requestId, receipts, detail, ...(accepted ? { nextAction: 'end_turn', doNotPoll: true } : { code: 'precondition_failed' }) }
  }

  const resolveProjectSessionTools = (session) => {
    if (!session) return null
    // 自由会话只拿到「请求选择项目」工具，项目会话绑定后才能读取项目资源。
    if (session.scope === 'hub') {
      const hubCwd = session.cwd || defaultCwd || process.cwd()
      return {
        cwd: hubCwd,
        allowHub: true,
        dynamicTools: [...HUB_TOOL_SCHEMAS, ...chatCollaborationSchemas],
        onToolCall: async (name, args, context = {}) => {
          const turnId = typeof context?.turnId === 'string' ? context.turnId.trim() : ''
          if (chatCollaborationNames.has(name) && turnId) return chatCollaboration(session, name, args, context)
          if (name !== 'request_project_binding') {
            return { ok: false, code: 'unauthorized', detail: '自由会话没有受管项目工具' }
          }
          if (!turnId) return { ok: false, code: 'invalid', detail: '当前会话没有活动轮次，项目选择请求被拒绝' }
          const live = sessionManager?.get?.(session.id)
          if (!live?.ok) return { ok: false, code: 'unauthorized', detail: '会话已不存在' }
          return requestProjectBinding(args, {
            kind: 'model', actorId: session.agentId, roleKind: null,
            hostSessionId: session.id, callId: null,
          }, {
            sessionId: session.id,
            desktopSessionId: session.id,
            turnId,
            agentId: session.agentId,
            hub: true,
          })
        },
      }
    }
    if (session.scope !== 'project' || !session.projectId) return null
    const project = workspaceStore.getProject(session.projectId)
    if (!project) return null
    const roleKind = roleInProject(project, session.agentId)
    const cwd = project.cwd || defaultCwd || process.cwd()
    const unauthorized = (detail) => ({ ok: false, code: 'unauthorized', detail })
    return {
      cwd,
      dynamicTools: [...projectToolsOf(project, session.projectConversation && roleKind !== 'commander' ? null : roleKind), ...projectResourceSchemas, ...chatCollaborationSchemas, ...(session.projectConversation ? [projectChatHistorySchema] : [])],
      onToolCall: async (name, args, context = {}) => {
        // 每次调用重新核对：项目仍在、席位仍在、运行绑定仍指向本项目。
        let liveProject = workspaceStore.getProject(session.projectId)
        if (!liveProject) return unauthorized('项目已不存在或当前会话已失去项目绑定')
        const turnId = typeof context?.turnId === 'string' ? context.turnId.trim() : ''
        if (!turnId) return { ok: false, code: 'invalid', detail: '当前会话没有活动轮次，受管工具调用被拒绝' }
        let liveRole = roleInProject(liveProject, session.agentId)
        if (session.roleKind && session.roleKind !== liveRole) return unauthorized('该会话的项目席位已失效')
        if (chatCollaborationNames.has(name)) return chatCollaboration(session, name, args, context)
        if (name === projectChatHistorySchema.name) {
          if (!session.projectConversation) return unauthorized('此工具限于项目对话')
          const messages = sessionManager.get(session.id).session?.messages ?? []
          const beforeTurnId = args?.beforeTurnId || turnId
          const index = messages.findIndex((message) => message.turnId === beforeTurnId)
          if (index < 0) return { ok: false, code: 'not_found', detail: '找不到此对话的指定回合。' }
          const limit = Number.isInteger(args?.limit) ? Math.max(1, Math.min(12, args.limit)) : 6
          return { ok: true, messages: messages.slice(0, index)
            .filter((message) => ['user', 'assistant'].includes(message.role) && message.origin !== 'plan-resume' && message.text)
            .slice(-limit).map(({ role, speaker, text, turnId }) => ({ role, speaker: speaker?.name, text: text.slice(0, 1800), turnId })),
          }
        }
        if (name === 'get_project_context') {
          return { ok: true, projectId: liveProject.projectId, name: liveProject.name, context: liveProject.context }
        }
        const projectResourceTool = projectResourceTools.get(name)
        if (projectResourceTool) return projectResourceTool.handler(session, args)
        if (session.projectConversation && liveProject.runId && liveRole !== 'commander') {
          return unauthorized('这条对话的接话角色可以讨论与咨询。交付仍由项目已绑定的指挥角色管理。')
        }
        if (name === 'delegate_tasks') {
          if (liveProject.runId && liveRole !== 'commander') return unauthorized('只有项目指挥者可以批量分工')
          return delegateConversationBatch(liveProject, session, args, context)
        }
        if (name === 'delegate_task' && (!liveProject.runId || (liveProject.onDemandCollaboration && liveRole === 'commander'))) {
          const prepared = prepareConversationDelegation(liveProject, session, args)
          if (!prepared.ok) return prepared
          liveProject = prepared.project
          liveRole = 'commander'
          args = { ...args, memberId: prepared.memberId }
        }
        if (!liveProject.runId) return { ok: false, code: 'precondition_failed', detail: '请先发起一项有明确执行 Agent 的委派。' }
        if (!liveRole) return unauthorized('当前会话已不在该项目席位中，请从项目页重新打开')
        const binding = runtime.getBinding(liveProject.sessionId)
        if (!binding?.teamSessionId) return unauthorized('项目运行绑定不可用，请从项目页重新打开')
        const snapshot = runtime.getStatus(binding.teamSessionId)
        const tasksList = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
        const execList = Array.isArray(snapshot?.executions) ? snapshot.executions : []
        const activeTask = tasksList
          .filter((t) => t.memberId === session.agentId && ['running', 'review'].includes(t.state))
          .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0] ?? null
        const targetTaskId = typeof args?.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : activeTask?.taskId
        const activeExec = targetTaskId
          ? execList.find((e) => e.taskId === targetTaskId && e.memberId === session.agentId
            && ['running', 'waiting_input', 'waiting_approval'].includes(e.state))
          : null
        const scope = {
          ...binding,
          sessionId: liveProject.sessionId,
          desktopSessionId: session.id,
          projectId: liveProject.projectId,
          teamId: liveProject.teamId,
          roleKind: liveRole,
          memberId: session.agentId,
          turnId,
          ...(context?.resumeOf && typeof context.resumeOf === 'object'
            ? { resumeOf: context.resumeOf, delegationTurnId: String(context.resumeOf.sourceTurnId || turnId) }
            : {}),
          ...(targetTaskId ? { taskId: targetTaskId } : {}),
          ...(activeExec?.executionId ? { executionId: activeExec.executionId } : {}),
        }
        return executeMemberToolCall(runtime, scope, name, args, memberToolDeps)
      },
    }
  }

  const sessionManager = createDesktopSessionManager({
    stateDir,
    connectorRegistry,
    catalog,
    defaultCwd,
    resolveAgentConnector: resolveAgentConnectorId,
    resolveProjectTools: resolveProjectSessionTools,
    resolveConversationTurn: (session, input) => {
      const project = session.projectConversation ? workspaceStore.getProject(session.projectId) : null
      const directRole = session.scope === 'hub' ? workspaceStore.getConversationRole(session.agentId) : null
      if (!session.projectConversation && !directRole) return null
      if (session.projectConversation && !project) return { ok: false, code: 'not_found', detail: '项目不存在。' }
      const original = input.origin === 'plan-resume' && input.resumeOf
        ? session.messages.find((message) => message.turnId === input.resumeOf.sourceTurnId && message.role === 'user')
        : null
      const participant = findAgent(directRole?.id || original?.recipient?.id || projectDefaultRoleId(project))
      if (!participant) return { ok: false, code: 'not_found', detail: '请在项目设置选择可用的默认角色。' }
      const selected = resolveProjectMentions(input.text, input.mentions, collaborationAgents())
      if (!selected.ok) return selected
      const mentions = original?.mentions ?? selected.mentions
      const rules = [
        participant.roleDuties && `Your Concerto role is ${participant.name}. Duties: ${participant.roleDuties}`,
        project && 'This is a project conversation. Read project context and past conversation on demand. Do not modify the project checkout directly.',
        directRole && 'This is a standalone role conversation. For changes that need another Agent, request the project through the project binding tool.',
        'For questions addressed to another role, use consult_agent. For project changes, use managed delegation and preserve each named participant.',
        'A role at the beginning of a question is ordinarily the person the user wants to hear from. If the speaker is that role, reply directly.',
        'Use the requested sequence. For a consultation needed to make this turn’s plan, use requiredForPlan. Respect plan approval and independent review.',
        'If a named role is unavailable or returns an error, report it. Do not retry that request or substitute someone without the user’s choice.',
        projectMentionInstructions(mentions),
      ].filter(Boolean).join('\n')
      return {
        ok: true, mentions: selected.mentions, model: participant.roleModel, duties: participant.roleDuties,
        speaker: { id: participant.id, name: participant.name, avatar: participant.avatar, agentId: participant.baseAgentId ?? participant.id },
        prompt: `${rules}\n\nUser message:\n${input.text.trim()}`,
      }
    },
    logger,
  })

  const planResume = createPlanResumeCoordinator({
    runtime,
    sessionManager,
    listProjects: () => workspaceStore.listProjects(),
    triggerAutoCascade,
    logger,
  })
  const unsubscribePlanResume = sessionManager.subscribe((event) => {
    if (event?.type !== 'turn.completed' || !event.sessionId) return
    planResume.retrySession(event.sessionId).catch((error) => logger?.warn?.('[plan-resume] retry failed', String(error?.message || error)))
  })

  /* ------------------------------------------------------------------ */
  /* Phase 6 · 第三步：委派任务卡、成果与自由会话选项目                    */
  /* ------------------------------------------------------------------ */

  const CARD_SUMMARY_MAX = 600
  const CARD_HISTORY_MAX = 8
  const CARD_REVIEW_REASON_MAX = 400

  const shortCardText = (value, max) => {
    const text = typeof value === 'string' ? value : ''
    return text.length > max ? `${text.slice(0, max)}…` : text
  }

  const artifactTypeOf = (entry) => String(
    entry?.type || (typeof entry?.ref === 'string' ? entry.ref.split(':')[0] : '') || 'view',
  )

  /**
   * 只投影固定版本元数据。图表正文永远不进入聊天卡；展开时才走受管读取。
   */
  const viewArtifactOf = (entry, viewsById = new Map()) => {
    if (!entry || typeof entry !== 'object') return null
    if (entry.kind === 'view' && entry.id && Number.isInteger(entry.version)) {
      const type = artifactTypeOf(entry)
      const title = String(entry.title || viewsById.get(String(entry.id))?.title || entry.id)
      return {
        kind: 'view',
        type,
        id: String(entry.id),
        version: entry.version,
        ref: `${type}:${entry.id}@v${entry.version}`,
        title,
        label: `${title} v${entry.version}`,
      }
    }
    if (entry.kind === 'file') {
      return {
        kind: 'file',
        ref: String(entry.ref || entry.location || ''),
        location: String(entry.location || entry.ref || ''),
        bytes: Number(entry.bytes || 0),
        sha256: String(entry.sha256 || ''),
        label: String(entry.location || entry.ref || '文件成果'),
      }
    }
    if (entry.kind === 'event') return { kind: 'event', ref: String(entry.ref || ''), label: '执行事件证据' }
    return null
  }

  const artifactsFromResult = (result, viewsById = new Map()) => {
    const artifacts = []
    const issues = []
    const evidence = Array.isArray(result?.delivery?.evidence) ? result.delivery.evidence : []
    for (const entry of evidence) {
      if (entry?.kind === 'view' && entry.id && !Number.isInteger(entry.version)) {
        issues.push({
          kind: 'view',
          type: artifactTypeOf(entry),
          id: String(entry.id),
          ref: String(entry.ref || `${artifactTypeOf(entry)}:${entry.id}`),
          reason: 'latest_only',
        })
        continue
      }
      const artifact = viewArtifactOf(entry, viewsById)
      if (artifact) artifacts.push(artifact)
    }
    if (artifacts.length === 0 && Array.isArray(result?.artifactRefs)) {
      for (const ref of result.artifactRefs.slice(0, 20)) {
        const fixed = typeof ref === 'string' ? /^([a-zA-Z]+):([^@]+)@v(\d+)$/.exec(ref) : null
        if (fixed) {
          const title = String(viewsById.get(fixed[2])?.title || fixed[2])
          artifacts.push({
            kind: 'view',
            type: fixed[1],
            id: fixed[2],
            version: Number(fixed[3]),
            ref,
            title,
            label: `${title} v${fixed[3]}`,
          })
          continue
        }
        const latest = typeof ref === 'string' ? /^([a-zA-Z]+):([^@\s]+)$/.exec(ref) : null
        if (latest) {
          if (latest[1] === 'diagram') {
            issues.push({ kind: 'view', type: 'diagram', id: latest[2], ref, reason: 'latest_only' })
            continue
          }
        }
        if (typeof ref === 'string' && ref) artifacts.push({ kind: 'file', ref, location: ref, label: ref })
      }
    }
    return { artifacts, issues }
  }

  const executionSummaryOf = (execution) => {
    if (!execution) return null
    return {
      executionId: execution.executionId || null,
      memberId: execution.memberId || null,
      connectorId: execution.connectorId || null,
      state: execution.state || null,
      attempt: Number.isInteger(execution.attempt) ? execution.attempt : null,
      createdAt: execution.createdAt || null,
      updatedAt: execution.updatedAt || null,
      planRef: execution.planRef || null,
      worktreePath: execution.worktree?.path || null,
      verification: verificationOf(execution.verification),
    }
  }

  const verificationOf = (value) => {
    if (!value || typeof value.command !== 'string' || !value.command.trim()) return null
    return {
      command: value.command,
      exitCode: Number.isInteger(value.exitCode) ? value.exitCode : null,
      ok: value.ok === true,
      timedOut: value.timedOut === true,
      durationMs: Number.isFinite(value.durationMs) ? value.durationMs : null,
      ranAt: value.ranAt || null,
      executionId: value.executionId || null,
    }
  }

  const reviewOf = (value, fallbackResultId = null) => {
    if (!value) return null
    return {
      reviewId: value.reviewId || null,
      verdict: value.verdict || null,
      reason: shortCardText(value.reason || '', CARD_REVIEW_REASON_MAX),
      at: value.at || null,
      autoAccepted: value.autoAccepted === true,
      memberId: value.actor?.id ?? value.memberId ?? null,
      resultId: value.resultId || fallbackResultId || null,
      executionId: value.executionId || value.reviewExecutionId || null,
      evidenceRefs: Array.isArray(value.evidenceRefs) ? value.evidenceRefs.slice(0, 12) : [],
      pinnedObjectVersions: Array.isArray(value.pinnedObjectVersions)
        ? value.pinnedObjectVersions.slice(0, 8).map((item) => ({
          type: item.type || null,
          id: item.id || null,
          version: item.version ?? null,
          title: item.title || null,
        }))
        : [],
    }
  }

  const diagramEntriesOf = (task, tasksById, viewsById) => {
    const diagrams = []
    const issues = []
    const seen = new Set()
    const addTask = (owner, source) => {
      if (!owner) return
      const { artifacts, issues: taskIssues } = artifactsFromResult(owner.result, viewsById)
      for (const artifact of artifacts) {
        if (artifact.kind !== 'view' || artifact.type !== 'diagram' || seen.has(artifact.ref)) continue
        seen.add(artifact.ref)
        diagrams.push({
          type: 'diagram',
          id: artifact.id,
          version: artifact.version,
          ref: artifact.ref,
          title: artifact.title || artifact.id,
          source,
          sourceTaskId: owner.taskId,
          sourceTaskTitle: owner.title || owner.taskId,
        })
      }
      for (const issue of taskIssues) {
        if (issue.type !== 'diagram') continue
        issues.push({ ...issue, source, sourceTaskId: owner.taskId, sourceTaskTitle: owner.title || owner.taskId })
      }
    }
    addTask(task, '本任务交付')
    const visited = new Set([task.taskId])
    const queue = Array.isArray(task.dependsOn) ? [...task.dependsOn] : []
    while (queue.length > 0) {
      const depId = queue.shift()
      if (!depId || visited.has(depId)) continue
      visited.add(depId)
      const dep = tasksById.get(depId)
      if (!dep) continue
      if (dep.state === 'completed') addTask(dep, `前置任务「${dep.title || dep.taskId}」`)
      for (const parentId of dep.dependsOn ?? []) {
        if (parentId && !visited.has(parentId)) queue.push(parentId)
      }
    }
    return { diagrams, issues }
  }

  const deliveryHistoryOf = (task, executionsById, viewsById) => {
    const events = Array.isArray(task.deliveryHistory)
      ? task.deliveryHistory
      : (Array.isArray(task.events) ? task.events : [])
    const reviewsByResult = new Map()
    const reviewsByExecution = new Map()
    const verificationsByExecution = new Map()
    for (const event of events) {
      if (event?.type === 'review.submitted') {
        const review = event.payload?.review
        if (!review) continue
        if (review.resultId) reviewsByResult.set(review.resultId, review)
        if (review.executionId) reviewsByExecution.set(review.executionId, review)
      }
      if (event?.type === 'verification.passed' || event?.type === 'verification.failed') {
        const verification = verificationOf(event.payload)
        if (verification?.executionId) verificationsByExecution.set(verification.executionId, verification)
      }
    }
    const history = []
    for (const event of events) {
      if (event?.type !== 'result.submitted') continue
      const result = event.payload?.result
      if (!result?.resultId || result.resultId === task.result?.resultId) continue
      const { artifacts, issues } = artifactsFromResult(result, viewsById)
      const execution = executionSummaryOf(executionsById.get(result.executionId))
      history.push({
        resultId: result.resultId,
        executionId: result.executionId || null,
        summary: shortCardText(result.summary || '', 360),
        summaryTruncated: String(result.summary || '').length > 360,
        at: result.at || event.recordedAt || null,
        artifacts,
        issues,
        execution,
        verification: verificationsByExecution.get(result.executionId) || execution?.verification || null,
        review: reviewOf(
          reviewsByResult.get(result.resultId) || reviewsByExecution.get(result.executionId),
          result.resultId,
        ),
      })
    }
    history.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
    return {
      history: history.slice(-CARD_HISTORY_MAX),
      historyTruncated: history.length > CARD_HISTORY_MAX,
    }
  }

  const delegationCardOf = (
    task,
    projectId,
    projectName = '',
    tasksById = new Map(),
    executionsById = new Map(),
    viewsById = new Map(),
  ) => {
    const source = task.delegationSource || {}
    const waitingOn = (task.dependsOn ?? []).filter((id) => tasksById.get(id)?.state !== 'completed')
    const { artifacts, issues } = artifactsFromResult(task.result, viewsById)
    const { diagrams, issues: diagramIssues } = diagramEntriesOf(task, tasksById, viewsById)
    const { history, historyTruncated } = deliveryHistoryOf(task, executionsById, viewsById)
    const currentVerification = verificationOf(task.lastVerification)
    return {
      taskId: task.taskId,
      projectId,
      projectName: projectName || projectId,
      turnId: source.turnId || null,
      externalClient: source.externalClient || null,
      externalRequestId: source.externalRequestId || null,
      title: task.title || task.taskId,
      memberId: task.memberId || task.preferredMemberId || null,
      state: task.state,
      viewState: task.viewState || null,
      ...(task.workerChannel === 'mcp' ? {
        workerChannel: 'mcp',
        claimState: task.claimState || null,
        claimedAt: task.claimedAt || null,
        claimedBy: task.claimedBy || null,
      } : {}),
      executionId: task.executionId || null,
      execution: executionSummaryOf(executionsById.get(task.executionId)),
      blockedReason: task.blockedReason || null,
      gate: waitingOn.length > 0 ? 'dependency' : (task.state === 'pending' ? 'queued' : null),
      waitingOn,
      progress: (task.progress ?? []).slice(-5).map((item) => ({
        label: shortCardText(item.note || item.phase || '', 160),
        at: item.at || null,
      })).filter((item) => item.label),
      attempt: Number.isInteger(task.attempt) ? task.attempt : 0,
      updatedAt: task.updatedAt || null,
      ...(task.result ? {
        result: {
          resultId: task.result.resultId,
          summary: shortCardText(task.result.summary || '', CARD_SUMMARY_MAX),
          summaryTruncated: String(task.result.summary || '').length > CARD_SUMMARY_MAX,
          at: task.result.at || null,
          artifactRefs: Array.isArray(task.result.artifactRefs) ? task.result.artifactRefs.slice(0, 20) : [],
        },
      } : {}),
      artifacts,
      artifactIssues: issues,
      diagrams,
      diagramIssues,
      history,
      historyTruncated,
      verification: currentVerification && (!currentVerification.executionId || currentVerification.executionId === task.executionId)
        ? currentVerification
        : null,
      ...(task.review ? { review: reviewOf(task.review, task.result?.resultId) } : {}),
      reviewFeedback: Array.isArray(task.reviewFeedback)
        ? task.reviewFeedback.slice(-5).map((item) => ({
          feedbackId: item.feedbackId,
          status: item.status,
          text: String(item.text || '').slice(0, 400),
          version: item.version ?? null,
        }))
        : [],
    }
  }

  const projectDelegationCards = (project, includesTask) => {
    if (!project?.runId) return []
    const snapshot = runtime.getStatus(project.runId)
    if (!snapshot) return []
    const tasksById = new Map((snapshot.tasks ?? []).map((task) => [task.taskId, task]))
    const executionsById = new Map((snapshot.executions ?? []).map((execution) => [execution.executionId, execution]))
    const viewsById = new Map((snapshot.viewObjects ?? []).map((view) => [view.id, view]))
    return (snapshot.tasks ?? [])
      .filter(includesTask)
      .map((task) => delegationCardOf(task, project.projectId, project.name, tasksById, executionsById, viewsById))
      .sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
  }

  const listDelegationCards = (session) => {
    if (session?.scope !== 'project') return []
    return projectDelegationCards(workspaceStore.getProject(session.projectId),
      (task) => task.delegationSource?.desktopSessionId === session.id)
  }

  const readProjectHistory = (sessionId) => {
    const session = sessionManager.get(sessionId)?.session
    const project = session?.scope === 'project' ? workspaceStore.getProject(session.projectId) : null
    if (!project) return { ok: false, code: 'not_found', detail: '当前对话未绑定项目' }
    const origins = new Map()
    const cards = projectDelegationCards(project, (task) => {
      const source = task.delegationSource
      if (!source?.desktopSessionId || !source.turnId) return true
      if (!origins.has(source.desktopSessionId)) {
        const chat = sessionManager.get(source.desktopSessionId)?.session
        const turns = chat?.projectId === project.projectId
          ? chat.messages.filter((msg) => msg.role === 'user' && msg.origin !== 'plan-resume').map((msg) => msg.turnId)
          : []
        origins.set(source.desktopSessionId, new Set(turns))
      }
      return !origins.get(source.desktopSessionId).has(source.turnId)
    })
    return { ok: true, cards: cards.reverse() }
  }

  /** GET 会话时按持久 Runtime 事实重建卡片；卡片不复制正文，也不新增第二份任务记录。 */
  const decorateSession = (session) => {
    if (!session) return session
    const cards = listDelegationCards(session)
    const advice = consultations.forSession(session.id)
    if (!cards.length && !advice.length) return session
    const byTurn = new Map()
    for (const card of cards) {
      if (!card.turnId) continue
      const list = byTurn.get(card.turnId) ?? []
      list.push(card)
      byTurn.set(card.turnId, list)
    }
    return {
      ...session,
      messages: (session.messages ?? []).map((message) => {
        if (message.role !== 'user') return message
        const delegations = byTurn.get(message.turnId)
        const consultationCards = advice.filter((record) => record.messageId === message.id)
        return {
          ...message,
          ...(delegations ? { delegations } : {}),
          ...(consultationCards.length ? { consultations: consultationCards } : {}),
        }
      }),
    }
  }

  const readDesktopSession = (sessionId) => {
    const out = sessionManager.get(sessionId)
    if (!out?.ok) return out
    const project = out.session.scope === 'project' ? workspaceStore.getProject(out.session.projectId) : null
    return { ...out, session: decorateSession(out.session), ...(project ? { project } : {}) }
  }

  const bindingCandidatesFor = (agentId) => workspaceStore.listProjects()
    .filter((project) => canTransferToProject(project, agentId))
    .map((project) => ({
      projectId: project.projectId,
      name: project.name,
      cwd: project.cwd,
      workerCount: project.roster?.workers?.length ?? 0,
      reviewerCount: project.roster?.reviewers?.length ?? 0,
    }))

  const publishBindingRequest = (sessionId, messageId, turnId, request) => {
    sessionManager.publish({ type: 'binding.requested', sessionId, turnId, messageId, request })
  }

  const canTransferToProject = (project, agentId) => (
    project.runId ? project.roster?.commander === agentId : !!findAgent(agentId)?.capabilities.canLead
  )

  const requestProjectBinding = (args = {}, caller = {}, scope = {}) => {
    const sessionId = String(scope?.sessionId ?? '').trim()
    const turnId = String(scope?.turnId ?? '').trim()
    if (!sessionId || !turnId || scope?.hub !== true) {
      return { ok: false, code: 'unauthorized', detail: '项目选择请求只能由自由会话提出' }
    }
    const found = sessionManager.get(sessionId)
    if (!found?.ok) return { ok: false, code: 'not_found', detail: '会话不存在' }
    const session = found.session
    if (session.scope !== 'hub' || session.agentId !== scope.agentId) {
      return { ok: false, code: 'unauthorized', detail: '当前会话没有提出项目选择的权限' }
    }
    const message = (session.messages ?? []).find((m) => m.role === 'user' && m.turnId === turnId)
    if (!message) return { ok: false, code: 'not_found', detail: '找不到本轮用户消息' }
    const requestId = `bind-${createHash('sha256').update(`${sessionId}\0${turnId}`).digest('hex').slice(0, 16)}`
    const existing = message.bindingRequest
    if (existing?.requestId === requestId) {
      if (existing.status === 'applied') return { ok: true, needsProjectBinding: true, replayed: true, request: existing }
      const refreshed = { ...existing, reason: String(args?.reason || '').slice(0, 400), updatedAt: new Date().toISOString() }
      sessionManager.updateMessage(sessionId, message.id, { bindingRequest: refreshed })
      publishBindingRequest(sessionId, message.id, turnId, refreshed)
      return { ok: true, needsProjectBinding: true, request: refreshed }
    }
    const candidates = bindingCandidatesFor(session.agentId)
    const request = {
      requestId,
      sessionId,
      turnId,
      messageId: message.id,
      text: message.text,
      reason: String(args?.reason || '').slice(0, 400),
      status: 'pending',
      candidates,
      createdAt: new Date().toISOString(),
    }
    const updated = sessionManager.updateMessage(sessionId, message.id, { bindingRequest: request })
    if (!updated.ok) return updated
    publishBindingRequest(sessionId, message.id, turnId, request)
    return { ok: true, needsProjectBinding: true, request }
  }

  async function confirmProjectBinding({ sessionId, requestId, projectId } = {}) {
    const sid = String(sessionId || '').trim()
    const rid = String(requestId || '').trim()
    const pid = String(projectId || '').trim()
    if (!sid || !rid || !pid) return { ok: false, code: 'invalid', detail: 'sessionId, requestId and projectId are required' }
    const found = sessionManager.get(sid)
    if (!found?.ok) return found
    const session = found.session
    if (session.scope !== 'hub') return { ok: false, code: 'unauthorized', detail: '只有自由会话可以转交到项目' }
    const message = (session.messages ?? []).find((m) => m.bindingRequest?.requestId === rid)
    if (!message) return { ok: false, code: 'not_found', detail: '该次项目选择请求已不存在' }
    const request = message.bindingRequest
    if (request.status === 'applied' && request.result?.projectSessionId) {
      return { ok: true, replayed: true, ...request.result }
    }
    const project = workspaceStore.getProject(pid)
    if (!project) return { ok: false, code: 'not_found', detail: '项目已不存在' }
    if (!canTransferToProject(project, session.agentId)) {
      return { ok: false, code: 'unauthorized', detail: '当前 Agent 无法在该项目受管委派。' }
    }
    if (request.status !== 'pending') {
      return { ok: false, code: 'conflict', detail: `请求当前状态为 ${request.status}，请刷新会话后重试` }
    }
    const opened = sessionManager.openOrCreate({
      agentId: session.agentId,
      scope: 'project',
      projectId: project.projectId,
      roleKind: project.runId ? 'commander' : null,
      cwd: project.cwd,
    })
    if (!opened?.ok) return opened
    const projectSession = opened.session
    const sent = sessionManager.sendMessage(projectSession.id, { text: request.text, transferId: rid })
    if (!sent?.ok) {
      return {
        ok: false, code: sent?.code || 'conflict', detail: sent?.detail || '项目会话暂不能接收消息',
        projectId: project.projectId, projectSessionId: projectSession.id, status: request.status,
      }
    }
    const result = {
      projectId: project.projectId,
      projectSessionId: projectSession.id,
      projectSessionReused: opened.reused === true,
      turnId: sent.turnId,
      messageId: sent.userMessage?.id ?? null,
    }
    const applied = {
      ...request,
      status: 'applied',
      result,
      updatedAt: new Date().toISOString(),
    }
    sessionManager.updateMessage(sid, message.id, { bindingRequest: applied })
    sessionManager.publish({ type: 'binding.applied', sessionId: sid, turnId: request.turnId, messageId: message.id, request: applied })
    return { ok: true, replayed: false, ...result }
  }

  async function continueDelegation({ sessionId, requestId } = {}) {
    const sid = String(sessionId || '').trim()
    const rid = String(requestId || '').trim()
    const found = sessionManager.get(sid)
    if (!found?.ok) return found
    let session = found.session
    if (session.scope !== 'project' || !session.projectId) {
      return { ok: false, code: 'unauthorized', detail: '只有项目指挥者会话可以继续委派' }
    }
    const message = (session.messages ?? []).find((m) => m.delegationRequest?.requestId === rid)
    if (!message) return { ok: false, code: 'not_found', detail: '该次委派请求已不存在' }
    if (session.projectConversation && message.recipient?.id) session = { ...session, agentId: message.recipient.id }
    const request = message.delegationRequest
    const project = workspaceStore.getProject(session.projectId)
    if (!project) return { ok: false, code: 'unauthorized', detail: '项目已不存在' }
    if (project.roster?.commander !== session.agentId) {
      return { ok: false, code: 'unauthorized', detail: '当前会话在项目中不是指挥者，不能继续委派' }
    }
    const binding = runtime.getBinding(project.sessionId)
    if (!binding?.teamSessionId || binding.roleKind !== 'commander' || binding.memberId !== session.agentId) {
      return { ok: false, code: 'unauthorized', detail: '会话运行绑定已失效，请从项目页重新打开' }
    }
    if (request.tasks) return delegateConversationBatch(project, session, request, { turnId: request.turnId })
    const scope = {
      ...binding,
      sessionId: project.sessionId,
      desktopSessionId: session.id,
      projectId: project.projectId,
      teamId: project.teamId,
      roleKind: 'commander',
      memberId: session.agentId,
      turnId: request.turnId,
    }
    const receipt = await delegateTask({
      memberId: request.memberId,
      title: request.title,
      objective: request.objective,
      acceptance: request.acceptance,
      constraints: request.constraints,
      dependsOn: request.dependsOn,
    }, { kind: 'member', id: session.agentId, role: 'commander' }, scope)
    if (receipt?.taskId) {
      return receipt
    }
    if (receipt?.status === 'waiting_plan_approval') {
      const updatedRequest = {
        ...request,
        status: 'waiting_plan_approval',
        detail: receipt.detail,
        planGate: runtime.getStatus(binding.teamSessionId)?.planGate ?? null,
        updatedAt: new Date().toISOString(),
      }
      sessionManager.updateMessage(sid, message.id, { delegationRequest: updatedRequest })
      sessionManager.publish({
        type: 'delegation.request.updated', sessionId: sid, turnId: request.turnId, messageId: message.id, request: updatedRequest,
      })
    }
    return receipt
  }

  const delegationRelayTimers = new Map()
  const relayDelegationCards = (teamSessionId) => {
    const snapshot = runtime.getStatus(teamSessionId)
    if (!snapshot) return
    const bySession = new Map()
    const tasksById = new Map((snapshot.tasks ?? []).map((task) => [task.taskId, task]))
    const executionsById = new Map((snapshot.executions ?? []).map((execution) => [execution.executionId, execution]))
    const viewsById = new Map((snapshot.viewObjects ?? []).map((view) => [view.id, view]))
    const projectsById = new Map(workspaceStore.listProjects().map((project) => [project.projectId, project]))
    for (const task of snapshot.tasks ?? []) {
      const source = task.delegationSource
      if (!source?.desktopSessionId) continue
      const list = bySession.get(source.desktopSessionId) ?? []
      list.push(delegationCardOf(
        task,
        source.projectId,
        projectsById.get(source.projectId)?.name || source.projectId,
        tasksById,
        executionsById,
        viewsById,
      ))
      bySession.set(source.desktopSessionId, list)
    }
    for (const [sid, cards] of bySession) {
      sessionManager.publish({ type: 'delegation.updated', sessionId: sid, cards })
    }
  }
  const scheduleDelegationRelay = (teamSessionId) => {
    if (delegationRelayTimers.has(teamSessionId)) return
    const timer = setTimeout(() => {
      delegationRelayTimers.delete(teamSessionId)
      try { relayDelegationCards(teamSessionId) } catch (error) {
        logger?.warn?.('[delegation-relay]', String(error?.message || error))
      }
    }, 60)
    timer.unref?.()
    delegationRelayTimers.set(teamSessionId, timer)
  }

  const markDelegationRequestsAfterPlan = (teamSessionId) => {
    const project = workspaceStore.listProjects().find((item) => item.runId === teamSessionId)
    if (!project) return
    const planGate = runtime.getStatus(teamSessionId)?.planGate ?? null
    for (const summary of sessionManager.list({ projectId: project.projectId, scope: 'project' })) {
      const full = sessionManager.get(summary.id)?.session
      for (const message of full?.messages ?? []) {
        const request = message.delegationRequest
        if (!request || request.status !== 'waiting_plan_approval') continue
        const updated = {
          ...request, status: 'ready', planGate, updatedAt: new Date().toISOString(),
        }
        sessionManager.updateMessage(summary.id, message.id, { delegationRequest: updated })
        sessionManager.publish({
          type: 'delegation.request.updated',
          sessionId: summary.id,
          turnId: request.turnId,
          messageId: message.id,
          request: updated,
        })
      }
    }
  }

  runtime.subscribe((event) => {
    if (!event?.teamSessionId) return
    if (event.type === 'plan.approved') markDelegationRequestsAfterPlan(event.teamSessionId)
    if (event.taskId) scheduleDelegationRelay(event.teamSessionId)
  })

  const bindAgentProtocol = async (agentId, input = {}) => {
    const cleanId = String(agentId ?? '').trim()
    const target = catalog.find((item) => item.id === cleanId)
    if (!target) return { ok: false, code: 'not_found', detail: `未识别的桌面端 "${cleanId}"` }
    const cid = agentProtoConnectorId(cleanId)
    const checked = validateCustomConnectorInput({
      ...input,
      id: cid,
      displayName: (typeof input.displayName === 'string' && input.displayName.trim()) ? input.displayName.trim() : target.name,
    }, new Set())
    if (!checked.ok) return checked
    try {
      const saved = agentProtocolStore.upsert(checked.record, {
        secretApiKey: checked.secretApiKey,
        clearApiKey: checked.clearApiKey,
      })
      connectorRegistry.upsert(buildCustomConnectorAdapter(saved, {
        defaultCwd,
        apiKey: agentProtocolStore.resolveApiKey(saved.id),
      }))
      sessionManager.invalidateProbe(cleanId)
      const probe = await sessionManager.probeAgent({ agentId: cleanId, forceRefresh: true })
      return { ok: true, agentId: cleanId, connectorId: cid, binding: saved, probe }
    } catch (error) {
      return { ok: false, code: 'invalid', detail: String(error?.message || error) }
    }
  }

  const clearAgentProtocol = async (agentId) => {
    const cleanId = String(agentId ?? '').trim()
    const target = catalog.find((item) => item.id === cleanId)
    if (!target) return { ok: false, code: 'not_found', detail: `未识别的桌面端 "${cleanId}"` }
    const cid = agentProtoConnectorId(cleanId)
    agentProtocolStore.remove(cid)
    connectorRegistry.unregister(cid)
    sessionManager.invalidateProbe(cleanId)
    const probe = await sessionManager.probeAgent({ agentId: cleanId, forceRefresh: true })
    return { ok: true, agentId: cleanId, cleared: true, probe }
  }

  const findBaseAgent = (agentId) => {
    const id = String(agentId ?? '').trim()
    const builtin = catalog.find((item) => item.id === id)
    if (builtin) {
      const overrideId = agentProtoConnectorId(id)
      const binding = agentProtocolStore.get(overrideId)
      return binding ? { ...builtin, connectorId: overrideId, protocolBinding: binding } : builtin
    }
    const custom = customConnectorStore.list().find((rec) => rec.id === id)
    if (!custom) return null
    return {
      id: custom.id,
      name: custom.displayName,
      tier: 'primary',
      category: 'ide',
      capabilities: { mcp: false, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
      connectorId: custom.id,
      customConnector: true,
      customMode: custom.mode,
      unifiedSession: true,
      nativeEmbedding: false,
      dispatchable: true,
      note: custom.mode === 'api'
        ? `自定义 OpenAI API 接入：${custom.model} @ ${custom.baseUrl}`
        : `自定义本地 ${custom.mode === 'acp' ? 'ACP 协议' : 'CLI'} 接入：${custom.command}`,
    }
  }

  const findAgent = (agentId) => {
    const role = workspaceStore.getConversationRole(agentId)
    if (!role) return findBaseAgent(agentId)
    const base = findBaseAgent(role.agentId)
    return base ? {
      ...base, id: role.id, name: role.name, baseAgentId: role.agentId, avatar: role.avatar,
      roleDuties: role.duties, roleModel: role.model, nativeEmbedding: false, launchable: false,
      connectorId: resolveAgentConnectorId(role.id),
      ...(base.category === 'work_mcp' ? { dispatchable: false } : {}),
    } : null
  }

  function projectDefaultRoleId(project) {
    return project?.defaultRoleId || project?.roster?.commander || workspaceStore.getDefaultRoleId()
      || catalog.find((agent) => agent.capabilities.canLead && connectorRegistry.get(resolveAgentConnectorId(agent.id)))?.id || ''
  }

  const agentToMember = (agentId, roleKind) => {
    const agent = findAgent(agentId)
    if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
    if (agent.dispatchable === false) {
      return { ok: false, code: 'invalid', detail: `${agent.name} 当前为只展示端（dispatchable=false），不可派发席位` }
    }
    if (roleKind === 'commander' && agent.capabilities.canLead !== true) {
      return { ok: false, code: 'invalid', detail: `${agent.name} 不支持指挥者席位` }
    }
    if (roleKind === 'worker' && agent.capabilities.canWork !== true) {
      return { ok: false, code: 'invalid', detail: `${agent.name} 不支持工作者席位` }
    }
    if (roleKind === 'reviewer' && agent.capabilities.canReview !== true) {
      return { ok: false, code: 'invalid', detail: `${agent.name} 不支持审查者席位` }
    }
    return {
      ok: true,
      member: {
        id: agent.id,
        roleKind,
        source: 'external',
        connector: agent.connectorId || agent.id,
        ...(agent.category === 'work_mcp' && agent.capabilities?.mcp === true ? { workerChannel: 'mcp' } : {}),
        persona: agent.roleDuties || agent.note,
        ...(agent.roleModel ? { model: agent.roleModel } : {}),
        toolProfile: roleKind === 'commander' ? 'none' : (roleKind === 'reviewer' ? 'readonly' : 'coding'),
      },
    }
  }

  const buildTeamFromRoster = (teamId, name, roster) => {
    const commander = agentToMember(roster.commander, 'commander')
    if (!commander.ok) return { ok: false, code: 'invalid', detail: `指挥者席位：${commander.detail}` }
    const members = []
    for (const workerId of roster.workers ?? []) {
      const built = agentToMember(workerId, 'worker')
      if (!built.ok) return { ok: false, code: 'invalid', detail: `工作者席位：${built.detail}` }
      members.push(built.member)
    }
    for (const reviewerId of roster.reviewers ?? []) {
      const built = agentToMember(reviewerId, 'reviewer')
      if (!built.ok) return { ok: false, code: 'invalid', detail: `审查者席位：${built.detail}` }
      members.push(built.member)
    }
    if (members.filter((m) => m.roleKind === 'worker').length === 0) {
      return { ok: false, code: 'invalid', detail: '至少需要 1 位工作者' }
    }
    const seen = new Set()
    for (const member of [commander.member, ...members]) {
      if (seen.has(member.id)) {
        return { ok: false, code: 'invalid', detail: `桌面端 "${member.id}" 被重复编排，单实例无法同时坐两个席位` }
      }
      seen.add(member.id)
    }
    return {
      ok: true,
      team: {
        id: teamId,
        name,
        commander: commander.member,
        members,
        policyRequiresReview: members.some((m) => m.roleKind === 'reviewer'),
      },
    }
  }

  const uniqueTeamId = (name) => {
    const slug = String(name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'project'
    const base = slug.slice(0, 48)
    let candidate = base
    let seq = 2
    while (store.getTeam(candidate)) {
      candidate = `${base}-${seq}`
      seq += 1
    }
    return candidate
  }

  const prepareConversationDelegation = (project, session, input) => {
    if (![input?.title, input?.objective].every((text) => typeof text === 'string' && text.trim())
      || !Array.isArray(input.acceptance) || !input.acceptance.some((item) => typeof item === 'string' && item.trim())) {
      return { ok: false, code: 'invalid', detail: '委派需要标题、目标和至少一条验收条件。' }
    }
    const agents = collaborationAgents().filter((agent) => agent.projectWork)
    const target = findCollaborationAgent(agents, input.memberId)
    if (!target.ok) return target
    const memberId = target.agent.id
    const worker = agentToMember(memberId, 'worker')
    if (!worker.ok) return worker
    if (memberId === session.agentId) return { ok: false, code: 'invalid', detail: '请选择另一位 Agent 执行。' }

    const reviewer = input.reviewerId ? findCollaborationAgent(collaborationAgents(), input.reviewerId) : null
    if (reviewer && !reviewer.ok) return reviewer
    const reviewerId = reviewer?.agent.id || ''
    if (!project.runId) {
      if (workspaceStore.isAutomationPaused()) return { ok: false, code: 'precondition_failed', detail: '全局自动唤醒已暂停。' }
      if (input.dependsOn?.length) return { ok: false, code: 'invalid', detail: '项目尚无前置任务。' }
      if (config.policyRequiresReview && !reviewerId) return { ok: false, code: 'precondition_failed', detail: '当前策略需要独立审查，请先确认审查 Agent。' }
      const roster = { commander: session.agentId, workers: [memberId], reviewers: reviewerId ? [reviewerId] : [] }
      const teamId = `conversation-${project.projectId}`
      const built = buildTeamFromRoster(teamId, project.name, roster)
      if (!built.ok) return built
      for (const member of [built.team.commander, ...built.team.members]) {
        member.connector = resolveAgentConnectorId(member.id)
      }
      let record = store.getTeam(teamId)
      if (!record) {
        const saved = store.saveTeam({ team: built.team })
        if (!saved.ok) return { ok: false, code: saved.body?.code || 'invalid', detail: saved.body?.detail || '无法保存项目协作运行。' }
        record = store.getTeam(teamId)
      }
      if (record.team.commander.id !== session.agentId
        || !record.team.members.some((member) => member.id === memberId && member.roleKind === 'worker')
        || (record.team.members.find((member) => member.roleKind === 'reviewer')?.id || '') !== reviewerId) {
        return { ok: false, code: 'conflict', detail: '项目已有不同的协作准备记录，请使用原请求继续。' }
      }
      const sessionId = `desk-${project.projectId}`
      const runId = `run-${sessionId}`
      const bound = runtime.bindSession(sessionId, runId, {
        ...commanderMetadata(record, project.projectId, project.cwd),
        onDemandCollaboration: true,
      })
      if (!bound.ok) return bound
      setSession(sessionId, { id: sessionId, header: { cwd: project.cwd } })
      const updated = workspaceStore.updateProject(project.projectId, { teamId, sessionId, runId, roster, onDemandCollaboration: true })
      if (!updated.ok) return updated
      if (session.id) {
        const role = sessionManager.bindProjectRole(session.id, project.projectId, 'commander')
        if (!role.ok) return role
        sessionManager.publish({ type: 'project.collaboration.bound', sessionId: session.id, project: updated.project })
      }
      return { ok: true, project: updated.project, memberId }
    }

    if (reviewerId && !project.roster.reviewers.includes(reviewerId)) {
      return { ok: false, code: 'conflict', detail: '该项目已有验收安排。当前委派不能更换审查者。' }
    }
    worker.member.connector = resolveAgentConnectorId(memberId)
    const added = runtime.enrollConversationWorker(project.runId, worker.member, { kind: 'member', role: 'commander', id: session.agentId })
    if (!added.ok) return added
    if (project.roster.workers.includes(memberId)) return { ok: true, project, memberId }
    const updated = workspaceStore.updateRoster(project.projectId, { ...project.roster, workers: [...project.roster.workers, memberId] })
    if (!updated.ok) return updated
    if (session.id) sessionManager.publish({ type: 'project.collaboration.bound', sessionId: session.id, project: updated.project })
    return { ok: true, project: updated.project, memberId }
  }

  const bootstrap = () => {
    const projects = workspaceStore.listProjects().map((project) => {
      const snapshot = project.runId ? runtime.getStatus(project.runId) : null
      const runningTaskCount = (snapshot?.tasks ?? []).filter((task) => ['running', 'review'].includes(task.state)).length
      return { ...project, effectiveDefaultRoleId: projectDefaultRoleId(project), runningTaskCount }
    })
    const leases = agentLease.snapshot()
    const leaseByAgent = new Map(leases.map((slot) => [slot.agentId, slot]))
    const discovery = scanDiscovery(false)
    const discoveredByAgent = new Map((discovery.agents ?? []).map((item) => [item.id, item]))
    // Phase 3：防模型忘交卷兜底——MCP 心跳静默或 worktree 有未提交变更即标 staleWarning。
    const stale = checkStaleSubmissions({
      projects,
      runtime,
      mcpHub,
      staleAfterMs: Number.isInteger(options.staleSubmissionMs) ? options.staleSubmissionMs : undefined,
    })
    const staleByAgent = new Map(stale.warnings.map((warning) => [warning.agentId, warning]))
    return {
      ok: true,
      serverTime: new Date().toISOString(),
      automationPaused: workspaceStore.isAutomationPaused(),
      activeTab: workspaceStore.getActiveTab(),
      projects,
      conversationRoles: workspaceStore.listConversationRoles().map((role) => {
        const agent = findAgent(role.id)
        const { id, name, avatar, agentId, duties, model } = role
        return { id, name, avatar, agentId, duties, model, connectorId: agent?.connectorId ?? '', connectorAvailable: Boolean(connectorRegistry.get(agent?.connectorId)) }
      }),
      defaultRoleId: workspaceStore.getDefaultRoleId(),
      mentionCandidates: collaborationAgents(),
      projectSessions: sessionManager.list({ scope: 'project' }),
      agents: [
        ...catalog.map((agent) => {
          const slot = leaseByAgent.get(agent.id) ?? { state: 'idle', lease: null, queue: [] }
          const found = discoveredByAgent.get(agent.id) ?? null
          const overrideId = agentProtoConnectorId(agent.id)
          const binding = agentProtocolStore.get(overrideId)
          const effectiveConnectorId = binding ? overrideId : agent.connectorId
          const adapter = effectiveConnectorId ? connectorRegistry.get(effectiveConnectorId) : null
          const availability = typeof adapter?.availability === 'function' ? adapter.availability() : null
          const connectorAvailable = Boolean(adapter) && availability?.ok !== false
          return {
            ...agent,
            connectorId: effectiveConnectorId ?? null,
            protocolBinding: binding ?? null,
            runtimeState: slot.state,
            lease: slot.lease,
            queueLength: slot.queue.length,
            connectorReady: Boolean(adapter),
            connectorAvailable,
            connectorBlockedReason: connectorAvailable ? null : (availability?.detail ?? null),
            connectorProbe: sessionManager.peekProbe({ agentId: agent.id }) ?? null,
            connectorProtocol: adapter?.protocol ?? null,
            connectorCapabilities: adapter?.capabilities
              ? { ...adapter.capabilities }
              : null,
            installed: found ? found.installed : null,
            executablePath: found ? found.executablePath : null,
            launchPath: found ? found.launchPath : null,
            launchable: found ? Boolean(found.launchable) : false,
            ...(agent.windowsAppId ? { windowsAppInstalled: Boolean(found?.windowsAppInstalled) } : {}),
            running: found ? found.running : null,
            pids: found ? found.pids : [],
            mcpStatus: found ? found.mcpStatus : null,
            mcpConfigPath: found ? found.mcpConfigPath : null,
            mcpConfigExists: found ? found.mcpConfigExists : null,
            lastMcpSeenAt: mcpHub.lastSeenOf(agent.id),
            staleWarning: staleByAgent.get(agent.id) ?? null,
          }
        }),
        ...customConnectorStore.list()
          .filter((rec) => !catalog.some((c) => c.id === rec.id))
          .map((rec) => {
            const adapter = connectorRegistry.get(rec.id)
            const availability = typeof adapter?.availability === 'function' ? adapter.availability() : null
            const connectorAvailable = Boolean(adapter) && availability?.ok !== false
            const slot = leaseByAgent.get(rec.id) ?? { state: 'idle', lease: null, queue: [] }
            const words = String(rec.displayName || rec.id).replace(/[^A-Za-z0-9\u4e00-\u9fa5]+/g, ' ').trim().split(/\s+/)
            const badge = words.length >= 2
              ? `${words[0][0]}${words[1][0]}`.toUpperCase()
              : String(rec.displayName || rec.id).slice(0, 2).toUpperCase()
            return {
              id: rec.id,
              name: rec.displayName,
              shortBadge: badge || 'AC',
              tier: 'primary',
              category: 'ide',
              capabilities: { mcp: false, protocol: true, codeWorkspace: true, canLead: true, canWork: true, canReview: true },
              mcpConfigMode: 'none',
              triggerOrder: ['protocol'],
              processNames: [],
              installHints: [],
              mcpConfigPaths: [],
              skillTargets: [],
              connectorId: rec.id,
              customConnector: true,
              customMode: rec.mode,
              customCommand: rec.command,
              protocolBinding: rec,
              unifiedSession: true,
              nativeEmbedding: false,
              dispatchable: true,
              source: 'custom_connector',
              note: rec.mode === 'api'
                ? `自定义 OpenAI API 接入：${rec.model} @ ${rec.baseUrl}`
                : `自定义本地 ${rec.mode === 'acp' ? 'ACP 协议' : 'CLI'} 接入：${rec.command}`,
              runtimeState: slot.state,
              lease: slot.lease,
              queueLength: slot.queue.length,
              connectorReady: Boolean(adapter),
              connectorAvailable,
              connectorBlockedReason: connectorAvailable ? null : (availability?.detail ?? null),
              connectorProbe: sessionManager.peekProbe({ agentId: rec.id }) ?? null,
              connectorProtocol: adapter?.protocol ?? null,
              connectorCapabilities: adapter?.capabilities ? { ...adapter.capabilities } : null,
              installed: true,
              executablePath: rec.command,
              launchPath: null,
              launchable: false,
              running: false,
              pids: [],
              mcpStatus: 'unsupported',
              mcpConfigPath: null,
              mcpConfigExists: false,
              lastMcpSeenAt: null,
              staleWarning: staleByAgent.get(rec.id) ?? null,
            }
          }),
      ],
      leases,
      staleSubmissions: {
        checkedAt: stale.checkedAt,
        staleAfterMs: stale.staleAfterMs,
        warnings: stale.warnings,
      },
      discovery: {
        enabled: discoveryEnabled,
        scannedAt: discovery.scannedAt ?? null,
        installedCount: discovery.installedCount ?? 0,
        runningCount: discovery.runningCount ?? 0,
        mcpConfiguredCount: discovery.mcpConfiguredCount ?? 0,
      },
      desktop: {
        apiBase: base,
        phase: 5,
        unifiedSessions: true,
        hostedMembers: false,
        windowDocking: windowDocker.capabilities(),
        triggerEngine: triggerEngine.describe('antigravity'),
        liteReflow: { fence: 'concerto-result', viewTypes: ['checklist', 'table', 'mindmap', 'diagram'] },
        // Phase 5：7+2 端目录（含 `<stateDir>/agents/*.json` 自定义 Manifest）+ 只读体检入口。
        agentsManifest: {
          dir: agentManifests?.dir ?? '',
          builtin: builtinCatalog.length,
          custom: customAgentRecords.length,
          total: catalog.length,
          files: agentManifests?.files ?? [],
          errors: agentManifests?.errors ?? [],
        },
        diagnostics: {
          path: `${base}/desktop/diagnostics`,
          markdownPath: `${base}/desktop/diagnostics?format=markdown`,
          readOnly: true,
        },
        mcpHub: {
          ...mcpHub.hubInfo(base),
          enabled: discoveryEnabled,
          connectedAgents: mcpHub.connectedAgents(),
        },
        // Phase 4：全局唯一真源摘要（分类 / Skill 数 / 上游 MCP 数 / 密库条数，纯计数不含明文）。
        global: (() => {
          const snap = registry.snapshot()
          return {
            stateDir,
            categories: snap.categories,
            skillCount: snap.skills.length,
            skillCounts: snap.skillCounts,
            mcpServers: snap.mcp.servers.map((entry) => ({
              id: entry.id,
              name: entry.name,
              transport: entry.transport,
              enabled: entry.enabled,
              selfReferential: mcpGateway.isSelfReferential(entry),
              secretRefs: entry.secretRefs.length,
            })),
            mcpMode: 'lazy',
            secrets: snap.mcp.secrets,
            secretsMode: snap.mcp.secretsMode,
            corrupt: registry.corruptFlags(),
            junctions: junctions.status(),
          }
        })(),
      },
      teams: store.listTeams().map((team) => ({ id: team.id, name: team.name, version: team.version })),
      runs: runtime.listRuns().length,
    }
  }

  const createDesktopProject = (input = {}) => {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) return { ok: false, code: 'invalid', detail: '项目名称不能为空' }
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
    if (input.roster === undefined) {
      if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
        return { ok: false, code: 'invalid', detail: '请选择一个存在的本地目录' }
      }
      return workspaceStore.createProject({
        name,
        cwd,
        context: typeof input.context === 'string' ? input.context.trim() : '',
        mounts: { skillIds: [], allowedServers: [] },
      })
    }
    if (workspaceStore.isAutomationPaused()) {
      return { ok: false, code: 'precondition_failed', detail: '全局「暂停自动唤醒」已开启，请先恢复再创建项目' }
    }
    const rosterInput = input.roster ?? {}
    const roster = {
      commander: typeof rosterInput.commander === 'string' ? rosterInput.commander.trim() : '',
      workers: Array.isArray(rosterInput.workers) ? rosterInput.workers.map((v) => String(v).trim()).filter(Boolean) : [],
      reviewers: Array.isArray(rosterInput.reviewers) ? rosterInput.reviewers.map((v) => String(v).trim()).filter(Boolean) : [],
    }
    if (!roster.commander) return { ok: false, code: 'invalid', detail: '请先把一款桌面端拖入「指挥者」席位' }
    if (roster.workers.length === 0) return { ok: false, code: 'invalid', detail: '请至少把一款桌面端拖入「工作者」席位' }

    const teamId = typeof input.teamId === 'string' && input.teamId.trim() ? input.teamId.trim() : uniqueTeamId(name)
    const built = buildTeamFromRoster(teamId, name, roster)
    if (!built.ok) return built

    const projectId = typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : `proj-${randomUUID().slice(0, 8)}`
    const sessionId = `desk-${randomUUID().slice(0, 8)}`
    const runId = `run-${sessionId}`

    const savedTeam = store.saveTeam({ team: built.team })
    if (!savedTeam.ok) return { ok: false, code: savedTeam.body?.code || 'invalid', detail: savedTeam.body?.detail || '团队编队校验失败', details: savedTeam.body?.details }
    const record = store.getTeam(savedTeam.body.teamId)
    if (!record) return { ok: false, code: 'invalid', detail: '团队保存后无法读取' }

    setSession(sessionId, { id: sessionId, header: cwd ? { cwd } : {} })
    const bound = runtime.bindSession(sessionId, runId, commanderMetadata(record, projectId, cwd))
    if (!bound.ok) {
      dropSession(sessionId)
      store.deleteTeam({ teamId: record.id, expectedConfigVersion: record.version })
      return bound
    }
    const created = workspaceStore.createProject({
      projectId,
      name,
      cwd,
      teamId: record.id,
      sessionId,
      runId,
      roster,
      mounts: input.mounts,
    })
    if (!created.ok) {
      dropSession(sessionId)
      store.deleteTeam({ teamId: record.id, expectedConfigVersion: record.version })
      return created
    }
    const seatedIds = [...new Set([roster.commander, ...roster.workers, ...roster.reviewers].filter(Boolean))]
    const leases = seatedIds.map((agentId) => ({
      agentId,
      ...agentLease.acquire({ agentId, projectId, taskId: null }),
    }))
    const lease = leases.find((item) => item.agentId === roster.commander) ?? leases[0] ?? null
    // Phase 4：项目创建后按席位分类建立 Junction（失败不阻塞建项目，留给全局中心重试）。
    let skillSync = null
    try {
      skillSync = junctions.reconcile(junctionAssignmentsFor(created.project))
    } catch (error) {
      logger?.warn?.('[skill-junction]', String(error?.message || error))
    }
    return {
      ok: true,
      project: created.project,
      sessionId,
      teamSessionId: runId,
      teamId: record.id,
      activeTab: created.activeTab,
      lease,
      leases,
      skillSync,
    }
  }

  const updateDesktopRoster = (projectId, rosterInput = {}) => {
    const project = workspaceStore.getProject(projectId)
    if (!project) return { ok: false, code: 'not_found', detail: `项目 "${projectId}" 不存在` }
    const roster = {
      commander: typeof rosterInput.commander === 'string' && rosterInput.commander.trim() ? rosterInput.commander.trim() : project.roster.commander,
      workers: Array.isArray(rosterInput.workers) ? rosterInput.workers.map((v) => String(v).trim()).filter(Boolean) : project.roster.workers,
      reviewers: Array.isArray(rosterInput.reviewers) ? rosterInput.reviewers.map((v) => String(v).trim()).filter(Boolean) : project.roster.reviewers,
    }
    const record = store.getTeam(project.teamId)
    if (!record) return { ok: false, code: 'not_found', detail: '项目绑定的团队配置已不存在' }
    const built = buildTeamFromRoster(record.id, project.name, roster)
    if (!built.ok) return built
    const saved = store.saveTeam({ team: built.team, expectedConfigVersion: record.version })
    if (!saved.ok) return { ok: false, code: saved.body?.code || 'invalid', detail: saved.body?.detail || '编队保存失败' }
    const updated = workspaceStore.updateRoster(projectId, roster)
    if (!updated.ok) return updated
    // 单实例租约随全部席位变动同步释放/申请，防止旧席位永久占锁
    const prevIds = new Set([project.roster.commander, ...(project.roster.workers ?? []), ...(project.roster.reviewers ?? [])].filter(Boolean))
    const nextIds = new Set([roster.commander, ...(roster.workers ?? []), ...(roster.reviewers ?? [])].filter(Boolean))
    for (const oldId of prevIds) {
      if (!nextIds.has(oldId)) agentLease.release(oldId, { projectId })
    }
    const leases = []
    for (const newId of nextIds) {
      leases.push({ agentId: newId, ...agentLease.acquire({ agentId: newId, projectId, taskId: null }) })
    }
    // Phase 4：席位或挂载变化后同步重建该项目的分类 Junction。
    let skillSync = null
    let freshProject = updated.project
    try {
      if (rosterInput.mounts) workspaceStore.updateMounts(projectId, { ...project.mounts, ...rosterInput.mounts })
      freshProject = workspaceStore.getProject(projectId) ?? updated.project
      skillSync = junctions.reconcile(junctionAssignmentsFor(freshProject))
    } catch (error) {
      logger?.warn?.('[skill-junction]', String(error?.message || error))
    }
    return {
      ok: true,
      project: freshProject,
      configVersion: saved.body.configVersion,
      applied: 'next_dispatch',
      leases,
      skillSync,
      detail: '编队已保存；进行中的执行仍按启动时的名单收口，新的派发使用新编队',
    }
  }

  const updateProjectSettings = (projectId, input) => {
    const project = workspaceStore.getProject(projectId)
    if (!project) return { ok: false, code: 'not_found', detail: '项目不存在' }
    if (typeof input.context !== 'string') return { ok: false, code: 'invalid', detail: '项目上下文必须是文本' }
    if (input.defaultRoleId && !findAgent(input.defaultRoleId)?.capabilities.canLead) {
      return { ok: false, code: 'invalid', detail: '此角色无法接管项目对话。' }
    }
    const knownSkills = new Set(registry.listSkills().map((item) => item.id))
    const knownServers = new Set(registry.listMcpServers().map((item) => item.id))
    const { skillIds, allowedServers } = input
    if (!Array.isArray(skillIds) || !skillIds.every((id) => knownSkills.has(id))) {
      return { ok: false, code: 'invalid', detail: '请从全局库选择项目 Skill' }
    }
    if (!Array.isArray(allowedServers) || !allowedServers.every((id) => knownServers.has(id))) {
      return { ok: false, code: 'invalid', detail: '请从全局库选择项目 MCP' }
    }

    const changed = workspaceStore.updateProject(projectId, {
      context: input.context.trim(),
      ...(typeof input.defaultRoleId === 'string' ? { defaultRoleId: input.defaultRoleId } : {}),
      mounts: { ...project.mounts, skillIds, allowedServers },
    })
    const saved = changed.ok ? { ...changed, project: { ...changed.project, effectiveDefaultRoleId: projectDefaultRoleId(changed.project) } } : changed
    // 从旧分类挂载切换到逐项授权时，收回原来映射的整类 Skill。
    if (saved.ok && project.runId && project.mounts.skillIds === null) {
      const syncWarning = '项目设置已保存，旧 Skill 映射同步失败。请在全局中心重新同步。'
      try {
        const assignments = workspaceStore.listProjects().flatMap(junctionAssignmentsFor)
        const sync = junctions.reconcile(mergeJunctionAssignments(assignments))
        const syncFailed = !sync.ok || sync.applied.some((item) => item.errors.length > 0)
        return { ...saved, skillSync: sync, ...(syncFailed ? { detail: syncWarning } : {}) }
      } catch (error) {
        logger?.warn?.('[skill-junction]', String(error?.message || error))
        return { ...saved, detail: syncWarning }
      }
    }
    return saved
  }

  const removeDesktopProject = (projectId) => {
    const project = workspaceStore.getProject(projectId)
    if (!project) return { ok: false, code: 'not_found', detail: `项目 "${projectId}" 不存在` }
    const snapshot = project.runId ? runtime.getStatus(project.runId) : null
    // MCP 工作端不是宿主子进程：haltTeam 只能停新派发，不能证明成员已停止。
    // 结束项目前核对同一停止边界：已领取的执行必须先取消并取得停止确认，
    // 未确认时保留项目、席位租约与原会话，避免把「已请求」当成「已停止」。
    if (snapshot) {
      const claimedMcp = (snapshot.executions ?? []).filter((exec) =>
        exec?.workerChannel === 'mcp' && exec.claimedAt &&
        ['running', 'waiting_input', 'waiting_approval', 'interrupting'].includes(exec.state))
      const unknownMcp = (snapshot.executions ?? []).filter((exec) =>
        exec?.workerChannel === 'mcp' && exec.claimedAt && exec.state === 'unknown')
      if (unknownMcp.length > 0) {
        return {
          ok: false, code: 'adjudication_required',
          detail: `项目 "${project.name || projectId}" 有已领取但状态未知的 MCP 执行（${unknownMcp[0].executionId}）；请先在项目对话完成人工裁决或等待成员停止确认，不能直接删除项目`,
          executionId: unknownMcp[0].executionId, taskId: unknownMcp[0].taskId,
        }
      }
      if (claimedMcp.length > 0) {
        for (const exec of claimedMcp) {
          if (exec.state !== 'running' || exec.cancelRequest?.state === 'requested') continue
          try {
            runtime.requestCancel(project.runId, exec.taskId, { kind: 'user', id: 'local-owner' }, {
              executionId: exec.executionId,
              reason: 'project_close',
              commandId: `close-cancel-${projectId}-${exec.executionId}`,
            }, null)
          } catch { /* 下面的快照会如实反映是否写入取消记录 */ }
        }
        const after = runtime.getStatus(project.runId)
        const stillActive = (after.executions ?? []).filter((exec) =>
          exec?.workerChannel === 'mcp' && exec.claimedAt &&
          ['running', 'waiting_input', 'waiting_approval', 'interrupting'].includes(exec.state))
        if (stillActive.length > 0) {
          return {
            ok: false, code: 'stop_unconfirmed',
            detail: `项目 "${project.name || projectId}" 的 MCP 执行 ${stillActive[0].executionId} 已领取但尚未确认停止；已记录取消请求，请等待成员调用 concerto_confirm_stop 后再结束项目`,
            executionId: stillActive[0].executionId, taskId: stillActive[0].taskId,
            cancellation: stillActive[0].cancelRequest ?? null,
          }
        }
      }
    }
    if (snapshot && !snapshot.goalCompletion) {
      try { runtime.haltTeam(project.runId, { commandId: `close-${projectId}`, paused: true, reason: 'project_closed' }, { kind: 'user', id: 'local-owner' }) } catch { /* ignore */ }
    }
    for (const agentId of [project.roster.commander, ...(project.roster.workers ?? []), ...(project.roster.reviewers ?? [])]) {
      if (agentId) agentLease.release(agentId, { projectId })
    }
    // 上面只能释放「本项目持有」的租约；本项目在其它席位上的排队项也必须一起清掉。
    agentLease.releaseProject?.(projectId)
    if (project.sessionId) dropSession(project.sessionId)
    const removed = workspaceStore.removeProject(projectId)
    if (!removed.ok) return removed
    return { ok: true, removed: projectId, activeTab: removed.activeTab }
  }

  const setAutomationPaused = (paused) => {
    const out = workspaceStore.setAutomationPaused(paused === true)
    for (const project of workspaceStore.listProjects()) {
      if (!project.runId) continue
      const snapshot = runtime.getStatus(project.runId)
      if (!snapshot || snapshot.goalCompletion) continue
      try {
        runtime.haltTeam(project.runId, {
          commandId: `automation-${paused ? 'pause' : 'resume'}-${Date.now()}`,
          paused: paused === true,
          reason: paused ? 'automation_pause' : 'automation_resume',
        }, { kind: 'user', id: 'local-owner' })
      } catch { /* 单个项目失败不影响全局开关 */ }
    }
    return { ...out, projects: workspaceStore.listProjects().length }
  }

  /* ------------------------------------------------------------------ */
  /* Phase 3：窗口贴合 / 分级唤醒 / 豆包轻回流                            */
  /* ------------------------------------------------------------------ */

  const resolveProjectOfAgent = (projectId, agentId) => {
    const id = typeof projectId === 'string' ? projectId.trim() : ''
    if (id) return workspaceStore.getProject(id)
    if (!agentId) return null
    return workspaceStore.listProjects().find((project) => {
      const roster = project.roster ?? {}
      return roster.commander === agentId
        || (roster.workers ?? []).includes(agentId)
        || (roster.reviewers ?? []).includes(agentId)
    }) ?? null
  }

  const resolveLiteTask = (runId, agentId, explicitTaskId = null) => {
    if (!runId) return null
    if (explicitTaskId) {
      const found = runtime.getTask({ taskId: String(explicitTaskId) }, runId)
      return found?.ok ? found.task : null
    }
    const snapshot = runtime.getStatus(runId)
    const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
    const nonTerminal = (item) => !['completed', 'cancelled', 'failed'].includes(item.state)
    const owned = [...tasks].reverse().find((item) => item.memberId === agentId && nonTerminal(item))
    if (owned) return owned
    const unassigned = [...tasks].reverse().find((item) => !item.memberId && ['pending', 'blocked'].includes(item.state))
    if (unassigned) return unassigned
    return [...tasks].reverse().find((item) => item.memberId === agentId) ?? null
  }

  const litePromptFor = (body = {}) => {
    const agentId = String(body.agentId ?? '').trim()
    const project = resolveProjectOfAgent(body.projectId, agentId)
    const runId = String(body.runId ?? body.teamSessionId ?? project?.runId ?? '').trim()
    const task = resolveLiteTask(runId, agentId, body.taskId ?? null)
    const contract = body.taskContract && typeof body.taskContract === 'object'
      ? body.taskContract
      : (task ? {
          taskId: task.taskId,
          title: task.title,
          objective: task.objective,
          acceptance: task.acceptance,
          constraints: task.constraints,
          projectName: project?.name ?? body.projectName,
        } : null)
    if (!contract) {
      return { ok: false, code: 'not_found', detail: '需要 taskId 或 taskContract 才能生成轻量任务提示词' }
    }
    // 应用内配置型端（豆包）：MCP 是主通道，轻回流是断线兜底——这里如实说明当前处于哪条通道，避免两套说法打架。
    const target = agentId ? findAgent(agentId) : null
    const appManaged = target?.mcpConfigMode === 'app_managed'
    const lastSeenAt = agentId ? mcpHub.lastSeenOf(agentId) : null
    return {
      ok: true,
      agentId: agentId || null,
      projectId: project?.projectId ?? null,
      taskId: contract.taskId ?? (body.taskId ? String(body.taskId) : null),
      prompt: buildLiteTaskPrompt(contract),
      channel: appManaged ? 'app_managed' : 'lite',
      mcpConnected: Boolean(lastSeenAt),
      notice: appManaged
        ? (lastSeenAt
          ? '该端已连上 Concerto MCP：优先用 concerto_* 工具领活与交卷，这份提示词仅在连接器临时失联时作为兜底。'
          : '该端尚未连上 MCP：先在豆包「新增自定义连接器」按应用内卡片配置一次；此提示词可直接作为降级兜底。')
        : null,
    }
  }

  const submitLiteReply = (body = {}) => {
    const agentId = String(body.agentId ?? '').trim()
    if (!agentId) return { ok: false, code: 'invalid', detail: 'agentId required' }
    const agent = findAgent(agentId)
    if (agent && !isLiteReflowAgent(agent)) {
      return { ok: false, code: 'invalid', detail: `${agent.name} 不是轻回流端，请走 MCP / 协议通道` }
    }
    const project = resolveProjectOfAgent(body.projectId, agentId)
    const runId = String(body.runId ?? body.teamSessionId ?? project?.runId ?? '').trim()
    if (!runId) return { ok: false, code: 'not_found', detail: '未找到可交卷的项目运行' }
    const parsed = parseLiteReply(body.text ?? body.reply ?? '')
    if (!parsed.ok && body.confirmRaw !== true) {
      return { ok: false, code: parsed.code || 'invalid_reply', detail: parsed.detail, parse: parsed }
    }
    if (parsed.rawFallback && parsed.checksPassed === true) {
      return { ok: false, code: 'invalid_reply', detail: '降级交卷必须 checksPassed=false，不能伪造通过' }
    }

    const task = resolveLiteTask(runId, agentId, body.taskId ?? null)
    if (!task) {
      return { ok: false, code: 'not_found', detail: '没有找到可交卷的任务；请先由指挥者创建并派发任务' }
    }

    // 连接器缺失（例如豆包本就没有 MCP）会留下 blocked 任务：先解阻，再以轻量连接器启动一次执行。
    if (task.state === 'blocked') {
      const unblocked = runtime.unblockTask(runId, {
        taskId: task.taskId,
        expectedUpdatedAt: task.updatedAt,
        reason: 'lite_reflow',
        commandId: `lite-unblock-${task.taskId}-${Date.now()}`,
      }, { kind: 'user', id: 'local-owner' })
      if (!unblocked.ok) {
        return { ok: false, code: unblocked.code || 'conflict', detail: unblocked.detail, taskId: task.taskId }
      }
    }
    let current = (runtime.getStatus(runId).tasks ?? []).find((item) => item.taskId === task.taskId) ?? task
    if (current.state === 'pending') {
      const started = runtime.startExecution(runId, task.taskId, {
        memberId: agentId,
        connectorId: `lite:${agentId}`,
        commandId: `lite-start-${task.taskId}-${Date.now()}`,
      })
      if (!started.ok) {
        return { ok: false, code: started.code || 'precondition_failed', detail: started.detail, taskId: task.taskId }
      }
      current = (runtime.getStatus(runId).tasks ?? []).find((item) => item.taskId === task.taskId) ?? current
    }
    if (!['running', 'blocked'].includes(current.state)) {
      return { ok: false, code: 'precondition_failed', detail: `任务当前状态 ${current.state}，无法交卷`, taskId: task.taskId }
    }
    if (!current.executionId) {
      return { ok: false, code: 'precondition_failed', detail: '任务没有可用的执行记录，无法把成果挂到执行地图', taskId: task.taskId }
    }

    let viewObject = null
    if (parsed.viewObject) {
      const viewId = `lite-${task.taskId}-${parsed.viewObject.type}`.replace(/[^A-Za-z0-9._-]/g, '-')
      const existing = (runtime.getStatus(runId).viewObjects ?? []).find((item) => item.id === viewId)
      const published = runtime.publishViewObject(runId, {
        id: viewId,
        type: parsed.viewObject.type,
        title: parsed.viewObject.title,
        expectedVersion: existing?.version ?? 0,
        data: toPublicationData(parsed.viewObject),
        taskId: task.taskId,
        executionId: current.executionId,
        mutationId: `lite-view-${task.taskId}-${Date.now()}`,
      }, { kind: 'member', role: 'worker', id: agentId })
      if (!published.ok) {
        return {
          ok: false,
          code: published.code || 'publish_failed',
          detail: published.detail,
          taskId: task.taskId,
          parse: parsed,
        }
      }
      viewObject = {
        id: published.id,
        type: published.type,
        version: published.version,
        ref: `${published.type}:${published.id}@v${published.version}`,
      }
    }

    const submitted = runtime.submitResult({
      taskId: task.taskId,
      executionId: current.executionId,
      summary: parsed.summary,
      checksPassed: parsed.checksPassed === true,
      ...(viewObject ? { artifactRefs: [viewObject.ref] } : {}),
      commandId: `lite-submit-${task.taskId}-${Date.now()}`,
    }, runId, { kind: 'user', id: 'local-owner' })
    if (!submitted.ok) {
      return {
        ok: false,
        code: submitted.code || 'submit_failed',
        detail: submitted.detail,
        taskId: task.taskId,
        parse: parsed,
        viewObject,
      }
    }

    const after = runtime.getStatus(runId)
    const updated = (after.tasks ?? []).find((item) => item.taskId === task.taskId) ?? null
    return {
      ok: true,
      projectId: project?.projectId ?? null,
      taskId: task.taskId,
      taskState: updated?.state ?? submitted.state ?? null,
      resultId: updated?.result?.resultId ?? null,
      viewObject,
      parse: {
        summary: parsed.summary,
        checksPassed: parsed.checksPassed,
        hasViewObject: Boolean(parsed.viewObject),
        rawFallback: parsed.rawFallback,
        warnings: parsed.warnings,
      },
    }
  }

  /* ------------------------------------------------------------------ */
  /* HTTP 服务：静态渲染器 + 受管 RPC + 桌面接口                          */
  /* ------------------------------------------------------------------ */

  const tokenMatches = (req, url) => {
    const header = req.headers['x-concerto-token']
    if (typeof header === 'string' && header === authToken) return true
    const query = url.searchParams.get('token')
    return typeof query === 'string' && query === authToken
  }

  const hubInfoOrNull = () => {
    const info = mcpHub.hubInfo(base)
    return info.url ? info : null
  }

  const desktopRoutes = new Map([
    ['/desktop/roles', async (req, res) => {
      const method = req.method || 'GET'
      if (method === 'GET') {
        return sendJson(res, 200, { ok: true, roles: workspaceStore.listConversationRoles(), defaultRoleId: workspaceStore.getDefaultRoleId() })
      }
      if (method !== 'POST' && method !== 'PATCH') return sendJson(res, 405, { ok: false, code: 'method_not_allowed' })
      const body = await readJsonBody(req)
      if (method === 'PATCH') {
        if (typeof body.defaultRoleId !== 'string' || (body.defaultRoleId && !findAgent(body.defaultRoleId)?.capabilities.canLead)) {
          return sendJson(res, 400, { ok: false, code: 'invalid', detail: '请选择能够接话的默认角色。' })
        }
        return sendJson(res, 200, workspaceStore.setDefaultRoleId(body.defaultRoleId))
      }
      const base = findBaseAgent(body.agentId)
      if (!base || !connectorRegistry.get(base.connectorId)) {
        return sendJson(res, 400, { ok: false, code: 'invalid', detail: '请先接入角色使用的 Agent 协议。' })
      }
      const adapter = connectorRegistry.get(resolveAgentConnectorId(base.id))
      if (typeof body.model === 'string' && body.model.trim() && adapter.id !== 'codex'
        && !['acp', 'openai-api', 'stream-json'].includes(adapter.protocol)) {
        return sendJson(res, 400, { ok: false, code: 'invalid', detail: '此协议由客户端配置模型，请将角色模型留空。' })
      }
      const out = workspaceStore.saveConversationRole({ ...body, agentId: base.id })
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/bootstrap', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      return sendJson(res, 200, bootstrap())
    }],
    ['/desktop/tasks/cancel', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = await tasks.cancel(body)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/projects', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = createDesktopProject(body)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/automation-pause', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      if (typeof body.paused !== 'boolean') return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'paused must be boolean' })
      return sendJson(res, 200, setAutomationPaused(body.paused))
    }],
    ['/desktop/discovery', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const refresh = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('refresh') === '1'
      return sendJson(res, 200, scanDiscovery(refresh))
    }],
    ['/desktop/mcp/manual-config', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const info = hubInfoOrNull()
      if (!info) return sendJson(res, 503, { ok: false, code: 'hub_unavailable', detail: 'MCP Hub 尚未监听' })
      if (!info.stableProxyPath) return sendJson(res, 503, { ok: false, code: 'hub_unavailable', detail: '固定路径代理尚未就绪' })
      const manual = buildManualMcpConfig(body.agentId, {
        stableProxyPath: info.stableProxyPath,
        hubFile: info.hubFile,
        homeDir: injectionOptions.homeDir,
      })
      const seenAt = body.agentId ? mcpHub.lastSeenOf(String(body.agentId)) : null
      return sendJson(res, 200, {
        ok: true,
        agentId: manual.agentId,
        manualConfig: manual,
        status: seenAt ? 'connected' : 'waiting',
        lastMcpSeenAt: seenAt,
      })
    }],
    ['/desktop/native-mcp-link', async (req, res) => {
      const method = req.method || 'GET'
      if (method === 'GET') {
        const out = nativeLinks.view(new URL(req.url, 'http://localhost').searchParams.get('agentId'))
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method !== 'POST' && method !== 'DELETE') return sendJson(res, 405, { ok: false, code: 'method_not_allowed' })
      const { agentId } = await readJsonBody(req)
      const out = method === 'POST' ? nativeLinks.connect(agentId, mcpHub.hubInfo()) : nativeLinks.disconnect(agentId)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/mcp/preview', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const info = hubInfoOrNull()
      if (!info) return sendJson(res, 503, { ok: false, code: 'hub_unavailable', detail: 'MCP Hub 尚未监听' })
      const out = previewMcpInjection(body.agentId, info, injectionOptions)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/mcp/inject', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const info = hubInfoOrNull()
      if (!info) return sendJson(res, 503, { ok: false, code: 'hub_unavailable', detail: 'MCP Hub 尚未监听' })
      const out = injectMcpConfig(body.agentId, info, injectionOptions)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/mcp/remove', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = removeMcpConfig(body.agentId, injectionOptions)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/mcp/rollback', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = rollbackMcpConfig(body.agentId, injectionOptions)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/dock', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const action = String(body.action ?? 'dock').trim()
      if (action === 'hide_all') {
        const out = await windowDocker.hideAllExcept(body.activeAgentId ?? null)
        return sendJson(res, 200, out)
      }
      const agentId = String(body.agentId ?? '').trim()
      if (!agentId) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'agentId required' })
      if (action === 'undock') {
        const out = await windowDocker.detachAgent(agentId)
        return sendJson(res, 200, out)
      }
      const agent = findAgent(agentId)
      const scaleFactor = Number(body.scaleFactor ?? 1)
      const out = await windowDocker.attachAgent({
        agentId,
        ...(agent?.windowsAppId ? { appUserModelId: agent.windowsAppId } : {}),
        pids: Array.isArray(body.pids) ? body.pids : [],
        processNames: Array.isArray(body.processNames) ? body.processNames : (agent?.processNames ?? []),
        hostScreenRect: body.hostScreenRect ?? { x: 0, y: 0, width: 0, height: 0 },
        rect: body.rect ?? body.cssRect ?? null,
        scaleFactor: Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1,
      })
      const status = out.ok ? 200 : (out.code === 'unsupported' ? 501 : statusOf(out.code))
      return sendJson(res, status, out)
    }],
    ['/desktop/trigger', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      if (workspaceStore.isAutomationPaused()) {
        return sendJson(res, 412, {
          ok: false, code: 'automation_paused',
          detail: '全局「暂停自动唤醒」熔断中，未对任何桌面窗口执行输入',
        })
      }
      const body = await readJsonBody(req)
      const agentId = String(body.agentId ?? '').trim()
      if (!agentId) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'agentId required' })
      const project = resolveProjectOfAgent(body.projectId, agentId)
      const out = await triggerEngine.fire({
        agentId,
        kind: String(body.kind ?? 'pull_task').trim(),
        projectId: project?.projectId ?? body.projectId ?? null,
        projectName: body.projectName ?? project?.name ?? '',
        taskId: body.taskId ?? '',
        cdpPort: body.cdpPort ?? null,
        pids: Array.isArray(body.pids) ? body.pids : [],
        idleThresholdMs: body.idleThresholdMs ?? 800,
        maxWaitIdleMs: body.maxWaitIdleMs ?? 3000,
        submitKey: body.submitKey ?? 'enter',
        intent: body.intent ?? '',
      })
      if (out.ok) return sendJson(res, 200, out)
      const status = out.code === 'automation_paused' ? 412
        : out.code === 'window_not_found' ? 404
          : ['window_mismatch', 'user_active_deferred', 'conflict'].includes(out.code) ? 409
            : out.code === 'unsupported' ? 501
              : 400
      return sendJson(res, status, out)
    }],
    ['/desktop/lite/prompt', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = litePromptFor(body)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
    ['/desktop/lite/submit', async (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await readJsonBody(req)
      const out = submitLiteReply(body)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }],
  ])

  const statusOf = (code) => ({
    invalid: 400, unauthorized: 401, not_found: 404, conflict: 409,
    precondition_failed: 412, offline: 503, host_unavailable: 503,
  }[code] ?? 400)

  /**
   * Phase 4 全局中心路由：Skill 分类库 / 分类 Junction 同步 / MCP 唯一真源与收敛 / 一键聚合。
   * 全部走桌面 token 鉴权（上层 handler 已校验），写操作一律原子写并保留备份。
   */
  const handleGlobal = async (req, res, url, rest) => {
    const method = (req.method || 'GET').toUpperCase()
    const json = async () => {
      try { return await readJsonBody(req) } catch { return {} }
    }
    const bad = (out) => sendJson(res, out.code ? statusOf(out.code) : 400, out)

    // ---- Skill 分类库 ----
    if (rest === '/desktop/global/skills') {
      if (method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          categories: registry.listCategories(),
          skills: registry.listSkills({
            category: url.searchParams.get('category') ?? '',
            keyword: url.searchParams.get('keyword') ?? '',
          }),
        })
      }
      if (method === 'POST') {
        const body = await json()
        const id = typeof body.id === 'string' ? body.id : ''
        if (body.action === 'create-category') {
          const out = registry.addCategory(body)
          return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
        }
        if (body.action === 'delete-category') {
          const out = registry.removeCategory(body.id)
          return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
        }
        const exists = id && registry.getSkill(id).ok
        const out = exists ? registry.updateSkill(id, body) : registry.createSkill(body)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method === 'DELETE') {
        const body = await json()
        const id = String(body.id ?? url.searchParams.get('id') ?? '').trim()
        if (!id) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'id required' })
        const out = registry.deleteSkill(id)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
    }

    if (rest === '/desktop/global/skills/sync') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      let assignments = Array.isArray(body.assignments) ? body.assignments : null
      if (!assignments && body.projectId) {
        const project = workspaceStore.getProject(String(body.projectId))
        if (!project) return sendJson(res, 404, { ok: false, code: 'not_found', detail: '项目不存在' })
        assignments = junctionAssignmentsFor(project)
      }
      if (!assignments) {
        assignments = mergeJunctionAssignments(workspaceStore.listProjects().flatMap((project) => junctionAssignmentsFor(project)))
      }
      const previewOnly = body.preview === true || body.apply === false
      const out = previewOnly ? junctions.plan(assignments) : junctions.reconcile(assignments)
      return sendJson(res, 200, out)
    }

    // ---- MCP 唯一真源 ----
    if (rest === '/desktop/global/mcp') {
      if (method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          servers: registry.listMcpServers(),
          secrets: registry.secretsMeta(),
          upstreams: mcpGateway.describe(),
        })
      }
      if (method === 'POST') {
        const body = await json()
        const out = registry.upsertMcpServer(body)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method === 'DELETE') {
        const body = await json()
        const id = String(body.id ?? url.searchParams.get('id') ?? '').trim()
        if (!id) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'id required' })
        const stopped = mcpGateway.stopUpstream(id, 'deleted')
        const out = registry.deleteMcpServer(id)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), { ...out, stopped })
      }
      return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
    }

    if (rest === '/desktop/global/mcp/converge') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const info = hubInfoOrNull()
      if (!info) return sendJson(res, 503, { ok: false, code: 'hub_unavailable', detail: 'MCP Hub 尚未监听' })
      const agentIds = Array.isArray(body.agentIds) && body.agentIds.length > 0
        ? body.agentIds.map(String)
        : catalog.filter((agent) => agent.capabilities?.mcp).map((agent) => agent.id)
      const preview = body.preview === true || body.apply === false
      const results = []
      for (const agentId of agentIds) {
        if (preview) {
          results.push(previewConvergeToHub(agentId, info, injectionOptions))
        } else {
          const out = convergeToHub(agentId, info, { ...injectionOptions, registry })
          if (out.ok) {
            // 收敛后立刻把 `concerto` 注入回目标端，保证仍是唯一入口。
            out.injected = injectMcpConfig(agentId, info, injectionOptions)
          }
          results.push(out)
        }
      }
      return sendJson(res, 200, { ok: true, preview, results })
    }

    if (rest === '/desktop/global/mcp/rollback') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const agentIds = Array.isArray(body.agentIds) && body.agentIds.length > 0 ? body.agentIds.map(String) : []
      if (body.agentId) agentIds.push(String(body.agentId))
      if (agentIds.length === 0) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'agentId required' })
      const results = agentIds.map((agentId) => rollbackConvergeToHub(agentId, injectionOptions))
      return sendJson(res, 200, { ok: true, results })
    }

    if (rest === '/desktop/global/mcp/servers') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const agentId = url.searchParams.get('agentId') ?? ''
      const out = listConfiguredServers(agentId, injectionOptions)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }

    // ---- 席位挂载 ----
    if (rest === '/desktop/global/mounts') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const projectId = String(body.projectId ?? '').trim()
      if (!projectId) return sendJson(res, 400, { ok: false, code: 'invalid', detail: 'projectId required' })
      const out = workspaceStore.updateMounts(projectId, body.mounts)
      if (!out.ok) return bad(out)
      const synced = body.sync === false ? null : junctions.reconcile(junctionAssignmentsFor(out.project))
      return sendJson(res, 200, { ok: true, project: out.project, synced })
    }

    // ---- 一键聚合 ----
    if (rest === '/desktop/global/harvest/scan') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const result = scanHostAssets({
        homeDir: globalHomeDir,
        targets: options.skillTargets ?? skillTargetsFromCatalog(catalog),
        platform: options.platform ?? process.platform,
        catalog,
      })
      const scanId = `harvest-${randomUUID().slice(0, 12)}`
      harvestSessions.set(scanId, {
        vault: result.vault,
        scan: result.scan,
        createdAt: new Date().toISOString(),
      })
      // 只回脱敏结果 + 提示词，明文映射表留在内存会话里。
      return sendJson(res, 200, {
        ok: true,
        scanId,
        scan: result.scan,
        prompt: body.includePrompt === false ? null : buildHarvestPrompt(result.scan),
        offlineProposal: body.includeOfflineProposal === true ? summarizeProposal(offlineHarvestProposal(result.scan).proposal ?? {}) : null,
        secrets: { count: result.vault.size() },
      })
    }

    if (rest === '/desktop/global/harvest/apply') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      if (body.confirmed !== true) {
        return sendJson(res, 412, { ok: false, code: 'confirmation_required', detail: '一键聚合必须由用户显式确认后才落盘' })
      }
      const session = harvestSessions.get(String(body.scanId ?? '')) ?? null
      if (!session) return sendJson(res, 404, { ok: false, code: 'not_found', detail: '扫描会话已失效，请重新扫描' })
      const parsed = body.proposal ? parseHarvestProposal(body.proposal) : offlineHarvestProposal(session.scan)
      if (!parsed.ok) return sendJson(res, 400, parsed)
      const previousAssignments = mergeJunctionAssignments(workspaceStore.listProjects().flatMap((project) => junctionAssignmentsFor(project)))
      const info = hubInfoOrNull()
      const applied = applyHarvestProposal({
        proposal: parsed.proposal,
        vault: session.vault,
        registry,
        junctions,
        confirmed: true,
        previousAssignments,
        convergeAgent: info
          ? (agentId) => convergeToHub(agentId, info, { ...injectionOptions, registry })
          : null,
        rollbackAgent: info
          ? (agentId) => rollbackConvergeToHub(agentId, injectionOptions)
          : null,
      })
      if (!applied.ok) return bad(applied)
      harvestSessions.delete(String(body.scanId))
      const rollbackToken = `harvest-rollback-${randomUUID().slice(0, 8)}`
      harvestRollbacks.set(rollbackToken, applied.rollback)
      return sendJson(res, 200, {
        ok: true,
        summary: applied.summary,
        proposal: summarizeProposal(parsed.proposal),
        warnings: parsed.warnings,
        rollbackToken,
      })
    }

    if (rest === '/desktop/global/harvest/rollback') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const token = String(body.rollbackToken ?? '').trim()
      const undo = token ? harvestRollbacks.get(token) : null
      if (!undo) return sendJson(res, 404, { ok: false, code: 'not_found', detail: '回滚令牌不存在或已过期' })
      const out = undo()
      harvestRollbacks.delete(token)
      return sendJson(res, out.ok ? 200 : 500, { ok: out.ok, errors: out.errors ?? [], rolledBack: token })
    }

    if (rest === '/desktop/global/status') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const agentId = String(url.searchParams.get('agentId') ?? '').trim()
      const all = junctions.status()
      return sendJson(res, 200, {
        ok: true,
        junctions: agentId ? all.filter((item) => item.agentId === agentId) : all,
        upstreams: mcpGateway.describe(),
        mounts: agentId ? mountsOfAgent(agentId) : null,
        configured: agentId ? listConfiguredServers(agentId, injectionOptions) : null,
        secrets: registry.secretsMeta(),
      })
    }

    return sendJson(res, 404, { ok: false, code: 'not_found' })
  }

  const handleSessions = async (req, res, url, rest) => {
    const method = (req.method || 'GET').toUpperCase()
    const json = async () => {
      try { return await readJsonBody(req) } catch { return {} }
    }
    const codeStatus = (code) => ({
      invalid: 400,
      unauthorized: 401,
      not_found: 404,
      conflict: 409,
      precondition_failed: 412,
      unsupported_connector: 501,
      closing: 503,
      start_failed: 500,
      respond_failed: 500,
    }[code] ?? 400)

    const streamSse = (filterSessionId = '') => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const sendEvent = (payload) => {
        try {
          res.write(`data: ${JSON.stringify(payload)}\n\n`)
        } catch { /* connection closed */ }
      }
      sendEvent({ type: 'connected', sessionId: filterSessionId || null, at: new Date().toISOString() })
      const unsub = sessionManager.subscribe((event) => {
        if (filterSessionId && event.sessionId !== filterSessionId) return
        sendEvent(event)
      })
      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n') } catch { /* ignore */ }
      }, 20000)
      keepAlive.unref?.()
      req.on('close', () => {
        clearInterval(keepAlive)
        unsub()
      })
    }

    if (rest === '/desktop/sessions') {
      if (method === 'GET') {
        const items = sessionManager.list({
          agentId: url.searchParams.get('agentId') ?? '',
          projectId: url.searchParams.get('projectId') ?? '',
          scope: url.searchParams.get('scope') ?? '',
        })
        return sendJson(res, 200, { ok: true, sessions: items })
      }
      if (method === 'POST') {
        const body = await json()
        if (body.scope === 'project' || body.projectId) {
          const project = workspaceStore.getProject(body.projectId)
          if (!project) return sendJson(res, 404, { ok: false, code: 'not_found', detail: '项目不存在' })
          if (body.projectConversation === true || !body.agentId) {
            body.projectConversation = true
            body.agentId = projectDefaultRoleId(project)
          }
          body.cwd = project.cwd
          body.roleKind = roleInProject(project, body.agentId)
        }
        const out = sessionManager.openOrCreate(body)
        return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
      }
      return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
    }

    if (rest === '/desktop/sessions/events') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      return streamSse(url.searchParams.get('sessionId') ?? '')
    }

    if (rest === '/desktop/sessions/probe') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = await sessionManager.probeAgent({
        agentId: url.searchParams.get('agentId') ?? '',
        forceRefresh: url.searchParams.get('refresh') === '1',
      })
      return sendJson(res, 200, out)
    }

    if (rest === '/desktop/sessions/native') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = await sessionManager.listNativeHistory({
        agentId: url.searchParams.get('agentId') ?? '',
        forceRefresh: url.searchParams.get('refresh') === '1',
        limit: Number(url.searchParams.get('limit')) || 80,
      })
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }

    if (rest === '/desktop/sessions/import-native') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const out = await sessionManager.importNativeSession(body)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }

    const match = rest.match(/^\/desktop\/sessions\/([^/]+)(?:\/(.+))?$/)
    if (!match) return sendJson(res, 404, { ok: false, code: 'not_found' })
    const sessionId = decodeURIComponent(match[1])
    const sub = match[2] || ''

    if (sub === 'project-history') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = readProjectHistory(sessionId)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }

    if (sub === 'binding') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const out = await confirmProjectBinding({ ...body, sessionId })
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    const continueMatch = sub.match(/^delegations\/([^/]+)\/continue$/)
    if (continueMatch) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = await continueDelegation({ sessionId, requestId: decodeURIComponent(continueMatch[1]) })
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (sub === 'events') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const found = sessionManager.get(sessionId)
      if (!found.ok) return sendJson(res, 404, found)
      return streamSse(sessionId)
    }
    if (sub === 'messages') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const out = sessionManager.sendMessage(sessionId, body)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (sub === 'respond') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const body = await json()
      const out = await sessionManager.respond(sessionId, body)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (sub === 'cancel') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = await sessionManager.cancel(sessionId)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (method === 'GET') {
      const out = readDesktopSession(sessionId)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (method === 'PATCH') {
      const body = await json()
      const out = sessionManager.updateSettings(sessionId, body)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    if (method === 'DELETE') {
      const out = await sessionManager.remove(sessionId)
      return sendJson(res, out.ok ? 200 : codeStatus(out.code), out)
    }
    return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
  }

  const handleDesktop = async (req, res, url, rest) => {
    if (rest.startsWith('/desktop/global/')) return handleGlobal(req, res, url, rest)
    if (rest === '/desktop/sessions' || rest.startsWith('/desktop/sessions/')) return handleSessions(req, res, url, rest)
    // Phase 5：只读联调体检（7+2 端就绪度 + 桥梁能力 + 唯一真源健康度）；?probe=1 才会 ping 桥梁。
    if (rest === '/desktop/diagnostics') {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      }
      const probe = url?.searchParams?.get('probe') === '1'
      const refresh = url?.searchParams?.get('refresh') === '1'
      const report = await desktopDiagnostics({ probeBridge: probe, forceRefresh: refresh })
      if (url?.searchParams?.get('format') === 'markdown') {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderDiagnosticsMarkdown(report))
        return
      }
      return sendJson(res, 200, { ok: true, diagnostics: report })
    }
    const agentProtoMatch = rest.match(/^\/desktop\/agents\/([^/]+)\/protocol$/)
    if (agentProtoMatch) {
      const targetAgentId = decodeURIComponent(agentProtoMatch[1])
      const method = (req.method || 'GET').toUpperCase()
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const out = await bindAgentProtocol(targetAgentId, body)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method === 'DELETE') {
        const out = await clearAgentProtocol(targetAgentId)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
    }
    const externalGrantMatch = rest.match(/^\/desktop\/projects\/([^/]+)\/external-commanders(?:\/([^/]+))?(?:\/(config))?$/)
    if (externalGrantMatch) {
      const projectId = decodeURIComponent(externalGrantMatch[1])
      const grantId = externalGrantMatch[2] ? decodeURIComponent(externalGrantMatch[2]) : ''
      const wantsConfig = externalGrantMatch[3] === 'config'
      const method = (req.method || 'GET').toUpperCase()
      if (!grantId) {
        if (method === 'GET') return sendJson(res, 200, externalCommander.listGrants(projectId))
        if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
        const body = await readJsonBody(req)
        const out = externalCommander.createGrant(projectId, body)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (wantsConfig) {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
        const out = externalCommander.getConfig(projectId, grantId)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method !== 'DELETE') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = externalCommander.revokeGrant(projectId, grantId)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }

    const projectTabMatch = rest.match(/^\/desktop\/projects\/([^/]+)\/(close-tab|open-tab)$/)
    if (projectTabMatch) {
      const projectId = decodeURIComponent(projectTabMatch[1])
      const action = projectTabMatch[2]
      const method = (req.method || 'GET').toUpperCase()
      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = action === 'close-tab' ? workspaceStore.closeTab(projectId) : workspaceStore.openTab(projectId)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }

    const projectMatch = rest.match(/^\/desktop\/projects\/([^/]+)(?:\/(roster|settings))?$/)
    if (projectMatch) {
      const projectId = decodeURIComponent(projectMatch[1])
      const subresource = projectMatch[2]
      const method = (req.method || 'GET').toUpperCase()
      if (subresource) {
        if (method !== 'PATCH') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
        const body = await readJsonBody(req)
        const out = subresource === 'settings' ? updateProjectSettings(projectId, body) : updateDesktopRoster(projectId, body)
        return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
      }
      if (method !== 'DELETE') return sendJson(res, 405, { ok: false, code: 'invalid', detail: 'method not allowed' })
      const out = removeDesktopProject(projectId)
      return sendJson(res, out.ok ? 200 : statusOf(out.code), out)
    }
    const handler = desktopRoutes.get(rest)
    if (!handler) return sendJson(res, 404, { ok: false, code: 'not_found' })
    return handler(req, res)
  }

  const serveStatic = (res, pathname) => {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const target = resolve(rendererDir, rel)
    const root = resolve(rendererDir)
    if (!target.startsWith(root)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return true
    }
    if (!existsSync(target) || !statSync(target).isFile()) return false
    const ext = extname(target).toLowerCase()
    const type = MIME_TYPES[ext] ?? 'application/octet-stream'
    let body = readFileSync(target)
    if (rel === 'index.html') {
      const boot = `<script>window.__CONCERTO_BOOT__=${JSON.stringify({ token: authToken, base, apiBase: base })}</script>`
      const html = body.toString('utf8')
      const injected = html.includes('<!--CONCERTO_BOOT-->')
        ? html.replace('<!--CONCERTO_BOOT-->', boot)
        : html.replace('</head>', `  ${boot}\n</head>`)
      body = Buffer.from(injected, 'utf8')
    }
    res.writeHead(200, {
      'content-type': type,
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    })
    res.end(body)
    return true
  }

  const handler = (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    const authorized = tokenMatches(req, url) || sameOrigin(req)
    if (pathname === `${base}/mcp`) {
      mcpHub.handleHttp(req, res).catch((error) => {
        try { sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: String(error?.message || error) } }) } catch { /* response already sent */ }
      })
      return
    }
    if (pathname === `${base}/external-mcp`) {
      externalCommander.handleHttp(req, res).catch((error) => {
        try { sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: String(error?.message || error) } }) } catch { /* response already sent */ }
      })
      return
    }
    if (pathname.startsWith(`${base}/desktop/`)) {
      if (!authorized) {
        sendJson(res, 401, { ok: false, code: 'unauthorized' })
        return
      }
      handleDesktop(req, res, url, pathname.slice(base.length)).catch((error) => {
        sendJson(res, 500, { ok: false, code: 'invalid', detail: String(error?.message || error) })
      })
      return
    }
    const route = httpRoutes.get(pathname)
    if (route) {
      route(req, res).catch((error) => {
        try {
          sendJson(res, 500, { ok: false, code: 'invalid', detail: String(error?.message || error) })
        } catch { /* response already sent */ }
      })
      return
    }
    if (pathname.startsWith(`${base}/`)) {
      sendJson(res, 404, { ok: false, code: 'not_found' })
      return
    }
    if (serveStatic(res, pathname)) return
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  }

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    disposing = true
    consultations.close()
    try { unsubscribePlanResume() } catch { /* ignore */ }
    try { uiActionBridge.dispose() } catch { /* ignore */ }
    try { runner.dispose() } catch { /* ignore */ }
    try { sessionManager.closeAll().catch(() => { /* ignore */ }) } catch { /* ignore */ }
    try { windowDocker.disposeTimers() } catch { /* ignore */ }
    // 退出路径：先还原仍贴合的外部窗口，再回收 Win32 桥梁，避免 restoreAll 被 dispose 抢先截断。
    if (windowDocker.attachedAgentIds().length > 0) {
      try {
        windowDocker.restoreAll()
          .catch(() => { /* ignore */ })
          .finally(() => { try { win32Bridge.dispose() } catch { /* ignore */ } })
      } catch {
        try { win32Bridge.dispose() } catch { /* ignore */ }
      }
    } else {
      try { win32Bridge.dispose() } catch { /* ignore */ }
    }
    for (const disposeRoute of [...routeDisposers, ...toolDisposers]) {
      try { disposeRoute() } catch { /* 单个卸载失败不影响其它 */ }
    }
    // Phase 4：网关持有上游子进程，必须整树回收，避免残留孤儿进程。
    try { mcpGateway.close() } catch { /* ignore */ }
    harvestSessions.clear()
    harvestRollbacks.clear()
    try { runtime.close?.() } catch { /* ignore */ }
  }

  return {
    ok: true,
    token: authToken,
    apiBase: base,
    stateDir,
    rendererDir,
    handler,
    catalog,
    host,
    runtime,
    store,
    workspaceStore,
    agentLease,
    windowDocker,
    triggerEngine,
    win32Bridge,
    mcpHub,
    sessionManager,
    planResume,
    readSession: readDesktopSession,
    // 项目页按 desk-* 入口会话读取团队快照；测试与深链复用同一条恢复逻辑。
    sessionInfo,
    // 固定版本正文的受管读取：与 HTTP `/view-objects/read` 使用同一把权限锁。
    readViewObject,
    // 项目级对外指挥 MCP：工具调用与授权管理共用同一份 Runtime 事实。
    externalCommander,
    confirmProjectBinding,
    continueDelegation,
    // 受管资源授权与派发的测试/深链入口：仍走同一条权限与 Runtime 链路。
    resolveResourceAccess: (projectId, memberId, roleKind = '') => resourceAccessOf(workspaceStore.getProject(projectId), memberId, roleKind),
    dispatchTask: (input, caller) => tasks.dispatch(input, caller),
    // 原消息卡取消入口的测试/深链复用同一个受管取消服务。
    cancelTask: (input) => tasks.cancel(input),
    dispatchReview: (input, caller) => tasks.dispatchReview(input, caller),
    // 与暂停恢复/审批后使用同一接力入口，便于回归验证点名成员不被替换。
    cascadePendingTasks: triggerAutoCascade,
    // Phase 5：自定义端 Manifest（`<stateDir>/agents/*.json`）与只读联调体检。
    agentManifests,
    customAgents: customAgentRecords,
    diagnostics: desktopDiagnostics,
    // Phase 4：全局唯一真源（Skill 分类库 / Junction / MCP 网关 / 一键聚合）。
    globalRegistry: registry,
    skillJunctions: junctions,
    mcpGateway,
    scanDiscovery,
    findDiscoveredAgent,
    runner,
    // 测试与深链客户端用：直接拿到路由表与成员工具调用入口，避免再起一层 HTTP。
    routeMap: httpRoutes,
    callTool: async (toolName, args = {}, caller = { kind: 'user', id: 'local-owner' }) => {
      const definition = hostTools.get(toolName)
      if (!definition?.execute) return { ok: false, code: 'not_found', detail: `tool ${toolName} not registered` }
      return definition.execute(args, caller)
    },
    bootstrap,
    createProject: createDesktopProject,
    updateRoster: updateDesktopRoster,
    removeProject: removeDesktopProject,
    setAutomationPaused,
    // Phase 4：席位挂载写入 + 分类 Junction 同步（路由与测试共用同一入口）。
    updateMounts: (projectId, mounts) => {
      const out = workspaceStore.updateMounts(projectId, mounts)
      if (!out.ok) return out
      let synced = null
      try { synced = junctions.reconcile(junctionAssignmentsFor(out.project)) } catch (error) {
        return { ok: false, code: 'invalid', detail: String(error?.message || error), project: out.project }
      }
      return { ok: true, project: out.project, synced }
    },
    syncGlobalSkills: (assignments) => junctions.reconcile(assignments),
    previewGlobalSkills: (assignments) => junctions.plan(assignments),
    dispose,
  }
}

/**
 * 在回环地址监听并返回可访问的桌面工作台。
 * 组装阶段是同步的，只有 listen 是异步的——测试可以直接用 createDesktopApp()。
 */
export async function createDesktopServer(options = {}) {
  const app = createDesktopApp(options)
  const server = http.createServer(app.handler)
  const listenHost = options.host === 'localhost' ? '127.0.0.1' : (options.host || '127.0.0.1')
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(Number.isInteger(options.port) ? options.port : 0, listenHost, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  app.mcpHub.setBaseUrl(`http://127.0.0.1:${port}`)
  app.mcpGateway.setHubUrl(`http://127.0.0.1:${port}${app.apiBase}/mcp`)

  // 批准后重启：由持久 planGate.resume 恢复同一续接记录，不依赖 UI 再次点击。
  setTimeout(() => {
    app.planResume.reconcileAll().catch((error) => logger?.warn?.('[plan-resume] boot reconcile failed', String(error?.message || error)))
  }, 250).unref?.()

  /**
   * 端点发现文件：<stateDir>/hub.json + <stateDir>/bin/concerto-mcp-proxy.mjs。
   *
   * 为什么需要：豆包工作端的自定义连接器只能填固定命令，而便携版每次解压到新的 %TEMP%，
   * 打包路径会变；把代理脚本复制到 stateDir 的固定路径，并让代理每次请求现读 hub.json，
   * 用户只需在豆包里配一次，重启 Concerto / 换 exe 都不会断线。
   * 全部落在 stateDir 下（`CONCERTO_STATE_DIR` 或自定义 stateDir），不硬编码 ~/.concerto。
   */
  const hubFile = join(app.stateDir, 'hub.json')
  const externalHubFile = join(app.stateDir, 'external-hub.json')
  const stableProxyPath = join(app.stateDir, 'bin', 'concerto-mcp-proxy.mjs')
  const proxySource = app.mcpHub.hubInfo(app.apiBase).proxyPath
  try {
    if (proxySource && existsSync(proxySource)) {
      const sourceBytes = readFileSync(proxySource)
      let upToDate = false
      try {
        upToDate = existsSync(stableProxyPath) && readFileSync(stableProxyPath).equals(sourceBytes)
      } catch { upToDate = false }
      if (!upToDate) {
        mkdirSync(dirname(stableProxyPath), { recursive: true })
        const tmpProxy = `${stableProxyPath}.${process.pid}.tmp`
        writeFileSync(tmpProxy, sourceBytes, { mode: 0o755 })
        renameSync(tmpProxy, stableProxyPath)
      }
    }
  } catch { /* 端点文件是增强能力：复制失败不阻断服务启动 */ }
  try {
    const payload = {
      version: 1,
      url: `http://127.0.0.1:${port}${app.apiBase}/mcp`,
      token: app.mcpHub.hubInfo(app.apiBase).token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }
    const tmpHub = `${hubFile}.${process.pid}.tmp`
    writeFileSync(tmpHub, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmpHub, hubFile)
  } catch { /* 同上：不阻断启动 */ }
  app.mcpHub.setEndpoints({ hubFile, stableProxyPath })

  const externalMcpUrl = `http://127.0.0.1:${port}${app.apiBase}/external-mcp`
  app.externalCommander.setEndpoints({ url: externalMcpUrl, hubFile: externalHubFile, stableProxyPath })
  try {
    const payload = {
      version: 1,
      url: externalMcpUrl,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }
    const tmpHub = `${externalHubFile}.${process.pid}.tmp`
    writeFileSync(tmpHub, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmpHub, externalHubFile)
  } catch { /* 外部端点同样是增强能力：不阻断成员 Hub */ }

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    // 只清理自己写的端点文件：另一个实例可能已覆盖 hub.json，删错会让别人的代理失联。
    try {
      const current = JSON.parse(readFileSync(hubFile, 'utf8'))
      if (current?.pid === process.pid) rmSync(hubFile, { force: true })
    } catch { /* 文件不存在或已被替换 */ }
    try {
      const current = JSON.parse(readFileSync(externalHubFile, 'utf8'))
      if (current?.pid === process.pid) rmSync(externalHubFile, { force: true })
    } catch { /* 文件不存在或已被替换 */ }
    try {
      await Promise.race([
        app.sessionManager.closeAll({ timeoutMs: 3000 }),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(resolveTimeout, 3500)
          timer.unref?.()
        }),
      ])
    } catch { /* 退出路径尽力而为 */ }
    try {
      await Promise.race([
        app.windowDocker.restoreAll(),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(resolveTimeout, 1500)
          timer.unref?.()
        }),
      ])
    } catch { /* 退出路径尽力而为 */ }
    app.dispose()
    await new Promise((resolveClose) => {
      const timer = setTimeout(() => resolveClose(), 1500)
      timer.unref?.()
      server.close(() => { clearTimeout(timer); resolveClose() })
      try { server.closeIdleConnections?.() } catch { /* ignore */ }
      try { server.closeAllConnections?.() } catch { /* ignore */ }
    })
  }

  return {
    ...app,
    app,
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    hubFile,
    externalHubFile,
    stableProxyPath,
    close,
  }
}
