/**
 * 按分类子目录级映射（Phase 4）。
 *
 * 铁律：**唯一真源，绝不把标准 Skill 复制成两份**。不同桌面端只看得见分配给它的分类。
 *
 * 三种投放方式：
 * 1. Windows 子目录级 NTFS Junction（`symlinkSync(..., 'junction')`，无需管理员权限；
 *    极端情况下回退 `cmd /c mklink /J`）：`<agentSkillsDir>/<skill-id>` → `<stateDir>/skills/<skill-id>`；
 * 2. 非 Windows 平台用目录 symlink；
 * 3. 异构格式端（如 `.cursor/rules/concerto-*.mdc`）：生成带受管头部的**单向只读投影**文件。
 *
 * 安全约束：
 * - 只清理「受管清单里登记过、且当前仍是链接 / 仍指向唯一真源」的条目；用户自己的真实目录绝不删除；
 * - 每次 reconcile 幂等：新增缺失链接、删除多余受管链接、修复悬空 / 错指的链接；
 * - fs / exec / homeDir / platform 全部可注入，单测完全离线且不碰真实宿主目录。
 */
import { spawnSync } from 'node:child_process'
import nodeFs from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'

const MANIFEST_NAME = '.concerto-managed.json'
const RULES_PREFIX = 'concerto-'
const RULES_SUFFIX = '.mdc'
const HEADER_BEGIN = '<!-- concerto:managed:begin'

/**
 * 各桌面端默认投放目标。
 * - `skills`：标准 `<dir>/<skill-id>/SKILL.md` 目录，用子目录级 Junction 精准映射；
 * - `rules`：非 `SKILL.md` 异构端，生成受管只读投影。
 */
export const DEFAULT_SKILL_TARGETS = Object.freeze({
  antigravity: [{ kind: 'skills', dir: '~/.antigravity/skills' }],
  cursor: [
    { kind: 'skills', dir: '~/.cursor/skills' },
    { kind: 'rules', dir: '~/.cursor/rules' },
  ],
  trae: [{ kind: 'skills', dir: '~/.trae/skills' }],
  dsh: [{ kind: 'skills', dir: '~/.dsh/skills' }],
  codex: [{ kind: 'skills', dir: '~/.codex/skills' }],
  'claude-desktop': [{ kind: 'skills', dir: '~/.claude/skills' }],
  'huawei-madao': [{ kind: 'skills', dir: '~/.madao/skills' }],
  kiro: [{ kind: 'skills', dir: '~/.kiro/skills' }],
  // 豆包工作端（Agent Mode）只消费 `workspace/.user_skills/<skill-id>/SKILL.md`；
  // 内置只读技能库 `.skills`（47+ 个随包下发）不投放，避免与商店托管内容互相覆盖。
  doubao: [
    { kind: 'skills', dir: '~/AppData/Local/Doubao/User Data/Default/.doubao/agent_mode/workspace/.user_skills' },
  ],
})

const stripLongPrefix = (value) => String(value ?? '').replace(/^\\\\\?\\/, '')
const normKey = (value, platform) => {
  const text = stripLongPrefix(resolve(stripLongPrefix(value)))
  return platform === 'win32' ? text.toLowerCase() : text
}

function expandHome(rawDir, homeDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return ''
  const text = rawDir.trim()
  if (text === '~') return homeDir
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homeDir, text.slice(2))
  return text
}

/** 把 Skill 正文压成结构块：`references/` 里的文件按需在 MCP 工具里二次读取。 */
function projectSkillMarkdown(skill, content, sourcePath) {
  const sha = createHash('sha256').update(content).digest('hex').slice(0, 16)
  const summary = skill.summary || skill.name
  return [
    '---',
    `description: ${summary}`,
    'globs: **/*',
    'alwaysApply: false',
    '---',
    '',
    `${HEADER_BEGIN} skill=${skill.id} source=${sourcePath} sha256=${sha} -->`,
    `# ${skill.name}`,
    '',
    `> Concerto 受管投影：唯一真源在 ${sourcePath}。请勿直接编辑本文件，改动会在下一次同步时被覆盖。`,
    '',
    content,
    '<!-- concerto:managed:end -->',
    '',
  ].join('\n')
}

/**
 * @param {object} options
 * @param {object} options.registry createGlobalRegistry() 实例（唯一真源）
 * @param {string} [options.homeDir] 家目录（测试注入临时目录）
 * @param {string} [options.platform] `win32` | `darwin` | `linux`
 * @param {object} [options.fs] node:fs 兼容子集（测试可替身）
 * @param {Function} [options.exec] `(command, args) => { ok, stdout, stderr }`（mklink 回退）
 * @param {object} [options.targets] 覆盖 DEFAULT_SKILL_TARGETS（测试注入临时目录）
 * @param {object} [options.logger]
 */
export function createSkillJunctions({
  registry,
  homeDir = os.homedir(),
  platform = process.platform,
  fs = nodeFs,
  exec = null,
  targets = null,
  logger = null,
} = {}) {
  const targetMap = targets ?? DEFAULT_SKILL_TARGETS
  const io = {
    exists: (path) => fs.existsSync(path),
    mkdirp: (path) => fs.mkdirSync(path, { recursive: true }),
    readdir: (path) => fs.readdirSync(path, { withFileTypes: true }),
    lstat: (path) => fs.lstatSync(path),
    readlink: (path) => fs.readlinkSync(path),
    symlink: (target, path, type) => fs.symlinkSync(target, path, type),
    remove: (path) => fs.rmSync(path, { recursive: true, force: true }),
    readText: (path) => fs.readFileSync(path, 'utf8'),
    writeText: (path, text) => {
      const tmp = join(dirname(path), `.${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`)
      fs.writeFileSync(tmp, text, 'utf8')
      fs.renameSync(tmp, path)
    },
  }

  const runMklink = (target, linkPath) => {
    const runner = typeof exec === 'function'
      ? exec
      : (command, args) => {
        const out = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 })
        return { ok: out.status === 0, stdout: out.stdout ?? '', stderr: out.stderr ?? '' }
      }
    return runner('cmd', ['/c', 'mklink', '/J', linkPath, target])
  }

  const manifestPathOf = (dir) => join(dir, MANIFEST_NAME)

  const readManifest = (dir) => {
    const file = manifestPathOf(dir)
    if (!io.exists(file)) return { links: {}, projections: {} }
    try {
      const parsed = JSON.parse(io.readText(file))
      return {
        links: parsed?.links && typeof parsed.links === 'object' ? parsed.links : {},
        projections: parsed?.projections && typeof parsed.projections === 'object' ? parsed.projections : {},
      }
    } catch {
      // 清单损坏时按空清单处理：宁可少删，也不误删用户目录。
      return { links: {}, projections: {}, corrupt: true }
    }
  }

  const writeManifest = (dir, manifest) => {
    io.mkdirp(dir)
    io.writeText(manifestPathOf(dir), `${JSON.stringify({ version: 1, ...manifest }, null, 2)}\n`)
  }

  const targetsOf = (agentId) => {
    const list = targetMap?.[agentId]
    if (!Array.isArray(list)) return []
    return list
      .map((item) => ({ kind: item.kind === 'rules' ? 'rules' : 'skills', dir: expandHome(item.dir, homeDir) }))
      .filter((item) => Boolean(item.dir))
  }

  const isLinkAt = (path) => {
    try {
      return io.lstat(path).isSymbolicLink()
    } catch {
      return false
    }
  }

  /** 链接是否仍指向唯一真源的某个 Skill 目录。 */
  const pointsIntoRegistry = (path) => {
    if (!isLinkAt(path)) return false
    try {
      const target = normKey(io.readlink(path), platform)
      const root = normKey(registry.paths.skillsDir, platform)
      const slash = platform === 'win32' ? '\\' : sep
      return target === root || target.startsWith(`${root}${slash}`) || target.startsWith(`${root}/`)
    } catch {
      return false
    }
  }

  const createLink = (target, linkPath) => {
    try {
      io.symlink(target, linkPath, platform === 'win32' ? 'junction' : 'dir')
      return { ok: true, method: platform === 'win32' ? 'junction' : 'symlink' }
    } catch (error) {
      if (platform === 'win32') {
        const fallback = runMklink(target, linkPath)
        if (fallback.ok) return { ok: true, method: 'mklink' }
        return { ok: false, detail: `${error?.code ?? 'link_failed'} / ${String(fallback.stderr || fallback.stdout || '').trim()}` }
      }
      return { ok: false, detail: String(error?.code || error?.message || error) }
    }
  }

  /**
   * 计算单个目标的差异（纯读，不改盘）。
   * desired：该端应可见的 skill id 列表（分类 ∩ 唯一真源）。
   */
  const diffTarget = (target, desiredIds) => {
    const manifest = readManifest(target.dir)
    const desired = new Set(desiredIds)
    const create = []
    const repair = []
    const remove = []
    const skip = []

    if (target.kind === 'rules') {
      for (const skillId of desired) {
        const fileName = `${RULES_PREFIX}${skillId}${RULES_SUFFIX}`
        const filePath = join(target.dir, fileName)
        const exists = io.exists(filePath)
        if (!exists) { create.push({ skillId, path: filePath }); continue }
        let managed = false
        try { managed = io.readText(filePath).includes(HEADER_BEGIN) } catch { managed = false }
        if (!managed) { skip.push({ skillId, path: filePath, reason: 'unmanaged_file' }); continue }
        if (manifest.projections[fileName]?.skillId !== skillId) {
          skip.push({ skillId, path: filePath, reason: 'unmanaged_projection' })
          continue
        }
        // 内容一致就不动盘（幂等）；只有真源正文变化时才刷新投影。
        const skill = registry.getSkill(skillId)
        if (!skill.ok) { skip.push({ skillId, path: filePath, reason: 'missing_source' }); continue }
        const expected = projectSkillMarkdown(skill.skill, skill.content, join(registry.paths.skillsDir, skillId, 'SKILL.md'))
        let current = ''
        try { current = io.readText(filePath) } catch { current = '' }
        if (current !== expected) repair.push({ skillId, path: filePath, reason: 'refresh_projection' })
      }
      for (const [fileName, entry] of Object.entries(manifest.projections)) {
        if (desired.has(entry?.skillId)) continue
        remove.push({ skillId: entry?.skillId ?? fileName, path: join(target.dir, fileName) })
      }
      return { create, repair, remove, skip, manifest }
    }

    for (const skillId of desired) {
      const linkPath = join(target.dir, skillId)
      const expected = join(registry.paths.skillsDir, skillId)
      if (!io.exists(linkPath) && !isLinkAt(linkPath)) {
        create.push({ skillId, path: linkPath, target: expected })
        continue
      }
      if (isLinkAt(linkPath) && normKey(io.readlink(linkPath), platform) === normKey(expected, platform)) {
        continue // 已是目标状态
      }
      if (manifest.links[skillId] || pointsIntoRegistry(linkPath)) {
        repair.push({ skillId, path: linkPath, target: expected, reason: 'dangling_or_misdirected' })
      } else {
        // 用户自己创建的真实目录 / 文件：绝不触碰。
        skip.push({ skillId, path: linkPath, reason: 'unmanaged_entry' })
      }
    }
    for (const [skillId, entry] of Object.entries(manifest.links)) {
      if (desired.has(skillId)) continue
      const linkPath = join(target.dir, skillId)
      if (!isLinkAt(linkPath)) continue // 已经不是链接了，不删用户东西
      if (!pointsIntoRegistry(linkPath)) continue
      if (entry?.target && normKey(entry.target, platform) !== normKey(io.readlink(linkPath), platform)) continue
      remove.push({ skillId, path: linkPath })
    }
    return { create, repair, remove, skip, manifest }
  }

  /** 只读规划：给 UI / 测试一个「将要发生什么」的完整预览。 */
  const plan = (assignments = []) => {
    const items = []
    for (const assignment of Array.isArray(assignments) ? assignments : []) {
      const agentId = String(assignment?.agentId ?? '').trim()
      if (!agentId) continue
      const categories = Array.isArray(assignment.categories) ? assignment.categories : []
      const explicitSkills = Array.isArray(assignment.skills) ? assignment.skills : []
      const desiredIds = [...new Set([...registry.skillIdsForCategories(categories), ...explicitSkills])].sort()
      for (const target of targetsOf(agentId)) {
        const diff = diffTarget(target, desiredIds)
        items.push({
          agentId,
          kind: target.kind,
          dir: target.dir,
          categories,
          desired: desiredIds,
          create: diff.create,
          repair: diff.repair,
          remove: diff.remove,
          skip: diff.skip,
        })
      }
    }
    return {
      ok: true,
      items,
      totals: items.reduce((acc, item) => ({
        create: acc.create + item.create.length,
        repair: acc.repair + item.repair.length,
        remove: acc.remove + item.remove.length,
        skip: acc.skip + item.skip.length,
      }), { create: 0, repair: 0, remove: 0, skip: 0 }),
    }
  }

  /** 幂等 reconcile：真正落盘。 */
  const reconcile = (assignments = []) => {
    if (!registry) return { ok: false, code: 'invalid', detail: '缺少 registry' }
    const planned = plan(assignments)
    const applied = []
    for (const item of planned.items) {
      const manifest = { links: { ...readManifest(item.dir).links }, projections: { ...readManifest(item.dir).projections } }
      const errors = []
      io.mkdirp(item.dir)

      for (const entry of item.remove) {
        try {
          if (item.kind === 'rules') {
            const text = io.exists(entry.path) ? io.readText(entry.path) : ''
            if (text.includes(HEADER_BEGIN)) io.remove(entry.path)
            delete manifest.projections[entry.path.split(/[\\/]/).pop()]
          } else if (pointsIntoRegistry(entry.path)) {
            io.remove(entry.path)
            delete manifest.links[entry.skillId]
          }
        } catch (error) {
          errors.push({ action: 'remove', path: entry.path, detail: String(error?.message || error) })
        }
      }

      for (const entry of [...item.create, ...item.repair]) {
        try {
          const skill = registry.getSkill(entry.skillId)
          if (!skill.ok) { errors.push({ action: 'link', path: entry.path, detail: skill.detail }); continue }
          if (item.kind === 'rules') {
            const content = projectSkillMarkdown(skill.skill, skill.content, join(registry.paths.skillsDir, entry.skillId, 'SKILL.md'))
            io.writeText(entry.path, content)
            manifest.projections[entry.path.split(/[\\/]/).pop()] = { skillId: entry.skillId, at: new Date().toISOString() }
          } else {
            if (io.exists(entry.path) || isLinkAt(entry.path)) io.remove(entry.path)
            const created = createLink(entry.target, entry.path)
            if (!created.ok) { errors.push({ action: 'link', path: entry.path, detail: created.detail }); continue }
            manifest.links[entry.skillId] = { target: entry.target, at: new Date().toISOString() }
          }
        } catch (error) {
          errors.push({ action: 'link', path: entry.path, detail: String(error?.message || error) })
        }
      }

      writeManifest(item.dir, manifest)
      applied.push({
        agentId: item.agentId,
        kind: item.kind,
        dir: item.dir,
        created: item.create.length,
        repaired: item.repair.length,
        removed: item.remove.length,
        skipped: item.skip.length,
        errors,
      })
      if (errors.length > 0 && logger?.warn) logger.warn('[skill-junction]', item.dir, errors)
    }
    return { ok: true, applied, totals: planned.totals, preview: planned }
  }

  /** 当前各端已映射状态（bootstrap / Agent 视图用）。 */
  const status = () => {
    const out = []
    for (const agentId of Object.keys(targetMap ?? {})) {
      for (const target of targetsOf(agentId)) {
        const manifest = readManifest(target.dir)
        const links = Object.keys(manifest.links)
        const projections = Object.keys(manifest.projections)
        let live = 0
        if (target.kind === 'rules') {
          for (const fileName of projections) {
            if (io.exists(join(target.dir, fileName))) live += 1
          }
        } else {
          for (const skillId of links) {
            if (pointsIntoRegistry(join(target.dir, skillId))) live += 1
          }
        }
        out.push({
          agentId,
          kind: target.kind,
          dir: target.dir,
          managed: target.kind === 'rules' ? projections.length : links.length,
          live,
          skills: target.kind === 'rules' ? Object.values(manifest.projections).map((item) => item.skillId) : links,
        })
      }
    }
    return out
  }

  /** 解除某端全部受管映射（只删受管链接 / 带受管头的投影）。 */
  const detach = (agentId) => {
    const items = targetsOf(agentId).map((target) => {
      const manifest = readManifest(target.dir)
      const entries = target.kind === 'rules'
        ? Object.keys(manifest.projections).map((name) => ({ skillId: manifest.projections[name]?.skillId, path: join(target.dir, name) }))
        : Object.keys(manifest.links).map((skillId) => ({ skillId, path: join(target.dir, skillId) }))
      return { target, entries }
    })
    const removed = []
    for (const { target, entries } of items) {
      for (const entry of entries) {
        try {
          if (target.kind === 'rules') {
            if (io.exists(entry.path) && io.readText(entry.path).includes(HEADER_BEGIN)) {
              io.remove(entry.path)
              removed.push({ agentId, path: entry.path })
            }
          } else if (pointsIntoRegistry(entry.path)) {
            io.remove(entry.path)
            removed.push({ agentId, path: entry.path })
          }
        } catch { /* 单项失败不影响其它 */ }
      }
      writeManifest(target.dir, { links: {}, projections: {} })
    }
    return { ok: true, removed }
  }

  return { plan, preview: plan, reconcile, status, detach, targetsOf }
}
