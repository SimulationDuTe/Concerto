/**
 * 上游 MCP 联邦聚合网关（Phase 4）。
 *
 * Concerto MCP Hub 是各桌面端**唯一入口**，本模块把唯一真源里的上游 MCP 聚合进来：
 * - 支持 `stdio`（子进程 + JSON-RPC 行协议）与 `http`（POST JSON-RPC）两种上游；
 * - **按需懒启动**：只有真正被检索 / 调用到时才拉起子进程；
 * - **空闲自动回收**（idleTimeoutMs）与**退出整树清理**（Windows `taskkill /T /F`）；
 * - **严格过滤自身**：名为 `concerto`、或 URL / env 指向本机 Concerto Hub 的条目一律不接入，杜绝递归套娃；
 * - **防 Token 爆炸**：默认懒发现是两个轻量元工具（`concerto_search_global_tools` +
 *   `concerto_call_global_tool`），只有按项目/按 Agent 勾选 `direct` 模式才直出少量上游工具；
 * - 密钥只在代理进程内用 `secretRef` / `env:VAR` 还原，**绝不进入模型上下文**。
 */
import { spawn, spawnSync } from 'node:child_process'
import readline from 'node:readline'
import { parseHarvestProposal, summarizeProposal } from './asset_harvester.mjs'
import { canReadGlobalSkill } from './resource_access.mjs'

export const GATEWAY_PROTOCOL_VERSION = '2024-11-05'
export const GATEWAY_DEFAULT_IDLE_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000
const TOOLS_CACHE_TTL_MS = 60_000
const MAX_SEARCH_RESULTS = 40
const LOCAL_HUB_RE = /(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:\d+)?\/[^/]*\/mcp\/?$/i

/** 该上游是否就是 Concerto 自己（递归套娃）。 */
export function isSelfReferential(entry, { hubUrl = '', env = process.env } = {}) {
  if (!entry) return true
  const id = String(entry.id ?? '').toLowerCase()
  if (id === 'concerto') return true
  if (String(entry.url ?? '') && LOCAL_HUB_RE.test(String(entry.url))) return true
  if (hubUrl && String(entry.url ?? '') === hubUrl) return true
  const rawEnv = entry.env && typeof entry.env === 'object' ? entry.env : {}
  if (Object.prototype.hasOwnProperty.call(rawEnv, 'CONCERTO_MCP_URL')) return true
  if (Object.prototype.hasOwnProperty.call(rawEnv, 'CONCERTO_MCP_TOKEN')) return true
  if (id === 'concerto-hub') return true
  void env
  return false
}

/**
 * @param {object} options
 * @param {object} options.registry createGlobalRegistry() 实例
 * @param {number} [options.idleTimeoutMs] 空闲回收阈值（默认 60s）
 * @param {Record<string,string>} [options.env] `env:VAR` 解析所用的环境变量表
 * @param {Function} [options.spawnImpl] 子进程工厂（测试可注入模拟 stdio 上游）
 * @param {Function} [options.fetchImpl] http 上游 fetch（测试可注入）
 * @param {() => number} [options.now]
 * @param {object} [options.logger]
 * @param {string} [options.hubUrl] 本机 Hub 的 MCP 端点（用于自身过滤）
 */
export function createMcpGateway({
  registry,
  idleTimeoutMs = GATEWAY_DEFAULT_IDLE_MS,
  env = process.env,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger = null,
  hubUrl = '',
} = {}) {
  const sessions = new Map()
  const startedAt = now()
  let liveHubUrl = typeof hubUrl === 'string' ? hubUrl : ''

  const sessionOf = (id) => {
    const latest = registry?.listMcpServers?.().find((item) => item.id === id) ?? null
    if (sessions.has(id)) {
      const existing = sessions.get(id)
      if (existing.state === 'stopped') existing.entry = latest
      return existing
    }
    const session = {
      id,
      entry: latest,
      state: 'stopped',
      child: null,
      rl: null,
      pending: new Map(),
      nextId: 1,
      tools: [],
      toolsAt: 0,
      lastUsedAt: null,
      lastError: '',
      timer: null,
    }
    sessions.set(id, session)
    return session
  }

  const clearIdle = (session) => {
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = null
    }
  }

  const scheduleIdle = (session) => {
    clearIdle(session)
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return
    session.timer = setTimeout(() => {
      session.timer = null
      if (session.pending.size === 0) stop(session.id, 'idle')
    }, idleTimeoutMs)
    session.timer.unref?.()
  }

  const killTree = (session) => {
    const child = session.child
    session.child = null
    if (!child || child.exitCode !== null) return
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      }
      // taskkill 失败（或注入的测试替身）时仍要拿到进程句柄，保证句柄一定被回收。
      child.kill('SIGTERM')
    } catch { /* 尽力而为 */ }
  }

  const stop = (id, reason = 'manual') => {
    const session = sessions.get(id)
    if (!session) return { ok: true, stopped: false, id }
    clearIdle(session)
    try { session.rl?.close() } catch { /* ignore */ }
    session.rl = null
    killTree(session)
    for (const [, pending] of session.pending) {
      pending.reject(new Error(`upstream stopped (${reason})`))
    }
    session.pending.clear()
    session.state = 'stopped'
    session.tools = []
    session.toolsAt = 0
    return { ok: true, stopped: true, id, reason }
  }

  const settle = (session, message) => {
    if (!message || typeof message !== 'object') return
    const id = message.id
    if (id === undefined || id === null) return
    const pending = session.pending.get(id)
    if (!pending) return
    session.pending.delete(id)
    if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)))
    else pending.resolve(message.result)
  }

  const writeStdio = (session, message) => {
    const child = session.child
    if (!child?.stdin?.writable) throw new Error('upstream stdin is not writable')
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  const requestStdio = (session, method, params) => new Promise((resolvePromise, rejectPromise) => {
    const id = session.nextId
    session.nextId += 1
    const timer = setTimeout(() => {
      session.pending.delete(id)
      rejectPromise(new Error(`upstream "${session.id}" timeout on ${method}`))
    }, REQUEST_TIMEOUT_MS)
    timer.unref?.()
    session.pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolvePromise(value) },
      reject: (error) => { clearTimeout(timer); rejectPromise(error) },
    })
    try {
      writeStdio(session, { jsonrpc: '2.0', id, method, params: params ?? {} })
    } catch (error) {
      session.pending.delete(id)
      rejectPromise(error)
    }
  })

  const requestHttp = async (session, method, params) => {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')
    const secrets = registry.resolveMcpSecrets(session.id, { env })
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(secrets.ok ? secrets.headers : {}),
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null
    timer?.unref?.()
    try {
      const res = await fetchImpl(session.entry.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: session.nextId++, method, params: params ?? {} }),
        ...(controller ? { signal: controller.signal } : {}),
      })
      if (res.status === 204) return {}
      const body = await res.json()
      if (body?.error) throw new Error(body.error.message || JSON.stringify(body.error))
      return body?.result ?? {}
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const request = async (session, method, params) => {
    if (session.entry?.transport === 'http') return requestHttp(session, method, params)
    return requestStdio(session, method, params)
  }

  /** 懒启动：只有真正需要时才拉起子进程 / 建立连接，并完成 initialize 握手。 */
  const ensure = async (id) => {
    const session = sessionOf(id)
    if (!session.entry) throw new Error(`unknown upstream "${id}"`)
    if (session.state === 'running') return session
    if (session.entry.transport === 'http') {
      session.state = 'running'
      session.lastUsedAt = new Date(now()).toISOString()
      scheduleIdle(session)
      return session
    }
    const secrets = registry.resolveMcpSecrets(id, { env })
    const childEnv = { ...env, ...(secrets.ok ? secrets.env : {}) }
    let child
    try {
      child = spawnImpl(session.entry.command, session.entry.args, {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      session.state = 'error'
      session.lastError = String(error?.message || error)
      throw error
    }
    session.child = child
    session.state = 'running'
    session.lastUsedAt = new Date(now()).toISOString()
    session.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    session.rl.on('line', (line) => {
      const text = String(line ?? '').trim()
      if (!text) return
      try { settle(session, JSON.parse(text)) } catch { /* 上游日志行忽略 */ }
    })
    child.stdout?.on?.('error', () => { /* ignore */ })
    child.on?.('exit', () => {
      session.state = 'stopped'
      session.child = null
    })
    child.on?.('error', (error) => {
      session.state = 'error'
      session.lastError = String(error?.message || error)
    })
    await request(session, 'initialize', {
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'concerto-gateway', version: '0.1.0' },
    })
    try { writeStdio(session, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) } catch { /* ignore */ }
    scheduleIdle(session)
    return session
  }

  const touch = (session) => {
    session.lastUsedAt = new Date(now()).toISOString()
    scheduleIdle(session)
  }

  const allowedSet = (value) => (Array.isArray(value) ? new Set(value) : null)
  const serverAllowed = (entry, allowed) => !allowed || allowed.has(entry.id)

  /** 上游工具清单（带 60s 缓存，避免每次都拉起一轮). */
  const listTools = async (id, { force = false, allowedServers = null } = {}) => {
    const allowed = allowedSet(allowedServers)
    const session = sessionOf(id)
    if (!session.entry) return { ok: false, code: 'not_found', detail: `上游 "${id}" 不存在` }
    if (allowed && !allowed.has(id)) {
      return { ok: false, code: 'unauthorized', server: id, detail: `当前项目席位未获准访问上游 "${id}"` }
    }
    if (isSelfReferential(session.entry, { hubUrl: liveHubUrl, env })) {
      return { ok: false, code: 'recursive', detail: `上游 "${id}" 指向 Concerto 自身，已拒绝接入` }
    }
    if (!force && session.toolsAt && now() - session.toolsAt < TOOLS_CACHE_TTL_MS) {
      return { ok: true, server: id, tools: session.tools, cached: true }
    }
    try {
      await ensure(id)
      const result = await request(session, 'tools/list', {})
      const tools = (Array.isArray(result?.tools) ? result.tools : []).map((tool) => ({
        name: String(tool?.name ?? ''),
        description: String(tool?.description ?? ''),
        inputSchema: tool?.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
      })).filter((tool) => tool.name)
      session.tools = tools
      session.toolsAt = now()
      touch(session)
      return { ok: true, server: id, tools }
    } catch (error) {
      session.lastError = String(error?.message || error)
      return { ok: false, code: 'upstream_error', server: id, detail: session.lastError }
    }
  }

  /** 懒发现：按关键词 / 服务器名检索上游工具摘要。 */
  const searchTools = async ({ query = '', server = '', limit = 12, allowedServers = null } = {}) => {
    const q = String(query ?? '').trim().toLowerCase()
    const only = String(server ?? '').trim()
    const allowed = allowedSet(allowedServers)
    if (only && allowed && !allowed.has(only)) {
      return { ok: false, code: 'unauthorized', detail: `当前项目席位未获准访问上游 "${only}"` }
    }
    const cap = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(limit) || 12))
    const servers = (registry?.listMcpServers?.() ?? []).filter((entry) => {
      if (entry.enabled === false) return false
      if (!serverAllowed(entry, allowed)) return false
      if (only && entry.id !== only) return false
      return !isSelfReferential(entry, { hubUrl: liveHubUrl, env })
    })
    const results = []
    const errors = []
    for (const entry of servers) {
      const listed = await listTools(entry.id)
      if (!listed.ok) {
        errors.push({ server: entry.id, code: listed.code, detail: listed.detail })
        continue
      }
      for (const tool of listed.tools) {
        if (q && !`${entry.id} ${tool.name} ${tool.description}`.toLowerCase().includes(q)) continue
        results.push({
          server: entry.id,
          tool: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })
        if (results.length >= cap) break
      }
      if (results.length >= cap) break
    }
    return { ok: true, query: q, servers: servers.length, results, errors, truncated: results.length >= cap }
  }

  /** 按需代理调用：透明回填密库里的 env / header，密钥永不出现在返回值里。 */
  const callTool = async ({ server, tool, arguments: args = {}, allowedServers = null } = {}) => {
    const id = String(server ?? '').trim()
    const name = String(tool ?? '').trim()
    if (!id || !name) return { ok: false, code: 'invalid', detail: 'server 与 tool 必填' }
    const allowed = allowedSet(allowedServers)
    if (allowed && !allowed.has(id)) {
      return { ok: false, code: 'unauthorized', server: id, detail: `当前项目席位未获准访问上游 "${id}"` }
    }
    const session = sessionOf(id)
    if (!session.entry) return { ok: false, code: 'not_found', detail: `上游 "${id}" 不存在` }
    if (isSelfReferential(session.entry, { hubUrl: liveHubUrl, env })) {
      return { ok: false, code: 'recursive', detail: `上游 "${id}" 指向 Concerto 自身，已拒绝调用` }
    }
    try {
      await ensure(id)
      const result = await request(session, 'tools/call', { name, arguments: args && typeof args === 'object' ? args : {} })
      touch(session)
      const content = Array.isArray(result?.content) ? result.content : []
      const text = content.map((item) => (item?.type === 'text' ? String(item.text ?? '') : `[${item?.type ?? 'item'}]`)).join('\n')
      return { ok: true, server: id, tool: name, content, text, isError: result?.isError === true }
    } catch (error) {
      const detail = String(error?.message || error)
      session.lastError = detail
      return { ok: false, code: 'upstream_error', server: id, tool: name, detail }
    }
  }

  /** `direct` 模式：把勾选上游的工具直出给某个 Agent（工具名加 `<server>__` 前缀）。 */
  const directTools = async (serverIds = [], { allowedServers = null } = {}) => {
    const out = []
    const allowed = allowedSet(allowedServers)
    for (const id of Array.isArray(serverIds) ? serverIds : []) {
      if (allowed && !allowed.has(id)) continue
      const listed = await listTools(id, { allowedServers })
      if (!listed.ok) continue
      for (const tool of listed.tools) {
        out.push({
          name: `${id}__${tool.name}`,
          server: id,
          tool: tool.name,
          description: `[${id}] ${tool.description}`,
          inputSchema: tool.inputSchema,
        })
      }
    }
    return out
  }

  /** 网关运行态（UI 展示，不含任何密钥）。 */
  const describe = () => {
    const servers = registry?.listMcpServers?.() ?? []
    return servers.map((entry) => {
      const session = sessions.get(entry.id) ?? null
      return {
        id: entry.id,
        name: entry.name,
        transport: entry.transport,
        enabled: entry.enabled,
        selfReferential: isSelfReferential(entry, { hubUrl: liveHubUrl, env }),
        state: session?.state ?? 'stopped',
        lastUsedAt: session?.lastUsedAt ?? null,
        lastError: session?.lastError ?? '',
        toolCount: session?.tools?.length ?? 0,
        secretRefs: entry.secretRefs?.length ?? 0,
      }
    })
  }

  const close = () => {
    const stopped = []
    for (const id of [...sessions.keys()]) {
      const out = stop(id, 'shutdown')
      if (out.stopped) stopped.push(id)
    }
    sessions.clear()
    return { ok: true, stopped, uptimeMs: now() - startedAt }
  }

  return {
    searchTools,
    callTool,
    listTools,
    directTools,
    describe,
    stopUpstream: stop,
    close,
    isSelfReferential: (entry) => isSelfReferential(entry, { hubUrl: liveHubUrl, env }),
    setHubUrl: (url) => { liveHubUrl = typeof url === 'string' ? url : '' },
    idleTimeoutMs,
  }
}

/**
 * 向 MCP Hub 注册的轻量元工具 + 分层 Skill 读取工具。
 * 全部是「按需读取」：默认只回摘要，绝不一次性把全部 Skill / 上游工具塞进上下文。
 */
export function buildGatewayTools(gateway, registry, { resolveAccess = null } = {}) {
  const accessOf = async (agentId) => {
    if (typeof resolveAccess !== 'function') {
      return { ok: true, legacy: true, skillCategories: null, allowedServers: null, directServers: [] }
    }
    try {
      return await resolveAccess(agentId)
    } catch (error) {
      return { ok: false, code: 'unauthorized', detail: String(error?.message || error) }
    }
  }
  const categoryVisible = (access, category) => {
    if (!Array.isArray(access?.skillCategories)) return true
    return access.skillCategories.includes(category)
  }
  return [
    {
      name: 'concerto_search_global_tools',
      description: '按关键词或服务器名检索当前项目席位获准使用的上游 MCP 工具摘要，返回 {server, tool, description, inputSchema} 列表；不会一次性注入全部工具。未获准上游不会启动，也不会出现在结果里。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '关键词，匹配服务器名 / 工具名 / 描述' },
          server: { type: 'string', description: '只检索某个上游服务器' },
          limit: { type: 'number', description: '最多返回条数（默认 12，上限 40）' },
        },
      },
      handler: async (agentId, args = {}) => {
        const access = await accessOf(agentId)
        if (!access.ok) return access
        return gateway.searchTools({
          query: args.query ?? '',
          server: args.server ?? '',
          limit: args.limit ?? 12,
          allowedServers: access.allowedServers ?? null,
        })
      },
    },
    {
      name: 'concerto_call_global_tool',
      description: '按需代理调用一个当前项目席位获准使用的上游 MCP 工具；Concerto 在本地用隔离密库回填 env/header 后再调用。调用时再次检查授权，密钥永远不会出现在返回内容里。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['server', 'tool'],
        properties: {
          server: { type: 'string' },
          tool: { type: 'string' },
          arguments: { type: 'object', description: '透传给上游工具的参数' },
        },
      },
      handler: async (agentId, args = {}) => {
        const access = await accessOf(agentId)
        if (!access.ok) return access
        return gateway.callTool({
          server: args.server,
          tool: args.tool,
          arguments: args.arguments && typeof args.arguments === 'object' ? args.arguments : {},
          allowedServers: access.allowedServers ?? null,
        })
      },
    },
    {
      name: 'concerto_list_skills',
      description: '列出当前项目席位获准的全局 Skill 分类与极简摘要（默认不含正文）。可用 category 过滤，真正需要时再用 concerto_read_skill 读取正文。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          category: { type: 'string', description: '分类 id，如 frontend-aesthetics' },
          keyword: { type: 'string' },
        },
      },
      handler: async (agentId, args = {}) => {
        const access = await accessOf(agentId)
        if (!access.ok) return access
        const wantedCategory = String(args.category ?? '').trim()
        if (wantedCategory && !categoryVisible(access, wantedCategory)) {
          return { ok: false, code: 'unauthorized', detail: `当前席位未获准读取分类 "${wantedCategory}"` }
        }
        const skills = registry.listSkills({ category: wantedCategory, keyword: args.keyword ?? '' })
          .filter((skill) => canReadGlobalSkill(access, skill))
        const usedCategories = new Set(skills.map((skill) => skill.category))
        const categories = registry.listCategories().filter((item) => (
          access.skillIds == null ? categoryVisible(access, item.id) : usedCategories.has(item.id)
        ))
        return { ok: true, categories, skills }
      },
    },
    {
      name: 'concerto_read_skill',
      description: '按 skillId 按需读取当前席位获准的全局 Skill 正文（SKILL.md）；可选 referencePath 读取 references/ 下的单个参考文件。读取时再次检查分类授权，路径穿越会被拒绝。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['skillId'],
        properties: {
          skillId: { type: 'string' },
          referencePath: { type: 'string', description: '相对 Skill 目录的路径，例如 references/checklist.md' },
        },
      },
      handler: async (agentId, args = {}) => {
        const skillId = String(args.skillId ?? '').trim()
        if (!skillId) return { ok: false, code: 'invalid', detail: 'skillId 必填' }
        const access = await accessOf(agentId)
        if (!access.ok) return access
        if (access.skillIds != null && !access.skillIds.includes(skillId)) {
          return { ok: false, code: 'unauthorized', detail: `当前项目未启用 Skill "${skillId}"` }
        }
        const out = registry.getSkill(skillId)
        if (!out.ok) return out
        if (!canReadGlobalSkill(access, out.skill)) {
          return { ok: false, code: 'unauthorized', detail: `当前席位未获准读取 Skill "${skillId}"` }
        }
        if (args.referencePath) return registry.readSkillReference(skillId, args.referencePath)
        return {
          ok: true,
          skillId,
          skill: out.skill,
          content: out.content,
          references: out.references.map((item) => item.path),
        }
      },
    },
    {
      name: 'concerto_propose_global_import',
      description: '校验并结构化预览一份全局 Skill/MCP 聚合提案（只读校验，绝不自动改写磁盘，需由用户在工作台确认后再原子落盘）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          skills: { type: 'array', description: '规范化后的 Skill 列表' },
          mcpServers: { type: 'array', description: '待迁入唯一真源的脱敏 MCP 列表（保留 {{SECRET_REF_N}}）' },
          merges: { type: 'array', description: '重复项合并建议' },
          converge: { type: 'array', description: '各桌面端分类映射与 MCP 收敛计划' },
        },
      },
      handler: async (agentId, args = {}) => {
        const access = await accessOf(agentId)
        if (!access.ok) return access
        const parsed = parseHarvestProposal(args)
        if (!parsed.ok) return parsed
        return {
          ok: true,
          applied: false,
          confirmationRequired: true,
          summary: summarizeProposal(parsed.proposal),
          proposal: parsed.proposal,
          warnings: parsed.warnings,
        }
      },
    },
  ]
}
