import React from 'react'
import { request } from '../api.js'
import {
  fetchDesktopDiscovery,
  injectAgentMcp,
  previewAgentMcp,
  removeAgentMcp,
  rollbackAgentMcp,
} from '../desktop.js'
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

const MCP_STATUS_LABEL = {
  configured: '已写入 concerto 条目',
  not_configured: '未写入',
  invalid_config: '现有配置无法解析',
  unsupported: '不支持 MCP',
}

const CHANGE_LABEL = {
  create: '将新建配置',
  update: '将更新 concerto 条目',
  unchanged: '已是目标状态，无需写入',
}

function shotTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

/**
 * Hub 态「本机实况」：只读扫描结果 + MCP 接线闭环。
 * 全部动作走 /desktop/mcp/*，写盘由服务端做备份与原子写；这里只负责展示与二次确认预览。
 */
function AgentLocalPanel({ agent, hub, onNotice, onChanged }) {
  const [busy, setBusy] = React.useState('')
  const [preview, setPreview] = React.useState(null)
  const [message, setMessage] = React.useState('')
  const [error, setError] = React.useState('')

  const lite = agent?.capabilities?.mcp !== true
  const pids = Array.isArray(agent?.pids) ? agent.pids : []
  const installedText = agent?.installed === null || agent?.installed === undefined
    ? '未扫描'
    : (agent.installed ? (agent.executablePath || '已安装') : '未检测到')
  const runningText = pids.length > 0 ? `运行中 · PID ${pids.join(', ')}` : (agent?.running ? '运行中（PID 未知）' : '未运行')
  const mcpText = lite ? '无本地 MCP 通道' : (MCP_STATUS_LABEL[agent?.mcpStatus] ?? '未检测')

  const run = async (label, action, apply) => {
    if (!agent?.id || busy) return
    setBusy(label)
    setError('')
    setMessage('')
    try {
      const out = await action(agent.id)
      if (!out?.ok) throw new Error(out?.detail || out?.code || '操作失败')
      if (apply) apply(out)
      onNotice?.(label === 'scan' ? '已重新扫描本机桌面端' : `${agent.name}：${label}完成`)
      await onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="cc-local" data-concerto-local-panel={agent?.id ?? ''}>
      <div className="cc-collab-head">
        <span className="cc-collab-title">本机实况</span>
        <button
          type="button"
          className="cc-ghost-btn"
          data-concerto-action="rescan"
          disabled={Boolean(busy)}
          onClick={() => run('scan', () => fetchDesktopDiscovery(true), (out) => {
            setMessage(out.enabled === false ? '本机扫描未启用（当前为浏览器调试壳）' : `扫描完成：已装 ${out.installedCount} · 运行 ${out.runningCount} · MCP 已配置 ${out.mcpConfiguredCount}`)
          })}
        >
          {busy === 'scan' ? '扫描中…' : '重新扫描'}
        </button>
      </div>

      <div className="cc-kv">
        <dt>安装</dt><dd>{installedText}</dd>
        <dt>进程</dt><dd>{runningText}</dd>
        <dt>MCP 配置</dt><dd>{mcpText}{agent?.mcpConfigPath ? ` · ${agent.mcpConfigPath}` : ''}</dd>
        <dt>Hub 心跳</dt><dd>{agent?.lastMcpSeenAt ? `${shotTime(agent.lastMcpSeenAt)} 经 MCP 取过任务` : '尚未通过 MCP 连接'}</dd>
        <dt>Hub 地址</dt><dd>{hub?.enabled === false ? '未监听' : (hub?.url || '启动后生成')}</dd>
      </div>

      {lite ? (
        <p className="cc-empty-note" data-concerto-lite-note="true">
          {agent?.name ?? '这款桌面端'}没有本地 MCP 通道；Phase 3 会提供轻量结构化回流条，用剪贴板/深链把任务与结果带回工作台。
        </p>
      ) : (
        <>
          <div className="cc-chips">
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('preview', previewAgentMcp, (out) => {
              setPreview(out)
              setMessage(CHANGE_LABEL[out.changeType] ?? '已生成预览')
            })}>
              预览接入
            </button>
            <button type="button" className="cc-primary-btn" disabled={Boolean(busy)} onClick={() => run('inject', injectAgentMcp, (out) => {
              setPreview(null)
              setMessage(out.wrote
                ? `已写入（备份：${out.originalBackupPath || out.backupPath || '无原文件'}）`
                : '配置已是目标状态，未重复写入')
            })}>
              {busy === 'inject' ? '写入中…' : '接入 MCP'}
            </button>
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('remove', removeAgentMcp, (out) => {
              setPreview(null)
              setMessage(out.removed ? '已移除 concerto 条目，其他 MCP 保持原样' : '配置中没有 concerto 条目')
            })}>
              移除
            </button>
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('rollback', rollbackAgentMcp, (out) => {
              setPreview(null)
              setMessage(String(out.restoredFrom || '').endsWith('.orig.bak') ? '已恢复接入前的原始配置' : '已用最近一次备份恢复')
            })}>
              回滚
            </button>
          </div>

          {preview ? (
            <div className="cc-preview" data-concerto-mcp-preview="true">
              <div className="cc-preview-head">
                <span className="cc-badge">{preview.format?.toUpperCase()}</span>
                <span className="cc-badge" data-kind={preview.changeType === 'unchanged' ? 'protocol' : 'mcp'}>
                  {CHANGE_LABEL[preview.changeType] ?? preview.changeType}
                </span>
                <span className="cc-inline-hint">{preview.configPath}</span>
              </div>
              {preview.after ? <pre className="cc-preview-code">{preview.after}</pre> : null}
            </div>
          ) : null}
        </>
      )}

      {message ? <span className="cc-inline-hint" role="status">{message}</span> : null}
      {error ? <span className="cc-inline-error" role="alert">{error}</span> : null}
    </div>
  )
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
  hub = null,
  onEditRoster,
  onOpenProject,
  onNotice,
  onDiscoveryChanged,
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
                  <dt>连接器</dt><dd>{agent?.connectorId ? (agent.connectorReady ? `${agent.connectorId} 已接入` : `${agent.connectorId} 未就绪`) : (agent?.capabilities?.mcp ? '本地 MCP Hub' : '轻量对话（Phase 3 回流）')}</dd>
                  <dt>触发顺序</dt><dd>{(agent?.triggerOrder ?? []).join(' → ') || '—'}</dd>
                </div>
              </>
            )}
            {rect ? <span className="cc-dock-rect">{rect.width}×{rect.height} @ ({rect.x},{rect.y})</span> : null}
          </div>
        </div>

        {mode === 'hub' ? (
          <AgentLocalPanel key={agent?.id ?? 'none'} agent={agent} hub={hub} onNotice={onNotice} onChanged={onDiscoveryChanged} />
        ) : null}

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
