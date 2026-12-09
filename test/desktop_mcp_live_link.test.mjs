/**
 * 豆包工作端 ↔ Concerto MCP Hub 的持久连线契约。
 *
 * 1. 动态端点发现：stateDir 下写出 hub.json + 固定路径代理脚本；代理用 --auto 现读 hub.json 转发，
 *    Concerto 重启换端口/换令牌后不重启代理也能继续用；全部关闭后返回可读的 -32000 错误且不崩。
 * 2. 应用内配置型（app_managed）契约：注入/预览/收敛/回滚一律零写盘，只返回可复制的 stdio 配置。
 *
 * 全部使用 os.tmpdir() 隔离，stateDir / homeDir 都不落在真实用户目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import {
  buildManualMcpConfig,
  convergeToHub,
  injectMcpConfig,
  previewMcpInjection,
  removeMcpConfig,
  rollbackConvergeToHub,
  rollbackMcpConfig,
  PROXY_PATH,
} from '../packages/concerto-core/desktop/mcp_config_injector.mjs'
import { buildDesktopDiagnostics } from '../packages/concerto-core/desktop/diagnostics.mjs'
import { buildAgentCatalog, getCatalogAgent } from '../packages/concerto-core/desktop/agent_catalog.mjs'

const tmpRoot = (label) => mkdtempSync(join(os.tmpdir(), `concerto-link-${label}-`))

function serverOptions(dir, extra = {}) {
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  return {
    stateDir: join(dir, 'state'),
    statePath: join(dir, 'teams.json'),
    config: { runtimePath: join(dir, 'runtime.json') },
    homeDir: home,
    mcp: { homeDir: home },
    discovery: {
      homeDir: home,
      platform: 'win32',
      execCommand: () => ({ ok: false, stdout: '', stderr: 'disabled in tests' }),
      fileExists: () => false,
      readText: () => '',
    },
    ...extra,
  }
}

/** 模拟豆包 mcp_helper.dll：拿 stdin/stdout 跑一个常驻代理子进程。 */
function startProxy(argv, env = {}) {
  const childEnv = { ...process.env, ...env }
  delete childEnv.CONCERTO_MCP_URL
  delete childEnv.CONCERTO_MCP_TOKEN
  delete childEnv.CONCERTO_HUB_FILE
  const child = spawn(process.execPath, argv, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const errors = []
  child.stdout.setEncoding('utf8')
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) if (part.trim()) lines.push(JSON.parse(part))
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => errors.push(String(chunk)))
  const waitFor = async (count, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (lines.length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    return lines.length >= count
  }
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`)
  return { child, lines, errors, waitFor, send }
}

test('OpenCode native connection preserves JSONC, survives Hub restart and revokes an open client', async (t) => {
  const root = tmpRoot('opencode')
  const options = serverOptions(root, { mcp: { env: { XDG_CONFIG_HOME: join(root, 'config') } } })
  const configPath = join(root, 'config', 'opencode', 'opencode.jsonc')
  mkdirSync(join(root, 'config', 'opencode'), { recursive: true })
  const original = '{\n  // User configuration\n  "mcp": {"servers": {"existing": {"type": "local", "command": ["node", "existing.mjs"]}}},\n  "model": "user/example"\n}\n'
  writeFileSync(configPath, original)
  let server = await createDesktopServer(options)
  let proxy
  t.after(async () => {
    proxy?.child.kill()
    await server?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  const nativeLink = async (method) => {
    const hub = JSON.parse(readFileSync(server.hubFile, 'utf8'))
    const response = await fetch(`http://127.0.0.1:${server.port}/concerto/desktop/native-mcp-link?agentId=opencode`, {
      method,
      headers: { 'x-concerto-token': hub.token, 'content-type': 'application/json' },
      ...(method !== 'GET' ? { body: JSON.stringify({ agentId: 'opencode' }) } : {}),
    })
    return { status: response.status, body: await response.json() }
  }
  const call = (id, method, params = {}) => proxy.send({ jsonrpc: '2.0', id, method, params })
  assert.equal((await nativeLink('GET')).body.configured, false)
  const connected = await nativeLink('POST')
  assert.equal(connected.status, 200, JSON.stringify(connected.body))
  assert.equal(connected.body.configured, true)
  assert.equal(connected.body.lastSeenAt, null)
  const written = readFileSync(configPath, 'utf8')
  assert.match(written, /\/\/ User configuration/)
  assert.match(written, /"model": "user\/example"/)
  assert.equal(readFileSync(`${configPath}.concerto-native.bak`, 'utf8'), original)
  const entry = JSON.parse(written.replace(/\/\/ User configuration/g, '')).mcp.servers.concerto_collaboration
  const credentialPath = entry.command.find((value) => value.startsWith('--credential-file=')).split('=')[1]
  const credential = readFileSync(credentialPath, 'utf8')
  assert.equal(connected.body.token, undefined)
  assert.ok(!written.includes(JSON.parse(credential).token))
  assert.equal((await nativeLink('POST')).status, 200)
  assert.equal(readFileSync(configPath, 'utf8'), written)
  assert.equal(readFileSync(credentialPath, 'utf8'), credential)

  proxy = startProxy([...entry.command.slice(1), '--agent=codex'])
  call(1, 'initialize')
  call(2, 'tools/list')
  call(3, 'tools/call', { name: 'concerto_pull_task', arguments: {} })
  call(4, 'tools/call', { name: 'list_collaboration_agents', arguments: {} })
  assert.equal(await proxy.waitFor(4), true)
  const reply = (id) => proxy.lines.find((line) => line.id === id)
  assert.deepEqual(reply(2).result.tools.map((tool) => tool.name), [
    'list_collaboration_agents', 'consult_agent', 'get_agent_consultation',
  ])
  assert.equal(reply(3).result.structuredContent.code, 'unauthorized')
  assert.ok(!reply(4).result.structuredContent.agents.some((agent) => agent.id === 'opencode'))
  assert.ok((await nativeLink('GET')).body.lastSeenAt)

  await server.close()
  server = await createDesktopServer(options)
  call(5, 'tools/list')
  assert.equal(await proxy.waitFor(5), true)
  assert.ok(reply(5).result.tools.some((tool) => tool.name === 'consult_agent'))
  assert.equal((await nativeLink('DELETE')).body.configured, false)
  call(6, 'tools/list')
  assert.equal(await proxy.waitFor(6), true)
  assert.match(reply(6).error.message, /原厂接入已断开/)
  assert.equal(existsSync(credentialPath), false)
  const oldToken = JSON.parse(credential).token
  const rejected = await fetch(JSON.parse(readFileSync(server.hubFile, 'utf8')).url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${oldToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
  })
  assert.equal(rejected.status, 401)
  const remaining = readFileSync(configPath, 'utf8')
  assert.match(remaining, /existing.mjs/)
  assert.match(remaining, /\/\/ User configuration/)
  assert.doesNotMatch(remaining, /concerto_collaboration/)
})

const doubaoOf = (srv) => srv.bootstrap().agents.find((agent) => agent.id === 'doubao')

test('hub.json + 固定路径代理：动态发现、热重启不断连、关闭后 -32000 不崩', async (t) => {
  const dir = tmpRoot('hot-restart')
  let srv = null
  let srv2 = null
  let client = null
  t.after(() => {
    try { client?.child.kill() } catch { /* 已退出 */ }
    rmSync(dir, { recursive: true, force: true })
  })

  srv = await createDesktopServer(serverOptions(dir))
  const hubFile = srv.hubFile
  const stableProxyPath = srv.stableProxyPath

  // 1) 端点文件与固定路径代理都在 stateDir 下
  assert.equal(hubFile, join(dir, 'state', 'hub.json'))
  assert.equal(stableProxyPath, join(dir, 'state', 'bin', 'concerto-mcp-proxy.mjs'))
  assert.equal(existsSync(hubFile), true, 'stateDir 下必须写出 hub.json')
  assert.equal(existsSync(stableProxyPath), true, 'stateDir 下必须写出固定路径代理')
  assert.equal(readFileSync(stableProxyPath, 'utf8'), readFileSync(PROXY_PATH, 'utf8'), '固定路径代理应与打包态代理字节一致')

  const first = JSON.parse(readFileSync(hubFile, 'utf8'))
  assert.equal(first.version, 1)
  assert.match(first.url, new RegExp(`^http://127\\.0\\.0\\.1:${srv.port}/concerto/mcp$`))
  assert.equal(typeof first.token, 'string')
  assert.ok(first.token.length >= 16)
  assert.equal(first.pid, process.pid)
  assert.equal(Number.isNaN(Date.parse(first.startedAt)), false)

  // bootstrap 暴露给 UI / 预览
  const hubState = srv.bootstrap().desktop.mcpHub
  assert.equal(hubState.hubFile, hubFile)
  assert.equal(hubState.stableProxyPath, stableProxyPath)
  assert.equal(doubaoOf(srv).lastMcpSeenAt, null)

  // 2) 真实子进程：只靠 --auto 读 hub.json（无任何端点环境变量）
  client = startProxy([stableProxyPath, '--auto', '--agent=doubao', `--hub=${hubFile}`])
  client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  client.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'concerto_pull_task', arguments: {} } })
  assert.equal(await client.waitFor(3), true, `代理应返回 3 条响应，实际 ${client.lines.length}：${client.errors.join('')}`)

  const init = client.lines.find((line) => line.id === 1)
  assert.equal(init.result.serverInfo.name, 'concerto-desktop-hub')
  const tools = client.lines.find((line) => line.id === 2)
  assert.ok(tools.result.tools.some((tool) => tool.name === 'concerto_pull_task'), 'tools/list 必须含 concerto_pull_task')
  const pull = client.lines.find((line) => line.id === 3)
  assert.equal(pull.result.isError, false, '空闲也是正常状态，不应是 MCP error')
  assert.equal(pull.result.structuredContent.idle, true)

  const firstSeen = doubaoOf(srv).lastMcpSeenAt
  assert.equal(typeof firstSeen, 'string')
  assert.equal(Number.isNaN(Date.parse(firstSeen)), false, 'doubao.lastMcpSeenAt 必须点亮为真实时间戳')

  // 3) 换一个实例（新端口 + 新令牌），代理不重启也要自动跟上
  const firstPort = srv.port
  const firstToken = first.token
  await srv.close()
  srv = null
  assert.equal(existsSync(hubFile), false, 'close() 必须清理自己写的 hub.json')
  assert.equal(existsSync(stableProxyPath), true, '固定路径代理要保留，否则豆包侧配置会失效')

  srv2 = await createDesktopServer(serverOptions(dir))
  const second = JSON.parse(readFileSync(hubFile, 'utf8'))
  assert.notEqual(srv2.port, firstPort, '新实例应使用新端口')
  assert.notEqual(second.token, firstToken, '新实例应使用新令牌')
  assert.equal(second.pid, process.pid)

  client.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })
  assert.equal(await client.waitFor(4), true, '代理必须在不重启的情况下读到新 hub.json')
  const relisted = client.lines.find((line) => line.id === 4)
  assert.ok(relisted.result.tools.length > 0)
  const secondSeen = doubaoOf(srv2).lastMcpSeenAt
  assert.equal(typeof secondSeen, 'string', 'srv2 里 doubao 心跳也要点亮')

  // 4) 全关之后：hub.json 被清理，代理给可读错误且不退出
  await srv2.close()
  srv2 = null
  assert.equal(existsSync(hubFile), false, 'srv2 close() 也要清理 hub.json')
  client.send({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} })
  assert.equal(await client.waitFor(5), true, '离线时也要回一条 JSON-RPC error')
  const offline = client.lines.find((line) => line.id === 5)
  assert.equal(offline.error.code, -32000)
  assert.match(offline.error.message, /Concerto 未运行/)
  assert.equal(client.child.exitCode, null, '离线错误不得让代理进程退出')

  // notification 静默丢弃，不往 stdout 写垃圾
  const before = client.lines.length
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  client.send({ jsonrpc: '2.0', id: 6, method: 'ping', params: {} })
  assert.equal(await client.waitFor(before + 1), true)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(client.lines.length, before + 1, 'notification 不应产生任何 stdout 输出')
  client.child.stdin.end()
})

test('app_managed 契约：豆包零写盘、只给可复制的 stdio 配置，诊断不视为 blocker', () => {
  const dir = tmpRoot('app-managed')
  try {
    const catalog = buildAgentCatalog()
    const doubao = getCatalogAgent('doubao', catalog)
    assert.equal(doubao.mcpConfigMode, 'app_managed')
    assert.deepEqual(doubao.mcpConfigPaths, [])

    const hub = { url: 'http://127.0.0.1:4321/concerto/mcp', token: 'tok' }
    const options = { homeDir: dir }
    for (const [name, fn] of [
      ['injectMcpConfig', () => injectMcpConfig('doubao', hub, options)],
      ['previewMcpInjection', () => previewMcpInjection('doubao', hub, options)],
      ['removeMcpConfig', () => removeMcpConfig('doubao', options)],
      ['convergeToHub', () => convergeToHub('doubao', hub, options)],
      ['rollbackConvergeToHub', () => rollbackConvergeToHub('doubao', options)],
      ['rollbackMcpConfig', () => rollbackMcpConfig('doubao', options)],
    ]) {
      const out = fn()
      assert.equal(out.ok, false, `${name} 不应声称写入了任何文件`)
      assert.equal(out.code, 'app_managed', `${name} 必须诚实返回 app_managed`)
      assert.equal(out.appManaged, true)
      assert.equal(out.configPath, '')
      // 只有预览/注入类需要带 manualConfig（其它入口复用远端预览，也一并带上）
      assert.equal(out.manualConfig.transport, 'stdio', `${name} 应给出可直接粘贴的 stdio 配置`)
      assert.equal(out.manualConfig.command, 'node')
      assert.deepEqual(out.manualConfig.args.slice(1, 3), ['--auto', '--agent=doubao'])
      assert.equal(out.manualConfig.env.CONCERTO_AGENT_ID, 'doubao')
    }

    // 零写盘：既没有伪造 mcp.json，也没有碰任何 Skill / 配置目录
    assert.equal(existsSync(join(dir, '.doubao')), false)
    assert.equal(existsSync(join(dir, '.concerto')), false)
    assert.equal(existsSync(join(dir, '.cursor')), false)
    assert.equal(existsSync(join(dir, 'AppData')), false)

    // 手动配置：默认 hub.json 落在 ~/.concerto 时不追加 --hub；自定义 stateDir 时追加
    const plain = buildManualMcpConfig('doubao', {
      stableProxyPath: 'C:/state/bin/concerto-mcp-proxy.mjs',
      hubFile: join(dir, '.concerto', 'hub.json'),
      homeDir: dir,
    })
    assert.deepEqual(plain.args, ['C:/state/bin/concerto-mcp-proxy.mjs', '--auto', '--agent=doubao'])
    const custom = buildManualMcpConfig('doubao', {
      stableProxyPath: 'C:/state/bin/concerto-mcp-proxy.mjs',
      hubFile: 'D:/portable/hub.json',
      homeDir: dir,
    })
    assert.deepEqual(custom.args, ['C:/state/bin/concerto-mcp-proxy.mjs', '--auto', '--agent=doubao', '--hub=D:/portable/hub.json'])
    assert.match(custom.argsLine, /--auto --agent=doubao --hub=D:\/portable\/hub\.json$/)
    const parsed = JSON.parse(custom.mcpServersJson)
    assert.deepEqual(parsed.mcpServers.concerto.env, { CONCERTO_AGENT_ID: 'doubao' })

    // 诊断：未连线时不是 blocker，给「去应用内配一次」的 hint
    const waiting = buildDesktopDiagnostics({
      discovery: { agents: [{ id: 'doubao', installed: true, launchable: true, running: true, pids: [7], mcpStatus: 'app_managed' }], platform: 'win32' },
      catalog: [doubao],
      junctionStatus: [],
      bridgeCapabilities: { supported: true, platform: 'win32' },
    }).agents[0]
    assert.equal(waiting.mcp.status, 'app_managed')
    assert.equal(waiting.mcp.label, '应用内配置（一次填入，重启自动连线）')
    assert.equal(waiting.mcp.connected, false)
    assert.deepEqual(waiting.readiness.blockers, [])
    assert.ok(waiting.readiness.hints.some((line) => line.includes('新增自定义连接器')))

    // 有心跳 = MCP 已就绪，不再提示去配置
    const linked = buildDesktopDiagnostics({
      discovery: { agents: [{ id: 'doubao', installed: true, running: true, pids: [7], mcpStatus: 'app_managed' }], platform: 'win32' },
      catalog: [doubao],
      junctionStatus: [],
      bridgeCapabilities: { supported: true, platform: 'win32' },
      mcpSeen: { doubao: '2026-01-01T00:00:00.000Z' },
    }).agents[0]
    assert.equal(linked.mcp.connected, true)
    assert.equal(linked.readiness.hints.some((line) => line.includes('新增自定义连接器')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
