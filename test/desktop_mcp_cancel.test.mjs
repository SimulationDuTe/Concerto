/**
 * Round 14：MCP 任务取消（未领取 / 已领取 / 停止证据 / 重启持久化）与项目结束停止边界。
 *
 * 事实权威：Team Runtime 的 task/execution 记录；MCP Hub 只走同一受管入口，
 * 不新建第二套取消状态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'

import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { resolveDelegationState, delegationPendingText } from '../packages/concerto-ui/delegation_evidence.js'
import { MEMBER_STATE_META } from '../packages/concerto-ui/project_projection.js'

const tmpRoot = (label) => mkdtempSync(join(os.tmpdir(), `concerto-r14-${label}-`))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function openApp(root, stateName = 'state') {
  return createDesktopApp({
    stateDir: join(root, stateName),
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
  })
}

function approvePlan(app, project, planId) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: planId,
    type: 'diagram',
    title: '交付计划',
    data: { layout: 'dag', semanticKind: 'blueprint', nodes: [{ id: 'work', label: '执行' }], edges: [] },
  }, actor)
  assert.equal(published.ok, true, published.detail)
  const snapshot = app.runtime.getStatus(project.runId)
  const proposed = app.runtime.submit({
    decisionId: `${project.projectId}-plan-propose`,
    expectedPlanRevision: snapshot.planRevision,
    action: 'propose_plan',
    payload: { planId, planVersion: 1 },
  }, project.runId, actor)
  assert.equal(proposed.ok, true, proposed.detail)
  const approved = app.runtime.approvePlan(project.runId, {
    proposalId: proposed.result.proposalId,
    commandId: `${project.projectId}-plan-approve`,
  }, { kind: 'user', id: 'local-owner' })
  assert.equal(approved.ok, true, approved.detail)
}

async function setupProject(app, name = 'MCP取消') {
  const created = app.createProject({
    name,
    cwd: os.tmpdir(),
    roster: { commander: 'codex', workers: ['doubao'], reviewers: [] },
  })
  assert.equal(created.ok, true, created.detail)
  const project = created.project
  approvePlan(app, project, `${project.projectId}-plan`)
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const task = app.runtime.submit({
    decisionId: `${project.projectId}-task-create`,
    expectedPlanRevision: app.runtime.getStatus(project.runId).planRevision,
    action: 'create_task',
    payload: {
      title: '只读整理取消语义',
      objective: '验证 MCP 取消路径。',
      acceptance: ['保留可核对记录'],
      constraints: [],
      dependsOn: [],
      assigneeRole: 'worker',
      preferredMemberId: 'doubao',
    },
  }, project.runId, actor)
  assert.equal(task.ok, true, task.detail)
  const dispatched = await app.dispatchTask({
    sessionId: project.sessionId,
    commandId: `${project.projectId}-dispatch`,
    taskId: task.result.taskId,
    memberId: 'doubao',
  })
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))
  return { project, taskId: task.result.taskId, executionId: dispatched.executionId }
}

function taskOf(app, runId, taskId = 'task-1') {
  return app.runtime.getStatus(runId).tasks.find((task) => task.taskId === taskId)
}
function execOf(app, runId, executionId) {
  return app.runtime.getStatus(runId).executions.find((exec) => exec.executionId === executionId)
}

function cancel(app, runId, taskId, executionId, commandId) {
  return app.runner.cancel(runId, taskId, { kind: 'user', id: 'local-owner' }, {
    executionId, commandId, reason: '用户取消验收',
  })
}

test('未领取的 MCP 执行取消后持久化为 cancelled，领取拿不到且无法再 claim', async (t) => {
  const root = tmpRoot('unclaimed')
  const app = openApp(root)
  t.after(() => {
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const { project, taskId, executionId } = await setupProject(app)
  assert.equal(execOf(app, project.runId, executionId).claimedAt, null, '执行尚未被 MCP 成员领取')

  const out = await cancel(app, project.runId, taskId, executionId, 'cancel-unclaimed')
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.state, 'cancelled')
  assert.equal(out.cancellation?.state, 'cancelled')
  assert.equal(out.cancellation?.evidence?.kind, 'never_claimed')
  assert.equal(out.delivery?.state, 'not_required')

  const task = taskOf(app, project.runId, taskId)
  const exec = execOf(app, project.runId, executionId)
  assert.equal(task.state, 'cancelled')
  assert.equal(task.viewState, 'cancelled')
  assert.equal(exec.state, 'stopped')
  assert.equal(exec.cancelRequest?.state, 'cancelled')

  const claim = app.runtime.recordMcpClaim(project.runId, { taskId, executionId, memberId: 'doubao' })
  assert.equal(claim.ok, false, '取消成立后不能再领取同一执行')
  assert.match(String(claim.detail || claim.code), /claimable|precondition|not/i)

  const pulled = await app.mcpHub.callTool('doubao', 'concerto_pull_task', { agentId: 'doubao' })
  assert.equal(pulled.ok, true)
  assert.equal(pulled.idle, true, '取消后 Hub 对同一成员返回空闲，不重新给出该执行')
  assert.equal(pulled.task, null)
})

test('原消息卡用统一会话 ID 取消：无需 commandId，能被 Runtime 认作受管指挥者', async (t) => {
  const root = tmpRoot('unified-session')
  const app = openApp(root)
  t.after(() => {
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const { project, taskId, executionId } = await setupProject(app)
  const opened = app.sessionManager.openOrCreate({
    agentId: 'codex',
    scope: 'project',
    projectId: project.projectId,
    roleKind: 'commander',
    cwd: os.tmpdir(),
  })
  assert.equal(opened.ok, true, opened.detail)
  const commander = opened.session
  assert.ok(commander?.id, '项目存在统一指挥者会话')
  assert.notEqual(commander.id, project.sessionId, '原消息卡使用的是 sess-*，不是项目入口 desk-*')

  const out = await app.cancelTask({
    sessionId: commander.id,
    taskId,
    executionId,
    reason: '用户在原消息任务卡请求取消',
  })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.state, 'cancelled', '未领取取消立即成立')
  assert.equal(taskOf(app, project.runId, taskId).state, 'cancelled')
})

test('领取与取消并发：谁先提交都与 Runtime 记录一致，取消先成立则后续 claim 失败', async (t) => {
  const root = tmpRoot('race')
  const app = openApp(root)
  t.after(() => {
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const { project, taskId, executionId } = await setupProject(app)

  // 取消先落库：随后领取必须拿不到。
  const wonByCancel = await cancel(app, project.runId, taskId, executionId, 'race-cancel-first')
  assert.equal(wonByCancel.ok, true, JSON.stringify(wonByCancel))
  const lateClaim = app.runtime.recordMcpClaim(project.runId, { taskId, executionId, memberId: 'doubao' })
  assert.equal(lateClaim.ok, false)
  assert.equal(taskOf(app, project.runId, taskId).state, 'cancelled')
  assert.equal(execOf(app, project.runId, executionId).state, 'stopped')
  const endedFirst = app.removeProject(project.projectId)
  assert.equal(endedFirst.ok, true, endedFirst.detail)

  // 另一个隔离项目：领取先落库，随后的取消只能进入等待停止确认，不能伪造已停止。
  const second = await setupProject(app, 'MCP领取后取消')
  const claim = app.runtime.recordMcpClaim(second.project.runId, {
    taskId: second.taskId, executionId: second.executionId, memberId: 'doubao',
  })
  assert.equal(claim.ok, true, JSON.stringify(claim))
  const wonByClaim = await cancel(app, second.project.runId, second.taskId, second.executionId, 'race-claim-first')
  assert.equal(wonByClaim.ok, true, JSON.stringify(wonByClaim))
  assert.equal(wonByClaim.state, 'interrupting')
  assert.equal(wonByClaim.cancellation?.state, 'requested')
  assert.equal(taskOf(app, second.project.runId, second.taskId).state, 'running')
  assert.equal(taskOf(app, second.project.runId, second.taskId).viewState, 'cancelling')
  assert.equal(execOf(app, second.project.runId, second.executionId).state, 'interrupting')
  assert.equal(execOf(app, second.project.runId, second.executionId).cancelRequest?.state, 'requested')
})

test('已领取后请求取消：确认停止才进入 cancelled；未确认时项目结束保持项目与租约', async (t) => {
  const root = tmpRoot('claimed')
  const app = openApp(root)
  t.after(() => {
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const { project, taskId, executionId } = await setupProject(app)
  const claim = app.runtime.recordMcpClaim(project.runId, { taskId, executionId, memberId: 'doubao' })
  assert.equal(claim.ok, true, JSON.stringify(claim))

  const requested = await cancel(app, project.runId, taskId, executionId, 'claimed-cancel')
  assert.equal(requested.ok, true, JSON.stringify(requested))
  assert.equal(requested.delivery?.state, 'delivered_mcp')
  assert.equal(taskOf(app, project.runId, taskId).viewState, 'cancelling')

  // 未确认停止：结束项目被停止边界拦下，项目和席位租约都保留。
  const refused = app.removeProject(project.projectId)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'stop_unconfirmed')
  assert.equal(refused.executionId, executionId)
  assert.ok(app.workspaceStore.getProject(project.projectId), '项目记录仍在')
  assert.equal(app.agentLease.leaseOf('doubao').projectId, project.projectId, '席位租约未释放')

  // 成员通过 MCP 受管通道回传真实停止确认。
  const pulled = await app.mcpHub.callTool('doubao', 'concerto_pull_task', { agentId: 'doubao' })
  assert.equal(pulled.cancellation?.state, 'waiting_stop_confirmation')
  assert.equal(pulled.cancellation?.confirmTool, 'concerto_confirm_stop')
  const confirmed = await app.mcpHub.callTool('doubao', 'concerto_confirm_stop', {
    agentId: 'doubao', taskId, executionId, note: '已停止，未继续写入',
  })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(confirmed.taskState, 'cancelled')
  assert.equal(confirmed.executionState, 'stopped')
  assert.equal(confirmed.cancellation?.evidence?.kind, 'member_mcp_stop_ack')

  const task = taskOf(app, project.runId, taskId)
  assert.equal(task.state, 'cancelled')
  assert.equal(task.viewState, 'cancelled')
  assert.equal(execOf(app, project.runId, executionId).state, 'stopped')

  // 停止确认后再结束项目：删除成功并按既有规则释放席位租约。
  const ended = app.removeProject(project.projectId)
  assert.equal(ended.ok, true, ended.detail)
  assert.equal(app.workspaceStore.getProject(project.projectId), null)
  assert.equal(app.agentLease.leaseOf('doubao'), null)
})

test('重复取消与宿主重启保留取消记录、实际执行状态与幂等结果', async (t) => {
  const root = tmpRoot('restart')
  let app = openApp(root)
  t.after(() => {
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const { project, taskId, executionId } = await setupProject(app)
  app.runtime.recordMcpClaim(project.runId, { taskId, executionId, memberId: 'doubao' })
  const first = await cancel(app, project.runId, taskId, executionId, 'restart-cancel-1')
  assert.equal(first.ok, true, JSON.stringify(first))
  const repeated = await cancel(app, project.runId, taskId, executionId, 'restart-cancel-2')
  assert.equal(repeated.ok, true, JSON.stringify(repeated))
  assert.equal(repeated.replayed, true, '重复取消返回同一取消记录，不重复写状态')
  assert.equal(repeated.executionId, executionId)

  app.dispose()
  app = openApp(root)

  const task = taskOf(app, project.runId, taskId)
  const exec = execOf(app, project.runId, executionId)
  assert.equal(task.state, 'running', '重启不伪造任务已取消')
  assert.equal(task.needsAdjudication, true, '未取得停止确认的取消在重启后进入人工裁决边界')
  assert.equal(task.viewState, 'unknown', '重启后按未知展示，而不是已停止')
  assert.equal(exec.state, 'unknown', 'MCP 执行不因宿主重启被判为已停止')
  assert.equal(exec.cancelRequest?.state, 'requested')
  assert.equal(exec.cancelRequest?.reason, '用户取消验收')

  const afterRestart = await cancel(app, project.runId, taskId, executionId, 'restart-cancel-3')
  assert.equal(afterRestart.replayed, true)
  const endedBeforeStop = app.removeProject(project.projectId)
  assert.equal(endedBeforeStop.ok, false)
  assert.equal(endedBeforeStop.code, 'adjudication_required', '未知执行必须先走既有裁决/停止确认')
  const confirmed = await app.mcpHub.callTool('doubao', 'concerto_confirm_stop', { agentId: 'doubao', taskId, executionId })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(taskOf(app, project.runId, taskId).state, 'cancelled')
  assert.equal(execOf(app, project.runId, executionId).state, 'stopped')
  const ended = app.removeProject(project.projectId)
  assert.equal(ended.ok, true, ended.detail)
  assert.equal(app.agentLease.leaseOf('doubao'), null)
})

test('原消息卡与项目面板对 MCP 取消使用同一状态文案', () => {
  const card = { viewState: 'cancelling', state: 'running' }
  const delegation = resolveDelegationState(card)
  const panel = MEMBER_STATE_META.cancelling
  assert.equal(delegation.label, '等待停止确认')
  assert.equal(panel.label, delegation.label)
  assert.match(delegationPendingText(card), /已请求取消/)
})
