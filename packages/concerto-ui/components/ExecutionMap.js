import React from 'react'
import { h, request, subscribeExecutionStream, STATE_META } from '../api.js'
import { MemberGlyph } from './MemberSprite.js'
import { describeSteerStatus } from '../../concerto-core/domain/quick_ask.mjs'
import { buildTaskArtifactBadges } from '../../concerto-core/domain/structured_workspace.mjs'
import {
  EXEC_MAP_MAX_SCALE,
  EXEC_MAP_MIN_SCALE,
  buildExecutionMapGraph,
  clampCamera,
  computeFitCamera,
  computeHighlightChain,
  extractLiveStreamPreview,
  filterExecutionMapGraph,
  layoutExecutionMap,
  readExecutionMapCamera,
  writeExecutionMapCamera,
} from '../../concerto-core/domain/execution_map.mjs'

const MODE_LABELS = { all: '全部', active: '仅活跃', focus_chain: '聚焦当前链' }
const COMMANDER_PHASE = {
  thinking: '思考中',
  dispatching: '派发中',
  waiting: '等待确认',
  idle: '待命',
  working: '执行中',
  reviewing: '验收中',
}

const clampPercent = (scale) => `${Math.round(scale * 100)}%`

/** 活跃节点的实时流折叠预览：1 秒节流之外只做增量追加，绝不整段重排。 */
function LiveNodeStream({ sessionId, executionId, active }) {
  const [stream, setStream] = React.useState({ text: '', commands: [], files: [] })

  React.useEffect(() => {
    if (!active || !sessionId || !executionId) return undefined
    let alive = true
    setStream({ text: '', commands: [], files: [] })
    request(`/executions/stream?sessionId=${encodeURIComponent(sessionId)}&executionId=${encodeURIComponent(executionId)}`)
      .then((res) => {
        if (!alive || !res?.stream) return
        setStream({
          text: String(res.stream.text || ''),
          commands: Array.isArray(res.stream.commands) ? res.stream.commands : [],
          files: Array.isArray(res.stream.files) ? res.stream.files : [],
        })
      })
      .catch(() => {})
    const unsub = subscribeExecutionStream(sessionId, (ev) => {
      if (!alive || ev?.executionId !== executionId) return
      if (typeof ev.text === 'string' && ev.text) {
        setStream((prev) => {
          const next = `${prev.text}${ev.text}`
          return { ...prev, text: next.length > 4096 ? next.slice(next.length - 4096) : next }
        })
      }
      if (ev.command && ev.command.command) {
        setStream((prev) => ({ ...prev, commands: [...prev.commands, ev.command].slice(-20) }))
      }
      if (Array.isArray(ev.files) && ev.files.length > 0) {
        setStream((prev) => {
          const merged = [...prev.files]
          for (const file of ev.files) if (file && !merged.includes(file)) merged.push(file)
          return { ...prev, files: merged.slice(-40) }
        })
      }
    })
    return () => { alive = false; unsub?.() }
  }, [active, sessionId, executionId])

  const preview = extractLiveStreamPreview(stream)
  return h('div', { className: 'concerto-map-live', 'data-concerto-map-live': executionId },
    h('span', { className: 'concerto-map-live-capsule' },
      `⚙ 工具 ${preview.toolCount}`, preview.latestToolLabel ? ` · ${preview.latestToolLabel}` : ''),
    preview.tailLines.length > 0 && h('div', { className: 'concerto-map-live-tail' },
      preview.tailLines.map((line, index) => h('span', { key: index, className: 'concerto-map-live-line', title: line }, line))))
}

function nodeStatusLabel(node) {
  if (node.kind === 'commander') {
    const phase = node.commanderStatus?.phase || node.status
    return COMMANDER_PHASE[phase] || '待命'
  }
  const meta = STATE_META[node.status]
  if (node.status === 'waiting_approval') return '等待审批'
  if (node.status === 'waiting_input') return '等待回答'
  return meta?.label || node.status
}

function mapStatusTone(node) {
  if (node.kind === 'commander') return node.commanderStatus ? 'running' : 'idle'
  if (node.status === 'waiting_approval' || node.status === 'waiting_input') return 'attention'
  if (node.status === 'failed') return 'blocked'
  return node.status
}

export function ExecutionMap({
  sessionId,
  snapshot,
  selectedTaskId = '',
  inspectorWide = false,
  canAct = false,
  onSelectTask,
  onQuickAskTask,
  onQuickAskGlobal,
  onApprove,
  onFailover,
  viewObjects = [],
  onOpenArtifact = null,
  onOpenDetail = null,
}) {
  const viewportRef = React.useRef(null)
  const stageRef = React.useRef(null)
  const [viewport, setViewport] = React.useState({ width: 0, height: 0 })
  const [mode, setMode] = React.useState('all')
  const [direction, setDirection] = React.useState('LR')
  const [expanded, setExpanded] = React.useState(false)
  const [camera, setCamera] = React.useState({ x: 0, y: 0, scale: 1 })
  const [nowMs, setNowMs] = React.useState(() => Date.now())
  const panRef = React.useRef(null)
  const initializedRef = React.useRef('')
  const directionRef = React.useRef(direction)
  const cameraWriteTimer = React.useRef(null)

  const graph = React.useMemo(() => buildExecutionMapGraph(snapshot), [snapshot])
  const taskList = React.useMemo(() => (Array.isArray(snapshot?.tasks) ? snapshot.tasks : []), [snapshot?.tasks])
  const artifactBadges = React.useMemo(() => buildTaskArtifactBadges(viewObjects, taskList), [viewObjects, taskList])
  const viewObjectById = React.useMemo(() => new Map((viewObjects || []).map((object) => [object.id, object])), [viewObjects])
  const focusTaskId = selectedTaskId || ''
  const filtered = React.useMemo(
    () => filterExecutionMapGraph(graph, { mode, focusTaskId }),
    [graph, mode, focusTaskId],
  )
  const layout = React.useMemo(() => layoutExecutionMap(filtered, { direction }), [filtered, direction])
  const layoutById = React.useMemo(() => new Map(layout.nodes.map((node) => [node.id, node])), [layout.nodes])
  // 选中被清空时不能继续假装“聚焦链路”，否则工具栏与实际显示自相矛盾。
  React.useEffect(() => {
    if (mode === 'focus_chain' && !focusTaskId) setMode('all')
  }, [mode, focusTaskId])
  const highlight = React.useMemo(
    () => (selectedTaskId ? computeHighlightChain(filtered, selectedTaskId) : { nodeIds: [], edgeIds: [] }),
    [filtered, selectedTaskId],
  )
  const hasActiveNode = filtered.nodes.some((node) => node.kind === 'task' && node.isActive)

  React.useEffect(() => {
    const element = viewportRef.current
    if (!element) return undefined
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const fitToView = React.useCallback(() => {
    if (viewport.width <= 0 || layout.nodes.length === 0) return
    setCamera(computeFitCamera(layout.bounds, viewport))
  }, [layout, viewport])

  // 相机初始化：优先读记忆；没有记忆时居中适配一次（切会话重新判定）。
  React.useEffect(() => {
    if (viewport.width <= 0 || layout.nodes.length === 0) return
    if (initializedRef.current === sessionId) return
    initializedRef.current = sessionId
    const saved = readExecutionMapCamera(typeof localStorage === 'undefined' ? null : localStorage, sessionId)
    setCamera(saved || computeFitCamera(layout.bounds, viewport))
  }, [sessionId, viewport, layout])

  // 切换布局方向后自动适配一次（旧方向的相机对不上新坐标系）。
  React.useEffect(() => {
    if (directionRef.current === direction) return
    directionRef.current = direction
    if (layout.nodes.length === 0 || viewport.width <= 0) return
    setCamera(computeFitCamera(layout.bounds, viewport))
  }, [direction, layout, viewport])

  // 相机写回：150ms 防抖，避免拖动时高频写 localStorage。
  React.useEffect(() => {
    if (initializedRef.current === '') return
    if (typeof localStorage === 'undefined') return
    if (cameraWriteTimer.current) clearTimeout(cameraWriteTimer.current)
    cameraWriteTimer.current = setTimeout(() => {
      writeExecutionMapCamera(localStorage, sessionId, camera)
    }, 150)
    return () => {
      if (cameraWriteTimer.current) clearTimeout(cameraWriteTimer.current)
    }
  }, [camera, sessionId])

  React.useEffect(() => {
    if (!hasActiveNode) return undefined
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasActiveNode])

  // Ctrl/Meta + 滚轮缩放（必须非 passive，才能在按住修饰键时阻止页面滚动）；普通滚轮完全透传。
  React.useEffect(() => {
    const element = viewportRef.current
    if (!element) return undefined
    const onWheel = (event) => {
      if (!(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      const factor = Math.exp(-event.deltaY * 0.0015)
      setCamera((prev) => {
        const nextScale = clampCamera({ scale: prev.scale * factor }).scale
        const ratio = nextScale / prev.scale
        return {
          x: px - (px - prev.x) * ratio,
          y: py - (py - prev.y) * ratio,
          scale: nextScale,
        }
      })
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [])

  const zoomAtCenter = React.useCallback((factor) => {
    setCamera((prev) => {
      const nextScale = clampCamera({ scale: prev.scale * factor }).scale
      const ratio = nextScale / prev.scale
      const cx = viewport.width / 2
      const cy = viewport.height / 2
      return {
        x: cx - (cx - prev.x) * ratio,
        y: cy - (cy - prev.y) * ratio,
        scale: nextScale,
      }
    })
  }, [viewport])

  const resetZoom = React.useCallback(() => {
    setCamera((prev) => {
      const ratio = 1 / prev.scale
      const cx = viewport.width / 2
      const cy = viewport.height / 2
      return { x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio, scale: 1 }
    })
  }, [viewport])

  const nodeVisible = React.useCallback((cam, nodes) => {
    if (viewport.width <= 0 || viewport.height <= 0) return true
    return nodes.some((node) => {
      const left = node.x * cam.scale + cam.x
      const top = node.y * cam.scale + cam.y
      const right = left + node.width * cam.scale
      const bottom = top + node.height * cam.scale
      return right > 0 && left < viewport.width && bottom > 0 && top < viewport.height
    })
  }, [viewport])

  const changeMode = React.useCallback((nextMode) => {
    if (nextMode === 'focus_chain' && !focusTaskId) return
    setMode(nextMode)
    // 切换过滤只改变显隐：当前相机若仍能看到剩余节点就绝不跳变。
    const nextFiltered = filterExecutionMapGraph(graph, { mode: nextMode, focusTaskId })
    const nextLayout = layoutExecutionMap(nextFiltered, { direction })
    setCamera((prev) => (nodeVisible(prev, nextLayout.nodes) ? prev : computeFitCamera(nextLayout.bounds, viewport)))
  }, [direction, focusTaskId, graph, nodeVisible, viewport])

  const changeDirection = React.useCallback((nextDirection) => {
    setDirection(nextDirection)
  }, [])

  const onPointerDown = (event) => {
    if (event.button !== 0 && event.pointerType !== 'touch') return
    const target = event.target
    if (target?.closest?.('[data-concerto-map-node]')) return
    if (target?.closest?.('button,a,input,textarea,[role="group"]')) return
    panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, camera }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
    event.currentTarget.dataset.panning = 'true'
  }

  const onPointerMove = (event) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    setCamera({ ...pan.camera, x: pan.camera.x + (event.clientX - pan.x), y: pan.camera.y + (event.clientY - pan.y) })
  }

  const endPan = (event) => {
    if (!panRef.current || panRef.current.pointerId !== event?.pointerId) return
    panRef.current = null
    try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch {}
    if (event?.currentTarget?.dataset) delete event.currentTarget.dataset.panning
  }

  const memberById = React.useMemo(() => {
    const metadata = snapshot?.metadata
    if (!metadata) return new Map()
    const list = [
      ...(metadata.commander ? [{ ...metadata.commander, roleKind: 'commander' }] : []),
      ...(Array.isArray(metadata.members) ? metadata.members : []),
    ]
    return new Map(list.map((member) => [member.id, member]))
  }, [snapshot?.metadata])
  const legend = React.useMemo(() => ({
    dependency: filtered.edges.some((edge) => edge.kind === 'dependency'),
    stacked: filtered.edges.some((edge) => edge.kind === 'stacked'),
  }), [filtered.edges])

  const renderEdge = (edge) => {
    const dimmed = selectedTaskId ? !highlight.edgeIds.includes(edge.id) : false
    return h('path', {
      key: edge.id,
      className: 'concerto-map-edge',
      'data-concerto-map-edge': edge.id,
      'data-kind': edge.kind,
      'data-active': edge.active ? 'true' : undefined,
      'data-dimmed': dimmed ? 'true' : undefined,
      'data-highlighted': selectedTaskId && highlight.edgeIds.includes(edge.id) ? 'true' : undefined,
      d: edge.path,
    })
  }

  const pulses = layout.edges.filter((edge) => edge.active).slice(0, 12)

  const renderNode = (node) => {
    const position = layoutById.get(node.id)
    if (!position) return null
    const isCommander = node.kind === 'commander'
    const selected = !isCommander && node.id === selectedTaskId
    const dimmed = node.dimmed === true || (Boolean(selectedTaskId) && !highlight.nodeIds.includes(node.id))
    const member = memberById.get(node.memberId) || (node.memberId ? { id: node.memberId, roleKind: 'worker', name: node.memberId } : null)
    const steerChip = describeSteerStatus(node.latestSteer)
    const liveAge = node.activeExecution?.createdAt
      ? Math.max(0, Math.floor((nowMs - (Date.parse(node.activeExecution.createdAt) || nowMs)) / 1000))
      : 0
    const ageLabel = node.activeExecution ? `${String(Math.floor(liveAge / 60)).padStart(2, '0')}:${String(liveAge % 60).padStart(2, '0')}` : ''
    const artifacts = isCommander ? [] : (artifactBadges.get(node.id) || [])

    return h('article', {
      key: node.id,
      className: 'concerto-map-node' + (isCommander ? ' concerto-map-node--commander' : ''),
      'data-concerto-map-node': isCommander ? 'commander' : node.id,
      'data-concerto-task-id': isCommander ? undefined : node.id,
      'data-concerto-live-now-exec': node.activeExecution?.executionId || undefined,
      'data-status': node.status,
      'data-selected': selected ? 'true' : undefined,
      'data-dimmed': dimmed ? 'true' : undefined,
      'data-tone': mapStatusTone(node),
      style: { left: `${position.x}px`, top: `${position.y}px`, width: `${position.width}px`, height: `${position.height}px` },
      onClick: () => (isCommander ? onQuickAskGlobal?.() : onSelectTask?.(node.id)),
    },
    h('header', { className: 'concerto-map-node-head' },
      isCommander
        ? h(MemberGlyph, {
          member: member || { id: node.memberId || 'commander', roleKind: 'commander', name: node.memberId || '指挥者' },
          state: '协调',
          size: 18,
        })
        : h(MemberGlyph, { member: member || { id: 'unassigned', roleKind: 'worker' }, state: node.status, size: 18 }),
      h('span', { className: 'concerto-map-node-title', title: node.title }, node.title),
      h('span', { className: 'concerto-map-node-status', 'data-status': node.status },
        h('span', { className: 'concerto-map-node-status-dot', 'data-tone': mapStatusTone(node) }),
        nodeStatusLabel(node))),

    h('div', { className: 'concerto-map-node-body' },
      isCommander
        ? h('div', { className: 'concerto-map-node-meta' },
          h('span', null, `${node.memberId} · ${node.stats.total} 项任务`),
          h('span', { className: 'concerto-map-progress' }, `完成 ${node.stats.donePct}%`),
          node.planGate && node.planGate.status !== 'approved' && h('span', { className: 'concerto-map-warn' }, '计划待确认'),
          node.commanderStatus?.summary && h('span', { className: 'concerto-map-node-summary' }, node.commanderStatus.summary))
        : h(React.Fragment, null,
          node.isActive
            ? h(LiveNodeStream, { sessionId, executionId: node.activeExecution?.executionId || '', active: node.isActive })
            : h('p', { className: 'concerto-map-node-summary' }, node.summaryLine || '暂无进度摘要'),
          h('div', { className: 'concerto-map-node-meta' },
            h('span', { className: 'concerto-id' }, `${node.id} · 第 ${node.attempt} 次`),
            node.memberId && h('span', null, node.memberId),
            ageLabel && h('span', { className: 'concerto-num' }, ageLabel),
            node.status === 'review' && node.reviewActive?.memberId && h('span', null, `验收：${node.reviewActive.memberId}`)),
          artifacts.length > 0 && h('div', { className: 'concerto-map-node-artifacts', 'data-concerto-map-artifacts': node.id },
            artifacts.slice(0, 2).map((badge) => h('button', {
              key: badge.id,
              type: 'button',
              className: 'concerto-map-artifact-chip',
              title: `${badge.type}:${badge.id} · v${badge.version}（点击查看）`,
              onClick: (event) => {
                event.stopPropagation()
                onOpenArtifact?.(viewObjectById.get(badge.id) || badge)
              },
            }, `${badge.type === 'checklist' ? '☑' : badge.type === 'table' ? '▦' : badge.type === 'mindmap' ? '🧠' : '◆'} ${badge.title}`)),
            artifacts.length > 2 && h('span', { className: 'concerto-map-artifact-more concerto-num' }, `+${artifacts.length - 2}`)))),

    h('footer', { className: 'concerto-map-node-foot' },
      node.stackedFromTaskId && h('span', { className: 'concerto-map-badge', title: `堆叠自 ${node.stackedFromTaskId}` }, `⎇ ${node.stackedFromTaskId}`),
      steerChip && h('span', { className: 'concerto-steer-chip', 'data-state': steerChip.state, title: node.latestSteer?.text || '' }, steerChip.label),
      node.kind === 'task' && node.pendingRequest?.kind === 'approval' && node.pendingRequest?.command
        && h('span', { className: 'concerto-map-badge concerto-map-badge--warn', title: node.pendingRequest.command }, '待批准命令'),
      h('div', { className: 'concerto-map-node-actions' },
        isCommander
          ? h('button', {
            type: 'button',
            className: 'concerto-btn concerto-btn--ghost concerto-map-action',
            'data-concerto-quick-ask-trigger': 'map',
            title: '向指挥者插话',
            onClick: (event) => { event.stopPropagation(); onQuickAskGlobal?.() },
          }, '💬')
          : h(React.Fragment, null,
            h('button', {
              type: 'button',
              className: 'concerto-btn concerto-btn--ghost concerto-map-action',
              'data-concerto-quick-ask-trigger': 'map',
              title: `对 ${node.id} 插话（活跃时默认直达成员）`,
              onClick: (event) => {
                event.stopPropagation()
                onQuickAskTask?.({ taskId: node.id, title: node.title, memberId: node.memberId, activeExecution: node.activeExecution })
              },
            }, '💬'),
            (node.status === 'blocked' || node.status === 'failed' || node.status === 'unknown') && h('button', {
              type: 'button',
              className: 'concerto-btn concerto-btn--primary concerto-map-action concerto-map-action--urgent',
              'data-concerto-map-fix': node.status,
              title: '打开详情，直接解除阻塞或提交裁决',
              onClick: (event) => {
                event.stopPropagation()
                onOpenDetail?.(node.id)
              },
            }, node.status === 'unknown' ? '去裁决' : '解除阻塞'),
            node.pendingRequest?.kind === 'approval' && canAct && h(React.Fragment, null,
              h('button', {
                type: 'button',
                className: 'concerto-btn concerto-btn--primary concerto-map-action',
                title: '批准这条待批命令',
                onClick: (event) => { event.stopPropagation(); onApprove?.(node.pendingRequest, 'accept') },
              }, '批准'),
              h('button', {
                type: 'button',
                className: 'concerto-btn concerto-btn--ghost concerto-map-action',
                title: '拒绝这条待批命令',
                onClick: (event) => { event.stopPropagation(); onApprove?.(node.pendingRequest, 'decline') },
              }, '拒绝')),
            node.canFailover && canAct && h('button', {
              type: 'button',
              className: 'concerto-btn concerto-btn--ghost concerto-map-action',
              title: '换人接力：打开任务详情选择候选成员',
              onClick: (event) => { event.stopPropagation(); onFailover?.(node) },
            }, '🔄'),
            selected && mode !== 'focus_chain' && h('button', {
              type: 'button',
              className: 'concerto-link concerto-map-action',
              title: '只看这条上下游链路',
              onClick: (event) => { event.stopPropagation(); changeMode('focus_chain') },
            }, '聚焦链路')))))
  }

  return h('section', {
    className: 'concerto-exec-map',
    'data-expanded': expanded ? 'true' : undefined,
    'data-concerto-section': 'execution-map',
    'aria-label': '实时任务执行地图',
  },
  h('div', { className: 'concerto-exec-map-toolbar', 'data-concerto-exec-map-toolbar': 'true' },
    h('div', { className: 'concerto-map-seg', role: 'group', 'aria-label': '地图视图模式' },
      ['all', 'active', 'focus_chain'].map((value) => h('button', {
        key: value,
        type: 'button',
        className: 'concerto-map-tool-btn',
        'aria-pressed': mode === value,
        disabled: value === 'focus_chain' && !focusTaskId,
        title: value === 'focus_chain' && !focusTaskId ? '先点选一个任务节点再聚焦链路' : MODE_LABELS[value],
        onClick: () => changeMode(value),
      }, MODE_LABELS[value]))),
    h('div', { className: 'concerto-map-seg', role: 'group', 'aria-label': '布局方向' },
      h('button', {
        type: 'button', className: 'concerto-map-tool-btn', 'aria-pressed': direction === 'LR', title: '横向：左→右依赖流', onClick: () => changeDirection('LR'),
      }, '横向'),
      h('button', {
        type: 'button', className: 'concerto-map-tool-btn', 'aria-pressed': direction === 'TB', title: '纵向：上→下依赖流', onClick: () => changeDirection('TB'),
      }, '纵向')),
    h('div', { className: 'concerto-map-seg', role: 'group', 'aria-label': '相机控制' },
      h('button', { type: 'button', className: 'concerto-map-tool-btn', title: '缩小', onClick: () => zoomAtCenter(1 / 1.15) }, '−'),
      h('button', {
        type: 'button', className: 'concerto-map-tool-btn concerto-map-zoom-value', title: '点击复原到 100%', onClick: resetZoom,
      }, clampPercent(camera.scale)),
      h('button', { type: 'button', className: 'concerto-map-tool-btn', title: '放大', onClick: () => zoomAtCenter(1.15) }, '+'),
      h('button', { type: 'button', className: 'concerto-map-tool-btn', title: '适应画布', onClick: fitToView }, '适应画布'),
      h('button', {
        type: 'button',
        className: 'concerto-map-tool-btn',
        'aria-pressed': expanded,
        title: expanded ? '收起到默认高度' : '展开地图',
        onClick: () => setExpanded((value) => !value),
      }, expanded ? '⤢ 收起' : '⤢ 展开')),
    h('div', { className: 'concerto-map-legend', 'aria-label': '连线图例' },
      legend.dependency && h('span', { className: 'concerto-map-legend-item' }, h('span', { className: 'concerto-map-legend-line', 'data-kind': 'dependency' }), '依赖'),
      legend.stacked && h('span', { className: 'concerto-map-legend-item' }, h('span', { className: 'concerto-map-legend-line', 'data-kind': 'stacked' }), '堆叠 Worktree'))),

  h('div', {
    ref: viewportRef,
    className: 'concerto-exec-map-viewport',
    onPointerDown,
    onPointerMove,
    onPointerUp: endPan,
    onPointerCancel: endPan,
    onDoubleClick: (event) => {
      if (event.target?.closest?.('[data-concerto-map-node]') || event.target?.closest?.('button')) return
      fitToView()
    },
  },
  h('div', {
    ref: stageRef,
    className: 'concerto-exec-map-stage',
    style: { transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.scale})` },
  },
  h('svg', {
    className: 'concerto-map-edge-layer',
    width: Math.max(1, layout.bounds.width),
    height: Math.max(1, layout.bounds.height),
    viewBox: `0 0 ${Math.max(1, layout.bounds.width)} ${Math.max(1, layout.bounds.height)}`,
    'aria-hidden': 'true',
  }, layout.edges.map(renderEdge)),
  pulses.map((edge) => h('span', {
    key: `pulse-${edge.id}`,
    className: 'concerto-map-pulse',
    'data-kind': edge.kind,
    style: { offsetPath: `path("${edge.path}")` },
  })),
  filtered.nodes.map(renderNode)),

  filtered.nodes.length === 0 && h('p', { className: 'concerto-map-empty' }, '暂无任务节点')),

  h('p', { className: 'concerto-map-hint' },
    '拖动画布平移 · Ctrl/⌘ + 滚轮缩放 · 双击空白适配画布',
    filtered.fallbackAll ? ' · 全部任务已结束，已回退展示完整地图' : '',
    inspectorWide ? '' : ' · 窄屏下点节点会打开任务详情弹窗'))
}
