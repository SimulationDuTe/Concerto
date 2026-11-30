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
 * Phase 2：把本机扫描与 MCP 心跳翻译成一句人话。
 * 顺序：MCP 活跃 > 运行中 > 已安装 > 未检测到；无本地 MCP 的端按类别单独说明。
 */
export function presenceLine(agent) {
  if (!agent) return '未知'
  if (agent.protocolBinding?.mode === 'api' || (agent.customConnector && agent.customMode === 'api')) {
    return 'API 统一会话'
  }
  if (agent.customConnector && agent.connectorReady) {
    return agent.customMode === 'cli' ? '自定义 CLI 会话' : '自定义 ACP 会话'
  }
  if (agent.protocolBinding && agent.connectorReady) {
    return agent.protocolBinding.mode === 'cli' ? '已绑 CLI 会话' : '已绑 ACP 会话'
  }
  if (agent.unifiedSession && agent.connectorReady) return '统一协议会话'
  if (agent.unifiedSession) return '统一会话 · 待绑协议'
  if (agent.lastMcpSeenAt) return 'MCP 活跃'
  if (agent.nativeEmbedding && !agent.launchable) return '未检测到桌面 App'
  const lite = agent.capabilities?.mcp !== true
  const appManaged = agent.mcpConfigMode === 'app_managed'
  const liteLabel = agent.nativeEmbedding ? (agent.capabilities?.protocol ? '任务走协议' : '桌面应用') : (agent.capabilities?.codeWorkspace ? '工作端（无 MCP）' : '仅对话')
  const mcp = agent.mcpStatus === 'configured' ? 'MCP 已接入' : (agent.mcpStatus === 'invalid_config' ? 'MCP 配置损坏' : '待接入 MCP')
  if (appManaged) {
    if (agent.running) return '运行中 · 待应用内配 MCP'
    if (agent.installed) return '已安装 · 应用内 MCP'
    return agent.installed === null ? '未扫描' : '未检测到'
  }
  if (agent.running) return lite ? `运行中 · ${liteLabel}` : `运行中 · ${mcp}`
  if (agent.installed) return lite ? `已安装 · ${liteLabel}` : `已安装 · ${mcp}`
  return agent.installed === null ? '未扫描' : '未检测到'
}

export function presenceTone(agent) {
  if (!agent) return 'idle'
  if (agent.unifiedSession && agent.connectorReady) return 'live'
  if (agent.lastMcpSeenAt) return 'live'
  if (agent.nativeEmbedding && !agent.launchable) return 'absent'
  if (agent.running) return 'running'
  if (agent.installed) return 'installed'
  return agent.installed === null ? 'unknown' : 'absent'
}

/**
 * 左侧 Agent 光球轨：
 * - Hub：展示主力与可展开的候选桌面端，点击进入「Agent 独立视图」。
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
  onAddCustomAgent,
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
            const agent = agents.find((item) => item.id === member.id) ?? null
            return (
              <div key={member.id} className="cc-blob-wrap">
                <MemberSprite
                  member={member}
                  state={state}
                  selected={selectedAgentId === member.id}
                  onClick={() => onSelect(member.id)}
                />
                {agent?.staleWarning ? (
                  <span
                    className="cc-blob-stale"
                    title={`${agent.staleWarning.taskTitle || agent.staleWarning.taskId} 仍在 ${agent.staleWarning.state}`}
                  >
                    待交卷
                  </span>
                ) : null}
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
          <small data-presence={presenceTone(agent)}>{presenceLine(agent)}</small>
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
      {typeof onAddCustomAgent === 'function' ? (
        <button
          type="button"
          className="cc-rail-add-btn"
          data-concerto-action="add-custom-agent"
          onClick={onAddCustomAgent}
        >
          + 接入本地 Agent / API
        </button>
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
