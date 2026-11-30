/**
 * 第七步验收：Codex 项目会话 → 豆包桌面 Agent Mode 的编码交付。
 *
 * 这个夹具刻意把“真实运行的部分”和“模拟的运行部分”分开：
 * - 真实 HTTP 桌面服务、真实成员 MCP 代理子进程、真实 Git Worktree、真实文件写入与
 *   node:test 测试命令；
 * - Codex app-server 与豆包应用界面用协议夹具代替，不声称是真实豆包点击证据。
 *
 * 断言重点：
 * taskId / executionId / memberId 必须指向同一个受管执行；领取回执必须带 Worktree；
 * 交卷文件必须能从该 Worktree 解析；MCP 交卷后 Execution 必须结束；审查必须是独立 Reviewer。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { checkStaleSubmissions } from '../packages/concerto-core/desktop/trigger_engine.mjs'
import { taskDisplayState } from '../packages/concerto-ui/api.js'

const quiet = { info() {}, warn() {}, error() {} }

function makeRuntimeCopy() {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-doubao-bin-'))
  const exe = join(dir, 'agent-runtime.exe')
  try {
    linkSync(process.execPath, exe)
  } catch {
    copyFileSync(process.execPath, exe)
  }
  return { dir, exe }
}

const APP_SERVER_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let toolNames = []
let seq = 0
let pending = null

function readPlan() {
  try {
    const file = path.join(process.cwd(), 'delegate-args.json')
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function finish(turnId, payload) {
  send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify(payload) } } })
  send({ method: 'turn/completed', params: { threadId: 'thread-doubao', turn: { id: turnId, status: 'completed' } } })
}

function parseContent(response) {
  const text = response?.result?.contentItems?.[0]?.text ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function callTool(turnId, plan) {
  const id = 7000 + (++seq)
  pending = { id, turnId }
  send({
    id,
    method: 'item/tool/call',
    params: {
      threadId: 'thread-doubao',
      turnId,
      tool: plan.tool || 'delegate_task',
      arguments: plan.arguments || {},
    },
  })
}

rl.on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.id !== undefined && !msg.method) {
    if (!pending || String(msg.id) !== String(pending.id)) return
    const done = pending
    pending = null
    finish(done.turnId, { tools: toolNames, result: parseContent(msg) })
    return
  }

  if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'fixture' } })
  if (msg.method === 'initialized') return undefined
  if (msg.method === 'thread/start') {
    toolNames = (msg.params?.dynamicTools ?? []).map((tool) => tool.name)
    return send({ id: msg.id, result: { thread: { id: 'thread-doubao' } } })
  }
  if (msg.method === 'thread/resume') {
    return send({ id: msg.id, result: { thread: { id: msg.params?.threadId || 'thread-doubao', turns: [] } } })
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++seq)
    send({ id: msg.id, result: { turn: { id: turnId } } })
    const plan = readPlan()
    if (!plan) {
      finish(turnId, { tools: toolNames, result: null })
      return undefined
    }
    callTool(turnId, plan)
    return undefined
  }
  if (msg.method === 'turn/interrupt') return send({ id: msg.id, result: {} })
  return undefined
})
`

function setup(t) {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-doubao-handoff-'))
  const work = join(root, 'work')
  const stateDir = join(root, 'state')
  const home = join(root, 'home')
  mkdirSync(work, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(join(work, 'src'), { recursive: true })
  writeFileSync(join(work, '.gitignore'), 'delegate-args.json\napp-server\nacp\n*.log\n', 'utf8')
  writeFileSync(join(work, 'README.md'), '# Doubao handoff fixture\n', 'utf8')
  writeFileSync(join(work, 'src', 'architecture.mjs'), 'export function validateArchitecture() {\n  throw new Error("not implemented")\n}\n', 'utf8')
  const run = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  run('init', '-b', 'main')
  run('config', 'user.email', 'fixture@example.com')
  run('config', 'user.name', 'Fixture')
  run('add', '-A')
  run('commit', '-m', 'fixture baseline')

  writeFileSync(join(work, 'app-server'), APP_SERVER_SCRIPT, 'utf8')
  const bin = makeRuntimeCopy()

  let srv = null
  let proxy = null
  t.after(async () => {
    try { proxy?.child.kill() } catch { /* ignore */ }
    try { await srv?.sessionManager?.closeAll?.() } catch { /* ignore */ }
    try { await srv?.close?.() } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250))
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
    try { rmSync(bin.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
  })

  return createDesktopServer({
    stateDir,
    statePath: join(root, 'teams.json'),
    config: {
      runtimePath: join(root, 'runtime.json'),
      codexBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
    homeDir: home,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    discovery: {
      homeDir: home,
      platform: 'win32',
      execCommand: () => ({ ok: false, stdout: '', stderr: 'disabled in tests' }),
      fileExists: () => false,
      readText: () => '',
    },
  }).then((server) => {
    srv = server
    const created = server.app.createProject({
      name: '豆包编码交付',
      cwd: work,
      roster: { commander: 'codex', workers: ['doubao'], reviewers: ['cursor'] },
    })
    assert.equal(created.ok, true, created.detail)
    return { root, work, home, stateDir, srv: server, project: created.project, bin, getProxy: () => proxy, setProxy: (p) => { proxy = p } }
  })
}

async function waitFor(fn, { timeoutMs = 25000, label = 'condition' } = {}) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const value = await fn()
    if (value) return value
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`timeout waiting for ${label}`)
}

function openCommander(app, project, work) {
  const opened = app.sessionManager.openOrCreate({
    agentId: 'codex',
    scope: 'project',
    projectId: project.projectId,
    roleKind: 'commander',
    cwd: work,
  })
  assert.equal(opened.ok, true, opened.detail)
  return opened.session
}

function writeDelegateArgs(work, args) {
  writeFileSync(join(work, 'delegate-args.json'), JSON.stringify({ tool: 'delegate_task', arguments: args }), 'utf8')
}

function approveProjectPlan(app, project) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'plan-main',
    type: 'diagram',
    title: '交付计划',
    data: {
      layout: 'dag',
      semanticKind: 'blueprint',
      nodes: [{ id: 'arch', label: '架构约束' }, { id: 'code', label: '豆包编码' }],
      edges: [{ from: 'arch', to: 'code' }],
    },
  }, actor)
  assert.equal(published.ok, true, published.detail)
  const snapshot = app.runtime.getStatus(project.runId)
  const proposed = app.runtime.submit({
    decisionId: 'step7-plan-propose',
    expectedPlanRevision: snapshot.planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan-main', planVersion: 1 },
  }, project.runId, actor)
  assert.equal(proposed.ok, true, proposed.detail)
  const approved = app.runtime.approvePlan(project.runId, {
    proposalId: proposed.result.proposalId,
    commandId: 'step7-plan-approve',
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(approved.ok, true, approved.detail)
}

async function sendAndCollect(app, sessionId, text, expectedTurns = 1) {
  const sent = app.sessionManager.sendMessage(sessionId, { text })
  assert.equal(sent.ok, true, sent.detail)
  const payload = await waitFor(() => {
    const live = app.sessionManager.get(sessionId)
    const session = live?.session
    if (!session || session.status !== 'idle') return null
    const assistants = session.messages.filter((m) => m.role === 'assistant' && m.status === 'completed')
    if (assistants.length < expectedTurns) return null
    const last = assistants.at(-1)
    if (!last?.text || !last.text.trim().startsWith('{')) return null
    try {
      return { parsed: JSON.parse(last.text), turnId: last.turnId }
    } catch {
      return null
    }
  }, { label: 'Codex delegation payload' })
  return { ...payload, sent }
}

function startProxy(argv) {
  const child = spawn(process.execPath, argv, {
    env: { ...process.env, CONCERTO_MCP_URL: '', CONCERTO_MCP_TOKEN: '', CONCERTO_HUB_FILE: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = []
  const errors = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) if (part.trim()) lines.push(JSON.parse(part))
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => errors.push(String(chunk)))
  return { child, lines, errors, send: (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`) }
}

async function rpc(client, id, method, params = {}) {
  client.send({ jsonrpc: '2.0', id, method, params })
  const response = await waitFor(() => client.lines.find((line) => line.id === id), { label: `rpc ${method}` })
  return response
}

async function callTool(client, id, name, args = {}) {
  const response = await rpc(client, id, 'tools/call', { name, arguments: args })
  return response.result?.structuredContent ?? response.result
}

test('Codex delegates to Doubao; member MCP claims Worktree, submits files, verifies and reviews', async (t) => {
  const fx = await setup(t)
  const { srv, project, work, root } = fx
  const session = openCommander(srv.app, project, work)
  approveProjectPlan(srv.app, project)

  writeDelegateArgs(work, {
    memberId: 'doubao',
    title: '实现架构校验并补测试',
    objective: '在 src/architecture.mjs 实现 validateArchitecture(input)，只接受 version >= 1，并补 test/architecture.test.mjs。',
    acceptance: ['validateArchitecture 对 version 1 返回 ok', 'node --test test/architecture.test.mjs 通过'],
    constraints: ['只改 src/architecture.mjs 和 test/architecture.test.mjs', '不要新增依赖'],
  })
  const first = await sendAndCollect(srv.app, session.id, '你负责架构，编码交给豆包。')
  assert.ok(first.parsed.tools.includes('delegate_task'), 'Codex 项目会话必须看到 delegate_task')
  const receipt = first.parsed.result
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(receipt.memberId, 'doubao')
  assert.equal(receipt.status, 'dispatched')
  const taskId = receipt.taskId
  const executionId = receipt.executionId
  assert.match(String(taskId), /^task-/)
  assert.match(String(executionId), /^exec-/)

  const afterDispatch = srv.app.runtime.getStatus(project.runId)
  assert.equal(afterDispatch.tasks.length, 1, '同一次委派只能创建一个任务')
  const task = afterDispatch.tasks[0]
  const execution = afterDispatch.executions[0]
  assert.equal(task.taskId, taskId)
  assert.equal(execution.executionId, executionId)
  assert.equal(execution.memberId, 'doubao')
  assert.equal(execution.workerChannel, 'mcp')
  assert.equal(execution.claimedAt, null)
  assert.equal(task.claimState, 'awaiting_claim', '派发后、领取前必须显示等待领取')
  assert.ok(execution.worktree?.path, 'MCP 工作端也必须建立受管 Worktree')
  assert.equal(existsSync(execution.worktree.path), true)
  assert.notEqual(resolve(execution.worktree.path).toLowerCase(), resolve(work).toLowerCase(), 'Worktree 必须是独立目录')

  // 真实成员 MCP stdio 代理：只靠 hub.json 发现端点，不注入模型参数式授权。
  const proxy = startProxy([srv.stableProxyPath, '--auto', '--agent=doubao', `--hub=${srv.hubFile}`])
  fx.setProxy(proxy)
  const init = await rpc(proxy, 1, 'initialize', {})
  assert.equal(init.result?.serverInfo?.name, 'concerto-desktop-hub')
  const listed = await rpc(proxy, 2, 'tools/list', {})
  assert.ok(listed.result.tools.some((tool) => tool.name === 'concerto_pull_task'))

  const pulled = await callTool(proxy, 3, 'concerto_pull_task', {})
  assert.equal(pulled.ok, true, JSON.stringify(pulled))
  assert.equal(pulled.idle, false)
  assert.equal(pulled.task.taskId, taskId)
  assert.equal(pulled.task.executionId, executionId)
  assert.equal(pulled.task.memberId, 'doubao')
  assert.equal(pulled.task.projectId, project.projectId)
  assert.equal(pulled.task.claimState, 'claimed')
  assert.equal(pulled.task.worktreePath, execution.worktree.path)
  assert.equal(pulled.task.worktree.path, execution.worktree.path)
  assert.equal(pulled.claim.replayed, false)

  const pulledAgain = await callTool(proxy, 4, 'concerto_pull_task', {})
  assert.equal(pulledAgain.task.taskId, taskId)
  assert.equal(pulledAgain.task.executionId, executionId)
  assert.equal(pulledAgain.claim.replayed, true, '重复领取必须复用同一任务与执行')
  assert.equal(srv.app.runtime.getStatus(project.runId).executions.length, 1, '重复领取不能新建执行')

  // Worktree 外文件不能成为本次交付证据。
  const outside = join(root, 'outside.md')
  writeFileSync(outside, 'outside worktree', 'utf8')
  const rejected = await callTool(proxy, 5, 'submit_result', {
    taskId,
    executionId,
    summary: '伪造 Worktree 外证据',
    artifactRefs: [outside],
    checksPassed: true,
  })
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.match(String(rejected.code || ''), /precondition_failed|invalid|unauthorized/)
  assert.equal(srv.app.runtime.getStatus(project.runId).tasks[0].result ?? null, null)
  assert.equal(srv.app.runtime.getStatus(project.runId).executions[0].state, 'running')

  // 真实写入只发生在该 Execution 的 Worktree。
  const worktree = execution.worktree.path
  writeFileSync(join(worktree, 'src', 'architecture.mjs'), [
    'export function validateArchitecture(input) {',
    '  const version = Number(input?.version)',
    '  return Number.isInteger(version) && version >= 1',
    '    ? { ok: true, version }',
    '    : { ok: false, reason: "version must be >= 1" }',
    '}',
    '',
  ].join('\n'), 'utf8')
  mkdirSync(join(worktree, 'test'), { recursive: true })
  writeFileSync(join(worktree, 'test', 'architecture.test.mjs'), [
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    'import { validateArchitecture } from "../src/architecture.mjs"',
    '',
    'test("accepts version 1", () => {',
    '  assert.deepEqual(validateArchitecture({ version: 1 }), { ok: true, version: 1 })',
    '})',
    '',
  ].join('\n'), 'utf8')
  const testEnv = { ...process.env }
  delete testEnv.NODE_TEST_CONTEXT
  const testRun = spawnSync(process.execPath, ['--test', 'test/architecture.test.mjs'], {
    cwd: worktree,
    encoding: 'utf8',
    timeout: 30000,
    env: testEnv,
  })
  const testOutput = `${testRun.stdout || ''}\n${testRun.stderr || ''}`
  assert.equal(testRun.status, 0, testOutput)
  assert.match(testOutput, /pass 1/)
  const diff = execFileSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8' })
  assert.match(diff, /src\/architecture\.mjs/)
  assert.match(diff, /test\//)

  const progressed = await callTool(proxy, 6, 'report_progress', {
    taskId,
    executionId,
    note: '已在隔离 Worktree 实现校验器并运行 node --test',
  })
  assert.equal(progressed.ok, true, JSON.stringify(progressed))
  assert.equal(srv.app.runtime.getStatus(project.runId).tasks[0].progress.at(-1).memberId, 'doubao')

  const v1 = srv.app.runtime.publishViewObject(project.runId, {
    id: 'architecture-contract',
    type: 'diagram',
    title: '架构约束 v1',
    taskId,
    executionId,
    data: {
      layout: 'dag',
      semanticKind: 'blueprint',
      nodes: [{ id: 'validator', label: 'validateArchitecture' }],
      edges: [],
    },
  }, { kind: 'member', id: 'doubao', role: 'worker' })
  assert.equal(v1.ok, true, v1.detail)
  const v1Ref = 'diagram:architecture-contract@v1'

  const submitted = await callTool(proxy, 7, 'submit_result', {
    taskId,
    executionId,
    summary: '实现 validateArchitecture 并补测试；node --test 通过。',
    artifactRefs: ['src/architecture.mjs', 'test/architecture.test.mjs', v1Ref],
    checksPassed: true,
  })
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  assert.equal(submitted.executionFinished, true)
  const afterSubmit = srv.app.runtime.getStatus(project.runId)
  const submittedTask = afterSubmit.tasks[0]
  const submittedExec = afterSubmit.executions.find((item) => item.executionId === executionId)
  assert.equal(submittedTask.state, 'review')
  assert.equal(submittedExec.state, 'finished', 'MCP 交卷成功后 worker Execution 必须结束')
  assert.equal(submittedExec.claimedAt, execution.claimedAt ?? submittedExec.claimedAt)
  assert.ok(submittedExec.claimedAt, '领取时间必须持久化')
  assert.deepEqual(submittedTask.result.artifactRefs.slice(-1), [v1Ref])

  const verified = srv.app.runtime.recordVerificationGate(project.runId, {
    taskId,
    executionId,
    result: { ok: true, command: 'node --test test/architecture.test.mjs', cwd: worktree, exitCode: 0, durationMs: 20, output: testOutput },
  })
  assert.equal(verified.ok, true, verified.detail)

  const reviewExec = srv.app.runtime.startReviewExecution(project.runId, taskId, {
    memberId: 'cursor',
    connectorId: 'cursor',
    commandId: 'step7-review-1',
    targetExecutionId: executionId,
    targetResultId: submittedTask.result.resultId,
    sandbox: 'read-only',
  })
  assert.equal(reviewExec.ok, true, reviewExec.detail)
  const reviewed = srv.app.runtime.submitReview({
    taskId,
    resultId: submittedTask.result.resultId,
    verdict: 'pass',
    reason: 'Worktree 文件、测试命令和固定架构版本一致。',
    evidenceRefs: ['src/architecture.mjs', v1Ref],
  }, project.runId, { kind: 'member', id: 'cursor', role: 'reviewer' }, { executionId: reviewExec.executionId })
  assert.equal(reviewed.ok, true, reviewed.detail)
  srv.app.runtime.settleExecution(project.runId, taskId, reviewExec.executionId, {
    status: 'finished', code: 0, detail: '独立审查结束',
  })

  // v2 是后续发布；原任务与聊天卡必须继续固定 v1。
  const v2 = srv.app.runtime.publishViewObject(project.runId, {
    id: 'architecture-contract',
    type: 'diagram',
    title: '架构约束 v2',
    taskId,
    expectedVersion: 1,
    data: {
      layout: 'dag',
      semanticKind: 'blueprint',
      nodes: [{ id: 'validator', label: 'validateArchitecture v2' }],
      edges: [],
    },
  }, { kind: 'runtime', id: 'concerto' })
  assert.equal(v2.ok, true, v2.detail)
  const final = srv.app.runtime.getStatus(project.runId)
  assert.ok(final.viewObjects.find((view) => view.id === 'architecture-contract')?.version === 2)
  assert.deepEqual(final.tasks[0].result.artifactRefs.slice(-1), [v1Ref], '交付和审查必须继续引用 v1')
  assert.equal(final.tasks[0].review.verdict, 'pass')
  assert.equal(final.tasks[0].review.resultId, final.tasks[0].result.resultId)

  const read = srv.app.readSession(session.id)
  const card = read.session.messages.flatMap((message) => message.delegations ?? []).find((item) => item.taskId === taskId)
  assert.ok(card, '原 Codex 用户消息必须挂同一张任务卡')
  assert.equal(card.memberId, 'doubao')
  assert.equal(card.executionId, executionId)
  assert.equal(card.workerChannel, 'mcp')
  assert.equal(card.claimState, 'claimed')
  assert.equal(card.state, 'completed')
  assert.equal(card.review?.verdict, 'pass')
  assert.ok(card.artifacts.some((artifact) => artifact.ref === v1Ref), '聊天卡必须能打开固定 v1 架构输入')

  // 重复交卷不能产生第二个结果或执行。
  const counts = srv.app.runtime.getStatus(project.runId)
  const duplicate = await callTool(proxy, 8, 'submit_result', {
    taskId,
    executionId,
    summary: '重复交卷',
    artifactRefs: ['src/architecture.mjs'],
  })
  assert.equal(duplicate.ok, false, JSON.stringify(duplicate))
  const afterDuplicate = srv.app.runtime.getStatus(project.runId)
  assert.equal(afterDuplicate.taskCount, counts.taskCount)
  assert.equal(afterDuplicate.executions.length, counts.executions.length)

  // 未领取状态也要可见：再派发一条任务，但不调用 pull。
  writeDelegateArgs(work, {
    memberId: 'doubao',
    title: '等待领取的任务',
    objective: '只验证等待领取状态。',
    acceptance: ['不领取'],
  })
  const second = await sendAndCollect(srv.app, session.id, '再给豆包排一条编码任务。', 2)
  const secondReceipt = second.parsed.result
  assert.equal(secondReceipt.memberId, 'doubao')
  const waiting = srv.app.runtime.getStatus(project.runId).tasks.find((item) => item.taskId === secondReceipt.taskId)
  assert.equal(waiting.claimState, 'awaiting_claim')
  assert.equal(waiting.viewState, 'awaiting_claim', '项目页视图状态在领取前必须是待领取')
  assert.equal(waiting.claimedAt, null)
  assert.equal(taskDisplayState(waiting), 'awaiting_claim', '项目页在领取前必须显示待领取，而不是执行中')
  const stale = checkStaleSubmissions({
    projects: [{ projectId: project.projectId, runId: project.runId }],
    runtime: srv.app.runtime,
    mcpHub: { lastSeenOf: () => null },
  })
  assert.equal(stale.warnings.some((item) => item.taskId === secondReceipt.taskId), false, '未领取的 MCP 任务不应被标成待交卷')
  assert.equal(srv.app.runtime.getStatus(project.runId).executions.filter((item) => item.taskId === secondReceipt.taskId).length, 1)

  // 移除席位租约后，同一个 MCP 代理不能再领取项目任务，且不能替换其他 Worker。
  const roster = srv.app.updateRoster(project.projectId, {
    commander: 'codex', workers: ['antigravity'], reviewers: ['cursor'],
  })
  assert.equal(roster.ok, true, roster.detail)
  const detached = await callTool(proxy, 9, 'concerto_pull_task', {})
  assert.equal(detached.ok, true, JSON.stringify(detached))
  assert.equal(detached.idle, true)
  assert.equal(detached.project, null)
  const afterDetach = srv.app.runtime.getStatus(project.runId)
  assert.equal(afterDetach.tasks.filter((item) => item.taskId === secondReceipt.taskId).length, 1)
  assert.ok(afterDetach.tasks.every((item) => item.memberId !== 'antigravity'), '不能静默改派给其他 Worker')
})
