import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildDelegationEvidence,
  createVersionedArtifactReader,
  delegationDiagrams,
  delegationPendingText,
  describeArtifactReadFailure,
  resolveDelegationState,
} from '../packages/concerto-ui/delegation_evidence.js'

const baseCard = {
  taskId: 'task-1',
  projectId: 'project-1',
  projectName: '统一聊天',
  turnId: 'turn-1',
  title: '统一聊天交付',
  memberId: 'antigravity',
  state: 'review',
  executionId: 'exec-1',
  execution: { executionId: 'exec-1', memberId: 'antigravity', state: 'running' },
  attempt: 1,
  result: {
    resultId: 'result-1',
    summary: '执行者自述：v1 已提交。',
    at: '2026-11-29T01:00:00.000Z',
    artifactRefs: ['diagram:chat@v1'],
  },
  artifacts: [{
    kind: 'view', type: 'diagram', id: 'chat', version: 1, ref: 'diagram:chat@v1', title: '统一聊天架构 v1', label: '统一聊天架构 v1 v1',
  }],
  diagrams: [{ type: 'diagram', id: 'chat', version: 1, ref: 'diagram:chat@v1', title: '统一聊天架构 v1', source: '本任务交付', sourceTaskId: 'task-1' }],
  verification: { command: 'npm test', exitCode: 0, ok: true, timedOut: false, durationMs: 1200, ranAt: '2026-11-29T01:00:00.000Z', executionId: 'exec-1' },
  review: null,
  history: [],
  reviewFeedback: [],
}

test('chat evidence rows keep the current delivery and history on the same message model', () => {
  const card = {
    ...baseCard,
    history: [{
      resultId: 'result-0',
      executionId: 'exec-0',
      summary: '旧的执行者自述',
      at: '2026-11-28T23:00:00.000Z',
      artifacts: [{ kind: 'view', type: 'diagram', id: 'chat', version: 1, ref: 'diagram:chat@v1', title: '统一聊天架构 v1' }],
      execution: { executionId: 'exec-0', memberId: 'antigravity' },
      review: { reviewId: 'review-0', verdict: 'fail', reason: '需要补充证据', resultId: 'result-0', memberId: 'reviewer' },
    }],
  }
  const out = buildDelegationEvidence(card)
  assert.equal(out.rows.length, 2)
  assert.equal(out.current.resultId, 'result-1')
  assert.equal(out.current.project, '统一聊天')
  assert.equal(out.current.executor, 'antigravity')
  assert.equal(out.current.verification.command, 'npm test')
  assert.equal(out.current.verification.exitCode, 0)
  assert.equal(out.history[0].resultId, 'result-0')
  assert.equal(out.history[0].stateLabel, '历史交付 · 审查退回')
  assert.equal(out.history[0].review.verdict, 'fail')
})

test('rework and review states come from Runtime facts, not optimistic labels', () => {
  const failed = {
    ...baseCard,
    state: 'pending',
    review: { reviewId: 'review-1', verdict: 'fail', reason: '需要补充固定版本跳转', resultId: 'result-1' },
  }
  assert.equal(resolveDelegationState(failed).label, '返工中')
  assert.match(delegationPendingText(failed), /审查退回/)
  const passed = {
    ...baseCard,
    state: 'completed',
    review: { reviewId: 'review-2', verdict: 'pass', reason: '通过', resultId: 'result-1' },
  }
  assert.equal(resolveDelegationState(passed).label, '已验收')
  assert.equal(resolveDelegationState({ ...baseCard, state: 'cancelled' }).label, '已取消')
})

test('unknown runtime projection overrides stale running state', () => {
  const unknown = {
    ...baseCard,
    state: 'running',
    viewState: 'unknown',
    blockedReason: '未找到 Antigravity (agy) 可执行文件，请先安装或在插件配置中指定路径',
  }
  const status = resolveDelegationState(unknown)
  assert.equal(status.label, '状态未知')
  assert.equal(status.tone, 'error')
  assert.match(delegationPendingText(unknown), /阻塞/)
  assert.doesNotMatch(delegationPendingText(unknown), /执行中/)
  const withoutReason = { ...baseCard, state: 'running', viewState: 'unknown' }
  assert.match(delegationPendingText(withoutReason), /状态未知/)
  assert.doesNotMatch(delegationPendingText(withoutReason), /执行中/)
})

test('awaiting claim is a real pending claim, not unknown', () => {
  const card = {
    ...baseCard,
    state: 'running',
    viewState: 'awaiting_claim',
    claimState: 'awaiting_claim',
    executionId: 'exec-awaiting',
    execution: { executionId: 'exec-awaiting', memberId: 'doubao', state: 'running' },
    result: null,
    review: null,
  }
  const status = resolveDelegationState(card)
  assert.equal(status.label, '待领取')
  assert.equal(status.tone, 'queued')
  assert.equal(delegationPendingText(card), '等待成员领取')
  assert.doesNotMatch(delegationPendingText(card), /状态未知|需人工裁决/)
})

test('fixed diagram metadata is separated from body and latest-only issues are explicit', () => {
  const card = {
    ...baseCard,
    diagrams: [
      ...baseCard.diagrams,
      { type: 'diagram', id: 'latest', version: null, ref: 'diagram:latest', title: '没有固定版本' },
    ],
    artifactIssues: [{ kind: 'view', type: 'diagram', id: 'latest', ref: 'diagram:latest', reason: 'latest_only' }],
  }
  const diagrams = delegationDiagrams(card)
  assert.equal(diagrams.length, 1, '只有固定版本进入可展开区域')
  assert.equal(diagrams[0].ref, 'diagram:chat@v1')
  assert.equal(card.diagrams[0].data, undefined)
  const rows = buildDelegationEvidence(card)
  assert.equal(rows.current.artifactIssues[0].reason, 'latest_only')
})

test('artifact read failures distinguish permission, missing version and unknown errors', () => {
  assert.equal(describeArtifactReadFailure({ status: 403 }).tone, 'denied')
  assert.equal(describeArtifactReadFailure({ status: 401 }).tone, 'denied')
  assert.equal(describeArtifactReadFailure({ status: 404 }).tone, 'missing')
  assert.equal(describeArtifactReadFailure({ status: 500, message: 'boom' }).tone, 'error')
})

test('one fixed version is loaded once across repeated and concurrent expands', async () => {
  let calls = 0
  const reader = createVersionedArtifactReader(async ({ version }) => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { ok: true, id: 'chat', version }
  })
  const [first, second] = await Promise.all([
    reader.load('session:diagram:chat@v1', { version: 1 }),
    reader.load('session:diagram:chat@v1', { version: 1 }),
  ])
  assert.equal(first.version, 1)
  assert.equal(second.version, 1)
  assert.equal(calls, 1)
  const third = await reader.load('session:diagram:chat@v1', { version: 1 })
  assert.equal(third.version, 1)
  assert.equal(calls, 1, '重复展开复用当前视图数据')
  await reader.load('session:diagram:chat@v2', { version: 2 })
  assert.equal(calls, 2)
  assert.equal(reader.has('session:diagram:chat@v1'), true)
  assert.equal(reader.peek('session:diagram:chat@v2').version, 2)
})
