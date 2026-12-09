import React from 'react'
import { fetchViewObjectVersion, pendingRequests, request } from '../api.js'
import { createVersionedArtifactReader, describeArtifactReadFailure } from '../delegation_evidence.js'
import { StructuredObjectCard } from './StructuredObjectCard.js'
import { AdjudicationCard, RequestCard, ReviewCard, UnblockTaskForm } from './Panels.js'
import { ExecutionMap } from './ExecutionMap.js'

const ArtifactReaderContext = React.createContext(null)

export function ConversationArtifactReader({ sessionId, children }) {
  const reader = React.useMemo(() => createVersionedArtifactReader(async ({ id, version }) => {
    const result = await fetchViewObjectVersion(sessionId, id, version)
    if (!result?.ok) throw new Error(result?.detail || '读取成果失败')
    return result
  }), [sessionId])
  return <ArtifactReaderContext.Provider value={reader}>{children}</ArtifactReaderContext.Provider>
}

export function ConversationArtifact({ artifact, sessionId, fileSessionId, taskId, label }) {
  const reader = React.useContext(ArtifactReaderContext)
  const [preview, setPreview] = React.useState(null)
  const pending = React.useRef(false)
  const file = artifact.kind === 'file'
  const ref = artifact.ref || `${artifact.type}:${artifact.id}@v${artifact.version}`
  const load = async () => {
    if (pending.current || preview?.value) return
    pending.current = true
    setPreview({ loading: true })
    try {
      const value = file
        ? await request('/files/preview', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: fileSessionId,
            taskId,
            path: artifact.location || artifact.ref,
            ...(artifact.sha256 ? { expectedSha256: artifact.sha256 } : {}),
          }),
        })
        : await (reader ? reader.load(ref, artifact) : fetchViewObjectVersion(sessionId, artifact.id, artifact.version))
      if (!value?.ok) throw new Error(value?.detail || '读取成果失败')
      setPreview({ value })
    } catch (error) {
      setPreview({ error: file ? { title: '文件预览不可用', detail: error.message } : describeArtifactReadFailure(error) })
    } finally {
      pending.current = false
    }
  }
  return (
    <details
      className="cc-delegation-diagram"
      data-concerto-artifact-ref={ref}
      data-concerto-delegation-diagram={artifact.type === 'diagram' ? ref : undefined}
      onToggle={(event) => { if (event.currentTarget.open && !preview) load() }}
    >
      <summary className="cc-delegation-diagram-summary">
        <span className="cc-delegation-diagram-name">{label || artifact.title || artifact.label || artifact.id || ref}</span>
        {file ? <small>{artifact.sha256 ? ` · SHA-256 ${artifact.sha256.slice(0, 12)}…` : ' · 当前文件预览'}</small>
          : <span className="cc-delegation-version">v{artifact.version}</span>}
      </summary>
      <div className="cc-delegation-diagram-body">
        {preview?.loading && <p role="status">正在读取成果…</p>}
        {preview?.error && (
          <div className="cc-delegation-read-state" data-tone={preview.error.tone} role="status">
            <strong>{preview.error.title}</strong>
            <p>{preview.error.detail}</p>
            <p><code>{ref}</code></p>
            <button type="button" className="cc-ghost-btn" onClick={load}>重试读取</button>
          </div>
        )}
        {preview?.value && (file ? (
          <>
            <p className="cc-delegation-source">
              {preview.value.sizeBytes} 字节{artifact.sha256 ? ' · SHA-256 已核对' : ''}{preview.value.truncated ? ' · 预览已截断' : ''}
            </p>
            <pre className="cc-conversation-file">{preview.value.content}</pre>
          </>
        ) : (
          <StructuredObjectCard key={ref} object={preview.value} sessionId={sessionId} embedded ambiguousNote={`固定版本 ${ref}`} />
        ))}
      </div>
    </details>
  )
}

const PLAN_STATUS = { pending: '待批准', approved: '已批准', stale: '计划已更新，待重新提交' }
const RESUME_STATUS = {
  starting: '正在自动继续原对话',
  started: '已自动继续原对话',
  runtime: '任务已交给 Runtime',
  deferred: '当前无法自动续接，可稍后重试',
  blocked: '自动续接受阻',
}

export function ConversationPlan({ gate, sessionId, canApprove, onRefresh }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const { planRef, status, proposalId, resume } = gate
  const pending = status === 'pending'
  const canRetry = status === 'approved' && ['deferred', 'blocked'].includes(resume?.status)
  const confirm = async () => {
    setBusy(true)
    setError('')
    try {
      await request('/runs/approve-plan', {
        method: 'POST',
        body: JSON.stringify({ sessionId, proposalId, commandId: `chat-approve:${proposalId}:${sessionId}` }),
      })
    } catch (reason) {
      setError(reason.message)
    } finally {
      onRefresh?.()
      setBusy(false)
    }
  }
  return (
    <section className="cc-delegation-card cc-conversation-plan" data-concerto-plan={proposalId} aria-label="开工计划">
      <div className="cc-delegation-head">
        <strong className="cc-delegation-title">开工计划</strong>
        <span className="cc-delegation-state" data-tone={pending ? 'attention' : 'muted'}>{PLAN_STATUS[status] || status}</span>
      </div>
      <ConversationArtifact artifact={{ ...planRef, kind: 'view' }} sessionId={sessionId} label={planRef.title || planRef.id} />
      {status === 'approved' && (
        <p className="cc-delegation-source" role="status">{RESUME_STATUS[resume?.status] || '已确认开工'}{resume?.detail ? ` · ${resume.detail}` : ''}</p>
      )}
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
      {canApprove && (pending || canRetry) && (
        <div className="cc-delegation-actions">
          <button type="button" className="cc-primary-btn" disabled={busy} onClick={confirm}>
            {busy ? '正在提交…' : (pending ? `确认开工 v${planRef.version}` : '重试续接')}
          </button>
        </div>
      )}
    </section>
  )
}

export function ConversationTaskControls({ snapshot, taskId, sessionId, onRefresh }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const lastCommand = React.useRef(null)
  const task = snapshot?.tasks?.find((item) => item.taskId === taskId)
  if (!task) return null
  const executions = (snapshot.executions ?? []).filter((item) => item.taskId === taskId)
  const requests = pendingRequests(snapshot).filter((item) => item.taskId === taskId)
  const unknown = executions.filter((item) => item.state === 'unknown' && !item.quarantined)
  const settled = executions.some((item) => item.executionId === task.executionId && ['finished', 'stopped'].includes(item.state))
  const canReview = task.state === 'review' && task.result && settled
  const canUnblock = task.state === 'blocked' && !task.needsAdjudication && unknown.length === 0
  const canDispatch = task.state === 'pending' && !snapshot.paused && (!snapshot.planGate || snapshot.planGate.status === 'approved')
    && !task.dispatchBudget?.blockedReason && unknown.length === 0
  if (!requests.length && !unknown.length && !canReview && !canUnblock && !canDispatch && !error) return null

  const command = async (path, payload) => {
    const signature = JSON.stringify({ path, sessionId, payload })
    if (lastCommand.current?.signature !== signature) lastCommand.current = { signature, commandId: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      await request(path, {
        method: 'POST',
        body: JSON.stringify({ ...payload, sessionId, commandId: lastCommand.current.commandId }),
      })
      lastCommand.current = null
    } catch (reason) {
      setError(reason.message)
    } finally {
      onRefresh?.()
      setBusy(false)
    }
  }
  return (
    <details className="cc-delegation-section" open={requests.length > 0 || unknown.length > 0 || undefined}>
      <summary>待处理操作</summary>
      {requests.map((item) => (
        <RequestCard key={item.requestId} item={item} disabled={busy}
          onAnswer={(_, answer) => command('/requests/respond', { requestId: item.requestId, answer })} />
      ))}
      {unknown.map((item) => (
        <AdjudicationCard key={item.executionId} execution={item} bare disabled={busy}
          onSubmit={(input) => command('/executions/adjudicate', input)} />
      ))}
      {canUnblock && <UnblockTaskForm task={task} disabled={busy} onSubmit={(input) => command('/tasks/unblock', input)} />}
      {canReview && (
        <ReviewCard task={task} bare disabled={busy} onReview={(_, verdict, reason) => command('/tasks/review', {
          taskId, executionId: task.executionId, resultId: task.result.resultId, verdict, reason,
          evidenceRefs: task.result.artifactRefs ?? [],
        })} />
      )}
      {canDispatch && (
        <button type="button" className="cc-ghost-btn" disabled={busy} onClick={() => command('/tasks/dispatch', {
          taskId, callerKind: 'ui', ...(task.worktreeWarning ? { worktreeMode: 'isolated_clean' } : {}),
        })}>{task.worktreeWarning ? '使用干净 Worktree 派发' : '派发任务'}</button>
      )}
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
    </details>
  )
}

export function ConversationExecutionMap({ sessionId, snapshot, onSelectTask }) {
  const [expanded, setExpanded] = React.useState(false)
  const [selectedTask, setSelectedTask] = React.useState('')
  return (
    <details className="cc-conversation-history" data-concerto-section="execution-map"
      onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>执行地图</summary>
      {expanded && (
        <ExecutionMap sessionId={sessionId} snapshot={snapshot} selectedTaskId={selectedTask}
          onSelectTask={(taskId) => { setSelectedTask(taskId); onSelectTask(taskId) }} />
      )}
    </details>
  )
}
