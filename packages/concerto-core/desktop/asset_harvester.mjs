/**
 * 一键快捷指令 · 跨端只读采矿 + 本地强制脱敏 + 任一模型智能归类提案（Phase 4）。
 *
 * 三步安全闭环：
 * 1. **确定性只读扫描 + 本地脱敏**：只读各端全局 Skill / 规则与 MCP 配置；本地先把所有敏感
 *    `env` / token / key / Authorization 值替换为 `{{SECRET_REF_N}}`，映射表只留在内存会话里，
 *    **发给任何大模型的载荷零明文密钥**；
 * 2. **任一模型智能归类去重**：`buildHarvestPrompt(scan)` 生成结构化提示词，模型（或本机任意
 *    Agent、或离线确定性规则兜底 `offlineHarvestProposal`）产出提案，`parseHarvestProposal` 校验；
 * 3. **确认后原子切换唯一真源**：`applyHarvestProposal` 用内存映射表回填 `0600` 密库、写入
 *    `~/.concerto/skills/` 与 `mcp.json`、建立分类 Junction、收敛各端 MCP 配置，并返回事务摘要与一键回滚。
 */
import nodeFs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { buildAgentCatalog } from './agent_catalog.mjs'
import { expandConfigPath } from './discovery.mjs'
import { parseTomlMcpServers } from './mcp_config_injector.mjs'
import { DEFAULT_SKILL_TARGETS } from './skill_junction.mjs'
import { normalizeRegistryId, normalizeMounts } from './global_registry.mjs'

const SECRET_KEY_RE = /(key|token|secret|passw|credential|authorization|cookie|session|apikey|api[-_]?key)/i
const PLACEHOLDER_SOURCE_RE = /^\{\{SECRET_REF_\d+\}\}$/
const MAX_SKILL_EXCERPT = 4000

/** 内存会话级密钥映射表：占位符 ↔ 明文只在本进程内存在。 */
export function createSecretVault() {
  const values = new Map()
  let next = 1
  return {
    add(value, meta = {}) {
      const text = String(value ?? '')
      for (const [placeholder, entry] of values) {
        if (entry.value === text) return placeholder
      }
      const placeholder = `{{SECRET_REF_${next}}}`
      next += 1
      values.set(placeholder, { value: text, ...meta })
      return placeholder
    },
    resolve(placeholder) {
      const text = String(placeholder ?? '')
      if (!PLACEHOLDER_SOURCE_RE.test(text)) return null
      return values.get(text)?.value ?? null
    },
    size() { return values.size },
    entries() { return [...values.entries()].map(([placeholder, entry]) => ({ placeholder, ...entry })) },
    toJSON() { return { count: values.size } },
  }
}

/** 敏感值判定：键名命中敏感词，或值本身是高熵长串（>=24 位、无空白）。 */
export function isSensitiveKey(key, value) {
  if (SECRET_KEY_RE.test(String(key ?? ''))) return true
  const text = String(value ?? '').trim()
  if (text.length >= 24 && !/\s/.test(text) && /[A-Za-z0-9_\-+/=]{24,}/.test(text)) return true
  return false
}

function redactMap(bucket, vault, meta) {
  const out = {}
  for (const [key, value] of Object.entries(bucket && typeof bucket === 'object' ? bucket : {})) {
    const text = String(value ?? '')
    if (PLACEHOLDER_SOURCE_RE.test(text) || text.startsWith('secretRef:') || text.startsWith('env:')) {
      out[key] = text
      continue
    }
    out[key] = isSensitiveKey(key, text) ? vault.add(text, { ...meta, key }) : text
  }
  return out
}

function readJsonFile(fs, path) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 极简 TOML 读取由 mcp_config_injector 统一提供（唯一一处 TOML 解析口径）。 */

function parseFrontmatter(text) {
  const match = String(text ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return {}
  const out = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (kv) out[kv[1].toLowerCase()] = kv[2].trim()
  }
  return out
}

/**
 * 确定性只读扫描：绝不写盘、绝不拉起目标软件、绝不读真实宿主（homeDir 可注入）。
 *
 * @returns {{ ok: boolean, scan: object, vault: object }}
 */
export function scanHostAssets({
  homeDir = os.homedir(),
  targets = null,
  platform = process.platform,
  fs = nodeFs,
  env = process.env,
  catalog = null,
  now = () => new Date().toISOString(),
} = {}) {
  const vault = createSecretVault()
  const targetMap = targets ?? DEFAULT_SKILL_TARGETS
  const agentList = Array.isArray(catalog) ? catalog : buildAgentCatalog()
  const byAgent = new Map(agentList.map((agent) => [agent.id, agent]))
  const agents = []
  const seenSkills = new Map()

  const expand = (raw) => expandConfigPath(raw, { homeDir, env })

  for (const [agentId, targetList] of Object.entries(targetMap ?? {})) {
    const agent = byAgent.get(agentId) ?? { id: agentId, name: agentId, mcpConfigPaths: [] }
    const record = {
      agentId,
      name: agent.name,
      skills: [],
      rules: [],
      mcp: { path: '', format: 'json', exists: false, servers: [] },
    }

    for (const target of Array.isArray(targetList) ? targetList : []) {
      const dir = expand(target.dir)
      if (!dir || !fs.existsSync(dir)) continue
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { entries = [] }
      if (target.kind === 'rules') {
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.mdc') || entry.name.startsWith('concerto-')) continue
          let text = ''
          try { text = fs.readFileSync(join(dir, entry.name), 'utf8') } catch { continue }
          const meta = parseFrontmatter(text)
          record.rules.push({
            fileName: entry.name,
            dir,
            name: meta.description || entry.name,
            excerpt: text.slice(0, MAX_SKILL_EXCERPT),
          })
        }
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const skillDir = join(dir, entry.name)
        const file = join(skillDir, 'SKILL.md')
        if (!fs.existsSync(file)) continue
        let text = ''
        try { text = fs.readFileSync(file, 'utf8') } catch { continue }
        const meta = parseFrontmatter(text)
        const id = normalizeRegistryId(entry.name)
        const item = {
          sourceAgent: agentId,
          sourcePath: skillDir,
          sourceSkillId: entry.name,
          id,
          name: meta.name || entry.name,
          category: meta.category ? normalizeRegistryId(meta.category) : '',
          description: meta.description || '',
          excerpt: text.slice(0, MAX_SKILL_EXCERPT),
        }
        const key = `${id}`
        if (seenSkills.has(key)) {
          seenSkills.get(key).duplicates.push({ agentId, sourcePath: skillDir })
        } else {
          seenSkills.set(key, { ...item, duplicates: [] })
          record.skills.push(item)
        }
      }
    }

    const rawMcpPath = (agent.mcpConfigPaths ?? [])[0] ?? ''
    const mcpPath = rawMcpPath ? expand(rawMcpPath) : ''
    if (mcpPath && fs.existsSync(mcpPath)) {
      record.mcp = { path: mcpPath, format: /\.toml$/i.test(mcpPath) ? 'toml' : 'json', exists: true, servers: [] }
      const text = (() => { try { return fs.readFileSync(mcpPath, 'utf8') } catch { return '' } })()
      if (record.mcp.format === 'toml') {
        for (const server of parseTomlMcpServers(text)) {
          if (server.id === 'concerto') continue
          record.mcp.servers.push({
            id: normalizeRegistryId(server.id),
            name: server.id,
            transport: server.transport === 'http' ? 'http' : 'stdio',
            command: server.command,
            args: server.args,
            url: server.url ?? '',
            env: redactMap(server.env, vault, { agentId, server: server.id }),
            headers: {},
            sourceAgent: agentId,
          })
        }
      } else {
        const parsed = readJsonFile(fs, mcpPath)
        const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
        for (const [id, entry] of Object.entries(servers)) {
          if (id === 'concerto' || !entry || typeof entry !== 'object') continue
          const transport = entry.url ? 'http' : 'stdio'
          record.mcp.servers.push({
            id: normalizeRegistryId(id),
            name: id,
            transport,
            command: typeof entry.command === 'string' ? entry.command : '',
            args: Array.isArray(entry.args) ? entry.args.map(String) : [],
            url: typeof entry.url === 'string' ? entry.url : '',
            env: redactMap(entry.env, vault, { agentId, server: id }),
            headers: redactMap(entry.headers, vault, { agentId, server: id }),
            sourceAgent: agentId,
          })
        }
      }
    }
    agents.push(record)
  }

  const skills = [...seenSkills.values()]
  const scan = {
    ok: true,
    scannedAt: now(),
    platform,
    homeDir: '',
    agents,
    skills,
    rules: agents.flatMap((agent) => agent.rules.map((rule) => ({ agentId: agent.agentId, ...rule }))),
    mcpServers: agents.flatMap((agent) => agent.mcp.servers),
    stats: {
      agents: agents.length,
      skills: skills.length,
      duplicates: skills.filter((skill) => skill.duplicates.length > 0).length,
      rules: agents.reduce((sum, agent) => sum + agent.rules.length, 0),
      mcpServers: agents.reduce((sum, agent) => sum + agent.mcp.servers.length, 0),
      secrets: vault.size(),
    },
  }
  return { ok: true, scan, vault }
}

/** 生成给「任一模型 / Agent」的整理提示词：载荷只含脱敏后的占位符。 */
export function buildHarvestPrompt(scan) {
  const payload = {
    skills: (scan?.skills ?? []).map((skill) => ({
      id: skill.id,
      name: skill.name,
      sourceAgent: skill.sourceAgent,
      declaredCategory: skill.category,
      description: skill.description,
      duplicateOf: skill.duplicates?.map((item) => item.agentId) ?? [],
      excerpt: String(skill.excerpt ?? '').slice(0, MAX_SKILL_EXCERPT),
    })),
    rules: scan?.rules ?? [],
    mcpServers: scan?.mcpServers ?? [],
  }
  return [
    '你是 Concerto 的全局资产整理器。下面是本机各桌面端的 Skill / 规则 / MCP 配置的**脱敏只读快照**。',
    '所有敏感值已替换为 {{SECRET_REF_N}} 占位符：请原样保留占位符，绝不猜测或改写。',
    '',
    '请只输出一个 JSON 对象（不要额外解释），结构如下：',
    '{',
    '  "skills": [{ "sourceAgent": "", "sourceSkillId": "", "id": "", "name": "", "category": "",',
    '               "summary": "", "whenToUse": "", "content": "规范化 SKILL.md 全文" }],',
    '  "merges": [{ "kind": "skill|mcp", "keep": "", "duplicates": [""], "reason": "" }],',
    '  "mcpServers": [{ "id": "", "name": "", "transport": "stdio|http", "command": "", "args": [],',
    '                   "url": "", "env": {}, "headers": {}, "sourceAgent": "" }],',
    '  "converge": [{ "agentId": "", "categories": [], "mcpMode": "lazy|direct" }]',
    '}',
    `category 只能取：${['frontend-aesthetics', 'backend-engineering', 'thinking-modes', 'testing-qa', 'devops-tooling', 'domain-custom'].join(', ')}`,
    '重复项合并到 merges；content 必须是可独立阅读的 Markdown 正文（含何时使用）。',
    '',
    '脱敏快照：',
    JSON.stringify(payload, null, 2),
  ].join('\n')
}

function stripFence(text) {
  const raw = String(text ?? '').trim()
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  return fenced ? fenced[1] : raw
}

/** 校验并归一化模型提案（也接受离线确定性提案）。 */
export function parseHarvestProposal(input) {
  let value = input
  if (typeof input === 'string') {
    try {
      value = JSON.parse(stripFence(input))
    } catch (error) {
      return { ok: false, code: 'invalid_proposal', detail: `不是合法 JSON：${error.message}` }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: 'invalid_proposal', detail: '提案必须是对象' }
  }
  const warnings = []
  const skills = []
  for (const item of Array.isArray(value.skills) ? value.skills : []) {
    const id = normalizeRegistryId(item?.id || item?.name || item?.sourceSkillId)
    if (!id) { warnings.push('跳过缺少 id 的 Skill'); continue }
    skills.push({
      id,
      name: String(item?.name ?? id).slice(0, 120),
      category: normalizeRegistryId(item?.category) || 'domain-custom',
      summary: String(item?.summary ?? item?.description ?? '').slice(0, 240),
      whenToUse: String(item?.whenToUse ?? '').slice(0, 400),
      content: String(item?.content ?? ''),
      sourceAgent: String(item?.sourceAgent ?? ''),
      sourceSkillId: String(item?.sourceSkillId ?? ''),
    })
  }
  const mcpServers = []
  for (const item of Array.isArray(value.mcpServers) ? value.mcpServers : []) {
    const id = normalizeRegistryId(item?.id || item?.name)
    if (!id) { warnings.push('跳过缺少 id 的 MCP 条目'); continue }
    const transport = item?.transport === 'http' ? 'http' : 'stdio'
    if (transport === 'stdio' && !item?.command) { warnings.push(`MCP "${id}" 缺少 command，已跳过`); continue }
    if (transport === 'http' && !item?.url) { warnings.push(`MCP "${id}" 缺少 url，已跳过`); continue }
    mcpServers.push({
      id,
      name: String(item?.name ?? id),
      transport,
      command: String(item?.command ?? ''),
      args: Array.isArray(item?.args) ? item.args.map(String) : [],
      url: String(item?.url ?? ''),
      env: item?.env && typeof item.env === 'object' ? { ...item.env } : {},
      headers: item?.headers && typeof item.headers === 'object' ? { ...item.headers } : {},
      sourceAgent: String(item?.sourceAgent ?? ''),
    })
  }
  const merges = (Array.isArray(value.merges) ? value.merges : []).map((item) => ({
    kind: item?.kind === 'mcp' ? 'mcp' : 'skill',
    keep: normalizeRegistryId(item?.keep),
    duplicates: (Array.isArray(item?.duplicates) ? item.duplicates : []).map((dup) => normalizeRegistryId(dup)).filter(Boolean),
    reason: String(item?.reason ?? ''),
  }))
  const converge = (Array.isArray(value.converge) ? value.converge : []).map((item) => ({
    agentId: String(item?.agentId ?? '').trim(),
    categories: (Array.isArray(item?.categories) ? item.categories : []).map((cat) => normalizeRegistryId(cat)).filter(Boolean),
    mcpMode: item?.mcpMode === 'direct' ? 'direct' : 'lazy',
  })).filter((item) => item.agentId)

  if (skills.length === 0 && mcpServers.length === 0) {
    return { ok: false, code: 'empty_proposal', detail: '提案里没有任何可落地的 Skill 或 MCP 条目' }
  }
  return { ok: true, proposal: { skills, mcpServers, merges, converge }, warnings }
}

function guessCategory(text) {
  const hay = String(text ?? '').toLowerCase()
  if (/test|spec|qa|regression|coverage/.test(hay)) return 'testing-qa'
  if (/react|css|ui|design|motion|visual|theme|accessib/.test(hay)) return 'frontend-aesthetics'
  if (/server|api|database|sql|backend|service/.test(hay)) return 'backend-engineering'
  if (/deploy|docker|ci|build|script|tooling|release/.test(hay)) return 'devops-tooling'
  if (/plan|think|review|decision|strategy/.test(hay)) return 'thinking-modes'
  return 'domain-custom'
}

/** 离线确定性兜底：不联网、不调模型，也能产出结构正确的提案。 */
export function offlineHarvestProposal(scan) {
  const skills = (scan?.skills ?? []).map((skill) => ({
    id: skill.id,
    name: skill.name,
    category: skill.category || guessCategory(`${skill.id} ${skill.name} ${skill.description}`),
    summary: skill.description || skill.name,
    whenToUse: `当任务涉及「${skill.name}」时先读这份 Skill。`,
    content: String(skill.excerpt ?? ''),
    sourceAgent: skill.sourceAgent,
    sourceSkillId: skill.sourceSkillId,
  }))
  const mcpServers = (scan?.mcpServers ?? []).map((server) => ({ ...server }))
  const seen = new Map()
  for (const server of mcpServers) {
    if (seen.has(server.id)) continue
    seen.set(server.id, server)
  }
  const converge = (scan?.agents ?? [])
    .filter((agent) => (agent.mcp?.servers?.length ?? 0) > 0 || (agent.skills?.length ?? 0) > 0)
    .map((agent) => ({
      agentId: agent.agentId,
      categories: [...new Set((agent.skills ?? []).map((skill) => skill.category || guessCategory(`${skill.id} ${skill.name}`)))],
      mcpMode: 'lazy',
    }))
  return parseHarvestProposal({ skills, mcpServers: [...seen.values()], merges: [], converge })
}

/** 把提案里的占位符用内存映射表还原成真值；还原不到的保留占位符并告警。 */
export function resolveProposalSecrets(proposal, vault) {
  const missing = []
  const restore = (bucket) => {
    const out = {}
    for (const [key, value] of Object.entries(bucket ?? {})) {
      const text = String(value ?? '')
      if (PLACEHOLDER_SOURCE_RE.test(text)) {
        const real = vault?.resolve?.(text)
        if (real === null || real === undefined) { missing.push({ key, placeholder: text }); continue }
        out[key] = real
      } else {
        out[key] = text
      }
    }
    return out
  }
  return {
    skills: proposal.skills,
    merges: proposal.merges,
    converge: proposal.converge,
    mcpServers: proposal.mcpServers.map((server) => ({
      ...server,
      env: restore(server.env),
      headers: restore(server.headers),
    })),
    missing,
  }
}

/**
 * 用户显式确认后原子切换唯一真源。
 *
 * @param {object} options
 * @param {object} options.proposal parseHarvestProposal().proposal
 * @param {object} options.vault scanHostAssets().vault（内存会话映射表）
 * @param {object} options.registry createGlobalRegistry()
 * @param {object} [options.junctions] createSkillJunctions()
 * @param {boolean} options.confirmed 必须显式为 true
 * @param {Function} [options.convergeAgent] `(agentId, serverIds) => result`（各端 MCP 收敛）
 * @param {object} [options.previousAssignments] 回滚用的上一版映射
 */
export function applyHarvestProposal({
  proposal,
  vault,
  registry,
  junctions = null,
  confirmed = false,
  convergeAgent = null,
  rollbackAgent = null,
  previousAssignments = [],
} = {}) {
  if (confirmed !== true) {
    return { ok: false, code: 'confirmation_required', detail: '必须由用户显式确认后才能改写唯一真源' }
  }
  if (!proposal || !registry) return { ok: false, code: 'invalid', detail: '缺少提案或 registry' }
  const resolved = resolveProposalSecrets(proposal, vault)
  const createdSkills = []
  const previousSkills = new Map()
  const previousServers = new Map()
  const upsertedServers = []

  try {
    for (const skill of resolved.skills) {
      const before = registry.getSkill(skill.id)
      previousSkills.set(skill.id, before.ok ? { ...before.skill, content: before.content } : null)
      const out = before.ok
        ? registry.updateSkill(skill.id, skill)
        : registry.createSkill(skill)
      if (!out.ok) throw new Error(`Skill "${skill.id}" 写入失败：${out.detail}`)
      if (!before.ok) createdSkills.push(skill.id)
    }
    for (const server of resolved.mcpServers) {
      if (!previousServers.has(server.id)) {
        const before = registry.getMcpServer(server.id)
        previousServers.set(server.id, before.ok ? before.server : null)
      }
      const out = registry.upsertMcpServer(server)
      if (!out.ok) throw new Error(`MCP "${server.id}" 写入失败：${out.detail}`)
      upsertedServers.push(server.id)
    }
  } catch (error) {
    return { ok: false, code: 'apply_failed', detail: String(error?.message || error), createdSkills }
  }

  let junctionResult = null
  if (junctions && resolved.converge.length > 0) {
    junctionResult = junctions.reconcile(resolved.converge.map((item) => ({
      agentId: item.agentId,
      categories: item.categories,
    })))
  }

  const converged = []
  if (typeof convergeAgent === 'function') {
    for (const item of resolved.converge) {
      try {
        const out = convergeAgent(item.agentId, item)
        converged.push({ agentId: item.agentId, ...(out ?? {}) })
      } catch (error) {
        converged.push({ agentId: item.agentId, ok: false, detail: String(error?.message || error) })
      }
    }
  }

  const rollback = () => {
    const errors = []
    for (const id of createdSkills) {
      const out = registry.deleteSkill(id)
      if (!out.ok && out.code !== 'not_found') errors.push(`skill:${id}:${out.detail}`)
    }
    for (const [id, before] of previousSkills) {
      if (!before) continue
      try { registry.updateSkill(id, before) } catch (error) { errors.push(`skill:${id}:${error?.message || error}`) }
    }
    for (const [id, before] of previousServers) {
      if (before) {
        try { registry.upsertMcpServer(before) } catch (error) { errors.push(`mcp:${id}:${error?.message || error}`) }
      } else {
        try { registry.deleteMcpServer(id) } catch (error) { errors.push(`mcp:${id}:${error?.message || error}`) }
      }
    }
    if (junctions) {
      try { junctions.reconcile(previousAssignments) } catch (error) { errors.push(`junction:${error?.message || error}`) }
    }
    if (typeof rollbackAgent === 'function') {
      for (const item of converged) {
        if (!item?.agentId || item.ok === false) continue
        try {
          const out = rollbackAgent(item.agentId)
          if (out && out.ok === false && out.code !== 'not_found') errors.push(`converge:${item.agentId}:${out.detail}`)
        } catch (error) {
          errors.push(`converge:${item.agentId}:${error?.message || error}`)
        }
      }
    }
    return { ok: errors.length === 0, errors }
  }

  return {
    ok: true,
    summary: {
      skills: resolved.skills.map((skill) => skill.id),
      createdSkills,
      mcpServers: upsertedServers,
      merges: resolved.merges,
      junction: junctionResult?.totals ?? null,
      converged,
      missingSecrets: resolved.missing,
      mounts: resolved.converge.map((item) => ({ agentId: item.agentId, ...normalizeMounts({ skillCategories: { worker: item.categories }, mcpMode: item.mcpMode }) })),
    },
    rollback,
  }
}

/** 供路由使用：把提案摘要压成人类可读的表格行（不含密钥）。 */
export function summarizeProposal(proposal) {
  return {
    skills: (proposal?.skills ?? []).map((skill) => ({ id: skill.id, name: skill.name, category: skill.category })),
    mcpServers: (proposal?.mcpServers ?? []).map((server) => ({ id: server.id, transport: server.transport, sourceAgent: server.sourceAgent })),
    merges: proposal?.merges ?? [],
    converge: proposal?.converge ?? [],
  }
}
