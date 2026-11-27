import React from 'react'
import { useTeamCss } from './styles.js'
import { useHostTheme, useTeamSession, roster as snapshotRoster, memberState } from './api.js'
import { ConcertoTeamView } from './components/TeamHome.js'
import TopProjectBar from './components/TopProjectBar.jsx'
import AgentBlobRail, { presenceLine } from './components/AgentBlobRail.jsx'
import ProjectRoleStage from './components/ProjectRoleStage.jsx'
import AgentWorkspaceView from './components/AgentWorkspaceView.jsx'
import GlobalCenter from './components/GlobalCenter.jsx'
import {
  createDesktopProject,
  dockDesktopAgent,
  fetchDesktopBootstrap,
  fetchDesktopDiscovery,
  hideDockedDesktopAgents,
  removeDesktopProject,
  setAutomationPause,
  updateDesktopRoster,
} from './desktop.js'

const HUB = 'hub'

function readTheme() {
  try {
    const saved = localStorage.getItem('concerto.theme')
    return saved === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

export default function App() {
  useTeamCss()
  const [boot, setBoot] = React.useState(null)
  const [loading, setLoading] = React.useState(true)
  const [fatal, setFatal] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [tab, setTab] = React.useState(HUB)
  const [hubAgentId, setHubAgentId] = React.useState('')
  const [projectView, setProjectView] = React.useState({})
  const [stage, setStage] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [stageError, setStageError] = React.useState('')
  const [center, setCenter] = React.useState(null)
  const [palette, setPalette] = React.useState(false)
  const [theme, setTheme] = React.useState(readTheme)
  const hostTheme = useHostTheme()

  const refresh = React.useCallback(async () => {
    try {
      const next = await fetchDesktopBootstrap()
      if (!next?.ok) throw new Error(next?.detail || 'bootstrap failed')
      setBoot(next)
      setFatal('')
      setTab((prev) => {
        if (prev === HUB) return HUB
        return next.projects.some((project) => project.projectId === prev) ? prev : HUB
      })
      return next
    } catch (error) {
      setFatal(error instanceof Error ? error.message : String(error))
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    refresh()
  }, [refresh])

  /* 首屏渲染后异步补一次本机扫描，不阻塞 bootstrap；失败静默（扫描默认关闭时不报错）。 */
  React.useEffect(() => {
    let cancelled = false
    fetchDesktopDiscovery(true)
      .then((out) => {
        if (cancelled || !out?.ok || out.enabled === false) return
        const byId = new Map((out.agents ?? []).map((agent) => [agent.id, agent]))
        setBoot((prev) => (prev ? {
          ...prev,
          agents: prev.agents.map((agent) => ({ ...agent, ...(byId.get(agent.id) ?? {}) })),
          discovery: {
            enabled: true,
            scannedAt: out.scannedAt,
            installedCount: out.installedCount,
            runningCount: out.runningCount,
            mcpConfiguredCount: out.mcpConfiguredCount,
          },
        } : prev))
      })
      .catch(() => { /* 扫描失败不打断工作台 */ })
    return () => { cancelled = true }
  }, [])

  React.useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.dsDarkTheme = theme === 'dark' ? 'true' : 'false'
    if (document.body) {
      document.body.dataset.theme = theme
      document.body.dataset.dsDarkTheme = theme === 'dark' ? 'true' : 'false'
    }
    try { localStorage.setItem('concerto.theme', theme) } catch { /* ignore */ }
  }, [theme])

  const projects = boot?.projects ?? []
  const agents = boot?.agents ?? []
  const activeProject = projects.find((project) => project.projectId === tab) ?? null
  const view = activeProject ? (projectView[activeProject.projectId] || 'team') : 'team'
  const session = useTeamSession(activeProject?.sessionId ?? '')

  const agentById = React.useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])

  const snapshot = session.info?.snapshot ?? null
  const members = React.useMemo(() => (snapshot ? snapshotRoster(snapshot) : []), [snapshot])
  const leasedByProject = React.useMemo(() => {
    const map = new Map()
    for (const lease of boot?.leases ?? []) {
      if (!lease?.lease) continue
      map.set(lease.lease.projectId, [...(map.get(lease.lease.projectId) ?? []), lease.lease])
    }
    return map
  }, [boot])

  const flash = (message) => {
    setNotice(message)
    window.clearTimeout(flash.timer)
    flash.timer = window.setTimeout(() => setNotice(''), 3200)
  }

  const selectTab = (nextTab) => {
    setTab(nextTab)
    setCenter(null)
    setStage(null)
    setStageError('')
  }

  // Phase 3：离开成员承载区（切回 Hub / 团队总览 / 打开编队面板 / 打开全局中心）隐藏所有贴合窗口；
  // 在项目内切换不同成员时，仅保留当前成员可见并隐藏其它已贴合窗口。
  React.useEffect(() => {
    const currentView = tab === HUB ? 'hub' : (projectView[tab] || 'team')
    if (tab === HUB || currentView === 'team' || Boolean(stage) || Boolean(center)) {
      hideDockedDesktopAgents().catch(() => { /* 浏览器调试壳无原生桥 */ })
    } else {
      dockDesktopAgent({ action: 'hide_all', activeAgentId: currentView }).catch(() => { /* 浏览器调试壳无原生桥 */ })
    }
  }, [tab, projectView, stage, center])

  // Phase 4：全局命令面板（Ctrl+K）。团队视图里的 Ctrl+K 归 TeamHome 自己的面板，
  // 这里只在 Hub / 成员承载区 / 全局中心打开时接管，避免两个面板同时弹出。
  React.useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') { setPalette(false); return }
      const isK = String(event.key || '').toLowerCase() === 'k'
      if (!isK || !(event.ctrlKey || event.metaKey) || event.altKey) return
      if (stage) return
      const teamVisible = Boolean(activeProject) && view === 'team' && !center
      if (teamVisible) return
      event.preventDefault()
      setPalette((prev) => !prev)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [stage, activeProject, view, center])

  const openCenter = (tab = 'skills') => {
    setPalette(false)
    setStage(null)
    setStageError('')
    setCenter({ tab })
  }

  const openCreate = () => {
    setCenter(null)
    setStage({ mode: 'create' })
    setStageError('')
  }
  const openEdit = () => {
    if (!activeProject) return
    setCenter(null)
    setStage({ mode: 'edit', projectId: activeProject.projectId })
    setStageError('')
  }

  const submitStage = async (payload) => {
    setBusy(true)
    setStageError('')
    try {
      if (stage?.mode === 'edit' && activeProject) {
        const out = await updateDesktopRoster(activeProject.projectId, { ...payload.roster, mounts: payload.mounts })
        if (!out?.ok) throw new Error(out?.detail || '编队保存失败')
        setStage(null)
        flash(out.detail || '编队已保存')
      } else {
        const out = await createDesktopProject(payload)
        if (!out?.ok) throw new Error(out?.detail || '创建项目失败')
        setStage(null)
        await refresh()
        setTab(out.project.projectId)
        setProjectView((prev) => ({ ...prev, [out.project.projectId]: 'team' }))
        const anyQueued = Boolean(out.lease?.queued || (out.leases ?? []).some((item) => item?.queued))
        flash(anyQueued ? '项目已创建；部分桌面端正被其它项目占用，已自动排队' : '项目工作台已就绪')
      }
      await refresh()
    } catch (error) {
      setStageError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const closeProject = async (projectId) => {
    try {
      const out = await removeDesktopProject(projectId)
      if (!out?.ok) throw new Error(out?.detail || '关闭项目失败')
      if (tab === projectId) setTab(HUB)
      const next = await refresh()
      const nextTab = next?.activeTab && next.activeTab !== HUB ? next.activeTab : HUB
      setTab((prev) => (prev === projectId ? nextTab : prev))
      flash('项目已关闭')
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    }
  }

  const toggleAutomation = async () => {
    try {
      const out = await setAutomationPause(!(boot?.automationPaused === true))
      if (!out?.ok) throw new Error(out?.detail || '切换失败')
      await refresh()
      flash(out.automationPaused ? '已开启「暂停自动唤醒」熔断' : '已恢复自动唤醒')
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    }
  }

  if (loading) {
    return (
      <div className="concerto-surface cc-workbench" style={hostTheme.cssVars} data-concerto-theme={theme} data-concerto-workbench="loading">
        <div className="cc-hub">
          <p className="cc-hub-sub">正在启动 Concerto 桌面工作台…</p>
        </div>
      </div>
    )
  }

  if (fatal) {
    return (
      <div className="concerto-surface cc-workbench" style={hostTheme.cssVars} data-concerto-theme={theme} data-concerto-workbench="error">
        <div className="cc-hub">
          <h1 className="cc-hub-title">桌面服务未就绪</h1>
          <p className="cc-hub-sub">{fatal}</p>
          <div className="cc-stage-foot">
            <button type="button" className="cc-primary-btn" onClick={() => { setLoading(true); refresh() }}>重试</button>
          </div>
        </div>
      </div>
    )
  }

  const selectedAgentId = activeProject
    ? (view === 'team' ? '' : view)
    : hubAgentId
  const selectedAgent = selectedAgentId ? agentById.get(selectedAgentId) ?? null : null
  const selectedMember = activeProject
    ? members.find((member) => member.id === selectedAgentId) ?? null
    : null

  // Phase 4 全局命令面板条目（含 /concerto-harvest 快捷指令）。
  const paletteCommands = [
    { id: 'global-skills', label: '全局中心 · Skill 分类库', run: () => openCenter('skills') },
    { id: 'global-mcp', label: '全局中心 · MCP 网关（唯一真源 / 收敛 / 回滚）', run: () => openCenter('mcp') },
    { id: 'global-harvest', label: '/concerto-harvest 一键聚合（扫描 → 归类 → 原子切换）', run: () => openCenter('harvest') },
    { id: 'global-diagnostics', label: '本机联调体检 · 7+2 端安装/进程/MCP/Skill 就绪度', run: () => openCenter('diagnostics') },
    { id: 'create-project', label: '新建项目', run: () => { setPalette(false); openCreate() } },
    {
      id: 'toggle-theme',
      label: `切换到${theme === 'dark' ? '亮色' : '暗色'}主题`,
      run: () => { setPalette(false); setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')) },
    },
  ]

  return (
    <div className="concerto-surface cc-workbench" style={hostTheme.cssVars} data-concerto-theme={theme} data-concerto-workbench="ready">
      <TopProjectBar
        projects={projects}
        activeTab={tab}
        onSelectTab={selectTab}
        onCreate={openCreate}
        onCloseProject={closeProject}
        automationPaused={boot?.automationPaused === true}
        onToggleAutomation={toggleAutomation}
        onOpenCenter={() => openCenter('skills')}
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
      />
      <div className="cc-workbench-body">
        <AgentBlobRail
          mode={activeProject ? 'project' : HUB}
          agents={agents}
          members={members}
          snapshot={snapshot}
          selectedAgentId={selectedAgentId}
          onSelect={(agentId) => {
            if (activeProject) {
              setProjectView((prev) => ({ ...prev, [activeProject.projectId]: agentId }))
            } else {
              setHubAgentId(agentId)
            }
            setCenter(null)
            setStage(null)
          }}
          leases={boot?.leases ?? []}
          projects={projects}
        />
        <main className="cc-canvas">
          {center ? (
            <GlobalCenter
              boot={boot}
              agents={agents}
              initialTab={center.tab}
              onClose={() => setCenter(null)}
              onNotice={flash}
            />
          ) : stage ? (
            <div className="cc-canvas-scroll">
              <ProjectRoleStage
                mode={stage.mode}
                agents={agents}
                categories={boot?.desktop?.global?.categories ?? []}
                initial={stage.mode === 'edit' && activeProject
                  ? { name: activeProject.name, cwd: activeProject.cwd, roster: activeProject.roster, mounts: activeProject.mounts }
                  : { name: '', cwd: '', roster: { commander: '', workers: [], reviewers: [] } }}
                busy={busy}
                error={stageError}
                onSubmit={submitStage}
                onCancel={() => { setStage(null); setStageError('') }}
              />
            </div>
          ) : activeProject ? (
            view === 'team' ? (
              <div className="cc-team-host" data-concerto-team-host={activeProject.projectId}>
                <ConcertoTeamView sessionId={activeProject.sessionId} openView={() => {}} />
              </div>
            ) : (
              <AgentWorkspaceView
                key={`${activeProject.projectId}:${selectedAgentId}`}
                mode="project"
                agent={selectedAgent || { id: selectedAgentId, name: selectedAgentId }}
                member={selectedMember}
                state={selectedMember ? memberState(snapshot, selectedMember) : 'idle'}
                project={activeProject}
                sessionId={activeProject.sessionId}
                snapshot={snapshot}
                lease={(leasedByProject.get(activeProject.projectId) ?? []).find((item) => item.agentId === selectedAgentId) ?? null}
                onEditRoster={openEdit}
                onNotice={flash}
              />
            )
          ) : selectedAgent ? (
            <AgentWorkspaceView
              key={`hub:${selectedAgent.id}`}
              mode="hub"
              agent={selectedAgent}
              state={selectedAgent.runtimeState || 'idle'}
              lease={selectedAgent.lease ?? null}
              projects={projects}
              hub={boot?.desktop?.mcpHub ?? null}
              onNotice={flash}
              onDiscoveryChanged={refresh}
              onOpenProject={(projectId) => { selectTab(projectId); setProjectView((prev) => ({ ...prev, [projectId]: 'team' })) }}
            />
          ) : (
            <div className="cc-canvas-scroll">
              <HubLanding
                agents={agents}
                projects={projects}
                onCreate={openCreate}
                onPickAgent={setHubAgentId}
              />
            </div>
          )}
        </main>
      </div>
      {palette ? (
        <div
          role="presentation"
          data-concerto-palette="global"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--cc-overlay-bg)',
            display: 'grid',
            placeItems: 'center',
            zIndex: 60,
          }}
          onClick={() => setPalette(false)}
        >
          <div
            role="dialog"
            aria-label="全局命令面板"
            style={{
              minWidth: '24rem',
              maxWidth: '34rem',
              display: 'grid',
              gap: 'var(--cc-space-2)',
              padding: 'var(--cc-space-4)',
              border: '1px solid var(--cc-border)',
              borderRadius: 'var(--cc-radius-lg)',
              background: 'var(--cc-panel-bg)',
              boxShadow: 'var(--cc-shadow-pop)',
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <strong style={{ fontSize: 'var(--cc-fs-title)' }}>全局命令面板</strong>
            <span style={{ color: 'var(--cc-text-muted)', fontSize: 'var(--cc-fs-micro)' }}>Ctrl+K 开关 · Esc 关闭</span>
            {paletteCommands.map((command) => (
              <button
                key={command.id}
                type="button"
                className="cc-ghost-btn"
                data-concerto-command={command.id}
                style={{ justifyContent: 'flex-start', textAlign: 'left' }}
                onClick={command.run}
              >
                {command.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {notice ? (
        <div className="cc-notice" role="status" aria-live="polite">{notice}</div>
      ) : null}
    </div>
  )
}

function HubLanding({ agents, projects, onCreate, onPickAgent }) {
  const primary = agents.filter((agent) => agent.tier === 'primary')
  const candidates = agents.filter((agent) => agent.tier !== 'primary')
  return (
    <div className="cc-hub" data-concerto-hub="landing">
      <div className="cc-hub-hero">
        <h1 className="cc-hub-title">把你的桌面 Agent 编成乐团</h1>
        <p className="cc-hub-sub">
          左侧是这台机器上的桌面端。先拖选出指挥者、工作者与审查者，进入项目工作台；
          每个桌面端在任意时刻只服务一个项目，跨项目冲突会自动排队。
        </p>
        <div className="cc-stage-foot">
          <button type="button" className="cc-primary-btn" data-concerto-action="create-project" onClick={onCreate}>
            新建项目
          </button>
          <span className="cc-inline-hint">{projects.length} 个项目已开启</span>
        </div>
      </div>
      <div className="cc-hub-grid">
        {[...primary, ...candidates].map((agent) => (
          <button
            key={agent.id}
            type="button"
            className="cc-agent-card"
            data-concerto-agent-card={agent.id}
            onClick={() => onPickAgent(agent.id)}
          >
            <span className="cc-agent-card-head">
              <span className="cc-badge">{agent.shortBadge}</span>
              <span>{agent.name}</span>
            </span>
            <span className="cc-badge-row">
              <span className="cc-badge" data-kind={agent.capabilities.mcp ? 'mcp' : (agent.capabilities.protocol ? 'protocol' : 'lite')}>
                {agent.capabilities.mcp ? 'MCP 全自动' : (agent.capabilities.protocol ? '协议直连' : '轻量对话')}
              </span>
              <span className="cc-badge" data-kind={agent.connectorReady ? 'protocol' : 'lite'}>
                {agent.connectorReady ? '连接器已接入' : 'Phase 2 接入'}
              </span>
              {agent.installed !== undefined && agent.installed !== null ? (
                <span className="cc-badge" data-kind={agent.lastMcpSeenAt || agent.mcpStatus === 'configured' ? 'mcp' : 'lite'}>
                  {presenceLine(agent)}
                </span>
              ) : null}
              {agent.tier !== 'primary' ? <span className="cc-badge">候选端</span> : null}
            </span>
            <span className="cc-agent-card-note">{agent.note}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
