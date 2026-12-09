import React from 'react'
import { AgentGlyph } from './AgentGlyph.jsx'

export function AgentBookmarks({ agents, activeAgentId, onOpen, onAdd }) {
  return (
    <nav className="cc-agent-bookmarks" aria-label="Agent 书签" data-concerto-agent-bookmarks>
      {agents.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className="cc-agent-bookmark"
          aria-label={agent.name}
          title={agent.name}
          aria-current={agent.id === activeAgentId ? 'true' : undefined}
          onClick={() => onOpen(agent.id)}
        >
          <AgentGlyph agentId={agent.id} avatar={agent.avatar} connector={agent.connectorId} size={26} />
        </button>
      ))}
      <button type="button" className="cc-agent-bookmark" aria-label="添加 Agent" title="添加 Agent" onClick={onAdd}>＋</button>
    </nav>
  )
}

export default function ProjectSidebar({
  projects, sessions, agents, activeProjectId, activeSessionId, onCreateProject, onCreateSession, onOpenSession, onOpenSettings, onOpenProject, onOpenRoles,
}) {
  const [expanded, setExpanded] = React.useState({})
  const byAgent = new Map(agents.map((agent) => [agent.id, agent]))
  const byProject = Map.groupBy(sessions, (session) => session.projectId)
  React.useEffect(() => {
    if (activeProjectId) setExpanded((prev) => ({ ...prev, [activeProjectId]: true }))
  }, [activeProjectId])

  return (
    <nav className="cc-project-sidebar" aria-label="项目与对话" data-concerto-project-sidebar>
      <div className="cc-project-sidebar-header">
        <h2>项目</h2>
        <button type="button" className="cc-icon-btn" onClick={onCreateProject}>新建项目</button>
      </div>
      {projects.length > 0 ? (
        <ul className="cc-project-list">
          {projects.map((project) => (
            <li key={project.projectId}>
              <div className="cc-project-tree-row">
                <button type="button" className="cc-project-tree-disclosure"
                  aria-label={`${project.name}的对话列表`} aria-expanded={expanded[project.projectId] === true}
                  onClick={() => setExpanded((prev) => ({ ...prev, [project.projectId]: !prev[project.projectId] }))}>
                  {expanded[project.projectId] ? '▾' : '▸'}
                </button>
                <button type="button" className="cc-project-tree-name" title={project.cwd}
                  aria-current={project.projectId === activeProjectId ? 'true' : undefined}
                  onClick={() => {
                    setExpanded((prev) => ({ ...prev, [project.projectId]: true }))
                    onOpenProject(project.projectId)
                  }}>{project.name}</button>
              </div>
                <ul className="cc-project-conversations" hidden={expanded[project.projectId] !== true}>
                  {(byProject.get(project.projectId) ?? []).map((session) => {
                    const agent = byAgent.get(session.projectConversation ? project.effectiveDefaultRoleId : session.agentId)
                    return (
                      <li key={session.id}>
                        <button
                          type="button"
                          className="cc-project-conversation"
                          aria-current={session.id === activeSessionId ? 'true' : undefined}
                          onClick={() => onOpenSession(project.projectId, session.agentId, session.id)}
                        >
                          <AgentGlyph agentId={agent?.id ?? session.agentId} avatar={agent?.avatar} connector={agent?.connectorId} size={17} />
                          <span className="cc-project-conversation-label">
                            <span>{session.title}</span>
                            <small>{agent?.name ?? session.agentId}</small>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                  <li>
                    <button type="button" className="cc-project-new-conversation" onClick={() => onCreateSession(project.projectId)}>
                      新建对话
                    </button>
                  </li>
                  <li>
                    <button type="button" className="cc-project-new-conversation" onClick={() => onOpenSettings(project.projectId)}>
                      项目设置
                    </button>
                  </li>
                </ul>
            </li>
          ))}
        </ul>
      ) : <p className="cc-project-sidebar-empty">还没有项目</p>}
      <button type="button" className="cc-project-new-conversation" onClick={onOpenRoles}>角色设置</button>
    </nav>
  )
}
