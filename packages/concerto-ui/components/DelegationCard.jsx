import React from 'react'
import { fetchViewObjectVersion } from '../api.js'
import {
  buildDelegationEvidence,
  createVersionedArtifactReader,
  delegationDiagrams,
  delegationPendingText,
  describeArtifactReadFailure,
  resolveDelegationState,
} from '../delegation_evidence.js'
import { StructuredObjectCard } from './StructuredObjectCard.js'

function shortSha(value) {
  const text = String(value || '')
  return text ? text.slice(0, 12) : ''
}

function shortText(value, max = 240) {
  const text = String(value || '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function artifactTitle(artifact) {
  return artifact?.title || artifact?.label || artifact?.id || artifact?.ref || '固定版本成果'
}

function ArtifactActions({ artifacts, onOpenArtifact }) {
  const items = Array.isArray(artifacts) ? artifacts : []
  if (items.length === 0) return null
  return (
    <div className="cc-delegation-artifacts">
      {items.map((artifact) => (
        artifact.kind === 'view' ? (
          <button
            key={artifact.ref}
            type="button"
            className="cc-delegation-link"
            data-concerto-artifact-ref={artifact.ref}
            data-concerto-open-project-artifact={artifact.ref}
            onClick={() => onOpenArtifact?.(artifact)}
          >
            {artifactTitle(artifact)}
            <span className="cc-delegation-version">v{artifact.version}</span>
          </button>
        ) : artifact.kind === 'file' ? (
          <button
            key={artifact.ref}
            type="button"
            className="cc-delegation-file-link"
            data-concerto-artifact-ref={artifact.ref}
            data-concerto-open-project-file={artifact.location || artifact.ref}
            title={artifact.sha256 ? `sha256:${artifact.sha256}` : artifact.ref}
            onClick={() => onOpenArtifact?.(artifact)}
          >
            {artifact.label}
            {artifact.sha256 ? ` · sha256:${shortSha(artifact.sha256)}` : ''}
          </button>
        ) : (
          <span key={artifact.ref} className="cc-delegation-file" title={artifact.ref}>
            {artifact.label || artifact.ref}
          </span>
        )
      ))}
    </div>
  )
}

function SummaryEvidence({ row }) {
  if (!row.summary) {
    return <span className="cc-delegation-empty">尚无交付摘要</span>
  }
  const source = row.executor
    ? `执行者自述 · ${row.executor}`
    : `执行者自述 · ${row.designatedMember || '未知成员'}`
  if (row.summary.length <= 180) {
    return (
      <div className="cc-delegation-summary">
        <p>{row.summary}</p>
        <span className="cc-delegation-source">{source}</span>
      </div>
    )
  }
  return (
    <details className="cc-delegation-summary">
      <summary>{shortText(row.summary, 150)}</summary>
      <p>{row.summary}</p>
      <span className="cc-delegation-source">{source}{row.summaryTruncated ? ' · 摘要在聊天中截断' : ''}</span>
    </details>
  )
}

function EvidenceTable({ rows, label, onOpenArtifact }) {
  const list = Array.isArray(rows) ? rows : []
  return (
    <div
      className="cc-delegation-evidence-wrap"
      role="region"
      aria-label={label}
      tabIndex="0"
      data-concerto-delegation-evidence={label}
    >
      <table className="cc-delegation-evidence">
        <caption className="concerto-sr-only">{label}</caption>
        <thead>
          <tr>
            <th scope="col">项目</th>
            <th scope="col">结果</th>
            <th scope="col">证据</th>
          </tr>
        </thead>
        <tbody>
          {list.map((row) => {
            const viewArtifacts = row.artifacts.filter((artifact) => artifact.kind === 'view')
            const fileArtifacts = row.artifacts.filter((artifact) => artifact.kind === 'file')
            return (
              <tr
                key={row.key}
                data-concerto-evidence-result={row.resultId || ''}
                data-current={row.current ? 'true' : undefined}
              >
                <td data-label="项目">
                  <strong className="cc-delegation-project">{row.project}</strong>
                  <span className="cc-delegation-row-meta">任务 <code>{row.taskId}</code></span>
                  <span className="cc-delegation-row-meta">
                    {row.executor ? `执行者 ${row.executor}` : `指定成员 ${row.designatedMember || '未指定'}`}
                    {row.executor && row.designatedMember && row.executor !== row.designatedMember
                      ? `（指定 ${row.designatedMember}）`
                      : ''}
                  </span>
                  {row.executionId ? <span className="cc-delegation-row-meta">执行 <code>{shortText(row.executionId, 28)}</code></span> : null}
                </td>
                <td data-label="结果">
                  <div className="cc-delegation-result-head">
                    <span className="cc-delegation-state" data-tone={row.stateTone}>{row.stateLabel}</span>
                    {row.resultId ? <code className="cc-delegation-result-id">{shortText(row.resultId, 24)}</code> : null}
                  </div>
                  <SummaryEvidence row={row} />
                  {viewArtifacts.length > 0 ? (
                    <div className="cc-delegation-result-artifacts">
                      <span className="cc-delegation-artifacts-label">固定版本成果</span>
                      <ArtifactActions artifacts={viewArtifacts} onOpenArtifact={onOpenArtifact} />
                    </div>
                  ) : null}
                  {row.artifactIssues.map((issue) => (
                    <p key={issue.ref} className="cc-delegation-read-state" data-tone="warning">
                      无法固定这个成果：<code>{issue.ref}</code>。当前只有最新版本，聊天不会把它当作交付版本。
                    </p>
                  ))}
                </td>
                <td data-label="证据">
                  {row.verification ? (
                    <div className="cc-delegation-proof" data-concerto-verification="runtime">
                      <strong>Runtime 验证</strong>
                      <code>{row.verification.command}</code>
                      <span>
                        {row.verification.exitCode === null ? '退出码未记录' : `exit ${row.verification.exitCode}`}
                        {' · '}
                        {row.verification.ok ? '结论通过' : '结论失败'}
                      </span>
                    </div>
                  ) : (
                    <span className="cc-delegation-empty">没有实际验证命令记录</span>
                  )}
                  {row.review ? (
                    <div
                      className="cc-delegation-proof"
                      data-tone={row.review.verdict === 'pass' ? 'ok' : 'error'}
                      data-concerto-review={row.review.reviewId || 'review'}
                    >
                      <strong>审查 {row.review.verdict === 'pass' ? '通过' : (row.review.verdict === 'fail' ? '退回' : row.review.verdict)}</strong>
                      <span>
                        {row.review.memberId ? `审查者 ${row.review.memberId}` : '审查者未记录'}
                        {row.review.autoAccepted ? ' · 自动验收' : ''}
                      </span>
                      {row.review.reason ? <span>{row.review.reason}</span> : null}
                      {row.review.reviewId ? <code>{row.review.reviewId}</code> : null}
                      {row.review.resultId ? <span>关联交付 <code>{shortText(row.review.resultId, 24)}</code></span> : null}
                    </div>
                  ) : (
                    <span className="cc-delegation-empty">尚无审查结论</span>
                  )}
                  {row.reviewMismatch ? (
                    <p className="cc-delegation-read-state" data-tone="error">
                      审查记录与当前交付版本不一致，请到任务页核对。
                    </p>
                  ) : null}
                  {fileArtifacts.length > 0 ? (
                    <div className="cc-delegation-proof">
                      <strong>文件证据</strong>
                      <ArtifactActions artifacts={fileArtifacts} onOpenArtifact={onOpenArtifact} />
                    </div>
                  ) : null}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function DiagramDisclosure({ diagram, sessionId, onOpenArtifact }) {
  const [open, setOpen] = React.useState(false)
  const [status, setStatus] = React.useState('idle')
  const [object, setObject] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const readerRef = React.useRef(null)
  if (!readerRef.current) {
    readerRef.current = createVersionedArtifactReader(({ sid, id, version }) => (
      fetchViewObjectVersion(sid, id, version)
    ))
  }
  const cacheKey = `${sessionId}:${diagram.ref}`
  const requestedRef = diagram.ref || `${diagram.type}:${diagram.id}@v${diagram.version}`

  const load = async () => {
    if (object) return
    setStatus('loading')
    setFailure(null)
    try {
      const result = await readerRef.current.load(cacheKey, {
        sid: sessionId,
        id: diagram.id,
        version: diagram.version,
      })
      if (!result?.ok) {
        throw Object.assign(new Error(result?.detail || '读取固定版本失败'), { status: 404 })
      }
      setObject(result)
      setStatus('ready')
    } catch (error) {
      setFailure(describeArtifactReadFailure(error))
      setStatus('error')
    }
  }

  const retry = () => {
    readerRef.current.clear()
    setObject(null)
    setStatus('idle')
    load()
  }

  const onToggle = (event) => {
    const nextOpen = Boolean(event.currentTarget.open)
    setOpen(nextOpen)
    if (nextOpen) load()
  }

  const artifact = {
    kind: 'view',
    type: 'diagram',
    id: diagram.id,
    version: diagram.version,
    ref: requestedRef,
    title: diagram.title || diagram.id,
    sourceTaskId: diagram.sourceTaskId || null,
  }

  return (
    <details
      className="cc-delegation-diagram"
      data-concerto-delegation-diagram={requestedRef}
      onToggle={onToggle}
    >
      <summary className="cc-delegation-diagram-summary">
        <span className="cc-delegation-diagram-name">{diagram.title || diagram.id}</span>
        <span className="cc-delegation-diagram-meta">
          {diagram.source || '任务交付'} · <code>{diagram.type}:{diagram.id}@v{diagram.version}</code>
        </span>
        <span className="cc-delegation-diagram-action">{open ? '收起架构图' : '展开架构图'}</span>
      </summary>
      <div className="cc-delegation-diagram-body">
        {status === 'loading' ? (
          <p className="cc-delegation-read-state" role="status">
            正在通过受管读取取得 <code>{requestedRef}</code>…
          </p>
        ) : null}
        {status === 'error' && failure ? (
          <div
            className="cc-delegation-read-state"
            data-tone={failure.tone}
            data-concerto-artifact-read-state={failure.tone}
            role="status"
          >
            <strong>{failure.title}</strong>
            <p>{failure.detail}</p>
            <details>
              <summary>查看原引用</summary>
              <code>{requestedRef}</code>
            </details>
            <button type="button" className="cc-ghost-btn" onClick={retry}>重试读取</button>
          </div>
        ) : null}
        {status === 'ready' && object ? (
          <StructuredObjectCard
            object={object}
            sessionId={sessionId}
            embedded
            ambiguousNote={`固定版本 ${requestedRef}；项目页将打开同一版本。`}
          />
        ) : null}
        <div className="cc-delegation-actions">
          <button
            type="button"
            className="cc-ghost-btn"
            data-concerto-open-project-artifact={requestedRef}
            onClick={() => onOpenArtifact?.(artifact)}
          >
            在项目成果中打开
          </button>
          <span className="cc-delegation-hint">项目页与本卡片使用同一个固定版本</span>
        </div>
      </div>
    </details>
  )
}

/**
 * 原消息下的任务卡：只读取服务端由 Runtime 投影出的事实，不在聊天里复制成果正文。
 * 同一 taskId 的卡由上层 reducer 合并，审查与返工仍落在这一张卡上。
 */
export function DelegationTaskCard({ card, onOpenTask, onOpenTaskMap, onOpenArtifact, onCancelTask, cancelBusy = false, sessionId = '' }) {
  if (!card) return null
  const status = resolveDelegationState(card)
  const pending = delegationPendingText(card)
  const diagrams = delegationDiagrams(card)
  const diagramIssues = Array.isArray(card.diagramIssues) ? card.diagramIssues : []
  const evidence = buildDelegationEvidence(card)
  const feedback = Array.isArray(card.reviewFeedback) ? card.reviewFeedback : []
  const canCancel = Boolean(onCancelTask) && ['pending', 'queued', 'awaiting_claim', 'running', 'cancelling'].includes(status.key)
  return (
    <section
      className="cc-delegation-card"
      data-concerto-delegation-task={card.taskId}
      data-state={card.state}
      data-view-state={status.key}
    >
      <div className="cc-delegation-head">
        <span className="cc-delegation-kicker">委派任务</span>
        <strong className="cc-delegation-title">{card.title || card.taskId}</strong>
        <span className="cc-delegation-state" data-tone={status.tone}>{status.label}</span>
      </div>
      <div className="cc-delegation-meta">
        <span>指定成员 <b>{card.memberId || '未指定'}</b></span>
        {card.execution?.memberId && card.execution.memberId !== card.memberId ? (
          <span>实际执行 <b>{card.execution.memberId}</b></span>
        ) : null}
        <span>{card.projectName || card.projectId}</span>
        {card.workerChannel === 'mcp' ? (
          <span data-concerto-delegation-claim-state={card.claimState || 'unknown'}>
            {card.claimState === 'claimed'
              ? `已领取${card.claimedAt ? ` · ${card.claimedAt}` : ''}`
              : (card.claimState === 'awaiting_claim' ? '等待成员 MCP 领取' : (card.claimState === 'blocked' ? '执行未建立' : '尚未派发'))}
          </span>
        ) : null}
        {card.externalClient?.name ? (
          <span data-concerto-delegation-source="external">外部发起 <b>{card.externalClient.name}</b></span>
        ) : null}
        <span>任务 <code>{card.taskId}</code></span>
        {card.executionId ? <span>执行 <code>{String(card.executionId).slice(0, 22)}</code></span> : null}
      </div>
      {pending ? (
        <p className="cc-delegation-note" data-tone={status.tone === 'error' ? 'error' : (status.key === 'rework' ? 'error' : 'muted')}>
          {pending}
        </p>
      ) : null}
      {diagrams.length > 0 ? (
        <div className="cc-delegation-section" data-concerto-delegation-diagrams="true">
          <div className="cc-delegation-section-head">
            <strong>架构图</strong>
            <span>首屏只显示图名、来源与固定版本</span>
          </div>
          {diagrams.map((diagram) => (
            <DiagramDisclosure
              key={diagram.ref}
              diagram={diagram}
              sessionId={sessionId}
              onOpenArtifact={onOpenArtifact}
            />
          ))}
        </div>
      ) : null}
      {diagramIssues.length > 0 ? (
        <div className="cc-delegation-section" data-concerto-delegation-diagram-issues="true">
          {diagramIssues.map((issue) => (
            <p key={issue.ref} className="cc-delegation-read-state" data-tone="warning">
              <strong>{issue.source || '任务交付'}只有最新架构图</strong>
              <span><code>{issue.ref}</code> 没有固定版本，聊天不会自动改读最新版。</span>
            </p>
          ))}
        </div>
      ) : null}
      <div className="cc-delegation-section" data-concerto-delegation-evidence-section="true">
        <div className="cc-delegation-section-head">
          <strong>交付证据</strong>
          <span>项目 / 结果 / 证据</span>
        </div>
        <EvidenceTable rows={[evidence.current]} label="当前交付证据" onOpenArtifact={onOpenArtifact} />
        {evidence.history.length > 0 ? (
          <details className="cc-delegation-history">
            <summary>
              历史交付 {evidence.history.length} 条（保留此前成果与对应审查）
              {evidence.historyTruncated ? ' · 仅显示最近 8 条' : ''}
            </summary>
            <EvidenceTable rows={evidence.history} label="历史交付证据" onOpenArtifact={onOpenArtifact} />
          </details>
        ) : null}
        {feedback.length > 0 ? (
          <details className="cc-delegation-history">
            <summary>审查意见 {feedback.length} 条</summary>
            <ul className="cc-delegation-feedback">
              {feedback.map((item) => (
                <li key={item.feedbackId}>{item.status || '待处理'}：{item.text}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
      <div className="cc-delegation-actions">
        <button
          type="button"
          className="cc-ghost-btn"
          data-concerto-open-task={card.taskId}
          onClick={() => onOpenTask?.(card.taskId, 'overview')}
        >
          {card.viewState === 'review' || status.key === 'review' ? '查看验收' : '查看任务'}
        </button>
        {card.review || feedback.length > 0 ? (
          <button
            type="button"
            className="cc-ghost-btn"
            data-concerto-open-task-review={card.taskId}
            onClick={() => onOpenTask?.(card.taskId, 'review')}
          >
            查看审查
          </button>
        ) : null}
        <button
          type="button"
          className="cc-ghost-btn"
          data-concerto-open-task-map={card.taskId}
          onClick={() => onOpenTaskMap?.(card.taskId)}
        >
          执行地图
        </button>
        {canCancel ? (
          <button
            type="button"
            className="cc-ghost-btn"
            data-concerto-action="cancel-task"
            data-concerto-cancel-task={card.taskId}
            disabled={cancelBusy || status.key === 'cancelling'}
            onClick={() => onCancelTask?.(card)}
          >
            {cancelBusy ? '提交中…' : (status.key === 'cancelling' ? '等待停止确认' : '取消任务')}
          </button>
        ) : null}
        {card.result ? <span className="cc-delegation-hint">交付与审查记录在项目页保持同一版本</span> : null}
      </div>
    </section>
  )
}

/** 计划门禁单独成卡：没有 taskId 时不伪造任务卡。 */
export function DelegationRequestCard({ request, busy = false, onOpenPlan, onContinue }) {
  if (!request || request.status === 'applied') return null
  const waiting = request.status === 'waiting_plan_approval'
  const ready = request.status === 'ready'
  return (
    <section className="cc-delegation-card" data-concerto-delegation-request={request.requestId} data-state={request.status}>
      <div className="cc-delegation-head">
        <span className="cc-delegation-kicker">委派请求</span>
        <strong className="cc-delegation-title">{request.title || '等待项目计划'}</strong>
        <span className="cc-delegation-state" data-tone={waiting ? 'review' : 'queued'}>
          {waiting ? '待批准计划' : (ready ? '计划已批准' : request.status)}
        </span>
      </div>
      <div className="cc-delegation-meta">
        <span>指定成员 <b>{request.memberId}</b></span>
        <span>尚未创建任务</span>
      </div>
      <p className="cc-delegation-note">
        {waiting
          ? '当前项目还没有批准的计划版本，任务尚未创建。批准计划后可继续这次委派，不需要重新填写分工。'
          : '计划已批准，可继续这次委派。服务端会重新核对席位、计划版本和目标成员。'}
      </p>
      {request.detail ? <p className="cc-delegation-note" data-tone="muted">{request.detail}</p> : null}
      <div className="cc-delegation-actions">
        <button type="button" className="cc-ghost-btn" onClick={() => onOpenPlan?.()}>查看计划与审批</button>
        <button type="button" className="cc-primary-btn" disabled={busy} onClick={() => onContinue?.()}>
          {busy ? '正在继续…' : '继续委派'}
        </button>
      </div>
    </section>
  )
}

/** 自由会话的项目选择卡：只列该 Agent 仍有指挥者席位的项目。 */
export function ProjectBindingCard({ request, busy = false, onConfirm, onCreateProject, onOpenProjectSession }) {
  const [selected, setSelected] = React.useState('')
  if (!request) return null
  const applied = request.status === 'applied' && request.result?.projectSessionId
  const candidates = Array.isArray(request.candidates) ? request.candidates : []
  if (applied) {
    return (
      <section className="cc-delegation-card" data-concerto-project-binding={request.requestId} data-state="applied">
        <div className="cc-delegation-head">
          <span className="cc-delegation-kicker">已转到项目</span>
          <strong className="cc-delegation-title">{request.result.projectId}</strong>
          <span className="cc-delegation-state" data-tone="done">原消息已提交一次</span>
        </div>
        <div className="cc-delegation-actions">
          <button
            type="button"
            className="cc-primary-btn"
            onClick={() => onOpenProjectSession?.(request.result.projectId, request.result.projectSessionId)}
          >
            打开项目会话
          </button>
        </div>
      </section>
    )
  }
  return (
    <section className="cc-delegation-card" data-concerto-project-binding={request.requestId} data-state={request.status}>
      <div className="cc-delegation-head">
        <span className="cc-delegation-kicker">需要绑定项目</span>
        <strong className="cc-delegation-title">这项工作要在项目里继续</strong>
        <span className="cc-delegation-state" data-tone="queued">等待选择</span>
      </div>
      {request.reason ? <p className="cc-delegation-note">{request.reason}</p> : null}
      {candidates.length > 0 ? (
        <div className="cc-binding-list" role="radiogroup" aria-label="选择项目">
          {candidates.map((item) => (
            <label key={item.projectId} className="cc-binding-option" data-selected={selected === item.projectId ? 'true' : undefined}>
              <input
                type="radio"
                name={`binding-${request.requestId}`}
                value={item.projectId}
                checked={selected === item.projectId}
                onChange={() => setSelected(item.projectId)}
              />
              <span className="cc-binding-name">{item.name || item.projectId}</span>
              <span className="cc-binding-meta">{item.workerCount} 位工作者 · {item.cwd || '未指定目录'}</span>
            </label>
          ))}
        </div>
      ) : (
        <p className="cc-delegation-note" data-tone="error">
          没有可指挥的项目。请先创建项目并把自己放到指挥者席位，再回到这里继续。
        </p>
      )}
      <div className="cc-delegation-actions">
        {candidates.length > 0 ? (
          <button
            type="button"
            className="cc-primary-btn"
            disabled={busy || !selected}
            onClick={() => onConfirm?.(request.requestId, selected)}
          >
            {busy ? '正在转交…' : '确认并继续'}
          </button>
        ) : (
          <button type="button" className="cc-primary-btn" onClick={() => onCreateProject?.()}>打开项目入口</button>
        )}
        <span className="cc-delegation-hint">确认后原消息只提交一次到该项目会话</span>
      </div>
    </section>
  )
}
