/**
 * Round 13：项目标签关闭/重开与席位租约派发闸门的回归。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'

import { createWorkspaceStore, WORKSPACE_HUB_TAB } from '../packages/concerto-core/desktop/workspace_store.mjs'
import { createAgentLeaseManager } from '../packages/concerto-core/desktop/agent_lease.mjs'
import { createSeatLeaseGuard, isLeaseGovernedMember } from '../packages/concerto-core/desktop/seat_dispatch_lease.mjs'
import { createDesktopMcpHub } from '../packages/concerto-core/desktop/mcp_hub.mjs'
import { createDesktopApp } from '../packages/concerto-core/desktop/desktop_server.mjs'

const tmpDir = (label) => mkdtempSync(join(os.tmpdir(), `concerto-r13-${label}-`))

function twoProjects() {
  const dir = tmpDir('tabs')
  const store = createWorkspaceStore({ stateDir: dir })
  const a = store.createProject({ name: 'A', cwd: 'C:/a', teamId: 't', sessionId: 'desk-a', runId: 'run-a', roster: { commander: 'codex', workers: ['opencode'], reviewers: ['claude-desktop'] } })
  const b = store.createProject({ name: 'B', cwd: 'C:/b', teamId: 't', sessionId: 'desk-b', runId: 'run-b', roster: { commander: 'codex', workers: ['opencode'], reviewers: [] } })
  return { dir, store, a: a.project.projectId, b: b.project.projectId }
}

test('closing a project tab keeps the project record, runId and seat lease intact', () => {
  const { dir, store, a, b } = twoProjects()
  try {
    const closed = store.closeTab(a)
    assert.equal(closed.ok, true)
    assert.equal(closed.activeTab, b, '关闭当前标签后选中相邻标签')

    const project = store.getProject(a)
    assert.ok(project, '项目记录仍在')
    assert.equal(project.runId, 'run-a')
    assert.equal(project.sessionId, 'desk-a')
    assert.equal(store.listProjects().find((item) => item.projectId === a).open, false)
    assert.equal(store.listProjects().find((item) => item.projectId === b).open, true)

    // 持久化：重启后仍保持「已关闭标签、项目仍在」
    const reopened = createWorkspaceStore({ stateDir: dir })
    assert.ok(reopened.getProject(a))
    assert.equal(reopened.listProjects().find((item) => item.projectId === a).open, false)

    const opened = reopened.openTab(a)
    assert.equal(opened.ok, true)
    assert.equal(opened.activeTab, a)
    assert.equal(reopened.getProject(a).runId, 'run-a')
    assert.equal(reopened.listProjects().find((item) => item.projectId === a).open, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('closing the last open tab falls back to the hub; ending the project removes the record', () => {
  const { dir, store, a } = twoProjects()
  try {
    store.closeTab(a)
    store.closeTab(store.listProjects().find((item) => item.projectId !== a).projectId)
    assert.equal(store.getActiveTab(), WORKSPACE_HUB_TAB)
    assert.ok(store.getProject(a), '关标签不删除项目')

    const removed = store.removeProject(a)
    assert.equal(removed.ok, true)
    assert.equal(store.getProject(a), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('seat lease guard blocks a second project until the holder releases, then hands off', () => {
  const lease = createAgentLeaseManager({ catalog: [{ id: 'codex' }] })
  const guard = createSeatLeaseGuard(lease)
  const target = { id: 'codex', roleKind: 'worker', source: 'external' }
  assert.equal(isLeaseGovernedMember(target), true)

  const first = guard({ scope: { projectId: 'proj-A' }, target, taskId: 'task-a' })
  assert.equal(first.ok, true)
  assert.equal(lease.leaseOf('codex').projectId, 'proj-A')

  const blocked = guard({ scope: { projectId: 'proj-B' }, target, taskId: 'task-b' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'lease_busy')
  assert.equal(blocked.memberId, 'codex', '保留指名成员')
  assert.equal(blocked.queuePosition, 1)
  assert.equal(blocked.blockedBy.projectId, 'proj-A')
  assert.equal(lease.leaseOf('codex').projectId, 'proj-A', '未抢占持有者')

  const released = lease.release('codex', { projectId: 'proj-A' })
  assert.equal(released.ok, true)
  assert.equal(released.handedOff.projectId, 'proj-B', '释放后按 FIFO 交接')

  const after = guard({ scope: { projectId: 'proj-B' }, target, taskId: 'task-b' })
  assert.equal(after.ok, true)
  assert.equal(lease.leaseOf('codex').projectId, 'proj-B')
  assert.equal(lease.leaseOf('codex').taskId, 'task-b', '交接租约沿用排队时的任务绑定')
})

test('removing a queued project clears its phantom queue item so FIFO handoff still reaches the next project', () => {
  const lease = createAgentLeaseManager({ catalog: [{ id: 'doubao' }] })
  assert.equal(lease.acquire({ agentId: 'doubao', projectId: 'proj-A' }).granted, true)
  const queuedB = lease.acquire({ agentId: 'doubao', projectId: 'proj-B' })
  const queuedC = lease.acquire({ agentId: 'doubao', projectId: 'proj-C' })
  assert.equal(queuedB.position, 1)
  assert.equal(queuedC.position, 2)

  const cleaned = lease.releaseProject('proj-B')
  assert.equal(cleaned.ok, true)
  assert.deepEqual(cleaned.dequeued, ['doubao'], '删除排队中的 B 时移除其队列项')
  assert.equal(cleaned.released.length, 0, 'B 未持有租约')
  assert.equal(lease.leaseOf('doubao').projectId, 'proj-A', '持有者不受影响')

  const released = lease.release('doubao', { projectId: 'proj-A' })
  assert.equal(released.handedOff.projectId, 'proj-C', '清掉幽灵项后按 FIFO 直接交给 C')
})

test('hosted/web/api members stay exempt from the desktop single-instance lease', () => {
  const lease = createAgentLeaseManager({ catalog: [{ id: 'hosted-a' }] })
  const guard = createSeatLeaseGuard(lease)
  for (const source of ['hosted', 'web', 'api']) {
    const out = guard({ scope: { projectId: 'proj-B' }, target: { id: 'hosted-a', source }, taskId: 'task-1' })
    assert.equal(out.ok, true)
    assert.equal(out.exempt, true)
    assert.equal(isLeaseGovernedMember({ id: 'hosted-a', source }), false)
  }
})

test('member MCP get_task rejects an explicit projectId that conflicts with the seat lease', async () => {
  const lease = createAgentLeaseManager({ catalog: [{ id: 'doubao' }] })
  lease.acquire({ agentId: 'doubao', projectId: 'proj-A' })
  const hub = createDesktopMcpHub({
    runtime: {
      getBinding: () => ({ teamSessionId: 'run-a', teamId: 't' }),
      getStatus: () => ({ tasks: [], executions: [] }),
    },
    workspaceStore: {
      getProject: (id) => (id === 'proj-A'
        ? { projectId: 'proj-A', name: 'A', sessionId: 'desk-a', runId: 'run-a', roster: { commander: 'doubao', workers: [], reviewers: [] } }
        : null),
    },
    agentLease: lease,
    authToken: 't',
    catalog: [{ id: 'doubao' }],
    resolveResourceAccess: () => ({ ok: true, skillCategories: null, allowedServers: null, directServers: [], mcpMode: 'lazy' }),
  })

  const mismatch = await hub.callTool('doubao', 'get_task', { taskId: 'task-1', projectId: 'proj-B' })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'project_mismatch')
  assert.equal(mismatch.projectId, 'proj-A')

  const matching = await hub.callTool('doubao', 'get_task', { taskId: 'task-1', projectId: 'proj-A' })
  assert.notEqual(matching.code, 'project_mismatch', '匹配的 projectId 不触发冲突')

  const omitted = await hub.callTool('doubao', 'get_task', { taskId: 'task-1' })
  assert.notEqual(omitted.code, 'project_mismatch', '省略 projectId 时按租约解析')
})

function approvePlan(app, project, planId) {
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const published = app.runtime.publishViewObject(project.runId, {
    id: planId,
    type: 'diagram',
    title: '交付计划',
    data: {
      layout: 'dag',
      semanticKind: 'blueprint',
      nodes: [{ id: 'work', label: '执行' }],
      edges: [],
    },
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

test('desktop dispatch refuses project B while project A holds the worker seat lease', async (t) => {
  const root = tmpDir('dispatch')
  const app = createDesktopApp({
    stateDir: join(root, 'state'),
    homeDir: root,
    rendererDir: resolve('dist/renderer'),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  })
  t.after(async () => {
    try { await app.sessionManager.closeAll({ timeoutMs: 3000 }) } catch { /* ignore */ }
    try { app.dispose() } catch { /* ignore */ }
    await new Promise((done) => setTimeout(done, 200))
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  const roster = { commander: 'codex', workers: ['antigravity'], reviewers: [] }
  const createdA = app.createProject({ name: '租约A', cwd: root, roster })
  assert.equal(createdA.ok, true, createdA.detail)
  const createdB = app.createProject({ name: '租约B', cwd: root, roster })
  assert.equal(createdB.ok, true, createdB.detail)
  const A = createdA.project
  const B = createdB.project
  assert.equal(app.agentLease.leaseOf('antigravity').projectId, A.projectId, 'A 持有工作者席位租约')

  approvePlan(app, B, 'plan-b')
  const actor = { kind: 'member', id: 'codex', role: 'commander' }
  const task = app.runtime.submit({
    decisionId: 'b-create-task',
    expectedPlanRevision: app.runtime.getStatus(B.runId).planRevision,
    action: 'create_task',
    payload: {
      title: 'B 的受管任务',
      objective: '在 B 项目中执行。',
      acceptance: ['有结果'],
      constraints: [],
      dependsOn: [],
      assigneeRole: 'worker',
      preferredMemberId: 'antigravity',
    },
  }, B.runId, actor)
  assert.equal(task.ok, true, JSON.stringify(task))
  const taskId = task.result.taskId

  const blocked = await app.dispatchTask({ sessionId: B.sessionId, commandId: 'b-dispatch-1', taskId, memberId: 'antigravity' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'lease_busy')
  assert.equal(blocked.memberId, 'antigravity', '保留用户指定的成员')
  assert.equal(blocked.blockedBy.projectId, A.projectId)
  assert.equal(app.runtime.getStatus(B.runId).executions.length, 0, '被拦时不创建执行')
  assert.equal(app.agentLease.leaseOf('antigravity').projectId, A.projectId, '不抢占 A 的租约')

  const ended = app.removeProject(A.projectId)
  assert.equal(ended.ok, true, ended.detail)
  assert.equal(app.agentLease.leaseOf('antigravity').projectId, B.projectId, 'A 结束后按排队交接给 B')

  const allowed = await app.dispatchTask({ sessionId: B.sessionId, commandId: 'b-dispatch-2', taskId, memberId: 'antigravity' })
  assert.notEqual(allowed.code, 'lease_busy', '获得租约后闸门放行，后续失败只来自成员/工作区能力')
})
