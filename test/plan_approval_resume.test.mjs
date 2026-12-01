import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createPlanResumeCoordinator } from '../packages/concerto-core/desktop/plan_resume.mjs'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'

const user = { kind: 'user', id: 'local-owner' }
const commander = { kind: 'member', role: 'commander', id: 'codex', teamSessionId: 'run-1' }
const payload = { title: 'Doc patch', objective: 'Append one line', acceptance: ['Line present'], constraints: [], dependsOn: [], assigneeRole: 'worker', preferredMemberId: 'w1' }

function makeProject(overrides = {}) {
  return { projectId: 'proj-1', runId: 'run-1', sessionId: 'desk-1', cwd: 'C:\\work', ...overrides }
}

function makeSessionManager({ status = 'idle', present = true } = {}) {
  const session = {
    id: 'sess-1',
    agentId: 'codex',
    projectId: 'proj-1',
    roleKind: 'commander',
    status,
    messages: [
      { id: 'msg-old', role: 'user', turnId: 'turn-old', text: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'msg-1', role: 'user', turnId: 'turn-1', text: 'append line', createdAt: '2026-01-01T00:00:01.000Z' },
      { id: 'msg-a', role: 'assistant', turnId: 'turn-1', text: 'plan', createdAt: '2026-01-01T00:00:02.000Z' },
    ],
  }
  const sends = []
  const manager = {
    get(id) {
      if (!present || id !== 'sess-1') return { ok: false, code: 'not_found' }
      return { ok: true, session: structuredClone(session) }
    },
    list({ projectId } = {}) {
      if (!present || (projectId && projectId !== 'proj-1')) return []
      return [{ id: 'sess-1', roleKind: 'commander', projectId: 'proj-1', updatedAt: '2026-01-01T00:00:02.000Z' }]
    },
    sendMessage(id, input) {
      const existing = sends.find((item) => item.transferId && item.transferId === input.transferId)
      if (existing) return { ok: true, replayed: true, turnId: existing.turnId, userMessage: { id: existing.messageId } }
      const turnId = `turn-resume-${sends.length + 1}`
      const messageId = `msg-resume-${sends.length + 1}`
      sends.push({ id, text: input.text, transferId: input.transferId, origin: input.origin, resumeOf: input.resumeOf, turnId, messageId })
      session.messages.push({ id: messageId, role: 'user', turnId, text: input.text, origin: input.origin, resumeOf: input.resumeOf, createdAt: new Date().toISOString() })
      return { ok: true, turnId, userMessage: { id: messageId } }
    },
  }
  return { manager, sends, session, setStatus(next) { session.status = next } }
}

function seed(runtime) {
  runtime.bindSession('cmd', 'run-1', { projectId: 'proj-1', teamId: 'team-1', commanderId: 'codex', requirePlanApproval: true })
  runtime.publishViewObject('run-1', {
    id: 'plan', type: 'checklist', title: 'Plan', expectedVersion: 0,
    data: { items: [{ label: 'do work' }] },
  }, commander)
  const proposed = runtime.submit({
    decisionId: 'propose-1',
    expectedPlanRevision: runtime.getStatus('run-1').planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan', planVersion: 1 },
  }, 'run-1', commander)
  assert.equal(proposed.ok, true)
  return { proposalId: proposed.result.proposalId, proposedAt: runtime.getStatus('run-1').planGate.proposedAt }
}

function setup(options = {}) {
  const dir = mkdtempSync(join(os.tmpdir(), 'concerto-r23-'))
  const runtime = createTeamRuntime({ statePath: join(dir, 'runtime.json') })
  const seeded = seed(runtime)
  const fake = makeSessionManager(options)
  const coordinator = createPlanResumeCoordinator({
    runtime,
    sessionManager: fake.manager,
    listProjects: () => [makeProject()],
    triggerAutoCascade: async () => [],
    logger: { warn() {} },
  })
  return { dir, runtime, ...seeded, ...fake, coordinator }
}

test('R23 normal approval resumes once and binds the task source back to the original message', async (t) => {
  const ctx = setup()
  t.after(() => rmSync(ctx.dir, { recursive: true, force: true }))
  const approved = await ctx.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'desk-1', proposalId: ctx.proposalId, commandId: 'ui-click-1', actor: user,
  })
  assert.equal(approved.ok, true)
  assert.equal(approved.planGate.status, 'approved')
  assert.equal(approved.planGate.resume.status, 'started')
  assert.equal(approved.planGate.resume.sourceSessionId, 'sess-1')
  assert.equal(approved.planGate.resume.sourceTurnId, 'turn-1')
  assert.equal(approved.planGate.resume.sourceMessageId, 'msg-1')
  assert.equal(ctx.sends.length, 1)
  assert.match(ctx.sends[0].text, /checklist:plan@v1/)
  assert.equal(ctx.sends[0].origin, 'plan-resume')
  assert.equal(ctx.sends[0].resumeOf.sourceTurnId, 'turn-1')

  // 重复点击（新 commandId）和事件重放（同 commandId）都复用同一条继续记录。
  const again = await ctx.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'sess-1', proposalId: ctx.proposalId, commandId: 'ui-click-2', actor: user,
  })
  const replay = await ctx.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'sess-1', proposalId: ctx.proposalId, commandId: 'ui-click-1', actor: user,
  })
  assert.equal(again.planGate.resume.status, 'started')
  assert.equal(replay.planGate.resume.status, 'started')
  assert.equal(ctx.sends.length, 1)
  assert.equal(ctx.runtime.getStatus('run-1').events.filter((event) => event.type === 'plan.resume' && event.payload.status === 'started').length, 1)
})

test('R23 a replacement plan invalidates the old pending approval and never resumes the old proposal', async (t) => {
  const ctx = setup()
  t.after(() => rmSync(ctx.dir, { recursive: true, force: true }))
  ctx.runtime.publishViewObject('run-1', {
    id: 'plan', type: 'checklist', title: 'Plan', expectedVersion: 1,
    data: { items: [{ label: 'do work differently' }] },
  }, commander)
  const v2 = ctx.runtime.submit({
    decisionId: 'propose-2',
    expectedPlanRevision: ctx.runtime.getStatus('run-1').planRevision,
    action: 'propose_plan',
    payload: { planId: 'plan', planVersion: 2 },
  }, 'run-1', commander)
  assert.equal(v2.result.status, 'pending')
  const stale = await ctx.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'sess-1', proposalId: ctx.proposalId, commandId: 'old-page', actor: user,
  })
  assert.equal(stale.code, 'stale')
  assert.equal(ctx.sends.length, 0)
})

test('R23 a busy commander is deferred, then resumed exactly once when the session becomes idle', async (t) => {
  const ctx = setup({ status: 'running' })
  t.after(() => rmSync(ctx.dir, { recursive: true, force: true }))
  const approved = await ctx.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'sess-1', proposalId: ctx.proposalId, commandId: 'busy-click', actor: user,
  })
  assert.equal(approved.planGate.resume.status, 'deferred')
  assert.equal(approved.planGate.resume.reason, 'commander_busy')
  assert.equal(ctx.sends.length, 0)
  ctx.setStatus('idle')
  const retried = await ctx.coordinator.retrySession('sess-1')
  assert.equal(retried.length, 1)
  assert.equal(retried[0].planGate.resume.status, 'started')
  assert.equal(ctx.sends.length, 1)
  await ctx.coordinator.retrySession('sess-1')
  assert.equal(ctx.sends.length, 1)
})

test('R23 an unavailable commander or a missing source message blocks with a visible reason', async (t) => {
  const missing = setup({ present: false })
  t.after(() => rmSync(missing.dir, { recursive: true, force: true }))
  const blocked = await missing.coordinator.approve({
    teamSessionId: 'run-1', project: makeProject(), sourceSessionId: 'sess-1', proposalId: missing.proposalId, commandId: 'missing-click', actor: user,
  })
  assert.equal(blocked.planGate.resume.status, 'blocked')
  assert.equal(blocked.planGate.resume.reason, 'source_session_missing')
  assert.equal(missing.sends.length, 0)
})

test('R23 restart reconciles a pending resume record without another user message', async (t) => {
  const ctx = setup()
  t.after(() => rmSync(ctx.dir, { recursive: true, force: true }))
  // 模拟批准已落盘、续接尚未启动时进程退出。
  const approved = ctx.runtime.approvePlan('run-1', {
    proposalId: ctx.proposalId,
    commandId: 'before-restart',
    resume: {
      proposalId: ctx.proposalId,
      planRef: { type: 'checklist', id: 'plan', title: 'Plan', version: 1 },
      projectId: 'proj-1',
      runId: 'run-1',
      sourceSessionId: 'sess-1',
      sourceAgentId: 'codex',
      sourceTurnId: 'turn-1',
      sourceMessageId: 'msg-1',
      status: 'pending',
    },
  }, user)
  assert.equal(approved.planGate.resume.status, 'pending')
  const restarted = createPlanResumeCoordinator({
    runtime: ctx.runtime,
    sessionManager: ctx.manager,
    listProjects: () => [makeProject()],
    triggerAutoCascade: async () => [],
    logger: { warn() {} },
  })
  const rows = await restarted.reconcileAll()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].planGate.resume.status, 'started')
  assert.equal(ctx.sends.length, 1)
  assert.equal(ctx.runtime.getStatus('run-1').planGate.resume.sourceTurnId, 'turn-1')
})

test('R23 a stale source turn is blocked instead of silently resuming the wrong message', async (t) => {
  const ctx = setup()
  t.after(() => rmSync(ctx.dir, { recursive: true, force: true }))
  ctx.runtime.approvePlan('run-1', {
    proposalId: ctx.proposalId,
    commandId: 'stale-source',
    resume: {
      proposalId: ctx.proposalId,
      planRef: { type: 'checklist', id: 'plan', title: 'Plan', version: 1 },
      projectId: 'proj-1',
      runId: 'run-1',
      sourceSessionId: 'sess-1',
      sourceAgentId: 'codex',
      sourceTurnId: 'turn-gone',
      sourceMessageId: 'msg-gone',
      status: 'pending',
    },
  }, user)
  const out = await ctx.coordinator.reconcileAll()
  assert.equal(out[0].planGate.resume.status, 'blocked')
  assert.equal(out[0].planGate.resume.reason, 'source_mismatch')
  assert.equal(ctx.sends.length, 0)
})
