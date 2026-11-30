/**
 * Phase 4 · 全局 Skill 分类库 + 子目录 Junction + MCP 聚合网关 + 一键聚合
 * 全部离线：stateDir / homeDir 一律落在 os.tmpdir()，绝不触碰真实 ~/.concerto 与各端真实配置。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { buildAgentCatalog } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import {
  convergeToHub, previewConvergeToHub, rollbackConvergeToHub,
} from '../packages/concerto-core/desktop/mcp_config_injector.mjs'
import {
  BUILTIN_CATEGORIES, createGlobalRegistry, normalizeMounts, redactSecretValue,
} from '../packages/concerto-core/desktop/global_registry.mjs'
import { createSkillJunctions } from '../packages/concerto-core/desktop/skill_junction.mjs'
import { buildGatewayTools, createMcpGateway, isSelfReferential } from '../packages/concerto-core/desktop/mcp_gateway.mjs'
import {
  applyHarvestProposal, buildHarvestPrompt, offlineHarvestProposal, parseHarvestProposal, scanHostAssets,
} from '../packages/concerto-core/desktop/asset_harvester.mjs'

const silentLogger = { info() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function tmpDir(prefix) {
  return mkdtempSync(join(os.tmpdir(), prefix))
}

/** 模拟一个 stdio 上游 MCP：initialize / tools/list / tools/call 三个方法足够覆盖懒启动链路。 */
function createFakeUpstream({ tools = [{ name: 'echo', description: '回显参数', inputSchema: { type: 'object' } }] } = {}) {
  const calls = []
  const spawnImpl = (command, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.pid = 40000 + calls.length
    child.exitCode = null
    child.killed = false
    calls.push({ command, args, opts, child })
    let buffer = ''
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString()
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line.trim()) continue
        const message = JSON.parse(line)
        const reply = (result) => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
        if (message.method === 'initialize') {
          reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-upstream' } })
        } else if (message.method === 'tools/list') {
          reply({ tools })
        } else if (message.method === 'tools/call') {
          reply({ content: [{ type: 'text', text: `echo:${message.params.name}:${JSON.stringify(message.params.arguments ?? {})}` }] })
        }
      }
    })
    child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0) }
    return child
  }
  return { spawnImpl, calls }
}

/* ------------------------------------------------------------------ */
/* 1. 全局唯一真源：分类库 CRUD / 损坏隔离 / 0600 密库 / 读接口脱敏       */
/* ------------------------------------------------------------------ */

test('global registry keeps one source of truth, quarantines corrupt json, and never returns plaintext secrets', () => {
  const dir = tmpDir('concerto-phase4-registry-')
  try {
    const registry = createGlobalRegistry({ stateDir: dir })
    assert.equal(registry.listCategories().length, BUILTIN_CATEGORIES.length)

    const added = registry.addCategory({ id: 'my-domain', name: '我的领域' })
    assert.equal(added.ok, true)
    assert.equal(registry.removeCategory('frontend-aesthetics').ok, false)
    assert.equal(registry.removeCategory('my-domain').ok, true)

    const created = registry.createSkill({
      id: 'api-handbook',
      name: '接口手册',
      category: 'backend-engineering',
      summary: '内部接口约定',
      whenToUse: '实现服务端接口前',
      content: '# 接口手册\n\n- 统一错误码\n',
      references: [{ path: 'checklist.md', content: '- [ ] 契约评审\n' }],
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(existsSync(join(dir, 'skills', 'api-handbook', 'SKILL.md')), true)
    assert.equal(registry.createSkill({ id: 'api-handbook', name: '重复' }).ok, false)

    const listed = registry.listSkills({ category: 'backend-engineering' })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].referenceCount, 1)
    assert.equal(registry.listSkills({ keyword: '不存在的词' }).length, 0)

    const read = registry.getSkill('api-handbook')
    assert.match(read.content, /统一错误码/)
    assert.equal(registry.readSkillReference('api-handbook', 'references/checklist.md').ok, true)
    assert.equal(registry.readSkillReference('api-handbook', '../../secrets.txt').ok, false)

    assert.equal(registry.updateSkill('api-handbook', { summary: '更新后的摘要' }).ok, true)
    assert.equal(registry.getSkill('api-handbook').skill.summary, '更新后的摘要')

    // MCP 唯一真源：明文 env 自动搬进 0600 密库，读接口一律脱敏。
    const upsert = registry.upsertMcpServer({
      id: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_plaintext_should_never_leak', LOG_LEVEL: 'info' },
      headers: { Authorization: 'Bearer header-secret-value' },
    })
    assert.equal(upsert.ok, true, JSON.stringify(upsert))
    assert.match(upsert.server.env.GITHUB_PERSONAL_ACCESS_TOKEN, /^secretRef:/)
    assert.equal(upsert.server.env.LOG_LEVEL.startsWith('secretRef:'), true, '明文值一律进密库，读接口只回引用/掩码')
    assert.equal(JSON.stringify(upsert).includes('ghp_plaintext_should_never_leak'), false)

    const mcpFile = readFileSync(join(dir, 'mcp.json'), 'utf8')
    assert.equal(mcpFile.includes('ghp_plaintext_should_never_leak'), false, 'mcp.json 绝不能出现明文密钥')
    assert.match(mcpFile, /secretRef:github\.env\.GITHUB_PERSONAL_ACCESS_TOKEN/)

    const secrets = registry.secretsMeta()
    assert.equal(secrets.mode, 0o600)
    assert.equal(secrets.count >= 3, true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(secrets.path).mode & 0o777, 0o600)
    }

    const resolved = registry.resolveMcpSecrets('github', { env: {} })
    assert.equal(resolved.env.GITHUB_PERSONAL_ACCESS_TOKEN, 'ghp_plaintext_should_never_leak')
    assert.equal(redactSecretValue('secretRef:github.env.X'), 'secretRef:github.env.X')
    assert.equal(redactSecretValue('plain'), '******')

    // 删除上游条目 → 同步清掉只属于它的密钥。
    const removed = registry.deleteMcpServer('github')
    assert.equal(removed.ok, true)
    assert.equal(removed.purgedSecrets.length >= 3, true)
    assert.equal(registry.secretsMeta().count, 0)

    // 损坏文件隔离：坏 JSON 改名 `.corrupt-*`，再从空状态继续。
    writeFileSync(join(dir, 'skills-index.json'), '{ 这不是 JSON', 'utf8')
    const recovered = createGlobalRegistry({ stateDir: dir })
    assert.equal(recovered.corruptFlags().index, true)
    assert.equal(recovered.listSkills().length, 0)
    assert.equal(readdirSync(dir).some((name) => name.includes('.corrupt-')), true)

    // 席位挂载归一化：只保留合法分类 id 与 lazy/direct。
    const mounts = normalizeMounts({
      skillCategories: { commander: ['backend-engineering', 'backend-engineering'], worker: ['testing-qa'], reviewer: [] },
      mcpMode: 'direct',
      directServers: ['github', 'github'],
    })
    assert.deepEqual(mounts.skillCategories.commander, ['backend-engineering'])
    assert.equal(mounts.mcpMode, 'direct')
    assert.deepEqual(mounts.directServers, ['github'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 2. 子目录级 Junction + 异构 .mdc 投影 + 非托管目录保护 + 幂等       */
/* ------------------------------------------------------------------ */

test('skill junction maps per-category subdirectories with junctions, projects mdc rules, and protects unmanaged dirs', () => {
  const dir = tmpDir('concerto-phase4-junction-')
  const skillsDir = join(dir, 'cursor-skills')
  const rulesDir = join(dir, 'cursor-rules')
  try {
    const registry = createGlobalRegistry({ stateDir: join(dir, 'state') })
    for (const [id, category] of [['alpha', 'frontend-aesthetics'], ['beta', 'testing-qa']]) {
      assert.equal(registry.createSkill({ id, name: id, category, summary: `${id} 摘要`, content: `# ${id}\n` }).ok, true)
    }
    mkdirSync(skillsDir, { recursive: true })
    mkdirSync(rulesDir, { recursive: true })
    // 用户自己的真实目录（非 Concerto 托管）：绝不能被当成悬空链接删掉。
    mkdirSync(join(skillsDir, 'my-own-skill'), { recursive: true })
    writeFileSync(join(skillsDir, 'my-own-skill', 'SKILL.md'), '# 用户自己的\n', 'utf8')

    const junctions = createSkillJunctions({
      registry,
      homeDir: dir,
      platform: process.platform,
      targets: { cursor: [{ kind: 'skills', dir: skillsDir }, { kind: 'rules', dir: rulesDir }] },
    })

    const preview = junctions.plan([{ agentId: 'cursor', categories: ['frontend-aesthetics', 'testing-qa'] }])
    assert.deepEqual(preview.items.map((item) => item.kind).sort(), ['rules', 'skills'])
    assert.equal(preview.totals.create, 4, JSON.stringify(preview.totals))

    const first = junctions.reconcile([{ agentId: 'cursor', categories: ['frontend-aesthetics', 'testing-qa'] }])
    assert.equal(first.ok, true)
    const linkPath = join(skillsDir, 'alpha')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    const target = resolve(readlinkSync(linkPath).replace(/^\\\\\?\\/, ''))
    assert.equal(target, resolve(registry.paths.skillsDir, 'alpha'))
    assert.equal(existsSync(join(linkPath, 'SKILL.md')), true, 'Junction 必须直接可见唯一真源的 SKILL.md')
    assert.equal(existsSync(join(skillsDir, 'my-own-skill', 'SKILL.md')), true, '非托管目录必须原样保留')

    const mdc = readFileSync(join(rulesDir, 'concerto-alpha.mdc'), 'utf8')
    assert.match(mdc, /concerto:managed:begin/)
    assert.match(mdc, /# alpha/)

    // 幂等：同一份分配再跑一次不应有任何新增。
    const second = junctions.reconcile([{ agentId: 'cursor', categories: ['frontend-aesthetics', 'testing-qa'] }])
    assert.equal(second.totals.create, 0)
    assert.equal(second.totals.remove, 0)

    // 修复悬空链接：手动把 beta 链接指到别处，reconcile 应修复。
    rmSync(join(skillsDir, 'beta'), { force: true })
    mkdirSync(join(skillsDir, 'beta'), { recursive: true })
    writeFileSync(join(skillsDir, 'beta', 'SKILL.md'), '# 错指\n', 'utf8')
    const repaired = junctions.reconcile([{ agentId: 'cursor', categories: ['frontend-aesthetics', 'testing-qa'] }])
    assert.equal(repaired.totals.repair, 1, JSON.stringify(repaired.totals))
    assert.equal(resolve(readlinkSync(join(skillsDir, 'beta')).replace(/^\\\\\?\\/, '')), resolve(registry.paths.skillsDir, 'beta'))

    // 取消分类 → 只删受管链接与受管投影，用户目录仍然健在。
    junctions.reconcile([{ agentId: 'cursor', categories: ['frontend-aesthetics'] }])
    assert.equal(existsSync(join(skillsDir, 'beta')), false)
    assert.equal(existsSync(join(rulesDir, 'concerto-beta.mdc')), false)
    assert.equal(existsSync(join(skillsDir, 'alpha')), true)
    assert.equal(existsSync(join(skillsDir, 'my-own-skill', 'SKILL.md')), true)

    const status = junctions.status()
    assert.equal(status.filter((item) => item.kind === 'skills')[0].live, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 3. MCP 网关：懒启动 / 空闲回收 / 自身过滤 / 元工具                    */
/* ------------------------------------------------------------------ */

test('mcp gateway lazily starts stdio upstreams, recycles idle children, and refuses self-referential entries', async () => {
  const dir = tmpDir('concerto-phase4-gateway-')
  try {
    const registry = createGlobalRegistry({ stateDir: dir })
    const fake = createFakeUpstream()
    registry.upsertMcpServer({ id: 'echo', transport: 'stdio', command: 'node', args: ['fake.mjs'], env: { API_TOKEN: 'tok_should_not_leak' } })
    registry.upsertMcpServer({ id: 'concerto', transport: 'stdio', command: 'node', args: ['self.mjs'] })
    registry.upsertMcpServer({ id: 'loopback', transport: 'http', url: 'http://127.0.0.1:7788/concerto/mcp' })

    assert.equal(isSelfReferential(registry.listMcpServers().find((item) => item.id === 'concerto')), true)
    assert.equal(isSelfReferential(registry.listMcpServers().find((item) => item.id === 'loopback')), true)
    assert.equal(isSelfReferential(registry.listMcpServers().find((item) => item.id === 'echo')), false)

    const gateway = createMcpGateway({ registry, spawnImpl: fake.spawnImpl, idleTimeoutMs: 60, logger: silentLogger, env: {} })
    assert.equal(fake.calls.length, 0, '注册后不能拉起任何子进程（懒启动）')

    const blocked = await gateway.listTools('concerto')
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'recursive')
    assert.equal(fake.calls.length, 0)

    const found = await gateway.searchTools({ query: 'echo' })
    assert.equal(found.ok, true)
    assert.equal(fake.calls.length, 1)
    assert.equal(found.results.some((item) => item.tool === 'echo'), true)
    assert.equal(found.errors.some((item) => item.server === 'loopback'), false, '自身条目应被直接过滤，不算错误')

    const called = await gateway.callTool({ server: 'echo', tool: 'echo', arguments: { hello: 'world' } })
    assert.equal(called.ok, true, JSON.stringify(called))
    assert.match(called.text, /echo:echo:/)
    assert.equal(JSON.stringify(called).includes('tok_should_not_leak'), false, '密钥绝不能进入返回值')

    assert.equal(gateway.describe().find((item) => item.id === 'echo').state, 'running')
    await sleep(180)
    assert.equal(gateway.describe().find((item) => item.id === 'echo').state, 'stopped', '空闲后必须自动回收子进程')

    const tools = buildGatewayTools(gateway, registry)
    const names = tools.map((tool) => tool.name)
    assert.deepEqual(names.sort(), [
      'concerto_call_global_tool',
      'concerto_list_skills',
      'concerto_propose_global_import',
      'concerto_read_skill',
      'concerto_search_global_tools',
    ])
    const proposed = await tools.find((tool) => tool.name === 'concerto_propose_global_import').handler('antigravity', {
      skills: [{ id: 'proposed-only', name: '提案预览', category: 'thinking-modes', summary: '不落盘', content: '# 仅预览\n' }],
    })
    assert.equal(proposed.ok, true)
    assert.equal(proposed.applied, false)
    assert.equal(proposed.confirmationRequired, true)
    assert.equal(registry.getSkill('proposed-only').ok, false, '提案工具只能预览，绝不能未经确认自动写盘')
    const listSkills = await tools.find((tool) => tool.name === 'concerto_list_skills').handler('antigravity', {})
    assert.equal(Array.isArray(listSkills.skills), true)
    const escaped = await tools.find((tool) => tool.name === 'concerto_read_skill').handler('antigravity', { skillId: 'nope', referencePath: '../x' })
    assert.equal(escaped.ok, false)

    gateway.close()
    assert.equal(fake.calls[0].child.killed || fake.calls[0].child.exitCode !== null, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 4. 一键聚合：本地强制脱敏 / 提案解析 / 原子应用与回滚                 */
/* ------------------------------------------------------------------ */

test('harvest scan redacts secrets locally, keeps payload secret-free, and applies/rolls back atomically', async () => {
  const dir = tmpDir('concerto-phase4-harvest-')
  const home = join(dir, 'home')
  const secret = 'ghp_live_secret_value_that_must_never_leave_host'
  try {
    mkdirSync(join(home, '.cursor', 'skills', 'alpha'), { recursive: true })
    writeFileSync(join(home, '.cursor', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 前端动效\n---\n# alpha\n', 'utf8')
    mkdirSync(join(home, '.cursor', 'rules'), { recursive: true })
    writeFileSync(join(home, '.cursor', 'rules', 'house.mdc'), '---\ndescription: 团队规则\n---\n正文\n', 'utf8')
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['gh'], env: { GITHUB_TOKEN: secret, LOG_LEVEL: 'debug' } },
        concerto: { url: 'http://127.0.0.1:1/concerto/mcp' },
      },
    }), 'utf8')

    const { scan, vault } = scanHostAssets({ homeDir: home, targets: { cursor: [{ kind: 'skills', dir: '~/.cursor/skills' }, { kind: 'rules', dir: '~/.cursor/rules' }] } })
    const scanText = JSON.stringify(scan)
    assert.equal(scanText.includes(secret), false, '扫描结果绝不能带明文密钥')
    assert.match(scanText, /\{\{SECRET_REF_\d+\}\}/)
    assert.equal(scan.mcpServers.some((server) => server.id === 'concerto'), false, '自身条目不该被采集')
    assert.equal(vault.size(), 1)
    assert.equal(scan.stats.secrets, 1, 'stats.secrets 必须是数字而非函数')
    assert.equal(vault.resolve('{{SECRET_REF_1}}'), secret)

    const prompt = buildHarvestPrompt(scan)
    assert.equal(prompt.includes(secret), false, '发给任何大模型的载荷必须零明文密钥')
    assert.match(prompt, /\{\{SECRET_REF_1\}\}/)

    const proposal = offlineHarvestProposal(scan)
    assert.equal(proposal.ok, true, JSON.stringify(proposal))
    const parsed = parseHarvestProposal(JSON.stringify(proposal.proposal))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.proposal.skills.length, 1)
    assert.equal(parseHarvestProposal('```json\n{"skills":[],"mcpServers":[]}\n```').ok, false)

    const registry = createGlobalRegistry({ stateDir: join(dir, 'state') })
    const junctions = createSkillJunctions({ registry, homeDir: home, targets: { cursor: [{ kind: 'skills', dir: '~/.cursor/skills' }, { kind: 'rules', dir: '~/.cursor/rules' }] } })

    const denied = applyHarvestProposal({ proposal: parsed.proposal, vault, registry, confirmed: false })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'confirmation_required')

    const applied = applyHarvestProposal({
      proposal: parsed.proposal, vault, registry, junctions, confirmed: true,
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(registry.getSkill('alpha').ok, true)
    const stored = readFileSync(join(registry.stateDir, 'mcp.secrets.json'), 'utf8')
    assert.equal(stored.includes(secret), true, '唯一真源密库里才允许出现明文')
    assert.equal(readFileSync(join(registry.stateDir, 'mcp.json'), 'utf8').includes(secret), false)

    const rollback = applied.rollback()
    assert.equal(rollback.ok, true, JSON.stringify(rollback))
    assert.equal(registry.getSkill('alpha').ok, false)
    assert.equal(registry.getMcpServer('github').ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 5. 服务端路由：鉴权 / Phase 4 bootstrap / 全局中心全链路              */
/* ------------------------------------------------------------------ */

test('desktop phase-4 routes expose global center behind auth and wire junction + gateway + harvest', async () => {
  const dir = tmpDir('concerto-phase4-routes-')
  const home = join(dir, 'home')
  const fake = createFakeUpstream()
  mkdirSync(join(home, '.cursor', 'skills', 'alpha'), { recursive: true })
  writeFileSync(join(home, '.cursor', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 前端动效\n---\n# alpha\n', 'utf8')
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      linear: { command: 'npx', args: ['linear'], env: { LINEAR_TOKEN: 'lin_route_harvest_secret_999' } },
    },
  }), 'utf8')
  const srv = await createDesktopServer({
    stateDir: join(dir, 'state'),
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    rendererDir: resolve('dist/renderer'),
    homeDir: home,
    mcp: { homeDir: home },
    discovery: { homeDir: home },
    gatewaySpawn: fake.spawnImpl,
    gatewayIdleMs: 500,
    logger: silentLogger,
  })
  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const call = (path, options = {}) => fetch(`${srv.url}/concerto${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers ?? {}) },
  })
  try {
    const unauth = await fetch(`${srv.url}/concerto/desktop/global/skills`, {
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(unauth.status, 401)

    const boot = await (await call('/desktop/bootstrap')).json()
    assert.equal(boot.desktop.phase, 5)
    assert.equal(boot.desktop.global.categories.length, BUILTIN_CATEGORIES.length)
    assert.equal(boot.desktop.global.secretsMode, 0o600)

    // Skill 分类库 CRUD
    const created = await (await call('/desktop/global/skills', {
      method: 'POST',
      body: JSON.stringify({ id: 'ui-motion', name: '动效规范', category: 'frontend-aesthetics', summary: '动效', content: '# 动效\n' }),
    })).json()
    assert.equal(created.ok, true, JSON.stringify(created))
    const list = await (await call('/desktop/global/skills?category=frontend-aesthetics')).json()
    assert.equal(list.skills.some((skill) => skill.id === 'ui-motion'), true)
    const updated = await (await call('/desktop/global/skills', { method: 'POST', body: JSON.stringify({ id: 'ui-motion', summary: '改过' }) })).json()
    assert.equal(updated.skill.summary, '改过')

    // 自定义分类创建与删除必须返回 HTTP 200（回归 bad() 误用）。
    const catCreateRes = await call('/desktop/global/skills', {
      method: 'POST',
      body: JSON.stringify({ action: 'create-category', id: 'custom-audit', name: '审计分类' }),
    })
    assert.equal(catCreateRes.status, 200)
    const catDeleteRes = await call('/desktop/global/skills', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete-category', id: 'custom-audit' }),
    })
    assert.equal(catDeleteRes.status, 200)

    // 项目 + 按席位隔离挂载 + Junction 同步（commander 挂载 frontend-aesthetics，worker 不挂载）
    const project = await (await call('/desktop/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: '全局中心项目',
        cwd: dir,
        roster: { commander: 'cursor', workers: ['antigravity'], reviewers: [] },
        mounts: { skillCategories: { commander: ['frontend-aesthetics'], worker: [], reviewer: [] }, mcpMode: 'lazy' },
      }),
    })).json()
    assert.equal(project.ok, true, JSON.stringify(project))
    const synced = await (await call('/desktop/global/skills/sync', {
      method: 'POST',
      body: JSON.stringify({ projectId: project.project.projectId }),
    })).json()
    assert.equal(synced.ok, true)
    assert.equal(existsSync(join(home, '.cursor', 'skills', 'ui-motion', 'SKILL.md')), true, '分类 Junction 必须落到 commander(cursor)')
    assert.equal(existsSync(join(home, '.antigravity', 'skills', 'ui-motion')), false, '未挂载该分类的 worker(antigravity) 绝不能看到该 Skill')

    const previewSync = await (await call('/desktop/global/skills/sync', {
      method: 'POST',
      body: JSON.stringify({ projectId: project.project.projectId, preview: true }),
    })).json()
    assert.equal(previewSync.totals.create, 0)

    // MCP 唯一真源：写入 → 读接口脱敏 → 元工具懒发现 → 删除清密钥
    const mcpUpsert = await (await call('/desktop/global/mcp', {
      method: 'POST',
      body: JSON.stringify({ id: 'echo', transport: 'stdio', command: 'node', args: ['fake.mjs'], env: { API_TOKEN: 'tok_routes_secret' } }),
    })).json()
    assert.equal(mcpUpsert.ok, true, JSON.stringify(mcpUpsert))
    const mcpList = await (await call('/desktop/global/mcp')).json()
    assert.equal(mcpList.servers[0].env.API_TOKEN.startsWith('secretRef:'), true)
    assert.equal(JSON.stringify(mcpList).includes('tok_routes_secret'), false)

    const direct = await srv.mcpHub.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'concerto_search_global_tools', arguments: { query: 'echo' } },
    }, { headers: { 'x-concerto-agent-id': 'cursor' } })
    const searchPayload = JSON.parse(direct.body.result.content[0].text)
    assert.equal(searchPayload.ok, true, JSON.stringify(searchPayload))
    assert.equal(fake.calls.length >= 1, true, '元工具必须先懒启动上游')

    const toolsList = await srv.mcpHub.handleMessage({
      jsonrpc: '2.0', id: 2, method: 'tools/list',
    }, { headers: { 'x-concerto-agent-id': 'cursor' } })
    const toolNames = toolsList.body.result.tools.map((tool) => tool.name)
    for (const name of ['concerto_search_global_tools', 'concerto_call_global_tool', 'concerto_list_skills', 'concerto_read_skill']) {
      assert.equal(toolNames.includes(name), true, `${name} 必须注册到 MCP Hub`)
    }

    // 一键聚合：扫描（脱敏）→ 未确认拒绝 → 确认落地
    const scanBody = await (await call('/desktop/global/harvest/scan', { method: 'POST', body: JSON.stringify({}) })).json()
    assert.equal(scanBody.ok, true, JSON.stringify(scanBody))
    assert.equal(scanBody.secrets.count, 1, 'HTTP 扫描响应必须返回真实脱敏密钥条数')
    assert.equal(scanBody.scan.stats.secrets, 1)
    assert.equal(JSON.stringify(scanBody).includes('lin_route_harvest_secret_999'), false)
    assert.match(scanBody.prompt, /SECRET_REF|\{\{SECRET_REF_/)
    assert.equal(scanBody.scan.skills.some((skill) => skill.id === 'alpha'), true)

    const unconfirmed = await call('/desktop/global/harvest/apply', {
      method: 'POST', body: JSON.stringify({ scanId: scanBody.scanId, proposal: offlineHarvestProposal(scanBody.scan).proposal }),
    })
    assert.equal(unconfirmed.status, 412)

    const appliedRes = await call('/desktop/global/harvest/apply', {
      method: 'POST',
      body: JSON.stringify({
        scanId: scanBody.scanId,
        confirmed: true,
        proposal: offlineHarvestProposal(scanBody.scan).proposal,
      }),
    })
    const appliedBody = await appliedRes.json()
    assert.equal(appliedBody.ok, true, JSON.stringify(appliedBody))
    assert.equal(appliedBody.summary.skills.includes('alpha'), true)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers), ['concerto'])

    const rollbackRes = await call('/desktop/global/harvest/rollback', {
      method: 'POST',
      body: JSON.stringify({ rollbackToken: appliedBody.rollbackToken }),
    })
    assert.equal(rollbackRes.status, 200)
    const rolledCursorMcp = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'))
    assert.equal(Boolean(rolledCursorMcp.mcpServers.linear), true, '一键聚合回滚应同步还原已收敛端的 .concerto.orig.bak')

    const status = await (await call('/desktop/global/status?agentId=cursor')).json()
    assert.equal(status.ok, true)
    assert.equal(status.junctions.some((item) => item.agentId === 'cursor' && item.kind === 'skills'), true)

    const removed = await (await call('/desktop/global/mcp', { method: 'DELETE', body: JSON.stringify({ id: 'echo' }) })).json()
    assert.equal(removed.ok, true)
    assert.equal(removed.purgedSecrets.length >= 1, true)
    const afterDelete = await (await call('/desktop/global/mcp')).json()
    assert.equal(afterDelete.secrets.count, 0)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 6. 各端 MCP 收敛：迁移进唯一真源 + 只留 concerto + .orig.bak 还原      */
/* ------------------------------------------------------------------ */

test('mcp converge migrates foreign upstreams into the single source of truth and restores .orig.bak', () => {
  const dir = tmpDir('concerto-phase4-converge-')
  try {
    const registry = createGlobalRegistry({ stateDir: join(dir, 'state') })
    const hubInfo = { url: 'http://127.0.0.1:4321/concerto/mcp', token: 'hub-token', command: 'node', args: ['proxy.mjs'] }
    const catalog = buildAgentCatalog()

    const jsonPath = join(dir, 'cursor', 'mcp.json')
    mkdirSync(join(dir, 'cursor'), { recursive: true })
    writeFileSync(jsonPath, JSON.stringify({
      mcpServers: {
        linear: { command: 'npx', args: ['-y', 'linear-mcp'], env: { LINEAR_API_KEY: 'lin_plaintext_secret' } },
        concerto: { url: 'http://127.0.0.1:1/concerto/mcp' },
      },
      otherSetting: true,
    }, null, 2), 'utf8')
    const jsonOptions = { configPath: jsonPath, homeDir: dir, catalog }

    const preview = previewConvergeToHub('cursor', hubInfo, jsonOptions)
    assert.equal(preview.ok, true, JSON.stringify(preview))
    assert.deepEqual(preview.migrated, ['linear'])

    const converged = convergeToHub('cursor', hubInfo, { ...jsonOptions, registry })
    assert.equal(converged.ok, true, JSON.stringify(converged))
    assert.deepEqual(converged.imported, ['linear'])
    const after = JSON.parse(readFileSync(jsonPath, 'utf8'))
    assert.deepEqual(Object.keys(after.mcpServers), ['concerto'], '收敛后只允许 concerto 一个入口')
    assert.equal(after.otherSetting, true, '其它配置项必须原样保留')
    assert.equal(existsSync(`${jsonPath}.concerto.orig.bak`), true)
    assert.equal(registry.getMcpServer('linear').ok, true)
    assert.equal(readFileSync(join(dir, 'state', 'mcp.json'), 'utf8').includes('lin_plaintext_secret'), false)
    assert.equal(registry.resolveMcpSecrets('linear', { env: {} }).env.LINEAR_API_KEY, 'lin_plaintext_secret')

    const restored = rollbackConvergeToHub('cursor', jsonOptions)
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(Object.keys(JSON.parse(readFileSync(jsonPath, 'utf8')).mcpServers).length, 2)

    // TOML 端：只删 mcp_servers.* 里的外来表，其它表原样保留。
    const tomlPath = join(dir, 'codex', 'config.toml')
    mkdirSync(join(dir, 'codex'), { recursive: true })
    writeFileSync(tomlPath, [
      'model = "gpt-5"',
      '',
      '[mcp_servers.figma]',
      'command = "npx"',
      'args = ["-y", "figma-mcp"]',
      '',
      '[profiles.fast]',
      'model = "gpt-5-mini"',
      '',
    ].join('\n'), 'utf8')
    const tomlOptions = { configPath: tomlPath, homeDir: dir, catalog }
    const tomlConverged = convergeToHub('codex', hubInfo, { ...tomlOptions, registry })
    assert.equal(tomlConverged.ok, true, JSON.stringify(tomlConverged))
    const tomlText = readFileSync(tomlPath, 'utf8')
    assert.equal(tomlText.includes('[mcp_servers.figma]'), false)
    assert.equal(tomlText.includes('[mcp_servers.concerto]'), true)
    assert.equal(tomlText.includes('[profiles.fast]'), true, '非 MCP 表绝不能被误删')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 7. dispose 回收：网关持有的上游子进程必须整树退出                     */
/* ------------------------------------------------------------------ */

test('dispose recycles every upstream child process started by the gateway', async () => {
  const dir = tmpDir('concerto-phase4-dispose-')
  const fake = createFakeUpstream()
  const srv = await createDesktopServer({
    stateDir: join(dir, 'state'),
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    rendererDir: resolve('dist/renderer'),
    homeDir: dir,
    mcp: { homeDir: dir },
    gatewaySpawn: fake.spawnImpl,
    gatewayIdleMs: 60000,
    logger: silentLogger,
  })
  try {
    srv.globalRegistry.upsertMcpServer({ id: 'echo', transport: 'stdio', command: 'node', args: ['fake.mjs'] })
    const searched = await srv.mcpGateway.searchTools({ query: 'echo' })
    assert.equal(searched.ok, true)
    assert.equal(fake.calls.length, 1)
    srv.dispose()
    assert.equal(fake.calls[0].child.killed || fake.calls[0].child.exitCode !== null, true)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
