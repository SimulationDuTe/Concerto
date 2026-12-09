import React from 'react'
import {
  createExternalCommander, fetchExternalCommanderConfig, fetchExternalCommanders,
  fetchGlobalMcp, fetchGlobalSkills, revokeExternalCommander,
} from '../desktop.js'

function ExternalAgentAccess({ project }) {
  const [grants, setGrants] = React.useState(null)
  const [name, setName] = React.useState('')
  const [config, setConfig] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const id = project.projectId

  async function edit(action) {
    setError('')
    setBusy(true)
    try {
      await action()
      setGrants((await fetchExternalCommanders(id)).grants)
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details onToggle={(event) => {
      if (event.currentTarget.open && !grants && !busy) void edit(() => {})
    }}>
      <summary>外部 Agent 项目授权</summary>
      {project.roster?.commander ? (
        <>
          <p className="cc-project-setup-directory">允许 Muse 等外部客户端查看本项目、委派任务并读取交付成果。</p>
          <label className="cc-project-field">
            客户端名称
            <input value={name} maxLength={64} placeholder="例如 Muse" onChange={(event) => setName(event.target.value)} />
          </label>
          <button type="button" className="cc-ghost-btn" disabled={busy || !name.trim()} onClick={() => edit(async () => {
            const out = await createExternalCommander(id, name.trim())
            setConfig({ grantId: out.grant.grantId, value: out.config })
            setName('')
          })}>创建项目授权</button>
        </>
      ) : <p>项目开始协作后，可以给外部 Agent 单独授权。</p>}
      {(grants ?? []).filter((grant) => grant.status === 'active').map((grant) => (
        <div className="cc-delegation-actions" key={grant.grantId}>
          <span>{grant.displayName}</span>
          <button type="button" className="cc-ghost-btn" disabled={busy} onClick={() => edit(async () => {
            const out = await fetchExternalCommanderConfig(id, grant.grantId)
            setConfig({ grantId: grant.grantId, value: out.config })
          })}>查看连接配置</button>
          <button type="button" className="cc-ghost-btn" disabled={busy} onClick={() => edit(async () => {
            await revokeExternalCommander(id, grant.grantId)
            setConfig((current) => current?.grantId === grant.grantId ? null : current)
          })}>撤销授权</button>
        </div>
      ))}
      {config && (
        <label className="cc-project-field">
          外部客户端连接配置
          <textarea rows={8} readOnly value={JSON.stringify(config.value, null, 2)} />
        </label>
      )}
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
    </details>
  )
}

function ResourceOptions({ title, resources, selected, onChange }) {
  return (
    <fieldset className="cc-project-resource-options">
      <legend>{title}</legend>
      {resources.length === 0 ? <p className="cc-project-setup-directory">全局中心暂无可选资源。</p> : (
        resources.map((resource) => (
          <label className="cc-project-resource" key={resource.id}>
            <input type="checkbox" checked={selected.includes(resource.id)} onChange={(event) => {
              onChange(event.target.checked
                ? [...selected, resource.id]
                : selected.filter((id) => id !== resource.id))
            }} />
            <span>{resource.name || resource.id}</span>
            {resource.enabled === false && <small>全局已停用</small>}
          </label>
        ))
      )}
    </fieldset>
  )
}

function ProjectSettingsForm({ project, roleOptions = [], skills, servers, busy, error, onSubmit, onCancel }) {
  const [defaultRoleId, setDefaultRoleId] = React.useState(project.defaultRoleId || '')
  const [context, setContext] = React.useState(project.context || '')
  const [skillIds, setSkillIds] = React.useState(() => {
    if (project.mounts.skillIds !== null) {
      return skills.filter((skill) => project.mounts.skillIds.includes(skill.id)).map((skill) => skill.id)
    }
    const categories = new Set(Object.values(project.mounts.skillCategories ?? {}).flat())
    return skills.filter((skill) => categories.has(skill.category)).map((skill) => skill.id)
  })
  const [allowedServers, setAllowedServers] = React.useState(() => servers
    .filter((server) => project.mounts.allowedServers?.includes(server.id) ?? (server.enabled !== false))
    .map((server) => server.id))

  return (
    <form className="cc-project-setup cc-project-settings" onSubmit={(event) => {
      event.preventDefault()
      onSubmit({ context, skillIds, allowedServers, defaultRoleId })
    }}>
      <h1>项目设置</h1>
      <p className="cc-project-setup-directory">{project.name} · {project.cwd}</p>
      <label className="cc-project-field">
        共享上下文
        <textarea rows={5} value={context} onChange={(event) => setContext(event.target.value)} />
        <small>保存项目约定和已确认的决策，项目对话可以按需读取。</small>
      </label>
      <label className="cc-project-field">
        默认接话角色
        <select value={defaultRoleId} onChange={(event) => setDefaultRoleId(event.target.value)}>
          <option value="">继承默认设置</option>
          {roleOptions.filter((role) => role.capabilities?.canLead && role.connectorReady).map((role) => (
            <option value={role.id} key={role.id}>{role.name}</option>
          ))}
        </select>
      </label>
      <ResourceOptions title="Skill" resources={skills} selected={skillIds} onChange={setSkillIds} />
      <ResourceOptions title="MCP" resources={servers} selected={allowedServers} onChange={setAllowedServers} />
      <ExternalAgentAccess project={project} />
      {error && <p className="cc-inline-error" role="alert">{error}</p>}
      <div className="cc-project-setup-actions">
        <button type="submit" className="cc-primary-btn" disabled={busy}>保存设置</button>
        <button type="button" className="cc-icon-btn" disabled={busy} onClick={onCancel}>返回对话</button>
      </div>
    </form>
  )
}

export default function ProjectSettings(props) {
  const [resources, setResources] = React.useState(null)
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    let closed = false
    Promise.all([fetchGlobalSkills(), fetchGlobalMcp()]).then(([skills, mcp]) => {
      if (!skills?.ok || !mcp?.ok) throw new Error(skills?.detail || mcp?.detail || '读取全局资源失败')
      if (!closed) setResources({ skills: skills.skills, servers: mcp.servers })
    }).catch((reason) => {
      if (!closed) setError(reason.message)
    })
    return () => { closed = true }
  }, [])

  return resources ? <ProjectSettingsForm {...props} {...resources} /> : (
    <div className="cc-project-setup">
      <h1>项目设置</h1>
      {error
        ? <p className="cc-inline-error" role="alert">{error}</p>
        : <p className="cc-project-setup-directory">正在读取全局 Skill 和 MCP…</p>}
      <button type="button" className="cc-icon-btn" onClick={props.onCancel}>返回对话</button>
    </div>
  )
}
