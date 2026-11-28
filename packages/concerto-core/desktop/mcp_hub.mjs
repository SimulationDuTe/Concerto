/**
 * 常驻本地 MCP Hub（Phase 2）。
 *
 * 一条 HTTP JSON-RPC 2.0 端点（`POST /concerto/mcp`），把三类能力统一暴露给桌面端 Agent：
 * 1. 现有全部 Concerto 成员工具（直接复用 `runtime/tools.mjs`，不另起状态机）；
 * 2. 桌面端免传话工具 `concerto_pull_task` / `concerto_get_steers`；
 * 3. 全 Tool「顺路带回插话」：任意工具返回时自动夹带未送达插话并标记 `delivered_mcp`。
 *
 * 身份与作用域：`agentId` → 单实例租约 → 项目 → 项目 run 绑定，再按编队还原 commander / worker / reviewer。
 */
import { readJsonBody, sendJson } from '../runtime/http.mjs'
import { buildToolDefinitions, executeMemberToolCall } from '../runtime/tools.mjs'
import { getCatalogAgent } from './agent_catalog.mjs'
import { PROXY_PATH } from './mcp_config_injector.mjs'

export const MCP_PROTOCOL_VERSION = '2024-11-05'
const CONNECTED_WINDOW_MS = 10 * 60 * 1000

const jsonish = (value) => JSON.parse(JSON.stringify(value))

function roleInProject(project, agentId) {
  if (!project) return null
  if (project.roster?.commander === agentId) return 'commander'
  if ((project.roster?.workers ?? []).includes(agentId)) return 'worker'
  if ((project.roster?.reviewers ?? []).includes(agentId)) return 'reviewer'
  return null
}

function steerView(steer) {
  return { steerId: steer.steerId, text: String(steer.text ?? ''), createdAt: steer.createdAt ?? null, taskId: steer.taskId ?? null }
}

/**
 * @param {object} options
 * @param {object} options.runtime team_runtime
 * @param {object} options.workspaceStore 桌面工作区存储
 * @param {object} options.agentLease 单实例租约
 * @param {string} options.authToken 桌面服务启动 token（Bearer 校验）
 * @param {object} [options.toolDeps] runtime/tools 的依赖注入（dispatch 等）
 * @param {Array} [options.catalog] Agent 目录
 * @param {string} [options.proxyPath] stdio 代理脚本路径（注入配置时使用）
 * @param {Array} [options.pluginTools] 额外注册的工具（`{ name, description, inputSchema, handler(agentId,args) }`）
 * @param {Function} [options.directTools] `(agentId) => Promise<[{ name, server, tool, description, inputSchema }]>`（直出模式）
 * @param {Function} [options.callGlobalTool] `({ server, tool, arguments }) => Promise<object>`（直出工具调用）
 * @param {() => number} [options.now]
 */
export function createDesktopMcpHub({
  runtime,
  workspaceStore,
  agentLease,
  authToken,
  toolDeps = {},
  catalog,
  proxyPath = PROXY_PATH,
  pluginTools = [],
  directTools = null,
  callGlobalTool = null,
  now = () => Date.now(),
} = {}) {
  const statuses = new Map()
  let baseUrl = ''
  // 运行时端点快照：createDesktopServer 收到真实端口后写入；纯 createDesktopApp() 场景保持 null。
  const endpoints = { hubFile: null, stableProxyPath: null }

  const catalogOf = (agentId) => {
    const list = Array.isArray(catalog) ? catalog : []
    return getCatalogAgent(agentId, list)
  }

  /** agentId → 租约 → 项目 → run 绑定；返回角色与当前活动任务/执行。 */
  function resolveContext(agentId, { taskId = null } = {}) {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return { ok: false, code: 'invalid', detail: 'agentId is required' }
    const lease = agentLease?.leaseOf?.(id) ?? null
    if (!lease) return { ok: false, code: 'idle', agentId: id, detail: '该桌面端当前没有归属项目（未上座或被其他项目占用）' }
    const project = workspaceStore?.getProject?.(lease.projectId) ?? null
    if (!project) return { ok: false, code: 'not_found', agentId: id, detail: `租约指向的项目 "${lease.projectId}" 不存在` }
    const roleKind = roleInProject(project, id)
    if (!roleKind) return { ok: false, code: 'unauthorized', agentId: id, detail: '该桌面端不在项目编队中' }
    const binding = runtime.getBinding(project.sessionId)
    if (!binding) return { ok: false, code: 'not_found', agentId: id, detail: '项目 run 绑定已失效' }
    const snapshot = runtime.getStatus(binding.teamSessionId)

    const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
    const executions = Array.isArray(snapshot?.executions) ? snapshot.executions : []
    const active = tasks
      .filter((task) => task.memberId === id && ['running', 'review'].includes(task.state))
      .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))[0] ?? null
    const task = (taskId && tasks.find((item) => item.taskId === taskId)) || active
    const execution = task
      ? executions.find((item) => item.taskId === task.taskId && item.memberId === id
        && ['running', 'waiting_input', 'waiting_approval', 'approval_requested', 'question_persisted'].includes(item.state))
      : null

    return {
      ok: true,
      agentId: id,
      agent: catalogOf(id),
      lease,
      project,
      binding,
      snapshot,
      roleKind,
      task,
      executionId: execution?.executionId ?? task?.executionId ?? null,
      scope: {
        ...binding,
        sessionId: project.sessionId,
        roleKind,
        memberId: id,
        ...(task ? { taskId: task.taskId } : {}),
        ...(execution?.executionId ?? task?.executionId ? { executionId: execution?.executionId ?? task.executionId } : {}),
      },
    }
  }

  function pendingSteers(ctx) {
    if (!ctx?.ok || !ctx.task?.taskId) return []
    const out = runtime.listTaskSteers(ctx.binding.teamSessionId, ctx.task.taskId, { pendingOnly: true })
    if (!out?.ok) return []
    return out.steers.map((steer) => ({ ...steerView(steer), taskId: ctx.task.taskId }))
  }

  function markDelivered(ctx, steers, delivery = 'delivered_mcp') {
    if (!ctx?.ok || !ctx.task?.taskId || steers.length === 0) return 0
    let delivered = 0
    for (const steer of steers) {
      const out = runtime.markSteerDelivered(ctx.binding.teamSessionId, ctx.task.taskId, steer.steerId, delivery)
      if (out?.ok) delivered += 1
    }
    return delivered
  }

  function taskContract(ctx) {
    const { task, snapshot } = ctx
    if (!task) return null
    const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
    const dependencies = (task.dependsOn ?? []).map((depId) => {
      const dep = tasks.find((item) => item.taskId === depId)
      if (!dep) return { taskId: depId, state: 'unknown', title: '' }
      return {
        taskId: dep.taskId,
        title: dep.title,
        state: dep.state,
        result: dep.result
          ? {
            resultId: dep.result.resultId ?? null,
            summary: dep.result.summary ?? '',
            artifactRefs: Array.isArray(dep.result.artifactRefs) ? dep.result.artifactRefs : [],
          }
          : null,
      }
    })
    return {
      taskId: task.taskId,
      executionId: ctx.executionId,
      state: task.state,
      title: task.title,
      objective: task.objective ?? '',
      acceptance: Array.isArray(task.acceptance) ? task.acceptance : [],
      constraints: Array.isArray(task.constraints) ? task.constraints : [],
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      worktreePath: task.worktree?.path ?? null,
      writeScope: task.writeScope ?? null,
      requiresReview: task.requiresReview === true,
      dependencies,
    }
  }

  function pullTask(agentId) {
    const ctx = resolveContext(agentId)
    if (!ctx.ok) {
      if (ctx.code !== 'idle') return ctx
      return {
        ok: true, idle: true, agentId: ctx.agentId, detail: ctx.detail, project: null, agent: catalogOf(agentId), task: null, pendingSteers: [],
      }
    }
    const steers = pendingSteers(ctx)
    return {
      ok: true,
      idle: !ctx.task,
      project: { projectId: ctx.project.projectId, name: ctx.project.name, cwd: ctx.project.cwd, runId: ctx.project.runId },
      agent: { agentId: ctx.agentId, roleKind: ctx.roleKind, name: ctx.agent?.name ?? ctx.agentId },
      task: taskContract(ctx),
      pendingSteers: steers,
      ...(ctx.task ? {} : { detail: '当前没有待执行任务，等待指挥者派发' }),
    }
  }

  function getSteers(agentId, { taskId = null, markDelivered: shouldMark = true } = {}) {
    const ctx = resolveContext(agentId, { taskId })
    if (!ctx.ok) return ctx
    if (!ctx.task) return { ok: true, agentId, taskId: null, steers: [], delivered: 0, detail: '当前没有活动任务' }
    const steers = pendingSteers(ctx)
    const delivered = shouldMark === false ? 0 : markDelivered(ctx, steers)
    return { ok: true, agentId, taskId: ctx.task.taskId, steers, delivered }
  }

  const pluginByName = new Map(
    (Array.isArray(pluginTools) ? pluginTools : [])
      .filter((tool) => tool && typeof tool.name === 'string' && tool.name)
      .map((tool) => [tool.name, tool]),
  )
  const directCache = new Map()
  const directCacheAt = new Map()

  /** 直出模式解析：按 Agent 缓存 30s，避免每次 tools/call 都重拉上游清单。 */
  async function directToolsOf(agentId) {
    if (typeof directTools !== 'function' || !agentId) return []
    const cachedAt = directCacheAt.get(agentId) ?? 0
    if (now() - cachedAt < 30_000) return directCache.get(agentId) ?? []
    let list = []
    try {
      list = await directTools(agentId)
    } catch {
      list = []
    }
    directCache.set(agentId, Array.isArray(list) ? list : [])
    directCacheAt.set(agentId, now())
    return directCache.get(agentId)
  }

  async function toolDescriptors(roleKind, agentId) {
    const definitions = buildToolDefinitions(runtime, toolDeps)
      .filter((def) => def.roles.includes(roleKind))
      .map((def) => ({ name: def.name, description: def.description, inputSchema: def.parameters }))
    const desktopTools = [
      {
        name: 'concerto_pull_task',
        description: 'Claim the current desktop task contract for this agent: task objective, acceptance, constraints, worktree path, completed upstream dependency summaries, and undelivered user steers. Call this first every turn.',
        inputSchema: { type: 'object', additionalProperties: false, properties: { agentId: { type: 'string' } } },
      },
      {
        name: 'concerto_get_steers',
        description: 'Read undelivered user interrupts for the current task. Marks them delivered by default (delivered_mcp) so the desktop UI shows ✓ 成员已收到插话.',
        inputSchema: {
          type: 'object', additionalProperties: false,
          properties: {
            agentId: { type: 'string' },
            taskId: { type: 'string' },
            markDelivered: { type: 'boolean' },
          },
        },
      },
    ]
    const globals = [...pluginByName.values()].map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    }))
    const direct = (await directToolsOf(agentId)).map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    }))
    return [...desktopTools, ...globals, ...direct, ...definitions]
  }

  function remember(agentId, toolName, projectId) {
    const previous = statuses.get(agentId) ?? { calls: 0 }
    statuses.set(agentId, {
      agentId,
      lastSeenAt: new Date(now()).toISOString(),
      lastTool: toolName,
      calls: previous.calls + 1,
      projectId: projectId ?? previous.projectId ?? null,
    })
  }

  /** 任意工具成功后顺路带回插话：夹带 `_concertoSteers` 并标记为 MCP 已送达。 */
  async function callTool(agentId, toolName, args = {}) {
    // 全局中心工具（懒发现元工具 + 分层 Skill 读取）不需要租约，先于任何项目上下文处理。
    const plugin = pluginByName.get(toolName)
    if (plugin) {
      try {
        const out = await plugin.handler(agentId, args)
        remember(agentId, toolName, null)
        return out === undefined ? { ok: true } : jsonish(out)
      } catch (error) {
        return { ok: false, code: 'internal_error', detail: String(error?.message || error) }
      }
    }
    if (toolName.includes('__') && typeof callGlobalTool === 'function') {
      const direct = (await directToolsOf(agentId)).find((tool) => tool.name === toolName)
      if (direct) {
        try {
          const out = await callGlobalTool({ server: direct.server, tool: direct.tool, arguments: args })
          remember(agentId, toolName, null)
          return jsonish(out)
        } catch (error) {
          return { ok: false, code: 'upstream_error', detail: String(error?.message || error) }
        }
      }
    }
    if (toolName === 'concerto_pull_task') {
      const out = pullTask(agentId)
      if (out.ok) remember(agentId, toolName, out.project?.projectId)
      return out
    }
    if (toolName === 'concerto_get_steers') {
      const out = getSteers(agentId, { taskId: args.taskId ?? null, markDelivered: args.markDelivered !== false })
      if (out.ok) remember(agentId, toolName, null)
      return out
    }

    const ctx = resolveContext(agentId, { taskId: typeof args.taskId === 'string' ? args.taskId : null })
    if (!ctx.ok) return ctx
    if (!ctx.task && ['report_progress', 'submit_result', 'submit_review', 'ask_task_question', 'get_task'].includes(toolName)) {
      return { ok: false, code: 'no_active_task', detail: '当前没有活动任务；先调用 concerto_pull_task 或等待派发' }
    }
    const result = await executeMemberToolCall(runtime, ctx.scope, toolName, args, toolDeps)
    const payload = result === undefined ? null : jsonish(result)
    if (payload?.ok === false) return payload
    remember(agentId, toolName, ctx.project.projectId)
    const steers = pendingSteers(ctx)
    if (steers.length === 0) return payload
    markDelivered(ctx, steers)
    const attached = steers.map((steer) => ({ steerId: steer.steerId, text: steer.text, createdAt: steer.createdAt }))
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      return { ...payload, _concertoSteers: attached }
    }
    return { ok: true, result: payload, _concertoSteers: attached }
  }

  function agentIdFrom(message, headers) {
    const header = headers?.['x-concerto-agent-id']
    const fromHeader = Array.isArray(header) ? header[0] : header
    if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim()
    const params = message?.params ?? {}
    const fromParams = params.agentId ?? params.arguments?.agentId
    return typeof fromParams === 'string' ? fromParams.trim() : ''
  }

  /** 处理单条 JSON-RPC 消息；通知返回 null。 */
  async function handleMessage(message, { headers = {} } = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } }
    }
    const id = message.id ?? null
    const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id')
    const method = String(message.method ?? '')

    if (method === 'initialize') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'concerto-desktop-hub', version: '0.2.0' },
          },
        },
      }
    }
    if (method === 'notifications/initialized' || (isNotification && method.startsWith('notifications/'))) {
      return { status: 204, body: null }
    }
    if (method === 'ping') return { status: 200, body: { jsonrpc: '2.0', id, result: {} } }

    if (method === 'tools/list') {
      const agentId = agentIdFrom(message, headers)
      const ctx = resolveContext(agentId)
      const roleKind = ctx.ok ? ctx.roleKind : 'worker'
      const tools = await toolDescriptors(roleKind, agentId)
      // 列工具同样证明这条 MCP 链路活着：让它点亮心跳，UI 的「MCP 活跃」不必等第一次取任务。
      if (agentId) remember(agentId, 'tools/list', ctx.ok ? ctx.projectId : null)
      return { status: 200, body: { jsonrpc: '2.0', id, result: { tools } } }
    }

    if (method === 'tools/call') {
      const agentId = agentIdFrom(message, headers)
      const params = message.params ?? {}
      const name = typeof params.name === 'string' ? params.name : ''
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      if (!agentId) {
        return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'agentId is required (x-concerto-agent-id header or params.agentId)' } } }
      }
      if (!name) return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'params.name is required' } } }
      let payload
      try {
        payload = await callTool(agentId, name, args)
      } catch (error) {
        payload = { ok: false, code: 'internal_error', detail: String(error?.message || error) }
      }
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: payload?.ok === false,
          },
        },
      }
    }

    return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } }
  }

  /** HTTP 入口：强制 Bearer 鉴权；支持单条与批量消息。 */
  async function handleHttp(req, res) {
    const header = req.headers.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!authToken || token !== authToken) {
      sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } })
      return
    }
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'method not allowed' } })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error?.message || error) } })
      return
    }
    const messages = Array.isArray(body) ? body : [body]
    const results = []
    let lastStatus = 200
    for (const message of messages) {
      const out = await handleMessage(message, { headers: req.headers })
      lastStatus = out.status
      if (out.body !== null) results.push(out.body)
    }
    if (results.length === 0) {
      res.writeHead(204)
      res.end()
      return
    }
    sendJson(res, Array.isArray(body) ? 200 : lastStatus, Array.isArray(body) ? results : results[0])
  }

  return {
    handleMessage,
    handleHttp,
    callTool,
    pullTask,
    getSteers,
    resolveContext,
    setBaseUrl(url) { baseUrl = typeof url === 'string' ? url : '' },
    hubInfo(apiBase = '/concerto') {
      return {
        url: baseUrl ? `${baseUrl.replace(/\/+$/, '')}${apiBase}/mcp` : null,
        token: authToken,
        proxyPath,
        hubFile: endpoints.hubFile,
        stableProxyPath: endpoints.stableProxyPath,
      }
    },
    /** 无状态端点文件（hub.json）与固定路径代理脚本由 server 层在 listen 成功后回填。 */
    setEndpoints(next = {}) {
      endpoints.hubFile = typeof next.hubFile === 'string' && next.hubFile ? next.hubFile : null
      endpoints.stableProxyPath = typeof next.stableProxyPath === 'string' && next.stableProxyPath ? next.stableProxyPath : null
      return { ...endpoints }
    },
    snapshot() { return [...statuses.values()].map((item) => jsonish(item)) },
    connectedAgents() {
      const cutoff = now() - CONNECTED_WINDOW_MS
      return [...statuses.values()]
        .filter((item) => Date.parse(item.lastSeenAt) >= cutoff)
        .map((item) => jsonish(item))
    },
    lastSeenOf(agentId) { return statuses.get(String(agentId ?? ''))?.lastSeenAt ?? null },
    reset() { statuses.clear() },
  }
}
