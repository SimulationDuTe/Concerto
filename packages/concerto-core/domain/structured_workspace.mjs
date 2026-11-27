/* ------------------------------------------------------------------ */
/* Structured workspace projection                                     */
/* Pure domain helpers: no React, no DOM, no DSH imports.               */
/* ------------------------------------------------------------------ */

const TECH_EVENT_TYPES = Object.freeze([
  'output.delta',
  'skill.loaded',
  'skill.delivered',
  'session.bound',
  'execution.phase',
])

const TONE_BY_TYPE = Object.freeze({
  'execution.failed': 'blocked',
  'execution.unknown': 'blocked',
  'task.blocked': 'blocked',
  'verification.failed': 'blocked',
  'approval.requested': 'attention',
  'question.requested': 'attention',
  'result.submitted': 'done',
  'review.submitted': 'done',
  'verification.passed': 'done',
  'task.steer_delivered': 'done',
  'execution.dispatched': 'running',
  'execution.started': 'running',
  'task.auto_cascaded': 'running',
  'task.steered': 'steer',
  'user.suggestion': 'steer',
})

const PULSE_SUMMARY_MAX = 48
const CHECKLIST_DETAIL_FOLD_THRESHOLD = 64
const TASK_ID_PATTERN = /task-\d+/i
const MEMBER_TAG_PATTERN = /[（(]([A-Za-z0-9._-]{2,})[)）]/
const DEPENDS_PATTERN = /依赖\s*[:：]?\s*((?:task-\d+[\s、,，/]*)+)/gi

const collapse = (value) => (typeof value === 'string' ? value.trim() : '')

const toText = (value, max) => {
  const text = collapse(value).replace(/\s+/g, ' ')
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const eventTime = (event) => {
  const raw = Date.parse(event?.recordedAt || '')
  return Number.isFinite(raw) ? raw : 0
}

const eventActorId = (event) => collapse(event?.actor?.id) || collapse(event?.payload?.memberId) || 'concerto'

const eventSummaryText = (event) => {
  const payload = event?.payload || {}
  return collapse(payload.title)
    || collapse(payload.summary)
    || collapse(payload.reason)
    || collapse(payload.command)
    || collapse(payload.note)
    || ''
}

/**
 * 把事件流投影为「折叠后的结构化里程碑」。
 * 相邻（时间倒序相邻）且 type/actor/taskId 相同的事件合并为一条，累加 repeatCount。
 */
export function projectStructuredPulse(events, options = {}) {
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 12
  const includeTech = options.includeTech === true
  const list = Array.isArray(events) ? events.filter((event) => event && collapse(event.type)) : []

  const sorted = list
    .map((event, index) => ({ event, index, time: eventTime(event) }))
    .sort((a, b) => (b.time - a.time) || (b.index - a.index))
    .map((item) => item.event)

  const merged = []
  for (const event of sorted) {
    const type = collapse(event.type)
    const actorId = eventActorId(event)
    const taskId = collapse(event.taskId)
    const previous = merged.at(-1)
    if (previous && previous.type === type && previous.actorId === actorId && previous.taskId === taskId) {
      previous.repeatCount += 1
      if (!previous.detail) previous.detail = eventSummaryText(event)
      continue
    }
    const summaryText = eventSummaryText(event)
    merged.push({
      id: collapse(event.eventId) || `${type}:${event.recordedAt || merged.length}`,
      type,
      actorId,
      taskId,
      tone: TONE_BY_TYPE[type] || 'info',
      repeatCount: 1,
      summary: toText(summaryText || type, PULSE_SUMMARY_MAX),
      detail: summaryText,
      recordedAt: event.recordedAt || '',
      tech: TECH_EVENT_TYPES.includes(type),
    })
  }

  const milestones = merged.filter((item) => !item.tech)
  const techEvents = merged.filter((item) => item.tech)
  const items = (includeTech ? merged : milestones).slice(0, limit)

  return {
    items,
    milestoneCount: milestones.length,
    techCount: techEvents.length,
    latest: items[0] || null,
  }
}

const extractTaskIds = (text) => {
  const matches = String(text || '').match(/task-\d+/gi) || []
  return matches.map((id) => id.toLowerCase())
}

/** 从 label 中去掉成员/任务括号尾注，保留可读主标题。 */
function cleanChecklistLabel(raw) {
  let text = collapse(raw)
  if (!text) return ''
  text = text.replace(/[（(]([A-Za-z0-9._-]{2,})[)）]/g, (match, token) => {
    if (/^task-\d+$/i.test(token)) return match
    return /^[A-Za-z][A-Za-z0-9]*[-_][A-Za-z0-9._-]+$/.test(token) ? '' : match
  })
  return text.replace(/\s{2,}/g, ' ').trim()
}

/**
 * 把一条文字墙清单拆成结构化字段：任务、成员、依赖、可读标题、长细则判定。
 */
export function parseStructuredChecklistItem(item, tasks = []) {
  const taskList = Array.isArray(tasks) ? tasks : []
  const label = collapse(item?.label)
  const note = collapse(item?.note)
  const declaredTaskId = collapse(item?.taskId).toLowerCase()
  const labelTaskId = (label.match(TASK_ID_PATTERN) || [''])[0].toLowerCase()
  const taskId = declaredTaskId || labelTaskId
  const linkedTask = taskId ? taskList.find((task) => collapse(task?.taskId).toLowerCase() === taskId) || null : null

  let memberId = collapse(linkedTask?.memberId)
  if (!memberId) {
    const explicit = collapse(item?.memberId)
    const tagged = label.match(MEMBER_TAG_PATTERN) || note.match(MEMBER_TAG_PATTERN)
    const candidate = explicit || (tagged ? collapse(tagged[1]) : '')
    if (candidate && !/^task-\d+$/i.test(candidate)) memberId = candidate
  }

  let dependsOn = Array.isArray(linkedTask?.dependsOn)
    ? linkedTask.dependsOn.map((id) => collapse(id).toLowerCase()).filter(Boolean)
    : []
  if (dependsOn.length === 0) {
    const text = `${label}\n${note}`
    const found = []
    for (const match of text.matchAll(DEPENDS_PATTERN)) {
      found.push(...extractTaskIds(match[1]))
    }
    dependsOn = [...new Set(found)].filter((id) => id !== taskId)
  }

  const detailText = note
  const cleanLabel = cleanChecklistLabel(label) || taskId || '未命名条目'

  return {
    taskId,
    linkedTask,
    memberId,
    dependsOn,
    cleanLabel,
    detailText,
    isVerboseDetail: detailText.length > CHECKLIST_DETAIL_FOLD_THRESHOLD || detailText.includes('\n'),
    checked: item?.checked === true,
    rawLabel: label,
  }
}

/**
 * 把扁平计划清单投影为阶段流：阶段 0 目标与约束、其余按依赖深度分层。
 * 含环时按拓扑层兜底，绝不死循环。
 */
export function projectPlanStages(items, tasks = []) {
  const list = Array.isArray(items) ? items : []
  const parsed = list.map((item, index) => ({ index, item, parsed: parseStructuredChecklistItem(item, tasks) }))
  const overviewItems = parsed.filter((entry) => !entry.parsed.taskId)
  const taskEntries = parsed.filter((entry) => entry.parsed.taskId)
  const byTaskId = new Map()
  for (const entry of taskEntries) {
    if (!byTaskId.has(entry.parsed.taskId)) byTaskId.set(entry.parsed.taskId, entry)
  }

  const depth = new Map()
  const visiting = new Set()
  const resolveDepth = (taskId) => {
    if (depth.has(taskId)) return depth.get(taskId)
    if (visiting.has(taskId)) return 0
    visiting.add(taskId)
    const entry = byTaskId.get(taskId)
    let value = 1
    for (const depId of entry?.parsed.dependsOn || []) {
      if (depId === taskId || !byTaskId.has(depId)) continue
      value = Math.max(value, resolveDepth(depId) + 1)
    }
    visiting.delete(taskId)
    depth.set(taskId, value)
    return value
  }
  for (const entry of taskEntries) resolveDepth(entry.parsed.taskId)

  const groups = new Map()
  for (const entry of taskEntries) {
    const level = depth.get(entry.parsed.taskId) || 1
    if (!groups.has(level)) groups.set(level, [])
    groups.get(level).push(entry)
  }
  const levels = [...groups.keys()].sort((a, b) => a - b)
  const maxLevel = levels.length > 0 ? levels.at(-1) : 0

  const stages = []
  if (overviewItems.length > 0) {
    stages.push({
      index: 0,
      title: '目标与约束',
      parallel: false,
      items: overviewItems.map((entry) => entry.parsed),
    })
  }
  for (const level of levels) {
    const entries = groups.get(level)
    const parallel = entries.length > 1
    const closing = level === maxLevel && !parallel && maxLevel > 1
    stages.push({
      index: level,
      title: `阶段 ${level}${parallel ? '（并行）' : closing ? '（收口）' : ''}`,
      parallel,
      items: entries.map((entry) => entry.parsed),
    })
  }

  const layeredTaskCount = taskEntries.filter((entry) => byTaskId.has(entry.parsed.taskId)).length
  return { canRenderStages: layeredTaskCount >= 2, stages }
}

/**
 * 按 taskId 聚合结构化产物，供执行地图节点展示微芯片。
 */
export function buildTaskArtifactBadges(viewObjects = [], tasks = []) {
  const badges = new Map()
  const taskIds = new Set((Array.isArray(tasks) ? tasks : []).map((task) => collapse(task?.taskId)).filter(Boolean))
  for (const object of Array.isArray(viewObjects) ? viewObjects : []) {
    if (!object) continue
    const taskId = collapse(object.taskId)
    if (!taskId || (taskIds.size > 0 && !taskIds.has(taskId))) continue
    const entry = {
      id: collapse(object.id),
      type: collapse(object.type) || 'object',
      title: collapse(object.title) || collapse(object.id),
      version: Number.isFinite(Number(object.version)) ? Number(object.version) : 0,
    }
    if (!entry.id) continue
    const list = badges.get(taskId) || []
    const existing = list.find((item) => item.id === entry.id)
    if (existing) {
      if (entry.version >= existing.version) Object.assign(existing, entry)
      continue
    }
    list.push(entry)
    badges.set(taskId, list)
  }
  for (const list of badges.values()) {
    list.sort((a, b) => (b.version - a.version) || a.title.localeCompare(b.title))
  }
  return badges
}
