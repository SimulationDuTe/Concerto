import React from 'react'
import { AgentGlyph, ROLE_AVATARS } from './AgentGlyph.jsx'
import { saveConversationRole, setDefaultConversationRole } from '../desktop.js'

const emptyRole = { name: '', agentId: '', avatar: '', model: '', duties: '' }

export default function ConversationRoles({ agents, roles, options, defaultRoleId = '', onSaved, onClose }) {
  const [editing, setEditing] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const available = agents.filter((agent) => agent.connectorReady)
  const setField = (name, value) => setEditing((role) => ({ ...role, [name]: value }))

  const save = async (action) => {
    setBusy(true)
    setError('')
    try {
      const result = await action()
      if (!result?.ok) throw new Error(result?.detail || '无法保存角色设置')
      await onSaved()
      setEditing(null)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="cc-project-setup cc-roles" aria-label="角色设置">
      <h1>角色设置</h1>
      <label className="cc-project-field">
        全局默认接话角色
        <select value={defaultRoleId} disabled={busy} onChange={(event) => {
          const id = event.target.value
          save(() => setDefaultConversationRole(id))
        }}>
          <option value="">自动选择</option>
          {options.filter((role) => role.capabilities?.canLead && role.connectorReady).map((role) => (
            <option value={role.id} key={role.id}>{role.name}</option>
          ))}
        </select>
      </label>
      <ul className="cc-role-list">
        {roles.map((role) => (
          <li key={role.id}>
            <button type="button" className="cc-role-row" onClick={() => { setEditing(role); setError('') }} disabled={busy}>
              <AgentGlyph agentId={role.id} avatar={role.avatar} connector={role.connectorId} size={34} />
              <span><strong>{role.name}</strong><small>{agents.find((agent) => agent.id === role.agentId)?.name ?? role.agentId}{role.model && ` · ${role.model}`}</small></span>
            </button>
          </li>
        ))}
      </ul>
      {editing ? (
        <form className="cc-role-form" onSubmit={(event) => {
          event.preventDefault()
          save(() => saveConversationRole(editing))
        }}>
          <h2>{editing.id ? '编辑角色' : '新建角色'}</h2>
          <label className="cc-project-field">名称 <input required maxLength={60} value={editing.name} onChange={(event) => setField('name', event.target.value)} /></label>
          <label className="cc-project-field">
            使用的 Agent
            <select required value={editing.agentId} onChange={(event) => setField('agentId', event.target.value)}>
              <option value="" disabled>选择已接入的 Agent</option>
              {available.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              {editing.agentId && !available.some((agent) => agent.id === editing.agentId) && <option value={editing.agentId}>{editing.agentId}（未连接）</option>}
            </select>
          </label>
          <label className="cc-project-field">
            头像
            <select value={editing.avatar} onChange={(event) => setField('avatar', event.target.value)}>
              <option value="">自动配色</option>
              {Object.entries(ROLE_AVATARS).map(([id, item]) => <option key={id} value={id}>{item.name}</option>)}
            </select>
          </label>
          <label className="cc-project-field">模型 <input maxLength={160} value={editing.model} placeholder="留空使用 Agent 默认模型" onChange={(event) => setField('model', event.target.value)} /></label>
          <label className="cc-project-field">职责 <textarea rows={3} maxLength={3000} value={editing.duties} onChange={(event) => setField('duties', event.target.value)} /></label>
          <div className="cc-project-setup-actions">
            <button type="submit" className="cc-primary-btn" disabled={busy}>保存角色</button>
            <button type="button" className="cc-icon-btn" disabled={busy} onClick={() => setEditing(null)}>取消</button>
          </div>
        </form>
      ) : <button type="button" className="cc-primary-btn" disabled={busy} onClick={() => { setEditing(emptyRole); setError('') }}>新建角色</button>}
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
      <button type="button" className="cc-icon-btn" disabled={busy} onClick={onClose}>返回工作区</button>
    </section>
  )
}
