/**
 * 全局唯一真源注册表（Phase 4）。
 *
 * 铁律：**唯一真源，绝不把同一份 Skill / MCP 复制成两份**。
 * - Skill 中央库：`<stateDir>/skills/<skill-id>/SKILL.md`（可选 `references/`）+ 分类索引 `<stateDir>/skills-index.json`；
 * - MCP 唯一清单：`<stateDir>/mcp.json`（上游 MCP 声明，**明文密钥绝不落库**）；
 * - 隔离密库：`<stateDir>/mcp.secrets.json`，以 `0600` 写入，`secretRef` 解析后才在代理进程内还原。
 *
 * 所有写盘都是同目录 tmp + rename 原子写；遇到损坏 JSON 不阻塞启动，
 * 原文件改名 `.corrupt-<ts>` 隔离保留，再从空状态继续，供人工检查。
 */
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 内置 6 大分类（可自定义扩展，内置分类不可删除）。 */
export const BUILTIN_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'frontend-aesthetics', name: '前端审美与交互', description: '界面视觉、动效、可访问性与设计令牌' }),
  Object.freeze({ id: 'backend-engineering', name: '后端实现与架构', description: '服务端实现、数据模型、接口契约与性能' }),
  Object.freeze({ id: 'thinking-modes', name: '思维模式与规划', description: '拆解、评审、决策与长期规划方法' }),
  Object.freeze({ id: 'testing-qa', name: '测试验收与排障', description: '单测、回归、验收门与故障定位' }),
  Object.freeze({ id: 'devops-tooling', name: '工程化与工具链', description: '构建、发布、脚本与本地工具链' }),
  Object.freeze({ id: 'domain-custom', name: '业务与自定义', description: '项目专有业务知识或用户自定义分类' }),
].map((item) => ({ ...item })))

/** MCP 聚合模式：`lazy` 懒发现（默认，防 Token 爆炸）/ `direct` 勾选直出。 */
export const MCP_MODES = Object.freeze(['lazy', 'direct'])
export const SEAT_KEYS = Object.freeze(['commander', 'worker', 'reviewer'])

const INDEX_VERSION = 1
const MCP_VERSION = 1
const SECRETS_VERSION = 1
const SECRETS_MODE = 0o600
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

const nowIso = () => new Date().toISOString()

/** 归一化 Skill / MCP 条目 id：小写、非法字符折叠为 `-`、最长 64。 */
export function normalizeRegistryId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64)
}

function validId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

function writeJsonAtomic(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', ...(mode ? { mode } : {}) })
  if (mode) {
    try { chmodSync(tmp, mode) } catch { /* Windows 上 chmod 仅切换只读位，尽力而为 */ }
  }
  renameSync(tmp, path)
  if (mode) {
    try { chmodSync(path, mode) } catch { /* ignore */ }
  }
}

/** 读 JSON：非只读模式下损坏文件改名为 `.corrupt-<ts>` 隔离，返回 fallback 与 corrupt 标记。 */
function readJsonSafe(path, fallback, { readOnly = false } = {}) {
  if (!existsSync(path)) return { value: fallback(), corrupt: false, missing: true }
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { value: fallback(), corrupt: true, missing: false }
  }
  if (!text.trim()) return { value: fallback(), corrupt: false, missing: false }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return { value: parsed, corrupt: false, missing: false }
  } catch {
    if (!readOnly) {
      try { renameSync(path, `${path}.corrupt-${Date.now()}`) } catch { /* ignore */ }
    }
    return { value: fallback(), corrupt: true, missing: false }
  }
}

/**
 * 归一化席位挂载：每席位一组分类 id，加 MCP 聚合模式、允许的上游与直出上游。
 * `allowedServers` 保留 null / [] 的区别：null = 旧配置沿用全部启用上游，
 * [] = 用户明确撤销全部上游。纯函数。
 */
export function normalizeMounts(raw) {
  const cats = raw?.skillCategories ?? {}
  const list = (value) => [...new Set((Array.isArray(value) ? value : [])
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean))]
  const mode = MCP_MODES.includes(raw?.mcpMode) ? raw.mcpMode : 'lazy'
  const allowedServers = raw?.allowedServers === undefined || raw?.allowedServers === null
    ? null
    : list(raw.allowedServers)
  return {
    skillCategories: {
      commander: list(cats.commander),
      worker: list(cats.worker),
      reviewer: list(cats.reviewer),
    },
    mcpMode: mode,
    allowedServers,
    directServers: list(raw?.directServers),
  }
}

/** 席位挂载里出现过的全部分类（去重，用于整体 Junction 映射）。 */
export function mountCategories(mounts) {
  const normalized = normalizeMounts(mounts)
  return [...new Set(SEAT_KEYS.flatMap((seat) => normalized.skillCategories[seat]))]
}

/** 脱敏：`secretRef:` / `env:` 引用原样保留，其它一律显示为掩码。 */
export function redactSecretValue(value) {
  const text = String(value ?? '')
  if (text.startsWith('secretRef:') || text.startsWith('env:')) return text
  return text ? '******' : ''
}

/**
 * @param {object} [options]
 * @param {string} [options.stateDir] 状态根目录（默认由调用方传入 ~/.concerto）
 * @param {() => string} [options.now] 时间源（测试可注入）
 * @param {boolean} [options.readOnly] 只读模式：不建目录（体检 / 诊断脚本用，保证零写盘）
 */
export function createGlobalRegistry({ stateDir = '', now = nowIso, readOnly = false } = {}) {
  const root = stateDir || join(process.cwd(), '.concerto')
  const paths = {
    root,
    skillsDir: join(root, 'skills'),
    indexPath: join(root, 'skills-index.json'),
    mcpPath: join(root, 'mcp.json'),
    secretsPath: join(root, 'mcp.secrets.json'),
  }

  const state = {
    categories: new Map(BUILTIN_CATEGORIES.map((item) => [item.id, { ...item, builtin: true }])),
    skills: new Map(),
    indexCorrupt: false,
    servers: new Map(),
    secrets: new Map(),
    secretsMode: SECRETS_MODE,
    mcpCorrupt: false,
    secretsCorrupt: false,
  }

  const clampCategory = (raw) => {
    const id = normalizeRegistryId(raw)
    if (state.categories.has(id)) return id
    return 'domain-custom'
  }

  const load = () => {
    if (!readOnly) mkdirSync(paths.skillsDir, { recursive: true })
    const index = readJsonSafe(paths.indexPath, () => ({}), { readOnly })
    state.indexCorrupt = index.corrupt === true
    for (const category of Array.isArray(index.value?.categories) ? index.value.categories : []) {
      const id = normalizeRegistryId(category?.id)
      if (!id || state.categories.get(id)?.builtin) continue
      state.categories.set(id, {
        id,
        name: typeof category.name === 'string' && category.name.trim() ? category.name.trim() : id,
        description: typeof category.description === 'string' ? category.description : '',
        builtin: false,
      })
    }
    for (const skill of Array.isArray(index.value?.skills) ? index.value.skills : []) {
      const id = normalizeRegistryId(skill?.id)
      if (!id) continue
      state.skills.set(id, {
        id,
        name: typeof skill.name === 'string' && skill.name.trim() ? skill.name.trim() : id,
        category: clampCategory(skill.category),
        summary: typeof skill.summary === 'string' ? skill.summary : '',
        whenToUse: typeof skill.whenToUse === 'string' ? skill.whenToUse : '',
        source: typeof skill.source === 'string' ? skill.source : 'manual',
        createdAt: typeof skill.createdAt === 'string' ? skill.createdAt : now(),
        updatedAt: typeof skill.updatedAt === 'string' ? skill.updatedAt : now(),
      })
    }

    const mcp = readJsonSafe(paths.mcpPath, () => ({}), { readOnly })
    state.mcpCorrupt = mcp.corrupt === true
    const servers = mcp.value?.servers && typeof mcp.value.servers === 'object' ? mcp.value.servers : {}
    for (const [rawId, entry] of Object.entries(servers)) {
      const id = normalizeRegistryId(rawId)
      if (!id || !entry || typeof entry !== 'object') continue
      state.servers.set(id, {
        id,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id,
        description: typeof entry.description === 'string' ? entry.description : '',
        transport: entry.transport === 'http' ? 'http' : 'stdio',
        command: typeof entry.command === 'string' ? entry.command : '',
        args: Array.isArray(entry.args) ? entry.args.map(String) : [],
        url: typeof entry.url === 'string' ? entry.url : '',
        env: entry.env && typeof entry.env === 'object' ? { ...entry.env } : {},
        headers: entry.headers && typeof entry.headers === 'object' ? { ...entry.headers } : {},
        secretRefs: Array.isArray(entry.secretRefs) ? entry.secretRefs.map(String) : [],
        enabled: entry.enabled !== false,
        sourceAgent: typeof entry.sourceAgent === 'string' ? entry.sourceAgent : '',
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : now(),
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : now(),
      })
    }

    const secrets = readJsonSafe(paths.secretsPath, () => ({}), { readOnly })
    state.secretsCorrupt = secrets.corrupt === true
    const refs = secrets.value?.secrets && typeof secrets.value.secrets === 'object' ? secrets.value.secrets : {}
    for (const [ref, value] of Object.entries(refs)) {
      if (typeof value === 'string') state.secrets.set(ref, value)
      else if (value && typeof value === 'object' && typeof value.value === 'string') state.secrets.set(ref, value.value)
    }
  }

  const persistIndex = () => {
    writeJsonAtomic(paths.indexPath, {
      version: INDEX_VERSION,
      updatedAt: now(),
      categories: [...state.categories.values()].filter((item) => item.builtin !== true),
      skills: [...state.skills.values()],
    })
  }

  const persistMcp = () => {
    const servers = {}
    for (const [id, entry] of state.servers) servers[id] = entry
    writeJsonAtomic(paths.mcpPath, { version: MCP_VERSION, updatedAt: now(), servers })
  }

  const persistSecrets = () => {
    const secrets = {}
    for (const [ref, value] of state.secrets) secrets[ref] = value
    writeJsonAtomic(paths.secretsPath, { version: SECRETS_VERSION, updatedAt: now(), secrets }, SECRETS_MODE)
  }

  load()

  /** 唯一真源里某个 Skill 的目录（Junction 目标）。 */
  const skillDirOf = (skillId) => join(paths.skillsDir, skillId)

  const listSkillFiles = (skillId) => {
    const base = skillDirOf(skillId)
    const refsDir = join(base, 'references')
    if (!existsSync(refsDir)) return []
    try {
      return readdirSync(refsDir, { withFileTypes: true })
        .filter((item) => item.isFile())
        .map((item) => ({ path: `references/${item.name}`, size: statSync(join(refsDir, item.name)).size }))
        .sort((left, right) => left.path.localeCompare(right.path))
    } catch {
      return []
    }
  }

  const skillSummary = (skill) => ({
    id: skill.id,
    name: skill.name,
    category: skill.category,
    summary: skill.summary,
    whenToUse: skill.whenToUse,
    source: skill.source,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
    referenceCount: listSkillFiles(skill.id).length,
  })

  const readSkillMarkdown = (skillId) => {
    const file = join(skillDirOf(skillId), 'SKILL.md')
    if (!existsSync(file)) return ''
    try { return readFileSync(file, 'utf8') } catch { return '' }
  }

  return {
    paths,
    stateDir: root,

    /** 建立目录骨架（幂等）。 */
    ensureLayout() {
      mkdirSync(paths.skillsDir, { recursive: true })
      return { ok: true, paths: { ...paths } }
    },

    listCategories() {
      return [...state.categories.values()].map((item) => ({ ...item }))
    },

    addCategory(input = {}) {
      const id = normalizeRegistryId(input.id || input.name)
      if (!validId(id)) return { ok: false, code: 'invalid', detail: '分类 id 需为 1-64 位小写字母、数字或 ._-' }
      if (state.categories.has(id)) return { ok: false, code: 'conflict', detail: `分类 "${id}" 已存在` }
      state.categories.set(id, {
        id,
        name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : id,
        description: typeof input.description === 'string' ? input.description : '',
        builtin: false,
      })
      persistIndex()
      return { ok: true, category: { ...state.categories.get(id) } }
    },

    removeCategory(rawId) {
      const id = normalizeRegistryId(rawId)
      const found = state.categories.get(id)
      if (!found) return { ok: false, code: 'not_found', detail: `分类 "${id}" 不存在` }
      if (found.builtin) return { ok: false, code: 'invalid', detail: '内置分类不可删除' }
      const inUse = [...state.skills.values()].filter((skill) => skill.category === id)
      if (inUse.length > 0) return { ok: false, code: 'conflict', detail: `分类下仍有 ${inUse.length} 个 Skill` }
      state.categories.delete(id)
      persistIndex()
      return { ok: true, removed: id }
    },

    /** 按分类 / 关键词检索（只返回极简摘要，防上下文污染）。 */
    listSkills({ category = '', keyword = '' } = {}) {
      const cat = normalizeRegistryId(category)
      const q = String(keyword ?? '').trim().toLowerCase()
      return [...state.skills.values()]
        .filter((skill) => (!cat || skill.category === cat))
        .filter((skill) => {
          if (!q) return true
          return `${skill.id} ${skill.name} ${skill.summary} ${skill.whenToUse}`.toLowerCase().includes(q)
        })
        .map(skillSummary)
        .sort((left, right) => left.id.localeCompare(right.id))
    },

    getSkill(rawId) {
      const id = normalizeRegistryId(rawId)
      const skill = state.skills.get(id)
      if (!skill) return { ok: false, code: 'not_found', detail: `Skill "${id}" 不存在` }
      return {
        ok: true,
        skill: skillSummary(skill),
        content: readSkillMarkdown(id),
        references: listSkillFiles(id),
        skillDir: skillDirOf(id),
      }
    },

    /** 读取单个参考文件（防路径穿越：解析后必须仍在 Skill 目录内）。 */
    readSkillReference(rawId, referencePath) {
      const id = normalizeRegistryId(rawId)
      if (!state.skills.has(id)) return { ok: false, code: 'not_found', detail: `Skill "${id}" 不存在` }
      const rel = String(referencePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
      if (!rel || rel.includes('\0') || rel.split('/').includes('..')) {
        return { ok: false, code: 'invalid', detail: 'referencePath 非法' }
      }
      const baseDir = resolve(skillDirOf(id))
      const target = resolve(baseDir, rel)
      if (target !== baseDir && !target.startsWith(`${baseDir}${sep}`)) {
        return { ok: false, code: 'invalid', detail: 'referencePath 越界' }
      }
      if (!existsSync(target) || !statSync(target).isFile()) return { ok: false, code: 'not_found', detail: '参考文件不存在' }
      try {
        return { ok: true, skillId: id, referencePath: rel, content: readFileSync(target, 'utf8') }
      } catch (error) {
        return { ok: false, code: 'invalid', detail: String(error?.message || error) }
      }
    },

    createSkill(input = {}) {
      const id = normalizeRegistryId(input.id || input.name)
      if (!validId(id)) return { ok: false, code: 'invalid', detail: 'Skill id 需为 1-64 位小写字母、数字或 ._-' }
      if (state.skills.has(id)) return { ok: false, code: 'conflict', detail: `Skill "${id}" 已存在` }
      const category = clampCategory(input.category)
      const stamp = now()
      const skill = {
        id,
        name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : id,
        category,
        summary: typeof input.summary === 'string' ? input.summary.slice(0, 240) : '',
        whenToUse: typeof input.whenToUse === 'string' ? input.whenToUse.slice(0, 400) : '',
        source: typeof input.source === 'string' ? input.source : 'manual',
        createdAt: stamp,
        updatedAt: stamp,
      }
      const markdown = typeof input.content === 'string' && input.content.trim()
        ? input.content
        : defaultSkillMarkdown(skill)
      const dir = skillDirOf(id)
      mkdirSync(join(dir, 'references'), { recursive: true })
      const tmp = join(dir, `.SKILL.${process.pid}.${randomUUID().slice(0, 6)}.tmp`)
      writeFileSync(tmp, markdown, 'utf8')
      renameSync(tmp, join(dir, 'SKILL.md'))
      for (const ref of Array.isArray(input.references) ? input.references : []) {
        const rel = String(ref?.path ?? '').replace(/\\/g, '/').replace(/^references\//, '')
        if (!rel || rel.includes('..') || rel.includes('\0')) continue
        const refsRoot = resolve(dir, 'references')
        const target = resolve(refsRoot, rel)
        if (target !== refsRoot && !target.startsWith(`${refsRoot}${sep}`)) continue
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, String(ref.content ?? ''), 'utf8')
      }
      state.skills.set(id, skill)
      persistIndex()
      return { ok: true, skill: skillSummary(skill), skillDir: dir }
    },

    updateSkill(rawId, patch = {}) {
      const id = normalizeRegistryId(rawId)
      const skill = state.skills.get(id)
      if (!skill) return { ok: false, code: 'not_found', detail: `Skill "${id}" 不存在` }
      if (typeof patch.name === 'string' && patch.name.trim()) skill.name = patch.name.trim()
      if (typeof patch.category === 'string') skill.category = clampCategory(patch.category)
      if (typeof patch.summary === 'string') skill.summary = patch.summary.slice(0, 240)
      if (typeof patch.whenToUse === 'string') skill.whenToUse = patch.whenToUse.slice(0, 400)
      if (typeof patch.content === 'string') {
        const dir = skillDirOf(id)
        mkdirSync(dir, { recursive: true })
        const tmp = join(dir, `.SKILL.${process.pid}.${randomUUID().slice(0, 6)}.tmp`)
        writeFileSync(tmp, patch.content, 'utf8')
        renameSync(tmp, join(dir, 'SKILL.md'))
      }
      skill.updatedAt = now()
      persistIndex()
      return { ok: true, skill: skillSummary(skill) }
    },

    deleteSkill(rawId) {
      const id = normalizeRegistryId(rawId)
      if (!state.skills.has(id)) return { ok: false, code: 'not_found', detail: `Skill "${id}" 不存在` }
      state.skills.delete(id)
      persistIndex()
      try { rmSync(skillDirOf(id), { recursive: true, force: true }) } catch { /* 目录已不存在 */ }
      return { ok: true, removed: id }
    },

    /** MCP 清单（读接口一律脱敏：永不返回明文密钥）。 */
    listMcpServers() {
      return [...state.servers.values()].map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        transport: entry.transport,
        command: entry.command,
        args: [...entry.args],
        url: entry.url,
        enabled: entry.enabled,
        sourceAgent: entry.sourceAgent,
        updatedAt: entry.updatedAt,
        env: Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, redactSecretValue(value)])),
        headers: Object.fromEntries(Object.entries(entry.headers).map(([key, value]) => [key, redactSecretValue(value)])),
        headerNames: Object.keys(entry.headers),
        secretRefs: [...entry.secretRefs],
      }))
    },

    getMcpServer(rawId) {
      const id = normalizeRegistryId(rawId)
      const entry = state.servers.get(id)
      if (!entry) return { ok: false, code: 'not_found', detail: `MCP "${id}" 不存在` }
      return { ok: true, server: this.listMcpServers().find((item) => item.id === id) }
    },

    /**
     * 新增 / 更新上游 MCP 条目。
     * 任何明文 `env` / `headers` 值都会被搬进 0600 密库，条目里只留 `secretRef:`。
     */
    upsertMcpServer(input = {}) {
      const id = normalizeRegistryId(input.id || input.name)
      if (!validId(id)) return { ok: false, code: 'invalid', detail: 'MCP id 需为 1-64 位小写字母、数字或 ._-' }
      const transport = input.transport === 'http' ? 'http' : 'stdio'
      if (transport === 'stdio' && !input.command) return { ok: false, code: 'invalid', detail: 'stdio 上游必须提供 command' }
      if (transport === 'http' && !input.url) return { ok: false, code: 'invalid', detail: 'http 上游必须提供 url' }
      const previous = state.servers.get(id) ?? null
      const stamp = now()
      const env = {}
      const headers = {}
      const secretRefs = new Set(previous?.secretRefs ?? [])

      const absorb = (bucket, prefix) => {
        for (const [key, value] of Object.entries(bucket && typeof bucket === 'object' ? bucket : {})) {
          const text = String(value ?? '')
          if (text.startsWith('secretRef:') || text.startsWith('env:')) {
            bucket[key] = text
            if (text.startsWith('secretRef:')) secretRefs.add(text.slice('secretRef:'.length))
            continue
          }
          const ref = `${id}.${prefix}.${key}`
          state.secrets.set(ref, text)
          secretRefs.add(ref)
          bucket[key] = `secretRef:${ref}`
        }
      }
      Object.assign(env, input.env && typeof input.env === 'object' ? { ...input.env } : (previous?.env ?? {}))
      Object.assign(headers, input.headers && typeof input.headers === 'object' ? { ...input.headers } : (previous?.headers ?? {}))
      absorb(env, 'env')
      absorb(headers, 'header')

      const entry = {
        id,
        name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : (previous?.name ?? id),
        description: typeof input.description === 'string' ? input.description : (previous?.description ?? ''),
        transport,
        command: typeof input.command === 'string' ? input.command : (previous?.command ?? ''),
        args: Array.isArray(input.args) ? input.args.map(String) : (previous?.args ?? []),
        url: typeof input.url === 'string' ? input.url : (previous?.url ?? ''),
        env,
        headers,
        secretRefs: [...secretRefs],
        enabled: input.enabled !== false,
        sourceAgent: typeof input.sourceAgent === 'string' ? input.sourceAgent : (previous?.sourceAgent ?? ''),
        createdAt: previous?.createdAt ?? stamp,
        updatedAt: stamp,
      }
      state.servers.set(id, entry)
      persistSecrets()
      persistMcp()
      return { ok: true, server: this.listMcpServers().find((item) => item.id === id) }
    },

    /** 删除上游条目，并同步清理不再被任何条目引用的密钥。 */
    deleteMcpServer(rawId) {
      const id = normalizeRegistryId(rawId)
      const entry = state.servers.get(id)
      if (!entry) return { ok: false, code: 'not_found', detail: `MCP "${id}" 不存在` }
      state.servers.delete(id)
      const stillUsed = new Set([...state.servers.values()].flatMap((item) => item.secretRefs))
      const purged = []
      for (const ref of entry.secretRefs) {
        if (stillUsed.has(ref)) continue
        if (state.secrets.delete(ref)) purged.push(ref)
      }
      persistMcp()
      persistSecrets()
      return { ok: true, removed: id, purgedSecrets: purged }
    },

    /** 解析上游需要的 env / headers：只在代理进程内还原，绝不外泄到读接口。 */
    resolveMcpSecrets(rawId, { env = process.env } = {}) {
      const id = normalizeRegistryId(rawId)
      const entry = state.servers.get(id)
      if (!entry) return { ok: false, code: 'not_found', detail: `MCP "${id}" 不存在` }
      const missing = []
      const resolveOne = (value) => {
        const text = String(value ?? '')
        if (text.startsWith('secretRef:')) {
          const ref = text.slice('secretRef:'.length)
          if (state.secrets.has(ref)) return state.secrets.get(ref)
          missing.push(ref)
          return ''
        }
        if (text.startsWith('env:')) {
          const name = text.slice('env:'.length)
          const found = env?.[name]
          if (typeof found === 'string' && found) return found
          missing.push(`env:${name}`)
          return ''
        }
        return text
      }
      const outEnv = {}
      for (const [key, value] of Object.entries(entry.env)) outEnv[key] = resolveOne(value)
      const outHeaders = {}
      for (const [key, value] of Object.entries(entry.headers)) outHeaders[key] = resolveOne(value)
      return { ok: true, serverId: id, transport: entry.transport, env: outEnv, headers: outHeaders, missing }
    },

    /** 唯一真源内某分类下的全部 Skill id（Junction 计算用）。 */
    skillIdsForCategories(categoryIds = []) {
      const wanted = new Set((Array.isArray(categoryIds) ? categoryIds : []).map((item) => normalizeRegistryId(item)))
      return [...state.skills.values()].filter((skill) => wanted.has(skill.category)).map((skill) => skill.id).sort()
    },

    normalizeMounts,

    /** 席位挂载里引用到的分类 → 要去映射的 Skill id 列表。 */
    skillIdsForMounts(mounts) {
      return this.skillIdsForCategories(mountCategories(mounts))
    },

    /** 密库元信息（不返回任何明文）。 */
    secretsMeta() {
      return {
        path: paths.secretsPath,
        mode: state.secretsMode,
        count: state.secrets.size,
        corrupt: state.secretsCorrupt,
      }
    },

    /** 供 UI / bootstrap 使用的紧凑快照。 */
    snapshot() {
      const skills = this.listSkills()
      const byCategory = {}
      for (const skill of skills) byCategory[skill.category] = (byCategory[skill.category] ?? 0) + 1
      return {
        categories: this.listCategories(),
        skills,
        skillCounts: byCategory,
        mcp: {
          servers: this.listMcpServers(),
          count: state.servers.size,
          secrets: state.secrets.size,
          secretsMode: state.secretsMode,
          corrupt: { index: state.indexCorrupt, mcp: state.mcpCorrupt, secrets: state.secretsCorrupt },
        },
        paths: { ...paths },
      }
    },

    /** 损坏隔离报告（bootstrap 里给 UI 一个诚实提示）。 */
    corruptFlags() {
      return { index: state.indexCorrupt, mcp: state.mcpCorrupt, secrets: state.secretsCorrupt }
    },

    reload() {
      state.categories = new Map(BUILTIN_CATEGORIES.map((item) => [item.id, { ...item, builtin: true }]))
      state.skills.clear()
      state.servers.clear()
      state.secrets.clear()
      load()
      return { ok: true, skills: state.skills.size, servers: state.servers.size, secrets: state.secrets.size }
    },
  }
}

/** 默认 SKILL.md 正文：标准 frontmatter + 标题 + 何时使用。 */
function defaultSkillMarkdown(skill) {
  return [
    '---',
    `name: ${skill.name}`,
    `description: ${skill.summary || skill.name}`,
    `category: ${skill.category}`,
    '---',
    '',
    `# ${skill.name}`,
    '',
    skill.whenToUse ? `**何时使用**：${skill.whenToUse}` : '**何时使用**：按需在任务开始前阅读本文件。',
    '',
    '## 正文',
    '',
    '（在此补充可复用的步骤、约束与检查清单。）',
    '',
  ].join('\n')
}
