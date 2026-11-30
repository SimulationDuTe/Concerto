/**
 * 全局中心（Phase 4）
 *
 * 三个页签：
 * 1. Skill 分类库：唯一真源 CRUD + 分类分布 + 按项目/席位映射预览；
 * 2. MCP 网关：唯一真源清单（脱敏）+ 上游运行态 + 收敛/回滚；
 * 3. 一键聚合：只读扫描（本地脱敏）→ 任一模型归类提案 → 确认后原子切换 → 一键回滚。
 *
 * 视觉一律使用 --cc-* 主题 Token，不写死颜色与字号。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  convergeGlobalMcp,
  deleteGlobalMcp,
  deleteGlobalSkill,
  fetchDesktopDiagnostics,
  fetchGlobalMcp,
  fetchGlobalSkills,
  harvestApply,
  harvestRollback,
  harvestScan,
  previewGlobalMcpConverge,
  rollbackGlobalMcp,
  saveGlobalSkill,
  syncGlobalSkills,
  upsertGlobalMcp,
} from '../desktop.js'

const TABS = [
  { id: 'skills', label: 'Skill 分类库' },
  { id: 'mcp', label: 'MCP 网关' },
  { id: 'harvest', label: '一键聚合' },
  { id: 'diagnostics', label: '本机体检' },
]

const card = {
  border: '1px solid var(--cc-border-subtle)',
  borderRadius: 'var(--cc-radius-card)',
  background: 'var(--cc-card-bg)',
  padding: 'var(--cc-space-4)',
  display: 'grid',
  gap: 'var(--cc-space-3)',
}

const rowBetween = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--cc-space-3)' }
const muted = { color: 'var(--cc-text-muted)', fontSize: 'var(--cc-fs-meta)' }
const tiny = { color: 'var(--cc-text-muted)', fontSize: 'var(--cc-fs-micro)' }

function Field({ label, children, hint = '' }) {
  return (
    <label style={{ display: 'grid', gap: 'var(--cc-space-1)' }}>
      <span style={tiny}>{label}</span>
      {children}
      {hint ? <span style={tiny}>{hint}</span> : null}
    </label>
  )
}

function Badge({ children, tone = 'neutral' }) {
  const tones = {
    neutral: { color: 'var(--cc-text-muted)', background: 'var(--cc-card-nested-bg)' },
    ok: { color: 'var(--cc-state-done)', background: 'var(--cc-state-done-bg)' },
    warn: { color: 'var(--cc-state-attention)', background: 'var(--cc-state-attention-bg)' },
    danger: { color: 'var(--cc-state-blocked)', background: 'var(--cc-state-blocked-bg)' },
  }
  const palette = tones[tone] ?? tones.neutral
  return (
    <span style={{
      ...palette,
      borderRadius: 'var(--cc-radius-pill)',
      padding: '0 var(--cc-space-2)',
      fontSize: 'var(--cc-fs-micro)',
      lineHeight: 'normal',
    }}>
      {children}
    </span>
  )
}

export default function GlobalCenter({ agents = [], boot = null, initialTab = 'skills', onClose, onNotice = () => {} }) {
  const [tab, setTab] = useState(TABS.some((item) => item.id === initialTab) ? initialTab : 'skills')
  useEffect(() => {
    if (TABS.some((item) => item.id === initialTab)) setTab(initialTab)
  }, [initialTab])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // Skill 分类库
  const [skills, setSkills] = useState([])
  const [categories, setCategories] = useState([])
  const [categoryFilter, setCategoryFilter] = useState('')
  const [draft, setDraft] = useState({ id: '', name: '', category: 'domain-custom', summary: '', whenToUse: '', content: '' })

  // MCP 网关
  const [servers, setServers] = useState([])
  const [secrets, setSecrets] = useState(null)
  const [upstreams, setUpstreams] = useState([])
  const [mcpDraft, setMcpDraft] = useState({ id: '', command: '', args: '', env: '' })
  const [converge, setConverge] = useState(null)

  // 一键聚合
  const [scan, setScan] = useState(null)
  const [scanId, setScanId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [runner, setRunner] = useState('offline')
  const [proposalText, setProposalText] = useState('')
  const [applied, setApplied] = useState(null)

  // 本机体检（Phase 5）
  const [diag, setDiag] = useState(null)
  const [diagProbed, setDiagProbed] = useState(false)

  const flashError = (err) => setError(err instanceof Error ? err.message : String(err ?? '操作失败'))
  const run = async (fn) => {
    setBusy(true)
    setError('')
    try { return await fn() } catch (err) { flashError(err); return null } finally { setBusy(false) }
  }

  const loadSkills = useCallback(async () => {
    const out = await fetchGlobalSkills({ category: categoryFilter })
    if (!out?.ok) throw new Error(out?.detail || '读取 Skill 库失败')
    setSkills(out.skills ?? [])
    setCategories(out.categories ?? [])
  }, [categoryFilter])

  const loadMcp = useCallback(async () => {
    const out = await fetchGlobalMcp()
    if (!out?.ok) throw new Error(out?.detail || '读取 MCP 清单失败')
    setServers(out.servers ?? [])
    setSecrets(out.secrets ?? null)
    setUpstreams(out.upstreams ?? [])
  }, [])

  const loadDiagnostics = useCallback(async ({ probe = false, refresh = false } = {}) => {
    const out = await fetchDesktopDiagnostics({ probe, refresh })
    if (!out?.ok) throw new Error(out?.detail || '读取本机体检失败')
    setDiag(out.diagnostics ?? null)
    setDiagProbed(probe)
  }, [])

  useEffect(() => {
    run(loadSkills)
  }, [loadSkills])

  useEffect(() => {
    run(loadMcp)
  }, [loadMcp])

  useEffect(() => {
    if (tab === 'diagnostics' && !diag) run(() => loadDiagnostics({}))
  }, [tab, diag, loadDiagnostics])

  const categoryName = useMemo(() => {
    const map = new Map((categories.length ? categories : (boot?.desktop?.global?.categories ?? [])).map((item) => [item.id, item.name]))
    return (id) => map.get(id) ?? id
  }, [categories, boot])

  const submitSkill = async () => {
    const out = await run(() => saveGlobalSkill(draft))
    if (!out?.ok) return
    onNotice(`Skill「${out.skill?.name || draft.name}」已写入唯一真源`)
    setDraft({ id: '', name: '', category: 'domain-custom', summary: '', whenToUse: '', content: '' })
    await run(loadSkills)
  }

  const removeSkill = async (id) => {
    const out = await run(() => deleteGlobalSkill(id))
    if (!out?.ok) return
    onNotice(`已删除 Skill「${id}」`)
    await run(loadSkills)
  }

  const previewSync = async () => {
    const out = await run(() => syncGlobalSkills({ preview: true }))
    if (out?.ok) onNotice(`分类映射预览：新增 ${out.totals?.create ?? 0} / 修复 ${out.totals?.repair ?? 0} / 清理 ${out.totals?.remove ?? 0}`)
  }

  const applySync = async () => {
    const out = await run(() => syncGlobalSkills({}))
    if (out?.ok) onNotice(`分类 Junction 已同步：新增 ${out.totals?.create ?? 0} / 修复 ${out.totals?.repair ?? 0} / 清理 ${out.totals?.remove ?? 0}`)
  }

  const addServer = async () => {
    const env = {}
    for (const line of String(mcpDraft.env || '').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
      if (match) env[match[1]] = match[2]
    }
    const payload = {
      id: mcpDraft.id,
      transport: 'stdio',
      command: mcpDraft.command,
      args: String(mcpDraft.args || '').split(/\s+/).filter(Boolean),
      env,
    }
    const out = await run(() => upsertGlobalMcp(payload))
    if (!out?.ok) return
    onNotice(`上游「${out.server?.id}」已进入唯一真源（密钥已进 0600 密库）`)
    setMcpDraft({ id: '', command: '', args: '', env: '' })
    await run(loadMcp)
  }

  const removeServer = async (id) => {
    const out = await run(() => deleteGlobalMcp(id))
    if (!out?.ok) return
    onNotice(`已移除上游「${id}」，同步清理 ${out.purgedSecrets?.length ?? 0} 条密钥`)
    await run(loadMcp)
  }

  const previewConverge = async () => {
    const out = await run(() => previewGlobalMcpConverge({}))
    if (out?.ok) {
      setConverge(out)
      const migrated = (out.results ?? []).flatMap((item) => item.migrated ?? [])
      onNotice(`收敛预览：${out.results?.length ?? 0} 个桌面端，待迁移上游 ${migrated.length} 个`)
    }
  }

  const applyConverge = async () => {
    const out = await run(() => convergeGlobalMcp({}))
    if (out?.ok) {
      onNotice('已收敛为只连 concerto 唯一入口（原配置保留 .concerto.orig.bak）')
      setConverge(out)
      await run(loadMcp)
    }
  }

  const rollbackConverge = async () => {
    const ids = (converge?.results ?? []).map((item) => item.agentId).filter(Boolean)
    if (ids.length === 0) { onNotice('请先预览或收敛，再执行回滚'); return }
    const out = await run(() => rollbackGlobalMcp({ agentIds: ids }))
    if (out?.ok) onNotice('已用 .concerto.orig.bak 还原各端 MCP 配置')
  }

  const doScan = async () => {
    const out = await run(() => harvestScan({}))
    if (!out?.ok) return
    setScan(out.scan)
    setScanId(out.scanId)
    setPrompt(out.prompt ?? '')
    setProposalText('')
    setApplied(null)
    onNotice(`扫描完成：${out.scan?.stats?.skills ?? 0} 个 Skill / ${out.scan?.stats?.mcpServers ?? 0} 个上游（${out.secrets?.count ?? 0} 处密钥已本地脱敏）`)
  }

  const doApply = async () => {
    if (!scanId) { onNotice('请先扫描'); return }
    let proposal = null
    if (runner !== 'offline') {
      if (!proposalText.trim()) { setError('请粘贴所选模型输出的 JSON 提案'); return }
      try { proposal = JSON.parse(proposalText.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch { setError('提案不是合法 JSON'); return }
    }
    const out = await run(() => harvestApply({ scanId, confirmed: true, proposal }))
    if (!out?.ok) return
    setApplied(out)
    onNotice(`一键聚合已落盘：${out.summary?.skills?.length ?? 0} 个 Skill / ${out.summary?.mcpServers?.length ?? 0} 个上游`)
    await run(loadSkills)
    await run(loadMcp)
  }

  const doRollback = async () => {
    if (!applied?.rollbackToken) return
    const out = await run(() => harvestRollback(applied.rollbackToken))
    if (!out?.ok) return
    setApplied(null)
    onNotice('已回滚本次一键聚合（唯一真源恢复到落盘前）')
    await run(loadSkills)
    await run(loadMcp)
  }

  const candidateAgents = agents.filter((agent) => agent.capabilities?.mcp === true || (agent.skillTargets ?? []).length > 0)

  return (
    <section className="cc-canvas-scroll" data-cc-global-center={tab} style={{ padding: 'var(--cc-space-5)', overflow: 'auto' }}>
      <header style={rowBetween}>
        <div style={{ display: 'grid', gap: 'var(--cc-space-1)' }}>
          <h2 style={{ margin: 0, fontSize: 'var(--cc-fs-display)', color: 'var(--cc-text-primary)' }}>全局中心</h2>
          <p style={{ ...muted, margin: 0 }}>
            Skill 与 MCP 的唯一真源 · 分类子目录映射 · 任一模型一键聚合
            {boot?.desktop?.global?.stateDir ? ` · ${boot.desktop.global.stateDir}` : ''}
          </p>
        </div>
        <button type="button" className="cc-ghost-btn" onClick={onClose}>返回工作台</button>
      </header>

      <nav style={{ display: 'flex', gap: 'var(--cc-space-2)', margin: 'var(--cc-space-4) 0' }} role="tablist">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'cc-primary-btn' : 'cc-ghost-btn'}
            data-cc-global-tab={item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
        {busy ? <span style={tiny}>处理中…</span> : null}
      </nav>

      {error ? <p style={{ ...tiny, color: 'var(--cc-state-blocked)' }} role="alert">{error}</p> : null}

      {tab === 'skills' ? (
        <div style={{ display: 'grid', gap: 'var(--cc-space-4)' }}>
          <div style={{ ...card }}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>分类库（{skills.length}）</strong>
              <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                <button type="button" className="cc-ghost-btn" onClick={() => setCategoryFilter('')}>全部</button>
                {(categories.length ? categories : (boot?.desktop?.global?.categories ?? [])).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={categoryFilter === item.id ? 'cc-primary-btn' : 'cc-ghost-btn'}
                    onClick={() => setCategoryFilter(categoryFilter === item.id ? '' : item.id)}
                  >
                    {item.name}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }}>
              {skills.length === 0 ? <p style={muted}>还没有 Skill。可在下方新建，或到「一键聚合」把各端已有 Skill 采进唯一真源。</p> : null}
              {skills.map((skill) => (
                <div key={skill.id} style={{ ...rowBetween, borderBottom: '1px solid var(--cc-border-subtle)', paddingBottom: 'var(--cc-space-2)' }}>
                  <div style={{ display: 'grid', gap: 'var(--cc-space-1)', minWidth: 0 }}>
                    <strong style={{ fontSize: 'var(--cc-fs-body)' }}>{skill.name}</strong>
                    <span style={tiny}>{skill.id} · {categoryName(skill.category)} · 参考 {skill.referenceCount} 个</span>
                    {skill.summary ? <span style={muted}>{skill.summary}</span> : null}
                  </div>
                  <button type="button" className="cc-ghost-btn" onClick={() => removeSkill(skill.id)}>删除</button>
                </div>
              ))}
            </div>
            <div style={rowBetween}>
              <span style={tiny}>各端只看得见分配给它的分类：Junction 精准指向唯一真源，不复制第二份。</span>
              <div style={{ display: 'flex', gap: 'var(--cc-space-2)' }}>
                <button type="button" className="cc-ghost-btn" onClick={previewSync}>预览映射</button>
                <button type="button" className="cc-primary-btn" onClick={applySync}>同步映射</button>
              </div>
            </div>
          </div>

          <div style={card}>
            <strong style={{ fontSize: 'var(--cc-fs-title)' }}>新建 / 覆盖 Skill</strong>
            <div style={{ display: 'grid', gap: 'var(--cc-space-3)', gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))' }}>
              <Field label="id（小写字母/数字/-）">
                <input className="cc-input" value={draft.id} onChange={(event) => setDraft({ ...draft, id: event.target.value })} />
              </Field>
              <Field label="名称">
                <input className="cc-input" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
              </Field>
              <Field label="分类">
                <select className="cc-input" value={draft.category} onChange={(event) => setDraft({ ...draft, category: event.target.value })}>
                  {(categories.length ? categories : (boot?.desktop?.global?.categories ?? [])).map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="一句话摘要">
                <input className="cc-input" value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} />
              </Field>
            </div>
            <Field label="何时使用">
              <input className="cc-input" value={draft.whenToUse} onChange={(event) => setDraft({ ...draft, whenToUse: event.target.value })} />
            </Field>
            <Field label="SKILL.md 正文" hint="留空则自动生成标准 frontmatter 骨架">
              <textarea className="cc-input" rows={6} value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} />
            </Field>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="cc-primary-btn" onClick={submitSkill}>写入唯一真源</button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'mcp' ? (
        <div style={{ display: 'grid', gap: 'var(--cc-space-4)' }}>
          <div style={card}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>唯一真源清单（{servers.length}）</strong>
              <span style={tiny}>
                密库 {secrets?.count ?? 0} 条 · mode {typeof secrets?.mode === 'number' ? `0${secrets.mode.toString(8)}` : '—'}
              </span>
            </div>
            {servers.length === 0 ? <p style={muted}>还没有上游 MCP。可在下方新增，或到「一键聚合」把各端已有配置迁进唯一真源。</p> : null}
            <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }}>
              {servers.map((server) => {
                const runtime = upstreams.find((item) => item.id === server.id) ?? null
                return (
                  <div key={server.id} style={{ ...rowBetween, borderBottom: '1px solid var(--cc-border-subtle)', paddingBottom: 'var(--cc-space-2)' }}>
                    <div style={{ display: 'grid', gap: 'var(--cc-space-1)', minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 'var(--cc-fs-body)' }}>{server.name}</strong>
                        <Badge>{server.transport}</Badge>
                        {runtime?.selfReferential ? <Badge tone="warn">指向自身·已拒绝</Badge> : null}
                        {runtime?.state === 'running' ? <Badge tone="ok">运行中</Badge> : <Badge>按需启动</Badge>}
                        {server.secretRefs?.length ? <Badge tone="neutral">密钥 {server.secretRefs.length}</Badge> : null}
                      </div>
                      <span style={tiny}>{server.id} · {server.command || server.url || '—'}</span>
                    </div>
                    <button type="button" className="cc-ghost-btn" onClick={() => removeServer(server.id)}>移除</button>
                  </div>
                )
              })}
            </div>
          </div>

          <div style={card}>
            <strong style={{ fontSize: 'var(--cc-fs-title)' }}>新增 stdio 上游</strong>
            <div style={{ display: 'grid', gap: 'var(--cc-space-3)', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))' }}>
              <Field label="id">
                <input className="cc-input" value={mcpDraft.id} onChange={(event) => setMcpDraft({ ...mcpDraft, id: event.target.value })} />
              </Field>
              <Field label="command">
                <input className="cc-input" value={mcpDraft.command} onChange={(event) => setMcpDraft({ ...mcpDraft, command: event.target.value })} />
              </Field>
              <Field label="args（空格分隔）">
                <input className="cc-input" value={mcpDraft.args} onChange={(event) => setMcpDraft({ ...mcpDraft, args: event.target.value })} />
              </Field>
            </div>
            <Field label="env（每行 KEY=VALUE）" hint="明文值会被自动搬进 0600 密库，条目里只留 secretRef">
              <textarea className="cc-input" rows={4} value={mcpDraft.env} onChange={(event) => setMcpDraft({ ...mcpDraft, env: event.target.value })} />
            </Field>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="cc-primary-btn" onClick={addServer}>写入唯一真源</button>
            </div>
          </div>

          <div style={card}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>各端收敛为「只连 concerto」</strong>
              <div style={{ display: 'flex', gap: 'var(--cc-space-2)' }}>
                <button type="button" className="cc-ghost-btn" onClick={previewConverge}>预览</button>
                <button type="button" className="cc-primary-btn" onClick={applyConverge}>收敛</button>
                <button type="button" className="cc-ghost-btn" onClick={rollbackConverge}>回滚</button>
              </div>
            </div>
            <p style={muted}>收敛前会把各端其它上游迁移进唯一真源，并保留 `.concerto.orig.bak`，可一键无损还原。</p>
            {(converge?.results ?? []).map((item) => (
              <div key={item.agentId} style={{ ...rowBetween, borderTop: '1px solid var(--cc-border-subtle)', paddingTop: 'var(--cc-space-2)' }}>
                <span style={{ fontSize: 'var(--cc-fs-body)' }}>{item.agentId}</span>
                <span style={tiny}>
                  {item.ok === false ? `失败：${item.detail ?? '未知'}` : `待迁移/已迁移：${(item.migrated ?? item.imported ?? []).join('、') || '无'}`}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {tab === 'harvest' ? (
        <div style={{ display: 'grid', gap: 'var(--cc-space-4)' }}>
          <div style={card}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>① 只读扫描 + 本地脱敏</strong>
              <button type="button" className="cc-primary-btn" onClick={doScan}>扫描本机</button>
            </div>
            <p style={muted}>
              只读各端全局 Skill / 规则与 MCP 配置；敏感 env / token / Authorization 先在本机替换为
              <code style={tiny}> {'{{SECRET_REF_N}}'} </code>
              占位符，映射表只留在本次内存会话里，任何模型看到的载荷都是脱敏后的。
            </p>
            {scan ? (
              <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }}>
                <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                  <Badge tone="ok">Skill {scan.stats?.skills ?? 0}</Badge>
                  <Badge tone="ok">上游 {scan.stats?.mcpServers ?? 0}</Badge>
                  <Badge tone="warn">重复 {scan.stats?.duplicates ?? 0}</Badge>
                  <Badge>密钥已脱敏 {scan.stats?.secrets ?? 0}</Badge>
                </div>
                {scan.skills.slice(0, 8).map((skill) => (
                  <span key={`${skill.sourceAgent}:${skill.id}`} style={tiny}>
                    {skill.sourceAgent} · {skill.id} · {skill.description || '（无描述）'}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          <div style={card}>
            <strong style={{ fontSize: 'var(--cc-fs-title)' }}>② 任一模型智能归类</strong>
            <div style={{ display: 'grid', gap: 'var(--cc-space-3)', gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))' }}>
              <Field label="执行模型 / Agent">
                <select className="cc-input" value={runner} onChange={(event) => setRunner(event.target.value)}>
                  <option value="offline">离线确定性规则引擎（兜底，不联网）</option>
                  {candidateAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>{agent.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="脱敏载荷提示词" hint="复制到所选 Agent，让它只回一个 JSON 提案">
                <textarea className="cc-input" rows={5} readOnly value={prompt} />
              </Field>
            </div>
            {runner !== 'offline' ? (
              <Field label="粘贴模型输出的 JSON 提案">
                <textarea className="cc-input" rows={8} value={proposalText} onChange={(event) => setProposalText(event.target.value)} />
              </Field>
            ) : (
              <p style={muted}>将用离线规则引擎直接生成提案：按关键词归类、同名 Skill/上游自动去重、各端给出收敛计划。</p>
            )}
          </div>

          <div style={card}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>③ 确认后原子切换 + 一键回滚</strong>
              <button type="button" className="cc-primary-btn" onClick={doApply} disabled={!scanId}>确认并落盘</button>
            </div>
            <p style={muted}>落盘动作：回填 0600 密库 → 原子写 `~/.concerto/skills` 与 `mcp.json` → 建立分类 Junction → 收敛各端 MCP（保留 .orig.bak）。</p>
            {applied ? (
              <div style={{ display: 'grid', gap: 'var(--cc-space-2)' }}>
                <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                  <Badge tone="ok">Skill {applied.summary?.skills?.length ?? 0}</Badge>
                  <Badge tone="ok">上游 {applied.summary?.mcpServers?.length ?? 0}</Badge>
                  {applied.summary?.missingSecrets?.length ? <Badge tone="warn">未回填 {applied.summary.missingSecrets.length}</Badge> : null}
                </div>
                <span style={tiny}>事务令牌 {applied.rollbackToken}</span>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="button" className="cc-ghost-btn" onClick={doRollback}>一键回滚本次聚合</button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {tab === 'diagnostics' ? (
        <div style={{ display: 'grid', gap: 'var(--cc-space-4)' }} data-cc-diagnostics>
          <div style={card}>
            <div style={rowBetween}>
              <strong style={{ fontSize: 'var(--cc-fs-title)' }}>本机 Agent 联调体检（只读）</strong>
              <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }}>
                <button type="button" className="cc-ghost-btn" onClick={() => run(() => loadDiagnostics({ refresh: true }))}>重新体检</button>
                <button type="button" className="cc-primary-btn" onClick={() => run(() => loadDiagnostics({ probe: true, refresh: true }))}>探测 Win32 桥梁</button>
              </div>
            </div>
            <p style={muted}>
              只读扫描安装路径、进程、MCP 配置与 Skill 映射；「探测桥梁」只做 ping 与空闲时长读取，
              不移动窗口、不操作键盘剪贴板、不写任何配置。
            </p>
            {diag ? (
              <div style={{ display: 'flex', gap: 'var(--cc-space-2)', flexWrap: 'wrap' }} data-cc-diagnostics-summary>
                <Badge tone="ok">就绪 {diag.summary?.ready ?? 0}</Badge>
                <Badge tone="warn">待补齐 {diag.summary?.partial ?? 0}</Badge>
                <Badge tone="danger">未接入 {diag.summary?.blocked ?? 0}</Badge>
                <Badge>共 {diag.summary?.total ?? 0} 端</Badge>
                <Badge>已装 {diag.summary?.installed ?? 0}</Badge>
                <Badge>运行 {diag.summary?.running ?? 0}</Badge>
                <Badge>MCP 已收敛 {diag.summary?.mcpConfigured ?? 0}</Badge>
                <Badge>Skill 已映射 {diag.summary?.skillMapped ?? 0}</Badge>
                {diagProbed ? <Badge tone={diag.bridge?.probe?.ok ? 'ok' : 'warn'}>桥梁 {diag.bridge?.probe?.ok ? 'ping ok' : 'ping 失败'}</Badge> : null}
              </div>
            ) : <p style={muted}>读取中…</p>}
          </div>

          {diag ? (
            <div style={{ ...card, overflowX: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 'var(--cc-fs-meta)' }} data-cc-diagnostics-matrix>
                <thead>
                  <tr style={{ textAlign: 'left', color: 'var(--cc-text-muted)' }}>
                    {['桌面端', '安装', '进程', 'MCP', 'Skill 映射', '触发通道', '就绪度'].map((label) => (
                      <th key={label} style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)', fontWeight: 500 }}>{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(diag.agents ?? []).map((agent) => {
                    const tone = agent.readiness?.level === 'ready' ? 'ok' : (agent.readiness?.level === 'partial' ? 'warn' : 'danger')
                    const skillCell = agent.skill?.targets?.length
                      ? `${agent.skill.kinds.map((kind) => (kind === 'rules' ? '.mdc' : 'Junction')).join('+')} ${agent.skill.mapped}/${agent.skill.managed || agent.skill.mapped}`
                      : '无目标'
                    return (
                      <tr key={agent.id} data-cc-diagnostics-agent={agent.id}>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>
                          <strong style={{ fontSize: 'var(--cc-fs-body)' }}>{agent.name}</strong>
                          <span style={tiny}> · {agent.id} · {agent.tier}</span>
                        </td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>{agent.installed ? '✅' : '—'}</td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>{agent.running ? `✅ ${agent.pids.join(', ')}` : '—'}</td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>{agent.mcp?.label ?? '—'}</td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>{skillCell}</td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>
                          {(agent.trigger?.order ?? []).map((channel) => (agent.trigger.available.includes(channel) ? channel.toUpperCase() : `(${channel.toUpperCase()})`)).join(' → ') || '—'}
                        </td>
                        <td style={{ padding: 'var(--cc-space-2)', borderBottom: '1px solid var(--cc-border-subtle)' }}>
                          <Badge tone={tone}>{agent.readiness?.label ?? '未知'}</Badge>
                          {agent.readiness?.blockers?.length ? <div style={tiny}>{agent.readiness.blockers.join('；')}</div> : null}
                          {agent.readiness?.hints?.length ? <div style={tiny}>{agent.readiness.hints.join('；')}</div> : null}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <span style={tiny}>
                汇总时间 {diag.generatedAt} · 平台 {diag.platform} · 自定义 Manifest {boot?.desktop?.agentsManifest?.custom ?? 0} 个
                {(boot?.desktop?.agentsManifest?.errors ?? []).length ? ` · Manifest 异常 ${boot.desktop.agentsManifest.errors.length}` : ''}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
