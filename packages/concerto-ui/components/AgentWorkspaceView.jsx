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
  fetchNativeMcpLink,
  setNativeMcpLink,
  injectAgentMcp,
  previewAgentMcp,
  removeAgentMcp,
  rollbackAgentMcp,
  launchDesktopAgent,
} from '../desktop.js'
import AgentGlyph from './AgentGlyph.jsx'
import UnifiedSessionPane from './UnifiedSessionPane.jsx'
import { capabilityBadge, categoryLabel, DESKTOP_WINDOW_WAIT_MS } from '../../concerto-core/desktop/agent_catalog.mjs'
import { shouldAttemptDock, agentRunState, needsConfigHint, protocolProbeLabel } from '../desktop_canvas.js'

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_input', 'waiting_approval', 'review', 'interrupting'])
const LITE_ACTIONABLE_STATES = new Set(['pending', 'blocked', ...ACTIVE_STATES])
const DOCK_POLL_MS = 600

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function NativeMcpControl({ agentId }) {
  const [link, setLink] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const waiting = link?.configured && !link.lastSeenAt

  React.useEffect(() => {
    let active = true
    const read = async () => {
      try {
        const out = await fetchNativeMcpLink(agentId)
        if (!out.ok) throw new Error(out.detail)
        if (active) setLink(out)
      } catch (reason) {
        if (active) setError(reason.message)
      }
    }
    if (!link) void read()
    const timer = waiting ? setInterval(read, 2000) : null
    return () => { active = false; clearInterval(timer) }
  }, [agentId, waiting, Boolean(link)])

  const toggle = async () => {
    setBusy(true)
    setError('')
    try {
      const out = await setNativeMcpLink(agentId, !link?.configured)
      if (!out.ok) throw new Error(out.detail)
      setLink(out)
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button
      type="button"
      className="cc-ghost-btn"
      data-concerto-action="native-mcp-link"
      disabled={busy || (!link && !error)}
      onClick={toggle}
    >{busy ? '正在更新连接…' : link?.configured ? '断开原厂连接' : '连接原厂应用'}</button>
    <span role="status" data-concerto-native-link-status={link?.lastSeenAt ? 'connected' : waiting ? 'waiting' : 'disconnected'}>
      {link?.lastSeenAt ? '原厂已连接' : waiting ? '已配置，打开或重启 OpenCode 即可生效' : ''}
    </span>
    {error && <span className="cc-inline-error" role="alert">{error}</span>}
  </>
}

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

/** 把主进程/IPC 的技术错误收敛成一句人话，避免把调试堆栈摊在用户面前。 */
function dockErrorText(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  if (/bridge exited|win32 bridge/i.test(raw)) return '窗口贴合桥未就绪，请重启 Concerto 后再试'
  if (/unsupported/i.test(raw)) return '当前环境不支持窗口贴合（需要 Electron 桌面）'
  if (/window_not_found/i.test(raw)) return '未找到可贴合窗口，请先打开该桌面端'
  if (/gui_not_found/i.test(raw)) return '只找到目录或命令行包装脚本，未解析到 GUI .exe'
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw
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
    : (agent.nativeEmbedding && !agent.launchable ? '未检测到桌面 App' : (agent.launchPath || agent.executablePath || (agent.installed ? '已安装' : '未检测到')))
  const runningText = pids.length > 0 ? `运行中 · PID ${pids.join(', ')}` : (agent?.running ? '运行中（PID 未知）' : '未运行')
  const mcpText = agent?.id === 'opencode'
    ? '由「连接原厂应用」管理'
    : lite ? '无本地 MCP 通道' : (MCP_STATUS_LABEL[agent?.mcpStatus] ?? '未检测')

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
 * 布局：顶部 44px 极简工具条 + 100% 填满剩余高度的真实窗口承载区（`flex:1; min-height:0`）；
 * 项目态底部仅保留一条默认可折叠的实时协作/轻回流条，不压缩承载区。
 * 「本机实况 / MCP 接入与预览 / 豆包一键复制 / Skill 挂载 / 占用项目」全部收进右上角滑出抽屉。
 */
export default function AgentWorkspaceView({
  mode,
  agent,
  member,
  state,
  project,
  sessionId,
  snapshot,
  members = [],
  lease,
  projects = [],
  hub = null,
  selectedConversationId = '',
  projectConversation = false,
  mentionCandidates,
  onProjectSessions,
  onRefreshProject,
  onProjectChanged,
  onOpenProject,
  onOpenProjectSession,
  onCreateProject,
  onNotice,
  onDiscoveryChanged,
  canvasActive = false,
  surfaceMode = 'native',
  onChangeSurfaceMode,
  modalOpen = false,
  configOpen = false,
  onToggleConfig,
  onConfigureProtocol,
  onDeleteCustomAgent,
}) {
  const dockRef = React.useRef(null)
  const rectRef = React.useRef(null)
  const canvasActiveRef = React.useRef(false)
  const launchBusyRef = React.useRef(false)
  const manualDetachedRef = React.useRef(false)
  const [rectReady, setRectReady] = React.useState(false)
  const [dockStatus, setDockStatus] = React.useState('idle')
  const [dockMessage, setDockMessage] = React.useState('')
  const [dockBusy, setDockBusy] = React.useState('')
  const [launchBusy, setLaunchBusy] = React.useState(false)
  const [launchNote, setLaunchNote] = React.useState('')
  const [collabOpen, setCollabOpen] = React.useState(false)
  const [steerText, setSteerText] = React.useState('')
  const [steerBusy, setSteerBusy] = React.useState(false)
  const [steerResult, setSteerResult] = React.useState('')
  const [wakeBusy, setWakeBusy] = React.useState(false)
  const [liteText, setLiteText] = React.useState('')
  const [litePrompt, setLitePrompt] = React.useState('')
  const [liteBusy, setLiteBusy] = React.useState('')
  const [liteMessage, setLiteMessage] = React.useState('')
  const [liteConfirmRaw, setLiteConfirmRaw] = React.useState(false)
  React.useLayoutEffect(() => {
    canvasActiveRef.current = canvasActive
    return () => { canvasActiveRef.current = false }
  }, [canvasActive])

  // 承载区矩形上报：渲染页 CSS 像素 → 主进程换算物理像素，实时跟随窗口缩放。
  React.useEffect(() => {
    const node = dockRef.current
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    const report = () => {
      const box = node.getBoundingClientRect()
      const next = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
      rectRef.current = next
      setRectReady(true)
      try {
        globalThis.concertoDesktop?.reportDockRect?.({ agentId: agent?.id, rect: next })
      } catch { /* 原生桥可选 */ }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(node)
    return () => observer.disconnect()
  }, [agent?.id])

  React.useEffect(() => {
    manualDetachedRef.current = false
  }, [agent?.id])

  const nativeBridge = hasNativeBridge()
  const pidsKey = Array.isArray(agent?.pids) ? agent.pids.join(',') : ''
  const canAttempt = shouldAttemptDock({ canvasActive, hasBridge: nativeBridge, agent })

  // 自动贴合：具体 Agent 工作区就绪后，把该 Agent 的真实窗口填满右侧画布。
  React.useEffect(() => {
    if (launchBusyRef.current || manualDetachedRef.current) return undefined
    if (!canvasActive) return undefined
    if (!nativeBridge) { setDockStatus('unsupported'); return undefined }
    if (!canAttempt) { setDockStatus('idle'); return undefined }
    const current = rectRef.current
    if (!current || current.width <= 0 || current.height <= 0) return undefined
    let cancelled = false
    setDockStatus('docking')
    dockDesktopAgent({
      agentId: agent.id,
      action: 'dock',
      rect: current,
      pids: Array.isArray(agent.pids) ? agent.pids : [],
      processNames: Array.isArray(agent.processNames) ? agent.processNames : [],
      scaleFactor: globalThis.devicePixelRatio || 1,
    }).then((out) => {
      if (cancelled) return
      if (out?.ok) {
        setDockStatus('docked')
        setDockMessage('')
      } else {
        setDockStatus(out?.code === 'unsupported' ? 'unsupported' : 'not_found')
        setDockMessage(dockErrorText(out?.detail || out?.code || ''))
      }
    }).catch((error) => {
      if (cancelled) return
      setDockStatus('error')
      setDockMessage(dockErrorText(error))
    })
    return () => { cancelled = true }
  }, [canvasActive, nativeBridge, canAttempt, agent?.id, agent?.running, pidsKey, rectReady])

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

  const launchTarget = agent?.launchPath || agent?.executablePath || ''
  const nativePane = agent?.nativeEmbedding === true
  const canLaunch = agent?.windowsAppId
    ? agent.windowsAppInstalled === true
    : nativePane ? agent.launchable === true : Boolean(launchTarget) && agent?.launchable !== false
  const desktopAppMissing = nativePane && !canLaunch
  const run = agentRunState(agent)
  const hint = needsConfigHint(agent)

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

  const dockPayload = () => ({
    agentId: agent?.id,
    action: 'dock',
    rect: rectRef.current ?? { x: 0, y: 0, width: 0, height: 0 },
    pids: Array.isArray(agent?.pids) ? agent.pids : [],
    processNames: Array.isArray(agent?.processNames) ? agent.processNames : [],
    scaleFactor: globalThis.devicePixelRatio || 1,
  })

  const runDock = async (action) => {
    if (!agent?.id || dockBusy) return
    if (!nativeBridge) {
      setDockMessage('窗口贴合需要 Electron 桌面运行；浏览器调试不会操作任何系统窗口')
      return
    }
    setDockBusy(action)
    setDockMessage('')
    try {
      if (action === 'undock') {
        manualDetachedRef.current = true
        const out = await undockDesktopAgent(agent.id)
        if (!out?.ok) throw new Error(out?.detail || out?.code || '脱离失败')
        setDockStatus('detached')
        setDockMessage('已脱离贴合并还原原窗口位置')
        onNotice?.('已脱离贴合')
        return
      }
      manualDetachedRef.current = false
      const out = await dockDesktopAgent(dockPayload())
      if (!out?.ok) throw new Error(out?.detail || out?.code || '窗口贴合失败')
      setDockStatus('docked')
      const message = `已贴合 ${out.window?.processName ?? agent.id}`
      setDockMessage(message)
      onNotice?.(message)
    } catch (error) {
      setDockStatus('error')
      setDockMessage(dockErrorText(error))
    } finally {
      setDockBusy('')
    }
  }

  const launchAndDock = async () => {
    if (!agent?.id || launchBusy) return
    if (!nativeBridge) {
      setLaunchNote('窗口贴合需要 Electron 桌面运行；浏览器调试无法拉起或贴合系统窗口')
      return
    }
    if (!canLaunch) {
      setLaunchNote('未找到可启动的桌面端可执行文件')
      return
    }
    launchBusyRef.current = true
    manualDetachedRef.current = false
    setLaunchBusy(true)
    setDockStatus('launching')
    setLaunchNote(`正在启动 ${agent.name ?? agent.id}…`)
    try {
      const out = await launchDesktopAgent({
        agentId: agent.id,
        ...(nativePane ? {} : { executablePath: launchTarget, processNames: agent.processNames }),
      })
      if (!out?.ok) {
        setDockStatus('error')
        setLaunchNote(dockErrorText(out?.detail || out?.code || '启动失败'))
        return
      }
      if (!canvasActiveRef.current) return
      setLaunchNote(`已启动 ${agent.name ?? agent.id}，等待窗口出现…`)
      const deadline = Date.now() + DESKTOP_WINDOW_WAIT_MS
      while (canvasActiveRef.current) {
        const docked = await dockDesktopAgent(dockPayload())
        if (!canvasActiveRef.current) return
        if (docked?.ok) {
          setDockStatus('docked')
          setLaunchNote('')
          onNotice?.(`已打开 ${agent.name ?? agent.id}`)
          return
        }
        if (nativePane && docked?.code === 'embed_failed') {
          setDockStatus('error')
          setLaunchNote(docked.detail || '桌面窗口无法在工作台中打开')
          return
        }
        if (Date.now() >= deadline) {
          setDockStatus('not_found')
          setLaunchNote('桌面应用还没显示窗口。窗口出现后可点「重试打开」。')
          return
        }
        await delay(DOCK_POLL_MS)
      }
    } catch (error) {
      setDockStatus('error')
      setLaunchNote(dockErrorText(error))
    } finally {
      launchBusyRef.current = false
      setLaunchBusy(false)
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

  const dockEmptyTitle = desktopAppMissing
    ? '未检测到桌面 App'
    : dockStatus === 'docking'
    ? '正在打开窗口…'
    : dockStatus === 'launching'
      ? '正在启动桌面端…'
      : '等待桌面窗口'

  return (
    <section className="cc-agentview" data-concerto-agent-view={`${mode}:${agent?.id ?? ''}`} aria-label={`${agent?.name ?? agent?.id} 工作区`}>
      <div className="cc-agentview-toolbar" data-concerto-agent-toolbar="true">
        <div className="cc-agentview-identity">
          <AgentGlyph agentId={agent?.id} avatar={agent?.avatar} connector={agent?.connectorId} roleKind={roleKind} size={28} state={state} />
          <strong className="cc-agentview-name">{projectConversation ? project.name : (agent?.name ?? agent?.id)}</strong>
          {projectConversation && <span className="cc-badge">默认接话 · {agent?.name ?? agent?.id}</span>}
          <span className="cc-run-state" data-state={run.key} data-concerto-run-state="true">
            <span className="cc-run-dot" aria-hidden="true" />
            {run.label}
          </span>
          {mode === 'project' && roleKind ? (
            <span className="cc-badge">{roleKind === 'commander' ? '指挥者' : (roleKind === 'reviewer' ? '审查者' : '工作者')}</span>
          ) : null}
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
        <div className="cc-agentview-actions">
          {agent?.id === 'opencode' && <NativeMcpControl agentId={agent.id} />}
          {surfaceMode === 'session' && !agent?.customConnector && typeof onConfigureProtocol === 'function' ? (
            <button
              type="button"
              className="cc-ghost-btn"
              data-concerto-action="toolbar-configure-protocol"
              title="配置或切换此 Agent 的本地 ACP / CLI / OpenAI 兼容 API 协议入口"
              onClick={() => onConfigureProtocol(agent)}
            >
              {agent?.protocolBinding ? '已绑协议' : '配置协议'}
            </button>
          ) : null}
          {mode !== 'project' && agent?.unifiedSession && agent?.nativeEmbedding !== false ? (
            surfaceMode === 'session' ? (
              <button
                type="button"
                className="cc-ghost-btn"
                data-concerto-action="switch-native-app"
                title="可选切换到原厂桌面应用窗口（默认始终停留在统一协议会话）"
                onClick={() => onChangeSurfaceMode?.('native')}
              >
                原厂应用
              </button>
            ) : (
              <button
                type="button"
                className="cc-primary-btn"
                data-concerto-action="switch-unified-session"
                title="返回 Concerto 统一协议会话"
                onClick={() => onChangeSurfaceMode?.('session')}
              >
                返回统一会话
              </button>
            )
          ) : null}
          {agent?.customConnector && mode === 'hub' && typeof onDeleteCustomAgent === 'function' ? (
            <button
              type="button"
              className="cc-ghost-btn"
              data-concerto-action="delete-custom-agent"
              title="删除此自定义 ACP / CLI 接入"
              onClick={() => onDeleteCustomAgent(agent)}
            >
              移除接入
            </button>
          ) : null}
          {surfaceMode !== 'session' ? (
            <>
              <button type="button" className="cc-ghost-btn" data-concerto-action="dock" disabled={Boolean(dockBusy) || !nativeBridge} title={nativeBridge ? '把真实窗口重新贴合到承载区（保持原生焦点与输入法）' : '仅 Electron 桌面可用'} onClick={() => runDock('dock')}>
                {dockBusy === 'dock' ? '贴合中…' : '重新贴合'}
              </button>
              <button type="button" className="cc-ghost-btn" data-concerto-action="undock" disabled={Boolean(dockBusy) || !nativeBridge} onClick={() => runDock('undock')}>
                脱离
              </button>
            </>
          ) : null}
          {surfaceMode !== 'session' && mode === 'hub' ? (
            <button type="button" className="cc-primary-btn" data-concerto-action="launch-and-dock" disabled={launchBusy || !canLaunch} title={canLaunch ? '打开桌面 App' : '未找到可启动的桌面 App'} onClick={launchAndDock}>
              {launchBusy ? '启动中…' : '启动'}
            </button>
          ) : null}
          {surfaceMode !== 'session' && mode === 'project' ? (
            <button type="button" className="cc-ghost-btn" data-concerto-action="wake" disabled={wakeBusy} onClick={wakeAgent}>
              {wakeBusy ? '唤醒中…' : '轻唤醒'}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="cc-drawer-toggle"
          data-concerto-action="toggle-config"
          aria-expanded={configOpen}
          onClick={onToggleConfig}
        >
          配置与连接
          {hint ? <span className="cc-drawer-dot" aria-hidden="true" data-concerto-config-hint="true" /> : null}
        </button>
      </div>

      <div className="cc-agentview-canvas">
        {surfaceMode === 'session' ? (
          <div
            className="cc-session-workspace"
            data-concerto-session-workspace={mode}
          >
            <div className="cc-session-main">
              <UnifiedSessionPane
                mode={mode}
                agent={agent}
                project={project}
                roleKind={roleKind}
                selectedConversationId={selectedConversationId}
                projectConversation={projectConversation}
                mentionCandidates={mentionCandidates}
                onProjectSessions={onProjectSessions}
                configOpen={configOpen}
                modalOpen={modalOpen}
                onConfigureProtocol={onConfigureProtocol}
                onOpenNativeApp={mode !== 'project' && agent?.nativeEmbedding !== false ? () => onChangeSurfaceMode?.('native') : null}
                onOpenProjectSession={onOpenProjectSession}
                onCreateProject={onCreateProject}
                snapshot={snapshot}
                members={members}
                onRefreshProject={onRefreshProject}
                onProjectChanged={onProjectChanged}
                onNotice={onNotice}
              />
            </div>
          </div>
        ) : (
        <div className="cc-dock" ref={dockRef} data-concerto-dock="agent" data-docked={dockStatus === 'docked' ? 'true' : 'false'}>
          {dockStatus === 'docked' ? null : (
            <div className="cc-dock-empty" data-concerto-dock-empty="true">
              <p className="cc-dock-empty-title">{dockEmptyTitle}</p>
              <p className="cc-empty-note">
                {desktopAppMissing
                  ? '安装该 Agent 的 Windows 桌面版后，从「配置与连接」重新扫描。'
                  : dockStatus === 'unsupported'
                  ? '当前是浏览器调试壳：真实窗口贴合仅在打包后的 Electron 桌面可用。'
                  : (dockStatus === 'docking' || dockStatus === 'launching'
                    ? '承载区布局就绪后会自动把真实窗口填满这块画布。'
                    : '选中这个 Agent 后，若它正在运行，Concerto 会自动把它的真实窗口填满右侧画布。')}
              </p>
              <div className="cc-chips">
                {canLaunch ? (
                  <button type="button" className="cc-primary-btn" data-concerto-action="launch-and-dock" disabled={launchBusy} onClick={launchAndDock}>
                    {launchBusy ? '正在打开…' : `打开 ${agent?.name ?? agent?.id ?? ''}`}
                  </button>
                ) : null}
                {nativeBridge && !desktopAppMissing ? (
                  <button type="button" className="cc-ghost-btn" data-concerto-action="dock" disabled={Boolean(dockBusy)} onClick={() => runDock('dock')}>
                    {dockBusy === 'dock' ? '正在打开…' : (nativePane ? '重试打开' : '重新贴合')}
                  </button>
                ) : null}
              </div>
              {launchNote ? <span className="cc-inline-hint" role="status" data-concerto-launch-note="true">{launchNote}</span> : null}
              {dockMessage ? <span className="cc-inline-hint" role="status" data-concerto-dock-message="true">{dockMessage}</span> : null}
            </div>
          )}
        </div>
        )}
      </div>

      {mode === 'project' && project?.runId ? (
        <div className="cc-collab" data-concerto-collab-bar="true" data-collapsed={collabOpen ? 'false' : 'true'}>
          <div className="cc-collab-head">
            <span className="cc-collab-title">实时协作</span>
            <span className="cc-collab-task">{task ? `${task.title ?? task.taskId ?? ''} · ${task.viewState || task.state}` : '等待指挥者分派'}</span>
            {isLiteAgent ? <span className="cc-badge" data-kind="lite">轻回流</span> : null}
            <button type="button" className="cc-ghost-btn cc-collab-toggle" onClick={() => setCollabOpen((prev) => !prev)}>
              {collabOpen ? '收起' : '展开'}
            </button>
          </div>
          {collabOpen ? (
            <>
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
            </>
          ) : null}
        </div>
      ) : null}

      {configOpen ? (
        <aside className="cc-config-drawer" data-concerto-config-drawer="true" aria-label="配置与连接">
          <div className="cc-config-drawer-head">
            <strong>配置与连接</strong>
            <button type="button" className="cc-ghost-btn" onClick={onToggleConfig}>关闭</button>
          </div>
          <div className="cc-config-drawer-body">
            <AgentLocalPanel key={agent?.id ?? 'none'} agent={agent} hub={hub} onNotice={onNotice} onChanged={onDiscoveryChanged} />
            <div className="cc-config-section">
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
            {mode === 'hub' && agent?.capabilities ? (
              <div className="cc-config-section">
                <div className="cc-kv">
                  <dt>类别</dt><dd>{categoryLabel(agent?.category)}</dd>
                  <dt>接口</dt><dd>{agent?.capabilities?.mcp ? 'MCP' : (agent?.capabilities?.protocol ? '协议' : (agent?.capabilities?.codeWorkspace ? '本地工作区 + 轻回流' : '仅对话'))}</dd>
                  <dt>连接器</dt><dd>{agent?.connectorId ? (agent.connectorAvailable === false
                    ? protocolProbeLabel({ ok: false, code: 'binary_missing', detail: agent.connectorBlockedReason })
                    : (agent.connectorProbe ? protocolProbeLabel(agent.connectorProbe) : (agent.connectorReady ? `${agent.connectorId} 已接入，待协议握手` : `${agent.connectorId} 未就绪`))) : (agent?.capabilities?.mcp ? '本地 MCP Hub' : '轻回流（提示词带入 + 结构化交卷）')}</dd>
                  <dt>触发顺序</dt><dd>{(agent?.triggerOrder ?? []).join(' → ') || '—'}</dd>
                </div>
              </div>
            ) : null}
          </div>
        </aside>
      ) : null}
    </section>
  )
}
