import { createHash, createHmac, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { workspaceKey } from '../runtime/workspace_scope.mjs'
import { findCollaborationAgent } from './agent_consultations.mjs'

const fail = (code, detail) => ({ ok: false, code, detail })
const bounded = (value, limit) => typeof value === 'string' && value.trim().length <= limit ? value.trim() : ''
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const safePath = (path) => {
  try { return workspaceKey(realpathSync(path)) } catch { return null }
}

function deliveryView(task, snapshot) {
  const review = task.review
  const result = task.result
  const execution = snapshot.executions.find((row) => row.executionId === task.executionId)
  const reviewer = snapshot.executions.find((row) => row.executionId === task.reviewExecutionId)
  const stage = task.viewState === 'unknown' || task.needsAdjudication ? 'unknown'
    : review?.verdict === 'fail' && task.state !== 'running' ? 'rejected'
      : task.state === 'review' && reviewer?.state === 'running' ? 'reviewing'
        : task.state === 'review' && task.reviewDispatch?.status === 'needs_assignment' ? 'review_blocked'
          : task.viewState === 'awaiting_claim' ? 'awaiting_claim' : task.state
  const labels = {
    pending: '待派发', running: '正在修改与测试', awaiting_claim: '等待执行者领取', review: '已交卷，等待独立审查',
    reviewing: '正在独立审查', completed: '独立审查通过', rejected: '审查退回',
    blocked: '任务受阻', review_blocked: '审查受阻', cancelled: '任务已取消', failed: '执行失败', unknown: '需人工核对执行状态',
  }
  return {
    ok: true, taskId: task.taskId, executionId: task.executionId, title: task.title,
    memberId: task.memberId || task.preferredMemberId, stage, label: labels[stage] ?? stage,
    finished: ['completed', 'rejected', 'blocked', 'review_blocked', 'cancelled', 'failed', 'unknown'].includes(stage),
    reason: task.blockedReason || null,
    worktree: execution?.worktree?.path || task.worktree?.path || null,
    ...(result ? { result: {
      id: result.resultId, summary: bounded(result.summary, 1200) || String(result.summary ?? '').slice(0, 1200),
      files: (result.delivery?.evidence ?? []).filter((evidence) => evidence.kind === 'file').slice(0, 12).map((file) => ({
        path: file.ref, sha256: file.sha256,
      })),
      artifacts: (result.artifactRefs ?? []).slice(0, 12),
    } } : {}),
    ...(review ? { review: {
      id: review.reviewId, verdict: review.verdict, reviewerId: review.memberId || review.actor?.id,
      reason: String(review.reason ?? '').slice(0, 600), pinnedVersions: (review.pinnedObjectVersions ?? []).slice(0, 8),
    } } : {}),
  }
}

export function createNativeProjectDelivery({ workspaceStore, runtime, candidates, prepare, delegateTask }) {
  const signingKey = randomBytes(32)
  const inFlight = new Map()

  function useProject(directory) {
    const path = safePath(directory)
    if (!path) return fail('invalid_directory', 'OpenCode 当前目录不可用。')
    const projects = workspaceStore.listProjects().filter((project) => safePath(project.cwd) === path)
    if (projects.length !== 1) return fail('project_required', '请在 Concerto 建立唯一使用此目录的项目，再从 OpenCode 打开同一目录。')
    return { ok: true, project: projects[0] }
  }

  function nativeTasks(project, agentId) {
    const runIds = [...new Set([project.runId, runtime.getBinding(project.sessionId)?.teamSessionId])].filter(Boolean)
    return runIds.flatMap((id) => {
      const snapshot = runtime.getStatus(id)
      return snapshot.tasks.filter((task) => {
        const source = task.delegationSource?.nativeConversation
        return source?.agentId === agentId && source.sessionId && source.messageId
      }).map((task) => ({ task, snapshot }))
    }).sort((a, b) => String(b.task.updatedAt).localeCompare(String(a.task.updatedAt)))
  }

  function boundTask(project, agentId, origin, taskId) {
    return nativeTasks(project, agentId).find(({ task }) => {
      const source = task.delegationSource.nativeConversation
      return source.sessionId === origin.sessionId && (!origin.messageId || source.messageId === origin.messageId)
        && (!taskId || task.taskId === taskId)
    })
  }

  function parseInput(input, project, agentId) {
    const title = bounded(input?.title, 180)
    const objective = bounded(input?.objective, 3000)
    const acceptance = Array.isArray(input?.acceptance) && input.acceptance.length <= 12
      ? input.acceptance.map((item) => bounded(item, 300)) : []
    if (!title || !objective || !acceptance.length || acceptance.some((item) => !item)) {
      return fail('invalid', '委派需要标题、明确改动范围和验收条件。')
    }
    if (project.runId && project.roster.commander !== agentId) {
      return fail('unauthorized', '当前项目指挥者不是 OpenCode。请使用该项目授权的指挥者。')
    }
    const agents = candidates()
    const worker = findCollaborationAgent(agents.filter((agent) => agent.projectWork), input.worker)
    if (!worker.ok) return worker
    const memberId = worker.agent.id
    const reviewers = agents.filter((agent) => agent.projectReview && agent.id !== memberId && agent.id !== agentId)
    const eligible = project.runId ? reviewers.filter((agent) => project.roster.reviewers.includes(agent.id)) : reviewers
    const reviewer = input.reviewer ? findCollaborationAgent(eligible, input.reviewer) : { ok: true, agent: eligible[0] }
    if (!reviewer.ok) return reviewer
    if (memberId === agentId || !reviewer.agent) {
      return fail('independent_review_required', '请选择另一位执行 Agent，并为项目配置可用的独立 Reviewer。')
    }
    return { ok: true, memberId, reviewerId: reviewer.agent.id, title, objective, acceptance }
  }

  async function dispatch(project, agentId, origin, input, id) {
    const prepared = project.runId && !project.onDemandCollaboration
      ? { ok: true, project, memberId: input.memberId }
      : prepare(project, { agentId }, input)
    if (!prepared.ok) return prepared
    project = prepared.project
    const binding = runtime.getBinding(project.sessionId)
    if (!binding || binding.memberId !== agentId || binding.roleKind !== 'commander') {
      return fail('unauthorized', '当前项目运行的指挥者授权不可用。')
    }
    const run = binding.teamSessionId
    const actor = { kind: 'member', role: 'commander', id: agentId }
    const planId = `native-${id.slice(0, 24)}`
    const snapshot = runtime.getStatus(run)
    const gate = snapshot.planGate
    if (gate?.status !== 'approved' && gate) {
      if (gate.status !== 'awaiting_plan' && gate.planRef?.id !== planId) {
        return fail('waiting_plan_approval', '项目已有待确认的计划，请先在项目对话中处理该计划。')
      }
      let proposalId = gate.proposalId
      if (!proposalId) {
        const plan = runtime.publishViewObject(run, {
          id: planId, type: 'diagram', title: input.title, mutationId: `${planId}-blueprint`,
          data: { layout: 'dag', semanticKind: 'blueprint', nodes: [
            { id: 'work', label: '修改与测试' }, { id: 'review', label: '独立审查' },
          ], edges: [{ from: 'work', to: 'review' }] },
        }, actor)
        if (!plan.ok) return plan
        const proposed = runtime.submit({
          decisionId: `${planId}-propose`, expectedPlanRevision: runtime.getStatus(run).planRevision,
          action: 'propose_plan', payload: { planId, planVersion: 1 },
        }, run, actor)
        if (!proposed.ok) return proposed
        proposalId = proposed.result.proposalId
      }
      const approved = runtime.approvePlan(run, { proposalId, commandId: `${planId}-approve` }, { kind: 'user', id: 'local-owner' })
      if (!approved.ok) return approved
    }
    const out = await delegateTask(input, { kind: 'native', id: agentId }, {
      ...binding, projectId: project.projectId, sessionId: project.sessionId, turnId: `opencode-${id}`,
      nativeConversation: { agentId, ...origin, reviewerId: input.reviewerId },
    })
    const found = boundTask(project, agentId, origin, out.taskId)
    if (!found) return out
    const task = deliveryView(found.task, found.snapshot)
    return out.status === 'pending' && out.reason ? { ...task, finished: true, reason: out.reason } : task
  }

  return async function handle(action, payload, agentId) {
    const selection = useProject(payload?.directory)
    if (!selection.ok) return selection
    const { project } = selection
    if (action === 'recover') {
      const reports = nativeTasks(project, agentId).slice(0, 100).map(({ task, snapshot }) => {
        const { sessionId, messageId } = task.delegationSource.nativeConversation
        return { origin: { sessionId, messageId }, task: deliveryView(task, snapshot) }
      })
      return { ok: true, reports }
    }
    const origin = {
      sessionId: bounded(payload?.origin?.sessionId, 160),
      messageId: bounded(payload?.origin?.messageId, 160),
    }
    if (!origin.sessionId || (action !== 'read' && !origin.messageId)) return fail('invalid', '缺少原厂消息归属。')
    const found = boundTask(project, agentId, origin, payload?.taskId)
    if (action === 'read') {
      return found ? deliveryView(found.task, found.snapshot) : fail('not_found', '这条原厂对话没有对应的任务。')
    }
    if (found) {
      const task = deliveryView(found.task, found.snapshot)
      return action === 'preview' ? { ok: true, task } : task
    }
    const input = parseInput(payload.input, project, agentId)
    if (!input.ok) return input
    const id = digest([project.projectId, agentId, origin])
    const confirmation = createHmac('sha256', signingKey).update(JSON.stringify([id, input, project.runId])).digest('hex')
    if (action === 'preview') return { ...input, projectName: project.name, confirmation }
    if (action !== 'start' || confirmation !== payload.confirmation) return fail('stale_confirmation', '委派确认已失效，请重新确认。')
    if (inFlight.has(id)) return inFlight.get(id)
    const active = dispatch(project, agentId, origin, input, id)
    inFlight.set(id, active)
    try { return await active } finally { inFlight.delete(id) }
  }
}
