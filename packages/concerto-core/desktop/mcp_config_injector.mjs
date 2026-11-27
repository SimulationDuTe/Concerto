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

/** 从备份恢复：优先首份原始 `.concerto.orig.bak`，其次最近一次 `.concerto.bak`。 */
export function rollbackMcpConfig(agentId, options = {}) {
  const agent = resolveAgent(agentId, options)
  if (!agent) return { ok: false, code: 'invalid', detail: `未识别的桌面端 "${agentId}"` }
  const { configPath } = resolveTarget(agent, options)
  const candidates = [`${configPath}.concerto.orig.bak`, `${configPath}.concerto.bak`]
  const source = candidates.find((path) => existsSync(path))
  if (!source) return { ok: false, code: 'not_found', detail: '没有可用的 Concerto 配置备份', configPath }
  const bytes = readFileSync(source)
  atomicWrite(configPath, bytes)
  return { ok: true, agentId: agent.id, configPath, restoredFrom: source }
}
