import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'

const meta = (projectId = 'p-r25', teamId = 't-r25') => ({
  projectId,
  teamId,
  teamName: 'R25 review pinning',
  commanderId: 'c1',
  commander: { id: 'c1', source: 'hosted' },
  reviewPolicy: { requiresReview: true },
  members: [
    { id: 'w1', roleKind: 'worker', source: 'hosted' },
    { id: 'r1', roleKind: 'reviewer', source: 'hosted' },
  ],
})

const commander = { kind: 'member', id: 'c1', role: 'commander' }
const worker = { kind: 'member', id: 'w1', role: 'worker' }
const reviewer = { kind: 'member', id: 'r1', role: 'reviewer' }

function createRun() {
  const statePath = join(mkdtempSync(join(tmpdir(), 'concerto-pin-')), 'runtime.json')
  return createTeamRuntime({ statePath })
}

function createTask(rt, scope, id = 'r25-checks', taskId = 'task-1') {
  const created = rt.submit({
    decisionId: `create-${taskId}`,
    expectedPlanRevision: 1,
    action: 'create_task',
    payload: {
      title: 'Pinned checklist delivery',
      objective: 'Worker cites the checklist version it delivered',
      constraints: [],
      acceptance: ['checklist evidence'],
      dependsOn: [],
      assigneeRole: 'worker',
      requiresReview: true,
      requiredViews: [{ type: 'checklist', id, requiredForAcceptance: true }],
    },
  }, scope)
  assert.equal(created.ok, true)
  return created
}

function publishChecklist(rt, scope, { id = 'r25-checks', taskId = 'task-1', version = 0, label = 'v1', actor = commander } = {}) {
  return rt.publishViewObject(scope, {
    id,
    type: 'checklist',
    title: 'R25 checklist',
    taskId,
    ...(actor === worker ? { executionId: rt.getTask({ taskId }, scope).task.executionId } : {}),
    expectedVersion: version,
    data: { items: [{ id: 'build', label, checked: label.startsWith('v1') }] },
  }, actor)
}

function submitDelivery(rt, scope, executionId, refs, taskId = 'task-1') {
  return rt.submitResult({
    taskId,
    executionId,
    summary: 'checklist delivery',
    checksPassed: true,
    needsReview: true,
    artifactRefs: refs,
  }, scope, worker)
}

test('review pins the explicit checklist v1 after a different v2 is published, and v1 remains readable', () => {
  const rt = createRun()
  rt.bindSession('cmd', 'run', meta())
  createTask(rt, 'run')
  const v1 = publishChecklist(rt, 'run', { label: 'v1: reviewed content' })
  assert.equal(v1.version, 1)
  assert.equal(v1.authorId, 'c1')

  const execution = rt.startExecution('run', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  assert.equal(execution.ok, true)
  const result = submitDelivery(rt, 'run', execution.executionId, ['checklist:r25-checks@v1'])
  assert.equal(result.ok, true)
  assert.equal(result.state, 'review')

  let task = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(task.result.delivery.evidence[0].ref, 'checklist:r25-checks@v1')

  const v2 = publishChecklist(rt, 'run', { version: 1, label: 'v2: different content' })
  assert.equal(v2.version, 2)
  assert.equal(task.state, 'review')
  assert.equal(rt.readViewObject('run', { id: 'r25-checks', version: 1 }).data.items[0].label, 'v1: reviewed content')
  assert.equal(rt.readViewObject('run', { id: 'r25-checks' }).version, 2)

  assert.equal(rt.settleExecution('run', 'task-1', execution.executionId, { status: 'completed', text: 'done' }).ok, true)
  const reviewExecution = rt.startReviewExecution('run', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  assert.equal(reviewExecution.ok, true)
  const readBeforeVerdict = rt.readViewObject('run', { id: 'r25-checks', version: 1 })
  assert.equal(readBeforeVerdict.version, 1)
  assert.equal(readBeforeVerdict.data.items[0].label, 'v1: reviewed content')

  const reviewed = rt.submitReview({
    taskId: 'task-1',
    executionId: execution.executionId,
    resultId: task.result.resultId,
    verdict: 'pass',
    reason: 'Reviewed the explicit v1 delivery',
    evidenceRefs: ['checklist:r25-checks@v1'],
  }, 'run', reviewer, { executionId: reviewExecution.executionId })
  assert.equal(reviewed.ok, true)
  assert.equal(reviewed.state, 'completed')

  task = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(task.review.reviewId, 'review-1')
  assert.equal(task.review.executionId, execution.executionId)
  assert.equal(task.review.resultId, task.result.resultId)
  assert.deepEqual(task.review.pinnedObjectVersions.map(({ id, version, type }) => ({ id, version, type })), [
    { id: 'r25-checks', version: 1, type: 'checklist' },
  ])
  assert.equal(task.viewObjectVersions['r25-checks'], 1)
  assert.equal(task.review.evidenceRefs.includes('checklist:r25-checks@v1'), true)
  assert.equal(rt.readViewObject('run', { id: 'r25-checks', version: 1 }).data.items[0].label, 'v1: reviewed content')
  assert.equal(rt.readViewObject('run', { id: 'r25-checks' }).data.items[0].label, 'v2: different content')

  const reviewHistory = rt.getStatus('run').tasks.find((entry) => entry.taskId === 'task-1').deliveryHistory
    .find((event) => event.type === 'review.submitted')
  assert.equal(reviewHistory.payload.review.reviewId, 'review-1')
  assert.equal(reviewHistory.payload.review.pinnedObjectVersions[0].version, 1)
})

test('a foreign-project checklist reference is rejected instead of being pinned', () => {
  const rt = createRun()
  rt.bindSession('cmd-a', 'run-a', meta('p-a', 't-a'))
  createTask(rt, 'run-a')
  const execution = rt.startExecution('run-a', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  const local = publishChecklist(rt, 'run-a', { label: 'v1: local' })
  assert.equal(local.version, 1)
  assert.equal(submitDelivery(rt, 'run-a', execution.executionId, ['checklist:r25-checks@v1']).ok, true)
  assert.equal(rt.settleExecution('run-a', 'task-1', execution.executionId, { status: 'completed' }).ok, true)

  rt.bindSession('cmd-b', 'run-b', meta('p-b', 't-b'))
  createTask(rt, 'run-b', 'foreign-checks')
  const foreign = publishChecklist(rt, 'run-b', { id: 'foreign-checks', label: 'foreign v1' })
  assert.equal(foreign.version, 1)

  const reviewExecution = rt.startReviewExecution('run-a', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  assert.equal(reviewExecution.ok, true)
  const task = rt.getTask({ taskId: 'task-1' }, 'run-a').task
  const rejected = rt.submitReview({
    taskId: 'task-1',
    executionId: execution.executionId,
    resultId: task.result.resultId,
    verdict: 'pass',
    reason: 'attempt foreign evidence',
    evidenceRefs: ['checklist:foreign-checks@v1'],
  }, 'run-a', reviewer, { executionId: reviewExecution.executionId })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'precondition_failed')
  assert.match(rejected.detail, /review evidence is not bound to this delivery/)
  assert.equal(rt.getTask({ taskId: 'task-1' }, 'run-a').task.review, undefined)
})

test('the same delivery cannot dispatch a second review while the first review is active', () => {
  const rt = createRun()
  rt.bindSession('cmd', 'run', meta())
  createTask(rt, 'run')
  const execution = rt.startExecution('run', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  publishChecklist(rt, 'run', { label: 'v1: duplicate guard' })
  assert.equal(submitDelivery(rt, 'run', execution.executionId, ['checklist:r25-checks@v1']).ok, true)
  assert.equal(rt.settleExecution('run', 'task-1', execution.executionId, { status: 'completed' }).ok, true)

  const first = rt.startReviewExecution('run', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  assert.equal(first.ok, true)
  const second = rt.startReviewExecution('run', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'precondition_failed')
  assert.match(second.detail, /review|active|unconfirmed/i)
})

test('rework v2 keeps the first review readable at v1 while the new review pins v2', () => {
  const rt = createRun()
  rt.bindSession('cmd', 'run', meta())
  createTask(rt, 'run')
  const v1 = publishChecklist(rt, 'run', { label: 'v1: first delivery' })
  assert.equal(v1.version, 1)
  const firstExecution = rt.startExecution('run', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  assert.equal(submitDelivery(rt, 'run', firstExecution.executionId, ['checklist:r25-checks@v1']).ok, true)
  assert.equal(rt.settleExecution('run', 'task-1', firstExecution.executionId, { status: 'completed' }).ok, true)

  const firstReview = rt.startReviewExecution('run', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  const firstTask = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(rt.submitReview({
    taskId: 'task-1',
    executionId: firstExecution.executionId,
    resultId: firstTask.result.resultId,
    verdict: 'fail',
    reason: 'Need a v2 revision',
    evidenceRefs: ['checklist:r25-checks@v1'],
  }, 'run', reviewer, { executionId: firstReview.executionId }).ok, true)
  assert.equal(rt.settleExecution('run', 'task-1', firstReview.executionId, { status: 'completed' }).ok, true)
  assert.equal(rt.getTask({ taskId: 'task-1' }, 'run').task.state, 'pending')

  const secondExecution = rt.startExecution('run', 'task-1', { memberId: 'w1', connectorId: 'codex' })
  assert.equal(secondExecution.ok, true)
  const v2 = publishChecklist(rt, 'run', { version: 1, label: 'v2: rework content' })
  assert.equal(v2.version, 2)
  assert.equal(submitDelivery(rt, 'run', secondExecution.executionId, ['checklist:r25-checks@v2']).ok, true)
  assert.equal(rt.settleExecution('run', 'task-1', secondExecution.executionId, { status: 'completed' }).ok, true)

  const secondReview = rt.startReviewExecution('run', 'task-1', { memberId: 'r1', connectorId: 'codex' })
  const secondTask = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(rt.submitReview({
    taskId: 'task-1',
    executionId: secondExecution.executionId,
    resultId: secondTask.result.resultId,
    verdict: 'pass',
    reason: 'Reviewed the v2 rework',
    evidenceRefs: ['checklist:r25-checks@v2'],
  }, 'run', reviewer, { executionId: secondReview.executionId }).ok, true)

  const finalTask = rt.getTask({ taskId: 'task-1' }, 'run').task
  assert.equal(finalTask.state, 'completed')
  assert.equal(finalTask.review.reviewId, 'review-2')
  assert.deepEqual(finalTask.review.pinnedObjectVersions.map(({ version }) => version), [2])
  assert.equal(rt.readViewObject('run', { id: 'r25-checks', version: 1 }).data.items[0].label, 'v1: first delivery')
  assert.equal(rt.readViewObject('run', { id: 'r25-checks', version: 2 }).data.items[0].label, 'v2: rework content')

  const reviews = rt.getStatus('run').tasks.find((entry) => entry.taskId === 'task-1').deliveryHistory
    .filter((event) => event.type === 'review.submitted')
  assert.equal(reviews.length, 2)
  assert.equal(reviews[0].payload.review.pinnedObjectVersions[0].version, 1)
  assert.equal(reviews[1].payload.review.pinnedObjectVersions[0].version, 2)
})
