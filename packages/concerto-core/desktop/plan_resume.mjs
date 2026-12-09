import { createHash } from 'node:crypto'

const RESUME_ORIGIN = 'plan-resume'
const ACTIVE_SESSION_STATUSES = new Set(['connecting', 'running', 'waiting_approval', 'waiting_input', 'stopping'])
const RESUMABLE_STATUSES = new Set(['pending', 'starting', 'deferred'])

function text(value, max = 400) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function stableRef(planRef) {
  return planRef ? `${planRef.type}:${planRef.id}@v${planRef.version}` : ''
}

function sourceMessageOf(session, { turnId = '', before = '' } = {}) {
  const messages = Array.isArray(session?.messages) ? session.messages : []
  if (turnId) {
    const hit = [...messages].reverse().find((m) => m?.role === 'user' && m.turnId === turnId)
    if (hit) return hit
  }
  const users = messages.filter((m) => m?.role === 'user' && m.turnId)
  if (before) {
    const bounded = users.filter((m) => String(m.createdAt || '') <= before)
    if (bounded.length > 0) return bounded.at(-1)
  }
  return users.at(-1) ?? null
}

function hasUserTurn(session) {
  return Array.isArray(session?.messages) && session.messages.some((m) => m?.role === 'user' && m.turnId)
}

/**
 * 计划批准后的唯一续接协调器。
 *
 * Runtime 持有批准、来源和续接记录；本模块只把“同一提案”映射到至多一个受管回合。
 * 重复点击、事件重放和重启都会先读 planGate.resume，再决定是否需要 claim，
 * 因而不会因为 UI 重试而多派发一次。
 */
export function createPlanResumeCoordinator(options = {}) {
  const runtime = options.runtime
  const sessionManager = options.sessionManager
  const listProjects = typeof options.listProjects === 'function' ? options.listProjects : () => []
  const triggerAutoCascade = typeof options.triggerAutoCascade === 'function'
    ? options.triggerAutoCascade
    : async () => []
  const logger = options.logger ?? console
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const inFlight = new Map()

  function projectFor(teamSessionId) {
    return listProjects().find((project) => project.runId === teamSessionId) ?? null
  }

  function resolveSourceSession({ sessionId, project, proposalId, proposedAt }) {
    const direct = sessionManager?.get?.(sessionId)?.session ?? null
    const candidates = []
    if (hasUserTurn(direct)) candidates.push(direct)
    const summaries = sessionManager?.list?.({ projectId: project?.projectId ?? '' }) ?? []
    for (const summary of summaries) {
      if (summary.roleKind !== 'commander') continue
      const candidate = sessionManager.get(summary.id)?.session
      if (hasUserTurn(candidate)) candidates.push(candidate)
    }
    const origin = candidates.find((candidate) => candidate.projectId === project?.projectId
      && candidate.messages.some((message) => message.role === 'user' && message.planProposalId === proposalId))
    if (origin) return origin
    let best = direct
    let bestAt = ''
    for (const candidate of candidates) {
      const message = sourceMessageOf(candidate, { before: proposedAt })
      const at = String(message?.createdAt || '')
      if (message && at >= bestAt) {
        best = candidate
        bestAt = at
      }
    }
    return best
  }

  function captureSource({ sessionId, project, proposalId, planRef, proposedAt }) {
    const live = resolveSourceSession({ sessionId, project, proposalId, proposedAt })
    if (!live) {
      return {
        proposalId,
        planRef,
        sourceSessionId: '',
        sourceTurnId: '',
        sourceMessageId: '',
        sourceAgentId: '',
        sourceMissing: 'source_session_missing',
      }
    }
    const message = live.messages.find((item) => item.role === 'user' && item.planProposalId === proposalId)
      || sourceMessageOf(live, { before: proposedAt })
    const sourceTurnId = text(message?.turnId, 120)
    return {
      proposalId,
      planRef,
      projectId: project?.projectId ?? '',
      runId: project?.runId ?? '',
      sourceSessionId: live.id,
      sourceAgentId: message?.recipient?.id ?? live.agentId ?? '',
      sourceTurnId,
      sourceMessageId: text(message?.id, 120),
      sourceMissing: sourceTurnId ? '' : 'source_message_missing',
    }
  }

  function sameProposal(gate, proposalId) {
    return Boolean(gate && gate.proposalId === proposalId)
  }

  function samePlanRef(gate, resume) {
    const current = gate?.planRef
    const saved = resume?.planRef
    if (!current || !saved) return false
    return current.type === saved.type
      && current.id === saved.id
      && Number(current.version) === Number(saved.version)
  }

  function continueText(gate, source) {
    const ref = stableRef(gate.planRef)
    return [
      '[Concerto 自动续接]',
      `用户已确认开工计划 ${ref}（提案 ${gate.proposalId}）。这是同一条原请求的受管续接回合，不是新的用户消息。`,
      `来源会话 ${source.sourceSessionId}，来源轮次 ${source.sourceTurnId}，来源消息 ${source.sourceMessageId}。`,
      '请先调用 get_team_status：只有 planGate.status 为 approved 且 proposalId 与本通知一致时，才按该计划创建并派发尚未安排的任务；如果已有任务处于可派发状态，交给 Runtime 自动接力，不要重复创建。',
      '如果原请求给多位 Agent 分配了多个任务，使用一次 delegate_tasks 提交全部分工；原轮次已保存的批量分工会原样继续。',
      '创建任务后立即派发一次，然后结束本回合；不要轮询等待 Worker，也不要重复派发同一请求。',
    ].join('\n')
  }

  function runtimeCanContinue(teamSessionId) {
    const snapshot = runtime.getStatus(teamSessionId)
    const candidates = runtime.findAutoCascadeCandidates(teamSessionId)
    return {
      snapshot,
      candidates: Array.isArray(candidates) ? candidates : [],
      pending: (snapshot?.tasks ?? []).filter((task) => task.state === 'pending'),
    }
  }

  async function ensure(gate, { project, teamSessionId, trigger } = {}) {
    if (!gate?.proposalId) return { ok: false, code: 'stale', detail: 'plan proposal missing' }
    if (gate.status !== 'approved') return { ok: false, code: 'stale', detail: 'plan is not approved' }
    const resume = gate.resume
    if (!resume) {
      // 兼容 R23 之前已批准但没有来源记录的计划：不猜测原消息，如实留给人工。
      return { ok: true, planGate: gate, resumeAction: 'legacy_without_source' }
    }
    if (!sameProposal(gate, resume.proposalId)) {
      return { ok: false, code: 'stale', detail: 'resume record belongs to another proposal' }
    }
    if (!samePlanRef(gate, resume)) {
      const out = runtime.recordPlanResume(teamSessionId, {
        proposalId: gate.proposalId,
        status: 'blocked',
        reason: 'plan_version_mismatch',
        detail: '续接记录与当前计划版本不匹配，请刷新后重新确认',
      }, { kind: 'runtime', id: 'plan-resume' })
      return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'blocked_plan_version_mismatch' }
    }
    if (resume.status === 'started' || resume.status === 'runtime') {
      return { ok: true, planGate: gate, resumeAction: 'replayed' }
    }
    if (resume.sourceMissing) {
      const out = runtime.recordPlanResume(teamSessionId, {
        proposalId: gate.proposalId,
        status: 'blocked',
        reason: resume.sourceMissing,
        detail: '未找到发起这次分工的原消息，无法安全续接',
      }, { kind: 'runtime', id: 'plan-resume' })
      return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'blocked_source_missing' }
    }
    if ((resume.projectId && project?.projectId && resume.projectId !== project.projectId)
      || (resume.runId && resume.runId !== teamSessionId)) {
      const out = runtime.recordPlanResume(teamSessionId, {
        proposalId: gate.proposalId,
        status: 'blocked',
        reason: 'source_mismatch',
        detail: '续接记录与当前项目或运行不匹配，已停止自动继续',
      }, { kind: 'runtime', id: 'plan-resume' })
      return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'blocked_source_mismatch' }
    }

    const key = `${teamSessionId}:${gate.proposalId}`
    if (inFlight.has(key)) return inFlight.get(key)
    const work = (async () => {
      // 1) 已经有可派发任务时优先交给 Runtime，不额外消耗一次指挥官模型请求。
      const ready = runtimeCanContinue(teamSessionId)
      if (ready.candidates.length > 0) {
        const cascaded = await triggerAutoCascade(teamSessionId, project?.sessionId || teamSessionId)
        if (cascaded.length > 0) {
          const after = runtimeCanContinue(teamSessionId)
          if (after.candidates.length === 0) {
            const out = runtime.recordPlanResume(teamSessionId, {
              proposalId: gate.proposalId,
              status: 'runtime',
              detail: `Runtime 已自动派发 ${cascaded.map((item) => item.taskId).join('、')}`,
              dispatchedTaskIds: cascaded.map((item) => item.taskId),
            }, { kind: 'runtime', id: 'plan-resume' })
            return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'runtime_cascaded' }
          }
        }
      }

      // 2) 只有确实需要指挥官决策时才启动一个受管回合。
      const live = sessionManager?.get?.(resume.sourceSessionId)?.session ?? null
      if (!live) {
        const out = runtime.recordPlanResume(teamSessionId, {
          proposalId: gate.proposalId,
          status: 'blocked',
          reason: 'commander_unavailable',
          detail: '发起这次分工的指挥官会话已不存在，请从项目页重新打开后再试',
        }, { kind: 'runtime', id: 'plan-resume' })
        return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'blocked_commander_unavailable' }
      }
      if (ACTIVE_SESSION_STATUSES.has(live.status)) {
        const out = runtime.recordPlanResume(teamSessionId, {
          proposalId: gate.proposalId,
          status: 'deferred',
          reason: 'commander_busy',
          detail: '指挥官正在处理其他消息；回合结束后会自动继续本次已批准计划',
        }, { kind: 'runtime', id: 'plan-resume' })
        return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'deferred_commander_busy' }
      }
      const sourceMessage = (live.messages ?? []).find((message) => (
        message?.role === 'user'
        && message.turnId === resume.sourceTurnId
        && (!resume.sourceMessageId || message.id === resume.sourceMessageId)
      ))
      if (!sourceMessage) {
        const out = runtime.recordPlanResume(teamSessionId, {
          proposalId: gate.proposalId,
          status: 'blocked',
          reason: 'source_mismatch',
          detail: '原消息已不在该指挥官会话中，无法安全续接',
        }, { kind: 'runtime', id: 'plan-resume' })
        return { ok: true, planGate: out.planGate ?? gate, resumeAction: 'blocked_source_mismatch' }
      }

      const claimCommand = `plan-resume-claim-${createHash('sha256').update(`${gate.proposalId}:${resume.attempt ?? 0}`).digest('hex').slice(0, 12)}`
      const claim = runtime.recordPlanResume(teamSessionId, {
        proposalId: gate.proposalId,
        status: 'starting',
        attempt: (resume.attempt ?? 0) + 1,
        commandId: claimCommand,
      }, { kind: 'runtime', id: 'plan-resume' })
      const claimResume = claim.planGate?.resume
      if (!claim.ok || (claimResume?.status !== 'starting' && claimResume?.status !== 'started')) {
        return { ok: true, planGate: claim.planGate ?? gate, resumeAction: 'claim_replayed' }
      }
      if (claimResume.status === 'started') return { ok: true, planGate: claim.planGate, resumeAction: 'replayed' }

      let sent
      try {
        sent = sessionManager.sendMessage(resume.sourceSessionId, {
          text: continueText(gate, resume),
          transferId: `${RESUME_ORIGIN}:${gate.proposalId}`,
          origin: RESUME_ORIGIN,
          resumeOf: {
            proposalId: gate.proposalId,
            sourceTurnId: resume.sourceTurnId,
            sourceMessageId: resume.sourceMessageId,
          },
        })
      } catch (error) {
        logger?.warn?.('[plan-resume] sendMessage failed', String(error?.message || error))
        sent = { ok: false, code: 'send_failed', detail: String(error?.message || error) }
      }

      if (!sent?.ok) {
        const busy = sent?.code === 'conflict'
        const out = runtime.recordPlanResume(teamSessionId, {
          proposalId: gate.proposalId,
          status: busy ? 'deferred' : 'blocked',
          reason: busy ? 'commander_busy' : `resume_${sent?.code || 'failed'}`,
          detail: busy
            ? '指挥官正在处理其他消息；回合结束后会自动继续本次已批准计划'
            : String(sent?.detail || '自动续接启动失败；可点击「重试续接」再试一次'),
        }, { kind: 'runtime', id: 'plan-resume' })
        return { ok: true, planGate: out.planGate ?? gate, resumeAction: busy ? 'deferred_commander_busy' : 'blocked_send_failed' }
      }

      const out = runtime.recordPlanResume(teamSessionId, {
        proposalId: gate.proposalId,
        status: 'started',
        turnId: sent.turnId ?? null,
        messageId: sent.userMessage?.id ?? null,
        detail: '已启动一次受管续接回合',
      }, { kind: 'runtime', id: 'plan-resume' })
      return { ok: true, planGate: out.planGate ?? gate, resumeAction: sent.replayed ? 'replayed' : 'started' }
    })()
    inFlight.set(key, work)
    try {
      return await work
    } finally {
      inFlight.delete(key)
    }
  }

  async function approve({ teamSessionId, project, sourceSessionId, proposalId, commandId, actor }) {
    const snapshot = runtime.getStatus(teamSessionId)
    const source = captureSource({
      sessionId: sourceSessionId,
      project,
      proposalId,
      planRef: snapshot?.planGate?.planRef ?? null,
      proposedAt: snapshot?.planGate?.proposedAt ?? '',
    })
    const approved = runtime.approvePlan(teamSessionId, {
      proposalId,
      commandId,
      resume: {
        ...source,
        status: 'pending',
      },
    }, actor ?? { kind: 'user', id: 'local-owner' })
    if (!approved?.ok) return approved
    if (approved.planGate?.status !== 'approved') return approved
    const ensured = await ensure(approved.planGate, { project, teamSessionId })
    return { ...approved, ...ensured }
  }

  async function retrySession(sessionId) {
    const rows = []
    for (const project of listProjects()) {
      const snapshot = project.runId ? runtime.getStatus(project.runId) : null
      const gate = snapshot?.planGate
      const resume = gate?.resume
      if (!resume || resume.sourceSessionId !== sessionId) continue
      if (!RESUMABLE_STATUSES.has(resume.status)) continue
      if (resume.status === 'starting' && resume.turnId) continue
      if (resume.status === 'starting' && !resume.turnId) {
        runtime.recordPlanResume(project.runId, {
          proposalId: gate.proposalId,
          status: 'pending',
          reason: 'restart_recovered',
          detail: '上次续接在启动前中断，正在恢复',
        }, { kind: 'runtime', id: 'plan-resume' })
      }
      const fresh = runtime.getStatus(project.runId)
      rows.push(await ensure(fresh.planGate, { project, teamSessionId: project.runId }))
    }
    return rows
  }

  async function reconcileAll() {
    const rows = []
    for (const project of listProjects()) {
      if (!project.runId) continue
      const snapshot = runtime.getStatus(project.runId)
      const gate = snapshot?.planGate
      const resume = gate?.resume
      if (!resume || gate.status !== 'approved') continue
      if (resume.status === 'started' || resume.status === 'runtime') continue
      if (resume.status === 'starting' && resume.turnId) {
        runtime.recordPlanResume(project.runId, {
          proposalId: gate.proposalId,
          status: 'started',
          turnId: resume.turnId,
          detail: '重启后确认续接回合已存在',
        }, { kind: 'runtime', id: 'plan-resume' })
        continue
      }
      if (resume.status === 'starting' && !resume.turnId) {
        runtime.recordPlanResume(project.runId, {
          proposalId: gate.proposalId,
          status: 'pending',
          reason: 'restart_recovered',
          detail: '上次续接在启动前中断，正在恢复',
        }, { kind: 'runtime', id: 'plan-resume' })
      }
      const fresh = runtime.getStatus(project.runId)
      rows.push(await ensure(fresh.planGate, { project, teamSessionId: project.runId }))
    }
    return rows
  }

  return { approve, ensure, reconcileAll, retrySession, captureSource }
}
