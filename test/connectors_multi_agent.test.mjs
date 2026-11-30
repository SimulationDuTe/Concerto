import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import { Readable } from 'node:stream'
import { startExecutionMcpBridge, MCP_STDIO_PROXY_PATH } from '../packages/concerto-core/connector/mcp-bridge.mjs'
import { createAcpAdapter } from '../packages/concerto-core/connector/acp-adapter.mjs'
import { createClaudeAdapter } from '../packages/concerto-core/connector/claude-adapter.mjs'
import { createCliAdapter, parseCommandLine } from '../packages/concerto-core/connector/cli-adapter.mjs'
import { checkApiEndpoint, runApiCommanderTurn } from '../packages/concerto-core/connector/commander-runner.mjs'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createTaskRunner } from '../packages/concerto-core/runtime/runner.mjs'
import { createConnectorRegistry } from '../packages/concerto-core/connector/registry.mjs'
import { validateTeamProfile } from '../packages/concerto-core/domain/team_profile.mjs'
import { batchMergeWorktrees, createGitWorktree, inspectBatchWorktrees, inspectGitWorktreeDiff, mergeGitWorktree, removeGitWorktree, runVerificationCommand } from '../packages/concerto-core/runtime/workspace_scope.mjs'
import { buildCloseoutReport } from '../packages/concerto-core/domain/closeout_report.mjs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import { apply } from './helpers/desktop_host.mjs'
import { executeMemberToolCall } from '../packages/concerto-core/runtime/tools.mjs'

test('MCP bridge + stdio proxy exposes execution-scoped Concerto tools and enforces bearer auth', async (t) => {
  const calls = []
  const bridge = await startExecutionMcpBridge({
    dynamicTools: [
      {
        name: 'submit_result',
        description: 'Submit task result',
        inputSchema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } },
      },
    ],
    onToolCall: async (name, args) => {
      calls.push({ name, args })
      return { ok: true, state: 'completed', echoed: args.summary }
    },
  })
  t.after(() => bridge.close())

  // Unauthorized HTTP request rejected with 401
  const unauth = await fetch(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(unauth.status, 401)

  // Real stdio proxy child process talking to bridge
  const acpCfg = bridge.toAcpServerConfig()
  const env = { ...process.env }
  for (const e of acpCfg.env) env[e.name] = e.value
  const proxy = spawn(acpCfg.command, acpCfg.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => { try { proxy.kill() } catch { /* ignore */ } })

  const rl = readline.createInterface({ input: proxy.stdout, crlfDelay: Infinity })
  const responses = []
  const waiters = []
  rl.on('line', (line) => {
    const parsed = JSON.parse(line)
    if (waiters.length > 0) waiters.shift()(parsed)
    else responses.push(parsed)
  })
  const nextResponse = () => responses.length > 0
    ? Promise.resolve(responses.shift())
    : new Promise((resolve) => waiters.push(resolve))

  proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`)
  const initRes = await nextResponse()
  assert.equal(initRes.id, 1)
  assert.equal(initRes.result.serverInfo.name, 'concerto-team-tools')

  proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  const listRes = await nextResponse()
  assert.equal(listRes.result.tools.length, 1)
  assert.equal(listRes.result.tools[0].name, 'submit_result')

  proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit_result', arguments: { summary: 'done via mcp' } } })}\n`)
  const callRes = await nextResponse()
  assert.equal(callRes.result.isError, false)
  const payload = JSON.parse(callRes.result.content[0].text)
  assert.equal(payload.ok, true)
  assert.equal(payload.echoed, 'done via mcp')
  assert.equal(calls.length, 1)

  proxy.stdin.end()
  rl.close()
})

test('ACP adapter (Antigravity) probes, injects MCP bridge, normalizes events, and enforces permissions', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-acp-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // Write a mock ACP server script that simulates `agy acp`
  const mockServerScript = join(dir, 'mock-acp-server.mjs')
  writeFileSync(mockServerScript, `
import readline from 'node:readline'
import { spawn } from 'node:child_process'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let mcpConfig = null
let pendingPerm = null

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

async function callMcpTool(cfg, name, args) {
  const env = { ...process.env }
  for (const e of cfg.env || []) env[e.name] = e.value
  const p = spawn(cfg.command, cfg.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const prl = readline.createInterface({ input: p.stdout, crlfDelay: Infinity })
  const next = () => new Promise((resolve) => prl.once('line', (l) => resolve(JSON.parse(l))))
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\\n')
  const res = await next()
  p.stdin.end()
  prl.close()
  try { p.kill() } catch { /* ignore */ }
  return res
}

rl.on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id && !msg.method && pendingPerm && msg.id === pendingPerm.id) {
    pendingPerm.resolve(msg.result)
    pendingPerm = null
    return
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity-mock', version: '2.0.0' }, agentCapabilities: {} } })
    return
  }
  if (msg.method === 'session/new') {
    mcpConfig = msg.params?.mcpServers?.[0] || null
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } })
    return
  }
  if (msg.method === 'session/prompt') {
    // Emit streaming delta
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on task...' } } } })

    // Request permission for a write tool
    const permRes = await new Promise((resolve) => {
      pendingPerm = { id: 99, resolve }
      send({
        jsonrpc: '2.0', id: 99, method: 'session/request_permission',
        params: {
          sessionId: 'acp-sess-1',
          toolCall: { toolCallId: 'tc-1', title: 'Write test.txt', kind: 'edit' },
          options: [
            { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'opt-reject', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })
    })

    // Emit tool completion + file change if allowed
    if (permRes?.outcome?.optionId === 'opt-allow') {
      send({
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: 'acp-sess-1',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Write test.txt', kind: 'edit', status: 'completed', locations: [{ path: 'test.txt' }] },
        },
      })
    }

    // Call Concerto MCP tool if bridge was injected
    if (mcpConfig) {
      await callMcpTool(mcpConfig, 'report_progress', { note: 'mcp-from-acp:' + (permRes?.outcome?.optionId || 'none') })
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

  const adapter = createAcpAdapter({
    id: 'antigravity',
    displayName: 'Antigravity (agy)',
    bin: process.execPath,
    args: [mockServerScript],
    defaultCwd: dir,
  })

  // 1. Probe
  const probed = await adapter.probe({ cwd: dir })
  assert.equal(probed.ok, true, JSON.stringify(probed))
  assert.match(probed.userAgent, /antigravity-mock\/2\.0\.0/)

  // 2. Start with workspace-write + approvals: 'ask' -> responds via handle.respond() and calls MCP tool
  const events = []
  const mcpCalls = []
  let handle
  handle = adapter.start({
    cwd: dir,
    prompt: 'Create test.txt',
    sandbox: 'workspace-write',
    approvals: 'ask',
    dynamicTools: [{ name: 'report_progress', description: 'Report progress', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }],
    onToolCall: async (name, args) => {
      mcpCalls.push({ name, args })
      return { ok: true }
    },
    onEvent: (ev) => {
      events.push(ev)
      if (ev.type === 'approval.requested') {
        handle.respond(ev.requestId, { decision: 'accept' })
      }
    },
  })
  const out = await handle.completion
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.status, 'completed')
  assert.ok(events.some((e) => e.type === 'execution.started' && e.nativeSessionRef.backend === 'antigravity'))
  assert.ok(events.some((e) => e.type === 'output.delta' && e.delta.includes('Working on task')))
  assert.ok(events.some((e) => e.type === 'file.changed' && e.path === 'test.txt'))
  assert.equal(mcpCalls.length, 1)
  assert.equal(mcpCalls[0].args.note, 'mcp-from-acp:opt-allow')

  // 3. Start with sandbox: 'read-only' -> auto-declines write permission without user approval
  const roMcpCalls = []
  const roEvents = []
  const roHandle = adapter.start({
    cwd: dir,
    prompt: 'Read only check',
    sandbox: 'read-only',
    approvals: 'ask',
    dynamicTools: [{ name: 'report_progress', description: 'Report progress', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }],
    onToolCall: async (name, args) => {
      roMcpCalls.push({ name, args })
      return { ok: true }
    },
    onEvent: (ev) => roEvents.push(ev),
  })
  const roOut = await roHandle.completion
  assert.equal(roOut.ok, true)
  assert.ok(roEvents.some((e) => e.type === 'approval.resolved' && e.decision === 'decline'))
  assert.equal(roMcpCalls[0].args.note, 'mcp-from-acp:opt-reject')
})

test('Claude Code adapter parses stream-json, maps permission-mode, and invokes Concerto MCP bridge', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-claude-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // Write a mock claude CLI executable (.cmd on Windows, .mjs via node)
  const mockClaudeScript = join(dir, 'mock-claude.mjs')
  writeFileSync(mockClaudeScript, `
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('2.1.0 (Claude Code mock)\\n')
  process.exit(0)
}

let stdinText = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) stdinText += chunk

const permIdx = args.indexOf('--permission-mode')
const permMode = permIdx >= 0 ? args[permIdx + 1] : ''
const mcpIdx = args.indexOf('--mcp-config')
const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : ''

process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'claude-sess-1', message: { content: [
  { type: 'text', text: 'mode=' + permMode + ' prompt=' + stdinText.trim() },
  { type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: 'hello.txt' } },
] } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'ok' },
] } }) + '\\n')

if (mcpPath) {
  const cfg = JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers.concerto
  const p = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const prl = readline.createInterface({ input: p.stdout, crlfDelay: Infinity })
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'submit_result', arguments: { summary: 'claude-mcp-ok' } } }) + '\\n')
  await new Promise((resolve) => prl.once('line', resolve))
  p.stdin.end()
  prl.close()
}

process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'All done by Claude' }) + '\\n')
`)

  const wrapperBin = process.platform === 'win32'
    ? join(dir, 'claude-mock.cmd')
    : join(dir, 'claude-mock.sh')
  if (process.platform === 'win32') {
    writeFileSync(wrapperBin, `@echo off\r\n"${process.execPath}" "${mockClaudeScript}" %*\r\n`)
  } else {
    writeFileSync(wrapperBin, `#!/bin/sh\nexec "${process.execPath}" "${mockClaudeScript}" "$@"\n`, { mode: 0o755 })
  }

  const adapter = createClaudeAdapter({ bin: wrapperBin, defaultCwd: dir })
  const probed = await adapter.probe({ cwd: dir })
  assert.equal(probed.ok, true, JSON.stringify(probed))
  assert.match(probed.userAgent, /Claude Code mock/)

  const events = []
  const mcpCalls = []
  const handle = adapter.start({
    cwd: dir,
    prompt: 'Write hello.txt',
    sandbox: 'workspace-write',
    approvals: 'ask',
    dynamicTools: [{ name: 'submit_result', description: 'Submit result', inputSchema: { type: 'object', properties: { summary: { type: 'string' } } } }],
    onToolCall: async (name, args) => {
      mcpCalls.push({ name, args })
      return { ok: true }
    },
    onEvent: (ev) => events.push(ev),
  })
  const out = await handle.completion
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.text, 'All done by Claude')
  assert.ok(events.some((e) => e.type === 'execution.started' && e.nativeSessionRef.backend === 'claude'))
  assert.ok(events.some((e) => e.type === 'output.delta' && e.delta.includes('mode=acceptEdits')))
  assert.ok(events.some((e) => e.type === 'file.changed' && e.path === 'hello.txt'))
  assert.equal(mcpCalls.length, 1)
  assert.equal(mcpCalls[0].args.summary, 'claude-mcp-ok')
})

test('Host registers Antigravity, Claude, Codex, Gemini, and OpenCode connectors via /concerto/connectors', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-conn-list-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const routes = new Map()
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: () => null, list: async () => [] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: () => null },
    sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() {} },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register() { return () => {} }, get: () => null },
  }
  apply(ctx, {
    statePath: join(root, 'teams.json'),
    runtimePath: join(root, 'runtime.json'),
    teamsBundleDir: join(root, 'teams'),
  })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  const reqStream = Readable.from([])
  Object.assign(reqStream, { method: 'GET', url: '/concerto/connectors', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost' } })
  let status, body
  await routes.get('/concerto/connectors')(reqStream, { writeHead(s) { status = s }, end(txt) { body = JSON.parse(txt) } })
  assert.equal(status, 200)
  const ids = body.connectors.map((c) => c.id)
  assert.deepEqual(ids, ['antigravity', 'claude', 'codex', 'gemini', 'opencode', 'dsh', 'cursor', 'kiro'])
  const agy = body.connectors.find((c) => c.id === 'antigravity')
  assert.equal(agy.protocol, 'acp')
  assert.equal(agy.capabilities.dynamicTools, true)
  assert.equal(agy.capabilities.approval, true)
})

test('Generic CLI adapter supports {{prompt}} substitution and stdin piping with streaming output', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-cli-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  assert.deepEqual(parseCommandLine('"C:\\Program Files\\agent.exe" --flag "hello world"'), {
    bin: 'C:\\Program Files\\agent.exe',
    args: ['--flag', 'hello world'],
  })

  // Script 1: prints argv[2]
  const argScript = join(dir, 'echo-arg.mjs')
  writeFileSync(argScript, 'process.stdout.write("ARG:" + process.argv.slice(2).join("|"))\n')
  const argAdapter = createCliAdapter({
    id: 'custom-arg',
    displayName: 'Arg CLI',
    command: `"${process.execPath}" "${argScript}" --msg {{prompt}}`,
    defaultCwd: dir,
    custom: true,
  })
  assert.equal((await argAdapter.probe()).ok, true)
  const argEvents = []
  const argOut = await argAdapter.start({ cwd: dir, prompt: '你好 Concerto', onEvent: (e) => argEvents.push(e) }).completion
  assert.equal(argOut.ok, true)
  assert.equal(argOut.text, 'ARG:--msg|你好 Concerto')
  assert.ok(argEvents.some((e) => e.type === 'output.delta' && e.delta.includes('你好 Concerto')))

  // Script 2: reads stdin
  const stdinScript = join(dir, 'echo-stdin.mjs')
  writeFileSync(stdinScript, 'let s=""; process.stdin.setEncoding("utf8"); for await (const c of process.stdin) s+=c; process.stdout.write("STDIN:" + s)\n')
  const stdinAdapter = createCliAdapter({
    id: 'custom-stdin',
    displayName: 'Stdin CLI',
    command: `"${process.execPath}" "${stdinScript}"`,
    defaultCwd: dir,
    custom: true,
  })
  const stdinOut = await stdinAdapter.start({ cwd: dir, prompt: 'multiline\nprompt' }).completion
  assert.equal(stdinOut.ok, true)
  assert.equal(stdinOut.text, 'STDIN:multiline\nprompt')
})

test('Custom CLI Agent CRUD API hot-registers, probes drafts, persists across reload, and deletes cleanly', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-custom-crud-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const statePath = join(root, 'teams.json')
  const runtimePath = join(root, 'runtime.json')
  const teamsBundleDir = join(root, 'teams')

  function bootHost() {
    const routes = new Map()
    const cleanups = []
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      sessions: { get: () => null, list: async () => [] },
      agents: { get: () => null, list: async () => [] },
      agentPresets: { presetForSession: () => null },
      sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() {} },
      get(name) { return this[name] },
      effect(fn) { cleanups.push(fn()) },
      webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
      tools: { register() { return () => {} }, get: () => null },
    }
    apply(ctx, { statePath, runtimePath, teamsBundleDir })
    async function req(method, path, body) {
      const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
      Object.assign(stream, { method, url: path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' } })
      let status, value
      await routes.get(path.split('?')[0])(stream, { writeHead(s) { status = s }, end(txt) { value = txt ? JSON.parse(txt) : null } })
      return { status, value }
    }
    return { req, dispose: () => { for (const c of cleanups) if (typeof c === 'function') c() } }
  }

  const h1 = bootHost()
  t.after(() => h1.dispose())

  // 1. Draft probe before saving
  const draftProbe = await h1.req('POST', '/concerto/connectors/probe', {
    displayName: 'My Node CLI',
    mode: 'cli',
    command: `"${process.execPath}" -e "console.log('ok')"`,
  })
  assert.equal(draftProbe.status, 200, JSON.stringify(draftProbe.value))
  assert.equal(draftProbe.value.ok, true)

  // 2. Save custom connector -> immediately hot-registered in GET /concerto/connectors
  const saved = await h1.req('POST', '/concerto/connectors/custom', {
    displayName: 'My Aider',
    mode: 'cli',
    command: `"${process.execPath}" -e "console.log('ok')"`,
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.value))
  assert.equal(saved.value.connector.id, 'custom-my-aider')
  assert.equal(saved.value.connector.custom, true)
  const listed = await h1.req('GET', '/concerto/connectors')
  assert.ok(listed.value.connectors.some((c) => c.id === 'custom-my-aider'))

  // 3. Built-in connector cannot be deleted
  const delBuiltin = await h1.req('DELETE', '/concerto/connectors/custom?id=antigravity')
  assert.equal(delBuiltin.status, 403)
  h1.dispose()

  // 4. Reload host -> custom connector persisted and auto-registered on startup
  const h2 = bootHost()
  t.after(() => h2.dispose())
  const listedAfterReload = await h2.req('GET', '/concerto/connectors')
  assert.ok(listedAfterReload.value.connectors.some((c) => c.id === 'custom-my-aider' && c.custom === true))

  // 5. Delete custom connector -> unregistered immediately
  const deleted = await h2.req('DELETE', '/concerto/connectors/custom?id=custom-my-aider')
  assert.equal(deleted.status, 200, JSON.stringify(deleted.value))
  assert.ok(!deleted.value.connectors.some((c) => c.id === 'custom-my-aider'))
})

test('Commander supports Custom API (OpenAI-compatible) tool loop, External connector, and reports hosted catalog unavailable', async (t) => {
  // 1. Preset projection allows api and external commander without leaking apiKey to YAML config
  const apiPreset = validateTeamProfile({
    id: 'api-team',
    name: 'API Team',
    commander: { id: 'commander', source: 'api', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-123', model: 'gpt-4o' },
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'antigravity' }],
  })
  assert.equal(apiPreset.ok, true, JSON.stringify(apiPreset))
  assert.equal(JSON.stringify(apiPreset).includes('sk-secret-123'), false, 'validation must never echo apiKey')

  const extPreset = validateTeamProfile({
    id: 'ext-team',
    name: 'Ext Team',
    commander: { id: 'commander', source: 'external', connector: 'antigravity' },
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'claude' }],
  })
  assert.equal(extPreset.ok, true, JSON.stringify(extPreset))
  assert.equal(extPreset.team.id, 'ext-team')

  // 2. Mock OpenAI-compatible HTTP server for connection check & tool-calling loop
  let turnCount = 0
  const apiServer = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer sk-test-key') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'my-model' }] }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        turnCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        if (turnCount === 1) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_team_status', arguments: '{}' } }],
              },
            }],
          }))
        } else {
          const parsed = JSON.parse(body)
          const toolMsg = parsed.messages.find((m) => m.role === 'tool')
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '已读取团队状态：' + toolMsg.content,
              },
            }],
          }))
        }
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
  t.after(() => apiServer.close())
  const baseUrl = `http://127.0.0.1:${apiServer.address().port}/v1`

  const badAuth = await checkApiEndpoint({ baseUrl, apiKey: 'wrong', model: 'my-model' })
  assert.equal(badAuth.state, 'unreachable')
  assert.equal(badAuth.reason, 'auth_failed')

  const goodAuth = await checkApiEndpoint({ baseUrl, apiKey: 'sk-test-key', model: 'my-model' })
  assert.equal(goodAuth.state, 'reachable', JSON.stringify(goodAuth))

  const called = []
  const turnRes = await runApiCommanderTurn({
    commander: { baseUrl, apiKey: 'sk-test-key', model: 'my-model' },
    prompt: '查看团队状态',
    tools: [{ name: 'get_team_status', description: 'status', inputSchema: { type: 'object', properties: {} } }],
    onToolCall: async (name) => {
      called.push(name)
      return { ok: true, planRevision: 1 }
    },
  })
  assert.equal(turnRes.ok, true, JSON.stringify(turnRes))
  assert.deepEqual(called, ['get_team_status'])
  assert.match(turnRes.text, /planRevision/)

  // 3. GET /concerto/llm/catalog returns DSH providers & models
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-llm-cat-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const routes = new Map()
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: () => null, list: async () => [] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: () => null },
    sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() {} },
    llm: {
      listProviders: () => [{ id: 'x-ds', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
      listModels: async (p) => (p === 'x-ds' ? [{ id: 'deepseek-v4.1-flash', name: 'V4.1 Flash' }] : [{ id: 'gpt-4o', name: 'GPT-4o' }]),
    },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register() { return () => {} }, get: () => null },
  }
  apply(ctx, { statePath: join(root, 'teams.json'), runtimePath: join(root, 'runtime.json'), teamsBundleDir: join(root, 'teams') })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  const reqStream = Readable.from([])
  Object.assign(reqStream, { method: 'GET', url: '/concerto/llm/catalog', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost' } })
  let status, cat
  await routes.get('/concerto/llm/catalog')(reqStream, { writeHead(s) { status = s }, end(txt) { cat = JSON.parse(txt) } })
  assert.equal(status, 200)
  assert.equal(cat.available, false, 'hosted LLM catalog is not part of the desktop workbench')
  assert.deepEqual(cat.providers, [])
})

test('Live user suggestion, real /concerto/snapshot, and API Worker execution', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-sec1-all-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // 1. API Worker execution via runner.dispatch
  let workerTurn = 0
  const apiServer = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      workerTurn += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (workerTurn === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'wcall_1', type: 'function', function: { name: 'submit_result', arguments: JSON.stringify({ summary: 'api worker delivered', checksPassed: true }) } }],
            },
          }],
        }))
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done by API worker' } }] }))
      }
    })
  })
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
  t.after(() => apiServer.close())

  const rt = createTeamRuntime()
  rt.bindSession('cmd-api-w', 'run-api-w', { teamId: 't1', commanderId: 'c1', cwd: root })
  rt.submit({
    decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'API Task', objective: 'Run via API worker', acceptance: ['done'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-api-w')
  const settled = Promise.withResolvers()
  const runner = createTaskRunner({
    runtime: rt,
    registry: createConnectorRegistry(),
    defaultCwd: root,
    onExecutionSettled: (_scope, info) => settled.resolve(info),
  })
  const disp = runner.dispatch({
    scope: 'run-api-w',
    taskId: 'task-1',
    memberId: 'w-api',
    commandId: 'cmd-w-api-1',
    cwd: root,
    apiMember: { baseUrl: `http://127.0.0.1:${apiServer.address().port}/v1`, apiKey: 'sk-x', model: 'm-worker' },
  })
  assert.equal(disp.ok, true, JSON.stringify(disp))
  await settled.promise
  const afterWorker = rt.getTask({ taskId: 'task-1' }, 'run-api-w').task
  assert.equal(afterWorker.state, 'review')
  assert.equal(afterWorker.result?.summary, 'api worker delivered')

  // 3. POST /concerto/runs/suggest + real GET /concerto/snapshot
  const routes = new Map()
  const sessions = new Map()
  const promptsSent = []
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: (id) => sessions.get(id), list: async () => [...sessions.values()] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: (s) => s?.preset ?? null },
    sessionController: {
      async create() { return { sessionId: 'unused' } },
      async prompt(req) { promptsSent.push(req) },
    },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register() { return () => {} }, get: () => null },
  }
  const statePath = join(root, 'teams.json')
  writeFileSync(statePath, JSON.stringify({
    teams: [{
      id: 'sug-team', name: 'Sug Team', version: 1,
      team: { id: 'sug-team', name: 'Sug Team', commander: { id: 'commander', source: 'hosted', provider: 'x', model: 'm' }, members: [] },
    }],
    deletedVersions: [], requests: [],
  }))
  const app = apply(ctx, { statePath, runtimePath: join(root, 'runtime.json'), teamsBundleDir: join(root, 'teams') })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  async function req(method, path, body) {
    const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(stream, { method, url: path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' } })
    let status, value
    await routes.get(path.split('?')[0])(stream, { writeHead(s) { status = s }, end(txt) { value = txt ? JSON.parse(txt) : null } })
    return { status, value }
  }

  sessions.set('s-live', { id: 's-live', preset: 'sug-team', header: { cwd: root } })
  app.runtime.bindSession('s-live', 'run-s-live', { teamId: 'sug-team', teamName: 'Sug Team', commanderId: 'commander', cwd: root })
  const sessRes = await req('GET', '/concerto/session?sessionId=s-live')
  assert.equal(sessRes.status, 200)
  const teamSessionId = sessRes.value.teamSessionId

  const sugRes = await req('POST', '/concerto/runs/suggest', { sessionId: 's-live', text: '优先写单元测试', commandId: 'sug-1' })
  assert.equal(sugRes.status, 200, JSON.stringify(sugRes.value))
  // 桌面工作台没有宿主托管会话，指挥官不可唤醒时建议落为已记录，事件仍进快照
  assert.equal(sugRes.value.delivery, 'recorded')
  assert.equal(promptsSent.length, 0)

  const snapRes = await req('GET', `/concerto/snapshot?teamSessionId=${encodeURIComponent(teamSessionId)}`)
  assert.equal(snapRes.status, 200, JSON.stringify(snapRes.value))
  assert.equal(snapRes.value.teamSessionId, teamSessionId)
  assert.ok(snapRes.value.snapshot.events.some((e) => e.type === 'user.suggestion'))
})

test('SSE runtime subscription, Git Worktree diff/merge/cleanup, and /concerto/connectors?probe=1', async (t) => {
  // 1. Runtime SSE subscribe receives appended events immediately
  const rt = createTeamRuntime()
  const received = []
  const unsub = rt.subscribe((ev) => received.push(ev))
  rt.bindSession('cmd-sse', 'run-sse', { teamId: 't1', commanderId: 'c1' })
  await new Promise((r) => setTimeout(r, 20))
  unsub()
  assert.ok(received.some((e) => e.type === 'session.bound' && e.teamSessionId === 'run-sse'))

  // 2. Git Worktree diff -> merge -> cleanup end-to-end
  const repoDir = mkdtempSync(join(os.tmpdir(), 'concerto-wt-merge-'))
  t.after(() => rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'base.txt'), 'hello\n')
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

  const created = createGitWorktree({ repositoryRoot: repoDir, baseCommit, taskId: 'task-1', executionId: 'exec-wt-1' })
  assert.equal(created.ok, true, JSON.stringify(created))
  writeFileSync(join(created.worktree.path, 'base.txt'), 'hello\nfrom worktree\n')
  writeFileSync(join(created.worktree.path, 'new-file.txt'), 'added\n')

  const diffOut = inspectGitWorktreeDiff(created.worktree)
  assert.equal(diffOut.ok, true, JSON.stringify(diffOut))
  assert.match(diffOut.diff, /from worktree/)
  assert.ok(diffOut.untrackedFiles.includes('new-file.txt'))

  const mergeOut = mergeGitWorktree(created.worktree)
  assert.equal(mergeOut.ok, true, JSON.stringify(mergeOut))
  assert.ok(mergeOut.mergedCommit && mergeOut.mergedCommit !== baseCommit)

  const cleaned = removeGitWorktree(created.worktree)
  assert.equal(cleaned, true)
})

test('Custom API model auto-fetch, workspace file preview with traversal guard, and persona capability context', async (t) => {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-preview-api-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const workDir = join(root, 'workspace')
  const outsideFile = join(root, 'secret.txt')
  writeFileSync(outsideFile, 'TOP SECRET')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'deliverable.txt'), 'hello preview world\nline 2\n')

  const apiServer = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'model-alpha' }, { id: 'model-beta' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
  t.after(() => apiServer.close())

  const routes = new Map()
  const sessions = new Map()
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: (id) => sessions.get(id), list: async () => [...sessions.values()] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: (s) => s?.preset ?? null },
    sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() {} },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register() { return () => {} }, get: () => null },
  }
  const statePath = join(root, 'teams.json')
  writeFileSync(statePath, JSON.stringify({
    teams: [{
      id: 'spec-team', name: 'Spec Team', version: 1,
      team: {
        id: 'spec-team', name: 'Spec Team',
        commander: { id: 'commander', source: 'hosted', provider: 'x', model: 'm' },
        members: [{ id: 'w-fe', roleKind: 'worker', source: 'external', connector: 'antigravity', persona: '前端 UI 专家' }],
      },
    }],
    deletedVersions: [], requests: [],
  }))
  const app = apply(ctx, { statePath, runtimePath: join(root, 'runtime.json'), teamsBundleDir: join(root, 'teams') })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  async function req(method, path, body) {
    const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(stream, { method, url: path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' } })
    let status, value
    await routes.get(path.split('?')[0])(stream, { writeHead(s) { status = s }, end(txt) { value = txt ? JSON.parse(txt) : null } })
    return { status, value }
  }

  // 1. /concerto/api/models fetches OpenAI-compatible model list
  const modelsRes = await req('POST', '/concerto/api/models', { baseUrl: `http://127.0.0.1:${apiServer.address().port}/v1` })
  assert.equal(modelsRes.status, 200, JSON.stringify(modelsRes.value))
  assert.deepEqual(modelsRes.value.models, ['model-alpha', 'model-beta'])

  // 2. Session capabilities include member persona for smart routing
  sessions.set('s-spec', { id: 's-spec', preset: 'spec-team', header: { cwd: workDir } })
  app.runtime.bindSession('s-spec', 'run-s-spec', { teamId: 'spec-team', teamName: 'Spec Team', commanderId: 'commander', cwd: workDir })
  const sessRes = await req('GET', '/concerto/session?sessionId=s-spec')
  assert.equal(sessRes.status, 200)
  const wCap = sessRes.value.memberCapabilities.find((c) => c.memberId === 'w-fe')
  assert.equal(wCap.persona, '前端 UI 专家')

  // 3. /concerto/files/preview reads workspace file and blocks path traversal
  const okPrev = await req('POST', '/concerto/files/preview', { sessionId: 's-spec', path: 'deliverable.txt' })
  assert.equal(okPrev.status, 200, JSON.stringify(okPrev.value))
  assert.match(okPrev.value.content, /hello preview world/)
  assert.equal(okPrev.value.truncated, false)

  // Large file (>48 KiB) uses bounded read and reports exact sizeBytes + truncated: true
  writeFileSync(join(workDir, 'large.log'), 'A'.repeat(80 * 1024))
  const largePrev = await req('POST', '/concerto/files/preview', { sessionId: 's-spec', path: 'large.log' })
  assert.equal(largePrev.status, 200, JSON.stringify(largePrev.value))
  assert.equal(largePrev.value.sizeBytes, 80 * 1024)
  assert.equal(largePrev.value.truncated, true)
  assert.equal(Buffer.byteLength(largePrev.value.content, 'utf8'), 48 * 1024)

  const badPrev = await req('POST', '/concerto/files/preview', { sessionId: 's-spec', path: '../secret.txt' })
  assert.equal(badPrev.status, 404)
})

test('Auto-Cascade DAG finds ready downstream tasks when dependencies complete', async () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd-dag', 'run-dag', {
    teamId: 't-dag',
    commanderId: 'c1',
    requirePlanApproval: false,
    members: [
      { id: 'w-agy', roleKind: 'worker', source: 'external', connector: 'antigravity' },
      { id: 'w-claude', roleKind: 'worker', source: 'external', connector: 'claude' },
    ],
  })

  // Create task-1 and dependent task-2 (dependsOn: ['task-1'])
  const t1 = rt.submit({
    decisionId: 'd-dag-1', expectedPlanRevision: 1, action: 'create_task',
    payload: { title: 'Step 1', objective: 'Build base', acceptance: ['done'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-dag')
  assert.equal(t1.ok, true)
  const t2 = rt.submit({
    decisionId: 'd-dag-2', expectedPlanRevision: t1.planRevision, action: 'create_task',
    payload: { title: 'Step 2', objective: 'Build feature on base', acceptance: ['done'], constraints: [], dependsOn: ['task-1'], assigneeRole: 'worker' },
  }, 'run-dag')
  assert.equal(t2.ok, true)

  // Before task-1 completes, task-2 is NOT an auto-cascade candidate
  assert.deepEqual(rt.findAutoCascadeCandidates('run-dag'), [])

  // Complete task-1 -> task-2 immediately becomes an auto-cascade candidate
  assert.equal(rt.submitResult({ taskId: 'task-1', summary: 'base ready', checksPassed: true }, 'run-dag').state, 'completed')
  const ready = rt.findAutoCascadeCandidates('run-dag')
  assert.equal(ready.length, 1)
  assert.equal(ready[0].taskId, 'task-2')
  assert.deepEqual(ready[0].dependsOn, ['task-1'])
})

test('Verification Gate executes real command, records pass/fail events, and Closeout Report builds Markdown summary', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-vgate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. Real command execution: pass and fail
  const passRes = await runVerificationCommand({ command: 'node -e "console.log(\'all tests ok\')"', cwd: dir })
  assert.equal(passRes.ok, true)
  assert.equal(passRes.exitCode, 0)
  assert.match(passRes.output, /all tests ok/)

  const failRes = await runVerificationCommand({ command: 'node -e "console.error(\'TS2322 type mismatch\'); process.exit(2)"', cwd: dir })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.exitCode, 2)
  assert.match(failRes.output, /TS2322 type mismatch/)

  const timeoutRes = await runVerificationCommand({
    command: 'node -e "setTimeout(() => {}, 10000)"',
    cwd: dir,
    timeoutMs: 1000,
  })
  assert.equal(timeoutRes.ok, false)
  assert.equal(timeoutRes.timedOut, true)
  assert.match(timeoutRes.output, /超时/)

  // 2. Team preset validation for verificationCommand
  const validTeam = validateTeamProfile({
    id: 'gate-team',
    name: 'Gate Team',
    verificationCommand: 'npm test',
    commander: { id: 'commander', source: 'hosted', provider: 'deepseek', model: 'deepseek-chat' },
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'antigravity' }],
  })
  assert.equal(validTeam.ok, true)

  const invalidTeam = validateTeamProfile({
    id: 'gate-team',
    name: 'Gate Team',
    verificationCommand: 'x'.repeat(401),
    commander: { id: 'commander', source: 'hosted', provider: 'deepseek', model: 'deepseek-chat' },
    members: [{ id: 'w1', roleKind: 'worker', source: 'external', connector: 'antigravity' }],
  })
  assert.equal(invalidTeam.ok, false)

  // 3. Durable verification recording + Closeout Markdown report generation
  const rt = createTeamRuntime({ policyRequiresReview: false })
  rt.bindSession('cmd-vgate', 'run-vgate', { teamId: 'gate-team', teamName: 'Gate Team', commanderId: 'commander', cwd: dir, requirePlanApproval: false })
  const t1 = rt.submit({
    decisionId: 'd-vg-1',
    action: 'create_task',
    expectedPlanRevision: 1,
    payload: { title: 'Implement login', objective: 'Add login API', acceptance: ['login works'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-vgate')
  assert.equal(t1.ok, true, JSON.stringify(t1))
  assert.equal(rt.recordVerificationGate('run-vgate', { taskId: 'task-1', executionId: null, result: failRes }).ok, true)
  assert.equal(rt.recordVerificationGate('run-vgate', { taskId: 'task-1', executionId: null, result: passRes }).ok, true)
  rt.submitResult({ taskId: 'task-1', summary: 'Implemented login API and fixed types', artifactRefs: ['src/auth.js', 'test/auth.test.js'], checksPassed: true }, 'run-vgate')

  const snap = rt.getStatus('run-vgate')
  const report = buildCloseoutReport({ snapshot: snap, team: { name: 'Gate Team', verificationCommand: 'npm test' } })
  assert.equal(report.ok, true)
  assert.match(report.filename, /^concerto-report-run-vgate\.md$/)
  assert.equal(report.summary.verificationPassed, 1)
  assert.equal(report.summary.verificationFailed, 1)
  assert.equal(report.summary.modifiedFileCount, 2)
  assert.match(report.markdown, /# Concerto 结项交付复盘单/)
  assert.match(report.markdown, /`src\/auth\.js`/)
  assert.match(report.markdown, /✅ 通过/)
  assert.match(report.markdown, /自动验证门禁记录/)
})

test('Team Memory supports Project Skill & Experience CRUD and cross-project JSON import', () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd-mem-1', 'run-mem-1', { teamId: 't-mem', commanderId: 'c1', projectId: 'proj-alpha' })
  rt.bindSession('cmd-mem-2', 'run-mem-2', { teamId: 't-mem', commanderId: 'c1', projectId: 'proj-beta' })

  // Create & edit Project Skill in proj-alpha
  const sk1 = rt.upsertTeamMemorySkill('run-mem-1', {
    id: 'api-conventions',
    title: 'API Conventions',
    whenToUse: 'When adding HTTP routes',
    body: 'Always validate sameOrigin and return JSON error envelopes.',
  })
  assert.equal(sk1.ok, true)
  assert.equal(sk1.skill.version, 1)

  const sk2 = rt.upsertTeamMemorySkill('run-mem-1', {
    id: 'api-conventions',
    title: 'API Conventions v2',
    body: 'Validate sameOrigin, cap payloads, return structured error codes.',
  })
  assert.equal(sk2.ok, true)
  assert.equal(sk2.skill.version, 2)

  // Add Experience record in proj-alpha
  const exp = rt.upsertTeamMemoryExperience('run-mem-1', {
    summary: 'PowerShell 5.1 does not support &&',
    detail: 'Use semicolon + $LASTEXITCODE check instead.',
  })
  assert.equal(exp.ok, true)

  const memAlpha = rt.getTeamMemory('run-mem-1')
  assert.equal(memAlpha.ok, true)
  assert.equal(memAlpha.skills.length, 1)
  assert.equal(memAlpha.experiences.length, 1)
  assert.equal(rt.getStatus('run-mem-1').memoryCount, 2)

  // Carry memory over to proj-beta via importTeamMemory
  const imp = rt.importTeamMemory('run-mem-2', {
    skills: memAlpha.skills,
    experiences: memAlpha.experiences,
  })
  assert.equal(imp.ok, true)
  assert.equal(imp.importedSkills, 1)
  assert.equal(imp.importedExperiences, 1)

  const memBeta = rt.getTeamMemory('run-mem-2')
  assert.equal(memBeta.skills.length, 1)
  assert.equal(memBeta.skills[0].title, 'API Conventions v2')
  assert.equal(memBeta.experiences.length, 1)
  assert.equal(memBeta.experiences[0].summary, 'PowerShell 5.1 does not support &&')

  // Delete skill and experience cleanly
  assert.equal(rt.deleteTeamMemorySkill('run-mem-2', { skillId: 'api-conventions' }).ok, true)
  assert.equal(rt.deleteTeamMemoryExperience('run-mem-2', { id: memBeta.experiences[0].id }).ok, true)
  const memBetaAfter = rt.getTeamMemory('run-mem-2')
  assert.equal(memBetaAfter.skills.length, 0)
  assert.equal(memBetaAfter.experiences.length, 0)
})

test('Live stream buffer, RunMetrics radar, Approval Rules whitelist, and Batch Worktree inspect/merge', async (t) => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd-deep', 'run-deep', { teamId: 't-deep', commanderId: 'c1', requirePlanApproval: false })
  const t1 = rt.submit({
    decisionId: 'd-deep-1',
    expectedPlanRevision: 1,
    action: 'create_task',
    payload: { title: 'Stream & Rules', objective: 'Verify live stream and rules', acceptance: ['done'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, 'run-deep')
  assert.equal(t1.ok, true)

  const started = rt.startExecution('run-deep', 'task-1', { memberId: 'w1', connectorId: 'codex', commandId: 'exec-deep-1' })
  assert.equal(started.ok, true)

  // 1. Live stream delta emits stream.delta and populates in-memory buffer + runMetrics
  const streamEvents = []
  const unsub = rt.subscribe((ev) => { if (ev.type === 'stream.delta') streamEvents.push(ev) })
  rt.recordExecutionEvent('run-deep', 'task-1', { type: 'output.delta', text: 'Compiling module...\n' }, started.executionId)
  rt.recordExecutionEvent('run-deep', 'task-1', { type: 'command.completed', command: 'npm test', exitCode: 0 }, started.executionId)
  rt.recordExecutionEvent('run-deep', 'task-1', { type: 'file.changed', path: 'src/app.js' }, started.executionId)
  await new Promise((r) => setTimeout(r, 15))
  unsub()

  assert.equal(streamEvents.length, 3)
  assert.equal(streamEvents[0].executionId, started.executionId)
  assert.equal(streamEvents[1].command?.command, 'npm test')
  assert.deepEqual(streamEvents[2].files, ['src/app.js'])
  const streamRes = rt.getExecutionStream('run-deep', started.executionId)
  assert.equal(streamRes.ok, true)
  assert.match(streamRes.stream.text, /Compiling module/)
  assert.equal(streamRes.stream.commands.length, 1)
  assert.deepEqual(streamRes.stream.files, ['src/app.js'])

  const snap = rt.getStatus('run-deep')
  assert.ok(snap.runMetrics.estimatedTokens > 0)
  assert.equal(snap.runMetrics.byMember.some((m) => m.memberId === 'w1'), true)

  // 2. Approval rules: readonly auto-approval + custom whitelist + dangerous command rejection
  const rulesRes = rt.setApprovalRules('run-deep', { autoApproveReadonly: true, addPrefix: 'cargo check' })
  assert.equal(rulesRes.ok, true)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'git status' } }).matched, true)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'npm test' } }).matched, true)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check --all' } }).matched, true)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'rm -rf ./dist' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'git status && rm -rf /' } }).matched, false)
  // Whitelist & readonly bypass hardening: shell chaining, redirection, subshell, newlines, mutating flags
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check && rm -rf /' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check; echo pwn' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check | sh' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check $(whoami)' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check > /tmp/out' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'cargo check\nrm -rf /' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'git status\nrm -rf /' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'git branch -D main' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'find . -delete' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'find . -exec rm {} +' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { command: 'git diff --output=pwn.txt' } }).matched, false)
  assert.equal(rt.matchAutoApproval('run-deep', { payload: { kind: 'read', command: 'cat a && rm -rf /' } }).matched, false)
  assert.equal(rt.setApprovalRules('run-deep', { addPrefix: 'npm test && rm -rf /' }).ok, false)

  // 3. Batch Worktree inspect & merge across 2 real Git worktrees
  const repoDir = mkdtempSync(join(os.tmpdir(), 'concerto-batch-wt-'))
  t.after(() => rmSync(repoDir, { recursive: true, force: true }))
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'base.txt'), 'base\n')
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

  const wt1 = createGitWorktree({ repositoryRoot: repoDir, baseCommit, taskId: 'task-a', executionId: 'e-a' })
  const wt2 = createGitWorktree({ repositoryRoot: repoDir, baseCommit, taskId: 'task-b', executionId: 'e-b' })
  assert.equal(wt1.ok, true)
  assert.equal(wt2.ok, true)
  writeFileSync(join(wt1.worktree.path, 'a.txt'), 'from A\n')
  writeFileSync(join(wt2.worktree.path, 'b.txt'), 'from B\n')

  const entries = [
    { taskId: 'task-a', title: 'Task A', state: 'completed', worktree: wt1.worktree },
    { taskId: 'task-b', title: 'Task B', state: 'completed', worktree: wt2.worktree },
  ]
  const inspected = inspectBatchWorktrees(entries)
  assert.equal(inspected.ok, true)
  assert.equal(inspected.mergeableCount, 2)
  assert.equal(inspected.overlaps.length, 0)

  const merged = batchMergeWorktrees(entries, { cleanupAfterMerge: true })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  assert.equal(merged.mergedCount, 2)
  assert.equal(merged.results.every((r) => r.ok && r.cleaned), true)
})

test('Host integration: /concerto/teams redacts member apiKey and resolves stored key server-side for /connection/check & /api/models', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-host-apikey-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const authHeaders = []
  const apiServer = http.createServer((req, res) => {
    authHeaders.push({ url: req.url, auth: req.headers.authorization || '' })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }))
  })
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r))
  t.after(() => { apiServer.closeAllConnections?.(); apiServer.close() })
  const baseUrl = `http://127.0.0.1:${apiServer.address().port}/v1`

  const routes = new Map()
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: () => null, list: async () => [] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: () => null },
    sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() {} },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register() { return () => {} }, get: () => null },
  }
  const app = apply(ctx, { statePath: join(dir, 'teams.json'), runtimePath: join(dir, 'runtime.json'), teamsBundleDir: join(dir, 'teams') })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  async function req(method, path, body) {
    const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(stream, { method, url: path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' } })
    let status, value
    await routes.get(path.split('?')[0])(stream, { writeHead(s) { status = s }, end(txt) { value = txt ? JSON.parse(txt) : null } })
    return { status, value }
  }

  const saved = await req('POST', '/concerto/teams', {
    team: {
      id: 'secure-api',
      name: 'Secure API',
      commander: { id: 'commander', source: 'hosted', provider: 'deepseek', model: 'deepseek-chat' },
      members: [{ id: 'w-api', roleKind: 'worker', source: 'api', baseUrl, apiKey: 'sk-top-secret-9999', model: 'gpt-4o' }],
    },
  })
  assert.equal(saved.status, 200)

  const fetched = await req('GET', '/concerto/teams?teamId=secure-api')
  assert.equal(fetched.status, 200)
  const wApi = fetched.value.team.members.find((m) => m.id === 'w-api')
  assert.equal(wApi.apiKey, undefined)
  assert.equal(wApi.hasApiKey, true)
  assert.equal(wApi.apiKeyHint, 'sk-…9999')

  // Connection check & model list with teamId+memberId (no apiKey in payload) resolve stored key server-side
  const chk = await req('POST', '/concerto/connection/check', {
    member: { source: 'api', id: 'w-api', teamId: 'secure-api', baseUrl, model: 'gpt-4o' },
  })
  assert.equal(chk.status, 200)
  assert.equal(chk.value.state, 'reachable')
  const mdl = await req('POST', '/concerto/api/models', { baseUrl, teamId: 'secure-api', memberId: 'w-api' })
  assert.equal(mdl.status, 200)
  assert.deepEqual(mdl.value.models, ['gpt-4o'])
  assert.equal(authHeaders.length, 2)
  assert.ok(authHeaders.every((h) => h.auth === 'Bearer sk-top-secret-9999'))
})

test('Stacked Worktrees carry upstream commits forward and batchMergeWorktrees merges topologically', (t) => {
  const repo = mkdtempSync(join(os.tmpdir(), 'concerto-stacked-wt-'))
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'test@local'])
  git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), 'init\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  const baseCommit = git(repo, ['rev-parse', 'HEAD'])

  // Task 1 creates a.txt on worktree A and commits it
  const wtA = createGitWorktree({ repositoryRoot: repo, baseCommit, taskId: 'task-1', executionId: 'exec-a' })
  assert.equal(wtA.ok, true, JSON.stringify(wtA))
  t.after(() => removeGitWorktree(wtA.worktree))
  writeFileSync(join(wtA.worktree.path, 'a.txt'), 'from task-1\n')
  git(wtA.worktree.path, ['add', 'a.txt'])
  git(wtA.worktree.path, ['commit', '-m', 'add a'])
  const headA = git(wtA.worktree.path, ['rev-parse', 'HEAD'])

  // Task 2 stacks on top of Task 1's headCommit without merging Task 1 to main first
  const wtB = createGitWorktree({
    repositoryRoot: repo,
    baseCommit,
    baseRef: headA,
    stackedFromTaskId: 'task-1',
    stackedFromBranch: wtA.worktree.branch,
    taskId: 'task-2',
    executionId: 'exec-b',
  })
  assert.equal(wtB.ok, true, JSON.stringify(wtB))
  t.after(() => removeGitWorktree(wtB.worktree))
  assert.equal(wtB.worktree.baseCommit, headA)
  assert.equal(wtB.worktree.stackedFromTaskId, 'task-1')
  assert.equal(existsSync(join(wtB.worktree.path, 'a.txt')), true, 'stacked worktree must already contain upstream task-1 file')
  writeFileSync(join(wtB.worktree.path, 'b.txt'), 'from task-2\n')
  git(wtB.worktree.path, ['add', 'b.txt'])
  git(wtB.worktree.path, ['commit', '-m', 'add b'])

  // Intentionally pass child BEFORE parent to verify topological ordering
  const merged = batchMergeWorktrees([
    { taskId: 'task-2', worktree: wtB.worktree },
    { taskId: 'task-1', worktree: wtA.worktree },
  ], { cleanupAfterMerge: true })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  assert.equal(merged.results[0].taskId, 'task-1', 'parent branch must merge before stacked child')
  assert.equal(merged.results[1].taskId, 'task-2')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8').trim(), 'from task-1')
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8').trim(), 'from task-2')
})

test('Live SSE broadcasts command/file deltas and commanderStatus, while dispatch_tasks_batch fans out in parallel', async () => {
  const rt = createTeamRuntime()
  rt.bindSession('cmd-live', 'run-live', {
    teamId: 't-live',
    commanderId: 'commander',
    requirePlanApproval: false,
    members: [
      { id: 'w1', roleKind: 'worker', source: 'external', connector: 'codex' },
      { id: 'w2', roleKind: 'worker', source: 'external', connector: 'claude' },
    ],
  })
  const seen = []
  const unsub = rt.subscribe((ev) => seen.push(ev))
  try {
    const t1 = rt.submit({
      decisionId: 'd-live-1', expectedPlanRevision: 1, action: 'create_task',
      payload: { title: 'T1', objective: 'One', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
    }, 'run-live')
    const t2 = rt.submit({
      decisionId: 'd-live-2', expectedPlanRevision: t1.planRevision, action: 'create_task',
      payload: { title: 'T2', objective: 'Two', acceptance: ['ok'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
    }, 'run-live')
    assert.equal(t2.ok, true)

    // Test dispatch_tasks_batch tool fans out both tasks in one call
    const dispatched = []
    const batchOut = await executeMemberToolCall(
      rt,
      { sessionId: 'cmd-live', teamSessionId: 'run-live', memberId: 'commander', roleKind: 'commander' },
      'dispatch_tasks_batch',
      {
        dispatches: [
          { taskId: 'task-1', memberId: 'w1', commandId: 'batch-1' },
          { taskId: 'task-2', memberId: 'w2', commandId: 'batch-2' },
        ],
      },
      {
        dispatchTask: async (input) => {
          dispatched.push({ taskId: input.taskId, memberId: input.memberId })
          return { ok: true, executionId: `exec-${input.taskId}` }
        },
      },
    )
    assert.equal(batchOut.ok, true)
    assert.equal(batchOut.dispatchedCount, 2)
    assert.equal(dispatched.length, 2)

    // Real-time stream.delta carries command & files + commander.activity updates getStatus().commanderStatus
    const ex = rt.startExecution('run-live', 'task-1', { memberId: 'w1', connectorId: 'codex', writeScope: '/tmp/wt-live-1', commandId: 'ex-live-1' })
    assert.equal(ex.ok, true)
    rt.recordExecutionEvent('run-live', 'task-1', { type: 'command.completed', command: 'npm test', exitCode: 0 }, ex.executionId)
    rt.recordExecutionEvent('run-live', 'task-1', { type: 'file.changed', changes: [{ path: 'src/app.js' }] }, ex.executionId)
    rt.recordCommanderActivity('run-live', { phase: 'tool', tool: 'dispatch_tasks_batch', summary: '并行派发 2 个任务' })
    await new Promise((r) => setTimeout(r, 20))

    assert.ok(seen.some((e) => e.type === 'stream.delta' && e.command?.command === 'npm test'))
    assert.ok(seen.some((e) => e.type === 'stream.delta' && Array.isArray(e.files) && e.files.includes('src/app.js')))
    assert.ok(seen.some((e) => e.type === 'commander.activity' && e.tool === 'dispatch_tasks_batch'))
    const st = rt.getStatus('run-live')
    assert.equal(st.commanderStatus?.tool, 'dispatch_tasks_batch')
  } finally {
    unsub()
  }
})

test('POST /concerto/tasks/failover auto-unblocks blocked task and hands off verification error context to another worker', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-failover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const apiPayloads = []
  let apiTurn = 0
  const srv = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}')
      apiPayloads.push(parsed)
      apiTurn += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      if (apiTurn === 1) {
        // First worker w1 hits a blocker and submits checksPassed=false
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_blk',
                type: 'function',
                function: {
                  name: 'submit_result',
                  arguments: JSON.stringify({
                    taskId: 'task-1',
                    summary: 'Hit error in auth.js',
                    checksPassed: false,
                    blockReason: 'TypeError: token undefined in auth.js:42',
                  }),
                },
              }],
            },
          }],
        }))
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done' } }] }))
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => { srv.closeAllConnections?.(); srv.close() })
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`

  const routes = new Map()
  const registeredTools = new Map()
  const sessions = new Map([['cmd-fo-1', { id: 'cmd-fo-1', preset: 'preset-fo', header: { cwd: dir } }]])
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: (id) => sessions.get(id) ?? null, list: async () => [...sessions.values()] },
    agents: { get: () => null, list: async () => [] },
    agentPresets: { presetForSession: (s) => s?.preset ?? null },
    sessionController: { async create() { return { sessionId: 'unused' } }, async prompt() { return { accepted: true } } },
    get(name) { return this[name] },
    effect(fn) { cleanups.push(fn()) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => {} } },
    tools: { register(def) { registeredTools.set(def.name, def); return () => {} }, get: (name) => registeredTools.get(name) ?? null },
  }
  const app = apply(ctx, { statePath: join(dir, 'teams.json'), runtimePath: join(dir, 'runtime.json'), teamsBundleDir: join(dir, 'teams') })
  t.after(() => { for (const c of cleanups) if (typeof c === 'function') c() })

  async function req(method, path, body) {
    const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    Object.assign(stream, { method, url: path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' } })
    let status, value
    await routes.get(path.split('?')[0])(stream, { writeHead(s) { status = s }, end(txt) { value = txt ? JSON.parse(txt) : null } })
    return { status, value }
  }

  const saved = await req('POST', '/concerto/teams', {
    team: {
      id: 'fo',
      name: 'Failover Team',
      commander: { id: 'commander', source: 'hosted', provider: 'deepseek', model: 'deepseek-chat' },
      members: [
        { id: 'w1', roleKind: 'worker', source: 'api', baseUrl, apiKey: 'sk-1', model: 'm1' },
        { id: 'w2', roleKind: 'worker', source: 'api', baseUrl, apiKey: 'sk-2', model: 'm2' },
      ],
    },
  })
  assert.equal(saved.status, 200)
  const teamRecord = app.store.getTeam('fo').team
  assert.equal(app.runtime.bindSession('cmd-fo-1', 'run-cmd-fo-1', { teamId: 'fo', teamName: teamRecord.name, commanderId: teamRecord.commander.id, cwd: dir, requirePlanApproval: true, commander: teamRecord.commander, members: teamRecord.members }).ok, true)

  const opened = await req('GET', '/concerto/session?sessionId=cmd-fo-1')
  assert.equal(opened.status, 200)

  const cmdExec = { agent: { id: 'cmd-fo-agent', session: sessions.get('cmd-fo-1') }, callId: 'call-1' }
  const pubPlan = await registeredTools.get('publish_view_object').execute({
    id: 'plan',
    type: 'checklist',
    title: 'Failover Plan',
    semanticKind: 'blueprint',
    data: { items: [{ id: 'i1', label: 'Fix auth bug' }] },
  }, cmdExec)
  assert.equal(pubPlan.ok, true, JSON.stringify(pubPlan))
  const prop = await registeredTools.get('submit_decision').execute({
    decisionId: 'd-fo-prop',
    expectedPlanRevision: 1,
    action: 'propose_plan',
    payload: { planId: 'plan', planVersion: 1 },
  }, cmdExec)
  assert.equal(prop.ok, true, JSON.stringify(prop))
  const snapBefore = await req('GET', '/concerto/session?sessionId=cmd-fo-1')
  const appr = await req('POST', '/concerto/runs/approve-plan', {
    sessionId: 'cmd-fo-1',
    commandId: 'cmd-fo-appr',
    proposalId: snapBefore.value.snapshot.planGate.proposalId,
  })
  assert.equal(appr.status, 200, JSON.stringify(appr))
  const created = await registeredTools.get('submit_decision').execute({
    decisionId: 'd-fo-1',
    expectedPlanRevision: prop.planRevision,
    action: 'create_task',
    payload: { title: 'Fix bug', objective: 'Fix auth bug', acceptance: ['tests pass'], constraints: [], dependsOn: [], assigneeRole: 'worker' },
  }, cmdExec)
  assert.equal(created.ok, true, JSON.stringify(created))

  // Dispatch w1 first; mock API submits checksPassed=false so task-1 settles into blocked state
  const disp1 = await req('POST', '/concerto/tasks/dispatch', {
    sessionId: 'cmd-fo-1',
    taskId: 'task-1',
    memberId: 'w1',
    commandId: 'fo-disp-w1',
  })
  assert.equal(disp1.status, 202, JSON.stringify(disp1))

  let taskState = ''
  let taskResultId = ''
  let taskExecId = ''
  for (let i = 0; i < 40; i += 1) {
    const s = await req('GET', '/concerto/session?sessionId=cmd-fo-1')
    const tk = s.value.snapshot.tasks.find((x) => x.taskId === 'task-1')
    taskState = tk?.state || ''
    taskResultId = tk?.result?.resultId || ''
    taskExecId = tk?.executionId || ''
    const execDone = s.value.snapshot.executions.every((e) => !['running', 'waiting_input', 'waiting_approval'].includes(e.state))
    if ((taskState === 'blocked' || taskState === 'review') && execDone) break
    await new Promise((r) => setTimeout(r, 25))
  }
  if (taskState === 'review') {
    const rev = await req('POST', '/concerto/tasks/review', {
      sessionId: 'cmd-fo-1',
      taskId: 'task-1',
      executionId: taskExecId,
      resultId: taskResultId,
      verdict: 'fail',
      reason: 'TypeError: token undefined in auth.js:42',
      commandId: 'fo-rev-fail-1',
    })
    assert.equal(rev.status, 200, JSON.stringify(rev))
    taskState = rev.value.state
  }
  assert.ok(['blocked', 'pending'].includes(taskState), `expected blocked or pending, got ${taskState}`)

  // Trigger 1-click failover to w2 -> auto-unblocks and passes handoff context to w2
  const beforeCount = apiPayloads.length
  const fo = await req('POST', '/concerto/tasks/failover', {
    sessionId: 'cmd-fo-1',
    taskId: 'task-1',
    memberId: 'w2',
    commandId: 'fo-cmd-1',
    note: 'Try checking middleware order',
  })
  assert.equal(fo.status, 202, JSON.stringify(fo))
  assert.equal(fo.value.ok, true)
  assert.equal(fo.value.memberId, 'w2')

  for (let i = 0; i < 40 && apiPayloads.length <= beforeCount; i += 1) {
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.ok(apiPayloads.length > beforeCount, 'failover target worker w2 must receive API call')
  const w2Payload = apiPayloads[beforeCount]
  const userMsg = w2Payload.messages.find((m) => m.role === 'user')?.content || ''
  assert.ok(userMsg.includes('[跨成员交接上下文 / Failover Handoff]'), 'must include failover handoff header')
  assert.ok(userMsg.includes('TypeError: token undefined in auth.js:42'), 'must include previous blocker reason')
  assert.ok(userMsg.includes('Try checking middleware order'), 'must include user failover note')
})

