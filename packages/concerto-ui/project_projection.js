/**
 * 会话顶部项目状态栏的纯投影。
 *
 * 输入是 Team Runtime 已经投影好的快照；输出只决定“先看什么、用什么短标签”。
 * 不推导业务状态，不读取成果正文，也不发起任何模型或网络请求。
 */
import {
  memberState as defaultMemberState,
  pendingRequests,
  roster as snapshotRoster,
  taskDisplayState,
} from './api.js'

/** 第一批必须覆盖的短标签；值与 TeamHome/ExecutionMap 共用同一 Runtime 状态。 */
export const TODO_META = {
  approval: { label: '待审批', tone: 'attention', icon: 'attention', priority: 0 },
  waiting_input: { label: '待回答', tone: 'attention', icon: 'attention', priority: 1 },
  blocked: { label: '阻塞', tone: 'blocked', icon: 'blocked', priority: 2 },
  unknown: { label: '状态未知', tone: 'unknown', icon: 'unknown', priority: 3 },
  review: { label: '待审查', tone: 'review', icon: 'review', priority: 4 },
  claim: { label: '待领取', tone: 'idle', icon: 'idle', priority: 5 },
  pending: { label: '待派发', tone: 'idle', icon: 'idle', priority: 6 },
  running: { label: '执行中', tone: 'running', icon: 'refresh', priority: 7 },
  done: { label: '已验收', tone: 'done', icon: 'check', priority: 8 },
}

export const MEMBER_STATE_META = {
  running: { label: '执行中', tone: 'running' },
  in_progress: { label: '执行中', tone: 'running' },
  queued: { label: '已排队', tone: 'idle' },
  waiting_input: { label: '等待回答', tone: 'attention' },
  waiting_approval: { label: '待审批', tone: 'attention' },
  review: { label: '待审查', tone: 'review' },
  awaiting_claim: { label: '待领取', tone: 'idle' },
  blocked: { label: '阻塞', tone: 'blocked' },
  unknown: { label: '状态未知', tone: 'unknown' },
  failed: { label: '失败', tone: 'blocked' },
  cancelling: { label: '等待停止确认', tone: 'attention' },
  interrupting: { label: '等待停止确认', tone: 'attention' },
  pending: { label: '待启动', tone: 'idle' },
  completed: { label: '已验收', tone: 'done' },
  done: { label: '已验收', tone: 'done' },
  idle: { label: '空闲', tone: 'idle' },
  协调: { label: '指挥中', tone: 'running' },
}

const STATE_KIND = {
  awaiting_claim: 'claim',
  waiting_approval: 'approval',
  waiting_input: 'waiting_input',
  attention: 'approval',
  review: 'review',
  blocked: 'blocked',
  failed: 'blocked',
  unknown: 'unknown',
  pending: 'pending',
  queued: 'pending',
  running: 'running',
  in_progress: 'running',
  interrupting: 'running',
  completed: 'done',
  done: 'done',
}

export function todoKindOfState(state) {
  return STATE_KIND[state] || 'pending'
}

export function externalSourceOf(task) {
  const client = task?.delegationSource?.externalClient
  if (!client) return null
  const name = String(client.name || client.id || '').trim()
  return name ? { id: String(client.id || ''), name } : null
}

function requestLabel(req) {
  const payload = req?.payload || {}
  return String(payload.title || payload.command || payload.summary || (req?.kind === 'question' ? '成员提问' : '审批请求')).slice(0, 120)
}

/**
 * 待办排序：审批 → 阻塞/未知 → 审查 → 待领取/待派发 → 执行中 → 已验收。
 * 同一任务若同时存在审批请求和任务状态，只保留审批这一条，避免重复计数。
 */
export function projectTodoItems(snapshot) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const items = []
  const seenTasks = new Set()
  // 计划门禁是项目级 Runtime 事实，不属于任何 taskId；获批前必须出现在同一待办投影里。
  const gate = snapshot?.planGate
  if (gate?.planRef && gate.status === 'pending') {
    const planTitle = String(gate.planRef.title || gate.planRef.id || '交付计划')
    const planVersion = Number.isInteger(gate.planRef.version) ? ` v${gate.planRef.version}` : ''
    items.push({
      key: `plan:${gate.proposalId || gate.planRef.id || 'pending'}`,
      kind: 'approval',
      ...TODO_META.approval,
      taskId: '',
      requestId: '',
      planProposalId: gate.proposalId || '',
      title: `审批计划：${planTitle}${planVersion}`,
      external: null,
      detailTab: 'overview',
      updatedAt: gate.proposedAt || '',
    })
  }
  for (const req of pendingRequests(snapshot)) {
    const kind = req?.kind === 'question' ? 'waiting_input' : 'approval'
    const meta = TODO_META[kind]
    const taskId = req?.taskId || ''
    if (taskId) seenTasks.add(taskId)
    items.push({
      key: `request:${req?.requestId || taskId || items.length}`,
      kind,
      ...meta,
      taskId,
      requestId: req?.requestId || '',
      title: requestLabel(req),
      external: null,
      detailTab: kind === 'waiting_input' ? 'review' : 'overview',
      updatedAt: req?.createdAt || '',
    })
  }
  for (const task of tasks) {
    const display = taskDisplayState(task)
    const kind = todoKindOfState(display)
    const meta = TODO_META[kind]
    const taskId = task?.taskId || ''
    if (!taskId || seenTasks.has(taskId)) continue
    seenTasks.add(taskId)
    items.push({
      key: `task:${taskId}`,
      kind,
      ...meta,
      taskId,
      requestId: '',
      title: String(task?.title || taskId).slice(0, 120),
      external: externalSourceOf(task),
      detailTab: kind === 'review' ? 'review' : 'overview',
      updatedAt: task?.updatedAt || task?.createdAt || '',
    })
  }
  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    const at = Date.parse(a.updatedAt || '')
    const bt = Date.parse(b.updatedAt || '')
    return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0)
  })
  return items
}

export function memberStateMeta(state) {
  const value = String(state || 'idle')
  return MEMBER_STATE_META[value] || { label: value, tone: 'idle' }
}

export function projectMemberStates(snapshot, members, memberStateOf = defaultMemberState) {
  const list = Array.isArray(members) && members.length > 0 ? members : snapshotRoster(snapshot)
  return list.map((member) => {
    const value = memberStateOf(snapshot, member)
    const meta = memberStateMeta(value)
    return {
      id: member?.id || '',
      name: member?.name || member?.id || '成员',
      roleKind: member?.roleKind || 'worker',
      value,
      label: meta.label,
      tone: meta.tone,
    }
  })
}

export function projectStatusSummary({ project = null, snapshot = null, members = [], memberStateOf = defaultMemberState } = {}) {
  const todos = projectTodoItems(snapshot)
  const memberStates = projectMemberStates(snapshot, members, memberStateOf)
  return {
    projectId: project?.projectId || '',
    projectName: project?.name || project?.projectId || '',
    memberStates,
    todos,
    topTodo: todos[0] || null,
    hiddenCount: Math.max(0, todos.length - 1),
    externalCount: todos.filter((item) => item.external).length,
    loading: !snapshot,
  }
}
