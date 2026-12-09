import React from 'react'
import { AgentGlyph } from './AgentGlyph.jsx'

/**
 * 桌面全局操作。项目和对话由左侧栏导航。
 */
export default function TopProjectBar({
  activeTab,
  onEndProject,
  automationPaused,
  onToggleAutomation,
  onOpenCenter,
  theme,
  onToggleTheme,
}) {
  return (
    <header className="cc-topbar" data-concerto-top-bar="true">
      <div className="cc-topbar-brand">
        <AgentGlyph agentId="concerto" roleKind="commander" size={22} />
        <span>Concerto</span>
      </div>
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
