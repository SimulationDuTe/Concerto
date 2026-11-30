/**
 * Execution Map 纯领域层：把团队快照折叠成一张可布局、可过滤、可持久化相机的执行地图。
 *
 * 约束：
 * - 零 React / DOM / DSH import，node:test 可直接导入；esbuild 会把本文件内联进 lib/client.js。
 * - 所有输出确定性（同输入同输出），绝不产生 NaN / Infinity，绝不抛错。
 */

import dagre from '@dagrejs/dagre'

export const EXEC_MAP_ROOT_ID = 'commander'

/** 视为“正在跑”的执行状态；interrupting 也算活跃，因为成员还没停。 */
export const EXEC_MAP_ACTIVE_EXEC_STATES = Object.freeze([
  'running',
  'waiting_input',
  'waiting_approval',
  'interrupting',
])

export const EXEC_MAP_STATUSES = Object.freeze([
  'waiting_approval',
  'waiting_input',
  'running',
  'review',
  'blocked',
  'failed',
  'unknown',
  'pending',
  'completed',
  'cancelled',
])

/** 终态任务：不再点亮、也不再作为 active 过滤的保留对象。 */
export const EXEC_MAP_TERMINAL_STATES = Object.freeze(['completed', 'cancelled'])

export const EXEC_MAP_VIEW_MODES = Object.freeze(['all', 'active', 'focus_chain'])

export const EXEC_MAP_CAMERA_KEY_PREFIX = 'concerto.execMap.camera.v1:'
export const EXEC_MAP_MIN_SCALE = 0.35
export const EXEC_MAP_MAX_SCALE = 1.6
export const EXEC_MAP_DEFAULT_FIT_SCALE_MAX = 1.0

export const EXEC_MAP_LAYOUT_DEFAULTS = Object.freeze({
  rootWidth: 216,
  rootHeight: 108,
  nodeWidth: 272,
  nodeHeight: 168,
  ranksep: 56,
  nodesep: 24,
  margin: 24,
})

const STREAM_LABEL_MAX = 36
const STREAM_TAIL_LINE_MAX = 84
const STREAM_TAIL_LINES = 2

const collapse = (value) => (typeof value === 'string' ? value.trim() : '')

const toText = (value, max) => {
  const text = collapse(value).replace(/\s+/g, ' ')
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback)

/* ------------------------------------------------------------------ */
/* 1. 图模型                                                          */
/* ------------------------------------------------------------------ */

function pickActiveExecution(executions, taskId) {
  const list = executions.filter((exec) => exec && exec.taskId === taskId && EXEC_MAP_ACTIVE_EXEC_STATES.includes(exec.state))
  if (list.length === 0) return null
  return [...list].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).at(-1) || null
}

function pickPendingRequest(requests, taskId) {
  const list = requests.filter((req) => req && req.taskId === taskId && req.status === 'pending')
  if (list.length === 0) return null
  return [...list].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).at(-1) || null
}

function normalizeTaskStatus(task, activeExec, pendingRequest) {
  const state = collapse(task?.state)
  if (state === 'completed') return 'completed'
  if (state === 'cancelled') return 'cancelled'
  if (state === 'review') return 'review'
  const viewState = collapse(task?.viewState)
  if (viewState === 'review') return 'review'
  if (viewState === 'awaiting_claim') return 'awaiting_claim'
  if (pendingRequest?.kind === 'approval') return 'waiting_approval'
  if (activeExec) {
    if (activeExec.state === 'waiting_approval') return 'waiting_approval'
    if (activeExec.state === 'waiting_input') return 'waiting_input'
    if (activeExec.state === 'running' || activeExec.state === 'interrupting') return 'running'
  }
  if (viewState === 'waiting_approval' || viewState === 'waiting_input') return viewState
  if (viewState === 'running' || viewState === 'blocked' || viewState === 'failed' || viewState === 'unknown') return viewState
  if (state === 'blocked' || state === 'failed' || state === 'unknown') return state
  if (state === 'running' || state === 'waiting_input' || state === 'waiting_approval') return state === 'waiting_input' || state === 'waiting_approval' ? state : 'running'
  return 'pending'
}

function summarizeLine(task) {
  const latestProgress = Array.isArray(task?.progress) && task.progress.length > 0 ? task.progress[task.progress.length - 1] : null
  const candidates = [
    collapse(task?.blockedReason),
    collapse(latestProgress?.note),
    collapse(task?.result?.summary),
    collapse(task?.objective),
    collapse(task?.title),
  ]
  return toText(candidates.find((item) => item) || '', 160)
}

function alternativeWorkers(members, currentMemberId) {
  if (!Array.isArray(members)) return []
  return members.filter((member) => {
    if (!member || !collapse(member.id)) return false
    if (collapse(member.id) === collapse(currentMemberId)) return false
    const roleKind = collapse(member.roleKind) || 'worker'
    return roleKind === 'worker'
  })
}

function taskCanFailover(task, status, members) {
  const rework = ['blocked', 'failed', 'unknown'].includes(status)
    || collapse(task?.review?.decision) === 'changes_requested'
    || (Array.isArray(task?.reviewFeedback) && task.reviewFeedback.some((item) => item?.status === 'open' || item?.resolved === false))
  if (!rework) return false
  return alternativeWorkers(members, task?.memberId).length > 0
}

/**
 * 生成确定性执行地图：`{ rootId, nodes, edges, stats }`。
 * nodes[0] 恒为 commander；任务节点保持快照中的原始顺序。
 */
export function buildExecutionMapGraph(snapshot = {}) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks.filter((task) => collapse(task?.taskId)) : []
  const executions = Array.isArray(snapshot?.executions) ? snapshot.executions : []
  const requests = Array.isArray(snapshot?.requests) ? snapshot.requests : []
  const teamName = collapse(snapshot?.teamName) || collapse(snapshot?.metadata?.teamName) || '团队'
  const commanderId = collapse(snapshot?.metadata?.commander?.id) || 'commander'
  const members = Array.isArray(snapshot?.members)
    ? snapshot.members
    : Array.isArray(snapshot?.metadata?.members) ? snapshot.metadata.members : []
  const taskIds = new Set(tasks.map((task) => collapse(task.taskId)))

  const taskNodes = tasks.map((task) => {
    const taskId = collapse(task.taskId)
    const activeExecution = pickActiveExecution(executions, taskId)
    const pendingRequest = pickPendingRequest(requests, taskId)
    const latestSteer = Array.isArray(task.steers) && task.steers.length > 0 ? task.steers[task.steers.length - 1] : null
    const stackedFromTaskId = collapse(task?.worktree?.stackedFromTaskId) || collapse(task?.stackedFromTaskId)
    const status = normalizeTaskStatus(task, activeExecution, pendingRequest)
    const isActive = Boolean(activeExecution) || ['waiting_approval', 'waiting_input'].includes(status)
    const reviewActive = task.state === 'review' || task.viewState === 'review'
      ? {
        memberId: collapse(task?.reviewDispatch?.memberId) || collapse(task?.review?.memberId) || '',
        executionId: collapse(task?.reviewDispatch?.executionId) || '',
      }
      : null
    return {
      id: taskId,
      kind: 'task',
      taskId,
      title: collapse(task.title) || taskId,
      status,
      isActive,
      memberId: collapse(task.memberId) || collapse(activeExecution?.memberId),
      attempt: finite(task.attempt, 1),
      activeExecution: activeExecution
        ? {
          executionId: activeExecution.executionId,
          memberId: collapse(activeExecution.memberId),
          state: collapse(activeExecution.state),
          createdAt: activeExecution.createdAt || null,
          connectorId: collapse(activeExecution.connectorId),
          kind: collapse(activeExecution.kind) || 'worker',
        }
        : null,
      pendingRequest: pendingRequest
        ? {
          requestId: pendingRequest.requestId,
          kind: collapse(pendingRequest.kind),
          executionId: collapse(pendingRequest.executionId),
          command: toText(pendingRequest?.payload?.command, 96),
        }
        : null,
      latestSteer,
      stackedFromTaskId: stackedFromTaskId && taskIds.has(stackedFromTaskId) && stackedFromTaskId !== taskId ? stackedFromTaskId : '',
      reviewActive,
      canFailover: taskCanFailover(task, status, members),
      summaryLine: summarizeLine(task),
    }
  })

  const nodeById = new Map(taskNodes.map((node) => [node.id, node]))

  // 语义边：先收 dependency / stacked，再补 dispatch，最后合并去重。
  const edgeMap = new Map()
  const putEdge = (from, to, kind) => {
    if (!from || !to || from === to) return
    if (from !== EXEC_MAP_ROOT_ID && !nodeById.has(from)) return
    if (!nodeById.has(to)) return
    const key = `${from}->${to}`
    const existing = edgeMap.get(key)
    const priority = { dispatch: 0, dependency: 1, stacked: 2 }
    if (!existing || priority[kind] >= priority[existing.baseKind]) {
      edgeMap.set(key, { from, to, kind, baseKind: kind })
    }
  }

  for (const task of tasks) {
    const taskId = collapse(task.taskId)
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : []
    for (const rawDep of deps) {
      const depId = collapse(rawDep)
      if (depId) putEdge(depId, taskId, 'dependency')
    }
    const stackedFrom = nodeById.get(taskId)?.stackedFromTaskId
    if (stackedFrom) putEdge(stackedFrom, taskId, 'stacked')
    const hasPredecessor = deps.some((dep) => collapse(dep) && nodeById.has(collapse(dep))) || Boolean(stackedFrom)
    if (!hasPredecessor) putEdge(EXEC_MAP_ROOT_ID, taskId, 'dispatch')
  }

  // 同方向 dependency 与 stacked 重合时，统一升级为 stacked（不叠加两条重合边）。
  const edges = [...edgeMap.values()].map((edge) => {
    const sourceStatus = nodeById.get(edge.from)?.status
    const targetNode = nodeById.get(edge.to)
    const active = Boolean(
      targetNode?.isActive
      || targetNode?.status === 'review'
      || (sourceStatus === 'completed' && ['running', 'pending'].includes(targetNode?.status)),
    )
    return {
      id: `${edge.from}->${edge.to}`,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      stacked: edge.kind === 'stacked',
      active,
    }
  }).sort((a, b) => (a.from === b.from ? (a.to === b.to ? a.kind.localeCompare(b.kind) : a.to.localeCompare(b.to)) : a.from.localeCompare(b.from)))

  const stats = {
    total: taskNodes.length,
    completed: taskNodes.filter((node) => node.status === 'completed').length,
    running: taskNodes.filter((node) => node.status === 'running').length,
    review: taskNodes.filter((node) => node.status === 'review').length,
    blocked: taskNodes.filter((node) => node.status === 'blocked' || node.status === 'failed').length,
    waiting: taskNodes.filter((node) => node.status === 'waiting_approval' || node.status === 'waiting_input').length,
    pending: taskNodes.filter((node) => node.status === 'pending').length,
    unknown: taskNodes.filter((node) => node.status === 'unknown').length,
    cancelled: taskNodes.filter((node) => node.status === 'cancelled').length,
    active: taskNodes.filter((node) => node.isActive).length,
    donePct: taskNodes.length === 0 ? 0 : Math.round((taskNodes.filter((node) => node.status === 'completed').length / taskNodes.length) * 100),
  }

  const commanderNode = {
    id: EXEC_MAP_ROOT_ID,
    kind: 'commander',
    title: teamName,
    memberId: commanderId,
    status: collapse(snapshot?.commanderStatus?.phase) || 'idle',
    commanderStatus: snapshot?.commanderStatus
      ? {
        phase: collapse(snapshot.commanderStatus.phase),
        summary: toText(snapshot.commanderStatus.summary, 96),
        updatedAt: snapshot.commanderStatus.updatedAt || null,
      }
      : null,
    planGate: snapshot?.planGate
      ? { status: collapse(snapshot.planGate.status), planRef: collapse(snapshot.planGate.planRef) || null }
      : null,
    goalCompletion: snapshot?.goalCompletion
      ? { completed: true, completedAt: snapshot.goalCompletion.completedAt || null }
      : null,
    stats,
  }

  return { rootId: EXEC_MAP_ROOT_ID, nodes: [commanderNode, ...taskNodes], edges, stats }
}

/* ------------------------------------------------------------------ */
/* 2. 过滤与链路高亮                                                   */
/* ------------------------------------------------------------------ */

const edgeInvolves = (edge, nodeIds) => nodeIds.has(edge.from) && nodeIds.has(edge.to)

/**
 * 按视图模式裁剪图：all / active（含 1 跳已完成前置保底）/ focus_chain。
 * 任何模式下都保证不出现指向被裁节点的“断头边”。
 */
export function filterExecutionMapGraph(graph, { mode = 'all', focusTaskId = '' } = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  const normalizedMode = EXEC_MAP_VIEW_MODES.includes(mode) ? mode : 'all'
  const focusId = collapse(focusTaskId)
  const taskNodes = nodes.filter((node) => node.kind === 'task')

  if (normalizedMode === 'active') {
    const keep = new Set([EXEC_MAP_ROOT_ID])
    const openTasks = taskNodes.filter((node) => !EXEC_MAP_TERMINAL_STATES.includes(node.status))
    if (openTasks.length === 0) {
      return { ...graph, mode: 'all', requestedMode: 'active', focusTaskId: focusId, nodes, edges, chainNodeIds: [], chainEdgeIds: [], fallbackAll: true }
    }
    for (const node of openTasks) keep.add(node.id)
    // 1 跳前置保底：让“依赖已完成、目标还在跑”的链路不断头。
    for (const edge of edges) {
      if (keep.has(edge.to) && !keep.has(edge.from)) keep.add(edge.from)
    }
    const dimmedIds = new Set([...keep].filter((id) => id !== EXEC_MAP_ROOT_ID && !openTasks.some((node) => node.id === id)))
    return {
      ...graph,
      mode: 'active',
      requestedMode: 'active',
      focusTaskId: focusId,
      nodes: nodes.filter((node) => keep.has(node.id)).map((node) => (dimmedIds.has(node.id) ? { ...node, dimmed: true } : node)),
      edges: edges.filter((edge) => edgeInvolves(edge, keep)),
      chainNodeIds: [],
      chainEdgeIds: [],
      fallbackAll: false,
    }
  }

  if (normalizedMode === 'focus_chain' && focusId && taskNodes.some((node) => node.id === focusId)) {
    const upstream = new Set()
    const downstream = new Set()
    const upQueue = [focusId]
    while (upQueue.length > 0) {
      const current = upQueue.shift()
      for (const edge of edges) {
        if (edge.to === current && !upstream.has(edge.from) && edge.from !== focusId) {
          upstream.add(edge.from)
          if (edge.from !== EXEC_MAP_ROOT_ID) upQueue.push(edge.from)
        }
      }
    }
    const downQueue = [focusId]
    while (downQueue.length > 0) {
      const current = downQueue.shift()
      for (const edge of edges) {
        if (edge.from === current && !downstream.has(edge.to) && edge.to !== focusId) {
          downstream.add(edge.to)
          downQueue.push(edge.to)
        }
      }
    }
    const chainNodeIds = [EXEC_MAP_ROOT_ID, ...upstream, focusId, ...downstream].filter((id, index, all) => all.indexOf(id) === index)
    const keep = new Set(chainNodeIds)
    const chainEdges = edges.filter((edge) => edgeInvolves(edge, keep) && (keep.has(edge.from) && keep.has(edge.to)))
    // 链路之外的同级节点整体压暗而不是删掉，用户仍能看到全局上下文。
    const dimmedIds = new Set(nodes.filter((node) => !keep.has(node.id)).map((node) => node.id))
    return {
      ...graph,
      mode: 'focus_chain',
      requestedMode: 'focus_chain',
      focusTaskId: focusId,
      nodes: nodes.map((node) => (dimmedIds.has(node.id) ? { ...node, dimmed: true } : node)),
      edges: chainEdges,
      chainNodeIds,
      chainEdgeIds: chainEdges.map((edge) => edge.id),
      fallbackAll: false,
    }
  }

  return {
    ...graph,
    mode: 'all',
    requestedMode: normalizedMode,
    focusTaskId: focusId,
    nodes,
    edges,
    chainNodeIds: [],
    chainEdgeIds: [],
    fallbackAll: false,
  }
}

/** 选中节点时的即时高亮链：向上找全部祖先、向下找全部后代。 */
export function computeHighlightChain(graph, selectedTaskId) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  const focusId = collapse(selectedTaskId)
  if (!focusId || !nodes.some((node) => node.id === focusId)) return { nodeIds: [], edgeIds: [] }
  const nodeIds = new Set([focusId])
  const edgeIds = new Set()
  const upQueue = [focusId]
  while (upQueue.length > 0) {
    const current = upQueue.shift()
    for (const edge of edges) {
      if (edge.to !== current) continue
      edgeIds.add(edge.id)
      if (!nodeIds.has(edge.from)) {
        nodeIds.add(edge.from)
        if (edge.from !== EXEC_MAP_ROOT_ID) upQueue.push(edge.from)
      }
    }
  }
  const downQueue = [focusId]
  while (downQueue.length > 0) {
    const current = downQueue.shift()
    for (const edge of edges) {
      if (edge.from !== current) continue
      edgeIds.add(edge.id)
      if (!nodeIds.has(edge.to)) {
        nodeIds.add(edge.to)
        downQueue.push(edge.to)
      }
    }
  }
  return { nodeIds: [...nodeIds], edgeIds: [...edgeIds] }
}

/* ------------------------------------------------------------------ */
/* 3. 布局                                                            */
/* ------------------------------------------------------------------ */

function nodeSize(node, options) {
  return node.kind === 'commander'
    ? { width: options.rootWidth, height: options.rootHeight }
    : { width: options.nodeWidth, height: options.nodeHeight }
}

/** 有向图去掉回边（DFS 灰边），保证交给 dagre 的是 DAG；返回可安全布局的边集合。 */
function stripBackEdges(nodes, edges) {
  const adjacency = new Map()
  for (const node of nodes) adjacency.set(node.id, [])
  for (const edge of edges) adjacency.get(edge.from)?.push(edge.to)
  const color = new Map()
  const back = new Set()
  const visit = (id) => {
    color.set(id, 'gray')
    for (const next of adjacency.get(id) || []) {
      const state = color.get(next) || 'white'
      if (state === 'gray') back.add(`${id}->${next}`)
      else if (state === 'white') visit(next)
    }
    color.set(id, 'black')
  }
  for (const node of nodes) if ((color.get(node.id) || 'white') === 'white') visit(node.id)
  return edges.filter((edge) => !back.has(`${edge.from}->${edge.to}`))
}

function topologicalLayers(nodes, edges) {
  const indegree = new Map(nodes.map((node) => [node.id, 0]))
  const adjacency = new Map(nodes.map((node) => [node.id, []]))
  for (const edge of edges) {
    if (!indegree.has(edge.to) || !adjacency.has(edge.from)) continue
    indegree.set(edge.to, indegree.get(edge.to) + 1)
    adjacency.get(edge.from).push(edge.to)
  }
  const layer = new Map()
  const queue = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id)
  for (const id of queue) layer.set(id, 0)
  let cursor = 0
  while (cursor < queue.length) {
    const id = queue[cursor]
    cursor += 1
    for (const next of adjacency.get(id) || []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(id) ?? 0) + 1))
      indegree.set(next, indegree.get(next) - 1)
      if (indegree.get(next) === 0) queue.push(next)
    }
  }
  // 环上残留的节点：统一压到最后一层，绝不死循环。
  const maxLayer = layer.size > 0 ? Math.max(...layer.values()) : 0
  for (const node of nodes) if (!layer.has(node.id)) layer.set(node.id, maxLayer + 1)
  return layer
}

function layeredFallbackLayout(nodeSpecs, edges, direction, options) {
  const layers = topologicalLayers(nodeSpecs, edges)
  const grouped = new Map()
  for (const node of nodeSpecs) {
    const layerIndex = layers.get(node.id) ?? 0
    if (!grouped.has(layerIndex)) grouped.set(layerIndex, [])
    grouped.get(layerIndex).push(node)
  }
  const positioned = new Map()
  let cursor = options.margin
  for (const layerIndex of [...grouped.keys()].sort((a, b) => a - b)) {
    const layerNodes = grouped.get(layerIndex)
    let cross = options.margin
    for (const node of layerNodes) {
      const size = nodeSize(node, options)
      positioned.set(node.id, direction === 'TB'
        ? { x: cross, y: cursor, width: size.width, height: size.height }
        : { x: cursor, y: cross, width: size.width, height: size.height })
      cross += (direction === 'TB' ? size.width : size.height) + options.nodesep
    }
    const layerDepth = Math.max(...layerNodes.map((node) => (direction === 'TB' ? nodeSize(node, options).height : nodeSize(node, options).width)))
    cursor += layerDepth + options.ranksep
  }
  return positioned
}

function edgePath(from, to, direction) {
  const a = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
  const b = { x: to.x + to.width / 2, y: to.y + to.height / 2 }
  const start = direction === 'TB' ? { x: from.x + from.width / 2, y: from.y + from.height } : { x: from.x + from.width, y: from.y + from.height / 2 }
  const end = direction === 'TB' ? { x: to.x + to.width / 2, y: to.y } : { x: to.x, y: to.y + to.height / 2 }
  const c1 = direction === 'TB'
    ? { x: start.x, y: start.y + Math.max(18, (end.y - start.y) / 2) }
    : { x: start.x + Math.max(18, (end.x - start.x) / 2), y: start.y }
  const c2 = direction === 'TB'
    ? { x: end.x, y: end.y - Math.max(18, (end.y - start.y) / 2) }
    : { x: end.x - Math.max(18, (end.x - start.x) / 2), y: end.y }
  const fallback = Math.hypot(end.x - start.x, end.y - start.y)
  if (!Number.isFinite(fallback)) return `M ${a.x} ${a.y} L ${b.x} ${b.y}`
  return `M ${start.x} ${start.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${end.x} ${end.y}`
}

function pathFromDagrePoints(points, direction) {
  if (!Array.isArray(points) || points.length < 2) return ''
  const pts = points.map((p) => ({ x: finite(p?.x), y: finite(p?.y) }))
  const first = pts[0]
  const last = pts[pts.length - 1]
  const horizontal = direction !== 'TB'
  const mid = horizontal ? { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 } : { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 }
  const c1 = horizontal ? { x: mid.x, y: first.y } : { x: first.x, y: mid.y }
  const c2 = horizontal ? { x: mid.x, y: last.y } : { x: last.x, y: mid.y }
  return `M ${first.x} ${first.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${last.x} ${last.y}`
}

function normalizePositions(positioned, options) {
  const values = [...positioned.values()]
  const minX = Math.min(...values.map((item) => item.x))
  const minY = Math.min(...values.map((item) => item.y))
  const shiftX = minX < 0 ? -minX : 0
  const shiftY = minY < 0 ? -minY : 0
  const normalized = new Map()
  for (const [id, item] of positioned.entries()) {
    normalized.set(id, { ...item, x: Math.round(item.x + shiftX), y: Math.round(item.y + shiftY) })
  }
  const maxX = Math.max(...[...normalized.values()].map((item) => item.x + item.width))
  const maxY = Math.max(...[...normalized.values()].map((item) => item.y + item.height))
  return {
    nodes: [...normalized.entries()].map(([id, item]) => ({ id, ...item })),
    bounds: { width: Math.max(0, Math.round(maxX + options.margin)), height: Math.max(0, Math.round(maxY + options.margin)) },
    shift: { x: shiftX, y: shiftY },
  }
}

/**
 * 确定性 DAG 布局。dagre 失败 / 图含环 / 坐标非有限时，静默降级到拓扑分层布局。
 */
export function layoutExecutionMap(graph, options = {}) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  const direction = options.direction === 'TB' ? 'TB' : 'LR'
  const settings = {
    ...EXEC_MAP_LAYOUT_DEFAULTS,
    ...Object.fromEntries(Object.entries(options).filter(([key, value]) => key in EXEC_MAP_LAYOUT_DEFAULTS && Number.isFinite(Number(value))).map(([key, value]) => [key, Number(value)])),
  }

  const nodeSpecs = nodes.map((node) => ({ id: node.id, kind: node.kind, ...nodeSize(node, settings) }))
  const nodeIds = new Set(nodeSpecs.map((node) => node.id))
  const allEdges = edges.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to))
  // 回边只从 dagre 输入里剔除（否则 dagre 会抛错），但仍会以回退路径画出来。
  const safeEdges = stripBackEdges(nodeSpecs, allEdges)
  const safeEdgeIds = new Set(safeEdges.map((edge) => edge.id))

  let positioned = new Map()
  let edgePoints = new Map()
  let usedDagre = false

  if (dagre && typeof dagre.layout === 'function' && dagre.graphlib?.Graph) {
    try {
      const g = new dagre.graphlib.Graph({ multigraph: false, compound: false })
      g.setGraph({
        rankdir: direction,
        nodesep: settings.nodesep,
        ranksep: settings.ranksep,
        marginx: settings.margin,
        marginy: settings.margin,
      })
      g.setDefaultEdgeLabel(() => ({}))
      for (const node of nodeSpecs) g.setNode(node.id, { width: node.width, height: node.height })
      for (const edge of safeEdges) g.setEdge(edge.from, edge.to, {})
      dagre.layout(g)
      for (const node of nodeSpecs) {
        const laidOut = g.node(node.id)
        if (!laidOut || !Number.isFinite(laidOut.x) || !Number.isFinite(laidOut.y)) throw new Error('non-finite layout')
        positioned.set(node.id, {
          x: laidOut.x - node.width / 2,
          y: laidOut.y - node.height / 2,
          width: node.width,
          height: node.height,
        })
      }
      for (const edge of safeEdges) {
        const laidOutEdge = g.edge(edge.from, edge.to)
        edgePoints.set(edge.id, laidOutEdge?.points || [])
      }
      usedDagre = positioned.size === nodeSpecs.length
    } catch {
      usedDagre = false
      positioned = new Map()
      edgePoints = new Map()
    }
  }

  if (!usedDagre) positioned = layeredFallbackLayout(nodeSpecs, safeEdges, direction, settings)

  const normalized = normalizePositions(positioned, settings)
  const shift = normalized.shift || { x: 0, y: 0 }
  const nodeById = new Map(normalized.nodes.map((node) => [node.id, node]))
  const layoutEdges = allEdges.map((edge) => {
    const from = nodeById.get(edge.from)
    const to = nodeById.get(edge.to)
    const points = safeEdgeIds.has(edge.id) ? edgePoints.get(edge.id) : null
    const dagrePath = pathFromDagrePoints(
      Array.isArray(points) ? points.map((point) => ({ x: finite(point?.x) + shift.x, y: finite(point?.y) + shift.y })) : null,
      direction,
    )
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      stacked: edge.stacked === true,
      active: edge.active === true,
      path: dagrePath || (from && to ? edgePath(from, to, direction) : ''),
    }
  }).filter((edge) => edge.path)

  return { nodes: normalized.nodes, edges: layoutEdges, bounds: normalized.bounds, direction, usedDagre }
}

/* ------------------------------------------------------------------ */
/* 4. 相机与持久化                                                     */
/* ------------------------------------------------------------------ */

export function clampCamera(camera) {
  const x = Number(camera?.x)
  const y = Number(camera?.y)
  const scale = Number(camera?.scale)
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    scale: Number.isFinite(scale) ? Math.min(EXEC_MAP_MAX_SCALE, Math.max(EXEC_MAP_MIN_SCALE, scale)) : 1,
  }
}

/** 整图居中适配；小图最多放到 1.0，避免单节点被放大到糊屏。 */
export function computeFitCamera(bounds, viewport, padding = 24) {
  const width = finite(bounds?.width)
  const height = finite(bounds?.height)
  const vw = finite(viewport?.width)
  const vh = finite(viewport?.height)
  const pad = Math.max(0, finite(padding, 24))
  if (width <= 0 || height <= 0 || vw <= 0 || vh <= 0) return { x: 0, y: 0, scale: 1 }
  const usableW = Math.max(1, vw - pad * 2)
  const usableH = Math.max(1, vh - pad * 2)
  const raw = Math.min(usableW / width, usableH / height, EXEC_MAP_DEFAULT_FIT_SCALE_MAX)
  const scale = clampCamera({ scale: raw }).scale
  return {
    x: Math.round((vw - width * scale) / 2),
    y: Math.round((vh - height * scale) / 2),
    scale,
  }
}

function cameraKey(sessionId) {
  return `${EXEC_MAP_CAMERA_KEY_PREFIX}${collapse(sessionId) || 'default'}`
}

export function readExecutionMapCamera(storage, sessionId) {
  const key = cameraKey(sessionId)
  try {
    const raw = storage?.getItem?.(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    const x = Number(parsed?.x)
    const y = Number(parsed?.y)
    const scale = Number(parsed?.scale)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(scale)) return null
    return clampCamera({ x, y, scale })
  } catch {
    return null
  }
}

export function writeExecutionMapCamera(storage, sessionId, camera) {
  const key = cameraKey(sessionId)
  try {
    const next = clampCamera(camera)
    storage?.setItem?.(key, JSON.stringify(next))
    return next
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 5. 实时流折叠摘要                                                   */
/* ------------------------------------------------------------------ */

function commandLabel(command) {
  if (!command || typeof command !== 'object') return ''
  const name = collapse(command.command) || collapse(command.name)
  if (!name) return ''
  const failed = command.status === 'failed' || command.status === 'error' || (Number.isFinite(Number(command.exitCode)) && Number(command.exitCode) !== 0)
  const done = command.status === 'ok' || command.status === 'completed' || (Number.isFinite(Number(command.exitCode)) && Number(command.exitCode) === 0)
  const mark = failed ? '✗' : done ? '✓' : '·'
  return `${mark} ${name}`
}

function fileLabel(file) {
  if (typeof file === 'string') return file
  if (!file || typeof file !== 'object') return ''
  return collapse(file.path) || collapse(file.name) || collapse(file.relPath)
}

export function extractLiveStreamPreview(streamState = {}) {
  const commands = Array.isArray(streamState?.commands) ? streamState.commands : []
  const files = Array.isArray(streamState?.files) ? streamState.files : []
  const text = typeof streamState?.text === 'string' ? streamState.text : ''
  const toolCount = commands.length + files.length

  let latestLabel = ''
  const lastCommand = commands.length > 0 ? commandLabel(commands[commands.length - 1]) : ''
  if (lastCommand) latestLabel = lastCommand
  if (!latestLabel && files.length > 0) latestLabel = fileLabel(files[files.length - 1])
  const latestToolLabel = toText(latestLabel, STREAM_LABEL_MAX)

  const tailLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-STREAM_TAIL_LINES)
    .map((line) => toText(line, STREAM_TAIL_LINE_MAX))

  return { toolCount, latestToolLabel, tailLines }
}
