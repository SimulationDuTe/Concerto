/**
 * 豆包等无 MCP 端的轻量结构化回流（Phase 3）。
 *
 * 纯领域、零 IO：
 *   buildLiteTaskPrompt(taskContract) -> 引导对话端在回答末尾附 ```concerto-result JSON 块
 *   parseLiteReply(rawText)           -> 容错解析 summary / checksPassed / viewObject
 *
 * 诚实原则：即使对方忘了套代码块，也返回 rawFallback:true 供用户确认后按纯摘要交卷，
 * 绝不默默伪造 checksPassed=true 或凭空生成结构化产物。
 */

export const LITE_RESULT_FENCE = 'concerto-result'
export const LITE_VIEW_TYPES = Object.freeze(['checklist', 'table', 'mindmap', 'diagram'])
const RAW_FALLBACK_MAX = 4000

const str = (value, max = 4000) => String(value ?? '').trim().slice(0, max)

const asArray = (value) => (Array.isArray(value) ? value : [])

function normalizeChecklist(data = {}) {
  const items = asArray(data.items).slice(0, 60).map((item) => {
    if (typeof item === 'string') return { label: str(item, 160), checked: false }
    if (!item || typeof item !== 'object') return null
    const label = str(item.label ?? item.title ?? item.text, 160)
    if (!label) return null
    return { label, checked: item.checked === true }
  }).filter(Boolean)
  if (items.length === 0) return null
  return { items }
}

function normalizeTable(data = {}) {
  const columns = asArray(data.columns).map((column) => str(column, 120)).filter(Boolean).slice(0, 12)
  if (columns.length === 0) return null
  const rows = asArray(data.rows).slice(0, 200).map((row) => {
    if (Array.isArray(row)) return columns.map((_, index) => str(row[index], 400))
    if (row && typeof row === 'object') return columns.map((column) => str(row[column], 400))
    return null
  }).filter(Boolean)
  return { columns, rows }
}

function normalizeChildren(children, depth = 0) {
  if (depth > 5) return []
  return asArray(children).slice(0, 80).map((child) => {
    if (typeof child === 'string') return { title: str(child, 160), children: [] }
    if (!child || typeof child !== 'object') return null
    const title = str(child.title ?? child.label ?? child.text, 160)
    if (!title) return null
    return { title, children: normalizeChildren(child.children, depth + 1) }
  }).filter(Boolean)
}

function normalizeMindmap(data = {}) {
  const title = str(data.title ?? data.label, 160)
  const children = normalizeChildren(data.children)
  if (!title && children.length === 0) return null
  return { title: title || '思维导图', children }
}

function normalizeDiagram(data = {}) {
  const nodes = asArray(data.nodes).slice(0, 80).map((node, index) => {
    if (typeof node === 'string') return { id: `n${index + 1}`, label: str(node, 160) }
    if (!node || typeof node !== 'object') return null
    const id = str(node.id ?? node.key, 64) || `n${index + 1}`
    const label = str(node.label ?? node.title ?? node.text ?? id, 160)
    return { id, label }
  }).filter(Boolean)
  if (nodes.length === 0) return null
  const ids = new Set(nodes.map((node) => node.id))
  const edges = asArray(data.edges).slice(0, 200).map((edge) => {
    if (!edge || typeof edge !== 'object') return null
    const from = str(edge.from ?? edge.source, 64)
    const to = str(edge.to ?? edge.target, 64)
    if (!ids.has(from) || !ids.has(to) || from === to) return null
    const label = str(edge.label, 120)
    return { from, to, ...(label ? { label } : {}) }
  }).filter(Boolean)
  return { nodes, edges }
}

/**
 * 校验并归一化 viewObject。返回 { viewObject, issue }：
 * issue 非空时 viewObject 为 null，但整条回复仍可按纯摘要交卷。
 */
export function normalizeLiteViewObject(input) {
  if (input === undefined || input === null) return { viewObject: null, issue: null }
  if (typeof input !== 'object' || Array.isArray(input)) return { viewObject: null, issue: 'viewObject must be an object' }
  const type = str(input.type, 24).toLowerCase()
  if (!LITE_VIEW_TYPES.includes(type)) {
    return { viewObject: null, issue: `unsupported viewObject.type "${type || '(empty)'}"` }
  }
  const title = str(input.title, 120) || `轻量回流 · ${type}`
  const data = input.data && typeof input.data === 'object' ? input.data : {}
  const normalized = type === 'checklist' ? normalizeChecklist(data)
    : type === 'table' ? normalizeTable(data)
      : type === 'mindmap' ? normalizeMindmap(data)
        : normalizeDiagram(data)
  if (!normalized) return { viewObject: null, issue: `viewObject.data does not match ${type} shape` }
  return { viewObject: { type, title, data: normalized }, issue: null }
}

const publicationChildren = (children) => asArray(children).map((child) => ({
  label: str(child.title, 160),
  children: publicationChildren(child.children),
})).filter((child) => child.label)

/**
 * 把轻量 viewObject 转成 Runtime 发布 schema 接受的 data 形状。
 * mindmap 在发布协议里是 { root: { label, children } }，而不是 { title, children }。
 */
export function toPublicationData(viewObject) {
  if (!viewObject?.type || !viewObject.data) return null
  if (viewObject.type === 'mindmap') {
    return { root: { label: str(viewObject.data.title, 160) || '思维导图', children: publicationChildren(viewObject.data.children) } }
  }
  if (viewObject.type === 'table') return { columns: viewObject.data.columns, rows: viewObject.data.rows }
  if (viewObject.type === 'checklist') return { items: viewObject.data.items }
  if (viewObject.type === 'diagram') return { nodes: viewObject.data.nodes, edges: viewObject.data.edges }
  return null
}

/**
 * 生成轻量任务提示词：极简任务契约 + 末尾固定 JSON 块规范。
 */
export function buildLiteTaskPrompt(taskContract = {}) {
  const taskId = str(taskContract.taskId ?? taskContract.id, 80) || '(未编号)'
  const projectName = str(taskContract.projectName, 80) || '当前项目'
  const title = str(taskContract.title, 200) || '未命名任务'
  const objective = str(taskContract.objective, 2000) || '（未提供目标）'
  const acceptance = asArray(taskContract.acceptance).map((item) => str(item, 400)).filter(Boolean)
  const constraints = asArray(taskContract.constraints).map((item) => str(item, 400)).filter(Boolean)

  const lines = []
  lines.push(`你是 Concerto 项目「${projectName}」的轻量协作成员。请直接完成下面任务，不要反问，也不要提及其他项目。`)
  lines.push('')
  lines.push(`任务 ID：${taskId}`)
  lines.push(`标题：${title}`)
  lines.push(`目标：${objective}`)
  if (acceptance.length > 0) {
    lines.push('验收标准：')
    acceptance.forEach((item, index) => lines.push(`${index + 1}. ${item}`))
  }
  if (constraints.length > 0) {
    lines.push('约束：')
    constraints.forEach((item) => lines.push(`- ${item}`))
  }
  lines.push('')
  lines.push('完成后请在正文末尾原样附上以下结构块（代码块标记必须是 concerto-result）：')
  lines.push('')
  lines.push('```concerto-result')
  lines.push('{')
  lines.push('  "summary": "一句话说明交付了什么",')
  lines.push('  "checksPassed": true,')
  lines.push('  "viewObject": {')
  lines.push('    "type": "checklist",')
  lines.push('    "title": "验收清单",')
  lines.push('    "data": { "items": [ { "label": "完成项", "checked": true } ] }')
  lines.push('  }')
  lines.push('}')
  lines.push('```')
  lines.push('')
  lines.push('viewObject 可选，四选一：')
  lines.push('- checklist：data.items[].label / checked')
  lines.push('- table：data.columns[] 与 data.rows[][]')
  lines.push('- mindmap：data.title 与 data.children[].title')
  lines.push('- diagram：data.nodes[].id/label 与 data.edges[].from/to')
  lines.push('若没有结构化产物，可以省略 viewObject，但 summary 与 checksPassed 必须保留。')
  return lines.join('\n')
}

const FENCE_RE = /```(concerto-result|json)[ \t]*\r?\n([\s\S]*?)```/gi

function tolerantParse(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { ok: false, error: 'empty json' }
  try { return { ok: true, value: JSON.parse(trimmed) } } catch { /* fall through */ }
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) {
    const sliced = trimmed.slice(first, last + 1)
    try { return { ok: true, value: JSON.parse(sliced) } } catch { /* fall through */ }
    try { return { ok: true, value: JSON.parse(sliced.replace(/,\s*([}\]])/g, '$1')) } } catch { /* fall through */ }
  }
  return { ok: false, error: 'invalid json' }
}

function readBlock(rawText) {
  const text = String(rawText ?? '')
  const matches = []
  FENCE_RE.lastIndex = 0
  let match = FENCE_RE.exec(text)
  while (match) {
    matches.push({ language: String(match[1] || '').toLowerCase(), body: match[2] ?? '', index: match.index })
    match = FENCE_RE.exec(text)
  }
  const preferred = matches.find((item) => item.language === LITE_RESULT_FENCE)
    ?? matches.find((item) => item.language === 'json')
    ?? null
  return preferred
}

/**
 * 容错解析对话端回复。
 *
 * @returns {{
 *   ok: boolean, code?: string, detail?: string,
 *   summary: string, checksPassed: boolean, viewObject: object|null,
 *   rawFallback: boolean, warnings: string[], rawText: string,
 *   blockLanguage?: string
 * }}
 */
export function parseLiteReply(rawText) {
  const text = String(rawText ?? '')
  const fallbackSummary = text.trim().slice(0, RAW_FALLBACK_MAX)
  const block = readBlock(text)
  if (!block) {
    return {
      ok: false,
      code: 'no_structured_block',
      detail: '未找到 ```concerto-result 或 ```json 代码块；确认后可降级为纯摘要交卷（checksPassed=false）',
      summary: fallbackSummary,
      checksPassed: false,
      viewObject: null,
      rawFallback: true,
      warnings: ['no_structured_block'],
      rawText: text,
    }
  }
  const parsed = tolerantParse(block.body)
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return {
      ok: false,
      code: 'invalid_json',
      detail: '结构块不是合法 JSON 对象',
      summary: fallbackSummary,
      checksPassed: false,
      viewObject: null,
      rawFallback: true,
      warnings: ['invalid_json'],
      rawText: text,
      blockLanguage: block.language,
    }
  }
  const body = parsed.value
  const summary = str(body.summary, RAW_FALLBACK_MAX)
  const warnings = []
  if (!summary) warnings.push('missing_summary')
  if (typeof body.checksPassed !== 'boolean') warnings.push('checks_passed_not_boolean')
  if (!summary || typeof body.checksPassed !== 'boolean') {
    return {
      ok: false,
      code: 'invalid_block',
      detail: '结构块必须包含非空 summary 与布尔 checksPassed',
      summary: summary || fallbackSummary,
      checksPassed: false,
      viewObject: null,
      rawFallback: true,
      warnings,
      rawText: text,
      blockLanguage: block.language,
    }
  }
  const normalized = normalizeLiteViewObject(body.viewObject)
  if (normalized.issue) warnings.push(normalized.issue)
  return {
    ok: true,
    summary,
    checksPassed: body.checksPassed === true,
    viewObject: normalized.viewObject,
    rawFallback: false,
    warnings,
    rawText: text,
    blockLanguage: block.language,
  }
}
