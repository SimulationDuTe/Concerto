import React from 'react'
import AgentGlyph from './AgentGlyph.jsx'
import { hasNativeBridge, pickDirectory, fetchExternalCommanders, createExternalCommander, revokeExternalCommander, fetchExternalCommanderConfig } from '../desktop.js'
import { capabilityBadge, isLiteReflowAgent } from '../../concerto-core/desktop/agent_catalog.mjs'

const SLOT_DEFS = [
  { key: 'commander', title: '指挥者', hint: '负责拆解计划、分派任务、收口验收（单实例）' },
  { key: 'worker', title: '工作者', hint: '实际执行任务与交付产物（可多位）' },
  { key: 'reviewer', title: '审查者', hint: '独立复核结果、提出修改意见（可选，单实例）' },
]

const DRAG_MIME = 'application/x-concerto-agent'

function badgeOf(agent) {
  return capabilityBadge(agent)
}

function canSeat(agent, slotKey) {
  if (!agent || agent.dispatchable === false) return false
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
export default function ProjectRoleStage({ mode, agents, categories = [], servers = [], skills = [], initial, busy, error, onSubmit, onCancel }) {
  const projectId = initial?.projectId || ''
  const [name, setName] = React.useState(initial?.name ?? '')
  const [cwd, setCwd] = React.useState(initial?.cwd ?? '')
  const [roster, setRoster] = React.useState({
    commander: initial?.roster?.commander ?? '',
    workers: Array.isArray(initial?.roster?.workers) ? [...initial.roster.workers] : [],
    reviewers: Array.isArray(initial?.roster?.reviewers) ? [...initial.roster.reviewers] : [],
  })
  // Phase 4：按席位勾选挂载的 Skill 分类（唯一真源里的分类子目录会映射给对应桌面端）。
  const [mounts, setMounts] = React.useState({
    skillCategories: {
      commander: Array.isArray(initial?.mounts?.skillCategories?.commander) ? [...initial.mounts.skillCategories.commander] : [],
      worker: Array.isArray(initial?.mounts?.skillCategories?.worker) ? [...initial.mounts.skillCategories.worker] : [],
      reviewer: Array.isArray(initial?.mounts?.skillCategories?.reviewer) ? [...initial.mounts.skillCategories.reviewer] : [],
    },
    mcpMode: initial?.mounts?.mcpMode === 'direct' ? 'direct' : 'lazy',
    // null = 旧配置/全部启用上游；[] = 用户明确撤销全部上游。
    allowedServers: Array.isArray(initial?.mounts?.allowedServers) ? [...initial.mounts.allowedServers] : null,
    directServers: Array.isArray(initial?.mounts?.directServers) ? [...initial.mounts.directServers] : [],
  })
  const [overSlot, setOverSlot] = React.useState('')
  const [localError, setLocalError] = React.useState('')
  const [externalGrants, setExternalGrants] = React.useState([])
  const [externalName, setExternalName] = React.useState('')
  const [externalBusy, setExternalBusy] = React.useState('')
  const [externalError, setExternalError] = React.useState('')
  const [externalConfig, setExternalConfig] = React.useState('')

  const loadExternalGrants = React.useCallback(async () => {
    if (mode !== 'edit' || !projectId) return
    const out = await fetchExternalCommanders(projectId)
    if (out?.ok) setExternalGrants(Array.isArray(out.grants) ? out.grants : [])
  }, [mode, projectId])

  React.useEffect(() => {
    loadExternalGrants().catch(() => setExternalError('外部指挥授权读取失败'))
  }, [loadExternalGrants])

  const createExternal = async () => {
    const displayName = externalName.trim()
    if (!displayName) {
      setExternalError('请填写外部客户端名称')
      return
    }
    setExternalBusy('create')
    setExternalError('')
    try {
      const out = await createExternalCommander(projectId, displayName)
      if (!out?.ok) throw new Error(out?.detail || '创建授权失败')
      setExternalName('')
      setExternalConfig(out.config ? `${JSON.stringify(out.config, null, 2)}\n` : '')
      await loadExternalGrants()
    } catch (err) {
      setExternalError(String(err?.message || err))
    } finally {
      setExternalBusy('')
    }
  }

  const revokeExternal = async (grantId) => {
    setExternalBusy(grantId)
    setExternalError('')
    try {
      const out = await revokeExternalCommander(projectId, grantId)
      if (!out?.ok) throw new Error(out?.detail || '撤销失败')
      setExternalConfig('')
      await loadExternalGrants()
    } catch (err) {
      setExternalError(String(err?.message || err))
    } finally {
      setExternalBusy('')
    }
  }

  const loadExternalConfig = async (grantId) => {
    setExternalBusy(`config:${grantId}`)
    setExternalError('')
    try {
      const out = await fetchExternalCommanderConfig(projectId, grantId)
      if (!out?.ok) throw new Error(out?.detail || '读取配置失败')
      setExternalConfig(out.config ? `${JSON.stringify(out.config, null, 2)}\n` : '')
    } catch (err) {
      setExternalError(String(err?.message || err))
    } finally {
      setExternalBusy('')
    }
  }

  const copyExternalConfig = async () => {
    try {
      await navigator.clipboard.writeText(externalConfig)
    } catch {
      setExternalError('复制失败，请手动选择配置文本')
    }
  }

  const toggleCategory = (seat, categoryId) => {
    setMounts((prev) => {
      const current = prev.skillCategories[seat] ?? []
      const next = current.includes(categoryId)
        ? current.filter((id) => id !== categoryId)
        : [...current, categoryId]
      return { ...prev, skillCategories: { ...prev.skillCategories, [seat]: next } }
    })
  }

  const allServersAllowed = mounts.allowedServers === null
  const effectiveAllowedServers = allServersAllowed ? servers.map((server) => server.id) : mounts.allowedServers
  const toggleAllowedServer = (serverId) => {
    setMounts((prev) => {
      const base = prev.allowedServers === null ? servers.map((server) => server.id) : prev.allowedServers
      const next = base.includes(serverId) ? base.filter((id) => id !== serverId) : [...base, serverId]
      return {
        ...prev,
        allowedServers: next,
        directServers: prev.directServers.filter((id) => next.includes(id)),
      }
    })
  }
  const toggleDirectServer = (serverId) => {
    setMounts((prev) => {
      const current = prev.directServers
      const next = current.includes(serverId) ? current.filter((id) => id !== serverId) : [...current, serverId]
      return { ...prev, directServers: next }
    })
  }
  const seatVisibleSkills = (seat) => {
    const cats = new Set(mounts.skillCategories[seat] ?? [])
    return skills.filter((skill) => cats.has(skill.category))
  }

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
    onSubmit({ name: name.trim(), cwd: cwd.trim(), roster, mounts })
  }

  const missing = []
  if (!roster.commander) missing.push('指挥者')
  if (roster.workers.length === 0) missing.push('工作者')
  const liteWorkers = roster.workers
    .map((id) => agentById.get(id))
    .filter((agent) => agent && isLiteReflowAgent(agent) && !(agent.mcpConfigMode === 'app_managed' && agent.lastMcpSeenAt))
  // 应用内配置型但还没配：轻回流只是兜底，真正的解法是去应用里填一次连接器。
  const pendingAppWorkers = roster.workers
    .map((id) => agentById.get(id))
    .filter((agent) => agent && agent.mcpConfigMode === 'app_managed' && !agent.lastMcpSeenAt)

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

      <div
        className="cc-mounts"
        data-concerto-skill-mounts="true"
        style={{ display: 'grid', gap: 'var(--cc-space-3)', marginTop: 'var(--cc-space-4)' }}
      >
        <div>
          <strong style={{ fontSize: 'var(--cc-fs-title)' }}>Skill 分类挂载</strong>
          <p className="cc-stage-sub" style={{ margin: 0 }}>
            按席位勾选分类：该席位的桌面端只看得见对应分类，用子目录 Junction 精准指向全局唯一真源，不会复制第二份。
          </p>
        </div>
        {categories.length === 0 ? (
          <span className="cc-inline-hint">全局 Skill 分类库暂为空，可先到「全局中心 · Skill 分类库」创建或一键聚合。</span>
        ) : (
          <div style={{ display: 'grid', gap: 'var(--cc-space-3)', gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))' }}>
            {SLOT_DEFS.map((def) => (
              <div
                key={def.key}
                data-concerto-mount-seat={def.key}
                style={{
                  display: 'grid',
                  gap: 'var(--cc-space-2)',
                  padding: 'var(--cc-space-3)',
                  border: '1px solid var(--cc-border-subtle)',
                  borderRadius: 'var(--cc-radius-card)',
                  background: 'var(--cc-card-nested-bg)',
                }}
              >
                <strong style={{ fontSize: 'var(--cc-fs-meta)' }}>{def.title}</strong>
                {categories.map((category) => (
                  <label
                    key={category.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 'var(--cc-space-2)',
                      fontSize: 'var(--cc-fs-meta)',
                      color: 'var(--cc-text-secondary)',
                    }}
                  >
                    <input
                      type="checkbox"
                      data-concerto-mount={`${def.key}:${category.id}`}
                      checked={(mounts.skillCategories[def.key] ?? []).includes(category.id)}
                      onChange={() => toggleCategory(def.key, category.id)}
                    />
                    {category.name}
                  </label>
                ))}
                {(mounts.skillCategories[def.key] ?? []).length === 0 ? <span className="cc-inline-hint">未挂载</span> : null}
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-3)', flexWrap: 'wrap' }}>
          <span className="cc-field-label">MCP 聚合模式</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-1)', fontSize: 'var(--cc-fs-meta)' }}>
            <input
              type="radio"
              name="cc-mcp-mode"
              checked={mounts.mcpMode === 'lazy'}
              onChange={() => setMounts((prev) => ({ ...prev, mcpMode: 'lazy' }))}
            />
            懒发现（默认：只有检索/调用时才拉起上游，防 Token 爆炸）
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-1)', fontSize: 'var(--cc-fs-meta)' }}>
            <input
              type="radio"
              name="cc-mcp-mode"
              checked={mounts.mcpMode === 'direct'}
              onChange={() => setMounts((prev) => ({ ...prev, mcpMode: 'direct' }))}
            />
            直出（少量高频上游，工具直接可见）
          </label>
        </div>
        <div style={{ display: 'grid', gap: 'var(--cc-space-2)', padding: 'var(--cc-space-3)', border: '1px solid var(--cc-border-subtle)', borderRadius: 'var(--cc-radius-card)' }} data-concerto-resource-grants="true">
          <strong style={{ fontSize: 'var(--cc-fs-title)' }}>资源授权预览</strong>
          <p className="cc-stage-sub" style={{ margin: 0 }}>
            项目保存后，这些范围就是席位可见与可调用的上限；重新打开项目仍按同一配置生效。
          </p>
          {SLOT_DEFS.map((def) => {
            const visible = seatVisibleSkills(def.key)
            return (
              <div key={`grant-${def.key}`} style={{ fontSize: 'var(--cc-fs-meta)', color: 'var(--cc-text-secondary)' }} data-concerto-seat-grant={def.key}>
                <strong>{def.title}</strong>：Skill {visible.length} 个
                {visible.length ? `（${visible.slice(0, 3).map((skill) => skill.name || skill.id).join('、')}${visible.length > 3 ? '…' : ''}）` : '（未挂载）'}
                {' · '}上游 {allServersAllowed ? `全部启用（${servers.length}）` : `${effectiveAllowedServers.length} 个`}
                {mounts.mcpMode === 'direct' ? ` · 直出 ${mounts.directServers.length || effectiveAllowedServers.length} 个` : ' · 懒发现'}
              </div>
            )
          })}
          <div style={{ display: 'grid', gap: 'var(--cc-space-2)', marginTop: 'var(--cc-space-2)' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-2)', fontSize: 'var(--cc-fs-meta)' }}>
              <input
                type="checkbox"
                checked={allServersAllowed}
                data-concerto-allow-all-servers="true"
                onChange={() => setMounts((prev) => ({ ...prev, allowedServers: allServersAllowed ? [] : null }))}
              />
              全部启用上游（旧配置默认；取消后可逐项限制）
            </label>
            {servers.map((server) => (
              <label key={server.id} style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-2)', fontSize: 'var(--cc-fs-meta)' }}>
                <input
                  type="checkbox"
                  checked={effectiveAllowedServers.includes(server.id)}
                  disabled={allServersAllowed}
                  data-concerto-allowed-server={server.id}
                  onChange={() => toggleAllowedServer(server.id)}
                />
                {server.name || server.id}（{server.id}）
              </label>
            ))}
            {servers.length === 0 ? <span className="cc-inline-hint">全局中心还没有启用的 MCP 上游；显式空授权表示没有可用上游。</span> : null}
          </div>
          {mounts.mcpMode === 'direct' ? (
            <div style={{ display: 'grid', gap: 'var(--cc-space-2)', marginTop: 'var(--cc-space-2)' }} data-concerto-direct-servers="true">
              <span className="cc-field-label">直出上游（不勾选 = 全部获准上游直出）</span>
              {servers.filter((server) => effectiveAllowedServers.includes(server.id)).map((server) => (
                <label key={`direct-${server.id}`} style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-2)', fontSize: 'var(--cc-fs-meta)' }}>
                  <input
                    type="checkbox"
                    checked={mounts.directServers.includes(server.id)}
                    data-concerto-direct-server={server.id}
                    onChange={() => toggleDirectServer(server.id)}
                  />
                  {server.name || server.id}
                </label>
              ))}
            </div>
          ) : null}
        </div>
        {mode === 'edit' && projectId ? (
          <div
            className="cc-external-commanders"
            data-concerto-external-commanders="true"
            style={{
              display: 'grid',
              gap: 'var(--cc-space-3)',
              padding: 'var(--cc-space-3)',
              border: '1px solid var(--cc-border-subtle)',
              borderRadius: 'var(--cc-radius-card)',
            }}
          >
            <div>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>外部指挥 MCP</strong>
              <p className="cc-stage-sub" style={{ margin: 'var(--cc-space-1) 0 0' }}>
                仅本机。授权绑定本项目与指挥官席位；外部客户端不能指定其他项目或修改角色。成员 Hub 仍使用原来的 /concerto/mcp。
              </p>
            </div>
            <div style={{ display: 'flex', gap: 'var(--cc-space-2)', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                value={externalName}
                onChange={(event) => setExternalName(event.target.value)}
                placeholder="外部客户端显示名，例如 Muse Code"
                aria-label="外部客户端显示名"
                data-concerto-external-commanders-name="true"
                style={{ minWidth: '14rem', flex: '1 1 14rem' }}
              />
              <button type="button" className="cc-ghost-btn" onClick={createExternal} disabled={externalBusy === 'create'}>
                {externalBusy === 'create' ? '生成中…' : '生成授权'}
              </button>
            </div>
            {externalError ? <div className="cc-inline-error" role="alert" data-concerto-external-commanders-error="true">{externalError}</div> : null}
            <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }} aria-live="polite">
              {externalGrants.length === 0 ? <span className="cc-inline-hint">尚未授权外部指挥者。</span> : null}
              {externalGrants.map((grant) => (
                <div
                  key={grant.grantId}
                  data-concerto-external-commanders-grant={grant.grantId}
                  style={{
                    display: 'flex',
                    gap: 'var(--cc-space-2)',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    padding: 'var(--cc-space-2)',
                    border: '1px solid var(--cc-border-subtle)',
                    borderRadius: 'var(--cc-radius-control, var(--cc-radius-card))',
                  }}
                >
                  <div style={{ display: 'flex', gap: 'var(--cc-space-2)', alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <strong>{grant.displayName}</strong>
                    <code>{grant.grantId}</code>
                    <span className="cc-inline-hint">{grant.status === 'active' ? '有效' : '已撤销'}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                    {grant.status === 'active' ? (
                      <button
                        type="button"
                        className="cc-ghost-btn"
                        onClick={() => loadExternalConfig(grant.grantId)}
                        disabled={externalBusy === `config:${grant.grantId}`}
                        data-concerto-external-commanders-config-action={grant.grantId}
                      >
                        {externalBusy === `config:${grant.grantId}` ? '读取中…' : '连接配置'}
                      </button>
                    ) : null}
                    {grant.status === 'active' ? (
                      <button
                        type="button"
                        className="cc-ghost-btn"
                        onClick={() => revokeExternal(grant.grantId)}
                        disabled={externalBusy === grant.grantId}
                        data-concerto-external-commanders-revoke={grant.grantId}
                      >
                        {externalBusy === grant.grantId ? '撤销中…' : '撤销'}
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
            {externalConfig ? (
              <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }}>
                <span className="cc-field-label">Muse / 通用 MCP 客户端的 stdio 配置（不含明文凭证）</span>
                <textarea
                  readOnly
                  value={externalConfig}
                  aria-label="外部指挥 MCP stdio 配置"
                  data-concerto-external-commanders-config="true"
                  rows={8}
                  style={{ width: '100%', resize: 'vertical', fontFamily: 'monospace', fontSize: 'var(--cc-fs-meta)' }}
                />
                <div style={{ display: 'flex', gap: 'var(--cc-space-2)' }}>
                  <button type="button" className="cc-ghost-btn" onClick={copyExternalConfig}>复制到剪贴板</button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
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
                <span className="cc-badge" data-kind={badge.key}>{badge.label}</span>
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
        {pendingAppWorkers.length > 0 ? (
          <span className="cc-inline-hint" data-concerto-app-mcp-warning="true">
            提示：{pendingAppWorkers.map((a) => a.name).join('、')}支持本地 stdio MCP，连接器在应用内填一次即可（Agent 面板可一键复制参数）；连上后自动走 MCP 工具链。
          </span>
        ) : null}
        {liteWorkers.length > 0 ? (
          <span className="cc-inline-hint" data-concerto-lite-warning="true">
            提示：{liteWorkers.map((a) => a.name).join('、')}无本地 MCP 配置文件，靠「轻回流」交接任务与交卷{liteWorkers.some((a) => a.capabilities?.codeWorkspace) ? '（其中的本地工作端可用沙箱终端读改工作区）' : ''}，不建议承担需要 MCP 工具链的重编码改动。
          </span>
        ) : null}
        {localError || error ? <span className="cc-inline-error" role="alert">{localError || error}</span> : null}
      </div>
    </section>
  )
}
