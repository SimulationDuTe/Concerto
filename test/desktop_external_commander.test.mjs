/**
 * 第六步验收：项目级对外指挥 MCP。
 *
 * 从真实 HTTP 协议入口发送 initialize / tools/list / tools/call；
 * 项目、任务和成果仍由 Team Runtime 产生，测试不直接调用外部工具的返回构造器。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createDesktopServer } from '../packages/concerto-core/desktop/desktop_server.mjs'

const quiet = { info() {}, warn() {}, error() {} }

const ACP_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined || msg.method === undefined) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity-external-mock', version: '1.0.0' }, agentCapabilities: {} } })
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'external-agy-session-1' } })
  if (msg.method === 'session/load') return send({ id: msg.id, result: {} })
  if (msg.method === 'session/prompt') {
    const hold = path.join(process.cwd(), 'hold-acp')
    const release = path.join(process.cwd(), 'release-acp')
    if (fs.existsSync(hold)) {
      const deadline = Date.now() + 20000
      const wait = () => {
        if (fs.existsSync(release) || Date.now() > deadline) { done(); return }
        setTimeout(wait, 40)
      }
      wait()
      return undefined
    }
    done()
  }
  function done() {
    try {
      fs.writeFileSync(path.join(process.cwd(), 'external-acp-run-' + process.pid + '.json'), JSON.stringify({ cwd: process.cwd(), params: msg.params }))
    } catch { /* ignore */ }
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'external worker received assignment' } } } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  return send({ id: msg.id, result: {} })
})
`

function makeNodeCopy() {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-external-bin-'))
  const exe = join(dir, 'agent-runtime.exe')
  try {
    linkSync(process.execPath, exe)
  } catch {
    copyFileSync(process.execPath, exe)
  }
  return { dir, exe }
}

function approveProjectPlan(app, project) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: 'plan-main',
    type: 'diagram',
    title: '交付计划',
    data: { layout: 'dag', semanticKind: 'blueprint', nodes: [{ id: 'arch', label: '架构' }], edges: [] },
  }, actor)
  assert.equal(published.ok, true, published.detail)
  const snapshot = app.runtime.getStatus(project.runId)
  const proposed = app.runtime.submit({
    decisionId: 'external-test-plan-propose',
    expectedPlanRevision: snapshot.planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan-main', planVersion: 1 },
  }, project.runId, actor)
  assert.equal(proposed.ok, true, proposed.detail)
  const approved = app.runtime.approvePlan(project.runId, {
    proposalId: proposed.result.proposalId,
    commandId: 'external-test-plan-approve',
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(approved.ok, true, approved.detail)
}

async function setup(t) {
  const root = mkdtempSync(join(os.tmpdir(), 'concerto-external-'))
  const work = join(root, 'work')
  const stateDir = join(root, 'state')
  mkdirSync(work, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const bin = makeNodeCopy()
  writeFileSync(join(work, 'acp'), ACP_SCRIPT, 'utf8')
  writeFileSync(join(work, 'hold-acp'), '1', 'utf8')
  const server = await createDesktopServer({
    stateDir,
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    authToken: 'desktop-test-token',
    config: {
      codexBin: bin.exe,
      antigravityBin: bin.exe,
      cursorBin: bin.exe,
      defaultCwd: work,
    },
  })
  t.after(async () => {
    try { await server.close() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
    try { rmSync(bin.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* ignore */ }
  })
  return { root, work, stateDir, bin, server }
}

const desktopHeaders = (server) => ({
  'content-type': 'application/json',
  'x-concerto-token': server.authToken,
})

async function createProject(server, name, cwd) {
  const out = await server.app.createProject({ name, cwd, roster: { commander: 'codex', workers: ['antigravity', 'cursor'], reviewers: [] } })
  assert.equal(out.ok, true, out.detail)
  return out.project
}

async function createGrant(server, projectId, displayName) {
  const res = await fetch(`${server.url}/concerto/desktop/projects/${encodeURIComponent(projectId)}/external-commanders`, {
    method: 'POST',
    headers: desktopHeaders(server),
    body: JSON.stringify({ displayName }),
  })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true)
  const entry = Object.values(body.config.mcpServers)[0]
  const credentialArg = entry.args.find((arg) => arg.startsWith('--credential-file='))
  assert.ok(credentialArg)
  const credential = JSON.parse(readFileSync(credentialArg.slice('--credential-file='.length), 'utf8'))
  return { ...body.grant, config: body.config, token: credential.token }
}

async function rpc(server, token, body) {
  const res = await fetch(`${server.url}/concerto/external-mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function initialize(server, token) {
  const init = await rpc(server, token, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
  })
  assert.equal(init.status, 200)
  assert.equal(init.body?.result?.serverInfo?.name, 'concerto-external-commander')
  const ready = await rpc(server, token, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  assert.equal(ready.status, 204)
}

async function callTool(server, token, name, args, id = 10) {
  return rpc(server, token, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
}

async function proxyCalls(config, messages) {
  const entry = Object.values(config.mcpServers)[0]
  const child = spawn(process.execPath, entry.args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = ''
  const queue = []
  const waiters = []
  const push = (line) => {
    if (!line.trim()) return
    const value = JSON.parse(line)
    if (waiters.length > 0) waiters.shift()(value)
    else queue.push(value)
  }
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString()
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      push(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  })
  const next = () => new Promise((resolveNext) => {
    if (queue.length > 0) resolveNext(queue.shift())
    else waiters.push(resolveNext)
  })
  const results = []
  try {
    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`)
      results.push(await next())
    }
    return results
  } finally {
    child.kill()
  }
}

test('phase 6 external commander exposes four tools through a separate authenticated endpoint', async (t) => {
  const { server, work, stateDir } = await setup(t)
  const project = await createProject(server, '对外指挥 A', work)
  const grant = await createGrant(server, project.projectId, 'Muse Code')

  const listRes = await fetch(`${server.url}/concerto/desktop/projects/${encodeURIComponent(project.projectId)}/external-commanders`, {
    headers: desktopHeaders(server),
  })
  const listText = await listRes.text()
  assert.equal(listRes.status, 200)
  assert.ok(listText.includes(grant.grantId))
  assert.ok(!listText.includes(grant.token))
  const configRes = await fetch(`${server.url}/concerto/desktop/projects/${encodeURIComponent(project.projectId)}/external-commanders/${encodeURIComponent(grant.grantId)}/config`, {
    headers: desktopHeaders(server),
  })
  const configBody = await configRes.json()
  assert.equal(configBody.ok, true)
  assert.ok(configBody.config.mcpServers)
  assert.ok(!JSON.stringify(configBody).includes(grant.token))
  const externalHub = JSON.parse(readFileSync(join(stateDir, 'external-hub.json'), 'utf8'))
  assert.equal(typeof externalHub.url, 'string')
  assert.equal(Object.prototype.hasOwnProperty.call(externalHub, 'token'), false)

  const missing = await rpc(server, '', { jsonrpc: '2.0', id: 0, method: 'tools/list' })
  assert.equal(missing.status, 401)
  const invalid = await rpc(server, 'not-a-token', { jsonrpc: '2.0', id: 0, method: 'tools/list' })
  assert.equal(invalid.status, 401)

  await initialize(server, grant.token)
  const listed = await rpc(server, grant.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.result.tools.map((tool) => tool.name).sort(), ['delegate_task', 'get_task_status', 'list_members', 'read_artifact'])

  const proxy = await proxyCalls(grant.config, [
    { jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-fixture', version: '1' } } },
    { jsonrpc: '2.0', id: 21, method: 'tools/list' },
  ])
  assert.equal(proxy[0]?.result?.serverInfo?.name, 'concerto-external-commander')
  assert.deepEqual(proxy[1]?.result?.tools?.map((tool) => tool.name).sort(), ['delegate_task', 'get_task_status', 'list_members', 'read_artifact'])

  const members = await callTool(server, grant.token, 'list_members', {})
  assert.equal(members.body.result.isError, false)
  assert.equal(members.body.result.structuredContent.projectId, project.projectId)
  assert.ok(members.body.result.structuredContent.members.some((member) => member.memberId === 'antigravity' && member.canDelegate))

  const waiting = await callTool(server, grant.token, 'delegate_task', {
    requestId: 'req-approval-1',
    memberId: 'antigravity',
    title: '外部发起的前端任务',
    objective: '完成固定版本页面',
    acceptance: ['页面可打开', '版本可追溯'],
  })
  assert.equal(waiting.body.result.isError, true)
  assert.equal(waiting.body.result.structuredContent.status, 'waiting_plan_approval')
  assert.equal(server.app.runtime.getStatus(project.runId).taskCount, 0)
  assert.equal(server.app.runtime.getStatus(project.runId).executions.length, 0)

  approveProjectPlan(server.app, project)
  const delegated = await callTool(server, grant.token, 'delegate_task', {
    requestId: 'req-approval-1',
    memberId: 'antigravity',
    title: '外部发起的前端任务',
    objective: '完成固定版本页面',
    acceptance: ['页面可打开', '版本可追溯'],
  })
  const receipt = delegated.body.result.structuredContent
  assert.equal(delegated.body.result.isError, false, JSON.stringify(receipt))
  assert.equal(receipt.status, 'dispatched')
  assert.equal(receipt.memberId, 'antigravity')
  assert.ok(receipt.taskId)
  assert.ok(receipt.executionId)
  const taskId = receipt.taskId
  const executionId = receipt.executionId
  const afterDelegate = server.app.runtime.getStatus(project.runId)
  assert.equal(afterDelegate.taskCount, 1)
  assert.equal(afterDelegate.tasks[0].delegationSource.externalClient.name, 'Muse Code')
  assert.equal(afterDelegate.tasks[0].delegationSource.externalRequestId, 'req-approval-1')
  if (process.env.CONCERTO_EXTERNAL_TRACE) {
    console.log('[external-trace]', JSON.stringify({
      projectId: project.projectId,
      grantId: grant.grantId,
      requestId: 'req-approval-1',
      taskId,
      executionId,
      memberId: receipt.memberId,
      state: afterDelegate.tasks[0].state,
      externalClient: afterDelegate.tasks[0].delegationSource.externalClient,
    }))
  }

  const replay = await callTool(server, grant.token, 'delegate_task', {
    requestId: 'req-approval-1',
    memberId: 'antigravity',
    title: '外部发起的前端任务',
    objective: '完成固定版本页面',
    acceptance: ['页面可打开', '版本可追溯'],
  })
  const replayReceipt = replay.body.result.structuredContent
  assert.equal(replayReceipt.replayed, true)
  assert.equal(replayReceipt.taskId, taskId)
  assert.equal(replayReceipt.executionId, executionId)
  assert.equal(server.app.runtime.getStatus(project.runId).taskCount, 1)
  assert.equal(server.app.runtime.getStatus(project.runId).executions.length, 1)

  const conflict = await callTool(server, grant.token, 'delegate_task', {
    requestId: 'req-approval-1',
    memberId: 'antigravity',
    title: '另一份内容',
    objective: '不同内容',
    acceptance: ['不应创建'],
  })
  assert.equal(conflict.body.result.structuredContent.code, 'conflict')
  assert.equal(server.app.runtime.getStatus(project.runId).taskCount, 1)

  const concurrentArgs = {
    requestId: 'req-concurrent-1',
    memberId: 'antigravity',
    title: '并发同一请求',
    objective: '验证请求至多创建一个任务和一个执行',
    acceptance: ['并发复用同一回执'],
  }
  const [concurrentA, concurrentB] = await Promise.all([
    callTool(server, grant.token, 'delegate_task', concurrentArgs, 30),
    callTool(server, grant.token, 'delegate_task', concurrentArgs, 31),
  ])
  assert.equal(concurrentA.body.result.structuredContent.taskId, concurrentB.body.result.structuredContent.taskId)
  const afterConcurrent = server.app.runtime.getStatus(project.runId)
  assert.equal(afterConcurrent.taskCount, 2)
  const concurrentTasks = afterConcurrent.tasks.filter((task) => task.title === '并发同一请求')
  assert.equal(concurrentTasks.length, 1)
  if (concurrentTasks[0].executionId) {
    assert.equal(afterConcurrent.executions.filter((item) => item.executionId === concurrentTasks[0].executionId).length, 1)
  }

  const publishedV1 = server.app.runtime.publishViewObject(project.runId, {
    id: 'external-artifact',
    type: 'diagram',
    title: '外部交付 v1',
    expectedVersion: 0,
    taskId,
    data: { layout: 'dag', nodes: [{ id: 'a', label: 'A' }], edges: [] },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(publishedV1.ok, true, publishedV1.detail)
  const refV1 = 'diagram:external-artifact@v1'
  writeFileSync(join(work, 'external-proof.md'), 'external proof', 'utf8')
  const submitted = server.app.runtime.submitResult({
    taskId,
    artifactRefs: [refV1, 'external-proof.md'],
    checksPassed: true,
    needsReview: true,
    summary: '外部执行者自述：已完成。',
  }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  const verified = server.app.runtime.recordVerificationGate(project.runId, {
    taskId,
    executionId,
    result: { ok: true, command: 'npm test', exitCode: 0, output: 'external green' },
  }, { kind: 'runtime', id: 'verification-gate' })
  assert.equal(verified.ok, true, verified.detail)
  server.app.runtime.settleExecution(project.runId, taskId, executionId, { status: 'finished', code: 0, detail: '外部交卷' })
  const reviewed = server.app.runtime.submitReview({
    taskId,
    verdict: 'pass',
    reason: '固定版本与外部回执一致',
    evidenceRefs: [refV1],
  }, project.runId, { kind: 'user', id: 'local-owner' })
  assert.equal(reviewed.ok, true, reviewed.detail)
  const publishedV2 = server.app.runtime.publishViewObject(project.runId, {
    id: 'external-artifact',
    type: 'diagram',
    title: '外部交付 v2',
    expectedVersion: 1,
    taskId,
    data: { layout: 'dag', nodes: [{ id: 'b', label: 'B' }], edges: [] },
  }, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(publishedV2.ok, true, publishedV2.detail)

  const statusBefore = await callTool(server, grant.token, 'get_task_status', { taskId })
  const status = statusBefore.body.result.structuredContent
  assert.equal(status.ok, true)
  assert.equal(status.taskId, taskId)
  assert.equal(status.executionId, executionId)
  assert.equal(status.execution.memberId, 'antigravity')
  assert.equal(status.review.verdict, 'pass')
  assert.equal(status.review.reason, '固定版本与外部回执一致')
  assert.ok(status.artifacts.some((artifact) => artifact.ref === refV1))
  const countsBeforeRead = server.app.runtime.getStatus(project.runId)
  const readV1 = await callTool(server, grant.token, 'read_artifact', { taskId, artifactRef: refV1 })
  assert.equal(readV1.body.result.isError, false, JSON.stringify(readV1.body.result.structuredContent))
  assert.equal(readV1.body.result.structuredContent.kind, 'view')
  assert.equal(readV1.body.result.structuredContent.version, 1)
  assert.equal(readV1.body.result.structuredContent.artifactRef, refV1)
  const readFile = await callTool(server, grant.token, 'read_artifact', { taskId, artifactRef: 'external-proof.md' })
  assert.equal(readFile.body.result.isError, false)
  assert.equal(readFile.body.result.structuredContent.kind, 'file')
  assert.equal(readFile.body.result.structuredContent.name, 'external-proof.md')
  assert.equal(readFile.body.result.structuredContent.sha256.length, 64)
  const missingVersion = await callTool(server, grant.token, 'read_artifact', { taskId, artifactRef: 'diagram:external-artifact@v99' })
  assert.equal(missingVersion.body.result.isError, true)
  assert.equal(missingVersion.body.result.structuredContent.code, 'not_found')
  const unrelated = await callTool(server, grant.token, 'read_artifact', { taskId, artifactRef: 'diagram:not-this-task@v1' })
  assert.equal(unrelated.body.result.isError, true)
  const afterRead = server.app.runtime.getStatus(project.runId)
  assert.equal(afterRead.taskCount, countsBeforeRead.taskCount)
  assert.deepEqual(afterRead.executions.map((item) => item.executionId), countsBeforeRead.executions.map((item) => item.executionId))
  assert.equal(afterRead.events.length, countsBeforeRead.events.length)
});

test('phase 6 external grant is project-bound, revocable and survives restart', async (t) => {
  const { server, work, stateDir, bin } = await setup(t)
  const projectA = await createProject(server, '隔离 A', work)
  const projectB = await createProject(server, '隔离 B', work)
  approveProjectPlan(server.app, projectA)
  approveProjectPlan(server.app, projectB)
  const grantA = await createGrant(server, projectA.projectId, 'Client A')
  const grantB = await createGrant(server, projectB.projectId, 'Client B')

  const delegatedB = await callTool(server, grantB.token, 'delegate_task', {
    requestId: 'req-b-1',
    memberId: 'antigravity',
    title: 'B 项目任务',
    objective: '只允许 B 凭证读取',
    acceptance: ['B 项目完成'],
  })
  const taskB = delegatedB.body.result.structuredContent.taskId
  assert.ok(taskB)

  const crossStatus = await callTool(server, grantA.token, 'get_task_status', { taskId: taskB })
  assert.equal(crossStatus.body.result.isError, true)
  assert.equal(crossStatus.body.result.structuredContent.code, 'not_found')
  const crossRead = await callTool(server, grantA.token, 'read_artifact', { taskId: taskB, artifactRef: 'diagram:b@v1' })
  assert.equal(crossRead.body.result.isError, true)
  const crossProjectDelegate = await callTool(server, grantA.token, 'delegate_task', {
    requestId: 'req-cross-project',
    projectId: projectB.projectId,
    memberId: 'antigravity',
    title: '越权',
    objective: '不应创建',
    acceptance: ['不应执行'],
  })
  assert.equal(crossProjectDelegate.body.result.structuredContent.code, 'forbidden')
  assert.equal(server.app.runtime.getStatus(projectB.runId).tasks.filter((task) => task.title === '越权').length, 0)

  const beforeSeatLoss = server.app.runtime.getStatus(projectA.runId).taskCount
  server.app.workspaceStore.updateRoster(projectA.projectId, { commander: 'cursor', workers: ['antigravity'], reviewers: [] })
  const lostSeat = await callTool(server, grantA.token, 'list_members', {})
  assert.equal(lostSeat.body.error?.code, -32003)
  assert.equal(server.app.runtime.getStatus(projectA.runId).taskCount, beforeSeatLoss)

  const revokeRes = await fetch(`${server.url}/concerto/desktop/projects/${encodeURIComponent(projectA.projectId)}/external-commanders/${encodeURIComponent(grantA.grantId)}`, {
    method: 'DELETE',
    headers: desktopHeaders(server),
  })
  const revoked = await revokeRes.json()
  assert.equal(revoked.ok, true)
  assert.equal(revoked.grant.status, 'revoked')
  const afterRevoke = await rpc(server, grantA.token, { jsonrpc: '2.0', id: 99, method: 'tools/list' })
  assert.equal(afterRevoke.status, 401)

  await server.close()
  const restarted = await createDesktopServer({
    stateDir,
    homeDir: join(stateDir, '..', 'restart-home'),
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    authToken: 'desktop-test-token-2',
    config: { codexBin: bin.exe, antigravityBin: bin.exe, cursorBin: bin.exe, defaultCwd: work },
  })
  t.after(async () => { try { await restarted.close() } catch { /* ignore */ } })
  const persisted = await rpc(restarted, grantB.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(persisted.status, 200)
  assert.equal(persisted.body.result.tools.length, 4)
  const oldRevoked = await rpc(restarted, grantA.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(oldRevoked.status, 401)
});
