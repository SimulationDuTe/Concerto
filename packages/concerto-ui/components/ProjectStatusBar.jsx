import React from 'react'
import { UiIcon } from './UiIcon.js'
import { projectStatusSummary } from '../project_projection.js'

const ROLE_LABEL = { commander: '指挥', worker: '工作', reviewer: '审查' }

function MemberChips({ states }) {
  if (!states.length) {
    return <span className="cc-project-status-empty">成员状态读取中</span>
  }
  return (
    <ul className="cc-project-status-members" aria-label="相关成员状态">
      {states.map((member) => (
        <li
          key={member.id}
          className="cc-project-member"
          data-tone={member.tone}
          data-concerto-member-state={member.id}
          title={`${member.name} · ${ROLE_LABEL[member.roleKind] || '成员'} · ${member.label}`}
        >
          <span className="cc-project-member-dot" aria-hidden="true" />
          <span className="cc-project-member-name">{member.name}</span>
          <span className="cc-project-member-state">{member.label}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * 会话顶部的项目状态栏：只显示当前项目、成员状态和一项最需要用户处理的待办。
 * 详细任务与计划显示在对话记录中。
 */
export default function ProjectStatusBar({
  project,
  snapshot,
  members = [],
  sessionId,
  onOpenTodo,
}) {
  const summary = React.useMemo(
    () => projectStatusSummary({ project, snapshot, members }),
    [project, snapshot, members],
  )
  const top = summary.topTodo
  const originSession = snapshot?.tasks?.find((task) => task.taskId === top?.taskId)?.delegationSource?.desktopSessionId
  const canOpen = Boolean(sessionId && (top?.planProposalId || (top?.taskId && (!originSession || originSession === sessionId))))
  const Todo = canOpen ? 'button' : 'div'
  return (
    <section
      className="cc-project-status"
      data-concerto-project-status-bar={summary.projectId}
      data-loading={summary.loading ? 'true' : 'false'}
      aria-label={`项目状态：${summary.projectName}`}
    >
      <div className="cc-project-status-head">
        <span className="cc-project-status-eyebrow">当前项目</span>
        <strong className="cc-project-status-name">{summary.projectName}</strong>
      </div>

      <MemberChips states={summary.memberStates} />

      <div className="cc-project-status-todo-line">
        {summary.loading ? (
          <span className="cc-project-status-empty" data-concerto-top-todo="loading">正在读取项目状态…</span>
        ) : top ? (
          <Todo
            className="cc-project-todo"
            type={canOpen ? 'button' : undefined}
            onClick={canOpen ? () => onOpenTodo(top) : undefined}
            data-concerto-top-todo={top.kind}
            data-concerto-todo-task={top.taskId || undefined}
            data-tone={top.tone}
            title={top.external ? `${top.title} · 外部来源 ${top.external.name}` : top.title}
          >
            <UiIcon name={top.icon} size={13} />
            <span className="cc-project-todo-label">{top.label}</span>
            <span className="cc-project-todo-title">{top.title}</span>
            {top.external ? (
              <span className="cc-project-todo-source" data-concerto-external-source={top.external.id || 'true'}>
                外部 · {top.external.name}
              </span>
            ) : null}
            {canOpen && <span className="cc-project-todo-cta">在对话中查看</span>}
          </Todo>
        ) : (
          <span className="cc-project-status-empty" data-concerto-top-todo="none">
            <UiIcon name="check" size={13} /> 当前没有需要你处理的待办
          </span>
        )}
        {summary.hiddenCount > 0 ? (
          <span className="cc-project-status-more">另有 {summary.hiddenCount} 项</span>
        ) : null}
      </div>
    </section>
  )
}
