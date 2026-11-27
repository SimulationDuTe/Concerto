import React from 'react'
import { h, request } from '../api.js'
import { InspectorDialog } from './TaskInspectorDialog.js'
import { downloadTextFile } from './renderers/exportUtils.js'

export function TeamMemoryDialog({ sessionId, disabled = false, onClose, onChanged }) {
  const [tab, setTab] = React.useState('skills')
  const [loading, setLoading] = React.useState(true)
  const [data, setData] = React.useState({ projectId: '', skills: [], experiences: [] })
  const [err, setErr] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [editingSkill, setEditingSkill] = React.useState(null)
  const [editingExp, setEditingExp] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const fileInputRef = React.useRef(null)

  const load = React.useCallback(async () => {
    setLoading(true)
    setErr('')
    try {
      const res = await request(`/memory?sessionId=${encodeURIComponent(sessionId)}`)
      setData({
        projectId: res.projectId || '',
        skills: Array.isArray(res.skills) ? res.skills : [],
        experiences: Array.isArray(res.experiences) ? res.experiences : [],
      })
    } catch (error) {
      setErr(error?.message || '读取团队记忆失败')
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  React.useEffect(() => { load() }, [load])

  async function saveSkill(e) {
    e.preventDefault()
    if (!editingSkill?.title?.trim() || !editingSkill?.body?.trim()) return
    setSaving(true)
    setErr('')
    try {
      await request('/memory/skill', {
        method: 'POST',
        body: JSON.stringify({ sessionId, ...editingSkill }),
      })
      setEditingSkill(null)
      setNotice('已保存项目规范')
      await load()
      onChanged?.()
    } catch (error) {
      setErr(error?.message || '保存规范失败')
    } finally {
      setSaving(false)
    }
  }

  async function removeSkill(skillId) {
    setSaving(true)
    setErr('')
    try {
      await request('/memory/skill/delete', {
        method: 'POST',
        body: JSON.stringify({ sessionId, skillId }),
      })
      setNotice('已删除规范')
      await load()
      onChanged?.()
    } catch (error) {
      setErr(error?.message || '删除规范失败')
    } finally {
      setSaving(false)
    }
  }

  async function saveExp(e) {
    e.preventDefault()
    if (!editingExp?.summary?.trim()) return
    setSaving(true)
    setErr('')
    try {
      await request('/memory/experience', {
        method: 'POST',
        body: JSON.stringify({ sessionId, ...editingExp }),
      })
      setEditingExp(null)
      setNotice('已保存踩坑经验')
      await load()
      onChanged?.()
    } catch (error) {
      setErr(error?.message || '保存经验失败')
    } finally {
      setSaving(false)
    }
  }

  async function removeExp(id) {
    setSaving(true)
    setErr('')
    try {
      await request('/memory/experience/delete', {
        method: 'POST',
        body: JSON.stringify({ sessionId, id }),
      })
      setNotice('已移除经验记录')
      await load()
      onChanged?.()
    } catch (error) {
      setErr(error?.message || '移除经验失败')
    } finally {
      setSaving(false)
    }
  }

  function exportMemoryJson() {
    const payload = {
      format: 'concerto-team-memory/v1',
      exportedAt: new Date().toISOString(),
      projectId: data.projectId,
      skills: data.skills,
      experiences: data.experiences,
    }
    const slug = String(data.projectId || 'project').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40)
    downloadTextFile(`concerto-memory-${slug}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8')
    setNotice('已导出团队记忆包，可在新项目中点击「导入」直接复用')
  }

  async function onImportFile(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setSaving(true)
    setErr('')
    try {
      const parsed = JSON.parse(await file.text())
      const res = await request('/memory/import', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          skills: Array.isArray(parsed?.skills) ? parsed.skills : [],
          experiences: Array.isArray(parsed?.experiences) ? parsed.experiences : [],
        }),
      })
      setNotice(`已导入 ${res.importedSkills ?? 0} 条项目规范、${res.importedExperiences ?? 0} 条踩坑经验`)
      await load()
      onChanged?.()
    } catch (error) {
      setErr(error?.message || '导入失败：请确认是有效的 Concerto 团队记忆 JSON 文件')
    } finally {
      setSaving(false)
    }
  }

  return h(InspectorDialog, { title: '🧠 团队记忆与经验库', onClose },
    h('div', { className: 'concerto-drawer-body', style: { display: 'flex', flexDirection: 'column', gap: 10 }, 'data-concerto-team-memory': 'true' },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('div', { style: { display: 'flex', gap: 6 } },
          h('button', {
            type: 'button',
            className: tab === 'skills' ? 'concerto-btn concerto-btn--primary' : 'concerto-btn',
            onClick: () => setTab('skills'),
          }, `项目规范 / Skill (${data.skills.length})`),
          h('button', {
            type: 'button',
            className: tab === 'experiences' ? 'concerto-btn concerto-btn--primary' : 'concerto-btn',
            onClick: () => setTab('experiences'),
          }, `踩坑经验 (${data.experiences.length})`)),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h('button', { type: 'button', className: 'concerto-btn', disabled: loading || (data.skills.length === 0 && data.experiences.length === 0), onClick: exportMemoryJson }, '⬇ 导出带到新项目'),
          h('button', { type: 'button', className: 'concerto-btn', disabled: disabled || saving, onClick: () => fileInputRef.current?.click() }, '⬆ 导入记忆'),
          h('input', { ref: fileInputRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: onImportFile }))),
      err && h('p', { role: 'alert', className: 'concerto-field-error' }, err),
      notice && h('p', { role: 'status', className: 'concerto-quiet' }, notice),
      loading && h('p', { className: 'concerto-quiet' }, '正在读取团队记忆…'),

      !loading && tab === 'skills' && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        !editingSkill && h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'concerto-btn',
            disabled: disabled || saving,
            onClick: () => setEditingSkill({ id: '', title: '', whenToUse: '', body: '' }),
          }, '+ 新增项目规范')),
        editingSkill && h('form', { onSubmit: saveSkill, className: 'concerto-acc-box', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, editingSkill.id ? `编辑规范：${editingSkill.id}` : '新增项目规范 / Skill'),
          h('input', { className: 'concerto-input', placeholder: '规范标题（例如：API 错误码与鉴权约定）', value: editingSkill.title, onChange: (e) => setEditingSkill({ ...editingSkill, title: e.target.value }) }),
          h('input', { className: 'concerto-input', placeholder: '适用场景（可选，例如：新增或修改路由时）', value: editingSkill.whenToUse, onChange: (e) => setEditingSkill({ ...editingSkill, whenToUse: e.target.value }) }),
          h('textarea', { className: 'concerto-input', rows: 4, placeholder: '具体规范内容（将自动在后续任务派发时注入给团队成员）…', value: editingSkill.body, onChange: (e) => setEditingSkill({ ...editingSkill, body: e.target.value }) }),
          h('div', { style: { display: 'flex', gap: 6 } },
            h('button', { type: 'submit', className: 'concerto-btn concerto-btn--primary', disabled: saving || !editingSkill.title.trim() || !editingSkill.body.trim() }, saving ? '保存中…' : '保存规范'),
            h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: () => setEditingSkill(null) }, '取消'))),
        data.skills.length === 0 && !editingSkill
          ? h('p', { className: 'concerto-quiet' }, '暂无项目规范。团队结项沉淀的 Skill 或你手动添加的规范都会展示在这里。')
          : data.skills.map((sk) => h('div', { key: sk.id, className: 'concerto-acc-box', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, sk.title, ' ', h('span', { className: 'concerto-tag' }, `v${sk.version}`)),
                h('div', { style: { display: 'flex', gap: 4 } },
                  h('button', { type: 'button', className: 'concerto-link', disabled: disabled || saving, onClick: () => setEditingSkill({ id: sk.id, title: sk.title, whenToUse: sk.whenToUse || '', body: sk.body || '' }) }, '编辑'),
                  h('button', { type: 'button', className: 'concerto-link', disabled: disabled || saving, onClick: () => removeSkill(sk.id) }, '删除'))),
              sk.whenToUse && h('div', { style: { fontSize: 'var(--cc-fs-caption)', color: 'var(--cc-text-muted)' } }, `适用：${sk.whenToUse}`),
              h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 'var(--cc-fs-caption)', color: 'var(--cc-text-secondary)' } }, sk.body)))),

      !loading && tab === 'experiences' && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        !editingExp && h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'concerto-btn',
            disabled: disabled || saving,
            onClick: () => setEditingExp({ id: '', kind: 'lesson', summary: '', detail: '' }),
          }, '+ 记录踩坑经验')),
        editingExp && h('form', { onSubmit: saveExp, className: 'concerto-acc-box', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, editingExp.id ? '编辑踩坑经验' : '新增踩坑经验'),
          h('input', { className: 'concerto-input', placeholder: '一句话结论（例如：PowerShell 5.1 不支持 &&，需用 ; 连接）', value: editingExp.summary, onChange: (e) => setEditingExp({ ...editingExp, summary: e.target.value }) }),
          h('textarea', { className: 'concerto-input', rows: 3, placeholder: '补充背景或验证证据（可选）…', value: editingExp.detail, onChange: (e) => setEditingExp({ ...editingExp, detail: e.target.value }) }),
          h('div', { style: { display: 'flex', gap: 6 } },
            h('button', { type: 'submit', className: 'concerto-btn concerto-btn--primary', disabled: saving || !editingExp.summary.trim() }, saving ? '保存中…' : '保存经验'),
            h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: () => setEditingExp(null) }, '取消'))),
        data.experiences.length === 0 && !editingExp
          ? h('p', { className: 'concerto-quiet' }, '暂无踩坑经验记录。执行过程中验证过的经验或手动记录都会集中在此。')
          : data.experiences.map((exp) => h('div', { key: exp.id, className: 'concerto-acc-box', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, exp.verified ? '✅ ' : '📝 ', exp.summary),
                h('div', { style: { display: 'flex', gap: 4 } },
                  h('button', { type: 'button', className: 'concerto-link', disabled: disabled || saving, onClick: () => setEditingExp({ id: exp.id, kind: exp.kind || 'lesson', summary: exp.summary, detail: exp.detail || '' }) }, '编辑'),
                  h('button', { type: 'button', className: 'concerto-link', disabled: disabled || saving, onClick: () => removeExp(exp.id) }, '删除'))),
              exp.detail && h('div', { style: { fontSize: 'var(--cc-fs-caption)', color: 'var(--cc-text-secondary)', whiteSpace: 'pre-wrap' } }, exp.detail))))))
}
