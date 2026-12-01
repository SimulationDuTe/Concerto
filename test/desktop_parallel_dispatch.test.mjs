/**
 * Round 15：同一 run 的并行派发。
 *
 * 事实权威仍是 Team Runtime。测试用两个独立 Git Worktree、两个不同 Worker 建立
 * 可控执行夹具：A 保持 running 时 B 实际创建第二条 execution；再用结束时间证明
 * 时间重叠。另覆盖同 Worker、共享写入、依赖、重复派发、MCP+协议取消与审查归属。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'
import { removeGitWorktree } from '../packages/concerto-core/runtime/workspace_scope.mjs'
import { resolveDelegationState, delegationPendingText } from '../packages/concerto-ui/delegation_evidence.js'
import { projectTodoItems } from '../packages/concerto-ui/project_projection.js'
import { buildExecutionMapGraph } from '../packages/concerto-core/domain/execution_map.mjs'
import { resolveReviewApprovals } from '../packages/concerto-core/domain/approval_rules.mjs'

const platformScope = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function makeRepo(root) {
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString()
  git(['init'])
  git(['config', 'user.email', 'r15@test'])
  git(['config', 'user.name', 'R15'])
  writeFileSync(join(repo, 'README.md'), '# r15\n')
  git(['add', '.'])
  git(['commit', '-m', 'base'])
  return repo
}

function openApp(root, options = {}) {
  const app = createDesktopApp({
    stateDir: join(root, 'state'),
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: quiet,
    ...options,
  })
  // 不启动真实成员进程：Desktop 的 Worktree 创建、席位闸门、Runtime 状态全部保留，
  // 只把最终 native launch 替换为同一 Runtime 的 startExecution，形成可控重叠夹具。
  app.runner.dispatch = (input) => app.runtime.startExecution(input.scope || input.sessionId, input.taskId, {
    ...(input.executionId ? { executionId: input.executionId } : {}),
    memberId: input.memberId,
    connectorId: input.connector,
    commandId: input.commandId,
    sandbox: input.sandbox,
    approvals: input.approvals,
    writeScope: platformScope(input.cwd),
    ...(input.worktree ? { worktree: input.worktree } : {}),
    ...(input.worktreeFallback ? { worktreeFallback: input.worktreeFallback } : {}),
    ...(input.dispatchedBy ? { dispatchedBy: input.dispatchedBy } : {}),
  })
  return app
}

function approvePlan(app, project) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const planId = `${project.projectId}-plan`
  const published = app.runtime.publishViewObject(project.runId, {
    id: planId,
    type: 'diagram',
    title: '并行计划',
    data: { layout: 'dag', semanticKind: 'blueprint', nodes: [{ id: 'parallel', label: '并行' }], edges: [] },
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

function setup(t, label, { workers = ['antigravity', 'opencode'], reviewers = [], policyRequiresReview = false } = {}) {
  const root = mkdtempSync(join(os.tmpdir(), `concerto-r15-${label}-`))
  const repo = makeRepo(root)
  const app = openApp(root, { config: { policyRequiresReview } })
  const created = app.createProject({
    name: `R15-${label}`,
    cwd: repo,
    roster: { commander: 'codex', workers, reviewers },
  })
  assert.equal(created.ok, true, created.detail)
  approvePlan(app, created.project)
  const worktrees = []
  t.after(() => {
    for (const worktree of worktrees) {
      try { removeGitWorktree(worktree) } catch { /* ignore */ }
    }
    try { app.dispose() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  return { root, repo, app, project: created.project, worktrees }
}

function createTask(app, project, { title, member, dependsOn = [], requiresReview = false }) {
  const snapshot = app.runtime.getStatus(project.runId)
  const out = app.runtime.submit({
    decisionId: `${project.projectId}-task-${title}-${snapshot.planRevision}`,
    expectedPlanRevision: snapshot.planRevision,
    action: 'create_task',
    payload: {
      title,
      objective: `${title} 的验收目标`,
      acceptance: ['有可核对产物'],
      constraints: [],
      dependsOn,
      assigneeRole: 'worker',
      preferredMemberId: member,
      ...(requiresReview ? { requiresReview: true } : {}),
    },
  }, project.runId, { kind: 'member', id: 'codex', role: 'commander' })
  assert.equal(out.ok, true, out.detail)
  return out.result.taskId
}

const taskOf = (app, project, taskId) => app.runtime.getStatus(project.runId).tasks.find((task) => task.taskId === taskId)
const execOf = (app, project, executionId) => app.runtime.getStatus(project.runId).executions.find((exec) => exec.executionId === executionId)

function approveSubmittedTask(app, project, taskId, reviewer = 'claude-desktop') {
  const task = taskOf(app, project, taskId)
  if (task.state === 'completed') return
  assert.equal(task.state, 'review', `task ${taskId} should be in review`)
  const review = app.runtime.startReviewExecution(project.runId, taskId, {
    memberId: reviewer,
    connectorId: reviewer,
    commandId: `review-${taskId}-${task.result.resultId}`,
    targetExecutionId: task.executionId,
    targetResultId: task.result.resultId,
  })
  assert.equal(review.ok, true, review.detail)
  const passed = app.runtime.submitReview({
    taskId,
    resultId: task.result.resultId,
    verdict: 'pass',
    reason: '夹具审查通过',
    evidenceRefs: [task.result.resultId],
  }, project.runId, { kind: 'member', id: reviewer, role: 'reviewer' }, { executionId: review.executionId })
  assert.equal(passed.ok, true, passed.detail)
  const reviewExec = execOf(app, project, review.executionId)
  if (reviewExec?.state === 'running') {
    assert.equal(app.runtime.settleExecution(project.runId, taskId, review.executionId, { status: 'finished', code: 0, detail: '审查结束' }).ok, true)
  }
}

test('A：两个不同 Worker 在两个实际 Worktree 中同时运行，A 结束后 B 仍在运行', async (t) => {
  const { app, project, worktrees } = setup(t, 'overlap')
  const aTask = createTask(app, project, { title: '并行A', member: 'antigravity' })
  const bTask = createTask(app, project, { title: '并行B', member: 'opencode' })

  const a = await app.dispatchTask({
    sessionId: project.sessionId, commandId: 'overlap-a', taskId: aTask,
    memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'worktree',
  })
  assert.equal(a.ok, true, JSON.stringify(a))
  assert.ok(a.worktree?.path, 'A 使用独立 Worktree')
  worktrees.push(a.worktree)

  const b = await app.dispatchTask({
    sessionId: project.sessionId, commandId: 'overlap-b', taskId: bTask,
    memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree',
  })
  assert.equal(b.ok, true, JSON.stringify(b))
  assert.ok(b.worktree?.path, 'B 使用独立 Worktree')
  worktrees.push(b.worktree)
  assert.notEqual(platformScope(a.worktree.path), platformScope(b.worktree.path), '两条执行的实际 cwd 不同')

  const during = app.runtime.getStatus(project.runId)
  const execA = during.executions.find((exec) => exec.executionId === a.executionId)
  const execB = during.executions.find((exec) => exec.executionId === b.executionId)
  assert.equal(execA.state, 'running')
  assert.equal(execB.state, 'running')
  assert.equal(execA.writeScope, platformScope(a.worktree.path))
  assert.equal(execB.writeScope, platformScope(b.worktree.path))
  assert.equal(during.tasks.find((task) => task.taskId === aTask).state, 'running')
  assert.equal(during.tasks.find((task) => task.taskId === bTask).state, 'running')
  assert.ok(Date.parse(execB.createdAt) >= Date.parse(execA.createdAt), 'B 在 A 仍活动时创建')

  assert.ok(existsSync(a.worktree.path), `A worktree missing: ${a.worktree.path}; parent=${existsSync(join(a.worktree.path, '..')) ? readdirSync(join(a.worktree.path, '..')).join(',') : 'missing'}`)
  assert.ok(existsSync(b.worktree.path), `B worktree missing: ${b.worktree.path}`)
  writeFileSync(join(a.worktree.path, 'a-proof.txt'), 'A', 'utf8')
  writeFileSync(join(b.worktree.path, 'b-proof.txt'), 'B', 'utf8')
  const settledA = app.runtime.settleExecution(project.runId, aTask, a.executionId, { status: 'finished', code: 0, detail: 'A 完成，B 仍在运行' })
  assert.equal(settledA.ok, true, settledA.detail)
  const after = app.runtime.getStatus(project.runId)
  const afterA = after.executions.find((exec) => exec.executionId === a.executionId)
  const afterB = after.executions.find((exec) => exec.executionId === b.executionId)
  assert.equal(afterA.state, 'finished')
  assert.equal(afterB.state, 'running', 'A 结束不改变 B')
  assert.ok(Date.parse(afterA.updatedAt) >= Date.parse(afterB.createdAt), 'A 的结束时间晚于 B 的开始时间')
})

test('A2：只读 A 占用共享仓库时，B 的独立 Worktree 仍可派发', async (t) => {
  const { app, project, worktrees } = setup(t, 'readonly-isolated')
  const aTask = createTask(app, project, { title: '只读A', member: 'antigravity' })
  const bTask = createTask(app, project, { title: '写入B', member: 'opencode' })

  const a = await app.dispatchTask({
    sessionId: project.sessionId, commandId: 'ro-a', taskId: aTask,
    memberId: 'antigravity', sandbox: 'read-only', worktreeMode: 'shared',
  })
  assert.equal(a.ok, true, JSON.stringify(a))
  assert.equal(a.worktree, undefined, '只读 A 不创建 Worktree')

  const b = await app.dispatchTask({
    sessionId: project.sessionId, commandId: 'ro-b', taskId: bTask,
    memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree',
  })
  assert.equal(b.ok, true, JSON.stringify(b))
  assert.ok(b.worktree?.path)
  worktrees.push(b.worktree)
  const snapshot = app.runtime.getStatus(project.runId)
  assert.equal(snapshot.executions.filter((exec) => exec.state === 'running').length, 2)
})

test('C：同 Worker、共享写入、依赖未满足与重复派发仍按原规则拦截', async (t) => {
  const { app, project, worktrees } = setup(t, 'conflicts', { reviewers: ['claude-desktop'] })

  // 同 Worker：即使 Worktree 不同也占用同一单实例席位。
  const aTask = createTask(app, project, { title: '同WorkerA', member: 'antigravity' })
  const bTask = createTask(app, project, { title: '同WorkerB', member: 'antigravity' })
  const a = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'same-a', taskId: aTask, memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(a.ok, true, JSON.stringify(a))
  worktrees.push(a.worktree)
  const b = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'same-b', taskId: bTask, memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(b.ok, false)
  assert.equal(b.code, 'precondition_failed')
  assert.match(b.detail, /another execution is active/)
  assert.equal(app.runtime.getStatus(project.runId).executions.filter((exec) => exec.taskId === bTask).length, 0)

  // 共享目录：不同 Worker 也不得同时写同一个 cwd。
  const cTask = createTask(app, project, { title: '共享A', member: 'opencode' })
  const dTask = createTask(app, project, { title: '共享B', member: 'antigravity' })
  const c = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'shared-a', taskId: cTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'shared' })
  assert.equal(c.ok, true, JSON.stringify(c))
  const d = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'shared-b', taskId: dTask, memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'shared' })
  assert.equal(d.ok, false)
  assert.equal(d.code, 'precondition_failed')
  assert.match(d.detail, /workspace has an active or unconfirmed execution/)
  assert.equal(app.runtime.getStatus(project.runId).executions.filter((exec) => exec.taskId === dTask).length, 0)

  // 结束前两条执行，避免同 Worker 席位影响后面的依赖场景。
  assert.equal(app.runtime.settleExecution(project.runId, aTask, a.executionId, { status: 'finished', code: 0, detail: '冲突场景结束' }).ok, true)
  assert.equal(app.runtime.settleExecution(project.runId, cTask, c.executionId, { status: 'finished', code: 0, detail: '共享冲突场景结束' }).ok, true)

  // 依赖未满足：B 保持 pending，不创建执行；A 完成后可派发。
  const eTask = createTask(app, project, { title: '前置E', member: 'antigravity' })
  const fTask = createTask(app, project, { title: '后继F', member: 'opencode', dependsOn: [eTask] })
  const early = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'dep-early', taskId: fTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(early.ok, false)
  assert.match(early.detail, /waiting for dependencies/)
  assert.equal(app.runtime.getStatus(project.runId).executions.filter((exec) => exec.taskId === fTask).length, 0)
  const e = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'dep-e', taskId: eTask, memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(e.ok, true, JSON.stringify(e))
  worktrees.push(e.worktree)
  const submittedE = app.runtime.submitResult({ taskId: eTask, executionId: e.executionId, summary: '前置完成', checksPassed: true }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  assert.equal(submittedE.ok, true, submittedE.detail)
  assert.equal(app.runtime.settleExecution(project.runId, eTask, e.executionId, { status: 'finished', code: 0, detail: '前置执行结束' }).ok, true)
  approveSubmittedTask(app, project, eTask)
  assert.equal(taskOf(app, project, eTask).state, 'completed')
  const f = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'dep-f', taskId: fTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(f.ok, true, JSON.stringify(f))
  worktrees.push(f.worktree)

  // 重复派发：同一 commandId 复用同一 execution；同任务第二个 command 不再创建执行。
  const replay = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'dep-f', taskId: fTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(replay.executionId, f.executionId, JSON.stringify(replay))
  assert.equal(replay.replayed, true)
  const duplicate = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'dep-f-again', taskId: fTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(duplicate.ok, false)
  assert.equal(app.runtime.getStatus(project.runId).executions.filter((exec) => exec.taskId === fTask).length, 1)
})

test('B：MCP 已领取与协议 Worker 并行；取消 MCP 后协议执行仍可交卷', async (t) => {
  const { app, project, worktrees } = setup(t, 'mcp-protocol', { workers: ['doubao', 'opencode'] })
  const mcpTask = createTask(app, project, { title: 'MCP并行', member: 'doubao' })
  const protocolTask = createTask(app, project, { title: '协议并行', member: 'opencode' })

  const mcp = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'mix-mcp', taskId: mcpTask, memberId: 'doubao' })
  assert.equal(mcp.ok, true, JSON.stringify(mcp))
  const claim = app.runtime.recordMcpClaim(project.runId, { taskId: mcpTask, executionId: mcp.executionId, memberId: 'doubao' })
  assert.equal(claim.ok, true, claim.detail)

  const protocol = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'mix-protocol', taskId: protocolTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(protocol.ok, true, JSON.stringify(protocol))
  worktrees.push(protocol.worktree)
  assert.equal(execOf(app, project, mcp.executionId).state, 'running')
  assert.equal(execOf(app, project, protocol.executionId).state, 'running')

  const cancel = await app.runner.cancel(project.runId, mcpTask, { kind: 'user', id: 'local-owner' }, { executionId: mcp.executionId, commandId: 'mix-cancel', reason: '取消 MCP 一侧' })
  assert.equal(cancel.ok, true, JSON.stringify(cancel))
  assert.equal(cancel.state, 'interrupting')
  const stopped = app.runtime.confirmMcpStop(project.runId, { taskId: mcpTask, executionId: mcp.executionId, memberId: 'doubao' })
  assert.equal(stopped.ok, true, stopped.detail)
  assert.equal(execOf(app, project, mcp.executionId).state, 'stopped')
  assert.equal(execOf(app, project, protocol.executionId).state, 'running', '取消 MCP 不影响协议执行')

  const submitted = app.runtime.submitResult({ taskId: protocolTask, executionId: protocol.executionId, summary: '协议侧交卷', checksPassed: true }, project.runId, { kind: 'member', id: 'opencode', role: 'worker' })
  assert.equal(submitted.ok, true, submitted.detail)
  assert.notEqual(taskOf(app, project, protocolTask).state, 'cancelled')
})

test('D：两条执行分别交卷，审查绑定各自 executionId/resultId；原卡与项目面板同源', async (t) => {
  const { app, project, worktrees } = setup(t, 'review', { workers: ['antigravity', 'opencode'], reviewers: ['claude-desktop'], policyRequiresReview: true })
  const aTask = createTask(app, project, { title: '审查A', member: 'antigravity', requiresReview: true })
  const bTask = createTask(app, project, { title: '审查B', member: 'opencode', requiresReview: true })
  const a = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'rev-a', taskId: aTask, memberId: 'antigravity', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  const b = await app.dispatchTask({ sessionId: project.sessionId, commandId: 'rev-b', taskId: bTask, memberId: 'opencode', sandbox: 'workspace-write', worktreeMode: 'worktree' })
  assert.equal(a.ok, true, JSON.stringify(a)); worktrees.push(a.worktree)
  assert.equal(b.ok, true, JSON.stringify(b)); worktrees.push(b.worktree)

  const submitA = app.runtime.submitResult({ taskId: aTask, executionId: a.executionId, summary: 'A 结果', checksPassed: true }, project.runId, { kind: 'member', id: 'antigravity', role: 'worker' })
  const submitB = app.runtime.submitResult({ taskId: bTask, executionId: b.executionId, summary: 'B 结果', checksPassed: true }, project.runId, { kind: 'member', id: 'opencode', role: 'worker' })
  assert.equal(submitA.ok, true, submitA.detail)
  assert.equal(submitB.ok, true, submitB.detail)
  const afterSubmit = app.runtime.getStatus(project.runId)
  const taskA = afterSubmit.tasks.find((task) => task.taskId === aTask)
  const taskB = afterSubmit.tasks.find((task) => task.taskId === bTask)
  assert.equal(taskA.state, 'review')
  assert.equal(taskB.state, 'review')
  assert.notEqual(taskA.result.resultId, taskB.result.resultId)
  assert.equal(taskA.result.executionId, a.executionId)
  assert.equal(taskB.result.executionId, b.executionId)
  const mapDuringReview = buildExecutionMapGraph(afterSubmit)
  for (const taskId of [aTask, bTask]) {
    const node = mapDuringReview.nodes.find((item) => item.taskId === taskId)
    assert.equal(node.status, 'review')
  }
  assert.equal(app.runtime.settleExecution(project.runId, aTask, a.executionId, { status: 'finished', code: 0, detail: 'A worker 交卷结束' }).ok, true)
  assert.equal(app.runtime.settleExecution(project.runId, bTask, b.executionId, { status: 'finished', code: 0, detail: 'B worker 交卷结束' }).ok, true)

  // 用受管 dispatchReview 建立绑定到目标 result 的审查执行；native launch 由夹具替换。
  app.runner.dispatchReview = (input) => app.runtime.startReviewExecution(input.scope || input.sessionId, input.taskId, {
    ...(input.executionId ? { executionId: input.executionId } : {}),
    memberId: input.memberId,
    connectorId: input.connector,
    commandId: input.commandId,
    sandbox: 'read-only',
    targetExecutionId: input.targetExecutionId,
    targetResultId: input.targetResultId,
    approvals: input.approvals,
    ...(input.dispatchedBy ? { dispatchedBy: input.dispatchedBy } : {}),
  })
  // 同一 Reviewer 也占用单实例席位，因此 A 审查完成后才开始 B 审查。
  const reviewA = await app.dispatchReview({ sessionId: project.sessionId, commandId: 'review-a-exec', taskId: aTask, memberId: 'claude-desktop' })
  assert.equal(reviewA.ok, true, JSON.stringify(reviewA))
  const passedA = app.runtime.submitReview({ taskId: aTask, resultId: taskA.result.resultId, verdict: 'pass', reason: 'A 审查通过', evidenceRefs: [taskA.result.resultId] }, project.runId, { kind: 'member', id: 'claude-desktop', role: 'reviewer' }, { executionId: reviewA.executionId })
  assert.equal(passedA.ok, true, passedA.detail)
  if (execOf(app, project, reviewA.executionId)?.state === 'running') {
    assert.equal(app.runtime.settleExecution(project.runId, aTask, reviewA.executionId, { status: 'finished', code: 0, detail: 'A 审查结束' }).ok, true)
  }
  const reviewB = await app.dispatchReview({ sessionId: project.sessionId, commandId: 'review-b-exec', taskId: bTask, memberId: 'claude-desktop' })
  assert.equal(reviewB.ok, true, JSON.stringify(reviewB))
  const passedB = app.runtime.submitReview({ taskId: bTask, resultId: taskB.result.resultId, verdict: 'pass', reason: 'B 审查通过', evidenceRefs: [taskB.result.resultId] }, project.runId, { kind: 'member', id: 'claude-desktop', role: 'reviewer' }, { executionId: reviewB.executionId })
  assert.equal(passedB.ok, true, passedB.detail)
  if (execOf(app, project, reviewB.executionId)?.state === 'running') {
    assert.equal(app.runtime.settleExecution(project.runId, bTask, reviewB.executionId, { status: 'finished', code: 0, detail: 'B 审查结束' }).ok, true)
  }

  const final = app.runtime.getStatus(project.runId)
  const finalA = final.tasks.find((task) => task.taskId === aTask)
  const finalB = final.tasks.find((task) => task.taskId === bTask)
  assert.equal(finalA.state, 'completed')
  assert.equal(finalB.state, 'completed')
  assert.notEqual(finalA.review.reviewId, finalB.review.reviewId)
  assert.equal(finalA.review.reviewExecutionId, reviewA.executionId)
  assert.equal(finalB.review.reviewExecutionId, reviewB.executionId)
  assert.equal(finalA.review.resultId, finalA.result.resultId)
  assert.equal(finalB.review.resultId, finalB.result.resultId)
  const finalMap = buildExecutionMapGraph(final)
  for (const taskId of [aTask, bTask]) {
    const node = finalMap.nodes.find((item) => item.taskId === taskId)
    assert.equal(node.status, 'completed')
  }

  // 原卡与项目面板消费同一 Runtime 投影：分别显示执行中/待审查/已验收，不合并成一条。
  assert.equal(resolveDelegationState({ state: 'running' }).label, '执行中')
  assert.equal(resolveDelegationState({ state: 'review' }).label, '待审查')
  assert.equal(resolveDelegationState({ state: 'completed', review: { verdict: 'pass' } }).label, '已验收')
  assert.equal(delegationPendingText({ state: 'running' }), '执行中，等待执行记录')
  const todos = projectTodoItems(final)
  assert.equal(todos.filter((item) => item.taskId === aTask).length, 1)
  assert.equal(todos.filter((item) => item.taskId === bTask).length, 1)
})

test('automatic review inherits accept while manual review keeps ask', () => {
  const pending = { pending: { executionId: 'exec-worker', resultId: 'result-worker' } }
  assert.equal(resolveReviewApprovals({}, pending), 'accept')
  assert.equal(resolveReviewApprovals({}, null), 'ask')
  assert.equal(resolveReviewApprovals({ approvals: 'decline' }, pending), 'decline')
  assert.equal(resolveReviewApprovals({ approvals: 'ask' }, pending), 'ask')
})
