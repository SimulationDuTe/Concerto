import React from 'react'
import { memberState } from '../api.js'
import { MemberSprite } from './MemberSprite.js'
import AgentGlyph from './AgentGlyph.jsx'

const STATE_OF_RUNTIME = {
  busy: 'running',
  leased: 'attention',
  idle: 'idle',
  offline: 'unknown',
}

function stateOfAgent(agent) {
  return STATE_OF_RUNTIME[agent.runtimeState] ?? 'idle'
}

/**
 * 左侧 Agent 光球轨：
 * - Hub：展示 7 款主力桌面端（可展开 2 款候选），点击进入「Agent 独立视图」。
 * - 项目：先展示「乐团总览」，再展示本项目的全部席位，点击切换独立视图。
 * 光球用颜色/光环表达在线、被占用、执行中三种边界；租约标签显示被哪个项目占用。
 */
export default function AgentBlobRail({
  mode,
  agents,
  members,
  snapshot,
  selectedAgentId,
  onSelect,
  leases,
  projects,
}) {
  const [showCandidates, setShowCandidates] = React.useState(false)
  const leaseByAgent = React.useMemo(() => {
    const map = new Map()
    for (const slot of leases ?? []) {
      if (slot?.lease) map.set(slot.agentId, slot.lease)
    }
    return map
  }, [leases])
  const projectName = (projectId) => projects.find((project) => project.projectId === projectId)?.name ?? projectId

  if (mode === 'project') {
    return (
      <aside className="cc-rail" data-concerto-blob-rail="project" aria-label="本项目乐团">
        <div className="cc-rail-title">乐团</div>
        <div className="cc-rail-group">
          <button
            type="button"
            className="concerto-sprite"
            aria-pressed={selectedAgentId === ''}
            data-concerto-rail-team="true"
            onClick={() => onSelect('')}
          >
            <AgentGlyph agentId="ensemble" roleKind="commander" size={30} />
            <span className="concerto-sprite-meta">
              <strong>乐团总览</strong>
              <small>{members.length} 位成员 · 实时协作</small>
            </span>
          </button>
          {members.map((member) => {
            const state = memberState(snapshot, member)
            return (
              <div key={member.id} className="cc-blob-wrap">
                <MemberSprite
                  member={member}
                  state={state}
                  selected={selectedAgentId === member.id}
                  onClick={() => onSelect(member.id)}
                />
                <LeaseTag lease={leaseByAgent.get(member.id)} projectName={projectName} />
              </div>
            )
          })}
        </div>
      </aside>
    )
  }

  const primary = agents.filter((agent) => agent.tier === 'primary')
  const candidates = agents.filter((agent) => agent.tier !== 'primary')

  const renderAgent = (agent) => (
    <div key={agent.id} className="cc-blob-wrap">
      <button
        type="button"
        className="concerto-sprite"
        aria-pressed={selectedAgentId === agent.id}
        data-state={stateOfAgent(agent)}
        data-concerto-rail-agent={agent.id}
        onClick={() => onSelect(agent.id)}
      >
        <AgentGlyph agentId={agent.id} connector={agent.connectorId} size={30} state={stateOfAgent(agent)} />
        <span className="concerto-sprite-meta">
          <strong>{agent.name}</strong>
          <small>{agent.runtimeState === 'offline' ? '未连接' : (agent.connectorReady ? '可直接派发' : 'Phase 2 接入')}</small>
        </span>
      </button>
      <LeaseTag lease={leaseByAgent.get(agent.id)} projectName={projectName} />
    </div>
  )

  return (
    <aside className="cc-rail" data-concerto-blob-rail="hub" aria-label="桌面端">
      <div className="cc-rail-title">桌面端</div>
      <div className="cc-rail-group">{primary.map(renderAgent)}</div>
      {candidates.length > 0 ? (
        <>
          <button type="button" className="cc-rail-toggle" onClick={() => setShowCandidates((prev) => !prev)}>
            {showCandidates ? '收起候选端' : `候选端（${candidates.length}）`}
          </button>
          {showCandidates ? <div className="cc-rail-group">{candidates.map(renderAgent)}</div> : null}
        </>
      ) : null}
    </aside>
  )
}

function LeaseTag({ lease, projectName }) {
  if (!lease) return null
  return (
    <span className="cc-blob-lease" data-active="true" title={`被项目 ${projectName(lease.projectId)} 占用`}>
      占用：{projectName(lease.projectId)}
    </span>
  )
}
