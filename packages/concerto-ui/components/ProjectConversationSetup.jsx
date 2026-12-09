import React from 'react'
import { hasNativeBridge, pickDirectory } from '../desktop.js'

export function ProjectSetup({ busy, error, onSubmit, onCancel }) {
  const [name, setName] = React.useState('')
  const [cwd, setCwd] = React.useState('')
  const [context, setContext] = React.useState('')

  async function chooseDirectory() {
    const picked = await pickDirectory()
    if (picked) setCwd(picked)
  }

  return (
    <form className="cc-project-setup" onSubmit={(event) => {
      event.preventDefault()
      onSubmit({ name, cwd, context })
    }}>
      <h1>新建项目</h1>
      <label className="cc-project-field">
        项目名称
        <input required autoFocus value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <div className="cc-project-directory">
        <label className="cc-project-field">
          本地目录
          <input required value={cwd} onChange={(event) => setCwd(event.target.value)} />
        </label>
        {hasNativeBridge() && <button type="button" className="cc-icon-btn" onClick={chooseDirectory}>选取目录</button>}
      </div>
      <label className="cc-project-field">
        项目上下文 <small>可选</small>
        <textarea rows={4} value={context} onChange={(event) => setContext(event.target.value)} />
      </label>
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
      <div className="cc-project-setup-actions">
        <button type="submit" className="cc-primary-btn" disabled={busy}>创建项目</button>
        <button type="button" className="cc-icon-btn" disabled={busy} onClick={onCancel}>取消</button>
      </div>
    </form>
  )
}

export function ConversationSetup({ project, agents, busy, error, onSubmit, onCancel }) {
  const [agentId, setAgentId] = React.useState('')
  const [title, setTitle] = React.useState('')
  const availableAgents = agents.filter((agent) => agent.unifiedSession === true)

  return (
    <form className="cc-project-setup" onSubmit={(event) => {
      event.preventDefault()
      onSubmit({ agentId, title })
    }}>
      <h1>新建对话</h1>
      <p className="cc-project-setup-directory">{project.name}</p>
      <label className="cc-project-field">
        Agent
        <select autoFocus required value={agentId} onChange={(event) => setAgentId(event.target.value)}>
          <option value="">选择 Agent</option>
          {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </label>
      <label className="cc-project-field">
        对话标题 <small>可选</small>
        <input value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
      <div className="cc-project-setup-actions">
        <button type="submit" className="cc-primary-btn" disabled={busy || !agentId}>开始对话</button>
        <button type="button" className="cc-icon-btn" disabled={busy} onClick={onCancel}>取消</button>
      </div>
    </form>
  )
}
