/**
 * Phase 2：本机扫描 / MCP 注入 / 常驻 MCP Hub / stdio 代理贯通。
 *
 * 全部使用 os.tmpdir() 隔离目录与注入式探测，零触碰真实家目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { getCatalogAgent } from '../packages/concerto-core/desktop/agent_catalog.mjs'
import { discoverDesktopAgents, expandConfigPath, invalidateDiscoveryCache } from '../packages/concerto-core/desktop/discovery.mjs'
import { injectMcpConfig, previewMcpInjection, removeMcpConfig, rollbackMcpConfig, PROXY_PATH } from '../packages/concerto-core/desktop/mcp_config_injector.mjs'
import { executeMemberToolCall } from '../packages/concerto-core/runtime/tools.mjs'

const tmpRoot = (label) => mkdtempSync(join(os.tmpdir(), `concerto-p2-${label}-`))

function startHttp(app) {
  const server = http.createServer(app.handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      app.mcpHub.setBaseUrl(`http://127.0.0.1:${port}`)
      resolve({ server, port, base: `http://127.0.0.1:${port}` })
    })
  })
}

async function rpc(base, token, body, headers = {}) {
  const res = await fetch(`${base}/concerto/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function api(base, token, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-concerto-token': token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/* ------------------------------------------------------------------ */
/* discovery                                                           */
/* ------------------------------------------------------------------ */

test('discovery: install/running/MCP status per agent with injected probes and zero side effects', () => {
  const dir = tmpRoot('discovery')
  invalidateDiscoveryCache()
  const cursorConfig = join(dir, '.cursor', 'mcp.json')
  mkdirSync(join(dir, '.cursor'), { recursive: true })
  writeFileSync(cursorConfig, JSON.stringify({ mcpServers: { concerto: { command: 'node' }, other: { command: 'x' } } }))
  const codexToml = join(dir, '.codex', 'config.toml')
  mkdirSync(join(dir, '.codex'), { recursive: true })
  writeFileSync(codexToml, '# keep me\nmodel = "gpt-5"\n\n[mcp_servers.concerto]\ncommand = "node"\n')

  const calls = []
  const cursorExe = 'C:\\Apps\\Cursor\\Cursor.exe'
  const doubaoExe = 'C:\\Apps\\Doubao\\Doubao.exe'
  const execCommand = (command, args) => {
    calls.push(`${command} ${args.join(' ')}`)
    if (command === 'where') {
      if (args[0] === 'Cursor' || args[0] === 'cursor') return { ok: true, stdout: 'C:\\Apps\\Cursor\\Cursor.exe\r\n', stderr: '' }
      if (args[0] === 'Kiro') throw new Error('probe crashed')
      return { ok: false, stdout: '', stderr: 'not found' }
    }
    if (command === 'tasklist') {
      return {
        ok: true,
        stderr: '',
        stdout: [
          '"Cursor.exe","4242","Console","1","120,000 K"',
          '"Doubao.exe","777","Console","1","80,000 K"',
          '"unrelated.exe","9","Console","1","1,000 K"',
        ].join('\r\n'),
      }
    }
    if (command === 'powershell.exe' && args.at(-1).includes('$uninstallRoots')) {
      return {
        ok: true,
        stdout: JSON.stringify({
          candidates: [cursorExe, doubaoExe],
          windows: [{ pid: 4242, path: cursorExe.toLowerCase() }, { pid: 777, path: doubaoExe }],
        }),
      }
    }
    return { ok: false, stdout: '', stderr: 'unsupported' }
  }

  const out = discoverDesktopAgents({
    homeDir: dir,
    env: {},
    platform: 'win32',
    execCommand,
    fileExists: (path) => path === cursorExe || path === doubaoExe || existsSync(path),
    readText: (path) => readFileSync(path, 'utf8'),
    forceRefresh: true,
  })

  assert.equal(out.ok, true)
  assert.equal(out.agents.length, 11)
  const byId = Object.fromEntries(out.agents.map((agent) => [agent.id, agent]))

  assert.equal(byId.cursor.installed, true)
  assert.equal(byId.cursor.executablePath, 'C:\\Apps\\Cursor\\Cursor.exe')
  assert.equal(byId.cursor.running, true)
  assert.deepEqual(byId.cursor.pids, [4242])
  assert.equal(byId.cursor.mcpStatus, 'configured')

  assert.equal(byId.codex.installed, false)
  assert.equal(byId.codex.running, false)
  assert.equal(byId.codex.mcpStatus, 'configured')

  assert.equal(byId.doubao.running, true)
  assert.deepEqual(byId.doubao.pids, [777])
  assert.equal(byId.doubao.mcpStatus, 'app_managed', '豆包是应用内配置型：无本地 mcp.json，但支持 stdio MCP')

  assert.equal(byId.kiro.installed, false)
  assert.equal(typeof byId.kiro.error, 'string', 'single-agent probe crash is contained')
  assert.ok(out.errors.some((item) => item.agentId === 'kiro'))

  assert.ok(calls.some((line) => line.startsWith('where Cursor')))
  assert.ok(calls.some((line) => line.startsWith('tasklist')))

  // 15s 缓存：同参数（无注入）第二次不再执行探测
  const cachedCalls = calls.length
  const again = discoverDesktopAgents()
  assert.equal(again.agents.length, 11)
  assert.equal(calls.length, cachedCalls, 'cache hit must not re-run probes')
  invalidateDiscoveryCache()
  rmSync(dir, { recursive: true, force: true })
})

test('discovery distinguishes the OpenCode desktop executable from a same-name CLI and recognizes registered WorkBuddy', () => {
  const cli = 'C:\\Tools\\opencode.exe'
  const openCode = 'C:\\Apps\\OpenCode\\OpenCode.exe'
  const workBuddy = 'F:\\WorkBuddy\\WorkBuddyAI\\WorkBuddyAI.exe'
  const scan = (candidates) => discoverDesktopAgents({
    homeDir: 'C:\\FakeUser',
    platform: 'win32',
    env: {},
    catalog: [getCatalogAgent('opencode'), getCatalogAgent('workbuddy')],
    fileExists: (path) => [cli, openCode, workBuddy].includes(path),
    execCommand(command, args) {
      if (command === 'where' && args[0].toLowerCase() === 'opencode') return { ok: true, stdout: cli }
      if (command === 'powershell.exe') return {
        ok: true,
        stdout: JSON.stringify({
          candidates,
          windows: [{ pid: 42, path: cli }, { pid: 43, path: openCode }, { pid: 44, path: workBuddy }],
        }),
      }
      return { ok: true, stdout: '' }
    },
  }).agents
  const [cliOnly] = scan([])
  assert.equal(cliOnly.launchable, false)
  assert.equal(cliOnly.running, false)
  const [desktop, buddy] = scan([openCode, workBuddy])
  assert.equal(desktop.launchPath, openCode)
  assert.deepEqual(desktop.pids, [43])
  assert.equal(buddy.launchPath, workBuddy)
  assert.deepEqual(buddy.pids, [44])
  invalidateDiscoveryCache()
})

test('discovery keeps the Codex CLI path separate from the Windows desktop app', () => {
  const codex = getCatalogAgent('codex')
  const cliPath = 'C:\\Tools\\codex.exe'
  const discover = (installed, pids) => discoverDesktopAgents({
    platform: 'win32',
    catalog: [codex],
    fileExists: () => false,
    execCommand(command, args) {
      if (command === 'tasklist') return { ok: true, stdout: '"codex.exe","100","Console","1","200 K"' }
      if (command === 'where') return { ok: true, stdout: cliPath }
      assert.equal(command, 'powershell.exe')
      assert.ok(args.at(-1).includes(codex.windowsAppId))
      return { ok: true, stdout: JSON.stringify({ installed, pids }) }
    },
  }).agents[0]

  const cliOnly = discover(false, [])
  assert.equal(cliOnly.executablePath, cliPath)
  assert.equal(cliOnly.launchable, false)
  assert.deepEqual(cliOnly.pids, [])
  assert.equal(cliOnly.running, false)

  const desktop = discover(true, [200])
  assert.equal(desktop.launchable, true)
  assert.equal(desktop.launchPath, null)
  assert.equal(desktop.windowsAppInstalled, true)
  assert.deepEqual(desktop.pids, [200])
})

test('discovery: expand home and env placeholders, doubao stays unsupported, invalid JSON is reported', () => {
  const dir = tmpRoot('discovery2')
  invalidateDiscoveryCache()
  const claudePath = join(dir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
  mkdirSync(join(dir, 'AppData', 'Roaming', 'Claude'), { recursive: true })
  writeFileSync(claudePath, '{ broken json')
  const out = discoverDesktopAgents({
    homeDir: dir,
    env: { APPDATA: join(dir, 'AppData', 'Roaming') },
    platform: 'win32',
    execCommand: () => ({ ok: false, stdout: '', stderr: '' }),
    fileExists: (path) => existsSync(path),
    readText: (path) => readFileSync(path, 'utf8'),
    forceRefresh: true,
  })
  const claude = out.agents.find((agent) => agent.id === 'claude-desktop')
  assert.equal(claude.mcpConfigExists, true)
  assert.equal(claude.mcpStatus, 'invalid_config')
  assert.equal(expandConfigPath('%APPDATA%\\Claude\\x.json', { homeDir: dir, env: { APPDATA: join(dir, 'Roaming') } }), join(dir, 'Roaming', 'Claude', 'x.json'))
  rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------------------ */
/* injector                                                            */
/* ------------------------------------------------------------------ */

test('injector: JSON upsert keeps other servers, writes both backups once, is idempotent, removes precisely, rolls back bytes', () => {
  const dir = tmpRoot('inject-json')
  const configPath = join(dir, 'cursor-mcp.json')
  const original = JSON.stringify({ mcpServers: { other: { command: 'other' } }, theme: 'dark' }, null, 2)
  writeFileSync(configPath, `${original}\n`)
  const hub = { url: 'http://127.0.0.1:1234/concerto/mcp', token: 'tok-1' }
  const options = { homeDir: dir, configPath }

  const preview = previewMcpInjection('cursor', hub, options)
  assert.equal(preview.ok, true)
  assert.equal(preview.changeType, 'update')
  assert.equal(preview.configPath, configPath)
  assert.equal(existsSync(configPath), true)
  assert.equal(readFileSync(configPath, 'utf8'), `${original}\n`, 'preview must not write')

  const first = injectMcpConfig('cursor', hub, options)
  assert.equal(first.ok, true)
  assert.equal(first.wrote, true)
  assert.equal(existsSync(`${configPath}.concerto.bak`), true)
  assert.equal(existsSync(`${configPath}.concerto.orig.bak`), true)
  const written = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.equal(written.theme, 'dark')
  assert.deepEqual(written.mcpServers.other, { command: 'other' })
  assert.equal(written.mcpServers.concerto.command, 'node')
  assert.equal(written.mcpServers.concerto.args[0], PROXY_PATH)
  assert.equal(written.mcpServers.concerto.env.CONCERTO_MCP_URL, hub.url)
  assert.equal(written.mcpServers.concerto.env.CONCERTO_AGENT_ID, 'cursor')

  const again = injectMcpConfig('cursor', hub, options)
  assert.equal(again.changeType, 'unchanged')
  assert.equal(again.wrote, false)
  // 首份原始备份不被二次覆盖
  assert.equal(readFileSync(`${configPath}.concerto.orig.bak`, 'utf8'), `${original}\n`)

  const removed = removeMcpConfig('cursor', options)
  assert.equal(removed.ok, true)
  assert.equal(removed.removed, true)
  const afterRemove = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.deepEqual(afterRemove.mcpServers, { other: { command: 'other' } })
  assert.equal(afterRemove.theme, 'dark')

  const restored = rollbackMcpConfig('cursor', options)
  assert.equal(restored.ok, true)
  assert.equal(restored.restoredFrom, `${configPath}.concerto.orig.bak`)
  assert.equal(readFileSync(configPath, 'utf8'), `${original}\n`)
  rmSync(dir, { recursive: true, force: true })
})

test('injector: TOML manages only [mcp_servers.concerto] and preserves comments and other tables', () => {
  const dir = tmpRoot('inject-toml')
  const configPath = join(dir, 'config.toml')
  const original = [
    '# my codex config',
    'model = "gpt-5"',
    '',
    '[mcp_servers.other]',
    'command = "other"',
    '',
    '[profiles.fast]',
    'model = "o4-mini"',
    '',
  ].join('\n')
  writeFileSync(configPath, original)
  const hub = { url: 'http://127.0.0.1:9999/concerto/mcp', token: 'tok-2' }
  const options = { homeDir: dir, configPath }

  const preview = previewMcpInjection('codex', hub, options)
  assert.equal(preview.ok, true)
  assert.equal(preview.format, 'toml')
  assert.equal(preview.changeType, 'update')

  const written = injectMcpConfig('codex', hub, options)
  assert.equal(written.ok, true)
  const text = readFileSync(configPath, 'utf8')
  assert.match(text, /# my codex config/)
  assert.match(text, /\[mcp_servers\.other\]/)
  assert.match(text, /\[profiles\.fast\]/)
  assert.match(text, /\[mcp_servers\.concerto\]/)
  assert.match(text, /CONCERTO_MCP_URL = "http:\/\/127\.0\.0\.1:9999\/concerto\/mcp"/)

  assert.equal(injectMcpConfig('codex', hub, options).changeType, 'unchanged')

  const removed = removeMcpConfig('codex', options)
  assert.equal(removed.removed, true)
  const afterRemove = readFileSync(configPath, 'utf8')
  assert.doesNotMatch(afterRemove, /\[mcp_servers\.concerto\]/)
  assert.match(afterRemove, /\[mcp_servers\.other\]/)
  assert.match(afterRemove, /# my codex config/)

  const restored = rollbackMcpConfig('codex', options)
  assert.equal(restored.ok, true)
  assert.equal(readFileSync(configPath, 'utf8'), original)
  rmSync(dir, { recursive: true, force: true })
})

test('injector: doubao is app_managed and writes nothing', () => {
  const dir = tmpRoot('inject-doubao')
  const hub = { url: 'http://127.0.0.1:1/concerto/mcp', token: 't' }
  const result = injectMcpConfig('doubao', hub, { homeDir: dir })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'app_managed')
  assert.equal(result.appManaged, true)
  assert.equal(result.manualConfig.transport, 'stdio')
  assert.equal(result.manualConfig.command, 'node')
  assert.ok(result.manualConfig.args.includes('--auto'))
  assert.ok(result.manualConfig.args.includes('--agent=doubao'))
  // 豆包工作端有 Skill 目录但没有任何可注入的本地明文 MCP 配置文件：预览与注入都必须零写盘。
  const preview = previewMcpInjection('doubao', hub, { homeDir: dir })
  assert.equal(preview.ok, false)
  assert.equal(preview.code, 'app_managed')
  assert.equal(existsSync(join(dir, '.doubao')), false)
  assert.equal(existsSync(join(dir, 'AppData')), false, 'Skill 目录存在也不得成为注入副作用')
  rmSync(dir, { recursive: true, force: true })
})

/* ------------------------------------------------------------------ */
/* hub integration                                                     */
/* ------------------------------------------------------------------ */

test('MCP hub: auth, initialize/tools/list, pull contract, steer piggyback, HTTP inject routes, and stdio proxy', async (t) => {
  const dir = tmpRoot('hub')
  const token = 'phase2-token'
  const proxyConfig = join(dir, 'cursor-mcp.json')
  const app = createDesktopApp({
    stateDir: dir,
    homeDir: dir,
    authToken: token,
    config: { statePath: join(dir, 'teams.json'), runtimePath: join(dir, 'runtime.json') },
    discovery: {
      homeDir: dir,
      env: {},
      platform: 'win32',
      execCommand: () => ({ ok: false, stdout: '', stderr: 'disabled in tests' }),
      fileExists: () => false,
      readText: () => '',
    },
    mcp: { homeDir: dir, configPath: proxyConfig },
  })
  const { server, base } = await startHttp(app)
  t.after(() => {
    app.dispose()
    server.closeAllConnections?.()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const commandScope = {
    projectId: 'proj-hub',
    teamId: 'team-hub',
    teamName: 'Hub Team',
    commanderId: 'codex',
    requirePlanApproval: false,
    cwd: dir,
    commander: { id: 'codex', roleKind: 'commander', source: 'external', connector: 'codex' },
    members: [
      { id: 'claude-desktop', roleKind: 'worker', source: 'external', connector: 'claude' },
      { id: 'cursor', roleKind: 'reviewer', source: 'external', connector: 'cursor' },
    ],
  }
  assert.equal(app.runtime.bindSession('desk-hub', 'run-hub', commandScope).ok, true)
  assert.equal(app.workspaceStore.createProject({
    projectId: 'proj-hub', name: 'Hub Project', cwd: dir, teamId: 'team-hub', sessionId: 'desk-hub', runId: 'run-hub',
    roster: { commander: 'codex', workers: ['claude-desktop'], reviewers: [] },
  }).ok, true)
  assert.equal(app.agentLease.acquire({ agentId: 'claude-desktop', projectId: 'proj-hub' }).ok, true)

  const t1 = app.runtime.submit({
    decisionId: 'd-hub-1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Upstream', objective: 'Upstream work', acceptance: ['a'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-hub')
  assert.equal(t1.ok, true)
  const t2 = app.runtime.submit({
    decisionId: 'd-hub-2', expectedPlanRevision: t1.planRevision, action: 'create_task',
    payload: { title: 'Downstream', objective: 'Fix auth bug', acceptance: ['tests pass'], constraints: ['no schema change'], dependsOn: ['task-1'], assigneeRole: 'worker' },
  }, 'run-hub')
  assert.equal(t2.ok, true)

  // 上游任务完成，下游依赖产物可被带回
  const ex1 = app.runtime.startExecution('run-hub', 'task-1', { memberId: 'claude-desktop', connectorId: 'claude', writeScope: dir, commandId: 'ex-hub-1' })
  assert.equal(ex1.ok, true)
  const submitted = await executeMemberToolCall(app.runtime, { sessionId: 'desk-hub', teamSessionId: 'run-hub', memberId: 'claude-desktop', roleKind: 'worker', taskId: 'task-1', executionId: ex1.executionId }, 'submit_result', { summary: 'upstream delivered', checksPassed: true }, {})
  assert.equal(submitted.ok, true)
  assert.equal(app.runtime.settleExecution('run-hub', 'task-1', ex1.executionId, { status: 'completed' }).ok, true)
  const acceptedUpstream = app.runtime.submitReview({
    taskId: 'task-1', verdict: 'pass', reason: '上游产物已验收',
  }, 'run-hub', { kind: 'user', id: 'local-owner' })
  assert.equal(acceptedUpstream.ok, true, acceptedUpstream.detail)

  const worktreePath = join(dir, 'wt-task-2')
  const ex2 = app.runtime.startExecution('run-hub', 'task-2', {
    memberId: 'claude-desktop', connectorId: 'claude', writeScope: worktreePath, commandId: 'ex-hub-2',
    worktree: { path: worktreePath, branch: 'concerto/task-2', baseCommit: 'deadbeef' },
  })
  assert.equal(ex2.ok, true, JSON.stringify(ex2))

  // 401：无 Bearer
  const noAuth = await fetch(`${base}/concerto/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  })
  assert.equal(noAuth.status, 401)

  const init = await rpc(base, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(init.status, 200)
  assert.equal(init.body.result.protocolVersion, '2024-11-05')

  const notified = await fetch(`${base}/concerto/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(notified.status, 204)

  const listed = await rpc(base, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'x-concerto-agent-id': 'claude-desktop' })
  const toolNames = listed.body.result.tools.map((tool) => tool.name)
  assert.ok(toolNames.includes('concerto_pull_task'))
  assert.ok(toolNames.includes('report_progress'))
  assert.ok(toolNames.includes('submit_result'))
  assert.equal(toolNames.includes('get_team_status'), false, 'worker must not see commander-only tools')

  const pulled = await rpc(base, token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'concerto_pull_task', arguments: {} } }, { 'x-concerto-agent-id': 'claude-desktop' })
  const contract = pulled.body.result.structuredContent
  assert.equal(contract.ok, true)
  assert.equal(contract.idle, false)
  assert.equal(contract.task.taskId, 'task-2')
  assert.equal(contract.task.objective, 'Fix auth bug')
  assert.deepEqual(contract.task.constraints, ['no schema change'])
  assert.equal(contract.task.worktreePath, worktreePath)
  assert.equal(contract.task.dependencies[0].taskId, 'task-1')
  assert.equal(contract.task.dependencies[0].result.summary, 'upstream delivered')
  assert.deepEqual(contract.pendingSteers, [])

  // 用户插话 → 任意 Concerto Tool 顺路带回
  const steered = app.runtime.recordTaskSteer('run-hub', { taskId: 'task-2', memberId: 'claude-desktop', text: '请先补一个回归测试', delivery: 'queued_next_turn', commandId: 'steer-hub-1' })
  assert.equal(steered.ok, true)

  const progress = await rpc(base, token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'report_progress', arguments: { note: '开始修 auth' } },
  }, { 'x-concerto-agent-id': 'claude-desktop' })
  const payload = progress.body.result.structuredContent
  assert.equal(payload.ok, true)
  assert.equal(Array.isArray(payload._concertoSteers), true)
  assert.equal(payload._concertoSteers[0].text, '请先补一个回归测试')
  const snapshot = app.runtime.getStatus('run-hub')
  const task2 = snapshot.tasks.find((task) => task.taskId === 'task-2')
  assert.equal(task2.steers.find((steer) => steer.steerId === 'steer-hub-1').status, 'delivered')
  assert.equal(task2.steers.find((steer) => steer.steerId === 'steer-hub-1').delivery, 'delivered_mcp')

  const second = await rpc(base, token, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'report_progress', arguments: { note: '继续' } },
  }, { 'x-concerto-agent-id': 'claude-desktop' })
  assert.equal(second.body.result.structuredContent._concertoSteers, undefined, 'delivered steers must not repeat')

  const idleAgent = await rpc(base, token, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'concerto_pull_task', arguments: {} } }, { 'x-concerto-agent-id': 'doubao' })
  assert.equal(idleAgent.body.result.isError, false, 'idle is a normal state, not an MCP error')
  assert.equal(idleAgent.body.result.structuredContent.idle, true)
  assert.equal(idleAgent.body.result.structuredContent.task, null)

  // HTTP 注入路由闭环（临时目录 override）
  const preview = await api(base, token, 'POST', '/concerto/desktop/mcp/preview', { agentId: 'cursor' })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.changeType, 'create')
  const injected = await api(base, token, 'POST', '/concerto/desktop/mcp/inject', { agentId: 'cursor' })
  assert.equal(injected.status, 200)
  assert.equal(injected.body.wrote, true)
  const injectedFile = JSON.parse(readFileSync(proxyConfig, 'utf8'))
  assert.equal(injectedFile.mcpServers.concerto.env.CONCERTO_MCP_TOKEN, token)
  const removed = await api(base, token, 'POST', '/concerto/desktop/mcp/remove', { agentId: 'cursor' })
  assert.equal(removed.body.removed, true)
  const rolled = await api(base, token, 'POST', '/concerto/desktop/mcp/rollback', { agentId: 'cursor' })
  assert.equal(rolled.body.ok, true)

  const discovery = await api(base, token, 'GET', '/concerto/desktop/discovery?refresh=1')
  assert.equal(discovery.status, 200)
  assert.equal(discovery.body.agents.length, 11)
  const boot = await api(base, token, 'GET', '/concerto/desktop/bootstrap')
  assert.equal(boot.status, 200)
  assert.equal(boot.body.desktop.mcpHub.url, `${base}/concerto/mcp`)
  assert.equal(typeof boot.body.agents[0].installed, 'boolean')

  // stdio 代理 → HTTP Hub 端到端
  const child = spawn(process.execPath, [PROXY_PATH], {
    env: { ...process.env, CONCERTO_MCP_URL: `${base}/concerto/mcp`, CONCERTO_MCP_TOKEN: token, CONCERTO_AGENT_ID: 'claude-desktop' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { for (const line of chunk.split('\n')) if (line.trim()) lines.push(line) })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: {} })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'concerto_pull_task', arguments: {} } })}\n`)
  for (let i = 0; i < 100 && lines.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
  child.stdin.end()
  assert.equal(lines.length >= 2, true, `stdio proxy produced ${lines.length} lines`)
  const initOut = JSON.parse(lines[0])
  assert.equal(initOut.result.serverInfo.name, 'concerto-desktop-hub')
  const pullOut = JSON.parse(lines[1])
  assert.equal(pullOut.result.structuredContent.task.taskId, 'task-2')
})
