import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'
import { createTaskRunner } from '../packages/concerto-core/runtime/runner.mjs'
import { createAcpAdapter } from '../packages/concerto-core/connector/acp-adapter.mjs'

const fixture = resolve('test/fixtures/acp-review-verdict-server.mjs')

const basePayload = {
  title: 'ACP review completion', objective: 'Submit a bounded delivery for review',
  acceptance: ['note.txt is delivered'], constraints: [], dependsOn: [], assigneeRole: 'worker',
  requiresReview: true,
}

function sessionRuntime(root) {
  const rt = createTeamRuntime({ statePath: join(root, 'runtime.json') })
  rt.bindSession('cmd', 'run', {
    teamId: 'r28-team', projectId: 'r28-project', commanderId: 'c1',
    reviewPolicy: { requiresReview: true, version: 'r28@1' },
  })
  return rt
}

function createTask(rt, title) {
  const status = rt.getStatus('run')
  const out = rt.submit({
    decisionId: `create-${title}`, expectedPlanRevision: status.planRevision, action: 'create_task',
    payload: { ...basePayload, title },
  }, 'run')
  assert.equal(out.ok, true, JSON.stringify(out))
  return out.result.taskId
}

function prepareReviewedTask(rt, cwd, title) {
  const taskId = createTask(rt, title)
  const worker = rt.startExecution('run', taskId, {
    memberId: 'w1', connectorId: 'acp-fixture', writeScope: cwd,
  })
  assert.equal(worker.ok, true, JSON.stringify(worker))
  const submitted = rt.submitResult({
    taskId, executionId: worker.executionId, summary: 'note.txt delivered', checksPassed: true,
    artifactRefs: ['note.txt'],
  }, 'run', { kind: 'member', role: 'worker', id: 'w1' })
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  assert.equal(submitted.state, 'review')
  assert.equal(rt.settleExecution('run', taskId, worker.executionId, { status: 'completed', text: 'done' }).ok, true)
  const pending = rt.nextAutomaticReview('run')
  assert.equal(pending?.taskId, taskId)
  return { taskId, workerExecutionId: worker.executionId, resultId: pending.resultId }
}

function setFixtureEnv({ mode, taskId, workerExecutionId, resultId, pidFile }) {
  process.env.ACP_FIXTURE_MODE = mode
  process.env.ACP_FIXTURE_TASK_ID = taskId
  process.env.ACP_FIXTURE_TARGET_EXECUTION_ID = workerExecutionId
  process.env.ACP_FIXTURE_TARGET_RESULT_ID = resultId
  process.env.ACP_FIXTURE_EVIDENCE = 'note.txt'
  process.env.ACP_FIXTURE_PID_FILE = pidFile
}

function makeAdapter(cwd, extra = {}) {
  return createAcpAdapter({
    id: 'acp-fixture', displayName: 'ACP review verdict fixture',
    bin: process.execPath, args: [fixture], defaultCwd: cwd, ...extra,
  })
}

function makeRunner(rt, adapter, cwd) {
  return createTaskRunner({
    runtime: rt, registry: { get: (id) => id === 'acp-fixture' ? adapter : null }, defaultCwd: cwd,
  })
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 30))
  }
  throw new Error('timed out waiting for fixture state')
}

function taskOf(rt, taskId) {
  return rt.getStatus('run').tasks.find((row) => row.taskId === taskId)
}

function executionOf(rt, executionId) {
  return rt.getStatus('run').executions.find((row) => row.executionId === executionId)
}

function reviewEvents(rt, taskId, type) {
  return rt.getStatus('run').events.filter((event) => event.type === type && event.taskId === taskId)
}

function readLog(path) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

async function waitForReviewSettled(rt, taskId, reviewExecutionId) {
  await waitFor(() => taskOf(rt, taskId)?.state === 'completed')
  await waitFor(() => {
    const state = executionOf(rt, reviewExecutionId)?.state
    return state === 'finished' || state === 'stopped'
  })
}

test('valid ACP verdict ends the review turn promptly and never emits execution.failed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r28-acp-normal-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const rt = sessionRuntime(root)
  const { taskId, workerExecutionId, resultId } = prepareReviewedTask(rt, cwd, 'normal review')
  const pidFile = join(root, 'pids.jsonl')
  setFixtureEnv({ mode: 'normal', taskId, workerExecutionId, resultId, pidFile })
  const adapter = makeAdapter(cwd)
  const runner = makeRunner(rt, adapter, cwd)
  const review = runner.dispatchReview({
    scope: 'run', taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: workerExecutionId, targetResultId: resultId, approvals: 'accept',
  })
  assert.equal(review.ok, true, JSON.stringify(review))

  await waitForReviewSettled(rt, taskId, review.executionId)
  const task = taskOf(rt, taskId)
  assert.equal(task.state, 'completed')
  assert.equal(task.review.verdict, 'pass')
  assert.equal(task.review.reviewExecutionId, review.executionId)
  assert.equal(task.needsAdjudication, false)

  const submitted = reviewEvents(rt, taskId, 'review.submitted')
  assert.equal(submitted.length, 1)
  const failed = rt.getStatus('run').events.filter((event) => event.executionId === review.executionId && event.type === 'execution.failed')
  assert.equal(failed.length, 0)
  const settledEvents = rt.getStatus('run').events.filter((event) => event.executionId === review.executionId && event.type === 'execution.completed')
  assert.ok(settledEvents.length >= 1)
  const completedAt = Date.parse(settledEvents.at(-1).recordedAt)
  const acceptedAt = Date.parse(submitted[0].recordedAt)
  assert.ok(Number.isFinite(completedAt) && Number.isFinite(acceptedAt))
  assert.ok(completedAt - acceptedAt < 3000, `review completion took ${completedAt - acceptedAt}ms`)

  const log = readLog(pidFile)
  assert.equal(log.filter((entry) => entry.event === 'submit_review.accepted').length, 1)
  assert.equal(log.filter((entry) => entry.event === 'session.prompt').length, 1)
  assert.equal(log.filter((entry) => entry.event === 'session.cancel').length, 1)
})

test('a rejected verdict does not end the turn; the reviewer can correct and submit once', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r28-acp-correct-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const rt = sessionRuntime(root)
  const { taskId, workerExecutionId, resultId } = prepareReviewedTask(rt, cwd, 'corrected review')
  const pidFile = join(root, 'pids.jsonl')
  setFixtureEnv({ mode: 'reject_then_fix', taskId, workerExecutionId, resultId, pidFile })
  const runner = makeRunner(rt, makeAdapter(cwd), cwd)
  const review = runner.dispatchReview({
    scope: 'run', taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: workerExecutionId, targetResultId: resultId, approvals: 'accept',
  })
  assert.equal(review.ok, true, JSON.stringify(review))

  await waitForReviewSettled(rt, taskId, review.executionId)
  const log = readLog(pidFile)
  const rejected = log.find((entry) => entry.event === 'submit_review.rejected')
  const accepted = log.find((entry) => entry.event === 'submit_review.accepted')
  assert.equal(rejected?.result?.ok, false)
  assert.equal(rejected?.result?.code, 'precondition_failed')
  assert.equal(accepted?.result?.ok, true)
  assert.equal(accepted?.result?.persisted, true)
  assert.equal(reviewEvents(rt, taskId, 'review.submitted').length, 1)
  assert.equal(taskOf(rt, taskId).state, 'completed')
})

test('a duplicate verdict after completion is rejected and never creates a second review', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r28-acp-duplicate-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const rt = sessionRuntime(root)
  const { taskId, workerExecutionId, resultId } = prepareReviewedTask(rt, cwd, 'duplicate review')
  const pidFile = join(root, 'pids.jsonl')
  setFixtureEnv({ mode: 'duplicate', taskId, workerExecutionId, resultId, pidFile })
  const runner = makeRunner(rt, makeAdapter(cwd), cwd)
  const review = runner.dispatchReview({
    scope: 'run', taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: workerExecutionId, targetResultId: resultId, approvals: 'accept',
  })
  assert.equal(review.ok, true, JSON.stringify(review))

  await waitForReviewSettled(rt, taskId, review.executionId)
  const log = readLog(pidFile)
  const accepted = log.find((entry) => entry.event === 'submit_review.accepted')
  assert.equal(accepted?.result?.ok, true)
  assert.equal(reviewEvents(rt, taskId, 'review.submitted').length, 1)
  const repeat = rt.submitReview({
    taskId, executionId: workerExecutionId, resultId, verdict: 'pass',
    reason: 'duplicate after completion', evidenceRefs: ['note.txt'],
  }, 'run', { kind: 'member', role: 'reviewer', id: 'r1' }, { executionId: review.executionId })
  assert.equal(repeat.ok, false)
  assert.equal(repeat.code, 'invalid_transition')
  assert.equal(reviewEvents(rt, taskId, 'review.submitted').length, 1)
  assert.equal(taskOf(rt, taskId).review.reviewId, 'review-1')
})

test('a late prompt timeout after a valid verdict is absorbed as completed turn end', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r28-acp-late-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const rt = sessionRuntime(root)
  const { taskId, workerExecutionId, resultId } = prepareReviewedTask(rt, cwd, 'late timeout review')
  const pidFile = join(root, 'pids.jsonl')
  setFixtureEnv({ mode: 'late_timeout', taskId, workerExecutionId, resultId, pidFile })
  const runner = makeRunner(rt, makeAdapter(cwd, { promptTimeoutMs: 250, reviewSettlementGraceMs: 1000 }), cwd)
  const review = runner.dispatchReview({
    scope: 'run', taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: workerExecutionId, targetResultId: resultId, approvals: 'accept',
  })
  assert.equal(review.ok, true, JSON.stringify(review))

  await waitForReviewSettled(rt, taskId, review.executionId)
  const task = taskOf(rt, taskId)
  assert.equal(task.state, 'completed')
  assert.equal(task.needsAdjudication, false)
  const reviewEventsForExecution = rt.getStatus('run').events.filter((event) => event.executionId === review.executionId)
  assert.equal(reviewEventsForExecution.some((event) => event.type === 'execution.failed'), false)
  assert.equal(reviewEventsForExecution.some((event) => event.type === 'execution.unknown'), false)
  const settled = reviewEventsForExecution.filter((event) => event.type === 'execution.settled').at(-1)
  assert.equal(settled?.payload?.lateTimeoutIgnored, true)
  assert.match(settled?.payload?.detail || '', /ignored late prompt timeout/)
  const log = readLog(pidFile)
  assert.equal(log.filter((entry) => entry.event === 'submit_review.accepted').length, 1)
  assert.equal(log.filter((entry) => entry.event === 'session.prompt').length, 1)
  assert.equal(log.filter((entry) => entry.event === 'session.cancel').length, 1)
})

test('the next review is dispatched in a fresh ACP process after the first review turn ends', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-r28-acp-next-'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'note.txt'), 'delivered\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const rt = sessionRuntime(root)
  const adapter = makeAdapter(cwd)
  const runner = makeRunner(rt, adapter, cwd)
  const pidFile = join(root, 'pids.jsonl')
  const first = prepareReviewedTask(rt, cwd, 'first review')
  setFixtureEnv({ mode: 'normal', ...first, pidFile })
  const firstReview = runner.dispatchReview({
    scope: 'run', taskId: first.taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: first.workerExecutionId, targetResultId: first.resultId, approvals: 'accept',
  })
  assert.equal(firstReview.ok, true, JSON.stringify(firstReview))
  await waitForReviewSettled(rt, first.taskId, firstReview.executionId)

  const second = prepareReviewedTask(rt, cwd, 'second review')
  setFixtureEnv({ mode: 'normal', ...second, pidFile })
  const secondReview = runner.dispatchReview({
    scope: 'run', taskId: second.taskId, connector: 'acp-fixture', cwd,
    targetExecutionId: second.workerExecutionId, targetResultId: second.resultId, approvals: 'accept',
  })
  assert.equal(secondReview.ok, true, JSON.stringify(secondReview))
  await waitForReviewSettled(rt, second.taskId, secondReview.executionId)

  assert.equal(taskOf(rt, first.taskId).state, 'completed')
  assert.equal(taskOf(rt, second.taskId).state, 'completed')
  assert.equal(reviewEvents(rt, second.taskId, 'review.submitted').length, 1)
  const pids = [...new Set(readLog(pidFile).filter((entry) => entry.event === 'session.new').map((entry) => entry.pid))]
  assert.equal(pids.length, 2, `expected one ACP process per review, got ${JSON.stringify(pids)}`)
})
