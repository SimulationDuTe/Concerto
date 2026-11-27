/**
 * QuickAsk（按需呼出的上下文插话小对话框）纯逻辑层。
 *
 * 放在 lib/domain 的原因：上下文锚点/引用块的正文拼装、快捷短语与浮层位置的
 * localStorage 读写、发送请求体组装都是“可被 node:test 直接导入”的无副作用逻辑；
 * 客户端组件（src/client/components/QuickAskPopover.js）只负责渲染与交互。
 *
 * 所有存储读写都必须容错：损坏或不可用的 localStorage 不能阻断团队页交互，
 * 读取失败时回落到内置默认短语，而不是抛错。
 */

export const QUICK_ASK_POS_KEY = 'concerto.quickAsk.pos.v1'
export const QUICK_ASK_PHRASES_KEY = 'concerto.quickAsk.phrases.v1'

/** 划选引用的长度窗口：太短像误触，太长说明用户想整段粘贴而不是追问。 */
export const QUICK_ASK_QUOTE_MIN = 4
export const QUICK_ASK_QUOTE_MAX = 400
export const QUICK_ASK_QUOTE_PREVIEW = 120

export const QUICK_ASK_PHRASE_MAX = 60
export const QUICK_ASK_MAX_PHRASES = 10

/** 发送成功后自动收起的延迟；勾选「固定窗口」时不收起，便于连续插话。 */
export const QUICK_ASK_AUTO_COLLAPSE_MS = 1200

export const QUICK_ASK_DEFAULT_PHRASES = Object.freeze([
  '先补充边界测试再提交',
  '换一种更简洁的实现',
  '重点检查这个报错原因',
  '先暂停这一步，等我确认',
])

const GLOBAL_ANCHOR_LABEL = '全局指挥者'

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 归一化上下文锚点。字段都可能是后端/宿主传来的任意类型，这里统一转成安全短字符串，
 * 保证芯片展示与正文拼装不会因为超长标题或换行而破版。
 */
export function normalizeQuickAskContext(context) {
  const src = context && typeof context === 'object' ? context : {}
  return {
    taskId: collapse(src.taskId),
    taskTitle: truncate(collapse(src.taskTitle), 80),
    memberId: collapse(src.memberId),
    executionId: collapse(src.executionId),
    quote: truncate(collapse(src.quote), QUICK_ASK_QUOTE_MAX),
    sourceLabel: collapse(src.sourceLabel),
  }
}

/** 紧凑芯片文案：`task-2 · 后端接口 · codex`；无锚点时回落「全局指挥者」。 */
export function describeQuickAskContext(context) {
  const ctx = context && typeof context === 'object' ? context : {}
  return [collapse(ctx.taskId), collapse(ctx.taskTitle), collapse(ctx.memberId)]
    .filter(Boolean)
    .join(' · ')
}

export function quickAskAnchorLabel(context) {
  const label = describeQuickAskContext(context)
  if (label) return label
  return collapse(context?.executionId) || GLOBAL_ANCHOR_LABEL
}

/** 引用块芯片预览：单行截断，保留完整正文只存在于发送时拼装的 request 体。 */
export function quickAskQuotePreview(quote, max = QUICK_ASK_QUOTE_PREVIEW) {
  return truncate(collapse(quote), Number.isFinite(max) && max > 0 ? max : QUICK_ASK_QUOTE_PREVIEW)
}

/**
 * 拼装发给指挥者的正文：上下文锚点 + 划选引用 + 用户插话本身。
 * 没有锚点也没有引用时退化为纯插话正文，避免给指挥者塞无意义的空标签。
 */
export function buildQuickAskText({ text, context } = {}) {
  const body = String(text ?? '').trim()
  const ctx = normalizeQuickAskContext(context)
  const anchor = describeQuickAskContext(ctx)
  const lines = []
  if (anchor || ctx.sourceLabel) {
    const where = anchor && ctx.sourceLabel ? `${anchor}（${ctx.sourceLabel}）` : (anchor || ctx.sourceLabel)
    lines.push(`【插话上下文】${where}`)
  }
  if (ctx.quote) lines.push(`【引用片段】${ctx.quote}`)
  if (body) lines.push(lines.length > 0 ? `【插话】${body}` : body)
  return lines.join('\n')
}

/**
 * 组装发送请求。commandId 由调用方在“一次发送意图”内固定，失败重试沿用同一个 id，
 * 从而复用后端的幂等去重，而不是产生两条一模一样的插话。
 * targetMode='member' 预留给下一阶段直达执行中成员（POST /tasks/steer）。
 */
export function buildQuickAskRequest({ sessionId, context, text, commandId, targetMode = 'commander' } = {}) {
  const sid = collapse(sessionId)
  const body = String(text ?? '').trim()
  if (!sid || !body) return null
  const ctx = normalizeQuickAskContext(context)
  const fullText = buildQuickAskText({ text: body, context: ctx })
  const id = collapse(commandId)
  if (targetMode === 'member') {
    return {
      path: '/tasks/steer',
      body: {
        sessionId: sid,
        text: fullText,
        targetMode: 'member',
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        ...(ctx.memberId ? { memberId: ctx.memberId } : {}),
        ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
        ...(id ? { commandId: id } : {}),
      },
    }
  }
  return {
    path: '/runs/suggest',
    body: {
      sessionId: sid,
      text: fullText,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      ...(id ? { commandId: id } : {}),
    },
  }
}

/** 划选文本闸门：4–400 字且非空才值得浮出追问按钮，其余一律视为误选。 */
export function normalizeSelectionQuote(value, { min = QUICK_ASK_QUOTE_MIN, max = QUICK_ASK_QUOTE_MAX } = {}) {
  const text = collapse(value)
  if (!text || text.length < min || text.length > max) return ''
  return text
}

export function normalizeQuickPhrase(value) {
  return truncate(collapse(value), QUICK_ASK_PHRASE_MAX)
}

/** 短语列表归一化：去空、去重（忽略大小写）、保序、限流。 */
export function normalizeQuickPhrases(list) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const phrase = normalizeQuickPhrase(item)
    if (!phrase) continue
    const key = phrase.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(phrase)
    if (out.length >= QUICK_ASK_MAX_PHRASES) break
  }
  return out
}

export function addQuickPhrase(list, value) {
  const base = normalizeQuickPhrases(list)
  const phrase = normalizeQuickPhrase(value)
  if (!phrase) return { phrases: base, added: false, reason: 'empty' }
  if (base.some((item) => item.toLowerCase() === phrase.toLowerCase())) {
    return { phrases: base, added: false, reason: 'duplicate' }
  }
  if (base.length >= QUICK_ASK_MAX_PHRASES) return { phrases: base, added: false, reason: 'limit' }
  return { phrases: [...base, phrase], added: true, reason: '' }
}

export function removeQuickPhrase(list, value) {
  const key = normalizeQuickPhrase(value).toLowerCase()
  if (!key) return normalizeQuickPhrases(list)
  return normalizeQuickPhrases(list).filter((item) => item.toLowerCase() !== key)
}

export function readQuickAskPhrases(storage) {
  try {
    const raw = storage?.getItem?.(QUICK_ASK_PHRASES_KEY)
    if (!raw) return [...QUICK_ASK_DEFAULT_PHRASES]
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return [...QUICK_ASK_DEFAULT_PHRASES]
    return normalizeQuickPhrases(parsed)
  } catch {
    return [...QUICK_ASK_DEFAULT_PHRASES]
  }
}

export function writeQuickAskPhrases(storage, list) {
  const next = normalizeQuickPhrases(list)
  try {
    storage?.setItem?.(QUICK_ASK_PHRASES_KEY, JSON.stringify(next))
  } catch {
    /* 存储不可写时仅丢失本地偏好，不影响本轮交互 */
  }
  return next
}

export function readQuickAskPos(storage) {
  try {
    const raw = storage?.getItem?.(QUICK_ASK_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    const x = Number(parsed?.x)
    const y = Number(parsed?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x, y }
  } catch {
    return null
  }
}

/** pos 传 null 表示复位：清掉存储，让浮层回到默认右下锚点。 */
export function writeQuickAskPos(storage, pos) {
  try {
    const x = Number(pos?.x)
    const y = Number(pos?.y)
    if (!pos || !Number.isFinite(x) || !Number.isFinite(y)) {
      storage?.removeItem?.(QUICK_ASK_POS_KEY)
      return null
    }
    const next = { x: Math.round(x), y: Math.round(y) }
    storage?.setItem?.(QUICK_ASK_POS_KEY, JSON.stringify(next))
    return next
  } catch {
    return null
  }
}

/** 拖拽/复原时把浮层夹在视口内，避免窗口缩小后彻底拖不回来。 */
export function clampQuickAskPos(pos, { width, height, boxWidth, boxHeight, margin = 8 } = {}) {
  const edge = Number.isFinite(margin) ? margin : 8
  const maxX = Math.max(edge, (Number(width) || 0) - (Number(boxWidth) || 0) - edge)
  const maxY = Math.max(edge, (Number(height) || 0) - (Number(boxHeight) || 0) - edge)
  const x = Number(pos?.x)
  const y = Number(pos?.y)
  return {
    x: Math.min(Math.max(Number.isFinite(x) ? x : edge, edge), maxX),
    y: Math.min(Math.max(Number.isFinite(y) ? y : edge, edge), maxY),
  }
}

/** 双通道目标：commander=发给指挥者队列；member=直达执行中成员。 */
export const QUICK_ASK_TARGET_MODES = Object.freeze(['commander', 'member'])

export function normalizeQuickAskTargetMode(mode) {
  return QUICK_ASK_TARGET_MODES.includes(mode) ? mode : 'commander'
}

/**
 * 服务端 delivery 的诚实回执文案。绝不把“已记录”说成“已送达”：
 * 只有真实 steer 注入 / 队列投递 / 续跑排队 / 转交指挥者才给 ✓。
 */
export function describeQuickAskDelivery(result, { memberId = '' } = {}) {
  const delivery = collapse(result?.delivery)
  const member = collapse(result?.memberId) || collapse(memberId) || '执行成员'
  if (delivery === 'steered_hosted') return `✓ 已直达成员 ${member} 会话`
  if (delivery === 'queued_hosted') return `✓ 已直达成员 ${member} 会话（队列投递）`
  if (delivery === 'queued_next_turn') return '✓ 已排队，成员本轮结束后将自动续跑纠偏'
  if (delivery === 'delivered_next_turn') return '✓ 成员已收到插话'
  if (delivery === 'fallback_commander') {
    return result?.commanderQueued === false
      ? '· 插话已记录，指挥者会话当前不可用'
      : '✓ 当前后端不支持中途注入，已转交指挥者队列跟进'
  }
  if (delivery === 'queued_commander') return '✓ 已送达指挥者队列'
  return '✓ 已送达指挥者队列'
}

/** 任务卡片上的插话状态微芯片：只反映事实，不美化。 */
export function describeSteerStatus(steer) {
  if (!steer || typeof steer !== 'object') return null
  const delivery = collapse(steer.delivery)
  const delivered = collapse(steer.status) === 'delivered'
  if (!delivered) return { label: '💬 待下轮续跑', state: 'queued' }
  if (delivery === 'fallback_commander') return { label: '💬 已转交指挥者', state: 'fallback' }
  return { label: '💬 插话已送达', state: 'delivered' }
}
