/**
 * 安全幂等 MCP 配置注入器（Phase 2）。
 *
 * 把常驻本地 MCP Hub 通过 `mcp-stdio-proxy.mjs` 接入各桌面端：
 * - JSON 配置（Cursor / Claude Desktop / Antigravity / Trae / DSH / 候选 IDE）：只管理 `mcpServers.concerto`；
 * - TOML 配置（Codex `config.toml`）：只管理 `[mcp_servers.concerto]` 一张表，其余表项与注释原样保留。
 *
 * 安全约束：
 * - 写入前必留 `<config>.concerto.bak`；首份原始文件另存 `<config>.concerto.orig.bak`，永不被二次覆盖；
 * - 同目录 tmp + rename 原子替换；
 * - 解析失败时拒绝写入，绝不覆盖用户文件。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getCatalogAgent, buildAgentCatalog } from './agent_catalog.mjs'
import { expandConfigPath } from './discovery.mjs'

export const PROXY_PATH = resolve(import.meta.dirname, '../connector/mcp-stdio-proxy.mjs')
const CONFIG_KEY = 'concerto'
const TOML_HEADER = `[mcp_servers.${CONFIG_KEY}]`

const tomlString = (value) => JSON.stringify(String(value ?? ''))

function resolveAgent(agentId, options) {
  const catalog = Array.isArray(options.catalog) ? options.catalog : buildAgentCatalog()
  return getCatalogAgent(agentId, catalog)
}

function resolveTarget(agent, options) {
  const explicit = typeof options.configPath === 'string' && options.configPath.trim() ? options.configPath.trim() : ''
  const raw = explicit || (agent.mcpConfigPaths ?? [])[0] || ''
  const homeDir = options.homeDir ?? process.env.HOME ?? process.env.USERPROFILE
  const env = options.env ?? process.env
  const configPath = explicit ? resolve(explicit) : expandConfigPath(raw, { homeDir, env })
  const format = /\.toml$/i.test(configPath) ? 'toml' : 'json'
  return { configPath, format }
}

/** 生成 stdio MCP 服务器条目：任何支持 stdio 的桌面端都能直连常驻 Hub。 */
export function buildMcpServerEntry(agentId, hubInfo = {}, options = {}) {
  const proxyPath = options.proxyPath ?? PROXY_PATH
  const env = {
    CONCERTO_MCP_URL: String(hubInfo.url ?? ''),
    CONCERTO_MCP_TOKEN: String(hubInfo.token ?? ''),
    CONCERTO_AGENT_ID: String(agentId ?? ''),
  }
  if (hubInfo.command) {
    return { command: String(hubInfo.command), args: Array.isArray(hubInfo.args) ? [...hubInfo.args] : [proxyPath], env }
  }
  return { command: 'node', args: [proxyPath], env }
}

function isAppManaged(agent) {
  return agent?.capabilities?.mcp === true && agent.mcpConfigMode === 'app_managed'
}

/**
 * 应用内配置型端（豆包工作端）：生成一份可直接抄进「新增自定义连接器」表单的 stdio 配置。
 *
 * 关键点是 `--auto`：代理每次请求现读 hub.json，Concerto 重启换端口/令牌、换成便携版 exe 都不用重配。
 * 因此 env 里**不再需要** URL/Token（保留 CONCERTO_AGENT_ID 只是让表单更直观）。
 */
export function buildManualMcpConfig(agentId, options = {}) {
  const id = String(agentId ?? '').trim()
  const stableProxyPath = String(options.stableProxyPath ?? options.proxyPath ?? '').trim()
  const defaultHubFile = join(options.homeDir ?? os.homedir(), '.concerto', 'hub.json')
  const hubFile = String(options.hubFile ?? defaultHubFile).trim() || defaultHubFile
  const args = [stableProxyPath, '--auto', `--agent=${id}`]
  if (resolve(hubFile) !== resolve(defaultHubFile)) args.push(`--hub=${hubFile}`)
  const env = { CONCERTO_AGENT_ID: id }
  const entry = { command: 'node', args: [...args], env: { ...env } }
  const quote = (value) => (/[\s"]/u.test(value) ? `"${value}"` : value)
  return {
    agentId: id,
    transport: 'stdio',
    command: 'node',
    args,
    // 参数字段里不要再塞 node（命令是单独一栏），粘贴时避免重复可执行文件。
    argsLine: args.map(quote).join(' '),
    env,
    hubFile,
    stableProxyPath,
    mcpServersJson: `${JSON.stringify({ mcpServers: { [CONFIG_KEY]: entry } }, null, 2)}\n`,
    steps: [
      '打开豆包工作端 → 技能 / 连接器 → 新增自定义连接器（传输类型选 stdio）',
      '命令填 node，参数粘贴上面的参数行，点「连接」即可（配置一次，重启 Concerto 也不失效）',
    ],
  }
}

function appManagedResult(agent, options = {}, extra = {}) {
  const manualConfig = buildManualMcpConfig(agent.id, options)
  return {
    ok: false,
    code: 'app_managed',
    appManaged: true,
    agentId: agent.id,
    configPath: '',
    detail: `${agent.name} 的 MCP 走应用内「自定义连接器」，没有可写的本地明文配置文件；请把 manualConfig 填进豆包表单一次`,
    manualConfig,
    ...extra,
  }
}

function tomlBlock(entry) {
  const args = entry.args.map(tomlString).join(', ')
  const envPairs = Object.entries(entry.env).map(([key, value]) => `${key} = ${tomlString(value)}`).join(', ')
  return [
    TOML_HEADER,
    `command = ${tomlString(entry.command)}`,
    `args = [${args}]`,
    `env = { ${envPairs} }`,
  ].join('\n')
}

function findTomlBlock(text) {
  const lines = String(text).split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === TOML_HEADER)
  if (start < 0) return null
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) { end = index; break }
  }
  return { lines, start, end }
}

function removeTomlBlock(text) {
  const found = findTomlBlock(text)
  if (!found) return { removed: false, text: String(text) }
  const before = found.lines.slice(0, found.start)
  const after = found.lines.slice(found.end)
  while (before.length > 0 && before[before.length - 1].trim() === '') before.pop()
  const merged = [...before, ...after]
  let out = merged.join('\n')
  if (!out.endsWith('\n')) out += '\n'
  return { removed: true, text: out }
}

function upsertTomlBlock(text, block) {
  const cleaned = removeTomlBlock(text).text.replace(/\s+$/, '')
  const prefix = cleaned ? `${cleaned}\n\n` : ''
  return `${prefix}${block}\n`
}

function readConfig(configPath) {
  if (!existsSync(configPath)) return { existed: false, text: '' }
  return { existed: true, text: readFileSync(configPath, 'utf8') }
}

function atomicWrite(configPath, text) {
  const dir = dirname(configPath)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, configPath)
}

function backupBeforeWrite(configPath) {
  if (!existsSync(configPath)) return { backupPath: null, originalBackupPath: null }
  const backupPath = `${configPath}.concerto.bak`
  copyFileSync(configPath, backupPath)
  const originalBackupPath = `${configPath}.concerto.orig.bak`
  let createdOriginal = false
  if (!existsSync(originalBackupPath)) {
    copyFileSync(configPath, originalBackupPath)
    createdOriginal = true
  }
  return { backupPath, originalBackupPath, createdOriginal }
}

function jsonEntryOf(parsed) {
  return parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
    ? parsed.mcpServers[CONFIG_KEY] ?? null
    : null
}

const sameEntry = (left, right) => JSON.stringify(left) === JSON.stringify(right)

/**
 * 纯只读干跑：返回目标路径、变更类型与变更前后文本片段，绝不落盘。
 */
export function previewMcpInjection(agentId, hubInfo = {}, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (agent.capabilities?.mcp !== true) return { ok: false, code: 'unsupported', detail: `${agent.name} 没有本地 MCP 通道` }
  if (isAppManaged(agent)) return appManagedResult(agent, options)
  const { configPath, format } = resolveTarget(agent, options)
  if (!configPath) return { ok: false, code: 'unsupported', detail: `${agent.name} 未声明 MCP 配置路径` }
  const entry = buildMcpServerEntry(agent.id, hubInfo, options)
  const { existed, text } = readConfig(configPath)

  if (format === 'toml') {
    const block = tomlBlock(entry)
    const found = findTomlBlock(text)
    const before = found ? found.lines.slice(found.start, found.end).join('\n').trim() : ''
    const unchanged = before === block
    const after = unchanged ? before : block
    return {
      ok: true, agentId: agent.id, configPath, format, existed,
      changeType: unchanged ? 'unchanged' : (existed ? 'update' : 'create'),
      before, after, entry,
    }
  }

  let parsed = {}
  if (existed && text.trim()) {
    try { parsed = JSON.parse(text) } catch (error) {
      return { ok: false, code: 'invalid_config', detail: `现有 JSON 无法解析，已拒绝写入：${error.message}`, configPath }
    }
  }
  const before = jsonEntryOf(parsed)
  const next = { ...(parsed && typeof parsed === 'object' ? parsed : {}) }
  next.mcpServers = { ...(next.mcpServers ?? {}), [CONFIG_KEY]: entry }
  const after = next.mcpServers[CONFIG_KEY]
  const unchanged = before !== null && sameEntry(before, after)
  return {
    ok: true,
    agentId: agent.id,
    configPath,
    format,
    existed,
    changeType: unchanged ? 'unchanged' : (existed ? 'update' : 'create'),
    before: before ? JSON.stringify(before, null, 2) : '',
    after: JSON.stringify(after, null, 2),
    nextText: unchanged ? text : `${JSON.stringify(next, null, 2)}\n`,
    entry,
  }
}

/**
 * 幂等注入：写入 `concerto` 条目，保留用户全部其他配置；返回备份路径与是否实际写入。
 */
export function injectMcpConfig(agentId, hubInfo = {}, options = {}) {
  const preview = previewMcpInjection(agentId, hubInfo, options)
  if (!preview.ok) return preview
  if (preview.changeType === 'unchanged') {
    return { ok: true, ...preview, wrote: false, backupPath: null, originalBackupPath: null }
  }
  const { configPath, format } = preview
  const backup = backupBeforeWrite(configPath)
  let nextText = preview.nextText
  if (!nextText) {
    const read = readConfig(configPath)
    nextText = format === 'toml' ? upsertTomlBlock(read.text, tomlBlock(preview.entry)) : `${JSON.stringify({ mcpServers: { [CONFIG_KEY]: preview.entry } }, null, 2)}\n`
  }
  atomicWrite(configPath, nextText)
  return {
    ok: true,
    agentId: preview.agentId,
    configPath,
    format,
    changeType: preview.changeType,
    wrote: true,
    backupPath: backup.backupPath,
    originalBackupPath: backup.originalBackupPath,
    entry: preview.entry,
  }
}

/** 仅移除 `concerto` 条目，保留用户其他 MCP 与字段。 */
export function removeMcpConfig(agentId, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (agent.capabilities?.mcp !== true) return { ok: false, code: 'unsupported', detail: `${agent.name} 没有本地 MCP 通道` }
  if (isAppManaged(agent)) return appManagedResult(agent, options)
  const { configPath, format } = resolveTarget(agent, options)
  const { existed, text } = readConfig(configPath)
  if (!existed) return { ok: true, agentId: agent.id, configPath, removed: false, detail: '配置文件不存在，无需移除' }

  if (format === 'toml') {
    const result = removeTomlBlock(text)
    if (!result.removed) return { ok: true, agentId: agent.id, configPath, removed: false }
    const backup = backupBeforeWrite(configPath)
    atomicWrite(configPath, result.text)
    return { ok: true, agentId: agent.id, configPath, removed: true, wrote: true, ...backup }
  }

  let parsed
  try { parsed = JSON.parse(text) } catch (error) {
    return { ok: false, code: 'invalid_config', detail: `现有 JSON 无法解析，已拒绝写入：${error.message}`, configPath }
  }
  if (!parsed?.mcpServers || !Object.prototype.hasOwnProperty.call(parsed.mcpServers, CONFIG_KEY)) {
    return { ok: true, agentId: agent.id, configPath, removed: false }
  }
  delete parsed.mcpServers[CONFIG_KEY]
  if (Object.keys(parsed.mcpServers).length === 0 && options.pruneEmptyServers === true) delete parsed.mcpServers
  const backup = backupBeforeWrite(configPath)
  atomicWrite(configPath, `${JSON.stringify(parsed, null, 2)}\n`)
  return { ok: true, agentId: agent.id, configPath, removed: true, wrote: true, ...backup }
}

/**
 * 读取各端当前声明的全部 MCP 上游（只读，供收敛预览 / 采集复用）。
 * 只解析 `mcpServers` / `[mcp_servers.*]`，其它字段原样忽略。
 */
export function listConfiguredServers(agentId, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (agent.capabilities?.mcp !== true) return { ok: false, code: 'unsupported', detail: `${agent.name} 没有本地 MCP 通道` }
  if (isAppManaged(agent)) {
    return { ok: true, agentId: agent.id, configPath: '', format: 'none', servers: [], appManaged: true, detail: '应用内配置型端：没有本地明文 MCP 配置' }
  }
  const { configPath, format } = resolveTarget(agent, options)
  if (!configPath || !existsSync(configPath)) {
    return { ok: true, agentId: agent.id, configPath, format, exists: false, servers: [] }
  }
  const text = readFileSync(configPath, 'utf8')
  if (format === 'toml') {
    return { ok: true, agentId: agent.id, configPath, format, exists: true, servers: parseTomlMcpServers(text) }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, code: 'invalid_config', detail: `现有 JSON 无法解析：${error.message}`, configPath }
  }
  const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
  return {
    ok: true,
    agentId: agent.id,
    configPath,
    format,
    exists: true,
    servers: Object.entries(servers)
      .filter(([id]) => id !== CONFIG_KEY)
      .map(([id, entry]) => ({
        id,
        transport: entry?.url ? 'http' : 'stdio',
        command: typeof entry?.command === 'string' ? entry.command : '',
        args: Array.isArray(entry?.args) ? entry.args.map(String) : [],
        url: typeof entry?.url === 'string' ? entry.url : '',
        env: entry?.env && typeof entry.env === 'object' ? { ...entry.env } : {},
        headers: entry?.headers && typeof entry.headers === 'object' ? { ...entry.headers } : {},
      })),
  }
}

/** 极简 TOML 读取：只覆盖 `[mcp_servers.*]` 表（command / args / env / url）。 */
export function parseTomlMcpServers(text) {
  const servers = []
  let current = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const header = line.match(/^\s*\[mcp_servers\.([A-Za-z0-9._-]+)\]\s*$/)
    if (header) {
      current = {
        id: header[1], transport: 'stdio', command: '', args: [], url: '', env: {}, headers: {},
      }
      servers.push(current)
      continue
    }
    if (/^\s*\[/.test(line)) { current = null; continue }
    if (!current) continue
    const command = line.match(/^\s*command\s*=\s*"([^"]*)"/)
    if (command) { current.command = command[1]; continue }
    const url = line.match(/^\s*url\s*=\s*"([^"]*)"/)
    if (url) { current.url = url[1]; current.transport = 'http'; continue }
    const args = line.match(/^\s*args\s*=\s*\[(.*)\]\s*$/)
    if (args) {
      current.args = [...args[1].matchAll(/"([^"]*)"/g)].map((match) => match[1])
      continue
    }
    const env = line.match(/^\s*env\s*=\s*\{(.*)\}\s*$/)
    if (env) {
      for (const pair of env[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/g)) {
        current.env[pair[1]] = pair[2]
      }
    }
  }
  return servers.filter((server) => server.id !== CONFIG_KEY)
}

/** 删掉除 concerto 之外的 `[mcp_servers.*]` 表（收敛用）。 */
function stripForeignTomlServers(text, keepId) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = []
  let skipping = false
  for (const line of lines) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*$/)
    if (header) {
      if (/^mcp_servers\./.test(header[1]) && header[1] !== `mcp_servers.${keepId}`) {
        skipping = true
        continue
      }
      skipping = false
      out.push(line)
      continue
    }
    if (skipping) continue
    out.push(line)
  }
  let merged = out.join('\n').replace(/\n{3,}/g, '\n\n')
  if (!merged.endsWith('\n')) merged += '\n'
  return merged
}

/**
 * 收敛预览（纯只读）：把该端除 `concerto` 之外的上游迁移到唯一真源的差异清单。
 * 绝不落盘，供 UI 预览与用户确认。
 */
export function previewConvergeToHub(agentId, hubInfo = {}, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (isAppManaged(agent)) return appManagedResult(agent, options)
  const listed = listConfiguredServers(agentId, options)
  if (!listed.ok) return listed
  const injection = previewMcpInjection(agentId, hubInfo, options)
  if (!injection.ok) return injection
  const { configPath, format, servers } = listed
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  let nextText = ''
  if (format === 'toml') {
    const stripped = stripForeignTomlServers(existing, CONFIG_KEY)
    nextText = upsertTomlBlock(stripped, tomlBlock(injection.entry))
  } else {
    let parsed = {}
    if (existing.trim()) {
      try { parsed = JSON.parse(existing) } catch (error) {
        return { ok: false, code: 'invalid_config', detail: `现有 JSON 无法解析，已拒绝收敛：${error.message}`, configPath }
      }
    }
    const next = { ...(parsed && typeof parsed === 'object' ? parsed : {}) }
    next.mcpServers = { [CONFIG_KEY]: injection.entry }
    nextText = `${JSON.stringify(next, null, 2)}\n`
  }
  return {
    ok: true,
    agentId: listed.agentId,
    configPath,
    format,
    migrated: servers.map((server) => server.id),
    servers,
    before: existing,
    after: nextText,
    unchanged: servers.length === 0 && injection.changeType === 'unchanged',
  }
}

/**
 * 收敛为「只连 concerto 唯一入口」：先把其它上游写进唯一真源（含密钥搬进 0600 密库），
 * 再原子重写该端配置，`.concerto.orig.bak` 保留首份原始文件供无损还原。
 */
export function convergeToHub(agentId, hubInfo = {}, options = {}) {
  const registry = options.registry ?? null
  // 应用内配置型没有可迁移的本地上游配置：先短路，避免误报「缺少 registry」。
  const appManagedAgent = resolveAgent(agentId, options)
  if (appManagedAgent && isAppManaged(appManagedAgent)) return appManagedResult(appManagedAgent, options)
  if (!registry) return { ok: false, code: 'invalid', detail: '收敛需要注入全局唯一真源 registry' }
  const preview = previewConvergeToHub(agentId, hubInfo, options)
  if (!preview.ok) return preview
  const imported = []
  for (const server of preview.servers) {
    const out = registry.upsertMcpServer({ ...server, sourceAgent: preview.agentId })
    if (!out.ok) return { ok: false, code: 'invalid', detail: `上游 "${server.id}" 迁移失败：${out.detail}` }
    imported.push(server.id)
  }
  const backup = existsSync(preview.configPath) ? backupBeforeWrite(preview.configPath) : { backupPath: null, originalBackupPath: null }
  atomicWrite(preview.configPath, preview.after)
  return {
    ok: true,
    agentId: preview.agentId,
    configPath: preview.configPath,
    format: preview.format,
    imported,
    wrote: true,
    backupPath: backup.backupPath,
    originalBackupPath: backup.originalBackupPath,
    serverCount: 1,
  }
}

/** 收敛回滚：只认 `.concerto.orig.bak`（首次收敛前的原始配置）。 */
export function rollbackConvergeToHub(agentId, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (isAppManaged(agent)) return appManagedResult(agent, options)
  const { configPath } = resolveTarget(agent, options)
  const source = `${configPath}.concerto.orig.bak`
  if (!existsSync(source)) return { ok: false, code: 'not_found', detail: '没有收敛前的原始备份', configPath }
  atomicWrite(configPath, readFileSync(source))
  return { ok: true, agentId: agent.id, configPath, restoredFrom: source }
}

/** 从备份恢复：优先首份原始 `.concerto.orig.bak`，其次最近一次 `.concerto.bak`。 */
export function rollbackMcpConfig(agentId, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  if (isAppManaged(agent)) return appManagedResult(agent, options)
  const { configPath } = resolveTarget(agent, options)
  const candidates = [`${configPath}.concerto.orig.bak`, `${configPath}.concerto.bak`]
  const source = candidates.find((path) => existsSync(path))
  if (!source) return { ok: false, code: 'not_found', detail: '没有可用的 Concerto 配置备份', configPath }
  const bytes = readFileSync(source)
  atomicWrite(configPath, bytes)
  return { ok: true, agentId: agent.id, configPath, restoredFrom: source }
}
