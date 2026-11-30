/**
 * Phase 5 · 候选端正式接入 + 自定义 Manifest + 7+2 端只读体检 + Electron 打包契约
 *
 * 全部离线：stateDir / homeDir 一律落在 os.tmpdir()，扫描走注入的 execCommand / fileExists，
 * 绝不触碰真实 ~/.concerto、各端真实配置，也绝不联网。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { buildAgentCatalog, candidateAgents, getCatalogAgent } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import {
  loadCustomAgentManifests,
  mergeAgentCatalog,
  skillTargetsFromCatalog,
  validateAgentManifest,
} from '../packages/concerto-core/desktop/agent_manifest.mjs'
import { discoverDesktopAgents, invalidateDiscoveryCache } from '../packages/concerto-core/desktop/discovery.mjs'
import { buildDesktopDiagnostics, renderDiagnosticsMarkdown } from '../packages/concerto-core/desktop/diagnostics.mjs'
import { createGlobalRegistry } from '../packages/concerto-core/desktop/global_registry.mjs'
import { createSkillJunctions } from '../packages/concerto-core/desktop/skill_junction.mjs'
import { loadPackInputs, parseBuilderYaml, validatePackConfig } from '../scripts/pack-desktop.mjs'
import { resolveDesktopPaths } from '../electron/paths.mjs'

const silentLogger = { info() {}, warn() {}, error() {} }
const REPO = resolve(import.meta.dirname, '..')

function tmpDir(prefix) {
  return mkdtempSync(join(os.tmpdir(), prefix))
}

/** 完全离线的本机探测替身：只有 kiro 被 where 找到，进程快照里有一个 Cursor。 */
function offlineProbe({ running = ['Cursor.exe'], installedBins = ['kiro'] } = {}) {
  const windows = running.map((name, index) => ({ pid: 4200 + index, path: 'C:\\fake\\' + name }))
  const candidates = [...windows.map((window) => window.path), ...installedBins.map((name) => 'C:\\fake\\' + name + '.exe')]
  const execCommand = (command, args = []) => {
    if (command === 'tasklist') {
      const rows = running.map((name, index) => `"${name}","${4200 + index}","Console","1","1,024 K"`)
      return { ok: true, stdout: rows.join('\r\n'), stderr: '' }
    }
    if (command === 'where' || command === 'which') {
      const wanted = String(args[0] ?? '').toLowerCase()
      if (installedBins.some((bin) => bin.toLowerCase() === wanted)) {
        return { ok: true, stdout: `C:\\fake\\${args[0]}.exe\r\n`, stderr: '' }
      }
      return { ok: false, stdout: '', stderr: 'INFO: not found' }
    }
    if (command === 'powershell.exe' && args.at(-1).includes('$uninstallRoots')) {
      return { ok: true, stdout: JSON.stringify({ candidates, windows }) }
    }
    return { ok: false, stdout: '', stderr: `unexpected command ${command}` }
  }
  const fileExists = (path) => candidates.includes(path)
  const readText = () => { throw new Error('no config in offline fixture') }
  return { execCommand, fileExists, readText }
}

function writeManifest(dir, fileName, payload) {
  mkdirSync(join(dir, 'agents'), { recursive: true })
  writeFileSync(join(dir, 'agents', fileName), typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2), 'utf8')
}

const ACME_MANIFEST = Object.freeze({
  version: 1,
  id: 'acme-ide',
  name: 'Acme IDE',
  shortBadge: 'AC',
  tier: 'candidate',
  category: 'ide',
  capabilities: { mcp: true, protocol: false, codeWorkspace: true, canLead: false, canWork: true, canReview: true },
  triggerOrder: ['cdp', 'uia'],
  processNames: ['Acme.exe'],
  installHints: ['~/acme'],
  mcpConfigPaths: ['~/.acme/mcp.json'],
  skillTargets: [{ kind: 'skills', dir: '~/.acme/skills' }],
  note: '测试用自定义端',
})

/* ------------------------------------------------------------------ */
/* 1. 候选端补全：华为码道 / Kiro 具备完整能力并正式可派发                  */
/* ------------------------------------------------------------------ */

test('huawei-madao and kiro are fully declared, dispatchable candidates with mcp + skill targets', () => {
  const catalog = buildAgentCatalog()
  assert.equal(catalog.length, 11)
  assert.equal(candidateAgents(catalog).length, 2)

  for (const id of ['huawei-madao', 'kiro']) {
    const agent = getCatalogAgent(id, catalog)
    assert.ok(agent, `${id} 必须在目录里`)
    assert.equal(agent.tier, 'candidate', `${id} 仍保留候选徽章`)
    assert.equal(agent.dispatchable, true)
    assert.equal(agent.capabilities.mcp, true)
    assert.equal(agent.capabilities.codeWorkspace, true)
    assert.equal(agent.capabilities.canWork, true)
    assert.equal(agent.capabilities.canReview, true)
    assert.ok(agent.processNames.length >= 2)
    assert.ok(agent.mcpConfigPaths.length >= 1)
    assert.ok(agent.installHints.length >= 1, `${id} 需要跨平台安装提示`)
    assert.ok(agent.skillTargets.length >= 1, `${id} 需要 Skill 投放目标`)
    assert.ok(agent.triggerOrder.includes('uia'))
  }

  // Kiro 额外带一个异构 `.mdc` 投影目标；华为码道支持 %APPDATA% 与 ~ 两种配置位置。
  const kiro = getCatalogAgent('kiro', catalog)
  assert.equal(kiro.skillTargets.some((target) => target.kind === 'rules'), true)
  const madao = getCatalogAgent('huawei-madao', catalog)
  assert.equal(madao.mcpConfigPaths.some((path) => path.startsWith('%APPDATA%')), true)

  const targets = skillTargetsFromCatalog(catalog)
  assert.ok(targets['huawei-madao'].length >= 1)
  assert.ok(targets.kiro.length >= 2)
  // 豆包工作端：标准 Skill 目录挂载目标（内置只读 `.skills` 不投放）。
  assert.equal(targets.doubao.length, 1)
  assert.equal(targets.doubao[0].kind, 'skills')
  assert.match(targets.doubao[0].dir, /workspace\/\.user_skills$/)
})

/* ------------------------------------------------------------------ */
/* 2. 自定义 Manifest：校验 / 加载 / 冲突与损坏容错                        */
/* ------------------------------------------------------------------ */

test('agent manifest validation rejects conflicts, reserved ids and incomplete mcp declarations', () => {
  const builtinIds = buildAgentCatalog().map((agent) => agent.id)

  const good = validateAgentManifest(ACME_MANIFEST, { builtinIds })
  assert.equal(good.ok, true, JSON.stringify(good.errors))
  assert.equal(good.agent.source, 'manifest')
  assert.equal(good.agent.dispatchable, true)
  assert.equal(good.agent.skillTargets[0].kind, 'skills')

  const builtinConflict = validateAgentManifest({ ...ACME_MANIFEST, id: 'cursor' }, { builtinIds })
  assert.equal(builtinConflict.ok, false)
  assert.equal(builtinConflict.errors.some((item) => item.field === 'id'), true)

  const reserved = validateAgentManifest({ ...ACME_MANIFEST, id: 'concerto' }, { builtinIds })
  assert.equal(reserved.ok, false)

  const badId = validateAgentManifest({ ...ACME_MANIFEST, id: 'Acme IDE' }, { builtinIds })
  assert.equal(badId.ok, false)

  const noMcpPath = validateAgentManifest({ ...ACME_MANIFEST, mcpConfigPaths: [] }, { builtinIds })
  assert.equal(noMcpPath.ok, false)
  assert.equal(noMcpPath.errors.some((item) => item.field === 'mcpConfigPaths'), true)

  const noSeat = validateAgentManifest({
    ...ACME_MANIFEST,
    capabilities: { mcp: true, canLead: false, canWork: false, canReview: false },
  }, { builtinIds })
  assert.equal(noSeat.ok, false)

  const badChannel = validateAgentManifest({ ...ACME_MANIFEST, triggerOrder: ['telepathy'] }, { builtinIds })
  assert.equal(badChannel.ok, false)

  const wildcardProcess = validateAgentManifest({ ...ACME_MANIFEST, processNames: ['*.exe'] }, { builtinIds })
  assert.equal(wildcardProcess.ok, false)

  const opaqueTarget = validateAgentManifest({ ...ACME_MANIFEST, skillTargets: [{ kind: 'skills', dir: 'relative/path' }] }, { builtinIds })
  assert.equal(opaqueTarget.ok, false)
})

test('loading <stateDir>/agents tolerates corrupt files, duplicate ids and builtin collisions without writing', () => {
  const dir = tmpDir('concerto-phase5-manifests-')
  const stateDir = join(dir, 'state')
  try {
    writeManifest(stateDir, 'acme-ide.json', ACME_MANIFEST)
    writeManifest(stateDir, 'zzz-copy.json', ACME_MANIFEST)
    writeManifest(stateDir, 'builtin-clash.json', { ...ACME_MANIFEST, id: 'cursor', name: 'Fake Cursor' })
    writeManifest(stateDir, 'broken.json', '{ this is not json')
    const before = readdirSync(join(stateDir, 'agents')).sort()

    const loaded = loadCustomAgentManifests(stateDir, { builtinIds: buildAgentCatalog().map((agent) => agent.id) })
    assert.equal(loaded.ok, true)
    assert.equal(loaded.agents.length, 1)
    assert.equal(loaded.agents[0].id, 'acme-ide')
    assert.ok(loaded.agents[0].manifestFile.endsWith('acme-ide.json'))

    const codes = loaded.errors.map((error) => error.code).sort()
    assert.deepEqual(codes, ['duplicate_id', 'id_conflict', 'invalid_json'])

    // 只读：加载不新增、不改写任何文件。
    assert.deepEqual(readdirSync(join(stateDir, 'agents')).sort(), before)

    const merged = mergeAgentCatalog(buildAgentCatalog(), loaded.agents)
    assert.equal(merged.length, 12)
    assert.equal(merged.filter((agent) => agent.id === 'acme-ide').length, 1)

    // 不存在的目录：不是错误，返回空集。
    const missing = loadCustomAgentManifests(join(dir, 'nope'))
    assert.equal(missing.ok, true)
    assert.equal(missing.agents.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 3. 只读诊断：纯函数聚合 + Markdown 渲染                                 */
/* ------------------------------------------------------------------ */

test('diagnostics composer reports install/process/mcp/skill/trigger readiness per agent', () => {
  const dir = tmpDir('concerto-phase5-diag-')
  try {
    invalidateDiscoveryCache()
    const probe = offlineProbe()
    const discovery = discoverDesktopAgents({
      homeDir: dir,
      platform: 'win32',
      forceRefresh: true,
      ...probe,
    })
    const catalog = buildAgentCatalog()
    const junctionStatus = [
      { agentId: 'kiro', kind: 'skills', dir: join(dir, '.kiro', 'skills'), managed: 2, live: 2, skills: ['a', 'b'] },
    ]
    const report = buildDesktopDiagnostics({
      discovery,
      catalog,
      junctionStatus,
      bridgeCapabilities: { supported: true, platform: 'win32', backend: 'win32-bridge' },
      bridgeProbe: { ok: true, pid: 991 },
      userIdleMs: 1234,
      global: { stateDir: join(dir, 'state'), skillCount: 3, mcpServers: 1, secrets: 0, corrupt: [] },
      now: '2026-01-01T00:00:00.000Z',
    })

    assert.equal(report.ok, true)
    assert.equal(report.readOnly, true)
    assert.equal(report.phase, 5)
    assert.equal(report.agents.length, 11)

    const kiro = report.agents.find((agent) => agent.id === 'kiro')
    assert.equal(kiro.installed, true)
    assert.equal(kiro.mcp.label.includes('可安全接入') || kiro.mcp.label.includes('未注入'), true)
    assert.equal(kiro.skill.mapped, 2)
    assert.deepEqual(kiro.trigger.available, ['cdp', 'uia'])
    assert.equal(kiro.readiness.level, 'partial')

    // Cursor 通过 Windows 应用注册记录匹配实际运行中的桌面窗口。
    const cursor = report.agents.find((agent) => agent.id === 'cursor')
    assert.equal(cursor.installed, true)
    assert.equal(cursor.running, true)
    assert.equal(cursor.readiness.level, 'partial')
    assert.ok(cursor.readiness.hints.some((line) => line.includes('Skill 分类映射')))

    // 既没装也没跑（dsh）才是真正的未接入。
    const dsh = report.agents.find((agent) => agent.id === 'dsh')
    assert.equal(dsh.installed, false)
    assert.equal(dsh.readiness.level, 'blocked')
    assert.ok(dsh.readiness.blockers.some((line) => line.includes('安装')))
    const workbuddy = getCatalogAgent('workbuddy', catalog)
    const falseInstall = buildDesktopDiagnostics({
      catalog: [workbuddy],
      discovery: { platform: 'win32', agents: [{ id: 'workbuddy', installed: true, launchable: false, executablePath: 'C:\\Data\\WorkBuddy' }] },
    }).agents[0]
    assert.equal(falseInstall.installed, false)
    assert.equal(falseInstall.executablePath, null)
    assert.equal(falseInstall.readiness.level, 'blocked')

    const doubao = report.agents.find((agent) => agent.id === 'doubao')
    assert.equal(doubao.mcp.status, 'app_managed')
    assert.equal(doubao.mcp.appManaged, true)
    assert.equal(doubao.mcp.connected, false)
    assert.equal(doubao.mcp.required, true, '豆包支持本地 stdio MCP（应用内配置）')
    assert.equal(doubao.category, 'work_mcp')
    assert.equal(doubao.readiness.blockers.some((line) => /MCP/.test(line)), false, '应用内配置型不得因 MCP 成为 blocker')
    assert.ok(doubao.readiness.hints.some((line) => line.includes('新增自定义连接器')), '未连线时应引导去应用内配一次')
    assert.equal(doubao.trigger.available.includes('uia'), true)
    assert.equal(doubao.skill.targets.length, 1, '豆包工作端应曝光 Skill 投放目标')
    assert.equal(doubao.readiness.hints.some((line) => line.includes('Skill 分类映射')), true, '有 Skill 目标但未映射时应提示补齐')

    assert.equal(report.summary.total, 11)
    assert.equal(report.summary.running, 1)
    assert.equal(report.bridge.probe.pid, 991)
    assert.equal(report.bridge.userIdleMs, 1234)

    const markdown = renderDiagnosticsMarkdown({
      ...report,
      global: { ...report.global, corrupt: { index: true, mcp: false, secrets: false } },
    })
    assert.match(markdown, /# Concerto 本机桌面端联调体检（只读）/)
    assert.match(markdown, /\| 桌面端 \| 安装 \| 进程 \| MCP \| Skill 映射 \| 触发通道 \| 就绪度 \|/)
    assert.match(markdown, /Kiro/)
    assert.match(markdown, /损坏 index/)
    assert.match(markdown, /纯只读/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 4. 服务端：自定义 Manifest 热注册 + /desktop/diagnostics 鉴权与聚合     */
/* ------------------------------------------------------------------ */

test('desktop phase-5 routes register custom manifests and expose read-only diagnostics behind auth', async () => {
  const dir = tmpDir('concerto-phase5-routes-')
  const home = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const probe = offlineProbe()
  mkdirSync(home, { recursive: true })
  writeManifest(stateDir, 'acme-ide.json', ACME_MANIFEST)
  writeManifest(stateDir, 'broken.json', '{ nope')
  // 让自定义端看起来已安装：where acme 命中，MCP 配置存在但未注入 concerto。
  mkdirSync(join(home, '.acme'), { recursive: true })
  writeFileSync(join(home, '.acme', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8')

  const srv = await createDesktopServer({
    stateDir,
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    rendererDir: resolve('dist/renderer'),
    homeDir: home,
    mcp: { homeDir: home },
    discovery: {
      homeDir: home,
      platform: 'win32',
      execCommand: (command, args, options) => {
        if (command === 'where') {
          const wanted = String(args?.[0] ?? '').toLowerCase()
          if (wanted === 'acme') return { ok: true, stdout: 'C:\\fake\\Acme.exe\r\n', stderr: '' }
        }
        return probe.execCommand(command, args, options)
      },
      fileExists: (path) => existsSync(path),
      readText: (path) => readFileSync(path, 'utf8'),
    },
    logger: silentLogger,
  })
  const headers = { 'x-concerto-token': srv.token, 'content-type': 'application/json' }
  const call = (path, options = {}) => fetch(`${srv.url}/concerto${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers ?? {}) },
  })
  try {
    // 未鉴权（跨源）必须 401
    const unauth = await fetch(`${srv.url}/concerto/desktop/diagnostics`, { headers: { origin: 'https://evil.example' } })
    assert.equal(unauth.status, 401)

    const boot = await (await call('/desktop/bootstrap')).json()
    assert.equal(boot.desktop.phase, 5)
    assert.equal(boot.desktop.agentsManifest.builtin, 11)
    assert.equal(boot.desktop.agentsManifest.custom, 1)
    assert.equal(boot.desktop.agentsManifest.total, 12)
    assert.equal(boot.desktop.agentsManifest.errors.some((error) => error.code === 'invalid_json'), true)
    assert.equal(boot.agents.some((agent) => agent.id === 'acme-ide' && agent.source === 'manifest'), true)
    assert.equal(boot.desktop.diagnostics.readOnly, true)

    // 自定义端的 Skill 目标进入 Junction 表（零改码热注册）
    const acmeTargets = srv.skillJunctions.targetsOf('acme-ide')
    assert.equal(acmeTargets.length, 1)
    assert.equal(acmeTargets[0].dir, join(home, '.acme', 'skills'))

    // 候选端 + 自定义端都能正式入座派发
    const project = srv.createProject({
      name: 'Phase5 派发',
      commander: undefined,
      roster: { commander: 'claude-desktop', workers: ['acme-ide'], reviewers: ['kiro'] },
      mounts: { skillCategories: { commander: ['thinking-modes'], worker: ['backend-engineering'] } },
    })
    assert.equal(project.ok, true, JSON.stringify(project))

    // 写入一条带密钥的上游 MCP，验证体检路由如实回报 global.secrets 计数（回归 ?.count 误读）
    srv.globalRegistry.upsertMcpServer({ id: 'diag-mcp', transport: 'stdio', command: 'node', args: ['x.mjs'], env: { API_KEY: 'diag_secret_123' } })

    // 只读体检路由
    const diagRes = await call('/desktop/diagnostics')
    assert.equal(diagRes.status, 200)
    const diag = await diagRes.json()
    assert.equal(diag.ok, true)
    assert.equal(diag.diagnostics.readOnly, true)
    assert.equal(diag.diagnostics.agents.length, 12)
    assert.equal(diag.diagnostics.summary.total, 12)
    assert.equal(diag.diagnostics.global.secrets >= 1, true)
    const acme = diag.diagnostics.agents.find((agent) => agent.id === 'acme-ide')
    assert.equal(acme.installed, true)
    assert.equal(acme.source, 'manifest')
    assert.equal(diag.diagnostics.bridge.probe, null, '默认不 ping 桥梁')
    assert.equal(diag.diagnostics.global.stateDir, stateDir)

    const markdown = await call('/desktop/diagnostics?format=markdown')
    assert.equal(markdown.status, 200)
    assert.match(await markdown.text(), /# Concerto 本机桌面端联调体检（只读）/)

    const notAllowed = await call('/desktop/diagnostics', { method: 'POST', body: '{}' })
    assert.equal(notAllowed.status, 405)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a manifest端 declared dispatchable:false stays visible but cannot take a seat', async () => {
  const dir = tmpDir('concerto-phase5-nodispatch-')
  const stateDir = join(dir, 'state')
  try {
    writeManifest(stateDir, 'viewer-only.json', { ...ACME_MANIFEST, id: 'viewer-only', name: 'Viewer Only', dispatchable: false })
    const srv = await createDesktopServer({
      stateDir,
      homeDir: join(dir, 'home'),
      statePath: join(dir, 'teams.json'),
      config: { runtimePath: join(dir, 'runtime.json') },
      rendererDir: resolve('dist/renderer'),
      logger: silentLogger,
    })
    try {
      const listed = srv.catalog.find((agent) => agent.id === 'viewer-only')
      assert.ok(listed)
      assert.equal(listed.dispatchable, false)
      const rejected = srv.createProject({
        name: '不可派发',
        roster: { commander: 'claude-desktop', workers: ['viewer-only'] },
      })
      assert.equal(rejected.ok, false)
      assert.match(rejected.detail, /dispatchable/)
    } finally {
      await srv.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 5. 诊断脚本：--json 离线隔离、零写盘、退出码 0                          */
/* ------------------------------------------------------------------ */

test('diagnose-desktop --json runs offline against an isolated home and writes nothing', () => {
  const dir = tmpDir('concerto-phase5-diagnose-')
  const home = join(dir, 'home')
  const stateDir = join(dir, 'state')
  mkdirSync(home, { recursive: true })
  try {
    const isolatedEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      ProgramFiles: join(home, 'Program Files'),
      'ProgramFiles(x86)': join(home, 'Program Files (x86)'),
      // 空 PATH：既找不到 `where`，也不会误扫到本机真实安装。
      PATH: '',
    }
    const out = spawnSync(process.execPath, [
      join(REPO, 'scripts', 'diagnose-desktop.mjs'),
      '--json',
      '--platform', 'linux',
      '--no-bridge',
      `--home=${home}`,
      `--state-dir=${stateDir}`,
    ], { cwd: REPO, encoding: 'utf8', timeout: 60_000, env: isolatedEnv })
    assert.equal(out.status, 0, out.stderr)
    const report = JSON.parse(out.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.readOnly, true)
    assert.equal(report.phase, 5)
    assert.equal(report.platform, 'linux')
    assert.equal(report.agents.length, 11)
    assert.equal(report.agents.every((agent) => agent.installed === false), true)
    assert.equal(report.summary.total, 11)
    // 零写盘：即使 stateDir 中有损坏 JSON，readOnly 诊断也不得重命名或创建任何文件。
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'skills-index.json'), '{ corrupt', 'utf8')
    const outCorrupt = spawnSync(process.execPath, [
      join(REPO, 'scripts', 'diagnose-desktop.mjs'),
      '--json',
      '--platform', 'linux',
      '--no-bridge',
      `--home=${home}`,
      `--state-dir=${stateDir}`,
    ], { cwd: REPO, encoding: 'utf8', timeout: 60_000, env: isolatedEnv })
    assert.equal(outCorrupt.status, 0, outCorrupt.stderr)
    assert.deepEqual(readdirSync(stateDir), ['skills-index.json'], 'readOnly 诊断绝不能重命名损坏文件')
    assert.equal(existsSync(home), true)
    assert.deepEqual(readdirSync(home), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 6. Electron 打包契约：asarUnpack / 白黑名单 / scripts / 路径解析          */
/* ------------------------------------------------------------------ */

test('electron-builder config keeps mcp-stdio-proxy unpacked and excludes non-shipping paths', () => {
  const { config, pkg } = loadPackInputs()
  const result = validatePackConfig({ config, pkg, iconExists: true })
  assert.equal(result.ok, true, JSON.stringify(result.problems))

  assert.equal(config.appId, 'com.concerto.desktop')
  assert.equal(config.asar, true)
  assert.deepEqual(config.win.target, ['nsis', 'portable'])
  assert.equal(config.asarUnpack.includes('packages/concerto-core/connector/mcp-stdio-proxy.mjs'), true)

  const files = config.files
  for (const required of ['electron/**/*', 'dist/renderer/**/*', 'packages/concerto-core/**/*']) {
    assert.equal(files.includes(required), true, `缺少 ${required}`)
  }
  for (const blocked of ['!test/**', '!docs/**', '!.aoci/**', '!.git/**', '!assets/screenshots/**']) {
    assert.equal(files.includes(blocked), true, `缺少 ${blocked}`)
  }
  assert.equal(pkg.scripts['pack:dir'].includes('pack-desktop.mjs'), true)
  assert.equal(pkg.scripts['dist:win'].includes('--win'), true)
  assert.equal(pkg.main, 'electron/main.mjs')

  // 契约被破坏时必须报错（防止后人把 asarUnpack 删掉）。
  const brokenUnpack = validatePackConfig({
    config: { ...config, asarUnpack: [] },
    pkg,
    iconExists: true,
  })
  assert.equal(brokenUnpack.ok, false)
  assert.equal(brokenUnpack.problems.some((line) => line.includes('asarUnpack')), true)

  const brokenAsar = validatePackConfig({ config: { ...config, asar: false }, pkg, iconExists: true })
  assert.equal(brokenAsar.ok, false)

  const missingScript = validatePackConfig({
    config,
    pkg: { ...pkg, scripts: { ...pkg.scripts, 'dist:win': undefined } },
    iconExists: true,
  })
  assert.equal(missingScript.ok, false)
})

test('packaged paths resolve mcp-stdio-proxy into app.asar.unpacked and renderer into app.asar', () => {
  const packaged = resolveDesktopPaths({
    isPackaged: true,
    appPath: 'C:\\Program Files\\Concerto\\resources\\app.asar',
    resourcesPath: 'C:\\Program Files\\Concerto\\resources',
  })
  assert.equal(packaged.rendererDir.toLowerCase(), 'c:\\program files\\concerto\\resources\\app.asar\\dist\\renderer')
  assert.equal(
    packaged.proxyPath.toLowerCase(),
    'c:\\program files\\concerto\\resources\\app.asar.unpacked\\packages\\concerto-core\\connector\\mcp-stdio-proxy.mjs',
  )
  assert.equal(packaged.proxyPath.includes('app.asar\\') && !packaged.proxyPath.includes('app.asar.unpacked'), false)

  const dev = resolveDesktopPaths({ isPackaged: false, baseDir: REPO })
  assert.equal(dev.rendererDir, join(REPO, 'dist', 'renderer'))
  assert.equal(dev.proxyPath, join(REPO, 'packages', 'concerto-core', 'connector', 'mcp-stdio-proxy.mjs'))
  assert.equal(existsSync(dev.proxyPath), true)

  // YAML 解析器能读回嵌套 map 与 list（守护配置格式回归）。
  const parsed = parseBuilderYaml('a: 1\nb:\n  - x\n  - y\nc:\n  d: true\n')
  assert.deepEqual(parsed, { a: 1, b: ['x', 'y'], c: { d: true } })
})

test('pack-desktop --check passes offline and writes nothing', () => {
  const out = spawnSync(process.execPath, [join(REPO, 'scripts', 'pack-desktop.mjs'), '--check'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.equal(result.ok, true, JSON.stringify(result.problems))
  assert.equal(result.summary.asarUnpack.includes('packages/concerto-core/connector/mcp-stdio-proxy.mjs'), true)
})

test('createDesktopServer isolates runtime.sqlite inside custom stateDir when config.runtimePath is omitted', async () => {
  const dir = tmpDir('concerto-phase5-statedir-')
  const srv = await createDesktopServer({
    stateDir: dir,
    homeDir: dir,
    rendererDir: resolve('dist/renderer'),
    logger: silentLogger,
  })
  try {
    const created = srv.createProject({
      name: 'Isolated Runtime',
      cwd: dir,
      roster: { commander: 'codex', workers: ['claude-desktop'], reviewers: [] },
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(existsSync(join(dir, 'runtime.sqlite')), true, 'runtime.sqlite 必须落在自定义 stateDir 内')
    assert.equal(existsSync(join(dir, 'teams.json')), true)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 5. 豆包工作端（Agent Mode）接入 + 无目标端守卫                          */
/* ------------------------------------------------------------------ */

test('doubao work_lite mounts junctions into the Agent Mode .user_skills dir and keeps the builtin .skills library untouched', () => {
  const dir = tmpDir('concerto-doubao-junction-')
  try {
    const registry = createGlobalRegistry({ stateDir: join(dir, 'state') })
    assert.equal(registry.createSkill({
      id: 'alpha', name: 'alpha', category: 'frontend-aesthetics', summary: 'alpha 摘要', content: '# alpha\n',
    }).ok, true)
    const junctions = createSkillJunctions({
      registry,
      homeDir: dir,
      platform: process.platform,
      targets: skillTargetsFromCatalog(buildAgentCatalog()),
    })

    const agentModeRoot = join(dir, 'AppData', 'Local', 'Doubao', 'User Data', 'Default', '.doubao', 'agent_mode', 'workspace')
    const userSkills = join(agentModeRoot, '.user_skills')
    assert.deepEqual(junctions.targetsOf('doubao').map((target) => target.dir), [userSkills], '必须展开 ~ 到注入的 homeDir')

    // 用户自己在同一目录里建的真实 Skill：绝不能被当成悬空链接删掉。
    mkdirSync(join(userSkills, 'my-own-skill'), { recursive: true })
    writeFileSync(join(userSkills, 'my-own-skill', 'SKILL.md'), '# 用户自己的\n', 'utf8')

    const out = junctions.reconcile([{ agentId: 'doubao', categories: ['frontend-aesthetics'] }])
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.totals.create, 1, JSON.stringify(out.totals))
    assert.equal(lstatSync(join(userSkills, 'alpha')).isSymbolicLink(), true)
    assert.equal(existsSync(join(userSkills, 'alpha', 'SKILL.md')), true, 'Junction 下必须直接可读 SKILL.md')
    assert.equal(existsSync(join(userSkills, 'my-own-skill', 'SKILL.md')), true, '非托管 Skill 必须原样保留')
    assert.equal(existsSync(join(userSkills, '.concerto-managed.json')), true)
    assert.equal(existsSync(join(agentModeRoot, '.skills')), false, '内置只读技能库不得被创建或投放')

    // 幂等：同一份分配再跑一次不新增。
    assert.equal(junctions.reconcile([{ agentId: 'doubao', categories: ['frontend-aesthetics'] }]).totals.create, 0)
    // 取消分类：只删受管链接。
    junctions.reconcile([{ agentId: 'doubao', categories: [] }])
    assert.equal(existsSync(join(userSkills, 'alpha')), false)
    assert.equal(existsSync(join(userSkills, 'my-own-skill', 'SKILL.md')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discovery locates doubao through %LOCALAPPDATA%/Doubao/Application without touching its data dirs', () => {
  const dir = tmpDir('concerto-doubao-discovery-')
  try {
    const installDir = join(dir, 'AppData', 'Local', 'Doubao', 'Application')
    mkdirSync(installDir, { recursive: true })
    invalidateDiscoveryCache()
    const out = discoverDesktopAgents({
      homeDir: dir,
      env: { LOCALAPPDATA: join(dir, 'AppData', 'Local') },
      platform: 'win32',
      execCommand: () => ({ ok: false, stdout: '', stderr: 'not found' }),
      fileExists: (path) => existsSync(path),
      readText: (path) => readFileSync(path, 'utf8'),
      forceRefresh: true,
    })
    const doubao = out.agents.find((agent) => agent.id === 'doubao')
    assert.equal(doubao.installed, true, '真实安装目录必须被命中')
    assert.equal(resolve(doubao.executablePath), resolve(installDir), '安装提示里的 %LOCALAPPDATA% 必须展开后再命中')
    assert.equal(doubao.mcpStatus, 'app_managed', '豆包支持 MCP，但配置在应用内（无本地 mcp.json）')
    assert.equal(existsSync(join(dir, 'AppData', 'Local', 'Doubao', 'User Data')), false, '只读探测不得创建任何豆包目录')
  } finally {
    invalidateDiscoveryCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agents without skill targets keep zero mapping hints and receive no junction writes', () => {
  const dir = tmpDir('concerto-no-target-guard-')
  try {
    // 显式 fixture：既没有 skillTargets，也没有本地明文 MCP —— 通用守卫不依赖内置目录里的任何一端。
    const fixture = {
      id: 'acme-chat',
      name: 'Acme Chat',
      shortBadge: 'AC',
      tier: 'candidate',
      category: 'chat_lite',
      capabilities: { mcp: false, protocol: false, codeWorkspace: false, canLead: false, canWork: true, canReview: false },
      triggerOrder: ['uia'],
      processNames: ['acme-chat'],
      installHints: [],
      mcpConfigPaths: [],
      skillTargets: [],
      connectorId: null,
      dispatchable: true,
      source: 'manifest',
      note: '无 MCP / 无 Skill 目标的端',
    }
    const report = buildDesktopDiagnostics({
      discovery: { agents: [{ id: 'acme-chat', installed: true, running: true, pids: [1] }], platform: 'win32' },
      catalog: [fixture],
      junctionStatus: [],
      bridgeCapabilities: { supported: true, platform: 'win32' },
      now: '2026-01-01T00:00:00.000Z',
    })
    const agent = report.agents[0]
    assert.equal(agent.mcp.status, 'unsupported')
    assert.deepEqual(agent.skill.targets, [])
    assert.equal(agent.readiness.hints.some((line) => line.includes('Skill 分类映射')), false, '无 Skill 目标的端不应出现 Skill 映射提示')
    assert.match(renderDiagnosticsMarkdown(report), /无目标/)

    const registry = createGlobalRegistry({ stateDir: join(dir, 'state') })
    const junctions = createSkillJunctions({
      registry,
      homeDir: dir,
      platform: process.platform,
      targets: skillTargetsFromCatalog([fixture]),
    })
    assert.deepEqual(junctions.targetsOf('acme-chat'), [])
    const out = junctions.reconcile([{ agentId: 'acme-chat', categories: ['frontend-aesthetics'] }])
    assert.equal(out.ok, true)
    assert.deepEqual(out.preview.items, [], '没有投放目标时不产生任何落盘计划')
    assert.deepEqual(out.applied, [], '没有投放目标时不做任何落盘')
    assert.equal(existsSync(join(dir, 'acme-chat')), false, '零写盘')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
