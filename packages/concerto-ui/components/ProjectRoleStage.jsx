import React from 'react'
import AgentGlyph from './AgentGlyph.jsx'
import { hasNativeBridge, pickDirectory } from '../desktop.js'

const SLOT_DEFS = [
  { key: 'commander', title: '指挥者', hint: '负责拆解计划、分派任务、收口验收（单实例）' },
  { key: 'worker', title: '工作者', hint: '实际执行任务与交付产物（可多位）' },
  { key: 'reviewer', title: '审查者', hint: '独立复核结果、提出修改意见（可选，单实例）' },
]

const DRAG_MIME = 'application/x-concerto-agent'

function badgeOf(agent) {
  if (agent.capabilities?.mcp) return { kind: 'mcp', label: 'MCP 全自动' }
  if (agent.capabilities?.protocol) return { kind: 'protocol', label: '协议直连' }
  return { kind: 'lite', label: '轻量对话' }
}

function canSeat(agent, slotKey) {
  if (!agent) return false
  if (slotKey === 'commander') return agent.capabilities?.canLead === true
  if (slotKey === 'worker') return agent.capabilities?.canWork === true
  if (slotKey === 'reviewer') return agent.capabilities?.canReview === true
  return false
}

/**
 * 拖拽选角舞台。
 *
 * 交互契约（Phase 1）：
 * - 桌面端卡片可拖拽（HTML5 DnD，dataTransfer 类型 application/x-concerto-agent）
 * - 三个席位都能接收拖入；点击席位移除、点击卡片自动落座到第一个空位
 * - 同一桌面端只能坐一个席位（跨项目单实例约束的前置校验）
 * - 全键盘可用：卡片/席位都是 button，Enter/Space 触发
 */
export default function ProjectRoleStage({ mode, agents, initial, busy, error, onSubmit, onCancel }) {
  const [name, setName] = React.useState(initial?.name ?? '')
  const [cwd, setCwd] = React.useState(initial?.cwd ?? '')
  const [roster, setRoster] = React.useState({
    commander: initial?.roster?.commander ?? '',
    workers: Array.isArray(initial?.roster?.workers) ? [...initial.roster.workers] : [],
    reviewers: Array.isArray(initial?.roster?.reviewers) ? [...initial.roster.reviewers] : [],
  })
  const [overSlot, setOverSlot] = React.useState('')
  const [localError, setLocalError] = React.useState('')

  const agentById = React.useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const seated = new Set([roster.commander, ...roster.workers, ...roster.reviewers].filter(Boolean))

  const detach = (agentId) => {
    setRoster((prev) => ({
      commander: prev.commander === agentId ? '' : prev.commander,
      workers: prev.workers.filter((id) => id !== agentId),
      reviewers: prev.reviewers.filter((id) => id !== agentId),
    }))
  }

  const seat = (slotKey, agentId) => {
    const agent = agentById.get(agentId)
    if (!agent) return
    if (!canSeat(agent, slotKey)) {
      setLocalError(`${agent.name} 不支持「${SLOT_DEFS.find((def) => def.key === slotKey)?.title ?? slotKey}」席位`)
      return
    }
    setLocalError('')
    setRoster((prev) => {
      const next = {
        commander: prev.commander === agentId ? '' : prev.commander,
        workers: prev.workers.filter((id) => id !== agentId),
        reviewers: prev.reviewers.filter((id) => id !== agentId),
      }
      if (slotKey === 'commander') next.commander = agentId
      else if (slotKey === 'worker') next.workers = [...next.workers, agentId]
      else next.reviewers = [agentId]
      return next
    })
  }

  const seatFirstEmpty = (agentId) => {
    const agent = agentById.get(agentId)
    if (!agent) return
    if (!roster.commander && agent.capabilities?.canLead) return seat('commander', agentId)
    if (agent.capabilities?.canWork) return seat('worker', agentId)
    if (!roster.reviewers.length && agent.capabilities?.canReview) return seat('reviewer', agentId)
    setLocalError(`${agent.name} 没有可用席位（需要 canLead / canWork / canReview 能力）`)
  }

  const onDropTo = (slotKey) => (event) => {
    event.preventDefault()
    setOverSlot('')
    const agentId = event.dataTransfer?.getData(DRAG_MIME) || event.dataTransfer?.getData('text/plain')
    if (agentId) seat(slotKey, agentId)
  }

  const slotAgents = (slotKey) => {
    if (slotKey === 'commander') return roster.commander ? [roster.commander] : []
    if (slotKey === 'worker') return roster.workers
    return roster.reviewers
  }

  const submit = () => {
    if (busy) return
    if (mode !== 'edit' && !name.trim()) {
      setLocalError('请先给项目起个名字')
      return
    }
    if (!roster.commander) {
      setLocalError('请先把一款桌面端拖入「指挥者」席位')
      return
    }
    if (roster.workers.length === 0) {
      setLocalError('请至少把一款桌面端拖入「工作者」席位')
      return
    }
    setLocalError('')
    onSubmit({ name: name.trim(), cwd: cwd.trim(), roster })
  }

  const missing = []
  if (!roster.commander) missing.push('指挥者')
  if (roster.workers.length === 0) missing.push('工作者')
  const liteWorkers = roster.workers
    .map((id) => agentById.get(id))
    .filter((agent) => agent && agent.category === 'chat_lite')

  return (
    <section className="cc-stage" data-concerto-role-stage={mode} aria-label="拖拽选角舞台">
      <div className="cc-stage-head">
        <h2 className="cc-stage-title">{mode === 'edit' ? '调整项目编队' : '新建项目 · 拖拽选角'}</h2>
        <p className="cc-stage-sub">
          把桌面端拖进席位，或用键盘/点击落座。同一款桌面端只能坐一个席位；
          进入项目后，这台桌面端在其它项目里会自动排队等待。
        </p>
      </div>

      <div className="cc-form-row">
        <label className="cc-field">
          <span className="cc-field-label">项目名称</span>
          <input
            className="cc-input"
            value={name}
            disabled={mode === 'edit'}
            placeholder="例如：心渊轮舞 · 战斗系统"
            data-concerto-project-name="true"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="cc-field">
          <span className="cc-field-label">工作目录</span>
          <span className="cc-steer">
            <input
              className="cc-input"
              value={cwd}
              placeholder="F:\\path\\to\\project"
              data-concerto-project-cwd="true"
              onChange={(event) => setCwd(event.target.value)}
            />
            <button
              type="button"
              className="cc-ghost-btn"
              data-concerto-pick-dir="true"
              disabled={!hasNativeBridge()}
              title={hasNativeBridge() ? '从本机选择目录' : '浏览器调试模式：请手动填写路径'}
              onClick={async () => {
                const picked = await pickDirectory()
                if (picked) setCwd(picked)
              }}
            >
              选择目录
            </button>
          </span>
        </label>
      </div>

      <div className="cc-slots" data-concerto-drop-zone="true">
        {SLOT_DEFS.map((def) => {
          const seatedAgents = slotAgents(def.key)
          return (
            <button
              key={def.key}
              type="button"
              className="cc-slot"
              data-concerto-slot={def.key}
              data-filled={seatedAgents.length > 0}
              data-over={overSlot === def.key}
              aria-label={`${def.title}席位，${seatedAgents.length ? seatedAgents.join('、') : '空缺'}，点击移除`}
              onDragOver={(event) => { event.preventDefault(); setOverSlot(def.key) }}
              onDragLeave={() => setOverSlot('')}
              onDrop={onDropTo(def.key)}
              onClick={() => { if (seatedAgents[0]) detach(seatedAgents[0]) }}
            >
              <span className="cc-slot-title">
                <span className="cc-slot-name">{def.title}</span>
                <span className="cc-badge">{seatedAgents.length || '空'}</span>
              </span>
              <span className="cc-slot-body">
                {seatedAgents.length === 0 ? (
                  <span className="cc-slot-hint">拖入桌面端…</span>
                ) : seatedAgents.map((agentId) => {
                  const agent = agentById.get(agentId)
                  return (
                    <span key={agentId} className="cc-chip" data-concerto-seated={agentId}>
                      <AgentGlyph agentId={agentId} connector={agent?.connectorId} roleKind={def.key === 'commander' ? 'commander' : (def.key === 'reviewer' ? 'reviewer' : 'worker')} size={18} />
                      {agent?.name ?? agentId}
                    </span>
                  )
                })}
              </span>
              <span className="cc-slot-hint">{def.hint}</span>
            </button>
          )
        })}
      </div>

      <div className="cc-pool" aria-label="可选桌面端">
        {agents.map((agent) => {
          const badge = badgeOf(agent)
          const isSeated = seated.has(agent.id)
          const canAnywhere = canSeat(agent, 'commander') || canSeat(agent, 'worker') || canSeat(agent, 'reviewer')
          return (
            <button
              key={agent.id}
              type="button"
              className="cc-pool-card"
              draggable={canAnywhere}
              data-seated={isSeated}
              data-concerto-agent-chip={agent.id}
              onDragStart={(event) => {
                event.dataTransfer.setData(DRAG_MIME, agent.id)
                event.dataTransfer.setData('text/plain', agent.id)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onClick={() => seatFirstEmpty(agent.id)}
            >
              <span className="cc-pool-card-name">{agent.name}</span>
              <span className="cc-badge-row">
                <span className="cc-badge" data-kind={badge.kind}>{badge.label}</span>
                <span className="cc-badge" data-kind={agent.installed ? 'protocol' : 'lite'}>
                  {agent.installed ? '本机已装' : (agent.installed === null || agent.installed === undefined ? '未扫描' : '未检测到')}
                </span>
                {agent.capabilities?.mcp ? (
                  <span className="cc-badge" data-kind={agent.mcpStatus === 'configured' ? 'mcp' : 'lite'}>
                    {agent.mcpStatus === 'configured' ? 'MCP 已接入' : 'MCP 待接入'}
                  </span>
                ) : null}
                {agent.running ? <span className="cc-badge" data-kind="protocol">运行中</span> : null}
                {agent.tier !== 'primary' ? <span className="cc-badge">候选</span> : null}
              </span>
            </button>
          )
        })}
      </div>

      <div className="cc-stage-foot">
        <button
          type="button"
          className="cc-primary-btn"
          data-concerto-action={mode === 'edit' ? 'save-roster' : 'enter-project'}
          disabled={busy}
          onClick={submit}
        >
          {busy ? '保存中…' : (mode === 'edit' ? '保存编队' : '进入项目工作台')}
        </button>
        <button type="button" className="cc-ghost-btn" onClick={onCancel}>取消</button>
        {missing.length > 0 ? <span className="cc-inline-hint">还缺：{missing.join('、')}</span> : null}
        {liteWorkers.length > 0 ? (
          <span className="cc-inline-hint" data-concerto-lite-warning="true">
            提示：{liteWorkers.map((a) => a.name).join('、')}为轻量对话端（无 MCP / 无编码工作区），适合调研、文案与讨论，不建议承担重编码改动。
          </span>
        ) : null}
        {localError || error ? <span className="cc-inline-error" role="alert">{localError || error}</span> : null}
      </div>
    </section>
  )
}
