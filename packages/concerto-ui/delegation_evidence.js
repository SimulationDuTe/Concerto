/**
 * 统一聊天里的委派呈现模型（零 React / DOM 依赖）。
 *
 * 只把 Team Runtime 已经投影出的事实整理成三块：
 * 1. 进度卡标题与“最重要待处理项”；
 * 2. 固定版本的 diagram 引用（正文不在首屏）；
 * 3. 「项目 / 结果 / 证据」表行（当前交付 + 历史交付）。
 *
 * 这里不推断验收结论，也不把模型自述提升成已验证事实。
 */

const TASK_STATE = {
  pending: { key: 'pending', label: '排队中', tone: 'queued', actual: 'pending' },
  awaiting_claim: { key: 'awaiting_claim', label: '待领取', tone: 'queued', actual: 'awaiting_claim' },
  running: { key: 'running', label: '执行中', tone: 'running', actual: 'running' },
  cancelling: { key: 'cancelling', label: '等待停止确认', tone: 'attention', actual: 'cancelling' },
  review: { key: 'review', label: '待审查', tone: 'review', actual: 'review' },
  completed: { key: 'completed', label: '已验收', tone: 'done', actual: 'completed' },
  failed: { key: 'failed', label: '失败', tone: 'error', actual: 'failed' },
  cancelled: { key: 'cancelled', label: '已取消', tone: 'muted', actual: 'cancelled' },
  blocked: { key: 'blocked', label: '阻塞', tone: 'error', actual: 'blocked' },
}

export function resolveDelegationState(card) {
  const state = card?.viewState || card?.state
  if (state === 'blocked') return TASK_STATE.blocked
  if (state === 'unknown') {
    if (card?.timeout?.timedOut === true || /执行超时|timed out after/i.test(String(card?.blockedReason || ''))) {
      return { key: 'timeout', label: '执行超时', tone: 'error', actual: 'unknown' }
    }
    return { key: 'unknown', label: '状态未知', tone: 'error', actual: 'unknown' }
  }
  if (state === 'pending' && card?.review?.verdict === 'fail') {
    return { key: 'rework', label: '返工中', tone: 'review', actual: 'pending' }
  }
  return TASK_STATE[state] || {
    key: String(state || 'unknown'),
    label: state ? `状态未知（${state}）` : '状态未知',
    tone: 'muted',
    actual: state || null,
  }
}

export function delegationPendingText(card) {
  if (!card) return ''
  if (card.timeout?.timedOut === true || /执行超时|timed out after/i.test(String(card.blockedReason || ''))) {
    return card.timeout?.stopConfirmed === true
      ? '执行超时：后端进程已停止，但未产生可审查交付；可带隔离重试或确认已停止并改派'
      : '执行超时：后端进程停止状态未确认，原工作区已保留；请先核对后端状态，再带隔离重试或确认已停止并改派'
  }
  if (card.blockedReason) return `阻塞：${card.blockedReason}`
  if (card.viewState === 'awaiting_claim') return '等待成员领取'
  if (card.viewState === 'cancelling') return '已请求取消，等待成员确认停止'
  if (card.viewState === 'unknown') return '执行状态未知，需人工裁决'
  if (card.review?.verdict === 'fail') {
    return `审查退回：${card.review.reason || '等待返工'}`
  }
  if (Array.isArray(card.waitingOn) && card.waitingOn.length > 0) {
    return `等待前置任务：${card.waitingOn.join('、')}`
  }
  if (card.state === 'review') return '等待审查结论'
  if (card.state === 'pending') return '等待派发'
  if (card.state === 'running') return '执行中，等待执行记录'
  if (card.state === 'blocked') return '任务阻塞，需人工处理'
  if (card.state === 'cancelled') return '任务已取消'
  if (card.state === 'failed') return '任务失败'
  if (card.state === 'completed') return card.review?.verdict === 'pass' ? '验收已通过' : '已完成'
  return ''
}

function artifactRows(card) {
  return Array.isArray(card?.artifacts) ? card.artifacts : []
}

function makeRow(card, source, index) {
  const review = source.review || null
  const resultId = source.resultId || null
  const reviewMismatch = Boolean(review?.resultId && resultId && review.resultId !== resultId)
  return {
    key: resultId || (source.current ? `current:${card.taskId}` : `history:${card.taskId}:${index}`),
    current: source.current === true,
    taskId: card.taskId,
    resultId,
    state: source.state || card.state,
    stateLabel: source.stateLabel || resolveDelegationState(card).label,
    stateTone: source.stateTone || resolveDelegationState(card).tone,
    project: card.projectName || card.projectId,
    projectId: card.projectId,
    executor: source.execution?.memberId || null,
    designatedMember: card.memberId || null,
    executionId: source.executionId || source.execution?.executionId || null,
    planRef: source.execution?.planRef || null,
    worktreePath: source.execution?.worktreePath || null,
    summary: source.summary || '',
    summaryTruncated: source.summaryTruncated === true,
    at: source.at || null,
    artifacts: Array.isArray(source.artifacts) ? source.artifacts : [],
    artifactIssues: Array.isArray(source.issues) ? source.issues : [],
    verification: source.verification || null,
    review,
    reviewFeedback: source.current && Array.isArray(card.reviewFeedback) ? card.reviewFeedback : [],
    reviewMismatch,
  }
}

function historyStateLabel(review) {
  if (review?.verdict === 'pass') return { label: '历史交付 · 审查通过', tone: 'done' }
  if (review?.verdict === 'fail') return { label: '历史交付 · 审查退回', tone: 'error' }
  return { label: '历史交付', tone: 'muted' }
}

/**
 * 当前交付永远一行；历史交付随后。历史行来自 Runtime 的 result.submitted /
 * review.submitted 审计事件，按 resultId 关联，不重新解释模型文本。
 */
export function buildDelegationEvidence(card) {
  if (!card) return { rows: [], current: null, history: [], historyTruncated: false }
  const current = makeRow(card, {
    current: true,
    resultId: card.result?.resultId || null,
    summary: card.result?.summary || '',
    summaryTruncated: card.result?.summaryTruncated === true,
    at: card.result?.at || null,
    artifacts: artifactRows(card),
    issues: card.artifactIssues,
    execution: card.execution,
    executionId: card.executionId,
    verification: card.verification,
    review: card.review || null,
  }, 0)
  const history = (Array.isArray(card.history) ? card.history : []).map((entry, index) => {
    const label = historyStateLabel(entry.review)
    return makeRow(card, {
      ...entry,
      state: 'history',
      stateLabel: label.label,
      stateTone: label.tone,
    }, index)
  })
  return {
    rows: [current, ...history],
    current,
    history,
    historyTruncated: card.historyTruncated === true,
  }
}

export function delegationDiagrams(card) {
  return (Array.isArray(card?.diagrams) ? card.diagrams : [])
    .filter((item) => item?.type === 'diagram' && item.id && Number.isInteger(item.version))
}

export function describeArtifactReadFailure(error) {
  const status = Number(error?.status || 0)
  if (status === 401 || status === 403) {
    return {
      tone: 'denied',
      title: '无权读取这个固定版本',
      detail: '当前对话无权读取成果正文。原始引用仍可查看。',
    }
  }
  if (status === 404) {
    return {
      tone: 'missing',
      title: '固定版本不可用',
      detail: '这个版本可能已被移除，或当前运行中已经没有对应记录。',
    }
  }
  return {
    tone: 'error',
    title: '读取固定版本失败',
    detail: error?.message || String(error || '未知错误'),
  }
}

/**
 * 同一 (sessionId, type:id@version) 只读取一次；并发展开共享同一个 Promise，
 * 已载入视图在卡片重渲染或再次展开时直接复用。
 */
export function createVersionedArtifactReader(loader) {
  const loaded = new Map()
  const pending = new Map()
  let calls = 0
  return {
    load(key, input) {
      if (loaded.has(key)) return Promise.resolve(loaded.get(key))
      if (pending.has(key)) return pending.get(key)
      calls += 1
      const request = Promise.resolve()
        .then(() => loader(input))
        .then((value) => {
          loaded.set(key, value)
          return value
        })
        .finally(() => {
          pending.delete(key)
        })
      pending.set(key, request)
      return request
    },
    has(key) {
      return loaded.has(key)
    },
    peek(key) {
      return loaded.get(key)
    },
    get calls() {
      return calls
    },
    clear() {
      loaded.clear()
      pending.clear()
    },
  }
}
