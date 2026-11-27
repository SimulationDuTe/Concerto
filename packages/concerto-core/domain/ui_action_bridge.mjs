/**
 * 团队界面动作 → Agent 实时响应闭环（Reactive Action Bridge）纯逻辑层。
 *
 * 界面上的“哑动作”（解除阻塞、恢复暂停、留审查意见、改共编验收清单）本身是幂等的
 * 用户意图，但 Agent 不会自动知道。这里做两件事：
 *
 * 1. 按 key 防抖合并：连续勾选/连续留评在 debounceMs 窗口内只唤醒一次，
 *    绝不高频刷屏打断指挥者或执行成员的当前回合。
 * 2. 把合并后的动作拼装成低噪音、可执行的唤醒指令（明确要求先查状态再响应）。
 *
 * 本模块零 DSH import、无 React/DOM 依赖，便于 node:test 直接导入验证。
 */

export const UI_ACTION_DEBOUNCE_MS = 1500
export const UI_ACTION_MAX_ACTIONS = 6
export const UI_ACTION_DETAIL_MAX = 500
export const UI_ACTION_PROMPT_MAX = 8000

export const UI_ACTION_KINDS = Object.freeze({
  unblock: '任务解除阻塞',
  resume: '团队恢复运行',
  adjudicate: '未知执行裁决',
  review_feedback: '用户审查意见',
  checklist_edited: '用户修改共编验收成果',
})

const TYPE_HINTS = {
  unblock: '该任务已可派发：请确认依赖与成员空闲后派发，或向用户说明阻塞原因。',
  resume: '团队已恢复运行：请把已就绪的任务派发出去，并继续推进剩余工作。',
  adjudicate: '用户已在团队页完成裁决：请立刻依据新任务状态重新派发该任务或推进后续依赖流水线，无需等待用户在对话页重复确认。',
  review_feedback: '这是用户新增或补交的审查意见：请逐条处理（修订、返工或说明为何不采纳）。',
  checklist_edited: '用户直接修改了验收清单/表格/图表/脑图：请按修改后的口径调整交付与验收。',
}

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 把合并后的界面动作列表拼成一条唤醒消息。
 * 无动作时返回空串，调用方据此跳过唤醒，避免给 Agent 塞空消息。
 */
export function formatUiActionWakePrompt(actions) {
  const list = (Array.isArray(actions) ? actions : [])
    .filter((item) => item && typeof item === 'object')
    .slice(0, UI_ACTION_MAX_ACTIONS)
  if (list.length === 0) return ''
  const lines = [
    '[Concerto 界面动作唤醒] 用户在团队页完成了以下操作。请先调用 get_team_status，必要时调用 get_task 核对最新事实，再逐条做出响应：',
  ]
  list.forEach((action, index) => {
    const kind = collapse(action.type) || 'unknown'
    const label = UI_ACTION_KINDS[kind] || kind
    const target = collapse(action.taskId)
    const title = collapse(action.taskTitle)
    const who = target ? `${target}${title ? `「${title}」` : ''}` : '当前运行'
    const summary = truncate(collapse(action.summary), UI_ACTION_DETAIL_MAX)
    const detail = truncate(collapse(action.detail), UI_ACTION_DETAIL_MAX)
    lines.push(`${index + 1}. [${kind}] ${label} · ${who}${summary ? `：${summary}` : ''}`)
    if (detail && detail !== summary) lines.push(`   详情：${detail}`)
    const hint = TYPE_HINTS[kind]
    if (hint) lines.push(`   → ${hint}`)
  })
  lines.push('请在回复中说明每一条操作的处理结果；不要重复用户已经完成的修改。')
  const text = lines.join('\n')
  return text.length > UI_ACTION_PROMPT_MAX ? `${text.slice(0, UI_ACTION_PROMPT_MAX)}…` : text
}

/**
 * 界面动作该唤醒谁：把“尊重用户暂停 / 已结项 / 卸载 / 有无活跃成员”的策略收敛成纯函数，
 * 让每个入口都走同一套判定，避免某个入口在暂停态偷偷越权唤醒 Agent。
 */
export function resolveUiWakeTarget({ action, paused = false, goalCompletion = false, disposing = false, hostedMemberSessionId = '' } = {}) {
  if (disposing) return 'none'
  if (goalCompletion) return 'none'
  if (paused && action !== 'resume') return 'skipped_paused'
  if (hostedMemberSessionId) return 'member'
  return 'commander'
}

/** 前端轻回执：把服务端 agentWake 事实翻译成一句人话；none/skipped_paused 不打扰用户。 */
export function describeAgentWakeNotice(wake) {
  if (wake === 'cascaded') return '⚡ 已自动接力派发就绪任务'
  if (wake === 'woke_commander' || wake === 'scheduled_commander') return '✓ 已通知指挥者响应本次操作'
  if (wake === 'notified_member' || wake === 'scheduled_member') return '✓ 已通知执行成员同步变更'
  return ''
}

/**
 * 防抖合并器。key 用来区分“哪个任务/哪次运行”的动作，不同 key 各自独立计时。
 * onFlush(key, actions) 允许返回 Promise；异常不会冒泡成 unhandled rejection。
 */
export function createUiActionBridge({
  debounceMs = UI_ACTION_DEBOUNCE_MS,
  onFlush = null,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  onError = null,
} = {}) {
  const delay = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : UI_ACTION_DEBOUNCE_MS
  const pending = new Map()
  let disposed = false

  function schedule(key, action) {
    if (disposed) return false
    const id = collapse(key)
    if (!id || !action || typeof action !== 'object') return false
    const bucket = pending.get(id) ?? { actions: [], timer: null }
    bucket.actions.push({ ...action })
    if (bucket.actions.length > UI_ACTION_MAX_ACTIONS) {
      bucket.actions.splice(0, bucket.actions.length - UI_ACTION_MAX_ACTIONS)
    }
    if (bucket.timer) clearTimer(bucket.timer)
    bucket.timer = setTimer(() => {
      if (disposed) return
      const current = pending.get(id)
      if (!current) return
      pending.delete(id)
      const actions = current.actions
      if (actions.length === 0) return
      try {
        const out = typeof onFlush === 'function' ? onFlush(id, actions) : null
        if (out && typeof out.then === 'function') {
          out.then(null, (error) => onError?.(error))
        }
      } catch (error) {
        onError?.(error)
      }
    }, delay)
    bucket.timer?.unref?.()
    pending.set(id, bucket)
    return true
  }

  /** 立即冲刷某个 key 的待处理动作（测试与卸载路径用，不等防抖窗口）。 */
  function flush(key) {
    const id = collapse(key)
    const bucket = pending.get(id)
    if (!bucket) return []
    if (bucket.timer) clearTimer(bucket.timer)
    pending.delete(id)
    const actions = bucket.actions
    if (actions.length > 0 && typeof onFlush === 'function' && !disposed) {
      try {
        const out = onFlush(id, actions)
        if (out && typeof out.then === 'function') out.then(null, (error) => onError?.(error))
      } catch (error) {
        onError?.(error)
      }
    }
    return actions
  }

  function dispose() {
    disposed = true
    for (const bucket of pending.values()) {
      if (bucket.timer) clearTimer(bucket.timer)
    }
    pending.clear()
  }

  return {
    schedule,
    flush,
    dispose,
    pendingKeys: () => [...pending.keys()],
    pendingCount: () => pending.size,
  }
}
