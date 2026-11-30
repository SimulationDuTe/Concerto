/**
 * 分级安全轻唤醒触发引擎（Phase 3）。
 *
 * 保留 Phase 1 契约：plan(agentId) / describe(agentId) / fire(input)，
 * 把 fire 从 phase2_stub 升级为真正的三级安全触发：
 *
 *   第 0 关：全局「暂停自动唤醒」熔断 —— 暂停中零副作用立刻返回 automation_paused；
 *   优先级 1：protocol —— 已注册协议连接器回调，零 UI 接触；
 *   优先级 2：cdp      —— Node 22+ 原生 fetch + WebSocket，向页面输入框 Runtime.evaluate 注入短词，零焦点零剪贴板；
 *   优先级 3：uia      —— win32_bridge.pasteAndSubmit 三道安全门兜底（身份核验 / 800ms 空闲门 / 剪贴板快照还原）。
 *
 * 唤醒词永远是极短一句（≤ 180 字），绝不粘贴长文。
 */
import { buildAgentCatalog } from './agent_catalog.mjs'

const CHANNEL_LABEL = Object.freeze({
  protocol: '协议直连（ACP / app-server）',
  cdp: 'CDP 调试端口（无焦点注入）',
  uia: 'UIA 键鼠模拟（三道安全门）',
})

export const WAKE_PROMPT_MAX_CHARS = 180
export const STALE_SUBMISSION_DEFAULT_MS = 5 * 60 * 1000

const PROJECT_NAME_FALLBACK = '当前项目'

const clipText = (value, max = 80) => {
  const text = String(value ?? '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 构建极短唤醒词：只发一句指令，绝不粘贴长文。
 * @param {{kind?:string, agentId?:string, projectName?:string, taskId?:string}} input
 */
export function buildWakePrompt({ kind = 'pull_task', projectName = '', taskId = '' } = {}) {
  const name = clipText(projectName || PROJECT_NAME_FALLBACK, 48)
  const task = clipText(taskId || '(待派发)', 48)
  if (kind === 'steer') {
    return `[Concerto 插话] 用户对任务 ${task} 有补充指示，请调用 concerto_get_steers 查看并按新要求继续。`
  }
  if (kind === 'nudge_submit') {
    return `[Concerto 提醒] 任务 ${task} 检测到变更但尚未交卷，请调用 concerto_submit_result 提交结构化结果。`
  }
  return `[Concerto] 项目「${name}」已派发任务 ${task}，请立即调用 concerto_pull_task 获取契约与目录并开始执行。`
}

/** CDP 注入表达式：找到输入框，写短词并回车，全程不碰剪贴板、不抢焦点。 */
export function buildCdpExpression(prompt) {
  const text = JSON.stringify(String(prompt ?? ''))
  return `(() => {
  const text = ${text};
  const isEditable = (node) => Boolean(node) && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' || node.isContentEditable === true);
  const candidates = [document.activeElement, ...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"], [role="textbox"]')];
  const usable = (node) => isEditable(node) && !node.disabled && !node.readOnly;
  const el = candidates.find((node) => usable(node) && node.offsetParent !== null) || candidates.find(usable);
  if (!el) return { ok: false, reason: 'no_input' };
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, text); else el.value = text;
  } else {
    el.textContent = text;
  }
  try {
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } catch (error) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const press = (type) => el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  press('keydown'); press('keypress'); press('keyup');
  return { ok: true, length: text.length };
})()`
}

/**
 * 通过本地 CDP 端口向页面目标注入短词（无焦点、无剪贴板）。
 * 依赖 Node 22+ 原生 fetch / WebSocket，不新增任何 npm 依赖。
 */
export async function sendPromptViaCdp({
  port,
  prompt,
  host = '127.0.0.1',
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const numericPort = Number(port)
  if (!Number.isInteger(numericPort) || numericPort <= 0) return { ok: false, code: 'cdp_not_configured' }
  if (typeof fetchImpl !== 'function') return { ok: false, code: 'cdp_unsupported', detail: 'fetch unavailable' }
  if (typeof WebSocketImpl !== 'function') return { ok: false, code: 'cdp_unsupported', detail: 'WebSocket unavailable' }

  let targets
  try {
    const response = await fetchImpl(`http://${host}:${numericPort}/json`, {
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    if (!response?.ok) return { ok: false, code: 'cdp_unreachable', detail: `HTTP ${response?.status ?? 'unknown'}` }
    targets = await response.json()
  } catch (error) {
    return { ok: false, code: 'cdp_unreachable', detail: String(error?.message || error) }
  }
  const list = Array.isArray(targets) ? targets : (Array.isArray(targets?.targets) ? targets.targets : [])
  const page = list.find((item) => item?.type === 'page' && typeof item.webSocketDebuggerUrl === 'string')
    ?? list.find((item) => typeof item?.webSocketDebuggerUrl === 'string')
  if (!page) return { ok: false, code: 'cdp_no_page' }

  const expression = buildCdpExpression(prompt)
  let socket
  try {
    socket = new WebSocketImpl(page.webSocketDebuggerUrl)
  } catch (error) {
    return { ok: false, code: 'cdp_ws_error', detail: String(error?.message || error) }
  }

  return await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.close() } catch { /* ignore */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, code: 'cdp_timeout' }), timeoutMs)
    timer.unref?.()
    socket.onopen = () => {
      try {
        socket.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }))
      } catch (error) {
        finish({ ok: false, code: 'cdp_send_failed', detail: String(error?.message || error) })
      }
    }
    socket.onerror = () => finish({ ok: false, code: 'cdp_ws_error' })
    socket.onclose = () => finish({ ok: false, code: 'cdp_closed' })
    socket.onmessage = (event) => {
      let message
      try { message = JSON.parse(String(event?.data ?? '')) } catch { return }
      if (message?.id !== 1) return
      if (message.error) return finish({ ok: false, code: 'cdp_error', detail: message.error.message })
      if (message.result?.exceptionDetails) {
        return finish({ ok: false, code: 'cdp_eval_failed', detail: message.result.exceptionDetails.text })
      }
      const value = message.result?.result?.value
      if (value && value.ok === false) return finish({ ok: false, code: 'cdp_no_input', detail: value.reason })
      finish({ ok: true, channel: 'cdp', targetId: page.id ?? null, injectedChars: value?.length ?? String(prompt ?? '').length })
    }
  })
}

/**
 * 防模型忘交卷兜底：结合 MCP Hub 心跳与运行中任务耗时，标出 staleWarning。
 *
 * @param {object} input
 * @param {Array<{projectId:string,name?:string,runId?:string}>} input.projects
 * @param {{getStatus:Function}} input.runtime
 * @param {{lastSeenOf?:Function}} [input.mcpHub]
 * @param {number} [input.staleAfterMs]
 * @param {Function} [input.now]
 */
export function checkStaleSubmissions({
  projects = [],
  runtime,
  mcpHub = null,
  staleAfterMs = STALE_SUBMISSION_DEFAULT_MS,
  now = Date.now,
} = {}) {
  const at = now()
  const warnings = []
  if (!runtime || typeof runtime.getStatus !== 'function') {
    return { ok: true, checkedAt: new Date(at).toISOString(), staleAfterMs, warnings, staleAgentIds: [] }
  }
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project?.runId) continue
    let snapshot
    try { snapshot = runtime.getStatus(project.runId) } catch { continue }
    if (!snapshot) continue
    for (const task of snapshot.tasks ?? []) {
      if (!['running', 'review'].includes(task.state)) continue
      if (!task.memberId) continue
      // An MCP execution that no member has claimed cannot owe a submission yet.
      if (task.claimState === 'awaiting_claim') continue
      const lastSeenAt = typeof mcpHub?.lastSeenOf === 'function' ? mcpHub.lastSeenOf(task.memberId) : null
      const silentMs = lastSeenAt ? Math.max(0, at - Date.parse(lastSeenAt)) : null
      const mcpSilent = !lastSeenAt || (Number.isFinite(silentMs) && silentMs > staleAfterMs)
      const uncommitted = Array.isArray(task.worktree?.uncommittedFiles) ? task.worktree.uncommittedFiles.length : 0
      if (!mcpSilent && uncommitted === 0) continue
      warnings.push({
        agentId: task.memberId,
        projectId: project.projectId,
        projectName: project.name ?? project.projectId,
        taskId: task.taskId,
        taskTitle: task.title ?? '',
        state: task.state,
        lastSeenAt,
        silentMs,
        reason: mcpSilent ? (lastSeenAt ? 'mcp_silent' : 'no_mcp_report') : 'uncommitted_worktree',
        uncommittedFiles: uncommitted,
      })
    }
  }
  return {
    ok: true,
    checkedAt: new Date(at).toISOString(),
    staleAfterMs,
    warnings,
    staleAgentIds: [...new Set(warnings.map((item) => item.agentId))],
  }
}

const normalizeAgentId = (agentId) => (typeof agentId === 'string' ? agentId.trim() : '')

export function createTriggerEngine({
  agentLease = null,
  catalog = buildAgentCatalog(),
  bridge = null,
  protocol = null,
  cdp = null,
  automationPaused = null,
  now = Date.now,
} = {}) {
  const agents = Array.isArray(catalog) ? catalog : []
  const cdpConfig = cdp && typeof cdp === 'object' ? cdp : {}
  const findAgent = (agentId) => {
    const id = normalizeAgentId(agentId)
    if (!id) return null
    return agents.find((item) => item.id === id) ?? null
  }

  const isPaused = async () => {
    if (typeof automationPaused === 'function') return (await automationPaused()) === true
    return automationPaused === true
  }

  const channelReady = (agent, channel) => {
    if (!agent) return false
    if (channel === 'protocol') return agent.capabilities?.protocol === true
    if (channel === 'cdp') return agent.capabilities?.mcp === true || agent.capabilities?.codeWorkspace === true
    if (channel === 'uia') return Boolean(bridge?.supported) || agent.capabilities?.mcp !== true
    return false
  }

  const plan = (agentId) => {
    const agent = findAgent(agentId)
    if (!agent) return { ok: false, code: 'not_found', detail: `agent "${agentId}" is not in catalog` }
    const lease = agentLease?.leaseOf?.(agent.id) ?? null
    const order = (agent.triggerOrder ?? []).map((channel) => ({
      channel,
      label: CHANNEL_LABEL[channel] ?? channel,
      ready: channelReady(agent, channel),
      detail: lease
        ? `单实例租约归项目 ${lease.projectId}，需等待释放`
        : (channelReady(agent, channel) ? 'Phase 3 分级触发已接入' : '当前端不支持该通道'),
    }))
    return {
      ok: true,
      agentId: agent.id,
      phase: 3,
      order,
      lease,
      ready: order.some((item) => item.ready),
    }
  }

  const protocolFor = (agent) => {
    if (typeof protocol === 'function') return protocol
    if (protocol && typeof protocol[agent?.id] === 'function') return protocol[agent.id]
    return null
  }

  const cdpPortFor = (agent, explicitPort) => {
    if (Number.isInteger(Number(explicitPort)) && Number(explicitPort) > 0) return Number(explicitPort)
    const byAgent = cdpConfig.ports?.[agent?.id] ?? cdpConfig[agent?.id]
    if (Number.isInteger(Number(byAgent)) && Number(byAgent) > 0) return Number(byAgent)
    if (Number.isInteger(Number(cdpConfig.defaultPort)) && Number(cdpConfig.defaultPort) > 0) return Number(cdpConfig.defaultPort)
    return null
  }

  const fire = async ({
    agentId,
    kind = 'pull_task',
    projectId = null,
    projectName = '',
    taskId = '',
    cdpPort = null,
    pids = [],
    idleThresholdMs = 800,
    maxWaitIdleMs = 3000,
    submitKey = 'enter',
    intent = '',
  } = {}) => {
    // 第 0 关：全局一键熔断，零副作用直接拒绝
    if (await isPaused()) {
      return { ok: false, code: 'automation_paused', detail: '全局「暂停自动唤醒」熔断中，请先恢复再触发', agentId: normalizeAgentId(agentId) }
    }
    const agent = findAgent(agentId)
    if (!agent) return { ok: false, code: 'not_found', detail: `agent "${agentId}" is not in catalog` }

    const prompt = buildWakePrompt({ kind, projectName, taskId })
    if (prompt.length > WAKE_PROMPT_MAX_CHARS) {
      return { ok: false, code: 'prompt_too_long', detail: `wake prompt ${prompt.length} chars exceeds ${WAKE_PROMPT_MAX_CHARS}` }
    }
    const order = (agent.triggerOrder?.length ? agent.triggerOrder : ['protocol', 'cdp', 'uia'])
      .filter((channel) => ['protocol', 'cdp', 'uia'].includes(channel))
    const attempts = []
    const base = { agentId: agent.id, kind, prompt, promptLength: prompt.length }

    for (const channel of order) {
      if (channel === 'protocol') {
        const sender = protocolFor(agent)
        if (!sender) {
          attempts.push({ channel, ok: false, code: 'protocol_unavailable' })
          continue
        }
        try {
          const out = await sender({ agentId: agent.id, agent, prompt, kind, projectId, taskId, intent })
          if (out?.ok) {
            return { ...base, ok: true, channel: 'protocol', delivery: out, attempts }
          }
          attempts.push({ channel, ok: false, code: out?.code || 'protocol_failed', detail: out?.detail })
        } catch (error) {
          attempts.push({ channel, ok: false, code: 'protocol_error', detail: String(error?.message || error) })
        }
        continue
      }

      if (channel === 'cdp') {
        const port = cdpPortFor(agent, cdpPort)
        if (!port) {
          attempts.push({ channel, ok: false, code: 'cdp_not_configured' })
          continue
        }
        const transport = typeof cdpConfig.transport === 'function' ? cdpConfig.transport : sendPromptViaCdp
        try {
          const out = await transport({ port, prompt, agentId: agent.id, projectId, taskId, kind, agent })
          if (out?.ok) {
            return { ...base, ok: true, channel: 'cdp', port, delivery: out, attempts }
          }
          attempts.push({ channel, ok: false, code: out?.code || 'cdp_failed', detail: out?.detail })
        } catch (error) {
          attempts.push({ channel, ok: false, code: 'cdp_error', detail: String(error?.message || error) })
        }
        continue
      }

      // uia：三道安全门兜底
      if (!bridge?.supported) {
        attempts.push({ channel, ok: false, code: 'unsupported' })
        continue
      }
      try {
        const found = await bridge.findWindow({ pids, processNames: agent.processNames ?? [] })
        if (!found?.ok || !found.window) {
          attempts.push({ channel, ok: false, code: found?.code || 'window_not_found', detail: found?.detail })
          continue
        }
        const out = await bridge.pasteAndSubmit({
          hwnd: found.window.hwnd,
          expectedProcessNames: agent.processNames ?? [],
          text: prompt,
          idleThresholdMs,
          maxWaitIdleMs,
          submitKey,
        })
        if (out?.ok) {
          return { ...base, ok: true, channel: 'uia', window: found.window, delivery: out, attempts }
        }
        attempts.push({ channel, ok: false, code: out?.code || 'uia_failed', detail: out?.detail })
      } catch (error) {
        attempts.push({ channel, ok: false, code: 'uia_error', detail: String(error?.message || error) })
      }
    }

    const last = attempts[attempts.length - 1] ?? null
    return {
      ...base,
      ok: false,
      code: last?.code || 'no_channel',
      detail: last?.detail || '所有可用通道均未送达；未对桌面做任何强行输入',
      attempts,
    }
  }

  return {
    plan,
    describe(agentId) {
      const agent = findAgent(agentId)
      if (!agent) return { ok: false, code: 'not_found', detail: `agent "${agentId}" is not in catalog` }
      return {
        ok: true,
        agentId: agent.id,
        name: agent.name,
        phase: 3,
        capabilities: { ...agent.capabilities },
        channels: (agent.triggerOrder ?? []).map((channel) => ({
          channel,
          label: CHANNEL_LABEL[channel] ?? channel,
          ready: channelReady(agent, channel),
        })),
      }
    },
    fire,
    checkStaleSubmissions(input = {}) {
      return checkStaleSubmissions({ ...input, now: input.now ?? now })
    },
  }
}
