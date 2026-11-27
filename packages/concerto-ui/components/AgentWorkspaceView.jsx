import React from 'react'
import { request } from '../api.js'
import AgentGlyph from './AgentGlyph.jsx'

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_input', 'waiting_approval', 'review', 'interrupting'])

function activeTaskOf(snapshot, memberId) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  return [...tasks].reverse().find((task) => task.memberId === memberId && ACTIVE_STATES.has(task.viewState || task.state)) ?? null
}

function tasksOf(snapshot, memberId) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  return tasks.filter((task) => task.memberId === memberId)
}

function eventLine(event) {
  if (!event) return ''
  const type = event.type ?? 'event'
  const summary = event.summary ?? event.payload?.summary ?? event.data?.summary ?? event.detail ?? ''
  return summary ? `${type} · ${String(summary).slice(0, 120)}` : type
}

/**
 * Agent 独立视图（Hub 与项目共用）。
 *
 * 项目态：顶部身份与状态、中部承载区（Phase 3 窗口贴合的目标矩形）、
 * 底部实时协作条（当前任务 / 产物 chips / 最新事件 / 插话输入）。
 * Hub 态：身份、能力边界、被哪些项目占用、后续接入通道说明。
 */
export default function AgentWorkspaceView({
  mode,
  agent,
  member,
  state,
  project,
  sessionId,
  snapshot,
  lease,
  projects = [],
  onEditRoster,
  onOpenProject,
  onNotice,
}) {
  const dockRef = React.useRef(null)
  const [rect, setRect] = React.useState(null)
  const [steerText, setSteerText] = React.useState('')
  const [steerBusy, setSteerBusy] = React.useState(false)
  const [steerResult, setSteerResult] = React.useState('')

  React.useEffect(() => {
    const node = dockRef.current
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    const report = () => {
      const box = node.getBoundingClientRect()
      const next = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
      setRect(next)
      try {
        globalThis.concertoDesktop?.reportDockRect?.({ agentId: agent?.id, rect: next })
      } catch { /* 原生桥可选 */ }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(node)
    return () => observer.disconnect()
  }, [agent?.id])

  const roleKind = member?.roleKind
  const task = mode === 'project' && member ? activeTaskOf(snapshot, member.id) : null
  const memberTasks = mode === 'project' && member ? tasksOf(snapshot, member.id) : []
  const artifacts = memberTasks
    .filter((item) => (item.artifacts?.length ?? 0) > 0 || item.result)
    .slice(-6)
  const events = (snapshot?.events ?? []).filter((event) => {
    if (!member) return false
    return event.memberId === member.id || event.data?.memberId === member.id
  }).slice(-8).reverse()

  const sendSteer = async () => {
    if (!task || !steerText.trim() || steerBusy) return
    setSteerBusy(true)
    setSteerResult('')
    try {
      const out = await request('/tasks/steer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          taskId: task.taskId ?? task.id,
          text: steerText.trim(),
          delivery: 'queued_next_turn',
          commandId: `desk-steer-${Date.now()}`,
        }),
      })
      if (!out?.ok) throw new Error(out?.detail || '插话失败')
      const message = out.delivery === 'steer_now'
        ? '已直达正在执行的成员'
        : (out.delivery === 'queued_next_turn' ? '已排队，下一轮送到' : (out.detail || '已转交指挥者'))
      setSteerText('')
      setSteerResult(message)
      onNotice?.(message)
    } catch (error) {
      setSteerResult(error instanceof Error ? error.message : String(error))
    } finally {
      setSteerBusy(false)
    }
  }

  const occupiedProjects = projects.filter((item) => {
    const roster = item.roster ?? {}
    return roster.commander === agent?.id || (roster.workers ?? []).includes(agent?.id) || (roster.reviewers ?? []).includes(agent?.id)
  })

  return (
    <section className="cc-agentview" data-concerto-agent-view={`${mode}:${agent?.id ?? ''}`} aria-label={`${agent?.name ?? agent?.id} 工作区`}>
      <div className="cc-agentview-main">
        <div className="cc-agentview-head">
          <AgentGlyph agentId={agent?.id} connector={agent?.connectorId} roleKind={roleKind} size={44} state={state} />
          <div>
            <h2 className="cc-agentview-name">{agent?.name ?? agent?.id}</h2>
            <div className="cc-badge-row">
              <span className="cc-badge">{state || 'idle'}</span>
              <span className="cc-badge" data-kind={agent?.capabilities?.mcp ? 'mcp' : (agent?.capabilities?.protocol ? 'protocol' : 'lite')}>
                {agent?.capabilities?.mcp ? 'MCP 全自动' : (agent?.capabilities?.protocol ? '协议直连' : '轻量对话')}
              </span>
              {mode === 'project' && roleKind ? <span className="cc-badge">{roleKind === 'commander' ? '指挥者' : (roleKind === 'reviewer' ? '审查者' : '工作者')}</span> : null}
              {lease ? <span className="cc-badge">占用：{lease.projectId}</span> : null}
            </div>
          </div>
          {mode === 'project' && onEditRoster ? (
            <button type="button" className="cc-ghost-btn" onClick={onEditRoster}>调整编队</button>
          ) : null}
        </div>

        <div className="cc-dock" ref={dockRef} data-concerto-dock="agent" data-empty={mode === 'project' ? 'false' : 'true'}>
          <div className="cc-dock-label">承载区 · Phase 3 窗口贴合目标</div>
          <div className="cc-dock-body">
            {mode === 'project' ? (
              <>
                <div className="cc-kv">
                  <dt>项目</dt><dd>{project?.name}</dd>
                  <dt>目录</dt><dd>{project?.cwd || '（未绑定，使用服务端默认工作目录）'}</dd>
                  <dt>任务</dt><dd>{task ? `${task.title ?? task.taskId ?? '进行中'} · ${task.viewState || task.state}` : '暂无进行中的任务'}</dd>
                </div>
                <p className="cc-empty-note">
                  外部窗口将在 Phase 3 通过 Win32 贴合到这块矩形；当前先承载协作信息与实时流。
                </p>
              </>
            ) : (
              <>
                <div className="cc-kv">
                  <dt>类别</dt><dd>{agent?.category === 'ide' ? 'IDE（有编码工作区）' : (agent?.category === 'chat_mcp' ? '对话式 + MCP' : '轻量对话')}</dd>
                  <dt>接口</dt><dd>{agent?.capabilities?.mcp ? 'MCP' : (agent?.capabilities?.protocol ? '协议' : '仅对话')}</dd>
                  <dt>连接器</dt><dd>{agent?.connectorId ? (agent.connectorReady ? `${agent.connectorId} 已接入` : `${agent.connectorId} 未就绪`) : 'Phase 2 接入'}</dd>
                  <dt>触发顺序</dt><dd>{(agent?.triggerOrder ?? []).join(' → ') || '—'}</dd>
                </div>
              </>
            )}
            {rect ? <span className="cc-dock-rect">{rect.width}×{rect.height} @ ({rect.x},{rect.y})</span> : null}
          </div>
        </div>

        {mode === 'hub' ? (
          <div className="cc-collab">
            <div className="cc-collab-head">
              <span className="cc-collab-title">正在占用它的项目</span>
            </div>
            {occupiedProjects.length === 0 ? <span className="cc-empty-note">暂时没有项目占用，可直接拖入新项目。</span> : (
              <div className="cc-chips">
                {occupiedProjects.map((item) => (
                  <button key={item.projectId} type="button" className="cc-chip" onClick={() => onOpenProject?.(item.projectId)}>
                    {item.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {mode === 'project' ? (
        <div className="cc-collab" data-concerto-collab-bar="true">
          <div className="cc-collab-head">
            <span className="cc-collab-title">实时协作</span>
            <span className="cc-collab-task">{task ? `${task.title ?? task.taskId ?? ''} · ${task.viewState || task.state}` : '等待指挥者分派'}</span>
          </div>
          {artifacts.length > 0 ? (
            <div className="cc-chips">
              {artifacts.map((item) => (
                <span key={item.taskId ?? item.id ?? item.title} className="cc-chip" title={item.title}>
                  {item.title ?? item.taskId ?? '产物'}
                </span>
              ))}
            </div>
          ) : <span className="cc-empty-note">还没有产物；成员提交结果后会在这里出现。</span>}
          {events.length > 0 ? (
            <div className="cc-stream" aria-label="最新事件">
              {events.map((event, index) => <span key={event.eventId ?? index}>{eventLine(event)}</span>)}
            </div>
          ) : null}
          <div className="cc-steer">
            <input
              className="cc-input"
              value={steerText}
              placeholder={task ? '插话给这位成员（下一轮生效）' : '当前没有进行中的任务，暂不可插话'}
              disabled={!task || steerBusy}
              data-concerto-steer-input="true"
              onChange={(event) => setSteerText(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') sendSteer() }}
            />
            <button type="button" className="cc-primary-btn" disabled={!task || steerBusy || !steerText.trim()} onClick={sendSteer}>
              发送
            </button>
          </div>
          {steerResult ? <span className="cc-inline-hint" role="status">{steerResult}</span> : null}
        </div>
      ) : null}
    </section>
  )
}
