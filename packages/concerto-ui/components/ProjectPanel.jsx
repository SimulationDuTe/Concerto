import React from 'react'
import { ConcertoTeamView } from './TeamHome.js'
import { projectTodoItems } from '../project_projection.js'

/**
 * 同一工作区内的项目面板：复用 TeamHome 的概览、执行地图、任务、成果与设置。
 * 宽窗是聊天旁的常规区域；窄窗用原生 modal dialog 抽屉，Esc、焦点 containment
 * 与关闭后的焦点归还交给浏览器，不手写第二套焦点陷阱。
 */
export default function ProjectPanel({
  project,
  sessionId,
  sessionInfo = null,
  requestKey = 0,
  wide = false,
  onClose,
}) {
  const dialogRef = React.useRef(null)
  const suppressCloseRef = React.useRef(false)
  const openerRef = React.useRef(null)
  const titleId = React.useId()
  const snapshot = sessionInfo?.info?.snapshot ?? null
  const todos = React.useMemo(() => projectTodoItems(snapshot), [snapshot])
  const externalCount = todos.filter((item) => item.external).length
  const projectId = project?.projectId || ''

  React.useEffect(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && !dialogRef.current?.contains(active)) {
      openerRef.current = active
    }
  }, [])

  React.useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || typeof dialog.showModal !== 'function') return
    const wantModal = !wide
    if (dialog.open && dialog.matches(':modal') === wantModal) return
    if (dialog.open) {
      suppressCloseRef.current = true
      try { dialog.close() } catch { /* ignore */ }
      suppressCloseRef.current = false
    }
    try {
      if (wantModal) dialog.showModal()
      else dialog.show()
    } catch { /* 浏览器调试壳在极端时序下可能尚未连接，保持面板内容可见 */ }
    if (!wantModal) {
      requestAnimationFrame(() => {
        dialog.querySelector('[data-concerto-project-panel-close]')?.focus()
      })
    }
  }, [wide])

  const finishClose = () => {
    onClose?.()
    const opener = openerRef.current
    if (!opener?.isConnected) return
    requestAnimationFrame(() => {
      if (opener.isConnected) opener.focus()
    })
  }

  const requestClose = () => {
    const dialog = dialogRef.current
    if (dialog?.open) {
      dialog.close()
      // 宽窗不是 modal，close 事件不参与状态同步，显式通知外层并归还焦点。
      if (wide) finishClose()
      return
    }
    finishClose()
  }

  const handleCloseEvent = () => {
    if (suppressCloseRef.current) return
    // 切换项目会让面板随工作区卸载；此时浏览器也会派发 close，不能把它记成“用户关闭”。
    if (!dialogRef.current?.isConnected) return
    finishClose()
  }

  return (
    <dialog
      ref={dialogRef}
      className="cc-project-panel"
      data-concerto-project-panel={projectId}
      data-mode={wide ? 'split' : 'drawer'}
      aria-labelledby={titleId}
      closedby={wide ? undefined : 'any'}
      onClose={wide ? undefined : handleCloseEvent}
      onKeyDown={(event) => {
        if (!wide || event.key !== 'Escape') return
        event.stopPropagation()
        requestClose()
      }}
    >
      <header className="cc-project-panel-head" data-concerto-keep-focus="true">
        <div className="cc-project-panel-title">
          <span className="cc-project-panel-kicker">项目</span>
          <h2 id={titleId}>{project?.name || projectId}</h2>
        </div>
        <div className="cc-project-panel-meta">
          <span data-concerto-project-panel-todo-count={todos.length}>{todos.length} 项待办</span>
          {externalCount > 0 ? (
            <span data-concerto-project-panel-external={externalCount}>外部来源 {externalCount}</span>
          ) : null}
          <span className="cc-project-panel-scope">概览 · 执行地图 · 任务 · 成果 · 设置</span>
        </div>
        <button
          type="button"
          className="cc-ghost-btn cc-project-panel-close"
          data-concerto-project-panel-close="true"
          onClick={requestClose}
        >
          关闭
        </button>
      </header>
      <div className="cc-project-panel-body">
        <ConcertoTeamView
          key={`${sessionId}:${requestKey}`}
          sessionId={sessionId}
          sessionInfo={sessionInfo}
          embedded
          openView={(next) => {
            if (next === 'chat') onClose?.()
          }}
        />
      </div>
    </dialog>
  )
}
