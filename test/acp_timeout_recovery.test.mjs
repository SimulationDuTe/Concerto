import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createTaskRunner } from '../packages/concerto-core/runtime/runner.mjs'
import { createAcpAdapter } from '../packages/concerto-core/connector/acp-adapter.mjs'
import { protocolProbeLabel, agentRunState } from '../packages/concerto-ui/desktop_canvas.js'

const fixture = resolve('test/fixtures/acp-timeout-server.mjs')
const payload = {
  title: 'ACP timeout recovery', objective: 'Exercise timeout without an empty result',
  acceptance: ['No empty result enters review'], constraints: [], dependsOn: [], assigneeRole: 'worker',
  requiresReview: true,
}

function sessionRuntime(root, scope = 'run') {
  const rt = createTeamRuntime({ statePath: join(root, 'runtime.json') })
  rt.bindSession('cmd', scope, {
    teamId: 'r22-team', projectId: 'r22-project', commanderId: 'c1',
    reviewPolicy: { requiresReview: true, version: 'r22@1' },
  })
  return rt
}

function createTask(rt, scope = 'run') {
  const out = rt.submit({ decisionId: 'create', expectedPlanRevision: 1, action: 'create_task', payload }, scope)
  assert.equal(out.ok, true, JSON.stringify(out))
  return out.result.taskId
}

function start(rt, scope = 'run', extra = {}) {
  const out = rt.startExecution(scope, 'task-1', { memberId: 'w1', connectorId: 'acp-fixture', writeScope: join(tmpdir(), 'r22-placeholder'), ...extra })
  assert.equal(out.ok, true, JSON.stringify(out))
  return out.executionId
}

async function waitFor(predicate, timeoutMs = 6000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40))
  }
  throw new Error('timed out waiting for fixture state')
}

test('ACP prompt timeout becomes unknown timeout evidence, never an empty review result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-acp-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rt = sessionRuntime(root)
  createTask(rt)
  const adapter = createAcpAdapter({
    id: 'acp-fixture', displayName: 'ACP timeout fixture',
    bin: process.execPath, args: [fixture], defaultCwd: cwd, promptTimeoutMs: 250,
  })
  const runner = createTaskRunner({ runtime: rt, registry: { get: (id) => id === 'acp-fixture' ? adapter : null }, defaultCwd: cwd })
  const dispatched = runner.dispatch({ scope: 'run', taskId: 'task-1', connector: 'acp-fixture', sandbox: 'workspace-write', writeScope: cwd })
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))

  const timedOut = await waitFor(() => {
    const task = rt.getStatus('run').tasks.find((row) => row.taskId === 'task-1')
    return task?.timeout?.timedOut ? task : null
  })
  const status = rt.getStatus('run')
  const task = status.tasks.find((row) => row.taskId === 'task-1')
  const execution = status.executions.find((row) => row.executionId === dispatched.executionId)
  assert.equal(task.state, 'running')
  assert.equal(task.viewState, 'unknown')
  assert.equal(task.needsAdjudication, true)
  assert.equal(task.result, null)
  assert.doesNotMatch(task.state, /^review$/)
  assert.match(task.blockedReason, /执行超时/)
  assert.equal(execution.state, 'unknown')
  assert.equal(execution.timeout.timedOut, true)
  assert.equal(execution.timeout.stopConfirmed, true)
  assert.equal(rt.nextAutomaticReview('run'), null)
  const unknown = status.events.find((event) => event.type === 'execution.unknown' && event.executionId === dispatched.executionId)
  assert.equal(unknown.payload.code, 'execution_timeout')
  assert.equal(unknown.payload.stopEvidence.kind, 'acp_child_exit')
  assert.equal(status.events.some((event) => event.type === 'result.submitted'), false)
  assert.equal(timedOut.result, null)
})

test('confirmed timeout stop can be adjudicated and a new task can retry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-confirmed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rt = sessionRuntime(root)
  createTask(rt)
  const executionId = start(rt, 'run', { sandbox: 'workspace-write' })
  assert.equal(rt.settleExecution('run', 'task-1', executionId, {
    status: 'unknown', timedOut: true, stopConfirmed: true, detail: 'ACP session/prompt timed out after 250ms',
  }).ok, true)
  const actor = { kind: 'user', id: 'local-owner' }
  const confirmed = rt.adjudicate('run', {
    taskId: 'task-1', executionId, action: 'confirm_failed', reason: 'ACP child exited after timeout',
  }, actor, { kind: 'acp_child_exit', verified: true, pid: 1 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(confirmed.state, 'failed')
  const failed = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(failed.result, null)
  assert.equal(failed.timeout, null)
  assert.equal(failed.needsAdjudication, false)
  assert.equal(rt.startExecution('run', 'task-1', { memberId: 'w1' }).code, 'invalid_transition')
  const next = rt.submit({ decisionId: 'retry-task', expectedPlanRevision: 2, action: 'create_task', payload }, 'run')
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(rt.startExecution('run', next.result.taskId, { memberId: 'w1', connectorId: 'acp-fixture', sandbox: 'workspace-write', writeScope: join(root, 'next') }).ok, true)
})

test('unconfirmed timeout keeps the workspace reserved and supports isolated retry plus stale late settlement', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-unconfirmed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rt = sessionRuntime(root)
  createTask(rt)
  const oldCwd = join(root, 'original')
  mkdirSync(oldCwd)
  const executionId = start(rt, 'run', { sandbox: 'workspace-write', writeScope: oldCwd })
  rt.settleExecution('run', 'task-1', executionId, {
    status: 'unknown', timedOut: true, stopConfirmed: false, detail: 'ACP session/prompt timed out after 250ms',
  })
  const snapshot = rt.getStatus('run')
  assert.equal(snapshot.executions[0].timeout.stopConfirmed, false)
  assert.match(snapshot.tasks[0].blockedReason, /停止状态未确认/)

  const fresh = mkdtempSync(join(tmpdir(), 'concerto-r22-isolated-'))
  t.after(() => rmSync(fresh, { recursive: true, force: true }))
  const actor = { kind: 'user', id: 'local-owner' }
  assert.equal(rt.adjudicate('run', {
    taskId: 'task-1', executionId, action: 'confirm_failed', reason: 'No stop proof',
  }, actor, null).code, 'precondition_failed')
  const retried = rt.adjudicate('run', {
    taskId: 'task-1', executionId, action: 'retry_isolated', reason: 'Original timeout workspace remains reserved',
    externalEffectsReviewed: true,
  }, actor, { kind: 'fresh_directory', cwd: fresh })
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(retried.state, 'pending')
  const pending = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(pending.needsAdjudication, false)
  assert.equal(pending.retryCwd, process.platform === 'win32' ? fresh.toLowerCase() : fresh)
  const second = rt.startExecution('run', 'task-1', { memberId: 'w2', connectorId: 'acp-fixture', sandbox: 'workspace-write', writeScope: fresh })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(rt.settleExecution('run', 'task-1', executionId, { status: 'completed', text: 'late reply' }).code, 'stale')
})

test('a valid result submitted before timeout is preserved and triggers exactly one automatic review', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-preserved-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rt = sessionRuntime(root)
  const taskId = createTask(rt)
  const executionId = rt.startExecution('run', taskId, { memberId: 'w1', connectorId: 'acp-fixture', sandbox: 'workspace-write', writeScope: root }).executionId
  const worker = { kind: 'member', role: 'worker', id: 'w1' }
  const submitted = rt.submitResult({ taskId, executionId, summary: 'No file change delivery', checksPassed: true, artifactRefs: [] }, 'run', worker)
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  assert.equal(submitted.state, 'review')
  assert.equal(rt.settleExecution('run', taskId, executionId, {
    status: 'unknown', timedOut: true, stopConfirmed: true, detail: 'ACP session/prompt timed out after 250ms',
  }).ok, true)
  const current = rt.getTask({ taskId }, 'run').task
  assert.equal(current.state, 'review')
  assert.equal(current.result.summary, 'No file change delivery')
  assert.deepEqual(current.result.delivery.evidence, [])
  assert.equal(rt.getStatus('run').executions[0].state, 'finished')
  const pending = rt.nextAutomaticReview('run')
  assert.equal(pending.taskId, taskId)
  assert.equal(pending.resultId, current.result.resultId)
  const review = rt.startReviewExecution('run', taskId, { memberId: 'r1', targetExecutionId: executionId, targetResultId: pending.resultId })
  assert.equal(review.ok, true, JSON.stringify(review))
  assert.equal(rt.nextAutomaticReview('run'), null)
  assert.equal(rt.settleExecution('run', taskId, executionId, { status: 'completed', text: 'late' }).ok, true)
  assert.equal(rt.nextAutomaticReview('run'), null)
  assert.equal(rt.getStatus('run').executions.filter((row) => row.kind === 'review').length, 1)
})

test('timeout facts survive restart and remain adjudicable without an automatic review', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-restart-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = sessionRuntime(root)
  createTask(first)
  const executionId = start(first, 'run', { sandbox: 'workspace-write' })
  first.settleExecution('run', 'task-1', executionId, {
    status: 'unknown', timedOut: true, stopConfirmed: false, detail: 'ACP session/prompt timed out after 250ms',
  })
  const reloaded = createTeamRuntime({ statePath: join(root, 'runtime.json') })
  const snapshot = reloaded.getStatus('run')
  assert.equal(snapshot.tasks[0].viewState, 'unknown')
  assert.equal(snapshot.tasks[0].needsAdjudication, true)
  assert.equal(snapshot.executions[0].timeout.timedOut, true)
  assert.equal(reloaded.nextAutomaticReview('run'), null)
  const fresh = mkdtempSync(join(tmpdir(), 'concerto-r22-restart-iso-'))
  t.after(() => rmSync(fresh, { recursive: true, force: true }))
  const out = reloaded.adjudicate('run', {
    taskId: 'task-1', executionId, action: 'retry_isolated', reason: 'Recovered after restart',
    externalEffectsReviewed: true,
  }, { kind: 'user', id: 'local-owner' }, { kind: 'fresh_directory', cwd: fresh })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.state, 'pending')
})

test('a reviewer timeout after its verdict leaves the completed task settled, not adjudicable', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-review-timeout-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rt = sessionRuntime(root)
  const taskId = createTask(rt)
  const workerExec = rt.startExecution('run', taskId, { memberId: 'w1', connectorId: 'acp-fixture', sandbox: 'workspace-write', writeScope: cwd }).executionId
  const submitted = rt.submitResult({ taskId, executionId: workerExec, summary: 'note.txt delivered', checksPassed: true, artifactRefs: ['note.txt'] }, 'run', { kind: 'member', role: 'worker', id: 'w1' })
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  assert.equal(rt.settleExecution('run', taskId, workerExec, { status: 'completed', text: 'done' }).ok, true)
  const pending = rt.nextAutomaticReview('run')
  const review = rt.startReviewExecution('run', taskId, { memberId: 'r1', targetExecutionId: workerExec, targetResultId: pending.resultId })
  assert.equal(review.ok, true, JSON.stringify(review))
  const passed = rt.submitReview({
    taskId, executionId: workerExec, resultId: pending.resultId, verdict: 'pass',
    reason: 'Read note.txt and verified the delivery', evidenceRefs: ['note.txt'],
  }, 'run', { kind: 'member', role: 'reviewer', id: 'r1' }, { executionId: review.executionId })
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.state, 'completed')
  assert.equal(rt.settleExecution('run', taskId, review.executionId, {
    status: 'unknown', timedOut: true, stopConfirmed: true, detail: 'ACP session/prompt timed out after 250ms',
  }).ok, true)
  const after = rt.getTask({ taskId }, 'run').task
  assert.equal(after.state, 'completed')
  assert.equal(after.needsAdjudication, undefined)
  assert.equal(after.review.verdict, 'pass')
  assert.equal(rt.nextAutomaticReview('run'), null)
  const reviewExec = rt.getStatus('run').executions.find((row) => row.executionId === review.executionId)
  assert.equal(reviewExec.state, 'finished')
})

test('Antigravity readiness uses one blocking reason for missing binary and handshake success', async () => {
  const missing = createAcpAdapter({
    id: 'antigravity', displayName: 'Antigravity (agy)',
    bin: 'Z:\\definitely-missing\\agy.exe', binNames: ['definitely-missing-agy-r22'], extraCandidates: [],
  })
  const unavailable = missing.availability()
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'binary_missing')
  assert.equal(protocolProbeLabel({ ok: false, code: 'binary_missing', detail: unavailable.detail }), '未检测到 ACP 可执行文件')
  assert.equal(agentRunState({
    unifiedSession: true, connectorReady: true, connectorAvailable: false, connectorBlockedReason: unavailable.detail,
  }).label, '未检测到 ACP 可执行文件')

  const root = mkdtempSync(join(tmpdir(), 'concerto-r22-antigravity-probe-'))
  try {
    const ready = createAcpAdapter({
      id: 'antigravity', displayName: 'Antigravity (agy)',
      bin: process.execPath, args: [fixture], defaultCwd: root,
    })
    assert.equal(ready.availability().ok, true)
    const probe = await ready.probe({ cwd: root })
    assert.equal(probe.ok, true, JSON.stringify(probe))
    assert.equal(protocolProbeLabel({ ok: true }), '协议握手通过')
    assert.equal(agentRunState({
      unifiedSession: true, connectorReady: true, connectorAvailable: true, connectorProbe: { ok: true },
    }).label, '协议握手通过')
    assert.equal(agentRunState({
      unifiedSession: true, connectorReady: true, connectorAvailable: true, connectorProbe: { ok: false, code: 'handshake_failed', detail: 'bad handshake' },
    }).label, '协议握手失败')
  } finally {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    rmSync(root, { recursive: true, force: true })
  }
})
