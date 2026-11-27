import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Phase 1 起渲染器不再打进 旧客户端包；钩子断言直接扫 packages/concerto-ui 源码。
function readUiSources() {
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (p.endsWith('.js') || p.endsWith('.jsx')) out.push(readFileSync(p, 'utf8'))
    }
  }
  walk(resolve('packages/concerto-ui'))
  return out.join('\n')
}
import {
  buildExecutionMapGraph,
  filterExecutionMapGraph,
  computeHighlightChain,
  layoutExecutionMap,
  clampCamera,
  computeFitCamera,
  readExecutionMapCamera,
  writeExecutionMapCamera,
  extractLiveStreamPreview,
  EXEC_MAP_CAMERA_KEY_PREFIX,
  EXEC_MAP_MIN_SCALE,
  EXEC_MAP_MAX_SCALE,
} from '../packages/concerto-core/domain/execution_map.mjs'
import { createTeamRuntime } from '../packages/concerto-core/runtime/team_runtime.mjs'

function makeSnapshot() {
  return {
    teamName: '交响团',
    metadata: {
      commander: { id: 'c1', name: '指挥' },
      members: [
        { id: 'w1', roleKind: 'worker', name: '甲' },
        { id: 'w2', roleKind: 'worker', name: '乙' },
      ],
    },
    tasks: [
      {
        taskId: 'task-1', title: '接口契约', state: 'completed', viewState: 'completed', attempt: 1, memberId: 'w1',
        progress: [{ note: '契约已定稿', at: '2026-01-01T00:00:00Z' }],
        worktree: { path: './wt1', stackedFromTaskId: '' },
      },
      {
        taskId: 'task-2', title: '实现服务', state: 'running', viewState: 'running', attempt: 2, memberId: 'w1',
        dependsOn: ['task-1'], executionId: 'exec-2', blockedReason: null,
        progress: [{ note: '正在写 handler', at: '2026-01-01T00:05:00Z' }],
        steers: [{ steerId: 's1', status: 'delivered', delivery: 'steered_hosted', text: '补 401 用例', createdAt: '2026-01-01T00:06:00Z' }],
        worktree: { path: './wt2', stackedFromTaskId: 'task-1' },
      },
      {
        taskId: 'task-3', title: '写端到端测试', state: 'pending', viewState: 'pending', attempt: 1, memberId: 'w2',
        dependsOn: ['task-2'],
      },
      {
        taskId: 'task-4', title: '等待审批', state: 'running', viewState: 'running', attempt: 1, memberId: 'w2',
        dependsOn: ['task-1'], executionId: 'exec-4',
      },
      {
        taskId: 'task-5', title: '已取消', state: 'cancelled', viewState: 'cancelled', attempt: 1, memberId: 'w1',
      },
      {
        taskId: 'task-6', title: '阻塞待换人', state: 'blocked', viewState: 'blocked', attempt: 1, memberId: 'w1',
        blockedReason: '依赖环境缺失',
        dependsOn: ['task-4'],
      },
    ],
    executions: [
      { executionId: 'exec-2', taskId: 'task-2', memberId: 'w1', state: 'running', connectorId: 'codex', kind: 'worker', createdAt: '2026-01-01T00:04:00Z' },
      { executionId: 'exec-4', taskId: 'task-4', memberId: 'w2', state: 'waiting_approval', connectorId: 'claude', kind: 'worker', createdAt: '2026-01-01T00:07:00Z' },
      { executionId: 'exec-old', taskId: 'task-2', memberId: 'w1', state: 'finished', connectorId: 'codex', kind: 'worker', createdAt: '2026-01-01T00:00:00Z' },
    ],
    requests: [
      { requestId: 'req-1', taskId: 'task-4', executionId: 'exec-4', kind: 'approval', status: 'pending', createdAt: '2026-01-01T00:08:00Z', payload: { command: 'rm -rf build' } },
      { requestId: 'req-old', taskId: 'task-4', executionId: 'exec-4', kind: 'question', status: 'decided', createdAt: '2026-01-01T00:01:00Z' },
    ],
    commanderStatus: { phase: 'thinking', summary: '正在拆解', updatedAt: '2026-01-01T00:09:00Z' },
    planGate: { status: 'pending', planRef: 'plan-1' },
  }
}

test('buildExecutionMapGraph: commander root, semantic edges, active flags, pending approval, steer and failover', () => {
  const graph = buildExecutionMapGraph(makeSnapshot())

  assert.equal(graph.rootId, 'commander')
  assert.equal(graph.nodes[0].id, 'commander')
  assert.equal(graph.nodes[0].kind, 'commander')
  assert.equal(graph.nodes[0].title, '交响团')
  assert.equal(graph.nodes[0].commanderStatus.phase, 'thinking')
  assert.equal(graph.nodes[0].planGate.status, 'pending')
  assert.equal(graph.nodes[0].stats.total, 6)

  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  assert.equal(byId.get('task-2').status, 'running')
  assert.equal(byId.get('task-2').isActive, true)
  assert.equal(byId.get('task-2').activeExecution.executionId, 'exec-2')
  assert.equal(byId.get('task-2').latestSteer.steerId, 's1')
  assert.equal(byId.get('task-2').stackedFromTaskId, 'task-1')
  assert.equal(byId.get('task-4').status, 'waiting_approval')
  assert.equal(byId.get('task-4').pendingRequest.requestId, 'req-1')
  assert.equal(byId.get('task-6').canFailover, true, '阻塞任务且有其他 worker 才能换人')
  assert.match(byId.get('task-6').summaryLine, /依赖环境缺失/)
  assert.equal(byId.get('task-1').canFailover, false, '已完成任务不需要换人')
  assert.equal(byId.get('task-5').status, 'cancelled')

  const edgeKeys = graph.edges.map((edge) => `${edge.from}->${edge.to}:${edge.kind}`)
  assert.deepEqual(edgeKeys, [
    'commander->task-1:dispatch',
    'commander->task-5:dispatch',
    'task-1->task-2:stacked', // dependency 与 stacked 重合时升级为 stacked，只留一条
    'task-1->task-4:dependency',
    'task-2->task-3:dependency',
    'task-4->task-6:dependency',
  ])
  assert.equal(graph.edges.filter((edge) => edge.from === 'task-1' && edge.to === 'task-2').length, 1, '重合边必须去重')

  const stacked = graph.edges.find((edge) => edge.from === 'task-1' && edge.to === 'task-2')
  assert.equal(stacked.stacked, true)
  assert.equal(stacked.active, true, '目标活跃 → 边点亮')
  const doneToPending = graph.edges.find((edge) => edge.from === 'task-2' && edge.to === 'task-3')
  assert.equal(doneToPending.active, false, '源未完成且目标待派发 → 不点亮')
  const dispatchEdge = graph.edges.find((edge) => edge.to === 'task-5')
  assert.equal(dispatchEdge.active, false)

  assert.equal(graph.stats.completed, 1)
  assert.equal(graph.stats.active, 2)
  assert.equal(graph.stats.blocked, 1)
})

test('filterExecutionMapGraph: all / active (with 1-hop predecessor) / all-terminal fallback / focus_chain', () => {
  const graph = buildExecutionMapGraph(makeSnapshot())

  const all = filterExecutionMapGraph(graph, { mode: 'all' })
  assert.equal(all.nodes.length, graph.nodes.length)
  assert.equal(all.edges.length, graph.edges.length)
  assert.equal(all.fallbackAll, false)

  const active = filterExecutionMapGraph(graph, { mode: 'active' })
  const activeIds = active.nodes.map((node) => node.id).sort()
  // 非终态：task-2 running、task-3 pending、task-4 waiting_approval、task-6 blocked；
  // 1 跳前置保底补回 task-1（task-2 的上游），但不得把已取消的 task-5 带回来。
  assert.deepEqual(activeIds, ['commander', 'task-1', 'task-2', 'task-3', 'task-4', 'task-6'])
  assert.equal(active.nodes.find((node) => node.id === 'task-1').dimmed, true, '补回的前置节点必须压暗')
  assert.equal(active.nodes.find((node) => node.id === 'task-2').dimmed, undefined)
  assert.ok(!activeIds.includes('task-5'))
  assert.equal(active.edges.every((edge) => activeIds.includes(edge.from) && activeIds.includes(edge.to)), true, '不得留断头边')

  const terminalOnly = buildExecutionMapGraph({
    teamName: 't', metadata: { commander: { id: 'c1' }, members: [] },
    tasks: [{ taskId: 'task-1', title: 'a', state: 'completed', viewState: 'completed', attempt: 1 }],
    executions: [], requests: [],
  })
  const fallenBack = filterExecutionMapGraph(terminalOnly, { mode: 'active' })
  assert.equal(fallenBack.fallbackAll, true)
  assert.equal(fallenBack.mode, 'all')
  assert.equal(fallenBack.nodes.length, 2)

  const chain = filterExecutionMapGraph(graph, { mode: 'focus_chain', focusTaskId: 'task-2' })
  const chainIds = chain.nodes.filter((node) => !node.dimmed).map((node) => node.id).sort()
  assert.deepEqual(chainIds, ['commander', 'task-1', 'task-2', 'task-3'], '必须含祖先 + 目标 + 后代，且不混入旁支')
  assert.ok(!chain.chainNodeIds.includes('task-4'))
  assert.deepEqual(chain.chainEdgeIds.sort(), ['commander->task-1', 'task-1->task-2', 'task-2->task-3'])
  assert.equal(chain.nodes.find((node) => node.id === 'task-4').dimmed, true)

  const missingFocus = filterExecutionMapGraph(graph, { mode: 'focus_chain', focusTaskId: 'nope' })
  assert.equal(missingFocus.mode, 'all')
  assert.equal(missingFocus.nodes.length, graph.nodes.length)
})

test('computeHighlightChain: ancestors and descendants of the selected node, commander included', () => {
  const graph = buildExecutionMapGraph(makeSnapshot())
  const chain = computeHighlightChain(graph, 'task-4')
  assert.deepEqual(chain.nodeIds.sort(), ['commander', 'task-1', 'task-4', 'task-6'])
  assert.deepEqual(chain.edgeIds.sort(), ['commander->task-1', 'task-1->task-4', 'task-4->task-6'])
  assert.deepEqual(computeHighlightChain(graph, '').nodeIds, [])
  assert.deepEqual(computeHighlightChain(graph, 'nope').nodeIds, [])
})

function assertUsableLayout(layout, label) {
  assert.ok(layout.bounds.width > 0, `${label}: width`)
  assert.ok(layout.bounds.height > 0, `${label}: height`)
  for (const node of layout.nodes) {
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.equal(Number.isFinite(node[key]), true, `${label}: ${node.id}.${key} must be finite`)
    }
    assert.ok(node.width > 0 && node.height > 0, `${label}: node size must be positive`)
    assert.ok(node.x >= 0 && node.y >= 0, `${label}: node must stay inside positive space`)
  }
  assert.equal(layout.edges.every((edge) => edge.path.startsWith('M ') && !/NaN|Infinity/.test(edge.path)), true, `${label}: edge paths`)
}

function assertNoOverlap(layout, label) {
  const nodes = layout.nodes
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i]
      const b = nodes[j]
      const overlapX = a.x < b.x + b.width && b.x < a.x + a.width
      const overlapY = a.y < b.y + b.height && b.y < a.y + a.height
      assert.equal(overlapX && overlapY, false, `${label}: ${a.id} overlaps ${b.id}`)
    }
  }
}

test('layoutExecutionMap: LR and TB produce finite non-overlapping geometry', () => {
  const graph = buildExecutionMapGraph(makeSnapshot())
  const lr = layoutExecutionMap(graph, { direction: 'LR' })
  assert.equal(lr.direction, 'LR')
  assert.equal(lr.nodes.length, graph.nodes.length)
  assert.equal(lr.edges.length, graph.edges.length)
  assertUsableLayout(lr, 'LR')
  assertNoOverlap(lr, 'LR')
  const commander = lr.nodes.find((node) => node.id === 'commander')
  const task2 = lr.nodes.find((node) => node.id === 'task-2')
  assert.ok(task2.x > commander.x, 'LR: 下游节点必须在根节点右侧')

  const tb = layoutExecutionMap(graph, { direction: 'TB' })
  assert.equal(tb.direction, 'TB')
  assertUsableLayout(tb, 'TB')
  assertNoOverlap(tb, 'TB')
  const task2Row = tb.nodes.find((node) => node.id === 'task-2')
  assert.ok(task2Row.y > tb.nodes.find((node) => node.id === 'commander').y, 'TB: 下游节点必须在根节点下方')
})

test('layoutExecutionMap: cyclic graph degrades to layered fallback without NaN or throwing', () => {
  const cyclic = {
    nodes: [
      { id: 'commander', kind: 'commander' },
      { id: 'a', kind: 'task' },
      { id: 'b', kind: 'task' },
      { id: 'c', kind: 'task' },
    ],
    edges: [
      { id: 'commander->a', from: 'commander', to: 'a', kind: 'dispatch' },
      { id: 'a->b', from: 'a', to: 'b', kind: 'dependency' },
      { id: 'b->a', from: 'b', to: 'a', kind: 'dependency' },
      { id: 'b->c', from: 'b', to: 'c', kind: 'dependency' },
      { id: 'c->b', from: 'c', to: 'b', kind: 'stacked' },
    ],
  }
  const layout = layoutExecutionMap(cyclic, { direction: 'LR' })
  assertUsableLayout(layout, 'cyclic')
  assertNoOverlap(layout, 'cyclic')
  assert.equal(layout.nodes.length, 4)
  assert.equal(layout.edges.length, 5, '回边不参与 dagre 布局，但仍必须以回退路径画出来')
  assert.equal(layout.usedDagre, true, '回边被剔除后可安全使用 dagre')
  for (const node of layout.nodes) {
    assert.notEqual(node.x, undefined)
  }
})

test('camera: clamp, fit (never above 1.0), persistence and corrupted storage fallback', () => {
  assert.deepEqual(clampCamera({ x: 1, y: 2, scale: 9 }), { x: 1, y: 2, scale: EXEC_MAP_MAX_SCALE })
  assert.deepEqual(clampCamera({ x: Number.NaN, y: 'bad', scale: 0.01 }), { x: 0, y: 0, scale: EXEC_MAP_MIN_SCALE })

  const small = computeFitCamera({ width: 200, height: 120 }, { width: 1000, height: 600 })
  assert.ok(small.scale <= 1.0, '小图不得被放大超过 1.0')
  assert.ok(small.scale >= EXEC_MAP_MIN_SCALE)
  const big = computeFitCamera({ width: 5000, height: 3000 }, { width: 1000, height: 600 })
  assert.ok(big.scale < 1, '大图必须按比例缩小')
  assert.ok(Number.isFinite(big.x) && Number.isFinite(big.y))
  assert.deepEqual(computeFitCamera({ width: 0, height: 0 }, { width: 0, height: 0 }), { x: 0, y: 0, scale: 1 })

  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, value) },
    removeItem: (key) => { store.delete(key) },
  }
  assert.equal(readExecutionMapCamera(storage, 's1'), null, '无记忆时返回 null')
  writeExecutionMapCamera(storage, 's1', { x: 12, y: -8, scale: 2.4 })
  assert.deepEqual(readExecutionMapCamera(storage, 's1'), { x: 12, y: -8, scale: EXEC_MAP_MAX_SCALE })
  assert.ok(store.has(`${EXEC_MAP_CAMERA_KEY_PREFIX}s1`), '键必须带版本前缀')

  store.set(`${EXEC_MAP_CAMERA_KEY_PREFIX}broken`, '{not json')
  assert.equal(readExecutionMapCamera(storage, 'broken'), null, '损坏 JSON 必须回落 null')
  store.set(`${EXEC_MAP_CAMERA_KEY_PREFIX}weird`, JSON.stringify({ x: 'a', y: null, scale: [] }))
  assert.equal(readExecutionMapCamera(storage, 'weird'), null, '非数字坐标必须回落 null')

  const throwing = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('denied') },
  }
  assert.equal(readExecutionMapCamera(throwing, 's1'), null)
  assert.equal(writeExecutionMapCamera(throwing, 's1', { x: 1, y: 1, scale: 1 }), null)
})

test('extractLiveStreamPreview: tool count, latest label, tail lines trimmed to two', () => {
  const preview = extractLiveStreamPreview({
    text: 'line 1\n\n   \nline 2\n' + 'x'.repeat(120) + '\nline 4\n',
    commands: [{ command: 'npm test', status: 'ok' }, { command: 'git diff' }],
    files: ['src/app.js', { path: 'a/very/long/path/that/should/be/truncated/to/thirty/six/chars.js' }],
  })
  assert.equal(preview.toolCount, 4)
  assert.equal(preview.latestToolLabel, '· git diff')
  assert.equal(preview.tailLines.length, 2)
  assert.equal(preview.tailLines[0].length <= 85, true, '尾行必须截断')
  assert.equal(preview.tailLines[1], 'line 4')

  const fileOnly = extractLiveStreamPreview({ commands: [{ command: 'npm run build', exitCode: 0 }], files: [], text: '' })
  assert.equal(fileOnly.latestToolLabel, '✓ npm run build')
  assert.deepEqual(fileOnly.tailLines, [])

  const failed = extractLiveStreamPreview({ commands: [{ command: 'npm test', exitCode: 1 }] })
  assert.equal(failed.latestToolLabel, '✗ npm test')
  assert.equal(extractLiveStreamPreview().toolCount, 0)
})

test('built bundle ships the execution map hooks without breaking hosted-theme invariants', () => {
  const raw = readUiSources()
  // esbuild 以 ascii charset 输出，中文与 emoji 均为 \uXXXX 转义，比对前先解码。
  const bundle = raw
    .replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  assert.ok(/data-concerto-section["']?\s*[:=]\s*["']execution-map["']/.test(bundle), '概览里必须有执行地图分区')
  assert.ok(bundle.includes('data-concerto-map-node'), '任务节点必须有稳定 data 钩子')
  assert.ok(bundle.includes('data-concerto-exec-map-toolbar'), '必须有紧凑工具栏')
  assert.ok(bundle.includes('readExecutionMapCamera('), '相机记忆读取必须由组件承载')
  assert.ok(bundle.includes('data-concerto-live-stage'), '支柱 1 的实时舞台钩子必须保留')
  assert.ok(bundle.includes('data-concerto-task-id'), '支柱 1 划选追问锚点必须保留')
  assert.ok(bundle.includes('data-conversation-scroll'), '支柱 1 的限域隐藏规则必须仍在')
  for (const nodeType of ['.concerto-exec-map', '.concerto-map-workspace', '.concerto-map-node', '.concerto-map-edge']) {
    assert.ok(bundle.includes(nodeType), `缺少样式 ${nodeType}`)
  }
  assert.ok(bundle.includes('prefers-reduced-motion'), '必须保留 reduced-motion 降级')
  // 颜色与字号令牌化由 test/theme_tokens.test.mjs 全量把关（bundle 内含宿主回退主题常量，不能整包断言）。
})

test('ExecutionMap component binds SVG paths and pulses to layout.edges and forwards memberId', () => {
  const src = readFileSync(new URL('../packages/concerto-ui/components/ExecutionMap.js', import.meta.url), 'utf8')
  assert.ok(src.includes('layout.edges.map(renderEdge)'), 'SVG 边必须读含 path 的 layout.edges，否则 d 会变成 undefined')
  assert.ok(src.includes('layout.edges.filter((edge) => edge.active)'), '脉冲点必须读含 path 的 layout.edges')
  assert.ok(!src.includes('filtered.edges.map(renderEdge)'), '不得从无 path 的 filtered.edges 渲染连线')
  assert.ok(src.includes('memberId: node.memberId'), '点击节点插话必须透传 memberId')
})

test('team_runtime getStatus projects dependsOn so ExecutionMap builds real dependency edges from live snapshots', () => {
  const rt = createTeamRuntime()
  rt.bindSession('s-dag', 'run-dag', {
    projectId: 'p-dag', teamId: 't-dag', teamName: 'DAG 团队', objective: '测依赖投影', configVersion: 1,
    commanderId: 'c1', commander: { id: 'c1', source: 'hosted' },
    members: [{ id: 'w1', source: 'hosted', roleKind: 'worker' }],
  })
  rt.submit({ decisionId: 'd1', expectedPlanRevision: 1, action: 'create_task', payload: { title: '前置任务', objective: 'o1', acceptance: ['a'], constraints: [], dependsOn: [], assigneeRole: 'worker' } }, 'run-dag')
  rt.submit({ decisionId: 'd2', expectedPlanRevision: 2, action: 'create_task', payload: { title: '下游任务', objective: 'o2', acceptance: ['a'], constraints: [], dependsOn: ['task-1'], assigneeRole: 'worker' } }, 'run-dag')
  const snap = rt.getStatus('run-dag')
  assert.deepEqual(snap.tasks.find((t) => t.taskId === 'task-2').dependsOn, ['task-1'])
  const graph = buildExecutionMapGraph(snap)
  assert.deepEqual(
    graph.edges.map((e) => `${e.from}->${e.to}:${e.kind}`),
    ['commander->task-1:dispatch', 'task-1->task-2:dependency'],
  )
})
