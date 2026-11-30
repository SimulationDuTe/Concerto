import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isProjectPanelOpen,
  readProjectViewMap,
  resolveProjectView,
  writeProjectPanelOpen,
  writeProjectView,
} from '../packages/concerto-ui/project_workspace_state.js'
import {
  projectMemberStates,
  projectStatusSummary,
  projectTodoItems,
} from '../packages/concerto-ui/project_projection.js'

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
  }
}

const PROJECT = {
  projectId: 'p1',
  name: 'Concerto',
  roster: { commander: 'codex', workers: ['doubao', 'antigravity'], reviewers: ['claude'] },
}

test('项目默认恢复上次有效会话，否则进入 Commander', () => {
  assert.equal(resolveProjectView(PROJECT, 'doubao'), 'doubao')
  assert.equal(resolveProjectView(PROJECT, 'claude'), 'claude')
  assert.equal(resolveProjectView(PROJECT, 'removed-member'), 'codex')
  assert.equal(resolveProjectView(PROJECT, 'team'), 'codex')
  assert.equal(resolveProjectView(PROJECT, ''), 'codex')
})

test('没有 Commander 时回到编队/连接入口，不伪造会话', () => {
  const noCommander = { ...PROJECT, roster: { commander: '', workers: ['doubao'], reviewers: [] } }
  assert.equal(resolveProjectView(noCommander, 'doubao'), 'doubao')
  assert.equal(resolveProjectView(noCommander, ''), 'team')
  assert.equal(resolveProjectView({ projectId: 'p2' }, ''), 'team')
})

test('项目视图与面板展开状态按项目持久化', () => {
  const storage = memoryStorage()
  writeProjectView('p1', 'doubao', storage)
  writeProjectView('p2', 'codex', storage)
  assert.deepEqual(readProjectViewMap(storage), { p1: 'doubao', p2: 'codex' })
  assert.equal(isProjectPanelOpen('p1', storage), false)
  writeProjectPanelOpen('p1', true, storage)
  assert.equal(isProjectPanelOpen('p1', storage), true)
  assert.equal(isProjectPanelOpen('p2', storage), false)
  writeProjectPanelOpen('p1', false, storage)
  assert.equal(isProjectPanelOpen('p1', storage), false)
})

test('待办排序：审批 → 阻塞/未知 → 审查 → 待领取 → 执行中 → 已验收', () => {
  const snapshot = {
    requests: [
      { requestId: 'r1', taskId: 't-review', kind: 'approval', status: 'pending', payload: { command: 'npm run build' }, createdAt: '2026-01-01T00:00:02Z' },
    ],
    tasks: [
      { taskId: 't-done', title: '已完成', state: 'completed', updatedAt: '2026-01-01T00:00:05Z' },
      { taskId: 't-running', title: '执行中', state: 'running', updatedAt: '2026-01-01T00:00:04Z' },
      { taskId: 't-claim', title: '豆包任务', state: 'running', viewState: 'running', claimState: 'awaiting_claim', workerChannel: 'mcp', updatedAt: '2026-01-01T00:00:03Z' },
      { taskId: 't-review', title: '待审查任务', state: 'review', updatedAt: '2026-01-01T00:00:02Z' },
      { taskId: 't-review-only', title: '独立审查', state: 'review', updatedAt: '2026-01-01T00:00:02Z' },
      { taskId: 't-blocked', title: '被阻塞', state: 'blocked', updatedAt: '2026-01-01T00:00:01Z' },
      { taskId: 't-unknown', title: '状态未知', state: 'running', viewState: 'unknown', updatedAt: '2026-01-01T00:00:01Z' },
    ],
  }
  const items = projectTodoItems(snapshot)
  assert.deepEqual(items.map((item) => item.kind), ['approval', 'blocked', 'unknown', 'review', 'claim', 'running', 'done'])
  assert.equal(items[0].taskId, 't-review')
  assert.equal(items[0].label, '待审批')
  // 审批请求已覆盖同一 taskId，任务状态不重复计数。
  assert.equal(items.filter((item) => item.taskId === 't-review').length, 1)
  assert.equal(items.find((item) => item.taskId === 't-claim').label, '待领取')
  assert.equal(items.find((item) => item.taskId === 't-done').label, '已验收')
})

test('计划门禁未获批时进入同一待办投影，获批后移除', () => {
  const pending = {
    planGate: {
      proposalId: 'plan-1',
      planRef: { type: 'checklist', id: 'plan-main', title: '最小交付计划', version: 1 },
      status: 'pending',
      proposedAt: '2026-01-01T00:00:01Z',
    },
    tasks: [{ taskId: 't-run', title: '执行中', state: 'running', updatedAt: '2026-01-01T00:00:00Z' }],
  }
  const items = projectTodoItems(pending)
  assert.equal(items[0].kind, 'approval')
  assert.equal(items[0].taskId, '')
  assert.equal(items[0].planProposalId, 'plan-1')
  assert.equal(items[0].title, '审批计划：最小交付计划 v1')
  assert.equal(projectTodoItems({ ...pending, planGate: { ...pending.planGate, status: 'approved' } })[0].kind, 'running')
})

test('外部 MCP 任务保留来源，状态栏可读', () => {
  const snapshot = {
    tasks: [{
      taskId: 't-ext',
      title: '外部委派',
      state: 'running',
      delegationSource: { externalClient: { id: 'grant-1', name: 'Muse Code' } },
      updatedAt: '2026-01-01T00:00:00Z',
    }],
  }
  const summary = projectStatusSummary({ project: PROJECT, snapshot, members: [] })
  assert.equal(summary.topTodo.kind, 'running')
  assert.deepEqual(summary.topTodo.external, { id: 'grant-1', name: 'Muse Code' })
  assert.equal(summary.externalCount, 1)
})

test('成员状态使用真实 Runtime 状态并给出短标签', () => {
  const members = [
    { id: 'codex', name: 'Codex', roleKind: 'commander' },
    { id: 'doubao', name: '豆包', roleKind: 'worker' },
    { id: 'claude', name: 'Claude', roleKind: 'reviewer' },
  ]
  const states = { codex: 'running', doubao: 'awaiting_claim', claude: 'review' }
  const out = projectMemberStates({}, members, (_snapshot, member) => states[member.id])
  assert.deepEqual(out.map((item) => item.label), ['执行中', '待领取', '待审查'])
  assert.deepEqual(out.map((item) => item.tone), ['running', 'idle', 'review'])
})

test('空项目快照保持加载态，不伪造待办', () => {
  const summary = projectStatusSummary({ project: PROJECT, snapshot: null, members: [] })
  assert.equal(summary.loading, true)
  assert.equal(summary.topTodo, null)
  assert.equal(summary.hiddenCount, 0)
})
