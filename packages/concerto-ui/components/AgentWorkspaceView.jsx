import React from 'react'
import { request } from '../api.js'
import {
  dockDesktopAgent,
  undockDesktopAgent,
  hasNativeBridge,
  requestLiteTaskPrompt,
  submitLiteReply,
  triggerDesktopAgent,
  fetchDesktopDiscovery,
  fetchGlobalStatus,
  fetchManualMcpConfig,
  injectAgentMcp,
  previewAgentMcp,
  removeAgentMcp,
  rollbackAgentMcp,
} from '../desktop.js'
import AgentGlyph from './AgentGlyph.jsx'
import { capabilityBadge, categoryLabel } from '../../concerto-core/desktop/agent_catalog.mjs'

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_input', 'waiting_approval', 'review', 'interrupting'])
const LITE_ACTIONABLE_STATES = new Set(['pending', 'blocked', ...ACTIVE_STATES])

function activeTaskOf(snapshot, memberId) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  return [...tasks].reverse().find((task) => task.memberId === memberId && ACTIVE_STATES.has(task.viewState || task.state)) ?? null
}

function liteTaskOf(snapshot, memberId) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const owned = [...tasks].reverse().find((task) => task.memberId === memberId && LITE_ACTIONABLE_STATES.has(task.viewState || task.state))
  if (owned) return owned
  return [...tasks].reverse().find((task) => !task.memberId && ['pending', 'blocked'].includes(task.state)) ?? null
}

function tasksOf(snapshot, memberId) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  return tasks.filter((task) => task.memberId === memberId)
}

function eventLine(event) {
  if (!event) return ''
  const type = event.type ?? 'event'
  const summary = event.summary ?? event.payload?.summary ?? event.data?.summary ?? event.detail ?? ''
  return summary ? `${type} · ${String(summary).slice(0, 120)}` : type
}

const MCP_STATUS_LABEL = {
  configured: '已写入 concerto 条目',
  not_configured: '未写入',
  invalid_config: '现有配置无法解析',
  app_managed: '应用内配置（一次填入，重启自动连线）',
  unsupported: '不支持 MCP',
}

const CHANGE_LABEL = {
  create: '将新建配置',
  update: '将更新 concerto 条目',
  unchanged: '已是目标状态，无需写入',
}

/** 剪贴板兜底：非安全上下文或浏览器拒绝权限时退回隐藏 textarea，保证复制按钮永远可用。 */
async function copyText(text) {
  const value = String(text ?? '')
  if (!value) return false
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(value)
      return true
    }
  } catch { /* 落到兜底分支 */ }
  try {
    const area = globalThis.document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', 'readonly')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    globalThis.document.body.appendChild(area)
    area.select()
    const ok = globalThis.document.execCommand('copy')
    globalThis.document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

function shotTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

/**
 * Hub 态「本机实况」：只读扫描结果 + MCP 接线闭环。
 * 全部动作走 /desktop/mcp/*，写盘由服务端做备份与原子写；这里只负责展示与二次确认预览。
 */
function AgentLocalPanel({ agent, hub, onNotice, onChanged }) {
  const [busy, setBusy] = React.useState('')
  const [preview, setPreview] = React.useState(null)
  const [message, setMessage] = React.useState('')
  const [error, setError] = React.useState('')
  // Phase 4：本端已映射的 Skill 分类 Junction 与 MCP 收敛状态。
  const [globalInfo, setGlobalInfo] = React.useState(null)

  const loadGlobal = React.useCallback(async () => {
    if (!agent?.id) return
    try {
      const out = await fetchGlobalStatus(agent.id)
      if (out?.ok) setGlobalInfo(out)
    } catch { /* 全局中心未初始化时静默 */ }
  }, [agent?.id])

  React.useEffect(() => {
    loadGlobal()
  }, [loadGlobal])

  const lite = agent?.capabilities?.mcp !== true
  const appManaged = agent?.mcpConfigMode === 'app_managed'
  const pids = Array.isArray(agent?.pids) ? agent.pids : []
  const installedText = agent?.installed === null || agent?.installed === undefined
    ? '未扫描'
    : (agent.installed ? (agent.executablePath || '已安装') : '未检测到')
  const runningText = pids.length > 0 ? `运行中 · PID ${pids.join(', ')}` : (agent?.running ? '运行中（PID 未知）' : '未运行')
  const mcpText = lite ? '无本地 MCP 通道' : (MCP_STATUS_LABEL[agent?.mcpStatus] ?? '未检测')

  // 应用内配置型：连接器参数由服务端按真实 stateDir 现场生成（hubFile / 固定路径代理）。
  const [manual, setManual] = React.useState(null)
  const [copied, setCopied] = React.useState('')
  const loadManual = React.useCallback(async () => {
    if (!agent?.id || agent.mcpConfigMode !== 'app_managed') return
    try {
      const out = await fetchManualMcpConfig(agent.id)
      if (out?.ok) setManual(out)
    } catch { /* Hub 未监听时保持占位 */ }
  }, [agent?.id, agent?.mcpConfigMode])
  React.useEffect(() => { loadManual() }, [loadManual])

  const copy = async (label, text) => {
    const ok = await copyText(text)
    setCopied(ok ? label : '')
    if (!ok) setError('浏览器拒绝了剪贴板权限，请手动选中复制')
    else setError('')
  }

  const run = async (label, action, apply) => {
    if (!agent?.id || busy) return
    setBusy(label)
    setError('')
    setMessage('')
    try {
      const out = await action(agent.id)
      if (!out?.ok) throw new Error(out?.detail || out?.code || '操作失败')
      if (apply) apply(out)
      onNotice?.(label === 'scan' ? '已重新扫描本机桌面端' : `${agent.name}：${label}完成`)
      await onChanged?.()
      await loadGlobal()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="cc-local" data-concerto-local-panel={agent?.id ?? ''}>
      <div className="cc-collab-head">
        <span className="cc-collab-title">本机实况</span>
        <button
          type="button"
          className="cc-ghost-btn"
          data-concerto-action="rescan"
          disabled={Boolean(busy)}
          onClick={() => run('scan', () => fetchDesktopDiscovery(true), (out) => {
            setMessage(out.enabled === false ? '本机扫描未启用（当前为浏览器调试壳）' : `扫描完成：已装 ${out.installedCount} · 运行 ${out.runningCount} · MCP 已配置 ${out.mcpConfiguredCount}`)
          })}
        >
          {busy === 'scan' ? '扫描中…' : '重新扫描'}
        </button>
      </div>

      <div className="cc-kv">
        <dt>安装</dt><dd>{installedText}</dd>
        <dt>进程</dt><dd>{runningText}</dd>
        <dt>MCP 配置</dt><dd>{mcpText}{agent?.mcpConfigPath ? ` · ${agent.mcpConfigPath}` : ''}</dd>
        <dt>Hub 心跳</dt><dd>{agent?.lastMcpSeenAt ? `${shotTime(agent.lastMcpSeenAt)} 经 MCP 取过任务` : '尚未通过 MCP 连接'}</dd>
        <dt>Hub 地址</dt><dd>{hub?.enabled === false ? '未监听' : (hub?.url || '启动后生成')}</dd>
        <dt>Skill 挂载</dt>
        <dd data-concerto-global-junctions={agent?.id ?? ''}>
          {(globalInfo?.junctions ?? []).length === 0
            ? '未映射（未在任何项目席位勾选分类）'
            : (globalInfo?.junctions ?? []).map((item) => (
              `${item.kind === 'rules' ? '投影' : 'Junction'} ${item.dir} · ${item.live}/${item.managed} 生效`
            )).join('；')}
        </dd>
        <dt>MCP 收敛</dt>
        <dd data-concerto-global-converge={agent?.id ?? ''}>
          {(() => {
            const configured = globalInfo?.configured
            if (!configured) return '未检测'
            if (configured.appManaged) return '应用内连接器（无本地配置文件，直连 Concerto Hub）'
            if (configured.ok === false) return configured.detail || '配置无法读取'
            const ids = (configured.servers ?? []).map((server) => server.id)
            if (ids.length === 0) return '未写入任何上游（仅 concerto 入口或空配置）'
            return `仍直连 ${ids.length} 个上游：${ids.slice(0, 4).join('、')}${ids.length > 4 ? '…' : ''}`
          })()}
        </dd>
      </div>

      {appManaged ? (
        <div className="cc-app-mcp" data-concerto-app-managed={agent?.id ?? ''}>
          <div className="cc-app-mcp-head">
            <span className="cc-badge" data-kind={agent?.lastMcpSeenAt ? 'mcp' : 'protocol'} data-concerto-app-mcp-status={agent?.lastMcpSeenAt ? 'connected' : 'waiting'}>
              {agent?.lastMcpSeenAt ? 'MCP 已连线活跃' : '待在豆包内添加一次'}
            </span>
            <span className="cc-app-mcp-title">应用内自定义 MCP 连接器（一次填入，永久自动连线）</span>
            <button
              type="button"
              className="cc-ghost-btn"
              data-concerto-action="refresh-mcp-link"
              disabled={Boolean(busy)}
              onClick={() => run('refresh', () => fetchDesktopDiscovery(true), () => {
                setMessage('已刷新连线状态')
              })}
            >
              {busy === 'refresh' ? '刷新中…' : '刷新连线状态'}
            </button>
          </div>
          <p className="cc-app-mcp-note">
            {agent?.lastMcpSeenAt
              ? `本机 Hub 已收到该端的 MCP 调用（最近 ${shotTime(agent.lastMcpSeenAt)}），换版本 / 换端口都会自动重连。`
              : '连接器定义保存在豆包账号侧：在应用内填一次即可，之后 Concerto 重启、换便携版 .exe 都不用再改。'}
          </p>

          {manual?.manualConfig ? (
            <div className="cc-app-mcp-rows" data-concerto-manual-config="true">
              <div className="cc-app-mcp-row">
                <span className="cc-app-mcp-key">传输类型</span>
                <code className="cc-app-mcp-val">{manual.manualConfig.transport}</code>
                <button type="button" className="cc-ghost-btn" onClick={() => copy('transport', manual.manualConfig.transport)}>
                  {copied === 'transport' ? '已复制' : '复制'}
                </button>
              </div>
              <div className="cc-app-mcp-row">
                <span className="cc-app-mcp-key">命令（Command）</span>
                <code className="cc-app-mcp-val">{manual.manualConfig.command}</code>
                <button type="button" className="cc-ghost-btn" onClick={() => copy('command', manual.manualConfig.command)}>
                  {copied === 'command' ? '已复制' : '复制'}
                </button>
              </div>
              <div className="cc-app-mcp-row">
                <span className="cc-app-mcp-key">参数（Args）</span>
                <code className="cc-app-mcp-val" data-concerto-manual-args="true">{manual.manualConfig.argsLine}</code>
                <button type="button" className="cc-ghost-btn" onClick={() => copy('args', manual.manualConfig.argsLine)}>
                  {copied === 'args' ? '已复制' : '复制'}
                </button>
              </div>
              <div className="cc-app-mcp-row cc-app-mcp-row-json">
                <span className="cc-app-mcp-key">参数（JSON 数组）</span>
                <code className="cc-app-mcp-val">{JSON.stringify(manual.manualConfig.args)}</code>
                <button type="button" className="cc-ghost-btn" onClick={() => copy('argsJson', JSON.stringify(manual.manualConfig.args))}>
                  {copied === 'argsJson' ? '已复制' : '复制'}
                </button>
              </div>
              <div className="cc-app-mcp-row">
                <span className="cc-app-mcp-key">环境变量（可选）</span>
                <code className="cc-app-mcp-val">
                  {Object.entries(manual.manualConfig.env ?? {}).map(([key, value]) => `${key}=${value}`).join(' ') || '无需填写（参数已含 --agent）'}
                </code>
                <button
                  type="button"
                  className="cc-ghost-btn"
                  onClick={() => copy('env', Object.entries(manual.manualConfig.env ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'))}
                >
                  {copied === 'env' ? '已复制' : '复制'}
                </button>
              </div>
              <div className="cc-app-mcp-actions">
                <button
                  type="button"
                  className="cc-primary-btn"
                  data-concerto-action="copy-mcp-json"
                  onClick={() => copy('json', manual.manualConfig.mcpServersJson)}
                >
                  {copied === 'json' ? '已复制完整配置' : '复制完整配置 JSON'}
                </button>
              </div>
            </div>
          ) : (
            <p className="cc-empty-note">Hub 尚未监听：先启动 Concerto 桌面端，参数会自动出现在这里。</p>
          )}

          <ol className="cc-app-mcp-steps">
            <li>打开豆包工作端 → 技能 / 连接器 → 「新增自定义连接器」。</li>
            <li>选 stdio，粘贴上面的命令与参数 → 点连接。之后重启 Concerto 或升级版本都无需再配。</li>
          </ol>
        </div>
      ) : lite ? (
        <p className="cc-empty-note" data-concerto-lite-note="true">
          {agent?.name ?? '这款桌面端'}没有本地 MCP 配置文件：项目内用底部「轻量回流条」把任务提示词带进对话端，再把结构化结果交卷带回来。
          {agent?.capabilities?.codeWorkspace ? '它自带本地工作区与沙箱终端；席位勾选 Skill 分类后会以 Junction 写入其标准 Skill 目录。' : ''}
        </p>
      ) : (
        <>
          <div className="cc-chips">
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('preview', previewAgentMcp, (out) => {
              setPreview(out)
              setMessage(CHANGE_LABEL[out.changeType] ?? '已生成预览')
            })}>
              预览接入
            </button>
            <button type="button" className="cc-primary-btn" disabled={Boolean(busy)} onClick={() => run('inject', injectAgentMcp, (out) => {
              setPreview(null)
              setMessage(out.wrote
                ? `已写入（备份：${out.originalBackupPath || out.backupPath || '无原文件'}）`
                : '配置已是目标状态，未重复写入')
            })}>
              {busy === 'inject' ? '写入中…' : '接入 MCP'}
            </button>
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('remove', removeAgentMcp, (out) => {
              setPreview(null)
              setMessage(out.removed ? '已移除 concerto 条目，其他 MCP 保持原样' : '配置中没有 concerto 条目')
            })}>
              移除
            </button>
            <button type="button" className="cc-ghost-btn" disabled={Boolean(busy)} onClick={() => run('rollback', rollbackAgentMcp, (out) => {
              setPreview(null)
              setMessage(String(out.restoredFrom || '').endsWith('.orig.bak') ? '已恢复接入前的原始配置' : '已用最近一次备份恢复')
            })}>
              回滚
            </button>
          </div>

          {preview ? (
            <div className="cc-preview" data-concerto-mcp-preview="true">
              <div className="cc-preview-head">
                <span className="cc-badge">{preview.format?.toUpperCase()}</span>
                <span className="cc-badge" data-kind={preview.changeType === 'unchanged' ? 'protocol' : 'mcp'}>
                  {CHANGE_LABEL[preview.changeType] ?? preview.changeType}
                </span>
                <span className="cc-inline-hint">{preview.configPath}</span>
              </div>
              {preview.after ? <pre className="cc-preview-code">{preview.after}</pre> : null}
            </div>
          ) : null}
        </>
      )}

      {message ? <span className="cc-inline-hint" role="status">{message}</span> : null}
      {error ? <span className="cc-inline-error" role="alert">{error}</span> : null}
    </div>
  )
}

/**
 * Agent 独立视图（Hub 与项目共用）。
 *
 * 项目态：顶部身份与状态、中部承载区（Phase 3 窗口贴合的目标矩形）、
 * 底部实时协作条（当前任务 / 产物 chips / 最新事件 / 插话输入）。
 * Hub 态：身份、能力边界、被哪些项目占用、后续接入通道说明。
 */
export default function AgentWorkspaceView({
  mode,
  agent,
  member,
  state,
  project,
  sessionId,
  snapshot,
  lease,
  projects = [],
  hub = null,
  onEditRoster,
  onOpenProject,
  onNotice,
  onDiscoveryChanged,
}) {
  const dockRef = React.useRef(null)
  const [rect, setRect] = React.useState(null)
  const [steerText, setSteerText] = React.useState('')
  const [steerBusy, setSteerBusy] = React.useState(false)
  const [steerResult, setSteerResult] = React.useState('')
  const [dockBusy, setDockBusy] = React.useState('')
  const [dockMessage, setDockMessage] = React.useState('')
  const [wakeBusy, setWakeBusy] = React.useState(false)
  const [liteText, setLiteText] = React.useState('')
  const [litePrompt, setLitePrompt] = React.useState('')
  const [liteBusy, setLiteBusy] = React.useState('')
  const [liteMessage, setLiteMessage] = React.useState('')
  const [liteConfirmRaw, setLiteConfirmRaw] = React.useState(false)

  React.useEffect(() => {
    const node = dockRef.current
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    const report = () => {
      const box = node.getBoundingClientRect()
      const next = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
      setRect(next)
      try {
        globalThis.concertoDesktop?.reportDockRect?.({ agentId: agent?.id, rect: next })
      } catch { /* 原生桥可选 */ }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(node)
    return () => observer.disconnect()
  }, [agent?.id])

  const isLiteAgent = Boolean(agent && agent.capabilities && agent.capabilities.mcp !== true && agent.capabilities.protocol !== true)
  const roleKind = member?.roleKind
  const task = mode === 'project' && member
    ? (isLiteAgent ? liteTaskOf(snapshot, member.id) : activeTaskOf(snapshot, member.id))
    : null
  const memberTasks = mode === 'project' && member ? tasksOf(snapshot, member.id) : []
  const artifacts = memberTasks
    .filter((item) => (item.artifacts?.length ?? 0) > 0 || item.result)
    .slice(-6)
  const events = (snapshot?.events ?? []).filter((event) => {
    if (!member) return false
    return event.memberId === member.id || event.data?.memberId === member.id
  }).slice(-8).reverse()

  const sendSteer = async () => {
    if (!task || !steerText.trim() || steerBusy) return
    setSteerBusy(true)
    setSteerResult('')
    try {
      const out = await request('/tasks/steer', {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          taskId: task.taskId ?? task.id,
          text: steerText.trim(),
          delivery: 'queued_next_turn',
          commandId: `desk-steer-${Date.now()}`,
        }),
      })
      if (!out?.ok) throw new Error(out?.detail || '插话失败')
      const message = out.delivery === 'steer_now'
        ? '已直达正在执行的成员'
        : (out.delivery === 'queued_next_turn' ? '已排队，下一轮送到' : (out.detail || '已转交指挥者'))
      setSteerText('')
      setSteerResult(message)
      onNotice?.(message)
    } catch (error) {
      setSteerResult(error instanceof Error ? error.message : String(error))
    } finally {
      setSteerBusy(false)
    }
  }

  const runDock = async (action) => {
    if (!agent?.id || dockBusy) return
    if (!hasNativeBridge()) {
      setDockMessage('窗口贴合需要 Electron 桌面运行；浏览器调试不会操作任何系统窗口')
      return
    }
    setDockBusy(action)
    setDockMessage('')
    try {
      const out = action === 'undock'
        ? await undockDesktopAgent(agent.id)
        : await dockDesktopAgent({
            agentId: agent.id,
            action: 'dock',
            rect: rect ?? { x: 0, y: 0, width: 0, height: 0 },
            pids: Array.isArray(agent.pids) ? agent.pids : [],
            processNames: Array.isArray(agent.processNames) ? agent.processNames : [],
            scaleFactor: globalThis.devicePixelRatio || 1,
          })
      if (!out?.ok) throw new Error(out?.detail || out?.code || '窗口贴合失败')
      const message = action === 'undock'
        ? '已脱离贴合并还原原窗口位置'
        : `已贴合 ${out.window?.processName ?? agent.id} · ${out.rect?.width ?? 0}×${out.rect?.height ?? 0}`
      setDockMessage(message)
      onNotice?.(message)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setDockMessage(message)
    } finally {
      setDockBusy('')
    }
  }

  const wakeAgent = async () => {
    if (!agent?.id || wakeBusy) return
    setWakeBusy(true)
    setDockMessage('')
    try {
      const out = await triggerDesktopAgent({
        agentId: agent.id,
        projectId: project?.projectId,
        taskId: task?.taskId ?? '',
        kind: 'pull_task',
        pids: Array.isArray(agent.pids) ? agent.pids : [],
      })
      if (!out?.ok) throw new Error(`${out?.code ?? 'trigger_failed'}：${out?.detail ?? '未送达'}`)
      const channelLabel = out.channel === 'protocol' ? '协议直连' : (out.channel === 'cdp' ? 'CDP 无焦点注入' : 'UIA 粘贴（已过安全门）')
      setDockMessage(`轻唤醒已送达 · ${channelLabel}`)
    } catch (error) {
      setDockMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setWakeBusy(false)
    }
  }

  const copyLitePrompt = async () => {
    if (!agent?.id || liteBusy) return
    setLiteBusy('prompt')
    setLiteMessage('')
    try {
      const out = await requestLiteTaskPrompt({
        projectId: project?.projectId,
        agentId: agent.id,
        taskId: task?.taskId ?? null,
      })
      if (!out?.ok) throw new Error(out?.detail || out?.code || '生成提示词失败')
      setLitePrompt(out.prompt)
      try {
        await navigator.clipboard.writeText(out.prompt)
        setLiteMessage('任务提示词已复制，粘贴给对方即可')
      } catch {
        setLiteMessage('提示词已生成；浏览器拒绝剪贴板权限，请手动复制下方文本')
      }
    } catch (error) {
      setLiteMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setLiteBusy('')
    }
  }

  const readLiteClipboard = async () => {
    if (liteBusy) return
    try {
      const text = await navigator.clipboard.readText()
      setLiteText(text)
      setLiteMessage(text ? '已读入剪贴板内容' : '剪贴板是空的')
    } catch {
      setLiteMessage('无法读取剪贴板（浏览器权限或非安全上下文），请手动粘贴')
    }
  }

  const submitLiteResult = async () => {
    if (!agent?.id || liteBusy || !liteText.trim()) return
    setLiteBusy('submit')
    setLiteMessage('')
    try {
      const out = await submitLiteReply({
        projectId: project?.projectId,
        agentId: agent.id,
        taskId: task?.taskId ?? null,
        text: liteText,
        confirmRaw: liteConfirmRaw,
      })
      if (!out?.ok) throw new Error(out?.detail || out?.code || '交卷失败')
      const view = out.viewObject ? ` · ${out.viewObject.type} v${out.viewObject.version}` : ''
      const message = `已交卷 · ${out.taskState}${view}`
      setLiteMessage(message)
      onNotice?.(message)
      setLiteText('')
      setLiteConfirmRaw(false)
    } catch (error) {
      setLiteMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setLiteBusy('')
    }
  }

  const occupiedProjects = projects.filter((item) => {
    const roster = item.roster ?? {}
    return roster.commander === agent?.id || (roster.workers ?? []).includes(agent?.id) || (roster.reviewers ?? []).includes(agent?.id)
  })

  return (
    <section className="cc-agentview" data-concerto-agent-view={`${mode}:${agent?.id ?? ''}`} aria-label={`${agent?.name ?? agent?.id} 工作区`}>
      <div className="cc-agentview-main">
        <div className="cc-agentview-head">
          <AgentGlyph agentId={agent?.id} connector={agent?.connectorId} roleKind={roleKind} size={44} state={state} />
          <div>
            <h2 className="cc-agentview-name">{agent?.name ?? agent?.id}</h2>
            <div className="cc-badge-row">
              <span className="cc-badge">{state || 'idle'}</span>
              <span className="cc-badge" data-kind={capabilityBadge(agent).key}>
                {capabilityBadge(agent).label}
              </span>
              {mode === 'project' && roleKind ? <span className="cc-badge">{roleKind === 'commander' ? '指挥者' : (roleKind === 'reviewer' ? '审查者' : '工作者')}</span> : null}
              {lease ? <span className="cc-badge">占用：{lease.projectId}</span> : null}
              {agent?.staleWarning ? (
                <span
                  className="cc-badge cc-stale"
                  title={`${agent.staleWarning.taskTitle || agent.staleWarning.taskId} 处于 ${agent.staleWarning.state}`}
                >
                  待交卷{agent.staleWarning.reason === 'uncommitted_worktree' ? ' · 有未提交变更' : ''}
                </span>
              ) : null}
            </div>
          </div>
          {mode === 'project' && onEditRoster ? (
            <button type="button" className="cc-ghost-btn" onClick={onEditRoster}>调整编队</button>
          ) : null}
        </div>

        <div className="cc-dock" ref={dockRef} data-concerto-dock="agent" data-empty={mode === 'project' ? 'false' : 'true'}>
          <div className="cc-dock-label">
            <span>承载区 · Phase 3 窗口贴合目标</span>
            {mode === 'project' ? (
              <span className="cc-dock-actions">
                <button type="button" className="cc-ghost-btn" data-concerto-action="dock" disabled={Boolean(dockBusy)} onClick={() => runDock('dock')}>
                  {dockBusy === 'dock' ? '贴合中…' : '贴合窗口'}
                </button>
                <button type="button" className="cc-ghost-btn" data-concerto-action="undock" disabled={Boolean(dockBusy)} onClick={() => runDock('undock')}>
                  脱离
                </button>
                <button type="button" className="cc-ghost-btn" data-concerto-action="wake" disabled={wakeBusy} onClick={wakeAgent}>
                  {wakeBusy ? '唤醒中…' : '轻唤醒'}
                </button>
              </span>
            ) : null}
          </div>
          <div className="cc-dock-body">
            {mode === 'project' ? (
              <>
                <div className="cc-kv">
                  <dt>项目</dt><dd>{project?.name}</dd>
                  <dt>目录</dt><dd>{project?.cwd || '（未绑定，使用服务端默认工作目录）'}</dd>
                  <dt>任务</dt><dd>{task ? `${task.title ?? task.taskId ?? '进行中'} · ${task.viewState || task.state}` : '暂无进行中的任务'}</dd>
                </div>
                <p className="cc-empty-note">
                  {isLiteAgent
                    ? '这位成员没有 MCP 通道：用上方「轻唤醒」配合底部轻量回流条完成一轮协作。'
                    : '外部窗口可通过「贴合窗口」对齐到这块矩形；切走时自动隐藏，关闭时还原原位置。'}
                </p>
              </>
            ) : (
              <>
                <div className="cc-kv">
                  <dt>类别</dt><dd>{categoryLabel(agent?.category)}</dd>
                  <dt>接口</dt><dd>{agent?.capabilities?.mcp ? 'MCP' : (agent?.capabilities?.protocol ? '协议' : (agent?.capabilities?.codeWorkspace ? '本地工作区 + 轻回流' : '仅对话'))}</dd>
                  <dt>连接器</dt><dd>{agent?.connectorId ? (agent.connectorReady ? `${agent.connectorId} 已接入` : `${agent.connectorId} 未就绪`) : (agent?.capabilities?.mcp ? '本地 MCP Hub' : '轻回流（提示词带入 + 结构化交卷）')}</dd>
                  <dt>触发顺序</dt><dd>{(agent?.triggerOrder ?? []).join(' → ') || '—'}</dd>
                </div>
              </>
            )}
            {rect ? <span className="cc-dock-rect">{rect.width}×{rect.height} @ ({rect.x},{rect.y})</span> : null}
            {dockMessage ? <span className="cc-inline-hint" role="status" data-concerto-dock-message="true">{dockMessage}</span> : null}
          </div>
        </div>

        {mode === 'hub' ? (
          <AgentLocalPanel key={agent?.id ?? 'none'} agent={agent} hub={hub} onNotice={onNotice} onChanged={onDiscoveryChanged} />
        ) : null}

        {mode === 'hub' ? (
          <div className="cc-collab">
            <div className="cc-collab-head">
              <span className="cc-collab-title">正在占用它的项目</span>
            </div>
            {occupiedProjects.length === 0 ? <span className="cc-empty-note">暂时没有项目占用，可直接拖入新项目。</span> : (
              <div className="cc-chips">
                {occupiedProjects.map((item) => (
                  <button key={item.projectId} type="button" className="cc-chip" onClick={() => onOpenProject?.(item.projectId)}>
                    {item.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {mode === 'project' ? (
        <div className="cc-collab" data-concerto-collab-bar="true">
          <div className="cc-collab-head">
            <span className="cc-collab-title">实时协作</span>
            <span className="cc-collab-task">{task ? `${task.title ?? task.taskId ?? ''} · ${task.viewState || task.state}` : '等待指挥者分派'}</span>
          </div>
          {artifacts.length > 0 ? (
            <div className="cc-chips">
              {artifacts.map((item) => (
                <span key={item.taskId ?? item.id ?? item.title} className="cc-chip" title={item.title}>
                  {item.title ?? item.taskId ?? '产物'}
                </span>
              ))}
            </div>
          ) : <span className="cc-empty-note">还没有产物；成员提交结果后会在这里出现。</span>}
          {events.length > 0 ? (
            <div className="cc-stream" aria-label="最新事件">
              {events.map((event, index) => <span key={event.eventId ?? index}>{eventLine(event)}</span>)}
            </div>
          ) : null}
          {isLiteAgent ? (
            <div className="cc-lite" data-concerto-lite-bar="true">
              <div className="cc-chips">
                <button type="button" className="cc-ghost-btn" data-concerto-action="lite-prompt" disabled={Boolean(liteBusy)} onClick={copyLitePrompt}>
                  {liteBusy === 'prompt' ? '生成中…' : '复制任务提示词'}
                </button>
                <button type="button" className="cc-ghost-btn" data-concerto-action="lite-clipboard" disabled={Boolean(liteBusy)} onClick={readLiteClipboard}>
                  读取剪贴板
                </button>
              </div>
              {litePrompt ? (
                <textarea
                  className="cc-input cc-lite-prompt"
                  readOnly
                  value={litePrompt}
                  aria-label="轻量任务提示词"
                />
              ) : null}
              <textarea
                className="cc-input cc-lite-reply"
                value={liteText}
                data-concerto-lite-reply="true"
                placeholder="粘贴对方的完整回复（末尾含 ```concerto-result 结构块）"
                onChange={(event) => setLiteText(event.target.value)}
              />
              <label className="cc-lite-confirm">
                <input
                  type="checkbox"
                  checked={liteConfirmRaw}
                  onChange={(event) => setLiteConfirmRaw(event.target.checked)}
                />
                未含结构块时按纯摘要交卷（checksPassed=false）
              </label>
              <div className="cc-chips">
                <button
                  type="button"
                  className="cc-primary-btn"
                  data-concerto-action="lite-submit"
                  disabled={Boolean(liteBusy) || !liteText.trim()}
                  onClick={submitLiteResult}
                >
                  {liteBusy === 'submit' ? '交卷中…' : '解析并结构化交卷'}
                </button>
              </div>
              {liteMessage ? <span className="cc-inline-hint" role="status">{liteMessage}</span> : null}
            </div>
          ) : (
            <>
              <div className="cc-steer">
                <input
                  className="cc-input"
                  value={steerText}
                  placeholder={task ? '插话给这位成员（下一轮生效）' : '当前没有进行中的任务，暂不可插话'}
                  disabled={!task || steerBusy}
                  data-concerto-steer-input="true"
                  onChange={(event) => setSteerText(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') sendSteer() }}
                />
                <button type="button" className="cc-primary-btn" disabled={!task || steerBusy || !steerText.trim()} onClick={sendSteer}>
                  发送
                </button>
              </div>
              {steerResult ? <span className="cc-inline-hint" role="status">{steerResult}</span> : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  )
}
