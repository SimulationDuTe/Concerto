import React from 'react'
import {
  h,
  request,
  EVENT_LABEL,
  STATE_META,
  memberState,
  formatCapabilitySummary,
  subscribeExecutionStream,
  subscribeCommanderActivity,
} from '../api.js'
import { MemberSprite, MemberGlyph } from './MemberSprite.js'
import { StateChip } from './UiIcon.js'
import { InspectorDialog } from './TaskInspectorDialog.js'
import { describeSteerStatus } from '../../concerto-core/domain/quick_ask.mjs'
import { projectStructuredPulse } from '../../concerto-core/domain/structured_workspace.mjs'

export function LiveOrchestraStage({
  members = [],
  snapshot,
  tasks = [],
  pending = [],
  capByMemberId,
  selectedMemberId,
  deriveMemberActivity,
  onOpenMember,
  onDropTask = null,
  compact = false,
}) {
  const stageRef = React.useRef(null)
  const nodeRefs = React.useRef(new Map())
  const [coords, setCoords] = React.useState({ width: 0, height: 0, points: {} })
  const [stageExpanded, setStageExpanded] = React.useState(false)
  const seenCompletedRef = React.useRef(null)
  const [celebrating, setCelebrating] = React.useState(() => new Set())
  const [dropTargetMember, setDropTargetMember] = React.useState('')

  const cmdMember = members.find((m) => m.roleKind === 'commander') || null
  const workerMembers = members.filter((m) => m.roleKind === 'worker')
  const reviewerMembers = members.filter((m) => m.roleKind === 'reviewer')

  React.useEffect(() => {
    const completedIds = new Set(tasks.filter((t) => t.state === 'completed').map((t) => t.taskId))
    if (seenCompletedRef.current === null) {
      seenCompletedRef.current = completedIds
      return
    }
    const newlyDone = tasks.filter((t) => t.state === 'completed' && !seenCompletedRef.current.has(t.taskId))
    seenCompletedRef.current = completedIds
    if (newlyDone.length === 0) return
    const execs = Array.isArray(snapshot?.executions) ? snapshot.executions : []
    const winners = new Set()
    for (const t of newlyDone) {
      if (t.memberId) winners.add(t.memberId)
      const lastExec = [...execs].reverse().find((e) => e.taskId === t.taskId && e.memberId)
      if (lastExec?.memberId) winners.add(lastExec.memberId)
    }
    if (winners.size === 0) return
    setCelebrating((prev) => new Set([...prev, ...winners]))
    const timer = setTimeout(() => {
      setCelebrating((prev) => {
        const next = new Set(prev)
        for (const id of winners) next.delete(id)
        return next
      })
    }, 1800)
    return () => clearTimeout(timer)
  }, [tasks, snapshot?.executions])

  const measure = React.useCallback(() => {
    const stageEl = stageRef.current
    if (!stageEl) return
    const sr = stageEl.getBoundingClientRect()
    if (!sr.width || !sr.height) return
    const pts = {}
    for (const [id, el] of nodeRefs.current.entries()) {
      if (!el) continue
      const r = el.getBoundingClientRect()
      pts[id] = {
        x: r.left - sr.left + r.width / 2,
        y: r.top - sr.top + r.height / 2,
        top: r.top - sr.top,
        bottom: r.bottom - sr.top,
      }
    }
    setCoords({ width: sr.width, height: sr.height, points: pts })
  }, [])

  React.useLayoutEffect(() => {
    measure()
    const stageEl = stageRef.current
    if (!stageEl || typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(() => measure())
    ro.observe(stageEl)
    return () => ro.disconnect()
  }, [measure, members.length, tasks.length])

  if (compact && tasks.length > 0 && !stageExpanded) {
    return h('div', {
      className: 'concerto-roster-strip concerto-live-stage-compact',
      'data-concerto-section': 'roster',
      'data-concerto-live-stage': 'true',
      'aria-label': '乐团成员紧凑条',
    },
    members.map((member) => {
      const st = memberState(snapshot, member)
      const memberPending = pending.filter((r) => r.memberId === member.id)
      return h('button', {
        key: member.id,
        type: 'button',
        className: 'concerto-sprite concerto-stage-compact-member',
        'data-concerto-stage-member': member.id,
        'data-status': st,
        'aria-label': `查看成员 ${member.id}`,
        'aria-pressed': selectedMemberId === member.id,
        title: member.id + (memberPending.length > 0 ? ` · ${memberPending.length} 项待处理` : ''),
        onClick: () => onOpenMember?.(member.id),
      },
      h(MemberGlyph, { member, state: st, size: 22 }),
      h('span', { className: 'concerto-stage-compact-name' }, member.id),
      h('span', { className: 'concerto-state-dot', 'data-status': st, 'aria-hidden': 'true' }),
      memberPending.length > 0 && h('span', { className: 'concerto-stage-compact-count concerto-num', 'data-tone': 'attention' }, memberPending.length))
    }),
    h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--ghost concerto-stage-compact-toggle',
      'data-concerto-stage-toggle': 'expand',
      onClick: () => setStageExpanded(true),
    }, '展开乐团舞台 ▾'))
  }

  const renderSprite = (member) => {
    const st = memberState(snapshot, member)
    const memberPending = pending.filter((r) => r.memberId === member.id)
    const count = memberPending.length
    const capInfo = capByMemberId.get(member.id)
    const capBadge = capInfo ? formatCapabilitySummary(capInfo).badge : ''
    const liveActivity = typeof deriveMemberActivity === 'function' ? deriveMemberActivity(member, snapshot) : ''
    const actLine = liveActivity || capInfo?.persona || capBadge
    const isHopping = celebrating.has(member.id)
    const canReceiveDrop = Boolean(onDropTask && member.roleKind === 'worker')

    let bubbleText = ''
    let bubbleTone = 'active'
    if (isHopping) {
      bubbleText = '✓ 已交付'
      bubbleTone = 'done'
    } else if (memberPending.length > 0) {
      bubbleText = memberPending[0].kind === 'approval' ? '等待你确认权限' : '向你提问中…'
      bubbleTone = 'attention'
    } else if (st === 'running' || st === 'review') {
      const shortAct = liveActivity ? liveActivity.replace(/^[^·]+·\s*/, '').slice(0, 22) : ''
      bubbleText = shortAct || (st === 'review' ? '审查交付中…' : '正在执行中…')
      bubbleTone = 'active'
    }

    return h('div', {
      key: member.id,
      ref: (el) => {
        if (el) nodeRefs.current.set(member.id, el)
        else nodeRefs.current.delete(member.id)
      },
      className: `concerto-live-node-wrap${isHopping ? ' concerto-live-node--celebrate' : ''}${dropTargetMember === member.id ? ' concerto-live-node--drop-target' : ''}`,
      'data-concerto-stage-member': member.id,
      onDragOver: canReceiveDrop ? (e) => {
        e.preventDefault()
        if (dropTargetMember !== member.id) setDropTargetMember(member.id)
      } : undefined,
      onDragLeave: canReceiveDrop ? () => {
        if (dropTargetMember === member.id) setDropTargetMember('')
      } : undefined,
      onDrop: canReceiveDrop ? (e) => {
        e.preventDefault()
        const taskId = e.dataTransfer?.getData('text/concerto-task-id') || ''
        setDropTargetMember('')
        if (taskId) onDropTask(taskId, member.id)
      } : undefined,
    },
    bubbleText && h('div', {
      className: 'concerto-speech-bubble',
      'data-tone': bubbleTone,
      'data-concerto-speech-bubble': member.id,
    }, bubbleText),
    h(MemberSprite, {
      member,
      state: st,
      activityLine: actLine,
      count,
      selected: selectedMemberId === member.id,
      onClick: () => onOpenMember?.(member.id),
    }))
  }

  if (!cmdMember || (workerMembers.length === 0 && reviewerMembers.length === 0)) {
    return h('div', { className: 'concerto-roster-strip', 'data-concerto-section': 'roster', 'aria-label': '乐团成员' },
      members.map(renderSprite))
  }

  const activePulses = []
  const seenPulseKeys = new Set()
  const addPulse = (fromId, toId, kind) => {
    const key = `${fromId}->${toId}:${kind}`
    if (!fromId || !toId || fromId === toId || seenPulseKeys.has(key)) return
    seenPulseKeys.add(key)
    activePulses.push({ key, fromId, toId, kind })
  }
  const execs = Array.isArray(snapshot?.executions) ? snapshot.executions : []
  for (const w of workerMembers) {
    if (['running', 'waiting_input', 'waiting_approval'].includes(memberState(snapshot, w))) {
      addPulse(cmdMember.id, w.id, 'dispatch')
    }
  }
  for (const t of tasks) {
    if (t.state === 'review') {
      const workerExec = [...execs].reverse().find((e) => e.taskId === t.taskId && e.kind !== 'reviewer' && e.memberId)
      const revExec = t.reviewExecutionId
        ? execs.find((e) => e.executionId === t.reviewExecutionId)
        : [...execs].reverse().find((e) => e.taskId === t.taskId && e.kind === 'reviewer' && e.memberId)
      const fromWorker = workerExec?.memberId || t.memberId
      const toReviewer = revExec?.memberId || reviewerMembers[0]?.id
      if (fromWorker && toReviewer) {
        addPulse(fromWorker, toReviewer, 'handoff')
      } else if (toReviewer) {
        addPulse(cmdMember.id, toReviewer, 'handoff')
      }
    }
  }

  const makeCurve = (a, b, kind) => {
    if (!a || !b) return ''
    if (kind === 'handoff') {
      const midX = (a.x + b.x) / 2
      const liftY = Math.min(a.y, b.y) - 24
      return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${midX.toFixed(1)} ${liftY.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`
    }
    const startY = a.bottom ?? a.y
    const endY = b.top ?? b.y
    const midY = (startY + endY) / 2
    return `M ${a.x.toFixed(1)} ${startY.toFixed(1)} C ${a.x.toFixed(1)} ${midY.toFixed(1)}, ${b.x.toFixed(1)} ${midY.toFixed(1)}, ${b.x.toFixed(1)} ${endY.toFixed(1)}`
  }

  const cmdPt = coords.points[cmdMember.id]

  return h('div', {
    ref: stageRef,
    className: 'concerto-live-stage',
    'data-concerto-section': 'roster',
    'data-concerto-live-stage': 'true',
    'aria-label': '乐团实时演奏舞台',
  },
  compact && h('button', {
    type: 'button',
    className: 'concerto-btn concerto-btn--ghost concerto-stage-collapse',
    'data-concerto-stage-toggle': 'collapse',
    onClick: () => setStageExpanded(false),
  }, '收起到成员条 ▴'),
  coords.width > 0 && coords.height > 0 && h('svg', {
    className: 'concerto-live-stage-overlay',
    viewBox: `0 0 ${coords.width} ${coords.height}`,
    'aria-hidden': true,
  },
  cmdPt && [...workerMembers, ...reviewerMembers].map((m) => {
    const pt = coords.points[m.id]
    const d = makeCurve(cmdPt, pt, 'idle')
    return d ? h('path', { key: `idle-${m.id}`, className: 'concerto-stage-arc--idle', d }) : null
  }),
  activePulses.map((p) => {
    const a = coords.points[p.fromId]
    const b = coords.points[p.toId]
    const d = makeCurve(a, b, p.kind)
    if (!d) return null
    const pathId = `concerto-pulse-${p.key.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    return h('g', { key: p.key, 'data-concerto-pulse': p.kind, 'data-pulse-from': p.fromId, 'data-pulse-to': p.toId },
      h('path', {
        id: pathId,
        className: p.kind === 'handoff' ? 'concerto-stage-arc--handoff' : 'concerto-stage-arc--dispatch',
        d,
      }),
      h('circle', {
        r: 3.5,
        className: p.kind === 'handoff' ? 'concerto-stage-pulse-dot--handoff' : 'concerto-stage-pulse-dot',
      }, h('animateMotion', { dur: p.kind === 'handoff' ? '1.4s' : '1.6s', repeatCount: 'indefinite', path: d })))
  })),
  h('div', { className: 'concerto-live-stage-row' }, renderSprite(cmdMember)),
  h('div', { className: 'concerto-live-stage-wings' },
    workerMembers.length > 0 && h('div', { className: 'concerto-live-stage-wing' }, workerMembers.map(renderSprite)),
    reviewerMembers.length > 0 && h('div', { className: 'concerto-live-stage-wing' }, reviewerMembers.map(renderSprite))))
}

function formatRadarDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

export function RunMetricsRadar({ metrics }) {
  if (!metrics) return null
  const isHot = metrics.elapsedMs > 20 * 60 * 1000 || metrics.totalReworks >= 3
  return h('div', {
    'data-concerto-metrics-radar': 'true',
    style: {
      marginTop: 6,
      padding: '6px 10px',
      borderRadius: 'var(--cc-radius-ctrl)',
      border: `1px solid ${isHot ? 'var(--cc-state-attention)' : 'var(--cc-border-subtle)'}`,
      background: 'var(--cc-card-nested-bg)',
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px 12px',
      fontSize: 'var(--cc-fs-caption)',
      color: 'var(--cc-text-secondary)',
    },
  },
  h('span', { className: 'concerto-num' }, `⏱ 耗时 ${formatRadarDuration(metrics.elapsedMs)}`),
  h('span', { className: 'concerto-num' }, `🪙 估算 ~${(metrics.estimatedTokens || 0).toLocaleString()} tok`),
  h('span', { className: 'concerto-num', style: metrics.totalReworks >= 3 ? { color: 'var(--cc-state-attention)', fontWeight: 'var(--cc-fw-strong)' } : undefined },
    `🔁 返工 ${metrics.totalReworks || 0} 次`),
  Array.isArray(metrics.byMember) && metrics.byMember.slice(0, 4).map((m) => h('span', {
    key: m.memberId,
    className: 'concerto-chip concerto-num',
    title: `${m.memberId}: 耗时 ${formatRadarDuration(m.durationMs)} · 估算 ~${m.estimatedTokens} tok · 返工 ${m.reworks} 次`,
  }, `${m.memberId} · ${formatRadarDuration(m.durationMs)}`)))
}

export function LiveExecutionTerminal({ sessionId, taskId, executionId, isRunning = false }) {
  const [open, setOpen] = React.useState(isRunning)
  const [text, setText] = React.useState('')
  const [commands, setCommands] = React.useState([])
  const [files, setFiles] = React.useState([])
  const [loading, setLoading] = React.useState(false)
  const preRef = React.useRef(null)

  React.useEffect(() => {
    if (!open || !sessionId || !executionId) return
    let active = true
    setLoading(true)
    request(`/executions/stream?sessionId=${encodeURIComponent(sessionId)}&executionId=${encodeURIComponent(executionId)}`)
      .then((res) => {
        if (!active || !res?.stream) return
        setText(res.stream.text || '')
        setCommands(Array.isArray(res.stream.commands) ? res.stream.commands : [])
        setFiles(Array.isArray(res.stream.files) ? res.stream.files : [])
      })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false) })
    const unsub = subscribeExecutionStream(sessionId, (ev) => {
      if (ev?.executionId !== executionId) return
      if (typeof ev.text === 'string' && ev.text) {
        setText((prev) => {
          const next = prev + ev.text
          return next.length > 16384 ? next.slice(next.length - 16384) : next
        })
      }
      if (ev.command && ev.command.command) {
        setCommands((prev) => [...prev, ev.command].slice(-30))
      }
      if (Array.isArray(ev.files) && ev.files.length > 0) {
        setFiles((prev) => {
          const merged = [...prev]
          for (const f of ev.files) if (f && !merged.includes(f)) merged.push(f)
          return merged.slice(-60)
        })
      }
    })
    return () => { active = false; unsub() }
  }, [open, sessionId, executionId])

  React.useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight
  }, [text])

  return h('div', {
    'data-concerto-live-terminal': executionId,
    style: { marginBottom: 8 },
  },
  h('button', {
    type: 'button',
    className: 'concerto-btn',
    onClick: () => setOpen((v) => !v),
  }, open ? '收起实时输出流' : (isRunning ? '📺 查看实时输出流（运行中）' : '📺 查看执行终端输出')),
  open && h('div', {
    className: 'concerto-acc-box',
    style: { marginTop: 6, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 },
  },
  commands.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 'var(--cc-fs-caption)' } },
    h('strong', null, '最近命令：'),
    commands.slice(-4).map((c, idx) => h('span', { key: idx, className: 'concerto-chip concerto-id' },
      `${c.exitCode === 0 ? '✓' : '·'} ${c.command.slice(0, 48)}`))),
  files.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 'var(--cc-fs-caption)' } },
    h('strong', null, '改动文件：'),
    files.slice(-6).map((f) => h('span', { key: f, className: 'concerto-chip concerto-id' }, f))),
  h('pre', {
    ref: preRef,
    style: {
      margin: 0,
      maxHeight: 220,
      overflow: 'auto',
      padding: 8,
      borderRadius: 'var(--cc-radius-ctrl)',
      background: 'var(--cc-card-nested-bg)',
      fontFamily: 'var(--cc-font-mono)',
      fontSize: 'var(--cc-fs-code)',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    },
  }, loading && !text ? '正在连接实时输出流…' : (text || '暂无增量输出，等待成员输出流…'))))
}

function formatClockElapsed(createdAt, nowMs) {
  const start = Date.parse(createdAt || '')
  if (!Number.isFinite(start)) return '00:00'
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function LiveNowExecutionCard({
  sessionId,
  exec,
  task,
  member,
  pendingRequest,
  nowMs,
  canAct,
  onJumpTask,
  onApprove,
  onAnswer,
  onCancel,
  onQuickAsk,
}) {
  const [expanded, setExpanded] = React.useState(false)
  const [text, setText] = React.useState('')
  const [commands, setCommands] = React.useState([])
  const [files, setFiles] = React.useState([])
  const [answerDraft, setAnswerDraft] = React.useState('')
  const [submittingAnswer, setSubmittingAnswer] = React.useState(false)
  const preRef = React.useRef(null)

  React.useEffect(() => {
    setAnswerDraft('')
    setSubmittingAnswer(false)
  }, [pendingRequest?.requestId])

  React.useEffect(() => {
    if (!sessionId || !exec?.executionId) return
    let active = true
    request(`/executions/stream?sessionId=${encodeURIComponent(sessionId)}&executionId=${encodeURIComponent(exec.executionId)}`)
      .then((res) => {
        if (!active || !res?.stream) return
        setText(res.stream.text || '')
        setCommands(Array.isArray(res.stream.commands) ? res.stream.commands : [])
        setFiles(Array.isArray(res.stream.files) ? res.stream.files : [])
      })
      .catch(() => {})
    const unsub = subscribeExecutionStream(sessionId, (ev) => {
      if (ev?.executionId !== exec.executionId) return
      if (typeof ev.text === 'string' && ev.text) {
        setText((prev) => {
          const next = prev + ev.text
          return next.length > 16384 ? next.slice(next.length - 16384) : next
        })
      }
      if (ev.command && ev.command.command) {
        setCommands((prev) => [...prev, ev.command].slice(-30))
      }
      if (Array.isArray(ev.files) && ev.files.length > 0) {
        setFiles((prev) => {
          const merged = [...prev]
          for (const f of ev.files) if (f && !merged.includes(f)) merged.push(f)
          return merged.slice(-60)
        })
      }
    })
    return () => { active = false; unsub() }
  }, [sessionId, exec?.executionId])

  React.useEffect(() => {
    if (expanded && preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight
  }, [text, expanded])

  const waitingClaim = task?.claimState === 'awaiting_claim'
  const stateKey = waitingClaim ? 'awaiting_claim'
    : exec.state === 'waiting_approval' ? 'waiting_approval'
      : exec.state === 'waiting_input' ? 'waiting_input'
        : exec.state === 'interrupting' ? 'interrupting'
          : 'running'
  const stateLabel = STATE_META[stateKey]?.label || '运行中'
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const previewLines = lines.slice(-4).join('\n')
  const latestProgress = Array.isArray(task?.progress) && task.progress.length > 0
    ? task.progress[task.progress.length - 1]?.note || ''
    : ''
  const canCancel = canAct && !String(exec.connectorId || '').startsWith('hosted:') && exec.state !== 'interrupting'
  // 用户插话的真实送达状态（只展示最近一条，hover 看摘要）
  const latestSteer = Array.isArray(task?.steers) && task.steers.length > 0 ? task.steers[task.steers.length - 1] : null
  const steerChip = describeSteerStatus(latestSteer)
  const singleQuestion = pendingRequest?.kind === 'question'
    && Array.isArray(pendingRequest.payload?.questions)
    && pendingRequest.payload.questions.length === 1
    ? pendingRequest.payload.questions[0]
    : null

  async function submitInlineAnswer(value) {
    const trimmed = String(value || '').trim()
    if (!singleQuestion || !trimmed || !onAnswer || submittingAnswer) return
    setSubmittingAnswer(true)
    try {
      await onAnswer(pendingRequest, { answers: { [singleQuestion.id]: { answers: [trimmed] } } })
      setAnswerDraft('')
    } finally {
      setSubmittingAnswer(false)
    }
  }

  return h('article', {
    className: 'concerto-live-now-card',
    'data-concerto-live-now-exec': exec.executionId,
    'data-state': stateKey,
  },
  h('div', { className: 'concerto-live-now-head' },
    h('div', { className: 'concerto-live-now-who' },
      h(MemberGlyph, { member: member || { id: exec.memberId || 'worker', roleKind: exec.kind === 'review' ? 'reviewer' : 'worker' }, state: stateKey, size: 24 }),
      h('strong', null, exec.memberId || '成员'),
      task && h('span', { className: 'concerto-live-now-task', title: task.title }, `${task.taskId} · ${task.title}`),
      h(StateChip, { status: stateKey, text: stateLabel }),
      steerChip && h('span', {
        className: 'concerto-steer-chip',
        'data-state': steerChip.state,
        'data-concerto-steer-chip': latestSteer?.steerId || '',
        title: latestSteer?.text || '用户中途插话',
      }, steerChip.label)),
    h('div', { className: 'concerto-live-now-actions' },
      h('span', { className: 'concerto-badge concerto-num', title: '已运行耗时' }, formatClockElapsed(exec.createdAt, nowMs)),
      pendingRequest?.kind === 'approval' && canAct && h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--primary',
          onClick: () => onApprove?.(pendingRequest, 'accept'),
        }, '批准'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: () => onApprove?.(pendingRequest, 'decline'),
        }, '拒绝')),
      task && h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        onClick: () => onJumpTask?.(task.taskId),
      }, pendingRequest?.kind === 'question' && !singleQuestion ? '去回答' : '详情'),
      h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        'data-concerto-quick-ask-trigger': 'live',
        title: '插话：默认直达该成员会话',
        onClick: () => onQuickAsk?.({
          taskId: task?.taskId || exec.taskId || '',
          taskTitle: task?.title || '',
          memberId: exec.memberId || '',
          executionId: exec.executionId || '',
          sourceLabel: '实时执行',
          // 直达通道信息：让 QuickAsk 直接给出「🎯 直达成员」开关，而不是让用户回聊天页
          activeExecution: {
            executionId: exec.executionId || '',
            memberId: exec.memberId || '',
            taskId: task?.taskId || exec.taskId || '',
            state: exec.state || '',
          },
          targetMode: 'member',
        }),
      }, '💬 插话'),
      canCancel && h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        onClick: () => onCancel?.(exec),
      }, '取消'),
      lines.length > 0 && h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        onClick: () => setExpanded((v) => !v),
      }, expanded ? '收起' : '完整流'))),
  pendingRequest?.payload?.command && h('div', { className: 'concerto-live-now-cmd concerto-id' },
    `⏳ 待批准命令：${pendingRequest.payload.command}`),
  singleQuestion && canAct && onAnswer && h('form', {
    className: 'concerto-live-now-qform',
    'data-concerto-inline-question': pendingRequest.requestId,
    onSubmit: (e) => {
      e.preventDefault()
      submitInlineAnswer(answerDraft)
    },
  },
  h('div', { className: 'concerto-live-now-qtext' }, `💬 ${singleQuestion.question}`),
  Array.isArray(singleQuestion.options) && singleQuestion.options.length > 0 && h('div', { className: 'concerto-live-now-tags' },
    singleQuestion.options.map((opt) => h('button', {
      key: opt.label,
      type: 'button',
      className: 'concerto-chip',
      disabled: submittingAnswer,
      onClick: () => submitInlineAnswer(opt.label),
    }, opt.label))),
  h('div', { className: 'concerto-live-now-qrow' },
    h('input', {
      className: 'concerto-input',
      value: answerDraft,
      disabled: submittingAnswer,
      placeholder: '直接输入回答并回车，立刻发给该成员…',
      onChange: (e) => setAnswerDraft(e.target.value),
    }),
    h('button', {
      type: 'submit',
      className: 'concerto-btn concerto-btn--primary',
      disabled: submittingAnswer || !answerDraft.trim(),
    }, submittingAnswer ? '发送中…' : '提交回答'))),
  (commands.length > 0 || files.length > 0) && h('div', { className: 'concerto-live-now-tags' },
    commands.slice(-2).map((c, i) => h('span', { key: `c-${i}`, className: 'concerto-chip concerto-id' },
      `${c.exitCode === 0 ? '✓' : '·'} ${String(c.command || '').slice(0, 42)}`)),
    files.slice(-3).map((f) => h('span', { key: `f-${f}`, className: 'concerto-chip concerto-id' }, `✎ ${f}`))),
  h('pre', {
    ref: preRef,
    className: `concerto-live-now-log${expanded ? ' concerto-live-now-log--expanded' : ''}`,
  }, expanded
    ? (text || latestProgress || (waitingClaim ? '等待成员通过 /concerto/mcp 领取…' : '等待成员输出…'))
    : (previewLines || latestProgress || (waitingClaim ? '等待成员通过 /concerto/mcp 领取…' : '正在思考与调用工具，等待实时输出…'))))
}

export function CommanderLiveBar({
  sessionId,
  commanderStatus = null,
  activeCount = 0,
  planGate = null,
  goalCompletion = null,
}) {
  const [live, setLive] = React.useState(commanderStatus)
  const [nowMs, setNowMs] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (commanderStatus && (!live || (commanderStatus.updatedAt || '') >= (live.updatedAt || ''))) {
      setLive(commanderStatus)
    }
  }, [commanderStatus?.updatedAt, commanderStatus?.summary])

  React.useEffect(() => {
    if (!sessionId) return
    return subscribeCommanderActivity(sessionId, (ev) => {
      if (!ev) return
      setLive({
        phase: ev.phase || 'thinking',
        summary: ev.summary || '',
        tool: ev.tool || '',
        updatedAt: ev.recordedAt || new Date().toISOString(),
      })
      setNowMs(Date.now())
    })
  }, [sessionId])

  React.useEffect(() => {
    if (!live?.updatedAt) return
    const timer = setInterval(() => setNowMs(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [live?.updatedAt])

  if (goalCompletion) return null
  const ageMs = live?.updatedAt ? nowMs - Date.parse(live.updatedAt) : Infinity
  const isFresh = Number.isFinite(ageMs) && ageMs <= 45000
  if (!isFresh && planGate?.status !== 'pending') return null

  const text = isFresh
    ? (live.summary || (live.tool ? `正在调用 ${live.tool}` : '指挥者正在调度…'))
    : '等待你在下方确认计划后开始派发'
  const badge = isFresh
    ? (live.phase === 'tool' ? `指挥者 · ${live.tool || '工具调用'}` : '指挥者处理中')
    : '等待确认计划'

  return h('div', {
    className: 'concerto-commander-live',
    role: 'status',
    'data-concerto-commander-live': 'true',
  },
  h('span', { className: 'concerto-live-dot', 'data-state': isFresh ? 'running' : 'idle' },
    h('span', { className: 'concerto-live-dot-pip' }),
    badge),
  h('span', { className: 'concerto-commander-live-text', title: text }, text),
  activeCount > 0 && h('span', { className: 'concerto-tag concerto-num' }, `${activeCount} 项并行中`))
}

export function LiveNowRunningPanel({
  sessionId,
  activeExecutions = [],
  tasks = [],
  members = [],
  pending = [],
  canAct = false,
  onJumpTask,
  onApprove,
  onAnswer,
  onCancel,
  onQuickAsk,
}) {
  const [nowMs, setNowMs] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (activeExecutions.length === 0) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [activeExecutions.length])

  if (activeExecutions.length === 0) return null
  const taskById = new Map(tasks.map((t) => [t.taskId, t]))
  const memberById = new Map(members.map((m) => [m.id, m]))
  const pendingByExec = new Map(pending.filter((r) => r.executionId).map((r) => [r.executionId, r]))

  return h('section', {
    className: 'concerto-live-now',
    'data-concerto-live-now': 'true',
    'aria-label': '此刻正在执行的成员',
  },
  h('div', { className: 'concerto-live-now-bar' },
    h('span', { className: 'concerto-live-dot', 'data-state': 'running' },
      h('span', { className: 'concerto-live-dot-pip' }),
      `此刻运行中（${activeExecutions.length}）`),
    h('span', { className: 'concerto-quiet' }, '实时显示成员最新工具调用、命令、改动文件与流式输出')),
  h('div', { className: 'concerto-live-now-list' },
    activeExecutions.map((exec) => h(LiveNowExecutionCard, {
      key: exec.executionId,
      sessionId,
      exec,
      task: taskById.get(exec.taskId) || null,
      member: memberById.get(exec.memberId) || null,
      pendingRequest: pendingByExec.get(exec.executionId) || null,
      nowMs,
      canAct,
      onJumpTask,
      onApprove,
      onAnswer,
      onCancel,
      onQuickAsk,
    }))))
}

export function LivePulseFeed({ events = [], onJumpTask, onFocusMapTask }) {
  const [includeTech, setIncludeTech] = React.useState(false)
  const pulse = React.useMemo(() => projectStructuredPulse(events, { limit: 12, includeTech }), [events, includeTech])
  if (pulse.items.length === 0) return null
  const latest = pulse.latest
  const latestTaskId = latest?.taskId || ''
  return h('details', {
    className: 'concerto-set-fold concerto-pulse-feed',
    'data-concerto-pulse-feed': 'true',
  },
  h('summary', { className: 'concerto-pulse-summary' },
    h('span', { className: 'concerto-pulse-summary-label' }, `实时动态 · ${pulse.milestoneCount} 个里程碑`),
    latest && h('span', { className: 'concerto-pulse-latest' },
      h('span', { className: 'concerto-state-chip concerto-pulse-tone', 'data-tone': latest.tone }, EVENT_LABEL[latest.type] || latest.type),
      h('span', { className: 'concerto-pulse-who' }, latest.actorId),
      latestTaskId && h('span', { className: 'concerto-chip concerto-id concerto-pulse-task' }, latestTaskId),
      h('span', { className: 'concerto-pulse-detail', title: latest.detail || latest.summary }, latest.repeatCount > 1 ? `${latest.summary} ×${latest.repeatCount}` : latest.summary))),
  h('div', { className: 'concerto-pulse-body' },
    h('div', { className: 'concerto-pulse-head' },
      h('span', { className: 'concerto-quiet' }, `${pulse.milestoneCount} 个里程碑${pulse.techCount > 0 ? ` · ${pulse.techCount} 条底层技术日志已降噪` : ''}`),
      pulse.techCount > 0 && h('button', {
        type: 'button',
        className: 'concerto-link',
        'data-concerto-pulse-tech-toggle': includeTech ? 'hide' : 'show',
        onClick: () => setIncludeTech((value) => !value),
      }, includeTech ? '隐藏底层技术日志' : `显示底层技术日志（${pulse.techCount}）`)),
    h('ul', { className: 'concerto-pulse-list' },
      pulse.items.map((item) => {
        const tm = item.recordedAt ? new Date(item.recordedAt).toLocaleTimeString([], { hour12: false }) : ''
        return h('li', {
          key: item.id,
          className: 'concerto-pulse-item',
          'data-tone': item.tone,
          'data-concerto-pulse-type': item.type,
        },
        h('span', { className: 'concerto-pulse-time concerto-num' }, tm),
        h('span', { className: 'concerto-pulse-who' }, item.actorId),
        h('span', { className: 'concerto-state-chip concerto-pulse-tone', 'data-tone': item.tone }, EVENT_LABEL[item.type] || item.type),
        item.repeatCount > 1 && h('span', { className: 'concerto-pulse-repeat concerto-num', 'data-repeat': item.repeatCount }, `×${item.repeatCount}`),
        item.taskId && h('button', {
          type: 'button',
          className: 'concerto-chip concerto-id',
          title: '在执行地图中定位该任务',
          onClick: () => (onFocusMapTask ? onFocusMapTask(item.taskId) : onJumpTask?.(item.taskId)),
        }, item.taskId),
        h('span', { className: 'concerto-pulse-detail', title: item.detail || item.summary }, item.summary))
      }))))
}

export function ApprovalRulesDialog({ sessionId, rules, disabled = false, onClose, onUpdated }) {
  const [autoReadonly, setAutoReadonly] = React.useState(Boolean(rules?.autoApproveReadonly))
  const [whitelist, setWhitelist] = React.useState(Array.isArray(rules?.commandWhitelist) ? rules.commandWhitelist : [])
  const [draft, setDraft] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [err, setErr] = React.useState('')

  async function save(patch) {
    setSaving(true)
    setErr('')
    try {
      const res = await request('/runs/approval-rules', {
        method: 'POST',
        body: JSON.stringify({ sessionId, ...patch }),
      })
      if (res?.approvalRules) {
        setAutoReadonly(Boolean(res.approvalRules.autoApproveReadonly))
        setWhitelist(Array.isArray(res.approvalRules.commandWhitelist) ? res.approvalRules.commandWhitelist : [])
      }
      onUpdated?.()
    } catch (error) {
      setErr(error?.message || '保存审批策略失败')
    } finally {
      setSaving(false)
    }
  }

  return h(InspectorDialog, { title: '🛡️ 审批策略与命令白名单', onClose },
    h('div', { className: 'concerto-drawer-body', style: { display: 'flex', flexDirection: 'column', gap: 10 }, 'data-concerto-approval-rules': 'true' },
      h('label', { className: 'concerto-set-check' },
        h('input', {
          type: 'checkbox',
          checked: autoReadonly,
          disabled: disabled || saving,
          onChange: (e) => save({ autoApproveReadonly: e.target.checked }),
        }),
        h('span', null, '安全只读命令自动放行（自动批准 git status/diff/log、ls/rg/find、npm test/pytest/tsc 等只读或测试命令，拦截含管道/重定向/删除的危险命令）')),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, `本次运行命令白名单（${whitelist.length}）`),
        h('form', {
          style: { display: 'flex', gap: 6 },
          onSubmit: (e) => {
            e.preventDefault()
            if (!draft.trim()) return
            const prefix = draft.trim()
            setDraft('')
            save({ addPrefix: prefix })
          },
        },
        h('input', {
          className: 'concerto-input concerto-id',
          style: { flex: 1 },
          disabled: disabled || saving,
          value: draft,
          placeholder: '输入命令前缀，例如 npm run lint / cargo check',
          onChange: (e) => setDraft(e.target.value),
        }),
        h('button', { type: 'submit', className: 'concerto-btn concerto-btn--primary', disabled: disabled || saving || !draft.trim() }, '添加')),
        whitelist.length === 0
          ? h('p', { className: 'concerto-quiet' }, '暂无自定义白名单前缀。也可在审批弹窗点击「始终允许」一键添加。')
          : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
              whitelist.map((prefix) => h('span', { key: prefix, className: 'concerto-chip concerto-id', style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                prefix,
                h('button', {
                  type: 'button',
                  className: 'concerto-link',
                  disabled: disabled || saving,
                  'aria-label': `移除白名单 ${prefix}`,
                  onClick: () => save({ removePrefix: prefix }),
                }, '×'))))),
      err && h('p', { role: 'alert', className: 'concerto-field-error' }, err)))
}

export function WorktreeCloseoutPanel({ sessionId, worktreeCount, disabled = false, onMerged, onRequestResolve }) {
  const [inspectData, setInspectData] = React.useState(null)
  const [loading, setLoading] = React.useState(false)
  const [merging, setMerging] = React.useState(false)
  const [mergeResult, setMergeResult] = React.useState(null)
  const [resolveNotice, setResolveNotice] = React.useState('')
  const [err, setErr] = React.useState('')

  const runInspect = React.useCallback(async () => {
    setLoading(true)
    setErr('')
    try {
      const res = await request(`/worktree/batch-inspect?sessionId=${encodeURIComponent(sessionId)}`)
      setInspectData(res)
    } catch (error) {
      setErr(error?.message || '预检 Worktree 失败')
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  React.useEffect(() => { runInspect() }, [runInspect, worktreeCount])

  async function runBatchMerge(verifyAfterMerge = false) {
    setMerging(true)
    setErr('')
    setMergeResult(null)
    try {
      const res = await request('/worktree/batch-merge', {
        method: 'POST',
        body: JSON.stringify({ sessionId, cleanupAfterMerge: true, verifyAfterMerge }),
      })
      setMergeResult(res)
      await runInspect()
      onMerged?.()
    } catch (error) {
      setErr(error?.message || '批量合并失败')
    } finally {
      setMerging(false)
    }
  }

  if (!inspectData || inspectData.mergeableCount === 0) return null

  return h('section', {
    className: 'concerto-acc-box',
    'data-concerto-worktree-closeout': 'true',
    style: { display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 },
  },
  h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
    h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, `🌿 Worktree 统一收口面板（${inspectData.mergeableCount} 个待合并分支）`),
    h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
      h('button', { type: 'button', className: 'concerto-btn', disabled: loading || merging, onClick: runInspect }, loading ? '预检中…' : '重新预检'),
      inspectData.verificationCommand && h('button', {
        type: 'button',
        className: 'concerto-btn',
        disabled: disabled || merging,
        title: `合并后立即在主仓库运行验证命令：${inspectData.verificationCommand}`,
        onClick: () => runBatchMerge(true),
      }, merging ? '合并验证中…' : '🧪 合并并跑验证'),
      h('button', { type: 'button', className: 'concerto-btn concerto-btn--primary', disabled: disabled || merging, onClick: () => runBatchMerge(false) },
        merging ? '合并中…' : '🚀 一键批量合并并清理'))),
  inspectData.overlaps?.length > 0 && h('div', {
    role: 'status',
    style: { fontSize: 'var(--cc-fs-caption)', color: 'var(--cc-state-attention)' },
  }, `⚠️ 检测到 ${inspectData.overlaps.length} 个交叉修改文件：${inspectData.overlaps.map((o) => `${o.file} (${o.taskIds.join(' / ')})`).join('、')}，批量合并遇冲突时会自动中止保护主分支。`),
  h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    inspectData.items.filter((i) => i.exists).map((item) => h('div', {
      key: item.taskId,
      style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 'var(--cc-fs-caption)', padding: '4px 8px', borderRadius: 'var(--cc-radius-ctrl)', background: 'var(--cc-card-nested-bg)' },
    },
    h('span', null,
      h('strong', null, item.taskId), ' ', item.title, ' ',
      h('code', null, item.branch || ''),
      item.stackedFromTaskId && h('span', { className: 'concerto-tag', style: { marginLeft: 6 } }, `基于 ${item.stackedFromTaskId} 叠分支`)),
    h('span', { style: { color: item.conflictRisk === 'overlap' ? 'var(--cc-state-attention)' : 'var(--cc-state-done)' } },
      item.conflictRisk === 'overlap' ? `⚠️ ${item.fileCount} 文件（有交叉）` : `✓ ${item.fileCount} 文件可合并`)))),
  mergeResult && h('div', { role: 'status', className: 'concerto-quiet', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    h('span', null, mergeResult.ok
      ? `✅ 已成功合并${mergeResult.verification ? '并通过验证门禁' : '并清理'} ${mergeResult.mergedCount} 个 Worktree 分支。`
      : (mergeResult.verification && !mergeResult.verification.ok
          ? `⚠️ 已合并 ${mergeResult.mergedCount} 个分支，但验证门禁未通过（${mergeResult.verification.command}，exit ${mergeResult.verification.exitCode}，保留 Worktree 供排查）。`
          : `已合并 ${mergeResult.mergedCount} 个，在 ${mergeResult.failedTaskId} 处停止：${mergeResult.results?.at(-1)?.detail || '存在冲突'}`)),
    mergeResult.verification?.output && h('details', null,
      h('summary', { style: { cursor: 'pointer' } }, '查看验证输出'),
      h('pre', { className: 'concerto-live-now-log concerto-live-now-log--expanded' }, mergeResult.verification.output)),
    !mergeResult.ok && onRequestResolve && h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 } },
      h('button', {
        type: 'button',
        className: 'concerto-btn',
        disabled: disabled || merging,
        onClick: async () => {
          setResolveNotice('')
          try {
            await onRequestResolve(mergeResult, inspectData)
            setResolveNotice('已把冲突/报错详情发送给指挥者安排成员修复')
          } catch (error) {
            setErr(error?.message || '发送失败')
          }
        },
      }, mergeResult.failedTaskId ? `🔄 派给团队解决 ${mergeResult.failedTaskId} 合并冲突` : '🔄 派给团队修复验证失败'),
      resolveNotice && h('span', { className: 'concerto-quiet' }, resolveNotice))),
  err && h('p', { role: 'alert', className: 'concerto-field-error' }, err))
}

export function CommandPaletteDialog({
  tasks = [],
  members = [],
  viewObjects = [],
  dispatchPaused = false,
  notifyPrefs = { sound: false, desktop: false },
  canAct = false,
  onClose,
  onChangeTab,
  onJumpTask,
  onOpenMember,
  onJumpObject,
  onOpenMemory,
  onOpenApprovalRules,
  onOpenReport,
  onTogglePause,
  onToggleSound,
  onToggleDesktop,
  onRefresh,
  onSuggest,
}) {
  const [query, setQuery] = React.useState('')
  const [activeIdx, setActiveIdx] = React.useState(0)
  const inputRef = React.useRef(null)

  React.useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const items = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    const all = [
      { id: 'act-overview', label: '切换到 概览页签', hint: '导航', run: () => onChangeTab('overview') },
      { id: 'act-tasks', label: '切换到 任务看板', hint: '导航', run: () => onChangeTab('tasks') },
      { id: 'act-artifacts', label: '切换到 成果产物页签', hint: '导航', run: () => onChangeTab('artifacts') },
      { id: 'act-memory', label: '🧠 打开团队记忆与经验库', hint: '记忆', run: onOpenMemory },
      { id: 'act-approval', label: '🛡️ 打开审批策略与白名单', hint: '安全', run: onOpenApprovalRules },
      { id: 'act-report', label: '📋 导出结项交付复盘单', hint: '报告', run: onOpenReport },
      ...(canAct ? [{ id: 'act-pause', label: dispatchPaused ? '▶ 恢复任务派发' : '⏸ 暂停任务派发', hint: '控制', run: onTogglePause }] : []),
      { id: 'act-sound', label: notifyPrefs.sound ? '🔕 关闭乐团提示音' : '🔔 开启乐团提示音', hint: '通知', run: () => { onToggleSound(); onClose() } },
      { id: 'act-desktop', label: notifyPrefs.desktop ? '🖥 关闭桌面系统通知' : '🖥 开启桌面系统通知', hint: '通知', run: () => { onToggleDesktop(); onClose() } },
      { id: 'act-refresh', label: '⟳ 刷新团队快照', hint: '操作', run: onRefresh },
      ...members.map((m) => ({
        id: `mem-${m.id}`,
        label: `查看成员 ${m.name || m.id} (${m.roleKind})`,
        hint: '成员',
        run: () => onOpenMember(m.id),
      })),
      ...tasks.map((t) => ({
        id: `task-${t.taskId}`,
        label: `${t.taskId} · ${t.title}`,
        hint: STATE_META[t.viewState || t.state]?.label || t.state,
        run: () => onJumpTask(t.taskId),
      })),
      ...viewObjects.map((o) => ({
        id: `obj-${o.id}`,
        label: `${o.title || o.id} (${o.type}:${o.id})`,
        hint: '产物',
        run: () => onJumpObject(o),
      })),
    ]
    const filtered = q
      ? all.filter((item) => item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q))
      : all.slice(0, 14)
    if (q && canAct) {
      filtered.push({
        id: 'act-suggest',
        label: `💬 作为建议发给指挥者：「${query.trim()}」`,
        hint: '插话',
        run: () => onSuggest(query.trim()),
      })
    }
    return filtered
  }, [query, tasks, members, viewObjects, dispatchPaused, notifyPrefs, canAct])

  React.useEffect(() => { setActiveIdx(0) }, [query])

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.min(items.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter' && items[activeIdx]) {
      e.preventDefault()
      items[activeIdx].run()
    }
  }

  return h(InspectorDialog, { title: '⌘K Concerto 命令面板', onClose },
    h('div', { className: 'concerto-drawer-body', style: { display: 'flex', flexDirection: 'column', gap: 10 }, 'data-concerto-command-palette': 'true', onKeyDown },
      h('input', {
        ref: inputRef,
        className: 'concerto-input',
        value: query,
        placeholder: '输入任务、成员、产物名，或直接输入建议回车发给指挥者…',
        onChange: (e) => setQuery(e.target.value),
      }),
      h('div', { className: 'concerto-palette-list', role: 'listbox' },
        items.length === 0
          ? h('p', { className: 'concerto-quiet' }, '无匹配命令')
          : items.map((item, idx) => h('button', {
              key: item.id,
              type: 'button',
              role: 'option',
              'aria-selected': idx === activeIdx,
              'data-active': idx === activeIdx ? 'true' : undefined,
              className: 'concerto-palette-item',
              onMouseEnter: () => setActiveIdx(idx),
              onClick: () => item.run(),
            },
            h('span', null, item.label),
            h('span', { className: 'concerto-tag' }, item.hint))))))
}
