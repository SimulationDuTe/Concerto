import React from 'react'
import {
  buildDelegationEvidence,
  delegationDiagrams,
  delegationPendingText,
  resolveDelegationState,
} from '../delegation_evidence.js'
import { ConversationArtifact } from './ConversationRecords.jsx'
import { UiIcon } from './UiIcon.js'

const TASK_STATUS_ICON = { done: 'check', running: 'refresh', review: 'review', attention: 'attention', error: 'blocked' }

function shortText(value, max = 240) {
  const text = String(value || '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function ArtifactActions({ artifacts, artifactContext }) {
  if (!artifacts.length) return null
  return (
    <div className="cc-delegation-artifacts">
      {artifacts.map((artifact) => (
        <ConversationArtifact key={artifact.ref} artifact={artifact} {...artifactContext} />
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

function EvidenceTable({ rows, label, artifactContext, featuredRefs = [] }) {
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
          {list.map((row) => (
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
                  {row.worktreePath && <span className="cc-delegation-row-meta">Worktree <code>{row.worktreePath}</code></span>}
                </td>
                <td data-label="结果">
                  <div className="cc-delegation-result-head">
                    <span className="cc-delegation-state" data-tone={row.stateTone}>{row.stateLabel}</span>
                    {row.resultId ? <code className="cc-delegation-result-id">{shortText(row.resultId, 24)}</code> : null}
                  </div>
                  <SummaryEvidence row={row} />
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
                      审查记录与当前交付版本不一致，请核对历史交付。
                    </p>
                  ) : null}
                </td>
              </tr>
          ))}
        </tbody>
      </table>
      {list.map((row) => {
        const artifacts = row.artifacts.filter((item) => (
          item.kind === 'file' || (item.kind === 'view' && !featuredRefs.includes(item.ref))
        ))
        const reviewArtifacts = (row.review?.pinnedObjectVersions ?? [])
          .filter((item) => item.id && Number.isInteger(item.version))
          .map((item) => ({ ...item, kind: 'view', ref: `${item.type}:${item.id}@v${item.version}` }))
        if (!row.planRef && !artifacts.length && !reviewArtifacts.length) return null
        return (
          <div key={row.key} className="cc-conversation-evidence-files">
            {!row.current && <p className="cc-delegation-source">历史交付 <code>{row.resultId}</code></p>}
            {row.planRef && (
              <ConversationArtifact artifact={{ ...row.planRef, kind: 'view' }} sessionId={artifactContext.sessionId} label="执行时的计划" />
            )}
            <ArtifactActions artifacts={artifacts} artifactContext={artifactContext} />
            {reviewArtifacts.length > 0 && (
              <>
                <p className="cc-delegation-source">审查固定证据</p>
                <ArtifactActions artifacts={reviewArtifacts} artifactContext={artifactContext} />
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * 原消息下的任务卡：只读取服务端由 Runtime 投影出的事实，不在聊天里复制成果正文。
 * 同一 taskId 的卡由上层 reducer 合并，审查与返工仍落在这一张卡上。
 */
export function DelegationTaskCard({ card, onCancelTask, cancelBusy = false, sessionId = '', fileSessionId = '', actionControls = null, historical = false }) {
  if (!card) return null
  const status = resolveDelegationState(card)
  const pending = delegationPendingText(card)
  const diagrams = delegationDiagrams(card)
  const artifactContext = { sessionId, fileSessionId, taskId: card.taskId }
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
        <span className="cc-delegation-kicker">{historical ? '项目历史' : '委派任务'}</span>
        <strong className="cc-delegation-title">{card.title || card.taskId}</strong>
        <span className="cc-delegation-state" data-tone={status.tone}>
          <UiIcon name={TASK_STATUS_ICON[status.tone] || 'idle'} size={12} />{status.label}
        </span>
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
      {card.progress?.length > 0 && (
        <details className="cc-delegation-section">
          <summary>执行进展</summary>
          <ul className="cc-delegation-feedback">
            {card.progress.map((item, index) => <li key={`${item.at}:${index}`}>{item.label}</li>)}
          </ul>
        </details>
      )}
      {diagrams.length > 0 ? (
        <div className="cc-delegation-section" data-concerto-delegation-diagrams="true">
          <div className="cc-delegation-section-head">
            <strong>架构图</strong>
            <span>首屏只显示图名、来源与固定版本</span>
          </div>
          {diagrams.map((diagram) => (
            <ConversationArtifact key={diagram.ref} artifact={diagram} sessionId={sessionId} label={diagram.title} />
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
      <details className="cc-delegation-section" data-concerto-delegation-evidence-section="true">
        <summary>交付与审查{card.review?.verdict === 'pass' ? ' · 审查通过' : (card.review?.verdict === 'fail' ? ' · 审查退回' : '')}</summary>
        <EvidenceTable rows={[evidence.current]} label="当前交付证据" artifactContext={artifactContext} featuredRefs={diagrams.map((diagram) => diagram.ref)} />
        {evidence.history.length > 0 ? (
          <details className="cc-delegation-history">
            <summary>
              历史交付 {evidence.history.length} 条（保留此前成果与对应审查）
              {evidence.historyTruncated ? ' · 仅显示最近 8 条' : ''}
            </summary>
            <EvidenceTable rows={evidence.history} label="历史交付证据" artifactContext={artifactContext} />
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
      </details>
      {actionControls}
      <div className="cc-delegation-actions">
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

      </div>
    </section>
  )
}

/** 计划门禁单独成卡：没有 taskId 时不伪造任务卡。 */
export function DelegationRequestCard({ request, busy = false, onContinue }) {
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

        <button type="button" className="cc-primary-btn" disabled={busy || !ready} onClick={() => onContinue?.()}>
          {busy ? '正在继续…' : '继续委派'}
        </button>
      </div>
    </section>
  )
}

/** 自由会话的项目选择卡由服务端返回当前 Agent 可以承接委派的项目。 */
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
          没有可用项目。请创建一个项目，然后选择它继续。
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
