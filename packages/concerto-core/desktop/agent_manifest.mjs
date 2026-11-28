/**
 * 自定义桌面端 Manifest（Phase 5）。
 *
 * 目标：后续新增一款桌面端时**零入侵热注册** —— 用户把一份 JSON 丢进
 * `<stateDir>/agents/<id>.json`，无需改代码即可进入目录、扫描、MCP 注入、Skill 投放与派发。
 *
 * 安全与容错约定：
 * - 加载严格只读：只 `readdir` + `readFile`，绝不创建目录、绝不改写用户文件；
 * - 与内置端同 id 视为冲突（`id_conflict`），不会覆盖内置声明；
 * - 两份自定义文件同 id 只取第一份（按文件名字典序），其余记 `duplicate_id`；
 * - 单个文件 JSON 坏掉只落在 `errors` 里，不影响其它端的加载。
 */
import nodeFs from 'node:fs'
import { join } from 'node:path'

export const AGENT_MANIFEST_VERSION = 1
export const AGENT_MANIFEST_DIR = 'agents'
export const AGENT_TIERS = Object.freeze(['primary', 'candidate'])
export const AGENT_CATEGORIES = Object.freeze(['ide', 'chat_mcp', 'work_mcp', 'work_lite', 'chat_lite'])
/** MCP 配置形态：file（可写本地明文 mcp.json）/ app_managed（应用内表单配置，无本地文件）/ none。 */
export const MCP_CONFIG_MODES = Object.freeze(['file', 'app_managed', 'none'])
export const TRIGGER_CHANNELS = Object.freeze(['protocol', 'cdp', 'uia'])
export const SKILL_TARGET_KINDS = Object.freeze(['skills', 'rules'])
export const RESERVED_AGENT_IDS = Object.freeze(['concerto', 'local', 'system'])

const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const CONNECTOR_PATTERN = /^[a-z][a-z0-9_-]*$/
const MAX_LIST = 8

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' ? value.trim() : '')

function stringList(raw, field, errors, { max = MAX_LIST, required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) errors.push({ field, detail: `${field} 至少需要 1 项` })
    return []
  }
  if (!Array.isArray(raw)) {
    errors.push({ field, detail: `${field} 必须是字符串数组` })
    return []
  }
  if (raw.length > max) errors.push({ field, detail: `${field} 最多 ${max} 项` })
  const out = []
  for (const item of raw.slice(0, max)) {
    const value = text(item)
    if (!value) {
      errors.push({ field, detail: `${field} 不能包含空字符串` })
      continue
    }
    out.push(value)
  }
  if (required && out.length === 0) errors.push({ field, detail: `${field} 至少需要 1 项` })
  return out
}

/**
 * 校验一份自定义端声明。
 *
 * @param {unknown} input 解析后的 JSON
 * @param {object} [options]
 * @param {string[]} [options.builtinIds] 内置端 id（冲突保护）
 * @returns {{ok:boolean, agent:object|null, errors:Array<{field:string,detail:string}>}}
 */
export function validateAgentManifest(input, { builtinIds = [] } = {}) {
  const errors = []
  if (!isPlainObject(input)) {
    return { ok: false, agent: null, errors: [{ field: '$', detail: 'Manifest 必须是 JSON 对象' }] }
  }
  const version = input.version === undefined ? AGENT_MANIFEST_VERSION : Number(input.version)
  if (!Number.isInteger(version) || version !== AGENT_MANIFEST_VERSION) {
    errors.push({ field: 'version', detail: `version 只支持 ${AGENT_MANIFEST_VERSION}` })
  }

  const id = text(input.id)
  const reserved = new Set([...builtinIds, ...RESERVED_AGENT_IDS].map((value) => value.toLowerCase()))
  if (!id) errors.push({ field: 'id', detail: 'id 必填' })
  else if (!ID_PATTERN.test(id) || id.length < 2 || id.length > 32) {
    errors.push({ field: 'id', detail: 'id 需为 2-32 位小写字母/数字/连字符（字母开头）' })
  } else if (reserved.has(id)) {
    errors.push({ field: 'id', detail: `id "${id}" 与内置或保留端冲突` })
  }

  const name = text(input.name)
  if (!name) errors.push({ field: 'name', detail: 'name 必填' })
  else if (name.length > 48) errors.push({ field: 'name', detail: 'name 最长 48 字符' })

  const tier = text(input.tier) || 'candidate'
  if (!AGENT_TIERS.includes(tier)) errors.push({ field: 'tier', detail: `tier 只支持 ${AGENT_TIERS.join(' / ')}` })

  const category = text(input.category) || 'ide'
  if (!AGENT_CATEGORIES.includes(category)) {
    errors.push({ field: 'category', detail: `category 只支持 ${AGENT_CATEGORIES.join(' / ')}` })
  }

  const rawCaps = isPlainObject(input.capabilities) ? input.capabilities : {}
  const capabilities = {
    mcp: rawCaps.mcp === true,
    protocol: rawCaps.protocol === true,
    codeWorkspace: rawCaps.codeWorkspace === true,
    canLead: rawCaps.canLead === true,
    canWork: rawCaps.canWork === true,
    canReview: rawCaps.canReview === true,
  }
  if (!capabilities.canLead && !capabilities.canWork && !capabilities.canReview) {
    errors.push({ field: 'capabilities', detail: '至少需要 canLead / canWork / canReview 之一为 true' })
  }

  const triggerOrderRaw = stringList(input.triggerOrder, 'triggerOrder', errors, { max: 3 })
  const triggerOrder = triggerOrderRaw.filter((channel) => {
    if (TRIGGER_CHANNELS.includes(channel)) return true
    errors.push({ field: 'triggerOrder', detail: `未知通道 "${channel}"` })
    return false
  })

  const processNames = stringList(input.processNames, 'processNames', errors)
    .filter((value) => {
      if (/[*?]/.test(value) || /[\\/]/.test(value)) {
        errors.push({ field: 'processNames', detail: `进程名不能含通配符或路径分隔符："${value}"` })
        return false
      }
      return true
    })

  const installHints = stringList(input.installHints, 'installHints', errors)
  const declaredMode = text(input.mcpConfigMode)
  if (declaredMode && !MCP_CONFIG_MODES.includes(declaredMode)) {
    errors.push({ field: 'mcpConfigMode', detail: `mcpConfigMode 只支持 ${MCP_CONFIG_MODES.join(' / ')}` })
  }
  const appManaged = declaredMode === 'app_managed'
  // app_managed 端本就没有本地明文配置：不强制 mcpConfigPaths，避免逼用户编一条假路径出来。
  const mcpConfigPaths = stringList(input.mcpConfigPaths, 'mcpConfigPaths', errors, { required: capabilities.mcp && !appManaged })
  const mcpConfigMode = declaredMode || (capabilities.mcp ? (mcpConfigPaths.length > 0 ? 'file' : 'none') : 'none')
  for (const candidatePath of mcpConfigPaths) {
    if (!/^(~|[A-Za-z]:[\\/]|%[^%]+%|\/)/.test(candidatePath)) {
      errors.push({ field: 'mcpConfigPaths', detail: `配置路径需为绝对路径或 ~/%VAR% 开头："${candidatePath}"` })
    }
  }

  const skillTargets = []
  if (input.skillTargets !== undefined && input.skillTargets !== null) {
    if (!Array.isArray(input.skillTargets)) {
      errors.push({ field: 'skillTargets', detail: 'skillTargets 必须是数组' })
    } else if (input.skillTargets.length > MAX_LIST) {
      errors.push({ field: 'skillTargets', detail: `skillTargets 最多 ${MAX_LIST} 项` })
    } else {
      for (const [index, target] of input.skillTargets.slice(0, MAX_LIST).entries()) {
        if (!isPlainObject(target)) {
          errors.push({ field: `skillTargets[${index}]`, detail: '必须是 { kind, dir } 对象' })
          continue
        }
        const kind = text(target.kind)
        const dir = text(target.dir)
        if (!SKILL_TARGET_KINDS.includes(kind)) {
          errors.push({ field: `skillTargets[${index}].kind`, detail: `kind 只支持 ${SKILL_TARGET_KINDS.join(' / ')}` })
          continue
        }
        if (!dir || !/^(~|[A-Za-z]:[\\/]|%[^%]+%|\/)/.test(dir)) {
          errors.push({ field: `skillTargets[${index}].dir`, detail: 'dir 需为绝对路径或 ~/%VAR% 开头' })
          continue
        }
        skillTargets.push({ kind, dir })
      }
    }
  }

  const connectorId = input.connectorId === undefined || input.connectorId === null ? null : text(input.connectorId)
  if (connectorId !== null && !CONNECTOR_PATTERN.test(connectorId)) {
    errors.push({ field: 'connectorId', detail: 'connectorId 需为小写字母开头的 slug' })
  }

  const shortBadge = (text(input.shortBadge) || id.slice(0, 2)).toUpperCase().slice(0, 3)
  const note = text(input.note).slice(0, 200)

  if (errors.length > 0) return { ok: false, agent: null, errors }

  return {
    ok: true,
    errors: [],
    agent: {
      id,
      name,
      shortBadge,
      tier,
      category,
      capabilities,
      mcpConfigMode,
      triggerOrder,
      processNames,
      installHints,
      mcpConfigPaths,
      skillTargets,
      connectorId,
      dispatchable: input.dispatchable !== false,
      source: 'manifest',
      note,
    },
  }
}

/**
 * 读取 `<stateDir>/agents/*.json` 并逐个校验。
 *
 * @param {string} stateDir
 * @param {object} [options]
 * @param {object} [options.fs] node:fs 兼容子集（`existsSync` / `readdirSync` / `readFileSync`）
 * @param {string[]} [options.builtinIds]
 * @param {{warn?:Function}} [options.logger]
 */
export function loadCustomAgentManifests(stateDir, { fs = nodeFs, builtinIds = [], logger = null } = {}) {
  const dir = join(String(stateDir ?? ''), AGENT_MANIFEST_DIR)
  const empty = { ok: true, dir, agents: [], files: [], errors: [] }
  if (!stateDir || !dir) return empty
  try {
    if (!fs.existsSync(dir)) return empty
  } catch {
    return empty
  }
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => /\.json$/i.test(name)).sort()
  } catch (error) {
    logger?.warn?.(`[agent-manifest] readdir failed: ${error?.message || error}`)
    return { ...empty, ok: false, errors: [{ file: dir, code: 'unreadable', detail: String(error?.message || error) }] }
  }

  const agents = []
  const files = []
  const errors = []
  const seen = new Set()
  for (const fileName of names) {
    const filePath = join(dir, fileName)
    let parsed = null
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    } catch (error) {
      errors.push({ file: fileName, code: 'invalid_json', detail: String(error?.message || error) })
      continue
    }
    const checked = validateAgentManifest(parsed, { builtinIds })
    if (!checked.ok) {
      const conflict = checked.errors.some((error) => error.field === 'id' && /冲突/.test(error.detail))
      errors.push({
        file: fileName,
        code: conflict ? 'id_conflict' : 'invalid_manifest',
        details: checked.errors,
      })
      continue
    }
    if (seen.has(checked.agent.id)) {
      errors.push({ file: fileName, code: 'duplicate_id', detail: `id "${checked.agent.id}" 已在其它 Manifest 中声明` })
      continue
    }
    seen.add(checked.agent.id)
    agents.push({ ...checked.agent, manifestFile: filePath })
    files.push({ file: fileName, agentId: checked.agent.id })
  }
  return { ok: true, dir, agents, files, errors }
}

/** 合并内置目录与自定义 Manifest：内置优先，同 id 自定义不会顶掉内置。 */
export function mergeAgentCatalog(baseCatalog = [], customAgents = []) {
  const merged = [...baseCatalog]
  const seen = new Set(merged.map((agent) => agent.id))
  for (const agent of customAgents) {
    if (seen.has(agent.id)) continue
    seen.add(agent.id)
    merged.push(agent)
  }
  return merged
}

/** 目录 → Skill 投放目标表（`id -> [{kind, dir}]`），供 skill_junction 使用。 */
export function skillTargetsFromCatalog(catalog = []) {
  const targets = {}
  for (const agent of catalog) {
    const list = (agent.skillTargets ?? []).filter((target) => target?.dir && target?.kind)
    targets[agent.id] = list.map((target) => ({ kind: target.kind, dir: target.dir }))
  }
  return targets
}
