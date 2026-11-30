import React from 'react'
import { AgentGlyph } from './AgentGlyph.jsx'

/**
 * 顶部项目条：Logo/品牌、项目 Tab 栈、全局暂停熔断、主题开关、新建项目。
 * 数据全部来自 App 的 bootstrap；这里不直接请求网络。
 */
export default function TopProjectBar({
  projects,
  activeTab,
  onSelectTab,
  onCreate,
  onCloseTab,
  onEndProject,
  automationPaused,
  onToggleAutomation,
  onOpenCenter,
  theme,
  onToggleTheme,
}) {
  const openProjects = projects.filter((project) => project.open !== false)
  return (
    <header className="cc-topbar" data-concerto-top-bar="true">
      <div className="cc-topbar-brand">
        <AgentGlyph agentId="concerto" roleKind="commander" size={22} />
        <span>Concerto</span>
      </div>
      <nav className="cc-topbar-tabs" role="tablist" aria-label="项目">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'hub'}
          className="cc-tab"
          onClick={() => onSelectTab('hub')}
        >
          <span className="cc-tab-label">主工作台</span>
        </button>
        {openProjects.map((project) => (
          <span key={project.projectId} className="cc-tab-shell">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === project.projectId}
              className="cc-tab"
              data-concerto-project-tab={project.projectId}
              title={project.cwd || project.name}
              onClick={() => onSelectTab(project.projectId)}
            >
              <span className="cc-tab-label">{project.name}</span>
            </button>
            <button
              type="button"
              className="cc-tab-close"
              aria-label={`关闭标签 ${project.name}`}
              title="只关闭标签；项目、任务与席位租约保持不变"
              data-concerto-action="close-project-tab"
              onClick={(event) => { event.stopPropagation(); onCloseTab?.(project.projectId) }}
            >
              ×
            </button>
          </span>
        ))}
        <button type="button" className="cc-tab-add" data-concerto-action="create-project" onClick={onCreate}>
          + 新项目
        </button>
      </nav>
      <div className="cc-topbar-actions">
        {activeTab !== 'hub' && typeof onEndProject === 'function' ? (
          <button
            type="button"
            className="cc-icon-btn cc-danger-text"
            data-concerto-action="end-project"
            title="结束当前项目：停止运行中的任务、释放席位租约并删除项目记录"
            onClick={() => onEndProject(activeTab)}
          >
            结束项目
          </button>
        ) : null}
        <button
          type="button"
          className="cc-icon-btn"
          data-concerto-action="open-global-center"
          title="全局中心：Skill 分类库 / MCP 网关 / 一键聚合（Ctrl+K）"
          onClick={onOpenCenter}
        >
          全局中心
        </button>
        <button
          type="button"
          className="cc-switch"
          aria-pressed={automationPaused}
          data-concerto-automation-toggle="true"
          title={automationPaused ? '暂停中：自动唤醒与调度被熔断' : '自动唤醒运行中，点击可一键暂停'}
          onClick={onToggleAutomation}
        >
          <span className="cc-switch-dot" aria-hidden="true" />
          {automationPaused ? '已暂停' : '自动唤醒'}
        </button>
        <button
          type="button"
          className="cc-icon-btn"
          data-concerto-theme-toggle="true"
          aria-label={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
          onClick={onToggleTheme}
        >
          {theme === 'dark' ? '暗色' : '亮色'}
        </button>
      </div>
    </header>
  )
}
