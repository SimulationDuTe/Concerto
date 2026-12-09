import React from 'react'
import { useTeamCss } from './styles.js'
import { useHostTheme, useTeamSession, roster as snapshotRoster, memberState } from './api.js'
import TopProjectBar from './components/TopProjectBar.jsx'
import ProjectSidebar, { AgentBookmarks } from './components/ProjectSidebar.jsx'
import { ProjectSetup } from './components/ProjectConversationSetup.jsx'
import ConversationRoles from './components/ConversationRoles.jsx'
import { sharedSessionUiStore } from './session_view_state.js'
import ProjectSettings from './components/ProjectSettings.jsx'
import AgentWorkspaceView from './components/AgentWorkspaceView.jsx'
import GlobalCenter from './components/GlobalCenter.jsx'
import { computeCanvasMode, defaultSurfaceMode } from './desktop_canvas.js'
import {
  readProjectView,
  resolveProjectView,
  writeProjectView,
} from './project_workspace_state.js'
import {
  bindAgentProtocol,
  clearAgentProtocol,
  createDesktopProject,
  deleteCustomConnector,
  dockDesktopAgent,
  fetchDesktopBootstrap,
  fetchDesktopDiscovery,
  hideDockedDesktopAgents,
  openDesktopSession,
  probeCustomConnector,
  removeDesktopProject,
  saveCustomConnector,
  setAutomationPause,
  updateDesktopProjectSettings,
} from './desktop.js'

const HUB = 'hub'
const EMPTY = Object.freeze([])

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
  const [projectSessions, setProjectSessions] = React.useState([])
  const [conversationByProject, setConversationByProject] = React.useState({})
  const [stage, setStage] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [stageError, setStageError] = React.useState('')
  const [center, setCenter] = React.useState(null)
  const [palette, setPalette] = React.useState(false)
  const [protocolModal, setProtocolModal] = React.useState(null) // null | { mode: 'create' } | { mode: 'bind', agent }
  const [confirmRequest, setConfirmRequest] = React.useState(null)
  const [configOpen, setConfigOpen] = React.useState(false)
  const [surfaceOverrides, setSurfaceOverrides] = React.useState({})
  const [theme, setTheme] = React.useState(readTheme)
  const hostTheme = useHostTheme()

  const refresh = React.useCallback(async () => {
    try {
      const next = await fetchDesktopBootstrap()
      if (!next?.ok) throw new Error(next?.detail || 'bootstrap failed')
      setBoot(next)
      setProjectSessions(next.projectSessions ?? [])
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
    try { globalThis.concertoDesktop?.setTitleBarTheme?.({ dark: theme === 'dark' }) } catch { /* 原生桥可选 */ }
  }, [theme])

  const projects = boot?.projects ?? []
  const agents = boot?.agents ?? EMPTY
  const roles = boot?.conversationRoles ?? EMPTY
  const roleOptions = React.useMemo(() => {
    const byId = new Map(agents.map((agent) => [agent.id, agent]))
    return [...agents, ...roles.map((role) => ({ ...byId.get(role.agentId), ...role, nativeEmbedding: false }))]
  }, [agents, roles])
  const activeProject = projects.find((project) => project.projectId === tab) ?? null
  const selectedConversation = activeProject
    ? projectSessions.find((item) => item.projectId === tab && item.id === (conversationByProject[tab] || sharedSessionUiStore.get(`project:${tab}`).activeSessionId))
      ?? projectSessions.find((item) => item.projectId === tab)
    : null
  const selectedAgentId = activeProject
    ? (selectedConversation && !selectedConversation.projectConversation ? selectedConversation.agentId : activeProject.effectiveDefaultRoleId)
      ?? resolveProjectView(activeProject, projectView[activeProject.projectId] || readProjectView(activeProject.projectId))
    : hubAgentId
  const session = useTeamSession(activeProject?.sessionId ?? '')

  const agentById = React.useMemo(() => new Map(roleOptions.map((agent) => [agent.id, agent])), [roleOptions])
  const updateProjectFromConversation = React.useCallback((updated) => {
    setBoot((previous) => ({
      ...previous,
      projects: previous.projects.map((project) => project.projectId === updated.projectId ? { ...project, ...updated } : project),
    }))
  }, [])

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

  const projectOf = (projectId) => (boot?.projects ?? []).find((project) => project.projectId === projectId) ?? null

  const setProjectViewFor = (projectId, nextView) => {
    if (!projectId || !nextView) return
    writeProjectView(projectId, nextView)
    setProjectView((prev) => (prev[projectId] === nextView ? prev : { ...prev, [projectId]: nextView }))
  }

  const selectTab = (nextTab) => {
    setTab(nextTab)
    setCenter(null)
    setStage(null)
    setStageError('')
    if (nextTab === HUB) return
    const target = projectOf(nextTab)
    if (!target) return
    const resolved = resolveProjectView(target, projectView[nextTab] || readProjectView(nextTab))
    setProjectViewFor(nextTab, resolved)
  }

  /** 自由会话转交成功后，直接打开/复用目标项目的对应聊天会话。 */
  const openProjectSession = (projectId, agentId, sessionId) => {
    if (!projectId || !agentId || !sessionId) return
    selectTab(projectId)
    setProjectViewFor(projectId, agentId)
    sharedSessionUiStore.patch(`project:${projectId}`, { activeSessionId: sessionId })
    setConversationByProject((prev) => ({ ...prev, [projectId]: sessionId }))
    setProjectSessions((prev) => prev.some((item) => item.id === sessionId)
      ? prev
      : [{ projectId, agentId, id: sessionId, title: agentById.get(agentId)?.name ?? agentId }, ...prev])
  }

  const syncAgentProjectSessions = React.useCallback((projectId, items) => {
    setProjectSessions((prev) => [
      ...items,
      ...prev.filter((item) => item.projectId !== projectId),
    ])
  }, [])

  /** 从主工作台进入项目：恢复上次有效会话，没有则进入 Commander。 */
  const openProjectChat = (projectId) => {
    selectTab(projectId)
  }

  const selectedAgent = selectedAgentId ? agentById.get(selectedAgentId) ?? null : null
  const surfaceContextKey = activeProject
    ? `project:${activeProject.projectId}:${selectedAgentId}`
    : `hub:${selectedAgentId}`
  const activeSurfaceMode = selectedAgent
    ? (activeProject ? 'session' : surfaceOverrides[surfaceContextKey] ?? (selectedConversation ? 'session' : defaultSurfaceMode(selectedAgent)))
    : 'native'
  const setActiveSurfaceMode = (nextMode) => {
    if (!selectedAgentId) return
    setSurfaceOverrides((prev) => ({ ...prev, [surfaceContextKey]: nextMode }))
  }

  // 画布策略：只有「具体 Agent 原厂兼容工作区」才保留真实 Win32 承载区；
  // 切回统一对话或打开配置时隐藏贴合窗口。
  const canvasMode = computeCanvasMode({
    tab,
    view: selectedAgentId,
    selectedAgentId,
    center: Boolean(center),
    stage: Boolean(stage),
    palette: palette || Boolean(protocolModal),
    configOpen,
    surfaceMode: activeSurfaceMode,
  })
  React.useLayoutEffect(() => {
    if (canvasMode === 'agent' && selectedAgentId) {
      dockDesktopAgent({ action: 'hide_all', activeAgentId: selectedAgentId }).catch(() => { /* 浏览器调试壳无原生桥 */ })
    } else {
      hideDockedDesktopAgents().catch(() => { /* 浏览器调试壳无原生桥 */ })
    }
  }, [canvasMode, selectedAgentId])

  // 切换 Agent / 项目时收起配置抽屉，避免旧抽屉状态误隐藏新窗口。
  React.useEffect(() => {
    setConfigOpen(false)
  }, [selectedAgentId, tab])

  // 全局中心快捷入口在项目和直接 Agent 工作区共用。
  React.useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') { setPalette(false); setProtocolModal(null); return }
      const isK = String(event.key || '').toLowerCase() === 'k'
      if (!isK || !(event.ctrlKey || event.metaKey) || event.altKey) return
      if (stage) return
      event.preventDefault()
      setPalette((prev) => !prev)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [stage])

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
  const openProjectSettings = (projectId) => {
    selectTab(projectId)
    setStage({ mode: 'settings', projectId })
  }

  const saveProjectSettings = async (settings) => {
    const projectId = stage.projectId
    setBusy(true)
    setStageError('')
    try {
      const out = await updateDesktopProjectSettings(projectId, settings)
      if (!out?.ok) throw new Error(out?.detail || '保存项目设置失败')
      setBoot((prev) => ({
        ...prev,
        projects: prev.projects.map((project) => project.projectId === projectId ? { ...project, ...out.project } : project),
      }))
      setStage(null)
      flash(out.detail || '项目设置已保存')
    } catch (error) {
      setStageError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const createConversation = async (projectId) => {
    if (busy) return
    setBusy(true)
    setStageError('')
    try {
      const out = await openDesktopSession({ projectId, scope: 'project', projectConversation: true, forceNew: true })
      if (!out?.ok) throw new Error(out?.detail || '创建对话失败')
      setProjectSessions((prev) => [out.session, ...prev])
      openProjectSession(projectId, out.session.agentId, out.session.id)
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const submitStage = async (payload) => {
    setBusy(true)
    setStageError('')
    try {
      const out = await createDesktopProject(payload)
      if (!out?.ok) throw new Error(out?.detail || '创建项目失败')
      setStage(null)
      setTab(out.project.projectId)
      flash('项目已创建')
      await refresh()
    } catch (error) {
      setStageError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const confirmDialog = (options) => new Promise((resolve) => {
    setConfirmRequest({ ...options, resolve })
  })
  const settleConfirm = (value) => {
    const current = confirmRequest
    setConfirmRequest(null)
    current?.resolve?.(value)
  }

  const endProject = async (projectId) => {
    const project = (boot?.projects ?? []).find((item) => item.projectId === projectId)
    const running = Number(project?.runningTaskCount ?? 0)
    const confirmed = await confirmDialog({
      title: '结束项目',
      body: running > 0
        ? `「${project?.name || projectId}」还有 ${running} 个运行中的任务。结束项目会停止可停止的运行任务、释放席位租约并删除项目记录；若存在已领取但未确认停止的 MCP 执行，会先记录取消请求并等待成员确认停止，期间项目与租约保留。原会话与成果删除后无法再打开。`
        : `结束「${project?.name || projectId}」会释放席位租约并删除项目记录，原会话与成果将无法再打开。仅关闭标签不会结束项目。`,
      confirmLabel: '结束项目',
      danger: true,
    })
    if (!confirmed) return
    try {
      const out = await removeDesktopProject(projectId)
      if (!out?.ok) throw new Error(out?.detail || '结束项目失败')
      if (tab === projectId) setTab(HUB)
      const next = await refresh()
      const nextTab = next?.activeTab && next.activeTab !== HUB ? next.activeTab : HUB
      setTab((prev) => (prev === projectId ? nextTab : prev))
      flash('项目已结束：运行已停止、席位租约已释放')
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

  const handleDeleteCustomAgent = async (agent) => {
    if (!agent?.id) return
    try {
      const out = await deleteCustomConnector(agent.id)
      if (!out?.ok) throw new Error(out?.detail || '移除自定义接入失败')
      if (hubAgentId === agent.id) setHubAgentId('')
      await refresh()
      flash(`已移除自定义 Agent「${agent.name || agent.id}」`)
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

  const selectedMember = activeProject
    ? members.find((member) => member.id === selectedAgentId) ?? null
    : null

  // Phase 4 全局命令面板条目（含 /concerto-harvest 快捷指令）。
  const paletteCommands = [
    { id: 'add-custom-agent', label: '接入自定义本地 ACP / CLI / API Agent', run: () => { setPalette(false); setProtocolModal({ mode: 'create' }) } },
    { id: 'global-skills', label: '全局中心 · Skill 分类库', run: () => openCenter('skills') },
    { id: 'global-mcp', label: '全局中心 · MCP 网关（唯一真源 / 收敛 / 回滚）', run: () => openCenter('mcp') },
    { id: 'global-harvest', label: '/concerto-harvest 一键聚合（扫描 → 归类 → 原子切换）', run: () => openCenter('harvest') },
    { id: 'global-diagnostics', label: '本机联调体检 · 安装/进程/MCP/Skill 就绪度', run: () => openCenter('diagnostics') },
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
        activeTab={tab}
        onEndProject={endProject}
        automationPaused={boot?.automationPaused === true}
        onToggleAutomation={toggleAutomation}
        onOpenCenter={() => openCenter('skills')}
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
      />
      <div className="cc-workbench-body">
        <AgentBookmarks
          agents={roleOptions}
          activeAgentId={activeProject ? '' : hubAgentId}
          onOpen={(agentId) => {
            selectTab(HUB)
            setHubAgentId(agentId)
            const agent = agentById.get(agentId)
            if (agent?.nativeEmbedding && agent.launchable) {
              setSurfaceOverrides((prev) => ({ ...prev, [`hub:${agentId}`]: prev[`hub:${agentId}`] ?? 'native' }))
            }
          }}
          onAdd={() => setProtocolModal({ mode: 'create' })}
        />
        <ProjectSidebar
          projects={projects}
          sessions={projectSessions}
          agents={roleOptions}
          onOpenProject={openProjectChat}
          onOpenRoles={() => { setCenter(null); setStage({ mode: 'roles' }) }}
          activeProjectId={activeProject?.projectId}
          activeSessionId={selectedConversation?.id}
          onCreateProject={openCreate}
          onCreateSession={createConversation}
          onOpenSession={openProjectSession}
          onOpenSettings={openProjectSettings}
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
          ) : stage?.mode === 'create' ? (
            <div className="cc-canvas-scroll">
              <ProjectSetup busy={busy} error={stageError} onSubmit={submitStage} onCancel={() => setStage(null)} />
            </div>
          ) : stage?.mode === 'settings' && activeProject ? (
            <div className="cc-canvas-scroll">
              <ProjectSettings
                key={stage.projectId}
                project={activeProject}
                roleOptions={roleOptions}
                busy={busy}
                error={stageError}
                onSubmit={saveProjectSettings}
                onCancel={() => setStage(null)}
              />
            </div>
          ) : stage?.mode === 'roles' ? (
            <div className="cc-canvas-scroll">
              <ConversationRoles agents={agents} roles={roles} options={roleOptions}
                defaultRoleId={boot?.defaultRoleId} onSaved={refresh} onClose={() => setStage(null)} />
            </div>
          ) : activeProject ? (
            !selectedAgentId ? (
              <div className="cc-canvas-scroll">
                <div className="cc-project-setup">
                  <h1>{activeProject.name}</h1>
                  <p className="cc-project-setup-directory">{activeProject.cwd}</p>
                  <button type="button" className="cc-primary-btn" onClick={() => { setCenter(null); setStage({ mode: 'roles' }) }}>
                    设置默认角色
                  </button>
                </div>
              </div>
            ) : (
              <AgentWorkspaceView
                key={activeProject.projectId}
                mode="project"
                agent={selectedAgent || { id: selectedAgentId, name: selectedAgentId }}
                member={selectedMember}
                state={selectedMember ? memberState(snapshot, selectedMember) : 'idle'}
                project={activeProject}
                sessionId={activeProject.sessionId}
                snapshot={snapshot}
                members={members}
                lease={(leasedByProject.get(activeProject.projectId) ?? []).find((item) => item.agentId === selectedAgentId) ?? null}
                projects={projects}
                hub={boot?.desktop?.mcpHub ?? null}
                onRefreshProject={session.refresh}
                onProjectChanged={updateProjectFromConversation}
                selectedConversationId={selectedConversation?.id}
                projectConversation={!selectedConversation || selectedConversation.projectConversation === true}
                mentionCandidates={boot?.mentionCandidates ?? EMPTY}
                onProjectSessions={syncAgentProjectSessions}
                onNotice={flash}
                onDiscoveryChanged={refresh}
                canvasActive={canvasMode === 'agent'}
                surfaceMode={activeSurfaceMode}
                onChangeSurfaceMode={setActiveSurfaceMode}
                modalOpen={palette || Boolean(protocolModal) || Boolean(center) || Boolean(stage)}
                configOpen={configOpen}
                onToggleConfig={() => setConfigOpen((prev) => !prev)}
                onConfigureProtocol={(targetAgent) => setProtocolModal({ mode: 'bind', agent: agentById.get(targetAgent.baseAgentId || targetAgent.agentId) || targetAgent })}
                onOpenProjectSession={openProjectSession}
                onCreateProject={openCreate}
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
              canvasActive={canvasMode === 'agent'}
              surfaceMode={activeSurfaceMode}
              onChangeSurfaceMode={setActiveSurfaceMode}
              modalOpen={palette || Boolean(protocolModal) || Boolean(center) || Boolean(stage)}
              configOpen={configOpen}
              onToggleConfig={() => setConfigOpen((prev) => !prev)}
              onConfigureProtocol={(targetAgent) => setProtocolModal({ mode: 'bind', agent: targetAgent })}
              onDeleteCustomAgent={handleDeleteCustomAgent}
              onOpenProject={(projectId) => openProjectChat(projectId)}
              onOpenProjectSession={openProjectSession}
              onCreateProject={openCreate}
            />
          ) : (
            <div className="cc-canvas-scroll">
              <div className="cc-project-setup" data-concerto-hub="landing">
                <h1>Concerto</h1>
                <p className="cc-project-setup-directory">从左侧打开项目、对话或 Agent。</p>
                <button type="button" className="cc-primary-btn" onClick={openCreate}>新建项目</button>
              </div>
            </div>
          )}
        </main>
      </div>
      {protocolModal ? (
        <CustomConnectorModal
          targetAgent={protocolModal.mode === 'bind' ? protocolModal.agent : null}
          onClose={() => setProtocolModal(null)}
          onCleared={async (agentId) => {
            setProtocolModal(null)
            await refresh()
            flash(`已恢复「${agentId}」内置默认协议`)
          }}
          onSaved={async (record, targetAgent) => {
            setProtocolModal(null)
            await refresh()
            if (targetAgent?.id) {
              flash(`已为「${targetAgent.name}」绑定统一协议，可直接开始对话`)
              return
            }
            if (record?.id) {
              setTab(HUB)
              setHubAgentId(record.id)
              setCenter(null)
              setStage(null)
            }
            flash(`已接入「${record?.displayName || record?.id}」，可直接在统一会话中对话`)
          }}
        />
      ) : null}
      {confirmRequest ? (
        <div
          role="presentation"
          data-concerto-confirm={confirmRequest.title}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--cc-overlay-bg)',
            display: 'grid',
            placeItems: 'center',
            zIndex: 70,
          }}
          onClick={() => settleConfirm(false)}
        >
          <div
            role="dialog"
            aria-label={confirmRequest.title}
            style={{
              width: 'min(30rem, 92vw)',
              display: 'grid',
              gap: 'var(--cc-space-3)',
              padding: 'var(--cc-space-4)',
              border: '1px solid var(--cc-border)',
              borderRadius: 'var(--cc-radius-lg)',
              background: 'var(--cc-panel-bg)',
              boxShadow: 'var(--cc-shadow-pop)',
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <strong style={{ fontSize: 'var(--cc-fs-title)' }}>{confirmRequest.title}</strong>
            <p style={{ margin: 0, color: 'var(--cc-text-muted)', lineHeight: 1.6 }}>{confirmRequest.body}</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--cc-space-2)' }}>
              <button
                type="button"
                className="cc-ghost-btn"
                data-concerto-confirm-action="cancel"
                onClick={() => settleConfirm(false)}
              >
                取消
              </button>
              <button
                type="button"
                className={confirmRequest.danger ? 'cc-primary-btn' : 'cc-primary-btn'}
                style={confirmRequest.danger ? { background: 'var(--cc-state-blocked)' } : undefined}
                data-concerto-confirm-action="confirm"
                onClick={() => settleConfirm(true)}
              >
                {confirmRequest.confirmLabel || '确认'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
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

const CUSTOM_AGENT_PRESETS = [
  { label: 'Gemini CLI (ACP)', displayName: 'Gemini CLI', mode: 'acp', command: 'gemini --experimental-acp' },
  { label: 'Cursor Agent (ACP)', displayName: 'Cursor Agent', mode: 'acp', command: 'cursor-agent acp' },
  { label: 'Kiro CLI (ACP)', displayName: 'Kiro ACP', mode: 'acp', command: 'kiro-cli acp' },
  { label: 'DeepSeek API', displayName: 'DeepSeek API', mode: 'api', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'env:DEEPSEEK_API_KEY' },
  { label: '豆包火山方舟 API', displayName: '豆包 API', mode: 'api', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615', apiKey: 'env:ARK_API_KEY' },
  { label: 'Ollama 本地 API', displayName: 'Ollama Local', mode: 'api', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:14b', apiKey: '' },
]

function presetsForAgent(targetAgent) {
  if (!targetAgent) return CUSTOM_AGENT_PRESETS
  const id = targetAgent.id
  if (id === 'doubao') {
    return [
      { label: '火山方舟豆包 API', mode: 'api', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615', apiKey: 'env:ARK_API_KEY' },
      { label: '自定义 ACP 命令', mode: 'acp', command: 'doubao acp' },
    ]
  }
  if (id === 'antigravity') {
    return [
      { label: 'Antigravity CLI (ACP)', mode: 'acp', command: 'agy acp' },
      { label: 'Gemini OpenAI 兼容 API', mode: 'api', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', apiKey: 'env:GEMINI_API_KEY' },
    ]
  }
  if (id === 'dsh') {
    return [
      { label: 'DeepSeek 官方 API', mode: 'api', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'env:DEEPSEEK_API_KEY' },
      { label: 'DSH 无头 CLI', mode: 'cli', command: 'dsh --profile headless -' },
    ]
  }
  if (id === 'cursor') {
    return [
      { label: 'Cursor Agent (ACP)', mode: 'acp', command: 'cursor-agent acp' },
      { label: 'OpenAI 兼容 API', mode: 'api', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', apiKey: 'env:OPENAI_API_KEY' },
    ]
  }
  if (id === 'kiro') {
    return [
      { label: 'Kiro CLI (ACP)', mode: 'acp', command: 'kiro-cli acp' },
      { label: 'OpenAI 兼容 API', mode: 'api', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', apiKey: 'env:OPENAI_API_KEY' },
    ]
  }
  return CUSTOM_AGENT_PRESETS
}

function CustomConnectorModal({ targetAgent = null, onClose, onSaved, onCleared }) {
  const existing = targetAgent?.protocolBinding ?? null
  const [displayName, setDisplayName] = React.useState(targetAgent?.name || '')
  const [mode, setMode] = React.useState(existing?.mode || (targetAgent && ['doubao', 'workbuddy', 'trae', 'huawei-madao'].includes(targetAgent.id) ? 'api' : 'acp'))
  const [command, setCommand] = React.useState(existing?.mode !== 'api' ? (existing?.command || '') : '')
  const [baseUrl, setBaseUrl] = React.useState(existing?.baseUrl || '')
  const [model, setModel] = React.useState(existing?.model || '')
  const [apiKey, setApiKey] = React.useState(existing?.apiKeyRef || '')
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [probeInfo, setProbeInfo] = React.useState(null)

  const presets = React.useMemo(() => presetsForAgent(targetAgent), [targetAgent])
  const isApi = mode === 'api'
  const canProbe = isApi ? Boolean(baseUrl.trim() && model.trim()) : Boolean(command.trim())
  const canSave = (targetAgent ? true : Boolean(displayName.trim())) && canProbe

  const buildPayload = () => (
    isApi
      ? {
          displayName: (displayName.trim() || targetAgent?.name || 'API Agent'),
          mode: 'api',
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(targetAgent?.id ? { targetAgentId: targetAgent.id } : {}),
        }
      : {
          displayName: (displayName.trim() || targetAgent?.name || 'ACP Agent'),
          mode,
          command: command.trim(),
          ...(targetAgent?.id ? { targetAgentId: targetAgent.id } : {}),
        }
  )

  const runProbe = async () => {
    if (!canProbe || busy) return
    setBusy('probe')
    setError('')
    setProbeInfo(null)
    try {
      const out = await probeCustomConnector(buildPayload())
      setProbeInfo(out)
      if (!out?.ok) setError(out?.detail || '探测失败，请检查命令或 API 配置')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const runSave = async (event) => {
    event?.preventDefault?.()
    if (busy || !canSave) {
      if (!canSave) setError(isApi ? '请填写 API Base URL 和模型名称' : '请填写名称和启动命令')
      return
    }
    setBusy('save')
    setError('')
    try {
      if (targetAgent?.id) {
        const out = await bindAgentProtocol(targetAgent.id, buildPayload())
        if (!out?.ok) throw new Error(out?.detail || '保存协议绑定失败')
        await onSaved?.(out.binding ?? { id: out.connectorId }, targetAgent)
      } else {
        const out = await saveCustomConnector(buildPayload())
        if (!out?.ok) throw new Error(out?.detail || '保存自定义 Agent 失败')
        await onSaved?.(out.connector ?? out.record ?? { id: out.id, displayName: displayName.trim() }, null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const runClear = async () => {
    if (!targetAgent?.id || busy) return
    setBusy('clear')
    setError('')
    try {
      const out = await clearAgentProtocol(targetAgent.id)
      if (!out?.ok) throw new Error(out?.detail || '恢复默认协议失败')
      await onCleared?.(targetAgent.name || targetAgent.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  return (
    <div
      role="presentation"
      className="cc-modal-backdrop"
      data-concerto-modal="custom-connector"
      onClick={onClose}
    >
      <form
        role="dialog"
        aria-label={targetAgent ? `为 ${targetAgent.name} 绑定统一协议` : '接入本地 Agent / API'}
        className="cc-modal-card"
        onClick={(event) => event.stopPropagation()}
        onSubmit={runSave}
      >
        <div className="cc-modal-head">
          <strong>{targetAgent ? `为「${targetAgent.name}」绑定统一协议` : '接入本地 Agent / API'}</strong>
          <button type="button" className="cc-ghost-btn" onClick={onClose}>关闭</button>
        </div>
        <p className="cc-empty-note">
          {targetAgent
            ? '支持绑定本地 ACP 协议、无头 CLI 或 OpenAI 兼容 API（如 DeepSeek / 豆包方舟 / Gemini / Ollama）。保存后立即在 Concerto 统一会话中直接流式对话，无需贴合外部桌面窗口。'
            : '支持任意本地 ACP / CLI Agent 或 OpenAI 兼容 API 端点。保存后立即出现在左侧列表并开启统一会话，也可编排进多 Agent 项目。'}
        </p>

        <div className="cc-chips">
          {presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="cc-chip"
              onClick={() => {
                if (!targetAgent && preset.displayName) setDisplayName(preset.displayName)
                setMode(preset.mode)
                if (preset.mode === 'api') {
                  setBaseUrl(preset.baseUrl || '')
                  setModel(preset.model || '')
                  setApiKey(preset.apiKey || '')
                } else {
                  setCommand(preset.command || '')
                }
                setProbeInfo(null)
                setError('')
              }}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {!targetAgent ? (
          <label className="cc-field">
            <span className="cc-field-label">名称</span>
            <input
              className="cc-input"
              data-concerto-custom-name="true"
              value={displayName}
              placeholder="例如：Gemini CLI / DeepSeek / 豆包 API"
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </label>
        ) : null}

        <label className="cc-field">
          <span className="cc-field-label">接入协议</span>
          <select
            className="cc-input"
            data-concerto-custom-mode="true"
            value={mode}
            onChange={(e) => { setMode(e.target.value); setProbeInfo(null); setError('') }}
          >
            <option value="acp">本地 ACP 协议（推荐：流式、审批、恢复、历史同步）</option>
            <option value="api">OpenAI 兼容 API（DeepSeek / 豆包方舟 / Gemini / Ollama 流式直连）</option>
            <option value="cli">{'本地无头 CLI（支持 stdin 或 {{prompt}} 占位符）'}</option>
          </select>
        </label>

        {isApi ? (
          <>
            <label className="cc-field">
              <span className="cc-field-label">API Base URL</span>
              <input
                className="cc-input"
                data-concerto-custom-baseurl="true"
                value={baseUrl}
                placeholder="例如：https://api.deepseek.com/v1 或 https://ark.cn-beijing.volces.com/api/v3"
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>
            <label className="cc-field">
              <span className="cc-field-label">模型名称（Model）</span>
              <input
                className="cc-input"
                data-concerto-custom-model="true"
                value={model}
                placeholder="例如：deepseek-chat / doubao-seed-1-6-250615 / gemini-2.5-pro"
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label className="cc-field">
              <span className="cc-field-label">API Key（支持明文安全隔离或 env:环境变量名）</span>
              <input
                className="cc-input"
                type="password"
                data-concerto-custom-apikey="true"
                value={apiKey}
                placeholder={existing?.hasApiKey ? '已安全保存密钥（留空保持不变，或输入新密钥覆盖）' : '例如：sk-... 或 env:DEEPSEEK_API_KEY（本地 Ollama 可留空）'}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
          </>
        ) : (
          <label className="cc-field">
            <span className="cc-field-label">启动命令</span>
            <input
              className="cc-input"
              data-concerto-custom-command="true"
              value={command}
              placeholder={mode === 'acp' ? '例如：gemini --experimental-acp 或 C:\\path\\agent.exe acp' : '例如：dsh --profile headless -'}
              onChange={(e) => setCommand(e.target.value)}
            />
          </label>
        )}

        {probeInfo?.ok ? (
          <span className="cc-inline-hint" data-concerto-custom-probe="ok">
            探测通过：{probeInfo.version || probeInfo.bin || '协议入口已就绪'}
          </span>
        ) : null}
        {error ? <span className="cc-inline-error" role="alert">{error}</span> : null}

        <div className="cc-modal-foot">
          {targetAgent && existing ? (
            <button
              type="button"
              className="cc-ghost-btn"
              data-concerto-action="custom-clear"
              disabled={Boolean(busy)}
              onClick={runClear}
            >
              {busy === 'clear' ? '恢复中…' : '恢复内置默认'}
            </button>
          ) : null}
          <button
            type="button"
            className="cc-ghost-btn"
            data-concerto-action="custom-probe"
            disabled={Boolean(busy) || !canProbe}
            onClick={runProbe}
          >
            {busy === 'probe' ? '探测中…' : '检测连通性'}
          </button>
          <button
            type="submit"
            className="cc-primary-btn"
            data-concerto-action="custom-save"
            disabled={Boolean(busy) || !canSave}
          >
            {busy === 'save' ? '保存中…' : (targetAgent ? '保存并启用统一会话' : '保存并打开会话')}
          </button>
        </div>
      </form>
    </div>
  )
}
