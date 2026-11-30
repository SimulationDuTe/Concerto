/**
 * 第二步验收：项目会话里的委派工具。
 *
 * 链路：项目聊天发送消息 → Codex app-server 发起 item/tool/call
 *      → desktop_server 每次重核席位后执行 delegate_task
 *      → Team Runtime 创建任务并按既有门禁派发 → 点名的 Antigravity 适配器收到执行。
 *
 * 夹具策略：
 * - Codex 用真实的 codex-adapter，但 bin 指向一份 node.exe 硬链接 + 工作目录里的 `app-server` 脚本，
 *   直接说 app-server JSON-RPC，并在 turn/start 里发起动态工具调用。
 * - Antigravity/Cursor 用真实的 acp-adapter，bin 同样指向 node.exe，工作目录里的 `acp` 脚本记录
 *   spawn cwd 与收到的 assignment 文本。
 */
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { executeMemberToolCall } from '../packages/concerto-core/runtime/tools.mjs'
import { applySessionEvent } from '../packages/concerto-ui/session_view_state.js'
import {
  buildDelegationEvidence,
  createVersionedArtifactReader,
  delegationDiagrams,
  describeArtifactReadFailure,
  resolveDelegationState,
} from '../packages/concerto-ui/delegation_evidence.js'

const quiet = { info() {}, warn() {}, error() {} }

function makeRuntimeCopy() {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-delegate-bin-'))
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
let threadParams = null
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
  send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify({ ...payload, threadParams }) } } })
  send({ method: 'turn/completed', params: { threadId: 'thread-delegate', turn: { id: turnId, status: 'completed' } } })
}

function parseContent(response) {
  const text = response?.result?.contentItems?.[0]?.text ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function callTool(turnId, plan, results) {
  const id = 9000 + (++seq)
  pending = { id, turnId, plan, results }
  send({
    id,
    method: 'item/tool/call',
    params: {
      threadId: 'thread-delegate',
      turnId,
      tool: plan.tool || 'delegate_task',
      arguments: plan.arguments || {},
    },
  })
}

rl.on('line', async (line) => {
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
    const results = done.results.concat([parseContent(msg)])
    if (done.plan.retry === true && results.length === 1) {
      const flag = path.join(process.cwd(), 'retry.flag')
      const deadline = Date.now() + 15000
      while (!fs.existsSync(flag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      callTool(done.turnId, done.plan, results)
      return
    }
    finish(done.turnId, { tools: toolNames, results })
    return
  }

  if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'fixture' } })
  if (msg.method === 'initialized') return undefined
  if (msg.method === 'thread/start') {
    threadParams = msg.params
    toolNames = (msg.params?.dynamicTools ?? []).map((tool) => tool.name)
    return send({ id: msg.id, result: { thread: { id: 'thread-delegate' } } })
  }
  if (msg.method === 'thread/resume') {
    return send({ id: msg.id, result: { thread: { id: msg.params?.threadId || 'thread-delegate', turns: [] } } })
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++seq)
    send({ id: msg.id, result: { turn: { id: turnId } } })
    const plan = readPlan()
    if (!plan) {
      finish(turnId, { tools: toolNames, results: [] })
      return undefined
    }
    callTool(turnId, plan, [])
    return undefined
  }
  if (msg.method === 'turn/interrupt') return send({ id: msg.id, result: {} })
  return undefined
})
`

const ACP_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id === undefined || msg.method === undefined) return
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity-mock', version: '1.0.0' }, agentCapabilities: {} } })
  }
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'agy-session-1' } })
  if (msg.method === 'session/load') return send({ id: msg.id, result: {} })
  if (msg.method === 'session/prompt') {
    const hold = path.join(process.cwd(), 'hold-acp')
    const release = path.join(process.cwd(), 'release-acp')
    if (fs.existsSync(hold)) {
      const deadline = Date.now() + 20000
      const wait = () => {
        if (fs.existsSync(release) || Date.now() > deadline) {
          toDone()
          return
        }
        setTimeout(wait, 40)
      }
      wait()
      return undefined
    }
    toDone()
  }

  function toDone() {
    const file = path.join(process.cwd(), 'acp-run-' + process.pid + '.json')
    try {
      fs.writeFileSync(file, JSON.stringify({ cwd: process.cwd(), params: msg.params, env: {
        hasMcpUrl: Boolean(process.env.CONCERTO_MCP_URL),
        hasMcpToken: Boolean(process.env.CONCERTO_MCP_TOKEN),
      } }))
    } catch { /* ignore */ }
    send({
      method: 'session/update',
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'antigravity received assignment' } },
      },
    })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  return send({ id: msg.id, result: {} })
})
`

function setup(t, { roster = { commander: 'codex', workers: ['antigravity', 'cursor'], reviewers: [] }, name = '委派验收', git = false } = {}) {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-delegate-'))
  const work = join(root, 'work')
  const stateDir = join(root, 'state')
  mkdirSync(work, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const bin = makeRuntimeCopy()
  writeFileSync(join(work, 'app-server'), APP_SERVER_SCRIPT, 'utf8')
  writeFileSync(join(work, 'acp'), ACP_SCRIPT, 'utf8')
  if (git) {
    writeFileSync(join(work, '.gitignore'), 'delegate-args.json\nacp-run-*.json\nretry.flag\n', 'utf8')
    writeFileSync(join(work, 'README.md'), '# fixture\n', 'utf8')
    const run = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
    run('init', '-b', 'main')
    run('config', 'user.email', 'fixture@example.com')
    run('config', 'user.name', 'Fixture')
    run('add', '-A')
    run('commit', '-m', 'fixture baseline')
  }

  const app = createDesktopApp({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    config: {
      codexBin: bin.exe,
      antigravityBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
  })
  t.after(async () => {
    try { await app.sessionManager.closeAll() } catch { /* ignore */ }
    try { app.dispose() } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250))
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* Windows 句柄可能稍后释放 */ }
    try { rmSync(bin.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
  })

  const created = app.createProject({ name, cwd: work, roster })
  assert.equal(created.ok, true, created.detail)
  const project = created.project
  return { root, work, stateDir, app, project, bin }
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

function writeDelegateArgs(work, args, extra = {}) {
  writeFileSync(join(work, 'delegate-args.json'), JSON.stringify({ tool: 'delegate_task', arguments: args, ...extra }), 'utf8')
}

function writeBindingArgs(work, reason = '这项工作需要在项目里分工。') {
  writeFileSync(join(work, 'delegate-args.json'), JSON.stringify({ tool: 'request_project_binding', arguments: { reason } }), 'utf8')
}

/** 桌面项目默认开启计划审批：走 Commander 发布团队蓝图 → 提议 → 用户确认的既有流程。 */
function approveProjectPlan(app, project) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'plan-main',
    type: 'diagram',
    title: '交付计划',
    data: {
      layout: 'dag',
      semanticKind: 'blueprint',
      nodes: [{ id: 'arch', label: '架构' }, { id: 'frontend', label: '前端与审美' }],
      edges: [{ from: 'arch', to: 'frontend' }],
    },
  }, actor)
  assert.equal(published.ok, true, published.detail)
  const snapshot = app.runtime.getStatus(project.runId)
  const proposed = app.runtime.submit({
    decisionId: 'test-plan-propose',
    expectedPlanRevision: snapshot.planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan-main', planVersion: 1 },
  }, project.runId, actor)
  assert.equal(proposed.ok, true, proposed.detail)
  const approved = app.runtime.approvePlan(project.runId, {
    proposalId: proposed.result.proposalId,
    commandId: 'test-plan-approve',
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
  }, { label: 'assistant delegation payload' })
  return { ...payload, sent }
}

const delegateArgs = (overrides = {}) => ({
  memberId: 'antigravity',
  title: '前端与审美',
  objective: '按架构约束完成前端界面与视觉打磨。',
  acceptance: ['界面在桌面窗口可交互', '视觉与架构约束一致'],
  constraints: ['不要改动 Teams Runtime'],
  ...overrides,
})

test('delegate_task creates one task and dispatches it to the named worker from a Codex commander session', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeDelegateArgs(work, delegateArgs())

  const { parsed } = await sendAndCollect(app, session.id, '你梳理架构，前端和审美交给 Antigravity。')
  assert.ok(parsed.tools.includes('delegate_task'), 'commander 会话必须看到 delegate_task')
  assert.ok(parsed.tools.includes('dispatch_task'))
  assert.ok(parsed.tools.includes('list_global_skills'), '项目聊天必须能列出获准全局 Skill')
  assert.ok(parsed.tools.includes('read_global_skill'))
  assert.equal(parsed.results.length, 1)
  const receipt = parsed.results[0]
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(receipt.memberId, 'antigravity')
  assert.equal(receipt.status, 'dispatched')
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.nextAction, 'end_turn')
  assert.equal(receipt.doNotPoll, true)
  assert.match(String(parsed.threadParams?.developerInstructions), /End this assistant turn immediately/)
  assert.match(String(parsed.threadParams?.developerInstructions), /Do not call get_task/)
  assert.match(String(receipt.taskId), /^task-/)

  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.tasks.length, 1)
  const task = snapshot.tasks[0]
  assert.equal(task.taskId, receipt.taskId)
  assert.equal(task.memberId, 'antigravity')
  assert.ok(['running', 'review'].includes(task.state), `unexpected task state ${task.state}`)
  assert.equal(task.delegationSource.sessionId, project.sessionId)
  assert.ok(task.delegationSource.turnId, '来源轮次必须记录服务端真实 turnId')
  assert.equal(task.delegationSource.decisionId, receipt.source.decisionId)
  assert.equal(task.delegationSource.commandId, receipt.source.commandId)

  const execution = snapshot.executions.find((e) => e.taskId === task.taskId)
  assert.ok(execution, '必须产生执行记录')
  assert.equal(execution.memberId, 'antigravity')
  assert.equal(execution.connectorId, 'antigravity')
  assert.equal(execution.executionId, receipt.executionId)
  assert.equal(resolve(execution.writeScope).toLowerCase(), resolve(work).toLowerCase())

  const runLog = await waitFor(() => {
    const files = readdirSync(work).filter((f) => f.startsWith('acp-run-'))
    for (const file of files) {
      const data = JSON.parse(readFileSync(join(work, file), 'utf8'))
      if (JSON.stringify(data.params).includes('前端与审美')) return data
    }
    return null
  }, { label: 'antigravity assignment' })
  assert.equal(resolve(runLog.cwd).toLowerCase(), resolve(work).toLowerCase())
  assert.ok(runLog.params, '必须收到 ACP session/prompt 任务分配')
})

test('one persistent commander session attributes two turns to their own real turn ids', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)

  writeDelegateArgs(work, delegateArgs({ memberId: 'antigravity', title: '前端与审美' }))
  const first = await sendAndCollect(app, session.id, '第一轮：前端交给 Antigravity。')
  assert.equal(first.parsed.results[0].status, 'dispatched')
  const firstTurnId = first.sent.turnId

  writeDelegateArgs(work, delegateArgs({ memberId: 'cursor', title: '架构梳理', objective: '输出一份架构说明。' }))
  const second = await sendAndCollect(app, session.id, '第二轮：架构梳理交给 Cursor。', 2)
  assert.equal(second.parsed.results[0].status, 'dispatched')
  assert.equal(second.parsed.results[0].memberId, 'cursor')
  assert.notEqual(second.sent.turnId, firstTurnId)

  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.tasks.length, 2, '两轮委派必须是两个任务')
  const byTurn = new Map(snapshot.tasks.map((task) => [task.taskId, task]))
  assert.equal(byTurn.get(first.parsed.results[0].taskId).delegationSource.turnId, firstTurnId)
  assert.equal(byTurn.get(second.parsed.results[0].taskId).delegationSource.turnId, second.sent.turnId)
  assert.equal(snapshot.executions.length, 2, '两轮委派必须各产生一个执行')
  assert.equal(snapshot.tasks.filter((task) => task.memberId === 'cursor').length, 1)
})

test('delegate_task keeps a task queued when dependencies are unmet and starts nobody', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  const before = app.runtime.getStatus(project.runId)
  const prereq = app.runtime.submit({
    decisionId: 'test-prereq-create',
    expectedPlanRevision: before.planRevision,
    action: 'create_task',
    payload: {
      title: '架构先行',
      objective: '先给出架构约束。',
      constraints: [],
      acceptance: ['架构说明可读'],
      dependsOn: [],
      assigneeRole: 'worker',
    },
  }, project.runId, { kind: 'member', id: 'codex', role: 'commander' })
  assert.equal(prereq.ok, true, prereq.detail)
  const prereqId = prereq.result.taskId

  writeDelegateArgs(work, delegateArgs({ dependsOn: [prereqId] }))
  const { parsed } = await sendAndCollect(app, session.id, '前端等架构完成后再交给 Antigravity。')
  const receipt = parsed.results[0]
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(receipt.status, 'pending')
  assert.equal(receipt.gate, 'dependency')
  assert.deepEqual(receipt.waitingOn, [prereqId])
  assert.ok(receipt.taskId)

  const snapshot = app.runtime.getStatus(project.runId)
  const waiting = snapshot.tasks.find((task) => task.taskId === receipt.taskId)
  assert.equal(waiting.state, 'pending')
  assert.equal(snapshot.executions.length, 0, '依赖未满足时不得启动任何成员')
  const cardRead = app.readSession(session.id)
  const card = cardRead.session.messages.flatMap((m) => m.delegations ?? []).find((item) => item.taskId === receipt.taskId)
  assert.equal(card.gate, 'dependency')
  assert.deepEqual(card.waitingOn, [prereqId])
})

test('delegate_task returns a pending task while paused and reuses the same task after resume in one call', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)

  const paused = app.runtime.haltTeam(project.runId, { paused: true, commandId: 'test-pause' }, { kind: 'user', id: 'local-owner' })
  assert.equal(paused.ok, true, paused.detail)

  const unsubscribe = app.sessionManager.subscribe((event) => {
    if (event.type !== 'tool.event') return
    const title = String(event.event?.title || '')
    if (!title.includes('delegate_task')) return
    if (existsSync(join(work, 'retry.flag'))) return
    const resumed = app.runtime.haltTeam(project.runId, { paused: false, commandId: 'test-resume' }, { kind: 'user', id: 'local-owner' })
    assert.equal(resumed.ok, true, resumed.detail)
    writeFileSync(join(work, 'retry.flag'), 'go', 'utf8')
  })
  t.after(() => { try { unsubscribe() } catch { /* ignore */ } })

  writeDelegateArgs(work, delegateArgs(), { retry: true })
  const { parsed } = await sendAndCollect(app, session.id, '暂停期间先登记，恢复后同一调用继续。')
  assert.equal(parsed.results.length, 2)

  const [first, second] = parsed.results
  assert.equal(first.status, 'pending')
  assert.equal(first.gate, 'paused')
  assert.equal(second.status, 'dispatched')
  assert.equal(second.taskId, first.taskId, '同一次调用重试必须复用已有任务')
  assert.equal(second.ok, true)

  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.tasks.length, 1, '重放不得产生第二个任务')
  assert.equal(snapshot.executions.length, 1, '重放不得产生第二个执行')
  assert.equal(snapshot.tasks[0].memberId, 'antigravity')
})

test('delegate_task reports the existing plan-approval gate without creating a task', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  writeDelegateArgs(work, delegateArgs())

  const { parsed, sent } = await sendAndCollect(app, session.id, '先委派，再确认计划。')
  const receipt = parsed.results[0]
  assert.equal(receipt.ok, false)
  assert.equal(receipt.code, 'precondition_failed')
  assert.equal(receipt.status, 'waiting_plan_approval')
  assert.match(String(receipt.detail), /确认当前计划版本/)
  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.tasks.length, 0)
  assert.equal(snapshot.executions.length, 0)

  // 未建任务时，原轮次必须留下可继续的请求；批准后继续同一请求只产生一个任务。
  const before = app.readSession(session.id)
  const message = before.session.messages.find((m) => m.role === 'user' && m.turnId === sent.turnId)
  assert.ok(message?.delegationRequest, '计划门禁必须在原消息上留下委派请求')
  assert.equal(message.delegationRequest.status, 'waiting_plan_approval')
  assert.equal(message.delegationRequest.memberId, 'antigravity')
  assert.equal(message.delegations, undefined)

  approveProjectPlan(app, project)
  const continued = await app.continueDelegation({ sessionId: session.id, requestId: message.delegationRequest.requestId })
  assert.equal(continued.ok, true, continued.detail)
  assert.ok(continued.taskId)
  assert.equal(continued.memberId, 'antigravity')
  const after = app.runtime.getStatus(project.runId)
  assert.equal(after.tasks.length, 1, '同一委派请求只能创建一个任务')
  const cardRead = app.readSession(session.id)
  const sameMessage = cardRead.session.messages.find((m) => m.role === 'user' && m.turnId === sent.turnId)
  assert.equal(sameMessage.delegations?.[0]?.taskId, continued.taskId)
  assert.equal(sameMessage.delegationRequest?.status, 'applied')
})

test('free chat requests a project choice and transfers the original message exactly once', async (t) => {
  const { work, app, project } = setup(t)
  const hub = app.sessionManager.openOrCreate({ agentId: 'codex', scope: 'hub', cwd: work })
  assert.equal(hub.ok, true, hub.detail)
  writeBindingArgs(work, '前端和审美交给 Antigravity，需要在项目里分工。')

  const hubRun = await sendAndCollect(app, hub.session.id, '你梳理架构，前端和审美交给 Antigravity。')
  const receipt = hubRun.parsed.results[0]
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(receipt.needsProjectBinding, true)
  assert.equal(receipt.request.candidates.length, 1)
  assert.equal(receipt.request.candidates[0].projectId, project.projectId)

  const hubRead = app.readSession(hub.session.id)
  const hubMessage = hubRead.session.messages.find((m) => m.role === 'user' && m.turnId === hubRun.sent.turnId)
  assert.equal(hubMessage.bindingRequest?.requestId, receipt.request.requestId)
  assert.equal(hubMessage.bindingRequest.status, 'pending')

  // 取消：不确认时项目会话不收到任何消息，自由会话保持原样。
  const projectSessionsBefore = app.sessionManager.list({ projectId: project.projectId, scope: 'project' })
  assert.equal(projectSessionsBefore.length, 0)

  const confirmed = await app.confirmProjectBinding({
    sessionId: hub.session.id,
    requestId: receipt.request.requestId,
    projectId: project.projectId,
  })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.ok(confirmed.projectSessionId)
  assert.ok(confirmed.turnId)

  // 双击/网络重试：复用原转交结果，项目会话只有一条原消息。
  const replayed = await app.confirmProjectBinding({
    sessionId: hub.session.id,
    requestId: receipt.request.requestId,
    projectId: project.projectId,
  })
  assert.equal(replayed.ok, true, JSON.stringify(replayed))
  assert.equal(replayed.replayed, true)
  assert.equal(replayed.projectSessionId, confirmed.projectSessionId)
  assert.equal(replayed.turnId, confirmed.turnId)

  const projectRead = await waitFor(() => {
    const out = app.readSession(confirmed.projectSessionId)
    const userMessages = out?.session?.messages?.filter((m) => m.role === 'user') ?? []
    return userMessages.length === 1 ? out : null
  }, { label: 'transferred original message' })
  const transferred = projectRead.session.messages.filter((m) => m.role === 'user')
  assert.equal(transferred.length, 1)
  assert.equal(transferred[0].text, '你梳理架构，前端和审美交给 Antigravity。')
  assert.equal(transferred[0].transferId, receipt.request.requestId)

  const hubAfter = app.readSession(hub.session.id)
  const appliedMessage = hubAfter.session.messages.find((m) => m.role === 'user' && m.turnId === hubRun.sent.turnId)
  assert.equal(appliedMessage.bindingRequest.status, 'applied')
  assert.equal(appliedMessage.bindingRequest.result.projectSessionId, confirmed.projectSessionId)

  // 席位失效：新的自由会话请求在确认时被服务端拒绝。
  const hub2 = app.sessionManager.openOrCreate({ agentId: 'codex', scope: 'hub', cwd: work })
  writeBindingArgs(work, '第二次分工。')
  const second = await sendAndCollect(app, hub2.session.id, '再安排一次分工。')
  app.updateRoster(project.projectId, { commander: 'cursor', workers: ['antigravity'], reviewers: [] })
  const denied = await app.confirmProjectBinding({
    sessionId: hub2.session.id,
    requestId: second.parsed.results[0].request.requestId,
    projectId: project.projectId,
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'unauthorized')
})

function createRuntimeTask(app, project, { title, dependsOn = [], preferredMemberId = null }) {
  const snapshot = app.runtime.getStatus(project.runId)
  const out = app.runtime.submit({
    decisionId: `test-create-${title}-${Date.now()}`,
    expectedPlanRevision: snapshot.planRevision,
    action: 'create_task',
    payload: {
      title,
      objective: `${title} 的目标`,
      constraints: [],
      acceptance: ['产物可核对'],
      dependsOn,
      assigneeRole: 'worker',
      ...(preferredMemberId ? { preferredMemberId } : {}),
    },
  }, project.runId, { kind: 'member', id: 'codex', role: 'commander' })
  assert.equal(out.ok, true, out.detail)
  return out.result.taskId
}

function startAndCompleteTask(app, project, work, taskId, memberId, executionId) {
  const started = app.runtime.startExecution(project.runId, taskId, {
    executionId,
    memberId,
    connectorId: memberId,
    commandId: `test-start-${executionId}`,
    dispatchedBy: { kind: 'member', id: 'codex', role: 'commander' },
    writeScope: work,
  })
  assert.equal(started.ok, true, started.detail)
  writeFileSync(join(work, `${executionId}-proof.md`), 'proof', 'utf8')
  const submitted = app.runtime.submitResult({
    taskId,
    artifactRefs: [`${executionId}-proof.md`],
    checksPassed: true,
  }, project.runId, { kind: 'member', id: memberId, role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  let task = app.runtime.getStatus(project.runId).tasks.find((item) => item.taskId === taskId)
  if (task.state === 'review') {
    app.runtime.settleExecution(project.runId, taskId, executionId, { status: 'finished', code: 0, detail: '夹具执行结束' })
    const reviewed = app.runtime.submitReview({
      taskId,
      verdict: 'pass',
      reason: '夹具审查通过',
      evidenceRefs: [`${executionId}-proof.md`],
    }, project.runId, { kind: 'user', id: 'local-owner' })
    assert.equal(reviewed.ok, true, reviewed.detail)
    task = app.runtime.getStatus(project.runId).tasks.find((item) => item.taskId === taskId)
  }
  return task
}

test('auto cascade after a prerequisite keeps the named Antigravity when another worker is idle', async (t) => {
  const { work, app, project } = setup(t, { roster: { commander: 'codex', workers: ['antigravity', 'cursor', 'kiro'], reviewers: [] } })
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)

  const prereq = createRuntimeTask(app, project, { title: '架构约束先行' })
  writeDelegateArgs(work, delegateArgs({ dependsOn: [prereq] }))
  const run = await sendAndCollect(app, session.id, '前端等架构完成后再交给 Antigravity。')
  const receipt = run.parsed.results[0]
  assert.equal(receipt.gate, 'dependency')
  const taskId = receipt.taskId

  const completed = startAndCompleteTask(app, project, work, prereq, 'kiro', 'exec-prereq-1')
  assert.equal(completed.state, 'completed', `prerequisite must complete, got ${completed.state}`)
  const cascaded = await app.cascadePendingTasks(project.runId, project.sessionId)
  assert.ok(Array.isArray(cascaded))

  const after = await waitFor(() => {
    const snapshot = app.runtime.getStatus(project.runId)
    const task = snapshot.tasks.find((item) => item.taskId === taskId)
    return task?.state === 'running' ? snapshot : null
  }, { label: 'auto cascade dispatch' })
  const task = after.tasks.find((item) => item.taskId === taskId)
  assert.equal(task.memberId, 'antigravity')
  const execution = after.executions.find((item) => item.taskId === taskId)
  assert.equal(execution.memberId, 'antigravity')
  assert.equal(after.executions.some((item) => item.taskId === taskId && item.memberId === 'cursor'), false)
})

test('auto cascade keeps the named task queued when that member is already busy', async (t) => {
  const { work, app, project } = setup(t, { roster: { commander: 'codex', workers: ['antigravity', 'cursor', 'kiro'], reviewers: [] } })
  approveProjectPlan(app, project)
  const prereq = createRuntimeTask(app, project, { title: '前置任务忙测' })
  const completed = startAndCompleteTask(app, project, work, prereq, 'kiro', 'exec-prereq-busy')
  assert.equal(completed.state, 'completed')
  const blocker = createRuntimeTask(app, project, { title: '占用点名成员' })
  const named = createRuntimeTask(app, project, { title: '点名成员忙', dependsOn: [prereq], preferredMemberId: 'antigravity' })
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')
  const started = app.runtime.startExecution(project.runId, blocker, {
    executionId: 'exec-busy-antigravity',
    memberId: 'antigravity',
    connectorId: 'antigravity',
    commandId: 'test-block-antigravity',
    dispatchedBy: { kind: 'member', id: 'codex', role: 'commander' },
    writeScope: work,
  })
  assert.equal(started.ok, true, started.detail)
  const cascaded = await app.cascadePendingTasks(project.runId, project.sessionId)
  assert.deepEqual(cascaded, [])
  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.tasks.find((task) => task.taskId === named).state, 'pending')
  assert.equal(snapshot.executions.some((item) => item.taskId === named), false)
  assert.equal(snapshot.executions.some((item) => item.taskId === named && item.memberId === 'cursor'), false)
  writeFileSync(join(work, 'release-acp'), '1', 'utf8')
})

test('worker delivery and review update the same card with a pinned artifact version', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')
  writeDelegateArgs(work, delegateArgs({ title: '界面稿交付' }))

  const { parsed, sent } = await sendAndCollect(app, session.id, '界面稿交给 Antigravity。')
  const receipt = parsed.results[0]
  assert.equal(receipt.status, 'dispatched')
  const taskId = receipt.taskId

  const published = app.runtime.publishViewObject(project.runId, {
    id: 'ui-delivery',
    type: 'diagram',
    title: '界面稿',
    expectedVersion: 0,
    taskId,
    data: { layout: 'dag', nodes: [{ id: 'home', label: '首页' }], edges: [] },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(published.ok, true, published.detail)
  const ref = `diagram:ui-delivery@v${published.result?.version ?? published.version ?? 1}`

  const submitted = app.runtime.submitResult({
    taskId,
    artifactRefs: [ref],
    checksPassed: true,
  }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  const snapshot = app.runtime.getStatus(project.runId)
  const task = snapshot.tasks.find((item) => item.taskId === taskId)
  const executionId = task.executionId
  if (task.state === 'review') {
    app.runtime.settleExecution(project.runId, taskId, executionId, { status: 'finished', code: 0, detail: '夹具交卷' })
    const reviewed = app.runtime.submitReview({
      taskId,
      verdict: 'pass',
      reason: '界面稿通过',
      evidenceRefs: [ref],
    }, project.runId, { kind: 'user', id: 'local-owner' })
    assert.equal(reviewed.ok, true, reviewed.detail)
  }
  writeFileSync(join(work, 'release-acp'), '1', 'utf8')

  const read = await waitFor(() => {
    const out = app.readSession(session.id)
    const message = out?.session?.messages?.find((m) => m.role === 'user' && m.turnId === sent.turnId)
    const card = message?.delegations?.find((item) => item.taskId === taskId)
    return card?.review?.verdict === 'pass' ? card : null
  }, { label: 'delivered and reviewed card' })
  assert.equal(read.state, 'completed')
  assert.equal(read.artifacts.length, 1)
  assert.equal(read.artifacts[0].ref, ref)
  assert.equal(read.artifacts[0].version, Number(ref.split('@v')[1]))
  assert.equal(read.review.verdict, 'pass')
  assert.equal(read.result.summary, task.result?.summary ?? read.result.summary)
})

test('phase 5 chat card keeps the pinned diagram and evidence through review rework', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')
  writeDelegateArgs(work, delegateArgs({ title: '统一聊天交付' }))

  const { parsed, sent } = await sendAndCollect(app, session.id, '统一聊天里同时看进度、架构图和证据。')
  const receipt = parsed.results[0]
  assert.equal(receipt.status, 'dispatched')
  const taskId = receipt.taskId
  const cardOf = () => {
    const out = app.readSession(session.id)
    const message = out?.session?.messages?.find((m) => m.role === 'user' && m.turnId === sent.turnId)
    return { out, message, card: message?.delegations?.find((item) => item.taskId === taskId) }
  }

  const v1 = app.runtime.publishViewObject(project.runId, {
    id: 'chat-architecture',
    type: 'diagram',
    title: '统一聊天架构 v1',
    expectedVersion: 0,
    taskId,
    data: {
      layout: 'dag',
      semanticKind: 'snapshot',
      nodes: [{ id: 'chat', label: '统一聊天' }, { id: 'runtime', label: 'Team Runtime' }],
      edges: [{ from: 'chat', to: 'runtime' }],
    },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(v1.ok, true, v1.detail)
  const refV1 = `diagram:chat-architecture@v1`
  writeFileSync(join(work, 'chat-v1-proof.md'), 'v1 proof', 'utf8')
  const submittedV1 = app.runtime.submitResult({
    taskId,
    artifactRefs: [refV1, 'chat-v1-proof.md'],
    checksPassed: true,
    needsReview: true,
    summary: '执行者自述：v1 已完成聊天内展示。',
  }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submittedV1.ok, true, submittedV1.detail)
  let snapshot = app.runtime.getStatus(project.runId)
  let task = snapshot.tasks.find((item) => item.taskId === taskId)
  assert.equal(task.state, 'review')
  const executionV1 = task.executionId
  const verificationV1 = app.runtime.recordVerificationGate(project.runId, {
    taskId,
    executionId: executionV1,
    result: { ok: true, command: 'npm test', exitCode: 0, durationMs: 1200, output: 'v1 all green' },
  }, { kind: 'runtime', id: 'verification-gate' })
  assert.equal(verificationV1.ok, true, verificationV1.detail)

  // 交付之后发布 v2：旧交付仍必须钉在 v1。
  const v2 = app.runtime.publishViewObject(project.runId, {
    id: 'chat-architecture',
    type: 'diagram',
    title: '统一聊天架构 v2',
    expectedVersion: 1,
    taskId,
    data: {
      layout: 'dag',
      semanticKind: 'snapshot',
      nodes: [{ id: 'chat', label: '统一聊天 v2' }, { id: 'runtime', label: 'Team Runtime v2' }],
      edges: [{ from: 'chat', to: 'runtime' }],
    },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(v2.ok, true, v2.detail)
  assert.equal(snapshot.viewObjects.find((view) => view.id === 'chat-architecture').version, 1)

  let { card } = cardOf()
  assert.ok(card, '原用户消息下必须有委派卡')
  assert.equal(card.state, 'review')
  assert.equal(card.result.resultId, task.result.resultId)
  assert.equal(card.result.artifactRefs[0], refV1)
  assert.equal(card.artifacts[0].ref, refV1)
  assert.equal(card.artifacts[0].version, 1)
  assert.equal(card.artifacts.some((artifact) => artifact.kind === 'file' && artifact.label === 'chat-v1-proof.md'), true)
  assert.equal(card.diagrams.length, 1)
  assert.equal(card.diagrams[0].ref, refV1)
  assert.equal(card.diagrams[0].title, '统一聊天架构 v1')
  assert.equal(card.diagrams[0].source, '本任务交付')
  assert.equal(card.diagrams[0].data, undefined, '首屏卡片不能携带图表正文')
  assert.equal(card.diagrams[0].nodes, undefined)
  assert.equal(card.verification.command, 'npm test')
  assert.equal(card.verification.exitCode, 0)
  assert.equal(card.verification.ok, true)
  const pendingRows = buildDelegationEvidence(card)
  assert.equal(pendingRows.rows.length, 1)
  assert.equal(pendingRows.current.stateLabel, '待审查')
  assert.equal(pendingRows.current.review, null)
  assert.equal(pendingRows.current.artifacts[0].ref, refV1)

  const fixedV1 = app.readViewObject(session.id, { id: 'chat-architecture', version: 1 })
  assert.equal(fixedV1.ok, true, fixedV1.detail)
  assert.equal(fixedV1.title, '统一聊天架构 v1')
  assert.equal(fixedV1.data.nodes[0].label, '统一聊天')
  const fixedV2 = app.readViewObject(session.id, { id: 'chat-architecture', version: 2 })
  assert.equal(fixedV2.ok, true, fixedV2.detail)
  assert.equal(fixedV2.title, '统一聊天架构 v2')
  const missing = app.readViewObject(session.id, { id: 'chat-architecture', version: 99 })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')

  // 展开图表、重复读取与跳转项目页都只读事实：不产生新消息、也不启动执行。
  const beforeRead = app.readSession(session.id)
  const beforeSnapshot = app.runtime.getStatus(project.runId)
  for (let index = 0; index < 4; index += 1) {
    const current = app.readViewObject(session.id, { id: 'chat-architecture', version: 1 })
    assert.equal(current.ok, true)
  }
  const afterRead = app.readSession(session.id)
  const afterSnapshot = app.runtime.getStatus(project.runId)
  assert.equal(afterRead.session.messages.length, beforeRead.session.messages.length)
  assert.equal(afterSnapshot.executions.length, beforeSnapshot.executions.length)

  app.runtime.settleExecution(project.runId, taskId, executionV1, { status: 'finished', code: 0, detail: 'v1 交卷' })
  const failed = app.runtime.submitReview({
    taskId,
    verdict: 'fail',
    reason: '需要补充固定版本跳转证据',
    evidenceRefs: [refV1],
  }, project.runId, { kind: 'user', id: 'local-owner' })
  assert.equal(failed.ok, true, failed.detail)
  ;({ card } = cardOf())
  assert.equal(card.state, 'pending')
  assert.equal(card.review.verdict, 'fail')
  assert.equal(card.review.resultId, card.result.resultId)
  assert.equal(card.diagrams[0].ref, refV1)
  assert.equal(resolveDelegationState(card).label, '返工中')
  assert.match(buildDelegationEvidence(card).current.review.reason, /固定版本/)

  const startedAgain = app.runtime.startExecution(project.runId, taskId, {
    executionId: 'exec-chat-rework-1',
    memberId: 'antigravity',
    connectorId: 'antigravity',
    commandId: 'test-chat-rework-start',
    dispatchedBy: { kind: 'member', id: 'codex', role: 'commander' },
    writeScope: work,
  })
  assert.equal(startedAgain.ok, true, startedAgain.detail)
  const v3 = app.runtime.publishViewObject(project.runId, {
    id: 'chat-architecture',
    type: 'diagram',
    title: '统一聊天架构 v3',
    expectedVersion: 2,
    taskId,
    data: {
      layout: 'dag',
      semanticKind: 'snapshot',
      nodes: [{ id: 'chat', label: '统一聊天 v3' }, { id: 'runtime', label: 'Team Runtime v3' }],
      edges: [{ from: 'chat', to: 'runtime' }],
    },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(v3.ok, true, v3.detail)
  const refV3 = 'diagram:chat-architecture@v3'
  const submittedV3 = app.runtime.submitResult({
    taskId,
    artifactRefs: [refV3],
    checksPassed: true,
    needsReview: true,
    summary: '执行者自述：v3 已补齐固定版本跳转。',
  }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submittedV3.ok, true, submittedV3.detail)
  const verificationV3 = app.runtime.recordVerificationGate(project.runId, {
    taskId,
    executionId: 'exec-chat-rework-1',
    result: { ok: true, command: 'npm test', exitCode: 0, durationMs: 980, output: 'v3 all green' },
  }, { kind: 'runtime', id: 'verification-gate' })
  assert.equal(verificationV3.ok, true, verificationV3.detail)
  app.runtime.settleExecution(project.runId, taskId, 'exec-chat-rework-1', { status: 'finished', code: 0, detail: 'v3 交卷' })
  const passed = app.runtime.submitReview({
    taskId,
    verdict: 'pass',
    reason: '固定版本与项目跳转一致',
    evidenceRefs: [refV3],
  }, project.runId, { kind: 'user', id: 'local-owner' })
  assert.equal(passed.ok, true, passed.detail)

  ;({ out: snapshot, card } = cardOf())
  assert.equal(card.state, 'completed')
  assert.equal(card.result.artifactRefs[0], refV3)
  assert.equal(card.review.verdict, 'pass')
  assert.equal(card.diagrams[0].ref, refV3)
  assert.equal(card.verification.command, 'npm test')
  assert.equal(card.verification.executionId, 'exec-chat-rework-1')
  assert.equal(card.history.length, 1)
  assert.equal(card.history[0].artifacts[0].ref, refV1)
  assert.equal(card.history[0].verification.command, 'npm test')
  assert.equal(card.history[0].review.verdict, 'fail')
  assert.equal(card.history[0].review.resultId, card.history[0].resultId)
  const finalRows = buildDelegationEvidence(card)
  assert.equal(finalRows.rows.length, 2)
  assert.equal(finalRows.current.resultId, card.result.resultId)
  assert.equal(finalRows.current.review.verdict, 'pass')
  assert.equal(finalRows.history[0].resultId, card.history[0].resultId)
  assert.equal(finalRows.history[0].review.verdict, 'fail')

  // 历史图表仍可用同一个受管读取入口打开，不会改读最新 v3。
  const oldRead = app.readViewObject(session.id, { id: 'chat-architecture', version: 1 })
  assert.equal(oldRead.ok, true)
  assert.equal(oldRead.title, '统一聊天架构 v1')

  const removed = app.updateRoster(project.projectId, {
    commander: 'cursor', workers: ['antigravity'], reviewers: [],
  })
  assert.equal(removed.ok, true, removed.detail)
  const denied = app.readViewObject(session.id, { id: 'chat-architecture', version: 1 })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'unauthorized')
  const stillVisible = cardOf().card
  assert.equal(stillVisible.artifacts[0].ref, refV3, '失去席位后历史事实仍可见，但正文读取被拒绝')

  const otherProject = app.createProject({
    name: '另一个项目',
    cwd: work,
    roster: { commander: 'codex', workers: ['antigravity'], reviewers: [] },
  })
  assert.equal(otherProject.ok, true, otherProject.detail)
  const otherSession = openCommander(app, otherProject.project, work)
  const crossProject = app.readViewObject(otherSession.id, { id: 'chat-architecture', version: 1 })
  assert.equal(crossProject.ok, false)
  assert.equal(crossProject.code, 'not_found', '跨项目会话不能取得本项目成果正文')

  writeFileSync(join(work, 'release-acp'), '1', 'utf8')
})

test('a restarted desktop keeps the pinned diagram and evidence on the original message', async (t) => {
  const { root, work, stateDir, app, project, bin } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')
  writeDelegateArgs(work, delegateArgs({ title: '重启后的固定版本' }))
  const { parsed, sent } = await sendAndCollect(app, session.id, '重启后仍要看到同一张架构图。')
  const taskId = parsed.results[0].taskId
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'restart-architecture',
    type: 'diagram',
    title: '重启架构 v1',
    expectedVersion: 0,
    taskId,
    data: { layout: 'dag', nodes: [{ id: 'chat', label: '聊天' }], edges: [] },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(published.ok, true, published.detail)
  const ref = 'diagram:restart-architecture@v1'
  const submitted = app.runtime.submitResult({
    taskId,
    artifactRefs: [ref],
    checksPassed: true,
    needsReview: true,
    summary: '执行者自述：重启前交付。',
  }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  const executionId = app.runtime.getStatus(project.runId).tasks.find((item) => item.taskId === taskId).executionId
  app.runtime.settleExecution(project.runId, taskId, executionId, { status: 'finished', code: 0, detail: '交卷' })
  const reviewed = app.runtime.submitReview({
    taskId, verdict: 'pass', reason: '通过', evidenceRefs: [ref],
  }, project.runId, { kind: 'user', id: 'local-owner' })
  assert.equal(reviewed.ok, true, reviewed.detail)
  writeFileSync(join(work, 'release-acp'), '1', 'utf8')

  await app.sessionManager.closeAll()
  app.dispose()
  await new Promise((r) => setTimeout(r, 300))
  const app2 = createDesktopApp({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    config: {
      codexBin: bin.exe,
      antigravityBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
  })
  t.after(async () => {
    try { await app2.sessionManager.closeAll() } catch { /* ignore */ }
    try { app2.dispose() } catch { /* ignore */ }
  })
  const reopened = await waitFor(() => {
    const out = app2.readSession(session.id)
    const message = out?.session?.messages?.find((item) => item.role === 'user' && item.turnId === sent.turnId)
    const card = message?.delegations?.find((item) => item.taskId === taskId)
    return card?.diagrams?.length ? card : null
  }, { label: 'reopened phase 5 card' })
  assert.equal(reopened.diagrams[0].ref, ref)
  assert.equal(reopened.artifacts[0].ref, ref)
  assert.equal(reopened.result.artifactRefs[0], ref)
  assert.equal(buildDelegationEvidence(reopened).current.review.verdict, 'pass')
  const fixed = app2.readViewObject(session.id, { id: 'restart-architecture', version: 1 })
  assert.equal(fixed.ok, true, fixed.detail)
  assert.equal(fixed.title, '重启架构 v1')
})

test('project tab desk session resolves from runtime binding after restart', async (t) => {
  const { root, work, stateDir, app, project, bin } = setup(t, {
    roster: { commander: 'codex', workers: ['doubao'], reviewers: ['opencode'] },
    name: '重启租约验收',
  })
  assert.equal(project.sessionId.startsWith('desk-'), true)
  const before = app.sessionInfo(project.sessionId)
  assert.equal(before.ok, true, before.detail)
  assert.equal(before.projectId, project.projectId)
  assert.equal(before.snapshot.teamSessionId, project.runId)
  assert.equal(app.agentLease.leaseOf('doubao').projectId, project.projectId)

  await app.sessionManager.closeAll()
  app.dispose()
  await new Promise((r) => setTimeout(r, 300))
  const app2 = createDesktopApp({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    config: {
      codexBin: bin.exe,
      antigravityBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
  })
  t.after(async () => {
    try { await app2.sessionManager.closeAll() } catch { /* ignore */ }
    try { app2.dispose() } catch { /* ignore */ }
  })

  const reopened = app2.sessionInfo(project.sessionId)
  assert.equal(reopened.ok, true, reopened.detail)
  assert.equal(reopened.projectId, project.projectId)
  assert.equal(reopened.roleKind, 'commander')
  assert.equal(reopened.teamId, project.teamId)
  assert.equal(reopened.snapshot.teamSessionId, project.runId)
  assert.equal(app2.agentLease.leaseOf('doubao').projectId, project.projectId)
  assert.equal(app2.agentLease.leaseOf('opencode').projectId, project.projectId)
})

test('a dependent task card can show a fixed diagram handed off by its prerequisite', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')

  const prereq = createRuntimeTask(app, project, { title: '前置架构交接', preferredMemberId: 'kiro' })
  const started = app.runtime.startExecution(project.runId, prereq, {
    executionId: 'exec-prereq-diagram',
    memberId: 'kiro',
    connectorId: 'kiro',
    commandId: 'test-prereq-diagram-start',
    dispatchedBy: { kind: 'member', id: 'codex', role: 'commander' },
    writeScope: work,
  })
  assert.equal(started.ok, true, started.detail)
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'handoff-architecture',
    type: 'diagram',
    title: '交接架构 v1',
    expectedVersion: 0,
    taskId: prereq,
    data: { layout: 'dag', nodes: [{ id: 'handoff', label: '交接' }], edges: [] },
  }, { kind: 'member', id: 'kiro', role: 'worker' })
  assert.equal(published.ok, true, published.detail)
  const ref = 'diagram:handoff-architecture@v1'
  const submitted = app.runtime.submitResult({
    taskId: prereq,
    artifactRefs: [ref],
    checksPassed: true,
    needsReview: true,
    summary: '前置任务交付架构图。',
  }, project.runId, { kind: 'member', id: 'kiro', role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  app.runtime.settleExecution(project.runId, prereq, 'exec-prereq-diagram', { status: 'finished', code: 0, detail: '前置交卷' })
  const reviewed = app.runtime.submitReview({
    taskId: prereq, verdict: 'pass', reason: '前置通过', evidenceRefs: [ref],
  }, project.runId, { kind: 'user', id: 'local-owner' })
  assert.equal(reviewed.ok, true, reviewed.detail)

  writeDelegateArgs(work, delegateArgs({ dependsOn: [prereq], title: '沿用前置架构' }))
  const run = await sendAndCollect(app, session.id, '按前置架构继续实现。')
  const taskId = run.parsed.results[0].taskId
  const card = app.readSession(session.id).session.messages
    .find((item) => item.turnId === run.sent.turnId).delegations
    .find((item) => item.taskId === taskId)
  assert.equal(card.diagrams.length, 1)
  assert.equal(card.diagrams[0].ref, ref)
  assert.equal(card.diagrams[0].sourceTaskId, prereq)
  assert.match(card.diagrams[0].source, /前置任务「前置架构交接」/)
  writeFileSync(join(work, 'release-acp'), '1', 'utf8')
})

test('chat reducer keeps binding requests on their own message and ignores other sessions', () => {
  const base = { id: 'sess-1', messages: [{ id: 'msg-1', role: 'user', turnId: 't1', text: '分工' }] }
  const requested = applySessionEvent(base, {
    type: 'binding.requested', sessionId: 'sess-1', turnId: 't1', messageId: 'msg-1',
    request: { requestId: 'bind-1', status: 'pending', candidates: [{ projectId: 'p1' }] },
  })
  assert.equal(requested.messages[0].bindingRequest.requestId, 'bind-1')
  const applied = applySessionEvent(requested, {
    type: 'binding.applied', sessionId: 'sess-1', turnId: 't1', messageId: 'msg-1',
    request: { requestId: 'bind-1', status: 'applied', result: { projectSessionId: 'sess-2' } },
  })
  assert.equal(applied.messages[0].bindingRequest.status, 'applied')
  const foreign = applySessionEvent(applied, {
    type: 'binding.applied', sessionId: 'sess-other', messageId: 'msg-1',
    request: { requestId: 'bind-1', status: 'pending' },
  })
  assert.equal(foreign, applied, '其他会话的事件不得改写本会话')

  const legacy = applySessionEvent({ id: 'sess-old', messages: [{ id: 'm', role: 'user', turnId: 't0', text: '旧会话' }] }, {
    type: 'delegation.updated', sessionId: 'sess-old', cards: [],
  })
  assert.equal(legacy.messages[0].delegations, undefined)
})

test('auto cascade never substitutes another worker when the named member is unavailable', async (t) => {
  const { work, app, project } = setup(t, { roster: { commander: 'codex', workers: ['antigravity', 'cursor', 'kiro'], reviewers: [] } })
  approveProjectPlan(app, project)
  const prereq = createRuntimeTask(app, project, { title: '前置任务' })
  const named = createRuntimeTask(app, project, { title: '点名缺席', dependsOn: [prereq], preferredMemberId: 'ghost-worker' })
  const completed = startAndCompleteTask(app, project, work, prereq, 'kiro', 'exec-prereq-3')
  assert.equal(completed.state, 'completed')
  const cascaded = await app.cascadePendingTasks(project.runId, project.sessionId)
  assert.deepEqual(cascaded, [])
  const snapshot = app.runtime.getStatus(project.runId)
  const waiting = snapshot.tasks.find((task) => task.taskId === named)
  assert.equal(waiting.state, 'pending')
  assert.equal(waiting.preferredMemberId, 'ghost-worker')
  assert.equal(snapshot.executions.some((item) => item.taskId === named), false)
  assert.equal(snapshot.executions.some((item) => item.taskId === named && item.memberId === 'cursor'), false)
})

test('a write task runs the worker inside the recorded isolated worktree', async (t) => {
  const { work, app, project } = setup(t, { git: true })
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeDelegateArgs(work, delegateArgs({ memberId: 'antigravity', title: '界面实现' }))

  const { parsed } = await sendAndCollect(app, session.id, '界面实现交给 Antigravity。')
  const receipt = parsed.results[0]
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.equal(receipt.status, 'dispatched')

  const snapshot = app.runtime.getStatus(project.runId)
  const task = snapshot.tasks.find((item) => item.taskId === receipt.taskId)
  const execution = snapshot.executions.find((item) => item.taskId === task.taskId)
  assert.ok(execution?.worktree?.path, JSON.stringify(execution))
  assert.notEqual(resolve(execution.worktree.path).toLowerCase(), resolve(work).toLowerCase())
  assert.equal(resolve(execution.writeScope).toLowerCase(), resolve(execution.worktree.path).toLowerCase())

  const runLog = await waitFor(() => {
    const entries = readdirSync(execution.worktree.path)
    const file = entries.find((name) => name.startsWith('acp-run-'))
    return file ? JSON.parse(readFileSync(join(execution.worktree.path, file), 'utf8')) : null
  }, { label: 'worker cwd in worktree' })
  assert.equal(resolve(runLog.cwd).toLowerCase(), resolve(execution.worktree.path).toLowerCase())
  assert.notEqual(resolve(runLog.cwd).toLowerCase(), resolve(work).toLowerCase())
})

test('two commander chats in one project keep their cards on their own turns', async (t) => {
  const { work, app, project } = setup(t)
  const sessionA = openCommander(app, project, work)
  approveProjectPlan(app, project)
  const openedB = app.sessionManager.openOrCreate({
    agentId: 'codex', scope: 'project', projectId: project.projectId, roleKind: 'commander', cwd: work, forceNew: true,
  })
  assert.equal(openedB.ok, true, openedB.detail)
  const sessionB = openedB.session
  assert.notEqual(sessionA.id, sessionB.id)

  writeDelegateArgs(work, delegateArgs({ memberId: 'antigravity', title: '前端与审美' }))
  const runA = await sendAndCollect(app, sessionA.id, '会话 A：前端交给 Antigravity。')
  const taskA = runA.parsed.results[0].taskId

  writeDelegateArgs(work, delegateArgs({ memberId: 'cursor', title: '架构梳理', objective: '输出架构说明。' }))
  const runB = await sendAndCollect(app, sessionB.id, '会话 B：架构交给 Cursor。')
  const taskB = runB.parsed.results[0].taskId
  assert.notEqual(taskA, taskB)

  const readA = app.readSession(sessionA.id)
  const cardsA = readA.session.messages.flatMap((m) => m.delegations ?? [])
  assert.deepEqual(cardsA.map((card) => card.taskId), [taskA])
  assert.equal(readA.session.messages.find((m) => m.turnId === runA.sent.turnId).delegations[0].turnId, runA.sent.turnId)

  const readB = app.readSession(sessionB.id)
  const cardsB = readB.session.messages.flatMap((m) => m.delegations ?? [])
  assert.deepEqual(cardsB.map((card) => card.taskId), [taskB])
  assert.equal(readB.session.messages.find((m) => m.turnId === runB.sent.turnId).delegations[0].turnId, runB.sent.turnId)
})

test('a restarted desktop rebuilds the same delegation card from persisted state', async (t) => {
  const { root, work, stateDir, app, project, bin } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeDelegateArgs(work, delegateArgs({ title: '重启后仍在' }))
  const { parsed, sent } = await sendAndCollect(app, session.id, '重启前发起委派。')
  const taskId = parsed.results[0].taskId
  assert.ok(taskId)

  await app.sessionManager.closeAll()
  app.dispose()
  await new Promise((r) => setTimeout(r, 300))

  const app2 = createDesktopApp({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    config: {
      codexBin: bin.exe,
      antigravityBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
  })
  t.after(async () => {
    try { await app2.sessionManager.closeAll() } catch { /* ignore */ }
    try { app2.dispose() } catch { /* ignore */ }
  })

  const out = await waitFor(() => {
    const read = app2.readSession(session.id)
    const message = read?.session?.messages?.find((m) => m.role === 'user' && m.turnId === sent.turnId)
    return message?.delegations?.some((card) => card.taskId === taskId) ? read : null
  }, { label: 'rebuilt delegation card' })
  const message = out.session.messages.find((m) => m.role === 'user' && m.turnId === sent.turnId)
  assert.equal(message.text, '重启前发起委派。')
  assert.equal(message.delegations.length, 1)
  assert.equal(message.delegations[0].taskId, taskId)
  assert.ok(message.delegations[0].state, '重启后卡片必须保留实际状态')
})

test('delegation card is projected onto the originating user message and keeps one task id', async (t) => {
  const { work, app, project } = setup(t)
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeDelegateArgs(work, delegateArgs())

  const { parsed, sent } = await sendAndCollect(app, session.id, '你梳理架构，前端和审美交给 Antigravity。')
  assert.equal(parsed.results[0].status, 'dispatched')
  const taskId = parsed.results[0].taskId

  const read = app.readSession(session.id)
  assert.equal(read.ok, true, read.detail)
  const userMessage = read.session.messages.find((m) => m.role === 'user' && m.turnId === sent.turnId)
  assert.ok(userMessage, '必须找到发起轮次的原消息')
  assert.equal(userMessage.delegations.length, 1)
  const card = userMessage.delegations[0]
  assert.equal(card.taskId, taskId)
  assert.equal(card.memberId, 'antigravity')
  assert.equal(card.turnId, sent.turnId)
  assert.ok(['running', 'review'].includes(card.state), `unexpected card state ${card.state}`)
  assert.equal(card.projectId, project.projectId)

  // reducer：同一 taskId 只保留一张卡，迟到的旧状态不能倒退。
  let ui = { id: session.id, messages: [{ id: userMessage.id, role: 'user', turnId: sent.turnId, delegations: [card] }] }
  ui = applySessionEvent(ui, {
    type: 'delegation.updated', sessionId: session.id,
    cards: [{ ...card, state: 'completed', updatedAt: '2099-01-01T00:00:00.000Z' }],
  })
  ui = applySessionEvent(ui, {
    type: 'delegation.updated', sessionId: session.id,
    cards: [{ ...card, state: 'running', updatedAt: '2000-01-01T00:00:00.000Z' }],
  })
  assert.equal(ui.messages[0].delegations.length, 1)
  assert.equal(ui.messages[0].delegations[0].state, 'completed')
})

test('delegate_task rejects free sessions, non-commander roles, removed commanders and removed worker seats', async (t) => {
  const { work, app, project } = setup(t)

  // 自由会话：只有项目选择工具；直接调用 delegate_task 被服务端拒绝，项目里没有任务。
  const hub = app.sessionManager.openOrCreate({ agentId: 'codex', scope: 'hub', cwd: work })
  assert.equal(hub.ok, true, hub.detail)
  writeDelegateArgs(work, delegateArgs())
  const hubRun = await sendAndCollect(app, hub.session.id, '在自由会话里直接委派。')
  assert.equal(hubRun.parsed.results.length, 1)
  assert.equal(hubRun.parsed.results[0].ok, false)
  assert.equal(hubRun.parsed.results[0].code, 'unauthorized')
  assert.ok(hubRun.parsed.tools.includes('request_project_binding'))
  assert.equal(hubRun.parsed.tools.includes('delegate_task'), false)
  assert.equal(app.runtime.getStatus(project.runId).tasks.length, 0)

  // 角色门禁：worker / reviewer / 无绑定的 scope 都不能执行 delegate_task。
  for (const roleKind of ['worker', 'reviewer', null]) {
    const out = await executeMemberToolCall({}, roleKind ? { roleKind, memberId: 'm1' } : { memberId: 'm1' }, 'delegate_task', delegateArgs(), {
      delegateTask: async () => ({ ok: true }),
    })
    assert.equal(out.ok, false)
    assert.equal(out.code, 'unauthorized', `role=${roleKind}`)
  }

  // 旧指挥者会话：项目席位改派后，同一持久会话的下一轮必须被服务端拒绝。
  const session = openCommander(app, project, work)
  approveProjectPlan(app, project)
  writeDelegateArgs(work, delegateArgs())
  const first = await sendAndCollect(app, session.id, '第一轮：交给 Antigravity。')
  assert.equal(first.parsed.results[0].status, 'dispatched')

  const reassigned = app.updateRoster(project.projectId, {
    commander: 'cursor', workers: ['antigravity', 'codex'], reviewers: [],
  })
  assert.equal(reassigned.ok, true, reassigned.detail)
  const before = app.runtime.getStatus(project.runId).tasks.length
  writeDelegateArgs(work, delegateArgs({ title: '已被移出后的调用' }))
  const denied = await sendAndCollect(app, session.id, '第二轮：再派一个任务。', 2)
  assert.equal(denied.parsed.results[0].ok, false)
  assert.equal(denied.parsed.results[0].code, 'unauthorized')
  assert.equal(app.runtime.getStatus(project.runId).tasks.length, before, '失去席位后不得再创建任务')

  // 恢复指挥者后，把 Antigravity 移出工作者席位：点名成员不可用要拒绝，且不换人启动。
  const restored = app.updateRoster(project.projectId, {
    commander: 'codex', workers: ['cursor'], reviewers: [],
  })
  assert.equal(restored.ok, true, restored.detail)
  const executionsBefore = app.runtime.getStatus(project.runId).executions.length
  writeDelegateArgs(work, delegateArgs({ title: '已移出工作者席位' }))
  const missing = await sendAndCollect(app, session.id, '第三轮：仍然交给 Antigravity。', 3)
  assert.equal(missing.parsed.results[0].ok, false)
  assert.equal(missing.parsed.results[0].code, 'invalid')
  assert.match(String(missing.parsed.results[0].detail), /worker seat/)
  const after = app.runtime.getStatus(project.runId)
  assert.equal(after.executions.length, executionsBefore, '点名成员缺席时不得启动其他成员')
  assert.equal(after.tasks.some((task) => task.title === '已移出工作者席位'), false)
})
