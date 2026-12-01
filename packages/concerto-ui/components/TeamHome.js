import React from 'react'
import { createPortal } from 'react-dom'
import {
  h,
  request,
  styles,
  label,
  EVENT_LABEL,
  STATE_META,
  useTeamSession,
  useHostTheme,
  roster,
  pendingRequests,
  memberState,
  consumeMemberDrawerOpen,
  onMemberDrawerRequest,
  readSessionViewState,
  writeSessionViewState,
  saveUserViewPreferences,
  fetchViewObjectVersion,
  formatCapabilitySummary,
  taskDisplayState,
} from '../api.js'
import { useTeamCss } from '../styles.js'
import { ExcalidrawImport } from './ExcalidrawImport.js'
import { normalizePublicView, resolveViewObjectRef, DEFAULT_RENDERER } from '../../concerto-core/domain/view_objects.mjs'
import { MemberSprite, MemberGlyph } from './MemberSprite.js'
import { UiIcon, StateChip } from './UiIcon.js'
import { RequestCard, ReviewCard, AdjudicationCard, UnblockTaskForm, DispatchLimitFields, readDispatchLimitsForm } from './Panels.js'
import { StructuredObjectCard, CanvasModal } from './StructuredObjectCard.js'
import { ReferenceText, InlineTextWithRefs } from './ReferenceText.js'
import { MemberDrawer } from './MemberDrawer.js'
import { AttentionPopover, AttentionContent } from './AttentionPopover.js'
import { QuickAskPopover, useSelectionAsk } from './QuickAskPopover.js'
import { ExecutionMap } from './ExecutionMap.js'
import { describeSteerStatus } from '../../concerto-core/domain/quick_ask.mjs'
import { describeAgentWakeNotice } from '../../concerto-core/domain/ui_action_bridge.mjs'
import { InspectorDialog, TaskInspectorDialog } from './TaskInspectorDialog.js'
import { TaskReviewFeedback } from './TaskReviewFeedback.js'
import { SharedAcceptanceChecklist } from './SharedAcceptanceChecklist.js'
import { preferredRendererSize } from './renderers/layoutSize.js'
import { downloadTextFile } from './renderers/exportUtils.js'
import {
  WorktreeActionBar,
  CloseoutReportBar,
} from './TeamHomeBars.js'
import { TeamMemoryDialog } from './TeamMemoryDialog.js'
import {
  LiveOrchestraStage,
  CommanderLiveBar,
  LiveExecutionTerminal,
  LiveNowRunningPanel,
  LivePulseFeed,
  ApprovalRulesDialog,
  WorktreeCloseoutPanel,
  CommandPaletteDialog,
} from './LiveStageAndOps.js'
import {
  readNotifyPrefs,
  writeNotifyPrefs,
  playConcertoChime,
  requestDesktopNotificationPermission,
  sendDesktopNotification,
} from '../notifications.js'
import { TabList, tabPanelProps, focusAndReveal } from './Tabs.js'

const KANBAN_COLUMNS = [
  { id: 'pending', title: '待派发', cls: 'concerto-state-idle' },
  { id: 'running', title: '进行中', cls: 'concerto-state-running' },
  { id: 'review', title: '待验收', cls: 'concerto-state-review' },
  { id: 'done', title: '已完成', cls: 'concerto-state-done' },
]

const ARTIFACT_TYPE_OPTIONS = [
  { value: 'all', label: '全部类型' },
  { value: 'table', label: '表格' },
  { value: 'checklist', label: '清单' },
  { value: 'mindmap', label: '导图' },
  { value: 'diagram', label: '图谱' },
  { value: 'board', label: '白板' },
  { value: 'html', label: 'HTML 卡片' },
]

const BENTO_SPAN = { s: 4, m: 6, l: 12 }

function balanceBentoSpans(sizes, preserveSize = []) {
  const spans = sizes.map((s) => BENTO_SPAN[s] || 6)
  let rowUsed = 0
  for (const sp of spans) {
    rowUsed = rowUsed + sp > 12 ? sp : rowUsed + sp
  }
  const remainder = 12 - rowUsed
  if (remainder > 0 && remainder < 12 && spans.length > 0) {
    let fillIndex = -1
    for (let idx = spans.length - 1; idx >= 0; idx -= 1) {
      if (!preserveSize[idx] && spans[idx] < 12) {
        fillIndex = idx
        break
      }
    }
    if (fillIndex >= 0) spans[fillIndex] += remainder
  }
  return spans
}

function bucketTaskColumn(task) {
  if (task.state === 'completed' || task.state === 'cancelled') return 'done'
  if (task.viewState === 'review' || task.state === 'review') return 'review'
  if (task.viewState === 'pending' && !task.blockedReason && task.state !== 'failed') return 'pending'
  return 'running'
}

function isTaskException(task) {
  return task.viewState === 'blocked'
    || task.viewState === 'failed'
    || task.viewState === 'unknown'
    || task.state === 'failed'
    || Boolean(task.blockedReason)
}

function taskPriorityRank(task) {
  if (task.viewState === 'unknown') return 0
  if (isTaskException(task)) return 1
  if (task.viewState === 'review' || task.state === 'review') return 2
  if (task.viewState === 'running' || task.state === 'running') return 3
  if (task.state === 'pending') return 4
  return 5
}

function humanizeActivityText(text) {
  return String(text || '').replace(/\b(table|checklist|mindmap|diagram|board|canvas|html):([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\s*\(v(\d+)\))?/g, (match, type, id, version) => {
    const ref = parseRefString(`${type}:${id}`)
    const typeLabel = ARTIFACT_TYPE_OPTIONS.find((option) => option.value === ref.type)?.label || ref.type
    return `${typeLabel}${ref.id}${version ? ` v${version}` : ''}`
  }).replace(/^发布\s*/, '发布了')
}

function deriveMemberActivity(member, snapshot) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const activeTask = tasks.find((t) => t.memberId === member.id && !['completed', 'cancelled'].includes(t.state))
  if (activeTask) {
    const latestNote = Array.isArray(activeTask.progress) && activeTask.progress.length > 0
      ? activeTask.progress.at(-1).note
      : ''
    return humanizeActivityText(activeTask.blockedReason || latestNote || activeTask.title)
  }
  const actList = snapshot?.memberActivitySummary?.[member.id]
  if (Array.isArray(actList) && actList.length > 0 && actList[0].summary) {
    return humanizeActivityText(actList[0].summary)
  }
  if (member.roleKind === 'commander') {
    const first = String(snapshot?.publicView?.summary || '').split(/\r?\n/).find((l) => l.trim())
    return first ? humanizeActivityText(first.trim()) : '统筹乐团分工与公共简报'
  }
  return label(memberState(snapshot, member))
}

function synthesizeAttention(snapshot) {
  if (Array.isArray(snapshot?.attention)) return snapshot.attention
  const items = []
  for (const req of pendingRequests(snapshot)) {
    items.push({
      id: 'req:' + req.requestId,
      kind: 'request',
      urgency: req.kind === 'approval' ? 1 : 2,
      title: (req.kind === 'approval' ? '请求批准' : '向你提问') + ' · ' + (req.memberId || '成员'),
      detail: req.detail || req.payload?.reason || '',
      requestId: req.requestId,
      taskId: req.taskId,
      memberId: req.memberId,
    })
  }
  for (const exec of (snapshot?.executions || []).filter((e) => e.state === 'unknown' && !e.quarantined)) {
    items.push({
      id: 'exec:' + exec.executionId,
      kind: 'unknown',
      urgency: 2,
      title: '执行状态未知 · ' + exec.taskId,
      detail: '上次运行结果尚未确认，需要你裁决',
      executionId: exec.executionId,
      taskId: exec.taskId,
      memberId: exec.memberId,
    })
  }
  for (const task of (snapshot?.tasks || [])) {
    const manualReviewNeeded = (task.viewState === 'review' || task.state === 'review') &&
      Boolean(task.reviewPolicy?.requiresReview && task.reviewDispatch?.status === 'needs_assignment')
    if (manualReviewNeeded) {
      items.push({
        id: 'review:' + task.taskId,
        kind: 'review',
        urgency: 3,
        title: '待你验收 · ' + task.title,
        detail: task.result?.summary || '成员已提交结果，等待审查',
        taskId: task.taskId,
        memberId: task.memberId,
      })
    } else if (isTaskException(task)) {
      items.push({
        id: 'blocked:' + task.taskId,
        kind: task.state === 'failed' ? 'failed' : 'blocked',
        urgency: 4,
        title: (task.state === 'failed' ? '任务失败 · ' : '任务阻塞 · ') + task.title,
        detail: task.blockedReason || '请查看详情并处理',
        taskId: task.taskId,
        memberId: task.memberId,
      })
    }
  }
  return items.sort((a, b) => a.urgency - b.urgency)
}

function buildTaskProgressStats(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  let done = 0
  let review = 0
  let block = 0
  let run = 0
  let pending = 0
  for (const t of list) {
    if (t.state === 'completed') done += 1
    else if (t.state === 'cancelled') continue
    else if (t.viewState === 'review' || t.state === 'review') review += 1
    else if (isTaskException(t)) block += 1
    else if (t.viewState !== 'pending') run += 1
    else pending += 1
  }
  const activeTotal = list.filter((t) => t.state !== 'cancelled').length
  const total = Math.max(activeTotal, 1)
  return {
    total: activeTotal,
    done,
    review,
    block,
    run,
    pending,
    donePct: Math.round((done / total) * 100),
    reviewPct: Math.round((review / total) * 100),
    runPct: Math.round((run / total) * 100),
    blockPct: Math.round((block / total) * 100),
  }
}

function matchesArtifactFilters(obj, filters) {
  if (!obj || !filters) return true
  if (filters.taskId && filters.taskId !== 'all' && obj.taskId !== filters.taskId) return false
  if (filters.memberId && filters.memberId !== 'all' && obj.authorId !== filters.memberId) return false
  if (filters.type && filters.type !== 'all' && obj.type !== filters.type) return false
  return true
}

function parseRefString(str) {
  const m = /^(table|checklist|mindmap|diagram|board|html):([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$/.exec(String(str || '').trim())
  return m ? { type: m[1], id: m[2] } : null
}

function parseCommanderBriefing(summary, stats, attentionItems, dispatchPaused) {
  const lines = String(summary || '').split(/\r?\n/)
  let progress = ''
  let issues = ''
  let nextStep = ''
  const extraLines = []
  let consumedFirstProse = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const mProg = /^当前进展[：:]\s*(.+)$/.exec(line)
    const mIss = /^关键问题[：:]\s*(.+)$/.exec(line)
    const mNext = /^下一步[：:]\s*(.+)$/.exec(line)
    if (mProg) {
      progress = mProg[1]
    } else if (mIss) {
      issues = mIss[1]
    } else if (mNext) {
      nextStep = mNext[1]
    } else {
      if (!progress && !consumedFirstProse && !/^(table|checklist|mindmap|diagram|board|html):/.test(line)) {
        progress = line
        consumedFirstProse = true
      } else {
        extraLines.push(raw)
      }
    }
  }
  if (!progress) {
    progress = stats.total === 0
      ? '尚未拆解任务，等待指挥者分析目标或直接对话。'
      : `已完成 ${stats.done}/${stats.total} 项任务` + (stats.run ? `，${stats.run} 项执行中` : '')
  }
  if (!issues) {
    if (attentionItems.length > 0) {
      issues = `${attentionItems.length} 项待你处理（${attentionItems.slice(0, 2).map((a) => a.title).join('；')}）`
    } else {
      issues = '暂无阻塞或待处理异常。'
    }
  }
  if (!nextStep) {
    if (stats.review > 0) nextStep = `优先验收 ${stats.review} 项已提交结果的任务。`
    else if (stats.pending > 0) nextStep = dispatchPaused
      ? `恢复派发后继续处理 ${stats.pending} 项待派发任务。`
      : `派发或继续推进 ${stats.pending} 项待派发任务。`
    else if (stats.run > 0) nextStep = '关注执行中的成员产出并按需检阅产物。'
    else nextStep = stats.total === 0 ? '点「💬 插话」向指挥者下达具体目标。' : '全部任务已收口，可归档或开启下一阶段。'
  }
  return { progress, issues, nextStep, extraText: extraLines.join('\n').trim() }
}

function relativeTimeLabel(value, nowValue) {
  const timestamp = Date.parse(value || '')
  const now = Date.parse(nowValue || '') || Date.now()
  if (!Number.isFinite(timestamp)) return ''
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function EmptyState({ icon, text, action = null }) {
  return h('div', { className: 'concerto-empty' },
    h('span', { 'aria-hidden': true, className: 'concerto-empty-icon' }, icon),
    h('p', { style: { margin: 0 } }, text),
    action)
}

export function ConcertoTeamView({ sessionId, openView, sessionInfo = null, embedded = false }) {
  useTeamCss()
  const localSession = useTeamSession(sessionId)
  const info = sessionInfo ? sessionInfo.info : localSession.info
  const error = sessionInfo ? sessionInfo.error : localSession.error
  const refresh = sessionInfo ? sessionInfo.refresh : localSession.refresh
  const snapshot = info?.snapshot
  const initialView = React.useMemo(() => readSessionViewState(sessionId), [sessionId])

  const containerRef = React.useRef(null)
  const taskRefs = React.useRef(new Map())
  const taskCardRefs = React.useRef(new Map())
  const boardColumnRefs = React.useRef(new Map())
  const boardScrollRef = React.useRef(null)
  const restoredScrollRef = React.useRef(false)
  const lastCommand = React.useRef(null)
  const tabsId = React.useId()
  const pinRequestRef = React.useRef(null)

  const [drawerState, setDrawerState] = React.useState({ memberId: '', tab: 'messages', returnTaskId: '' })
  const [inspectorStack, setInspectorStack] = React.useState([])
  const [activeTab, setActiveTab] = React.useState(initialView.activeTab || 'overview')
  const [selectedTaskId, setSelectedTaskId] = React.useState(initialView.selectedTaskId || '')
  // 概览页签的执行地图有独立的原地检查器：不影响 tasks 页签的看板选中态。
  const [mapSelectedTaskId, setMapSelectedTaskId] = React.useState(initialView.mapTaskId || '')
  // 任务详情子页签：概览与验收 / 终端与文件 / 审查与动态。
  // 从会话卡片直达审批或审查时，允许首屏就落在指定子页签；之后切换任务仍回到概览。
  const [detailTab, setDetailTab] = React.useState(initialView.detailTab || 'overview')
  const detailInitRef = React.useRef(true)
  React.useEffect(() => {
    if (detailInitRef.current) {
      detailInitRef.current = false
      return
    }
    setDetailTab('overview')
  }, [selectedTaskId, mapSelectedTaskId])
  // 从原消息「执行地图」进入时，首屏把对应节点滚进视野；不额外请求 Runtime。
  React.useEffect(() => {
    if (!initialView.mapTaskId) return undefined
    const raf = requestAnimationFrame(() => {
      containerRef.current?.querySelector('.concerto-exec-map')?.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
  }, [initialView.mapTaskId])
  const [inspectorWide, setInspectorWide] = React.useState(false)
  // 嵌入项目面板时始终把任务详情放在面板内部，避免再开一层 modal 抽屉抢走焦点。
  const inlineInspector = inspectorWide || embedded
  const [artifactFilters, setArtifactFilters] = React.useState(initialView.artifactFilters || { taskId: 'all', memberId: 'all', type: 'all' })
  const [savedFilterBeforeJump, setSavedFilterBeforeJump] = React.useState(null)
  const [jumpOrigin, setJumpOrigin] = React.useState(null)
  const [attentionOpen, setAttentionOpen] = React.useState(false)
  const [activeBoardColumn, setActiveBoardColumn] = React.useState('pending')
  const [optimisticUserPins, setOptimisticUserPins] = React.useState(null)
  const [pinningRef, setPinningRef] = React.useState('')
  const [pinFailure, setPinFailure] = React.useState(null)
  const [highlightTaskId, setHighlightTaskId] = React.useState('')
  const [highlightObjectId, setHighlightObjectId] = React.useState('')
  const [pinnedPreview, setPinnedPreview] = React.useState(null)
  const [filePreview, setFilePreview] = React.useState(null)
  const [reportModal, setReportModal] = React.useState(null)
  const [memoryOpen, setMemoryOpen] = React.useState(false)
  const [approvalRulesOpen, setApprovalRulesOpen] = React.useState(false)
  const [paletteOpen, setPaletteOpen] = React.useState(false)
  const [quickAsk, setQuickAsk] = React.useState(null)
  // 界面动作的轻回执（cascaded / 已通知指挥者…）：3 秒自动淡出，不打断用户操作
  const [uiNotice, setUiNotice] = React.useState('')
  const uiNoticeTimerRef = React.useRef(null)
  const [notifyPrefs, setNotifyPrefs] = React.useState(() => readNotifyPrefs())
  const [draggingTaskId, setDraggingTaskId] = React.useState('')
  const [dropOverTaskId, setDropOverTaskId] = React.useState('')
  const [pendingOrder, setPendingOrder] = React.useState(() => {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`concerto:pending-order:${sessionId}`) : ''
      const arr = raw ? JSON.parse(raw) : []
      return Array.isArray(arr) ? arr : []
    } catch { return [] }
  })
  const prevPendingIdsRef = React.useRef(null)
  const prevGoalDoneRef = React.useRef(null)
  const quickAskSeqRef = React.useRef(0)
  const selectionRosterRef = React.useRef({ tasks: [], members: [], executions: [] })

  const showUiNotice = React.useCallback((text) => {
    if (!text) return
    if (uiNoticeTimerRef.current) clearTimeout(uiNoticeTimerRef.current)
    setUiNotice(text)
    uiNoticeTimerRef.current = setTimeout(() => {
      uiNoticeTimerRef.current = null
      setUiNotice('')
    }, 3000)
  }, [])
  React.useEffect(() => () => {
    if (uiNoticeTimerRef.current) clearTimeout(uiNoticeTimerRef.current)
  }, [])

  const openQuickAsk = React.useCallback((context = {}) => {
    quickAskSeqRef.current += 1
    setQuickAsk({ context: context && typeof context === 'object' ? context : {}, seq: quickAskSeqRef.current })
  }, [])
  const closeQuickAsk = React.useCallback(() => setQuickAsk(null), [])

  /** 找某任务当前的活跃执行（running / waiting_input / waiting_approval），用于直达通道。 */
  const findActiveExec = React.useCallback((taskId, roster = selectionRosterRef.current) => {
    const ACTIVE = ['running', 'waiting_input', 'waiting_approval']
    if (!taskId) return null
    return [...(roster.executions || [])].reverse()
      .find((item) => item.taskId === taskId && ACTIVE.includes(item.state)) || null
  }, [])

  /** 打开插话小对话框：有活跃执行就带上直达通道上下文，否则保持发给指挥者。 */
  const openTaskQuickAsk = React.useCallback((task, extra = {}) => {
    const exec = extra.activeExecution || findActiveExec(task?.taskId)
    openQuickAsk({
      taskId: task?.taskId || extra.taskId || '',
      taskTitle: task?.title || '',
      memberId: task?.memberId || exec?.memberId || '',
      executionId: exec?.executionId || extra.executionId || '',
      sourceLabel: extra.sourceLabel || '任务卡片',
      ...(exec ? { activeExecution: { executionId: exec.executionId, memberId: exec.memberId || '', taskId: task?.taskId || '', state: exec.state || '' }, targetMode: 'member' } : {}),
      ...extra,
    })
  }, [findActiveExec, openQuickAsk])

  // 划选追问：从选区锚点上溯任务/看板/实时执行，补全插话上下文后再呼出小对话框。
  const askSelection = React.useCallback((selection) => {
    const roster = selectionRosterRef.current
    const exec = selection?.executionId ? roster.executions.find((e) => e.executionId === selection.executionId) || null : null
    const taskId = selection?.taskId || exec?.taskId || ''
    const task = taskId ? roster.tasks.find((t) => t.taskId === taskId) || null : null
    openQuickAsk({
      taskId,
      taskTitle: task?.title || '',
      memberId: task?.memberId || exec?.memberId || '',
      executionId: selection?.executionId || '',
      quote: selection?.text || '',
      sourceLabel: '划选引用',
      ...(exec ? { activeExecution: { executionId: exec.executionId, memberId: exec.memberId || '', taskId: exec.taskId || taskId, state: exec.state || '' }, targetMode: 'member' } : {}),
    })
  }, [openQuickAsk])

  const selectionAsk = useSelectionAsk({ onAsk: askSelection })

  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
        return
      }
      // 「/」快速呼出插话：仅在非输入控件、且未按修饰键时接管，避免吃掉正常打字。
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target
        const tag = String(target?.tagName || '').toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return
        e.preventDefault()
        openQuickAsk({})
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openQuickAsk])

  const toggleSoundNotify = React.useCallback(() => {
    setNotifyPrefs((prev) => {
      const next = writeNotifyPrefs({ ...prev, sound: !prev.sound })
      if (next.sound) playConcertoChime('complete')
      return next
    })
  }, [])

  const toggleDesktopNotify = React.useCallback(async () => {
    if (!notifyPrefs.desktop) {
      const perm = await requestDesktopNotificationPermission()
      if (perm !== 'granted') {
        setActionError(perm === 'denied' ? '浏览器已拒绝桌面通知权限，请在系统或站点设置中开启。' : '当前环境不支持桌面系统通知。')
        return
      }
    }
    setNotifyPrefs((prev) => writeNotifyPrefs({ ...prev, desktop: !prev.desktop }))
  }, [notifyPrefs.desktop])

  const reorderPendingTask = React.useCallback((dragId, targetId, allPendingIds) => {
    if (!dragId || !targetId || dragId === targetId) return
    const base = [...new Set([...pendingOrder.filter((id) => allPendingIds.includes(id)), ...allPendingIds])]
    const fromIdx = base.indexOf(dragId)
    const toIdx = base.indexOf(targetId)
    if (fromIdx < 0 || toIdx < 0) return
    base.splice(fromIdx, 1)
    base.splice(toIdx, 0, dragId)
    setPendingOrder(base)
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(`concerto:pending-order:${sessionId}`, JSON.stringify(base))
    } catch { /* ignore */ }
  }, [pendingOrder, sessionId])

  // 桌面系统通知 + 柔和乐团提示音（新审批/提问或目标结项时触发）
  React.useEffect(() => {
    const snap = info?.snapshot
    if (!snap) return
    const curPending = pendingRequests(snap)
    const curPendingIds = new Set(curPending.map((r) => r.requestId))
    const curGoalDone = snap.goalCompletion?.state === 'completed'
    if (prevPendingIdsRef.current === null) {
      prevPendingIdsRef.current = curPendingIds
      prevGoalDoneRef.current = curGoalDone
      return
    }
    const newReqs = curPending.filter((r) => !prevPendingIdsRef.current.has(r.requestId))
    const justCompleted = curGoalDone && !prevGoalDoneRef.current
    prevPendingIdsRef.current = curPendingIds
    prevGoalDoneRef.current = curGoalDone
    if (newReqs.length > 0) {
      if (notifyPrefs.sound) playConcertoChime('attention')
      if (notifyPrefs.desktop) {
        const first = newReqs[0]
        sendDesktopNotification(
          `Concerto · ${first.kind === 'approval' ? '需要你审批' : '成员向你提问'}`,
          `${first.memberId || '成员'}（${first.taskId || ''}）正在等待你的确认`,
        )
      }
    } else if (justCompleted) {
      if (notifyPrefs.sound) playConcertoChime('complete')
      if (notifyPrefs.desktop) {
        sendDesktopNotification('Concerto · 目标已结项', snap.goalCompletion?.summary || '所有任务已完成，可一键导出结项复盘单。')
      }
    }
  }, [info, notifyPrefs])
  const openCloseoutReport = React.useCallback(async () => {
    setReportModal({ loading: true, error: '', markdown: '', filename: 'concerto-report.md', copied: false })
    try {
      const res = await request(`/runs/report?sessionId=${encodeURIComponent(sessionId)}`)
      setReportModal({
        loading: false,
        error: '',
        markdown: res.markdown || '',
        filename: res.filename || 'concerto-report.md',
        summary: res.summary || null,
        copied: false,
      })
    } catch (error) {
      setReportModal({ loading: false, error: error?.message || '生成结项交付单失败', markdown: '', filename: 'concerto-report.md', copied: false })
    }
  }, [sessionId])
  const [busy, setBusy] = React.useState(false)
  const [actionError, setActionError] = React.useState('')
  const [runLimitsOpen, setRunLimitsOpen] = React.useState(false)
  const [runLimitsError, setRunLimitsError] = React.useState('')
  const hostTheme = useHostTheme()
  const isLight = hostTheme.isLight
  const effectiveTheme = hostTheme.colorScheme
  const snapshotViewObjectsRef = React.useRef([])
  snapshotViewObjectsRef.current = Array.isArray(snapshot?.viewObjects) ? snapshot.viewObjects : []
  const artifactFiltersRef = React.useRef(artifactFilters)
  artifactFiltersRef.current = artifactFilters
  const activeTabRef = React.useRef(activeTab)
  activeTabRef.current = activeTab
  const selectedTaskIdRef = React.useRef(selectedTaskId)
  selectedTaskIdRef.current = selectedTaskId
  const drawerStateRef = React.useRef(drawerState)
  drawerStateRef.current = drawerState
  const inspectorStackRef = React.useRef(inspectorStack)
  inspectorStackRef.current = inspectorStack

  React.useEffect(() => {
    const vs = readSessionViewState(sessionId)
    setDrawerState({ memberId: '', tab: 'messages', returnTaskId: '' })
    setInspectorStack([])
    setActiveTab(vs.activeTab || 'overview')
    setSelectedTaskId(vs.selectedTaskId || '')
    setMapSelectedTaskId('')
    setArtifactFilters(vs.artifactFilters || { taskId: 'all', memberId: 'all', type: 'all' })
    setSavedFilterBeforeJump(null)
    setJumpOrigin(null)
    setOptimisticUserPins(null)
    setPinningRef('')
    setPinFailure(null)
    pinRequestRef.current = null
    setHighlightTaskId('')
    setHighlightObjectId('')
    setPinnedPreview(null)
    setActionError('')
    setUiNotice('')
    if (uiNoticeTimerRef.current) {
      clearTimeout(uiNoticeTimerRef.current)
      uiNoticeTimerRef.current = null
    }
    setRunLimitsOpen(false)
    setRunLimitsError('')
    restoredScrollRef.current = false
    lastCommand.current = null
  }, [sessionId])

  React.useEffect(() => {
    const requested = readSessionViewState(sessionId).artifactRef
    if (!requested?.id || !Number.isInteger(requested.version)) return
    writeSessionViewState(sessionId, { artifactRef: null })
    openArtifactVersion(requested.id, requested.version, requested.ref || '', '委派成果')
  }, [sessionId])

  React.useEffect(() => {
    const requested = readSessionViewState(sessionId).pendingFilePreview
    if (!requested?.path) return
    writeSessionViewState(sessionId, { pendingFilePreview: null })
    openFilePreview(requested.path, requested.taskId || '')
  }, [sessionId])

  React.useEffect(() => {
    if (optimisticUserPins && JSON.stringify(snapshot?.userPinnedRefs || []) === JSON.stringify(optimisticUserPins)) {
      setOptimisticUserPins(null)
    }
  }, [snapshot?.userPinnedRefs, optimisticUserPins])

  React.useEffect(() => {
    const consumePending = () => {
      const pending = consumeMemberDrawerOpen(sessionId)
      if (pending?.memberId) {
        setDrawerState({ memberId: pending.memberId, tab: pending.tab || 'messages' })
      }
    }
    consumePending()
    return onMemberDrawerRequest((targetSessionId) => {
      if (targetSessionId === sessionId) consumePending()
    })
  }, [sessionId])

  React.useLayoutEffect(() => {
    if (restoredScrollRef.current || !snapshot || !containerRef.current) return
    const el = containerRef.current
    const savedTop = readSessionViewState(sessionId).scrollTop
    if (typeof savedTop === 'number' && savedTop > 0) {
      el.scrollTop = savedTop
    }
    restoredScrollRef.current = true
  }, [sessionId, snapshot])

  React.useLayoutEffect(() => {
    const root = containerRef.current
    const header = root?.querySelector('header')
    if (!header) return
    const update = () => {
      const headerHeight = header.getBoundingClientRect().height
      root.style.setProperty('--cc-sticky-height', `${headerHeight + 12}px`)
      setInspectorWide(root.clientWidth >= 1100)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(header)
    observer.observe(root)
    return () => observer.disconnect()
  }, [sessionId, Boolean(snapshot)])

  React.useEffect(() => {
    const root = boardScrollRef.current
    if (activeTab !== 'tasks' || !root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0]
      if (visible?.target?.dataset?.concertoColumn) setActiveBoardColumn(visible.target.dataset.concertoColumn)
    }, { root, threshold: [0.4, 0.6, 0.8] })
    for (const element of boardColumnRefs.current.values()) observer.observe(element)
    return () => observer.disconnect()
  }, [activeTab, snapshot?.tasks?.length, selectedTaskId, inspectorWide])

  const closeAttention = React.useCallback(() => setAttentionOpen(false), [])

  const changeTab = React.useCallback((tab, keepJumpOrigin = false) => {
    setAttentionOpen(false)
    if (!keepJumpOrigin) setJumpOrigin(null)
    setActiveTab(tab)
    writeSessionViewState(sessionId, { activeTab: tab })
  }, [sessionId])

  const updateFilters = React.useCallback((patch) => {
    setSavedFilterBeforeJump(null)
    setArtifactFilters((prev) => {
      const next = { ...prev, ...patch }
      writeSessionViewState(sessionId, { artifactFilters: next })
      return next
    })
  }, [sessionId])

  const restoreSavedFilters = React.useCallback(() => {
    if (!savedFilterBeforeJump?.filters) return
    const prevFilters = { ...savedFilterBeforeJump.filters }
    setSavedFilterBeforeJump(null)
    setArtifactFilters(prevFilters)
    writeSessionViewState(sessionId, { artifactFilters: prevFilters })
  }, [sessionId, savedFilterBeforeJump])

  const goInspectorBack = React.useCallback(() => {
    const stack = [...inspectorStackRef.current]
    const previous = stack.pop()
    if (!previous) return false
    setInspectorStack(stack)
    setJumpOrigin(null)
    setActiveTab(previous.activeTab || 'tasks')
    if (previous.kind === 'member') {
      setSelectedTaskId('')
      setDrawerState({ memberId: previous.id, tab: previous.tab || 'messages', returnTaskId: '' })
      writeSessionViewState(sessionId, { activeTab: previous.activeTab || 'tasks', selectedTaskId: '' })
      return true
    }
    setDrawerState({ memberId: '', tab: 'messages', returnTaskId: '' })
    setSelectedTaskId(previous.id)
    writeSessionViewState(sessionId, { activeTab: previous.activeTab || 'tasks', selectedTaskId: previous.id })
    requestAnimationFrame(() => {
      const target = taskRefs.current.get(previous.id) || taskCardRefs.current.get(previous.id)
      focusAndReveal(target)
    })
    return true
  }, [sessionId])

  const openMemberDrawer = React.useCallback((memberId, tab = 'messages') => {
    if (!memberId) return
    setAttentionOpen(false)
    const visibleTaskId = activeTabRef.current === 'tasks' ? selectedTaskIdRef.current : ''
    const currentMemberId = drawerStateRef.current.memberId
    const stack = [...inspectorStackRef.current]
    if (currentMemberId && currentMemberId !== memberId) {
      stack.push({ kind: 'member', id: currentMemberId, tab: drawerStateRef.current.tab, activeTab: activeTabRef.current })
    } else if (visibleTaskId) {
      stack.push({ kind: 'task', id: visibleTaskId, activeTab: 'tasks' })
    }
    setInspectorStack(stack)
    if (visibleTaskId) {
      setSelectedTaskId('')
      writeSessionViewState(sessionId, { selectedTaskId: '' })
    }
    setDrawerState({ memberId, tab, returnTaskId: '' })
  }, [sessionId])

  const closeMemberDrawer = React.useCallback((restore = true) => {
    if (restore && goInspectorBack()) return
    setDrawerState({ memberId: '', tab: 'messages', returnTaskId: '' })
    if (restore) setInspectorStack([])
  }, [goInspectorBack])

  const closeTaskInspector = React.useCallback(() => {
    const taskId = selectedTaskIdRef.current
    setSelectedTaskId('')
    setMapSelectedTaskId('')
    setInspectorStack([])
    writeSessionViewState(sessionId, { selectedTaskId: '' })
    requestAnimationFrame(() => {
      if (typeof document !== 'undefined' && document.querySelector('[data-concerto-member-drawer][open]')) return
      taskCardRefs.current.get(taskId)?.focus({ preventScroll: true })
    })
  }, [sessionId])

  const returnToJumpOrigin = React.useCallback(() => {
    if (!jumpOrigin) return
    const origin = jumpOrigin
    setJumpOrigin(null)
    setActiveTab(origin.tab)
    writeSessionViewState(sessionId, { activeTab: origin.tab })
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (containerRef.current) {
          document.getElementById(`${tabsId}-panel-${origin.tab}`)?.focus({ preventScroll: true })
          containerRef.current.scrollTop = origin.scrollTop || 0
        }
      })
    }
    if (origin.memberId) {
      openMemberDrawer(origin.memberId, 'tasks')
    }
  }, [jumpOrigin, sessionId, openMemberDrawer, tabsId])

  const jumpToTask = React.useCallback((taskId, origin = null) => {
    if (!taskId) return
    setAttentionOpen(false)
    const curTab = activeTabRef.current
    if (curTab === 'tasks' && selectedTaskIdRef.current === taskId && !origin?.memberId) {
      closeTaskInspector()
      return
    }
    if (origin?.memberId) {
      setInspectorStack([
        ...inspectorStackRef.current,
        { kind: 'member', id: origin.memberId, tab: origin.tab || 'tasks', activeTab: curTab },
      ])
    } else if (curTab === 'tasks' && selectedTaskIdRef.current && selectedTaskIdRef.current !== taskId) {
      setInspectorStack([
        ...inspectorStackRef.current,
        { kind: 'task', id: selectedTaskIdRef.current, activeTab: 'tasks' },
      ])
    } else if (curTab !== 'tasks') {
      setInspectorStack([])
    }
    if (curTab !== 'tasks' || origin?.memberId) {
      setJumpOrigin({
        tab: curTab,
        scrollTop: containerRef.current?.scrollTop || 0,
        memberId: origin?.memberId || '',
        targetLabel: taskId,
      })
    }
    setActiveTab('tasks')
    setSelectedTaskId(taskId)
    writeSessionViewState(sessionId, { activeTab: 'tasks', selectedTaskId: taskId })
    setHighlightObjectId('')
    setHighlightTaskId(taskId)
    requestAnimationFrame(() => {
      const el = taskRefs.current.get(taskId)
        || (typeof document !== 'undefined' ? document.querySelector(`[data-concerto-task-id="${taskId}"]`) : null)
      focusAndReveal(el)
    })
    setTimeout(() => {
      setHighlightTaskId((cur) => (cur === taskId ? '' : cur))
    }, 2400)
  }, [sessionId, closeTaskInspector])

  // 从计划卡片跳到执行地图：有 taskId 直接选中该节点，否则只把地图滚进视野。
  const jumpToExecutionMap = React.useCallback((object) => {
    setAttentionOpen(false)
    const taskId = object?.taskId || ''
    if (taskId) {
      setMapSelectedTaskId(taskId)
      setDetailTab('overview')
    }
    if (activeTabRef.current !== 'overview') {
      setActiveTab('overview')
      writeSessionViewState(sessionId, { activeTab: 'overview' })
    }
    requestAnimationFrame(() => {
      const map = typeof document !== 'undefined' ? document.querySelector('.concerto-exec-map') : null
      map?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }, [sessionId])

  const jumpToStageObject = React.useCallback((refOrObj, origin = null) => {
    setAttentionOpen(false)
    if (!refOrObj || !refOrObj.id) {
      changeTab('artifacts')
      return
    }
    const curTab = activeTabRef.current
    const targetId = refOrObj.id
    const normType = refOrObj.type === 'canvas' ? 'board' : refOrObj.type
    const allObjs = snapshotViewObjectsRef.current
    const resolvedObj = allObjs.find((o) => o.id === targetId && (!normType || o.type === normType))
      || allObjs.find((o) => o.id === targetId)
      || (normType ? refOrObj : null)
    const domId = resolvedObj ? `concerto-stage-obj-${resolvedObj.type}-${resolvedObj.id}` : ''
    const existsOnCurrentOverview = curTab === 'overview'
      && typeof document !== 'undefined'
      && Boolean((domId && document.getElementById(domId)) || document.querySelector(`[data-concerto-object-id="${targetId}"]`))

    if (!existsOnCurrentOverview) {
      if (curTab !== 'artifacts' || origin?.memberId) {
        setJumpOrigin({
          tab: curTab,
          scrollTop: containerRef.current?.scrollTop || 0,
          memberId: origin?.memberId || '',
          targetLabel: resolvedObj ? (resolvedObj.title || `${resolvedObj.type}:${resolvedObj.id}`) : targetId,
        })
      }
      const curFilters = artifactFiltersRef.current
      if (resolvedObj && !matchesArtifactFilters(resolvedObj, curFilters)) {
        const relaxedFilters = {
          taskId: curFilters.taskId !== 'all' && resolvedObj.taskId !== curFilters.taskId ? 'all' : curFilters.taskId,
          memberId: curFilters.memberId !== 'all' && resolvedObj.authorId !== curFilters.memberId ? 'all' : curFilters.memberId,
          type: curFilters.type !== 'all' && resolvedObj.type !== curFilters.type ? 'all' : curFilters.type,
        }
        setSavedFilterBeforeJump({
          filters: { ...curFilters },
          targetLabel: `${resolvedObj.type}:${resolvedObj.id}`,
        })
        setArtifactFilters(relaxedFilters)
        writeSessionViewState(sessionId, { artifactFilters: relaxedFilters, activeTab: 'artifacts' })
      } else {
        writeSessionViewState(sessionId, { activeTab: 'artifacts' })
      }
      setActiveTab('artifacts')
    }

    setHighlightTaskId('')
    setHighlightObjectId(targetId)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = typeof document !== 'undefined'
          ? ((domId && document.getElementById(domId)) || document.querySelector(`[data-concerto-object-id="${targetId}"]`))
          : null
        focusAndReveal(el)
      })
    })
    setTimeout(() => {
      setHighlightObjectId((cur) => (cur === targetId ? '' : cur))
    }, 2400)
  }, [sessionId, changeTab])

  async function openFilePreview(filePath, taskId = '') {
    if (!filePath) return
    setFilePreview({ loading: true, error: '', relativePath: filePath, path: filePath, content: '', sizeBytes: 0, truncated: false })
    try {
      const res = await request('/files/preview', {
        method: 'POST',
        body: JSON.stringify({ sessionId, path: filePath, ...(taskId ? { taskId } : {}) }),
      })
      setFilePreview({
        loading: false,
        error: '',
        relativePath: res.relativePath || filePath,
        path: res.path || filePath,
        content: res.content ?? '',
        sizeBytes: res.sizeBytes ?? 0,
        truncated: Boolean(res.truncated),
      })
    } catch (err) {
      setFilePreview({
        loading: false,
        error: err?.message || '读取文件失败',
        relativePath: filePath,
        path: filePath,
        content: '',
        sizeBytes: 0,
        truncated: false,
      })
    }
  }

  async function openArtifactVersion(id, version, refTitle = '', label = '固定证据') {
    const requestedRef = refTitle || `${id}@v${version}`
    setPinnedPreview({ loading: true, error: '', object: null, requestedRef, label })
    try {
      const res = await fetchViewObjectVersion(sessionId, id, version)
      if (!res?.ok) throw new Error(res?.detail || '读取固定版本失败')
      setPinnedPreview({ loading: false, error: '', object: res, requestedRef, label })
    } catch (err) {
      setPinnedPreview({ loading: false, error: err?.message || String(err), object: null, requestedRef, label })
    }
  }

  async function handleTogglePin(obj, desiredPinned) {
    if (!obj?.type || !obj?.id || pinRequestRef.current) return
    const refStr = `${obj.type}:${obj.id}`
    const operation = { sessionId, refStr }
    pinRequestRef.current = operation
    setPinningRef(refStr)
    setPinFailure(null)
    const current = optimisticUserPins ?? (Array.isArray(snapshot?.userPinnedRefs) ? snapshot.userPinnedRefs : [])
    const shouldPin = desiredPinned ?? !current.includes(refStr)
    const nextLocal = shouldPin ? [...new Set([...current, refStr])] : current.filter((r) => r !== refStr)
    setOptimisticUserPins(nextLocal)
    try {
      // Absolute preferences make an explicit retry safe after a lost response.
      const res = await saveUserViewPreferences(sessionId, { pinnedRefs: nextLocal })
      if (pinRequestRef.current !== operation) return
      if (!res?.ok || !Array.isArray(res.userPinnedRefs)) throw new Error('未取得服务器保存结果')
      setOptimisticUserPins(res.userPinnedRefs)
      refresh()
    } catch (err) {
      if (pinRequestRef.current !== operation) return
      setOptimisticUserPins(null)
      setPinFailure({ object: obj, desiredPinned: shouldPin, message: `置顶保存未确认：${err.message}。已恢复最近同步的状态。` })
      refresh()
    } finally {
      if (pinRequestRef.current === operation) {
        pinRequestRef.current = null
        setPinningRef('')
      }
    }
  }

  function handleContainerScroll(e) {
    writeSessionViewState(sessionId, { scrollTop: e.currentTarget.scrollTop })
  }

  if (!info || !snapshot) {
    return h('section', {
      className: 'concerto-surface concerto-team-view',
      'data-concerto-team-view': 'true',
      'data-conversation-composer-overlay': '',
      'data-concerto-theme': effectiveTheme,
      style: hostTheme.cssVars,
      'aria-label': 'Concerto 团队主页',
    },
    h('div', { className: 'concerto-hero' },
      h('div', { className: 'concerto-hero-top' },
        h('strong', { style: { fontSize: 'var(--cc-fs-title)' } }, 'Concerto 团队视图'),
        openView && h('button', { type: 'button', className: 'concerto-btn', onClick: () => openView('chat') }, '返回对话')),
      h('p', { style: { ...styles.muted, margin: 0 } },
        error || '当前会话不是受管团队会话，未接管普通对话。请在 Concerto 侧栏设置或团队 Preset 中启动团队。')))
  }

  const canAct = info.roleKind === 'commander' && !busy && !error
  const planGate = snapshot.planGate
  const planBlocksDispatch = Boolean(planGate && planGate.status !== 'approved')
  const dispatchPaused = snapshot.paused === true
  const dispatchLimits = snapshot.dispatchLimits ?? {}
  async function command(path, input, onError = setActionError) {
    setBusy(true)
    setActionError('')
    const signature = JSON.stringify({ path, input, sessionId })
    if (lastCommand.current?.signature !== signature) {
      lastCommand.current = { signature, id: crypto.randomUUID() }
    }
    try {
      const body = await fetch('/concerto' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ ...input, sessionId, commandId: lastCommand.current.id }),
      }).then(async (res) => {
        const text = await res.text()
        const parsed = text === '' ? null : JSON.parse(text)
        if (!res.ok) throw new Error(parsed?.detail || String(res.status))
        return parsed
      })
      lastCommand.current = null
      // 服务端如实返回 agentWake 时才给回执：none / skipped_paused 保持安静（尊重暂停意图）
      showUiNotice(describeAgentWakeNotice(body?.agentWake))
      refresh()
      return true
    } catch (err) {
      onError(err.message)
      return false
    } finally {
      setBusy(false)
    }
  }

  function openRunLimits() {
    setRunLimitsError('')
    setRunLimitsOpen(true)
  }

  async function saveRunLimits(event) {
    event.preventDefault()
    setRunLimitsError('')
    const values = readDispatchLimitsForm(event.currentTarget)
    if (await command('/runs/dispatch-limits', { dispatchLimits: values }, setRunLimitsError)) setRunLimitsOpen(false)
  }

  const members = roster(snapshot)
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
  const executions = Array.isArray(snapshot.executions) ? snapshot.executions : []
  // 划选追问事件在鼠标/键盘事件里触发，这里把当轮名单挂到 ref，保证闭包读到最新任务与执行。
  selectionRosterRef.current = { tasks, members, executions }
  const events = Array.isArray(snapshot.events) ? snapshot.events : []
  const viewObjects = Array.isArray(snapshot.viewObjects) ? snapshot.viewObjects : []
  const requiredViews = Array.isArray(snapshot.requiredViews) ? snapshot.requiredViews : []
  const missingRequiredViews = Array.isArray(snapshot.missingRequiredViews) ? snapshot.missingRequiredViews : []
  const blockingMissing = missingRequiredViews.filter((m) => m.requiredForAcceptance)
  const suggestedMissing = missingRequiredViews.filter((m) => !m.requiredForAcceptance)
  const pending = pendingRequests(snapshot)
  const active = executions.filter((e) => ['running', 'waiting_input', 'waiting_approval', 'interrupting'].includes(e.state))
  const unknownExecs = executions.filter((e) => e.state === 'unknown' && !e.quarantined)
  const publicView = normalizePublicView(snapshot.publicView)
  const userPinnedRefs = optimisticUserPins ?? (Array.isArray(snapshot.userPinnedRefs) ? snapshot.userPinnedRefs : [])
  const userPinnedSet = new Set(userPinnedRefs)
  const stats = buildTaskProgressStats(tasks)
  const memberCapsList = Array.isArray(snapshot.metadata?.memberCapabilities) ? snapshot.metadata.memberCapabilities : []
  const capByMemberId = new Map(memberCapsList.map((c) => [c.memberId, c]))
  const unreadyCaps = memberCapsList.filter((c) => ['preset_unreloaded', 'preset_stale', 'preset_broken', 'connector_missing'].includes(c.verificationStatus))
  const attentionItems = synthesizeAttention(snapshot)
  const actionableCount = attentionItems.length + blockingMissing.length
  const taskAttentionCount = new Set(attentionItems.filter((item) => item.taskId).map((item) => item.taskId)).size
  const teamGoal = snapshot.metadata?.objective || snapshot.metadata?.goal || ''
  const briefing = parseCommanderBriefing(publicView.summary, stats, attentionItems, dispatchPaused)

  // Curated refs for Overview (user-pinned first, then Commander-recommended deduplicated)
  const userPinObjs = userPinnedRefs
    .map(parseRefString)
    .filter(Boolean)
    .map((ref) => ({ ref, resolved: resolveViewObjectRef(viewObjects, ref, { pinnedRefs: publicView.pinnedRefs }) }))
  const stageSections = Array.isArray(publicView.sections) ? publicView.sections : []
  const commanderRenderedKeys = new Set()
  for (const sec of stageSections) {
    for (const ref of sec.refs || []) {
      const k = `${ref.type}:${ref.id}`
      if (!userPinnedSet.has(k)) commanderRenderedKeys.add(k)
    }
  }
  for (const ref of publicView.pinnedRefs || []) {
    const k = `${ref.type}:${ref.id}`
    if (!userPinnedSet.has(k)) commanderRenderedKeys.add(k)
  }
  const overviewShownKeys = new Set([...userPinnedSet, ...commanderRenderedKeys])
  const unpinnedFallbackObjs = overviewShownKeys.size === 0 ? viewObjects.slice(0, 2) : []
  const hiddenArtifactsCount = Math.max(0, viewObjects.length - overviewShownKeys.size - unpinnedFallbackObjs.length)

  // Key tasks (<= 4) for Overview
  const prioritizedTasks = tasks.slice().sort((a, b) => taskPriorityRank(a) - taskPriorityRank(b))
  const keyTasks = prioritizedTasks.slice(0, 4)

  const kanbanMap = { pending: [], running: [], review: [], done: [] }
  for (const t of tasks) kanbanMap[bucketTaskColumn(t)].push(t)
  kanbanMap.running.sort((a, b) => Number(isTaskException(b)) - Number(isTaskException(a)))

  // Artifacts tab filters
  const filteredArtifacts = viewObjects.filter((o) => matchesArtifactFilters(o, artifactFilters))

  const drawerMember = drawerState.memberId
    ? members.find((m) => m.id === drawerState.memberId) || null
    : null
  const selectedTask = selectedTaskId
    ? tasks.find((task) => task.taskId === selectedTaskId) || null
    : null

  const renderCountTag = (count) => count > 0 ? h('span', { className: 'concerto-tag concerto-num' }, String(count)) : null

  function renderTaskDetailModule(task, isDialog = false) {
    const displayState = taskDisplayState(task)
    const meta = STATE_META[displayState] || STATE_META.pending
    const taskObjects = viewObjects.filter((o) => o.taskId === task.taskId)
    const taskReqViews = requiredViews.filter((v) => v.taskId === task.taskId)
    const taskEvents = events.filter((e) => e.taskId === task.taskId)
    const latestNote = task.blockedReason || task.progress?.at(-1)?.note || ''
    const execSettled = executions.some((e) => e.executionId === task.executionId && ['finished', 'stopped'].includes(e.state))
    const taskRequests = pending.filter((req) => req.taskId === task.taskId)
    const taskUnknownExecs = unknownExecs.filter((exec) => exec.taskId === task.taskId)
    const pendingTask = task.state === 'pending'
    const canUnblock = task.state === 'blocked' && !task.needsAdjudication && taskUnknownExecs.length === 0
    const previousInspector = inspectorStack.at(-1)
    const hasTerminal = Boolean(task.executionId || task.worktree || task.lastVerification || task.worktreeFallback)
    const detailTabs = [
      { id: 'overview', label: '概览与验收', dot: false, badge: 0 },
      { id: 'terminal', label: '终端与文件', dot: hasTerminal, badge: 0 },
      { id: 'review', label: '审查与动态', dot: Boolean(task.review || task.reviewPolicy?.requiresReview), badge: taskEvents.length },
    ]

    const renderTaskEvents = () => (taskEvents.length === 0
      ? h('div', { className: 'concerto-quiet' }, '暂无任务活动事件。')
      : h('ul', { className: 'concerto-task-event-list' },
        taskEvents.slice(-8).reverse().map((ev) => {
          let extra = ev.payload?.note ? ' · ' + ev.payload.note : ''
          if (ev.type === 'approval.requested') {
            const seqTxt = ev.payload?.sequenceIndex ? `第 ${ev.payload.sequenceIndex} 次` : ''
            const rawDiff = ev.payload?.diffFromPrevious
            const diffJoined = Array.isArray(rawDiff) ? rawDiff.join(' · ') : (rawDiff ? String(rawDiff) : '')
            const diffTxt = diffJoined ? `（${diffJoined}）` : ''
            const cmdTxt = ev.payload?.payload?.command || ev.payload?.command ? `: ${String(ev.payload?.payload?.command || ev.payload?.command).slice(0, 48)}` : ''
            extra = [seqTxt, diffTxt, cmdTxt].filter(Boolean).join(' ')
            if (extra) extra = ' · ' + extra
          } else if (ev.type === 'execution.dispatched' && ev.payload?.dispatchedBy?.kind) {
            extra = ` · 来源：${ev.payload.dispatchedBy.kind}${ev.payload.memberId ? ' → ' + ev.payload.memberId : ''}`
          }
          return h('li', { key: ev.eventId, className: 'concerto-task-event-item' },
            h('span', { className: 'concerto-num' }, new Date(ev.recordedAt).toLocaleTimeString()), ' · ',
            h('span', { className: 'concerto-pulse-lbl' }, EVENT_LABEL[ev.type] || ev.type), extra)
        })))

    const renderOverviewPanel = () => h('div', {
      className: 'concerto-task-inspector-body concerto-task-detail-panel',
      'data-concerto-task-detail-panel': 'overview',
    },
    task.dispatchBudget && h('div', { className: 'concerto-quiet concerto-task-budget' },
      `执行 ${task.dispatchBudget.attempts} / ${dispatchLimits.maxAttempts ?? '不限'} · 返工 ${task.dispatchBudget.reworks} / ${dispatchLimits.maxReworks ?? '不限'}`,
      task.dispatchBudget.blockedReason && info.roleKind === 'commander' && h('button', {
        type: 'button', className: 'concerto-link', disabled: !canAct, onClick: openRunLimits,
      }, '调整本次运行的上限')),
    h('div', { className: 'concerto-acc-box' },
      task.delegationSource?.externalClient?.name && h('div', {
        className: 'concerto-task-meta-line',
        'data-concerto-task-external-source': task.delegationSource.externalClient.id || 'true',
      }, h('strong', null, '外部发起：'), task.delegationSource.externalClient.name),
      task.workerChannel === 'mcp' && h('div', {
        className: 'concerto-task-meta-line',
        'data-concerto-task-claim-state': task.claimState || 'unknown',
      }, h('strong', null, 'MCP 工作端：'),
      task.claimState === 'claimed'
        ? `已由 ${task.claimedBy || task.memberId || '成员'} 领取${task.claimedAt ? `（${task.claimedAt}）` : ''}`
        : (task.claimState === 'awaiting_claim'
          ? '等待成员通过 /concerto/mcp 领取'
          : (task.claimState === 'blocked' ? '尚未建立可领取执行，请查看阻塞原因' : '尚未派发'))),
      task.worktree && h('div', {
        className: 'concerto-task-meta-line',
        'data-concerto-task-worktree': task.worktree.path || 'true',
      }, h('strong', null, '隔离 Worktree：'), h('code', null, task.worktree.path || '未记录')),
      task.objective && h('p', { className: 'concerto-task-objective' }, h('strong', null, '目标与边界：'), task.objective),
      Array.isArray(task.dependsOn) && task.dependsOn.length > 0 && h('div', { className: 'concerto-task-meta-line' },
        h('strong', null, '前置依赖：'), task.dependsOn.map((dep) => h('button', {
          key: dep,
          type: 'button',
          className: 'concerto-chip concerto-id',
          onClick: () => jumpToTask(dep),
        }, dep))),
      task.writeScope && h('div', { className: 'concerto-task-meta-line' },
        h('strong', null, '写入范围：'), h('code', null, task.writeScope)),
      Array.isArray(task.acceptance) && task.acceptance.length > 0 && h('div', null,
        h('strong', { className: 'concerto-group-label' }, '验收标准'),
        h('ul', { className: 'concerto-task-acceptance' }, task.acceptance.map((acc, i) => h('li', { key: i }, acc))),
      ),
      taskReqViews.length > 0 && h('div', { style: { marginTop: 8 } },
        h('div', { className: 'concerto-group-label', style: { marginBottom: 4 } }, '必需视图要求'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          taskReqViews.map((rv) => h('span', {
            key: `${rv.type}:${rv.id}`,
            className: 'concerto-req-view-pill',
            'data-missing': rv.missing && rv.requiredForAcceptance ? 'true' : undefined,
            'data-suggested': rv.missing && !rv.requiredForAcceptance ? 'true' : undefined,
          }, `${rv.type}:${rv.id} · ${rv.missing ? (rv.requiredForAcceptance ? '验收必需·缺失' : '建议·未提交') : '已就绪'}`))),
      ),
      task.blockedReason && h('div', {
        role: 'status',
        className: 'concerto-task-blocked-line',
        'data-concerto-task-blocked-reason': 'true',
      },
      h('span', null, '阻塞原因：' + task.blockedReason),
      (taskUnknownExecs.length > 0 || canUnblock) && h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        onClick: (event) => {
          event.currentTarget.closest('.concerto-task-module')
            ?.querySelector('.concerto-inspector-actions')
            ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        },
      }, '↑ 前往上方裁决 / 解除阻塞'))),
    h(SharedAcceptanceChecklist, {
      key: task.taskId,
      task, taskObjects,
      canWrite: info.roleKind === 'commander',
      disabled: !canAct,
      onSave: (input, onError) => command('/view-objects/acceptance-checklist', input, onError),
      onOpenVersion: openArtifactVersion,
    }),
    task.result && h('div', { className: 'concerto-task-result' },
      h('strong', { className: 'concerto-group-label' }, '结果摘要'),
      h('div', { style: { marginTop: 4 } },
        h(ReferenceText, {
          text: task.result.summary,
          viewObjects,
          tasks,
          pinnedRefs: publicView.pinnedRefs,
          context: { taskId: task.taskId, authorId: task.memberId },
          sessionId,
          onJumpTask: jumpToTask,
          onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
          onJumpObject: jumpToStageObject,
          onViewAllArtifacts: () => changeTab('artifacts'),
          isLight,
        }))),
    taskObjects.length > 0 && h('div', { className: 'concerto-task-artifacts', 'data-concerto-related-artifacts': 'true' },
      h('div', { className: 'concerto-group-label', style: { marginBottom: 6 } }, '关联产物（点击前往成果页签查看当前版本）'),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
        taskObjects.map((obj) => {
          const roleTag = obj.layer === 'review' || obj.roleKind === 'reviewer' ? '审查' : '任务'
          return h('button', {
            key: 'pill-' + obj.id,
            type: 'button',
            className: 'concerto-chip',
            'data-concerto-object-id': obj.id,
            'data-concerto-object-version': obj.version,
            title: `${obj.type}:${obj.id} · 作者 ${obj.authorId || '未知'}`,
            onClick: () => jumpToStageObject(obj),
          }, `[${roleTag}] ${obj.title || obj.id} · ${obj.authorId || ''} `, h('span', { className: 'concerto-id' }, `v${obj.version}`), ' ›')
        }))))

    const renderTerminalPanel = () => h('div', {
      className: 'concerto-task-inspector-body concerto-task-detail-panel',
      'data-concerto-task-detail-panel': 'terminal',
    },
    task.worktree && h(WorktreeActionBar, {
      sessionId,
      taskId: task.taskId,
      worktree: task.worktree,
      disabled: !canAct,
    }),
    !task.worktree && task.worktreeFallback && h('div', { className: 'concerto-quiet' },
      h('strong', null, '工作区模式：'),
      `共享目录顺序执行（未启用 Git Worktree 基线 · ${task.worktreeFallback.reason}）`),
    task.executionId && h(LiveExecutionTerminal, {
      sessionId,
      taskId: task.taskId,
      executionId: task.executionId,
      isRunning: ['running', 'waiting_input', 'waiting_approval'].includes(task.viewState || task.state),
    }),
    task.lastVerification && h('div', {
      className: 'concerto-acc-box',
      'data-concerto-verification-gate': task.lastVerification.ok ? 'passed' : 'failed',
      style: {
        marginBottom: 6,
        padding: '6px 8px',
        fontSize: 'var(--cc-fs-caption)',
        borderColor: task.lastVerification.ok ? 'var(--cc-state-done)' : 'var(--cc-state-blocked)',
      },
    },
    h('div', { style: { fontWeight: 'var(--cc-fw-strong)', color: task.lastVerification.ok ? 'var(--cc-state-done)' : 'var(--cc-state-blocked)' } },
      task.lastVerification.ok
        ? `✅ 自动验证门禁通过（exit 0 · ${task.lastVerification.durationMs ?? 0}ms）`
        : `❌ 自动验证门禁未通过（exit ${task.lastVerification.exitCode ?? '?'} · ${task.lastVerification.durationMs ?? 0}ms）`),
    h('div', { style: { color: 'var(--cc-text-secondary)', marginTop: 2 } },
      '命令：', h('code', null, task.lastVerification.command)),
    task.lastVerification.output && h('details', { style: { marginTop: 4 } },
      h('summary', { style: { cursor: 'pointer', color: 'var(--cc-text-muted)' } }, '查看验证日志输出'),
      h('pre', { style: { margin: '4px 0 0', padding: 6, maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'var(--cc-card-nested-bg)', borderRadius: 'var(--cc-radius-ctrl)' } },
        task.lastVerification.output))),
    !hasTerminal && h('div', { className: 'concerto-empty-guide' }, '尚未产生终端或 Worktree 记录：任务派发后会在这里出现实时终端与验证门禁。'))

    const renderReviewPanel = () => h('div', {
      className: 'concerto-task-inspector-body concerto-task-detail-panel',
      'data-concerto-task-detail-panel': 'review',
    },
    task.review && h('div', { className: 'concerto-task-review-verdict' },
      h('p', null,
        h('strong', null, '审查结论：'),
        label(task.review.verdict),
        task.review.reviewId ? ` (${task.review.reviewId})` : '',
        task.review.actor?.id ? ` · 审查者 ${task.review.actor.id}` : '',
        task.review.reason ? ' · ' + task.review.reason : ''),
      Array.isArray(task.review.pinnedObjectVersions) && task.review.pinnedObjectVersions.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6, alignItems: 'center' } },
        h('span', { className: 'concerto-group-label' }, '固定证据版本：'),
        task.review.pinnedObjectVersions.map((pv) => h('button', {
          key: `pin-${pv.id}-v${pv.version}`,
          type: 'button',
          className: 'concerto-chip',
          'data-concerto-pinned-evidence': `${pv.id}@v${pv.version}`,
          title: `查看审查时刻固定的 ${pv.type}:${pv.id} v${pv.version}`,
          onClick: () => openArtifactVersion(pv.id, pv.version, `${pv.type}:${pv.id}@v${pv.version}`),
        }, `${pv.title || pv.id} `, h('span', { className: 'concerto-id' }, `v${pv.version} (固定)`), h(UiIcon, { name: 'expand' }))))),
    h(TaskReviewFeedback, {
      key: `${task.taskId}:${task.result?.resultId ?? task.executionId ?? ''}`,
      task, taskObjects, executions,
      canWrite: info.roleKind === 'commander',
      disabled: !canAct,
      onSave: (input, onError) => command('/tasks/review-feedback', input, onError),
      onOpenVersion: openArtifactVersion,
    }),
    h('div', { className: 'concerto-acc-box concerto-task-events' },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
        h('strong', { style: { fontSize: 'var(--cc-fs-meta)' } }, '最近活动 · ' + taskEvents.length),
        task.memberId && h('button', {
          type: 'button',
          className: 'concerto-link',
          onClick: () => openMemberDrawer(task.memberId, 'messages'),
        }, '查看 ' + task.memberId + ' 详情 ›')),
      renderTaskEvents()))

    return h('article', {
      key: task.taskId,
      ref: (el) => {
        if (el) taskRefs.current.set(task.taskId, el)
        else taskRefs.current.delete(task.taskId)
      },
      className: 'concerto-task-module' + (highlightTaskId === task.taskId ? ' concerto-task-highlight' : ''),
      'data-concerto-task-id': task.taskId,
      'data-concerto-task-detail-tab': detailTab,
      tabIndex: -1,
    },
    h('div', { className: 'concerto-task-summary' },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 240px' } },
        previousInspector && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          'aria-label': `返回 ${previousInspector.id}`,
          onClick: goInspectorBack,
        }, `← ${previousInspector.id}`),
        h('h3', null, task.title),
        h(StateChip, { status: displayState, text: meta.label }),
        task.memberId && h('button', {
          type: 'button',
          className: 'concerto-chip',
          onClick: () => openMemberDrawer(task.memberId, 'tasks'),
        }, task.memberId),
        (() => {
          const latestSteer = Array.isArray(task.steers) && task.steers.length > 0 ? task.steers[task.steers.length - 1] : null
          const chip = describeSteerStatus(latestSteer)
          if (!chip) return null
          return h('span', {
            className: 'concerto-steer-chip',
            'data-state': chip.state,
            'data-concerto-steer-chip': latestSteer?.steerId || '',
            title: latestSteer?.text || '用户中途插话',
          }, chip.label)
        })(),
        h('span', { className: 'concerto-id', style: { color: 'var(--dsw-alias-label-tertiary)' } },
          task.taskId + ' · 第 ' + task.attempt + ' 次' + (latestNote ? ' · ' + latestNote.slice(0, 60) : ''))),
      h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        'data-concerto-quick-ask-trigger': 'task-detail',
        title: '针对该任务插话：默认直达执行中成员',
        onClick: (event) => {
          event.stopPropagation()
          openTaskQuickAsk(task, { sourceLabel: '任务详情' })
        },
      }, '💬 插话'),
      h('button', {
        type: 'button',
        autoFocus: isDialog,
        className: 'concerto-btn concerto-btn--ghost concerto-btn--icon',
        'aria-label': `关闭任务详情：${task.title}`,
        title: '关闭任务详情',
        onClick: closeTaskInspector,
      }, h(UiIcon, { name: 'close' }))),

    (taskRequests.length > 0 || taskUnknownExecs.length > 0 || pendingTask || canUnblock || (task.state === 'review' && task.result)) && h('section', {
      className: 'concerto-inspector-actions',
      'aria-label': '任务操作',
    },
    taskRequests.map((req) => h(RequestCard, {
      key: req.requestId,
      item: req,
      bare: true,
      disabled: !canAct,
      onAnswer: (it, ans) => command('/requests/respond', { requestId: it.requestId, answer: ans }),
    })),
    taskUnknownExecs.map((exec) => h(AdjudicationCard, {
      key: exec.executionId,
      execution: exec,
      bare: true,
      disabled: !canAct,
      onSubmit: (input) => command('/executions/adjudicate', input),
    })),
    canUnblock && h(UnblockTaskForm, {
      key: task.taskId,
      task,
      disabled: !canAct,
      onSubmit: (input) => command('/tasks/unblock', input),
    }),
    (canUnblock || (pendingTask && (task.attempt > 0 || task.review?.verdict === 'fail' || task.lastVerification?.ok === false))) && (() => {
      const altWorkers = members.filter((m) => m.roleKind === 'worker' && m.id !== task.memberId)
      if (altWorkers.length === 0) return null
      return h('div', {
        className: 'concerto-failover-bar',
        'data-concerto-failover': task.taskId,
      },
      h('span', { className: 'concerto-quiet' }, '🔄 换人接力修复（自动携带报错日志与 Diff）：'),
      altWorkers.map((alt) => h('button', {
        key: alt.id,
        type: 'button',
        className: 'concerto-btn',
        disabled: !canAct,
        onClick: () => command('/tasks/failover', { taskId: task.taskId, memberId: alt.id }),
      }, `转派给 ${alt.id}`)))
    })(),
    pendingTask && task.worktreeWarning && h('section', {
      className: 'concerto-acc-box',
      role: 'status',
      'aria-label': '工作区未提交变更提示',
      style: { width: '100%', fontSize: 'var(--cc-fs-caption)', borderColor: 'var(--cc-state-attention)' },
    },
    h('div', { style: { fontWeight: 'var(--cc-fw-strong)', color: 'var(--cc-state-attention)', marginBottom: 4 } },
      `源 Git 工作区存在未提交/未跟踪变更（已暂存 ${task.worktreeWarning.stagedCount ?? 0} · 已修改 ${task.worktreeWarning.unstagedCount ?? 0} · 未跟踪 ${task.worktreeWarning.untrackedCount ?? 0}）`),
    h('div', { style: { color: 'var(--cc-text-secondary)', marginBottom: 6, overflowWrap: 'anywhere' } },
      task.worktreeWarning.detail),
    Array.isArray(task.worktreeWarning.dirtyFiles) && task.worktreeWarning.dirtyFiles.length > 0 && h('div', { style: { color: 'var(--cc-text-muted)', marginBottom: 6, overflowWrap: 'anywhere' } },
      '涉及文件：',
      h('code', null, task.worktreeWarning.dirtyFiles.slice(0, 6).map((f) => f.path).join('、') +
        ((task.worktreeWarning.totalDirtyCount || 0) > 6 ? ` 等 ${task.worktreeWarning.totalDirtyCount} 项` : ''))),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
      h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--primary',
        disabled: !canAct || dispatchPaused || planBlocksDispatch || Boolean(task.dispatchBudget?.blockedReason) || unknownExecs.length > 0,
        onClick: () => command('/tasks/dispatch', { taskId: task.taskId, worktreeMode: 'isolated_clean', callerKind: 'ui' }),
      }, '按干净 Worktree 派发（不复制未提交文件）'),
      h('button', {
        type: 'button',
        className: 'concerto-btn',
        disabled: !canAct || dispatchPaused || planBlocksDispatch || Boolean(task.dispatchBudget?.blockedReason) || active.length > 0 || unknownExecs.length > 0,
        onClick: () => command('/tasks/dispatch', { taskId: task.taskId, worktreeMode: 'shared', callerKind: 'ui' }),
      }, '改用共享目录顺序派发'))),
    pendingTask && h('button', {
      type: 'button',
      className: 'concerto-btn',
      disabled: !canAct || taskUnknownExecs.length > 0,
      onClick: () => command('/tasks/cancel', { taskId: task.taskId }),
    }, '取消待派任务'),
    pendingTask && h('button', {
      type: 'button',
      className: 'concerto-btn concerto-btn--primary',
      disabled: !canAct || dispatchPaused || planBlocksDispatch || Boolean(task.dispatchBudget?.blockedReason) || unknownExecs.length > 0,
      onClick: () => command('/tasks/dispatch', { taskId: task.taskId, callerKind: 'ui' }),
    }, '派发任务'),
    task.state === 'review' && task.result && !task.reviewPolicy?.requiresReview && h('p', {
      className: 'concerto-field-hint',
      style: { margin: '0 0 6px' },
    }, '普通任务由指挥者自动核验闭环，无需手动操作（你也可在此直接人工确认）：'),
    task.state === 'review' && task.result && h(ReviewCard, {
      task,
      bare: true,
      disabled: !canAct || !execSettled,
      onReview: (tk, verdict, reason) => command('/tasks/review', {
        taskId: tk.taskId,
        executionId: tk.executionId,
        resultId: tk.result.resultId,
        verdict,
        reason,
        evidenceRefs: tk.result.artifactRefs ?? [],
      }),
    })),

    h('div', {
      className: 'concerto-task-detail-tabs',
      role: 'tablist',
      'aria-label': '任务详情分区',
      'data-concerto-task-detail-tabs': 'true',
    },
    detailTabs.map((tab) => h('button', {
      key: tab.id,
      type: 'button',
      role: 'tab',
      className: 'concerto-task-detail-tab',
      'aria-selected': detailTab === tab.id,
      'data-concerto-task-detail-tab': tab.id,
      onClick: () => setDetailTab(tab.id),
    }, tab.label,
    tab.dot && h('span', { className: 'concerto-task-detail-dot', 'aria-hidden': 'true' }),
    tab.badge > 0 && h('span', { className: 'concerto-tag concerto-num concerto-task-detail-count' }, tab.badge)))),

    detailTab === 'overview' && renderOverviewPanel(),
    detailTab === 'terminal' && renderTerminalPanel(),
    detailTab === 'review' && renderReviewPanel(),
    )
  }

  function renderHeroStatus() {
    const connection = error ? '连接中断' : '实时同步'
    return h('span', {
      className: 'concerto-live-dot',
      'data-offline': error ? 'true' : undefined,
      role: 'status',
      title: '最后同步：' + new Date(snapshot.serverTime).toLocaleString(),
    }, connection, dispatchPaused && ' · 派发已暂停')
  }

  function renderPlanConfirmation() {
    if (!planGate?.planRef || snapshot.goalCompletion) return null
    const { planRef, proposalId, status, commanderWake, resume } = planGate
    const label = `${planRef.title} v${planRef.version}`
    const resumeStatus = resume?.status || ''
    const resumeMessage = resumeStatus === 'started' ? '已确认开工，已自动续接指挥官'
      : resumeStatus === 'runtime' ? '已确认开工，Runtime 已自动继续派发'
        : resumeStatus === 'starting' ? '已确认开工，正在自动续接…'
          : resumeStatus === 'deferred' ? `已确认开工，自动续接暂缓：${resume?.detail || '指挥官当前忙碌'}`
            : resumeStatus === 'blocked' ? `已确认开工，自动续接受阻：${resume?.detail || resume?.reason || '请重试'}`
              : null
    const message = status === 'pending' ? '等待确认开工'
      : status === 'stale' ? '计划已更新，等待指挥者提交新版本'
        : resumeMessage || (commanderWake === 'accepted' ? '已确认开工，续接消息已提交'
          : commanderWake === 'deferred' ? '已确认开工，等待指挥官空闲后自动继续'
            : commanderWake === 'manual' ? '已确认开工，请在对话中手动继续' : '已确认开工')
    const canRetry = status === 'approved' && ['deferred', 'blocked'].includes(resumeStatus)
    return h('section', {
      className: 'concerto-feedback concerto-plan-confirmation',
      'data-state': status,
      'data-concerto-plan-resume': resumeStatus || 'none',
      'aria-label': '开工计划',
    },
      h('span', { role: 'status' }, h('strong', null, label), ' · ', message),
      h('div', { className: 'concerto-plan-actions' },
        h('button', {
          type: 'button',
          className: 'concerto-btn',
          onClick: () => openArtifactVersion(planRef.id, planRef.version, label, '开工计划'),
        }, `查看计划 v${planRef.version}`),
        status === 'pending' && info.roleKind === 'commander' && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--primary',
          disabled: !canAct,
          onClick: () => command('/runs/approve-plan', { proposalId }),
        }, `确认开工 v${planRef.version}`),
        canRetry && info.roleKind === 'commander' && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--primary',
          disabled: !canAct,
          onClick: () => command('/runs/approve-plan', { proposalId }),
        }, '重试续接'),
        status === 'approved' && openView && h('button', {
          type: 'button',
          className: 'concerto-btn',
          onClick: () => openView('chat'),
        }, ['started', 'runtime'].includes(resumeStatus) ? '查看指挥者对话' : '回到对话继续')))
  }

  function renderHeroActionsMenu() {
    return h('details', { className: 'concerto-hero-actions-menu' },
      h('summary', { className: 'concerto-btn concerto-btn--ghost concerto-btn--icon', 'aria-label': '更多团队操作', title: '更多团队操作' }, '⋯'),
      h('div', { className: 'concerto-hero-menu-list' },
        h('span', { className: 'concerto-tag concerto-id', title: '计划修订版本' }, `plan v${snapshot.planRevision}`),
        info.roleKind === 'commander' && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          disabled: !canAct,
          onClick: (event) => {
            const menu = event.currentTarget.closest('details')
            menu.open = false
            menu.querySelector('summary').focus()
            command('/runs/halt', { paused: !dispatchPaused })
          },
        }, dispatchPaused ? '恢复派发' : '暂停派发'),
        info.roleKind === 'commander' && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          disabled: !canAct,
          onClick: (event) => {
            const menu = event.currentTarget.closest('details')
            menu.open = false
            menu.querySelector('summary').focus()
            openRunLimits()
          },
        }, '派发次数限制'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            setPaletteOpen(true)
          },
        }, '⌘K 命令面板'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            toggleSoundNotify()
          },
        }, notifyPrefs.sound ? '🔔 乐团提示音：开' : '🔕 乐团提示音：关'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            toggleDesktopNotify()
          },
        }, notifyPrefs.desktop ? '🖥 桌面通知：开' : '🖥 桌面通知：关'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            setApprovalRulesOpen(true)
          },
        }, `🛡️ 审批策略${snapshot.approvalRules?.autoApproveReadonly || snapshot.approvalRules?.commandWhitelist?.length ? ' · 已启用' : ''}`),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            setMemoryOpen(true)
          },
        }, `🧠 团队记忆${snapshot.memoryCount > 0 ? ` (${snapshot.memoryCount})` : ''}`),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            openCloseoutReport()
          },
        }, '📋 导出交付复盘单'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            refresh()
          },
        }, h(UiIcon, { name: 'refresh' }), '刷新快照'),
        openView && h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          onClick: (event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            openView('chat')
          },
        }, '查看对话')))
  }

  function renderPrimaryTabs(className = '') {
    return h('div', { className: `concerto-tabbar ${className}`.trim() },
      h(TabList, { id: tabsId, label: '团队工作区导航', value: activeTab, onChange: changeTab, tabs: [
        { value: 'overview', label: '概览' },
        { value: 'tasks', label: '任务', count: tasks.length, attentionCount: taskAttentionCount },
        { value: 'artifacts', label: '成果', count: viewObjects.length },
      ] }))
  }

  function renderAttentionControl() {
    if (actionableCount === 0) {
      return h('span', {
        className: 'concerto-quiet',
        'data-has-pending': 'false',
        'data-concerto-pending-badge': 'true',
      }, h(UiIcon, { name: 'check' }), ' 无待处理')
    }
    return h(AttentionPopover, {
      open: attentionOpen && actionableCount > 0,
      onClose: closeAttention,
      count: actionableCount,
      trigger: h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--attn concerto-num',
        'data-has-pending': 'true',
        'data-concerto-pending-badge': 'true',
        onClick: () => setAttentionOpen((open) => !open),
      }, `待处理 ${actionableCount}`, h('span', { className: 'concerto-pending-unit' }, '项')),
    }, h(AttentionContent, {
      attentionItems,
      blockingMissing,
      pending,
      unknownExecs,
      tasks,
      executions,
      canAct,
      command,
      jumpToTask,
      openMemberDrawer,
    }))
  }

  function renderBentoGroup(items, keyPrefix) {
    const preserveSize = []
    const sizes = items.map((item, idx) => {
      const obj = item.cardProps.object
      const renderer = item.cardProps.rendererOverride || obj?.renderer || DEFAULT_RENDERER[obj?.type]
      const graph = renderer === 'markmap' || renderer === 'svg'
      const preferred = obj && graph ? preferredRendererSize(obj, renderer, { fontSize: hostTheme.fontSize }) : ''
      preserveSize[idx] = Boolean(preferred)
      return preferred || (graph ? 'l' : item.effSize)
    })
    const spans = balanceBentoSpans(sizes, preserveSize)
    return h('div', { className: 'concerto-bento-grid' },
      items.map((item, idx) =>
        h('div', {
          key: keyPrefix + ':' + item.key,
          className: 'concerto-bento-item',
          'data-size': sizes[idx],
          style: { '--cc-span': String(spans[idx]) },
        }, h(StructuredObjectCard, {
          ...item.cardProps,
          sizeHint: sizes[idx],
          onJumpMap: jumpToExecutionMap,
          pinBusy: Boolean(pinningRef),
          isApprovedPlan: Boolean(planGate?.planRef?.id && item.cardProps.object?.id === planGate.planRef.id && planGate.status === 'approved'),
          goalCompleted: snapshot.goalCompletion?.state === 'completed',
        }))))
  }

  return h('section', {
    ref: containerRef,
    onScroll: handleContainerScroll,
    onPointerDown: (event) => {
      if (event.target.closest('.concerto-hero-actions-menu')) return
      event.currentTarget.querySelectorAll('.concerto-hero-actions-menu[open]').forEach((menu) => menu.removeAttribute('open'))
    },
    className: 'concerto-surface concerto-team-view',
    'data-concerto-team-view': 'true',
    'data-concerto-embedded': embedded ? 'true' : undefined,
    'data-conversation-composer-overlay': '',
    'data-concerto-theme': effectiveTheme,
    style: hostTheme.cssVars,
    'aria-label': 'Concerto 团队主页',
  },

  // ① 极薄单行固定顶栏（不随滚动塌缩跳变，绝不遮挡中间内容）
  h('header', { className: 'concerto-hero concerto-hero--slim', 'data-concerto-section': 'header', 'data-compact': 'true' },
    h('div', { className: 'concerto-hero-compact' },
      h('div', { className: 'concerto-hero-compact-title' },
        h('strong', { title: info.teamName }, info.teamName),
        renderHeroStatus()),
      h('div', { className: 'concerto-hero-compact-actions' },
        renderPrimaryTabs('concerto-compact-tabbar'),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--ghost',
          'data-concerto-quick-ask-trigger': 'global',
          title: '向指挥者插话（按 / 快速呼出）',
          onClick: () => openQuickAsk({}),
        }, '💬 插话'),
        renderAttentionControl(),
        renderHeroActionsMenu(),
        h('div', { className: 'concerto-compact-roster', 'data-concerto-compact-roster': 'true', 'data-concerto-section': activeTab === 'overview' ? undefined : 'roster', 'aria-label': '顶栏快捷成员' },
          members.map((member) => h('button', {
            key: member.id,
            type: 'button',
            className: 'concerto-compact-member',
            'aria-label': `查看成员 ${member.id}`,
            'aria-pressed': drawerState.memberId === member.id,
            title: member.id,
            onClick: () => openMemberDrawer(member.id, 'messages'),
          }, h(MemberGlyph, { member, state: memberState(snapshot, member), size: 24 }))))))),

  // 正常文档流顶部横幅区（随页面自然滚动，不吸顶挡视野）
  h('div', { className: 'concerto-flow-top' },
    uiNotice && h('p', {
    className: 'concerto-ui-notice',
    role: 'status',
    'data-concerto-ui-notice': 'true',
  }, uiNotice),
  actionError && h('p', { role: 'alert', className: 'concerto-field-error' }, actionError),
    renderPlanConfirmation(),
    snapshot?.goalCompletion && h(CloseoutReportBar, {
      sessionId,
      goalCompletion: snapshot.goalCompletion,
      onPreview: openCloseoutReport,
    }),
    pinningRef && h('p', { role: 'status', className: 'concerto-quiet' }, '正在保存置顶…'),
    pinFailure && h('div', { role: 'alert', className: 'concerto-feedback' },
      h('span', null, pinFailure.message),
      h('button', { type: 'button', className: 'concerto-btn', onClick: () => handleTogglePin(pinFailure.object, pinFailure.desiredPinned) }, '重试保存')),
    h(CommanderLiveBar, {
      sessionId,
      commanderStatus: snapshot?.commanderStatus || null,
      activeCount: active.length,
      planGate,
      goalCompletion: snapshot?.goalCompletion || null,
    }),
    activeTab !== 'artifacts' && h(LiveNowRunningPanel, {
      sessionId,
      activeExecutions: active,
      tasks,
      members,
      pending,
      canAct,
      onJumpTask: (tid) => jumpToTask(tid),
      onApprove: (reqItem, decision) => command('/requests/respond', { requestId: reqItem.requestId, answer: { decision } }),
      onAnswer: (reqItem, answer) => command('/requests/respond', { requestId: reqItem.requestId, answer }),
      onCancel: (exec) => command('/tasks/cancel', { taskId: exec.taskId, executionId: exec.executionId }),
      onQuickAsk: (payload) => openQuickAsk(payload),
    })),

  // ② 概览页签
  activeTab === 'overview' && h('div', { ...tabPanelProps(tabsId, 'overview'), className: 'concerto-tab-content', 'data-concerto-tabpanel': 'overview' },
    h('section', { className: 'concerto-overview-stage-card', 'aria-label': '团队目标与实时舞台' },
      teamGoal && h('p', { className: 'concerto-hero-goal', title: teamGoal }, teamGoal),
      stats.total > 0 && h('div', { className: 'concerto-hero-status' },
        h('div', { className: 'concerto-progress-wrap' },
          h('div', { className: 'concerto-progress-bar', role: 'progressbar', 'aria-label': '团队任务总体进度', 'aria-valuemin': 0, 'aria-valuemax': stats.total, 'aria-valuenow': stats.done, 'aria-valuetext': `已完成 ${stats.done} / ${stats.total} 项` },
            stats.donePct > 0 && h('div', { className: 'concerto-seg-done', style: { width: stats.donePct + '%' } }),
            stats.reviewPct > 0 && h('div', { className: 'concerto-seg-review', style: { width: stats.reviewPct + '%' } }),
            stats.runPct > 0 && h('div', { className: 'concerto-seg-run', style: { width: stats.runPct + '%' } }),
            stats.blockPct > 0 && h('div', { className: 'concerto-seg-block', style: { width: stats.blockPct + '%' } })),
          h('span', { className: 'concerto-progress-label concerto-num' },
            '已完成 ',
            h('span', { className: 'concerto-kpi-accent' }, `${stats.done}/${stats.total}`))),
        h('ul', { className: 'concerto-hero-legend', 'aria-label': '任务状态图例' },
          [
            ['done', '完成', stats.done],
            ['running', '进行中', stats.run],
            ['review', '待验收', stats.review],
            ['blocked', '阻塞', stats.block],
            ['pending', '待派发', stats.pending],
          ].filter(([, , count]) => count > 0).map(([status, text, count]) => h('li', {
            key: status,
            className: 'concerto-legend-item',
            'data-status': status,
          }, text, ' ', h('b', null, String(count)))))),
      h(LiveOrchestraStage, {
        members,
        snapshot,
        tasks,
        pending,
        compact: true,
        capByMemberId,
        selectedMemberId: drawerState.memberId,
        deriveMemberActivity,
        onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
        onDropTask: canAct ? (taskId, memberId) => {
          setDraggingTaskId('')
          command('/tasks/dispatch', { taskId, memberId, callerKind: 'ui' })
        } : null,
      })),
    // 执行地图：概览内原地可检查、可审批、可插话，不需要切到 tasks 页签。
    tasks.length > 0 && (() => {
      const mapSelectedTask = mapSelectedTaskId ? tasks.find((task) => task.taskId === mapSelectedTaskId) : null
      return h('div', {
        className: 'concerto-map-workspace',
        'data-has-inspector': mapSelectedTask && inlineInspector ? 'true' : undefined,
      },
      h(ExecutionMap, {
        sessionId,
        snapshot,
        selectedTaskId: mapSelectedTaskId,
        inlineInspector,
        canAct,
        viewObjects,
        onSelectTask: (taskId) => setMapSelectedTaskId((prev) => (prev === taskId ? '' : taskId)),
        onOpenDetail: (taskId) => { setMapSelectedTaskId(taskId); setDetailTab('overview') },
        onOpenArtifact: (object) => jumpToStageObject(object),
        onQuickAskTask: (task) => openTaskQuickAsk(task, { sourceLabel: '执行地图', activeExecution: task.activeExecution }),
        onQuickAskGlobal: () => openQuickAsk({}),
        onApprove: (reqItem, decision) => command('/requests/respond', { requestId: reqItem.requestId, answer: { decision } }),
        onFailover: (node) => setMapSelectedTaskId(node.id),
      }),
      mapSelectedTask && inlineInspector && h('aside', {
        className: 'concerto-task-inspector concerto-task-inspector--inline',
        'aria-label': `任务详情：${mapSelectedTask.title}`,
        'data-concerto-section': 'execution-map-detail',
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            setMapSelectedTaskId('')
          }
        },
      }, renderTaskDetailModule(mapSelectedTask)),
      mapSelectedTask && !inlineInspector && h(TaskInspectorDialog, {
        key: `map-${mapSelectedTask.taskId}`,
        title: mapSelectedTask.title,
        onClose: closeTaskInspector,
      }, renderTaskDetailModule(mapSelectedTask, true)))
    })(),
    h(LivePulseFeed, {
      events: snapshot.events ?? snapshot.recentEvents ?? [],
      onJumpTask: (tid) => jumpToTask(tid),
      onFocusMapTask: (tid) => { setMapSelectedTaskId(tid); setDetailTab('overview') },
    }),
    (() => {
      const wtTasks = tasks.filter((t) => t.worktree?.path)
      if (wtTasks.length < 2 && !(snapshot?.goalCompletion && wtTasks.length >= 1)) return null
      return h(WorktreeCloseoutPanel, {
        sessionId,
        worktreeCount: wtTasks.length,
        disabled: !canAct,
        onMerged: () => refresh(),
        onRequestResolve: canAct ? async (mergeRes, inspect) => {
          const text = mergeRes.failedTaskId
            ? `批量合并 Worktree 在 ${mergeRes.failedTaskId} 遇到 Git 冲突（${mergeRes.results?.at(-1)?.detail || 'conflict'}）。请派发一位具备编码能力的成员解决该分支冲突并验证通过。`
            : `批量合并 Worktree 后验证门禁未通过（命令：${mergeRes.verification?.command || inspect?.verificationCommand || ''}，exit ${mergeRes.verification?.exitCode}）。报错日志片段：\n${String(mergeRes.verification?.output || '').slice(-1000)}\n请派发成员定位并修复后重跑验证。`
          await request('/runs/suggest', { method: 'POST', body: JSON.stringify({ sessionId, taskId: mergeRes.failedTaskId || null, text }) })
          refresh()
        } : null,
      })
    })(),
    stats.total > 0 && unreadyCaps.length > 0 && h('div', { className: 'concerto-attn-card', 'data-concerto-capability-warning': 'true' },
      h('strong', null, `成员执行能力尚未就绪（${unreadyCaps.length}）`),
      h('div', { style: { fontSize: 'var(--cc-fs-meta)', color: 'var(--cc-text-secondary)' } },
        unreadyCaps.map((c) => `${c.memberId}: ${formatCapabilitySummary(c).summary}`).join('；') + '（请前往设置 → Concerto 生成并重载团队）')),
    stats.total === 0 && !planGate?.planRef && h('section', { 'aria-label': '新团队引导', 'data-concerto-section': 'briefing' },
      h('div', { className: 'concerto-empty-guide' },
        h('div', { className: 'concerto-section-title' }, h('h2', null, '从第一个团队目标开始')),
        h('p', null, info.goal || '告诉指挥者你要完成什么，团队会拆解任务、同步进展并提交结构化成果。'),
        h('p', { className: 'concerto-empty-guide-readiness' },
          `${members.length} 名成员 · ${unreadyCaps.length === 0 ? '执行能力已就绪' : `${unreadyCaps.length} 名成员能力尚未就绪`}`),
        h('div', { className: 'concerto-empty-guide-examples', 'aria-label': '目标示例' },
          ['拆解一次版本升级并验证结果', '协调成员完成接口契约与测试', '汇总风险、证据和下一步计划'].map((example) => h('span', { key: example, className: 'concerto-chip' }, example))),
        h('button', {
          type: 'button',
          className: 'concerto-btn concerto-btn--primary',
          'data-concerto-quick-ask-trigger': 'empty-guide',
          onClick: () => openQuickAsk({}),
        }, '💬 向指挥者下达目标'))),
    stats.total > 0 && h('section', { 'aria-label': '指挥者简报', 'data-concerto-section': 'briefing' },
      h('div', { className: 'concerto-section-head' },
        h('div', { className: 'concerto-section-title' },
          h('h2', null, '指挥者简报'),
          publicView.updatedBy && h('span', { className: 'concerto-tag' }, '由 ' + publicView.updatedBy + ' 维护'))),
      h('div', { className: 'concerto-briefing-grid', 'data-has-issues': actionableCount > 0 ? 'true' : 'false' },
        h('div', { className: 'concerto-briefing-cell' },
          h('div', { className: 'concerto-group-label' },
            '当前进展',
            actionableCount === 0 && h('span', { className: 'concerto-state-chip concerto-state-done' }, h(UiIcon, { name: 'check', size: 12 }), '无阻塞')),
          h(InlineTextWithRefs, { text: briefing.progress, onJumpObject: jumpToStageObject, viewObjects, onViewAllArtifacts: () => changeTab('artifacts') })),
        actionableCount > 0 && h('div', { className: 'concerto-briefing-cell', 'data-tone': 'attention' },
          h('div', { className: 'concerto-group-label' }, '关键问题'),
          h(InlineTextWithRefs, { text: briefing.issues, onJumpObject: jumpToStageObject, viewObjects, onViewAllArtifacts: () => changeTab('artifacts') })),
        h('div', { className: 'concerto-briefing-cell' },
          h('div', { className: 'concerto-group-label' }, '下一步'),
          h(InlineTextWithRefs, { text: briefing.nextStep, onJumpObject: jumpToStageObject, viewObjects, onViewAllArtifacts: () => changeTab('artifacts') }))),
      briefing.extraText && h('details', {
        className: 'concerto-briefing-extra',
        'data-concerto-briefing-extra': 'true',
        open: briefing.extraText.length <= 280 && /\b(?:table|checklist|mindmap|diagram|board|html):[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}/.test(briefing.extraText) ? true : undefined,
      },
        h('summary', null, '展开详细简报'),
        h('div', { className: 'concerto-briefing-extra-body' },
          h(ReferenceText, {
            text: briefing.extraText,
            viewObjects,
            tasks,
            pinnedRefs: publicView.pinnedRefs,
            skipPinnedIds: overviewShownKeys,
            sessionId,
            onJumpTask: jumpToTask,
            onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
            onJumpObject: jumpToStageObject,
            onViewAllArtifacts: () => changeTab('artifacts'),
            isLight,
          })))),

    stats.total > 0 && h('section', { 'aria-label': '重点任务', 'data-concerto-section': 'key-tasks' },
      h('div', { className: 'concerto-section-head' },
        h('div', { className: 'concerto-section-title' },
          h('h2', null, '重点任务'),
          renderCountTag(tasks.length)),
        tasks.length > 0 && h('button', {
          type: 'button',
          className: 'concerto-link',
          onClick: () => changeTab('tasks'),
        }, '查看全部任务 →')),
      keyTasks.length === 0
        ? h(EmptyState, { icon: '🧭', text: '暂无任务，点「💬 插话」即可向指挥者下达目标。' })
        : h('div', { className: 'concerto-key-tasks' },
            keyTasks.map((tk) => {
              const displayState = taskDisplayState(tk)
              const meta = STATE_META[displayState] || STATE_META.pending
              return h('div', {
                key: tk.taskId,
                role: 'button',
                tabIndex: 0,
                className: 'concerto-key-task-row',
                'data-concerto-key-task': tk.taskId,
                onClick: () => jumpToTask(tk.taskId),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    jumpToTask(tk.taskId)
                  }
                },
              },
              h('span', { className: 'concerto-key-task-main' },
                tk.memberId
                  ? h(MemberGlyph, { member: members.find((m) => m.id === tk.memberId) || { id: tk.memberId, roleKind: 'worker' }, state: displayState, size: 18 })
                  : h('span', { className: 'concerto-empty-avatar', 'aria-hidden': 'true' }),
                h('strong', null, tk.title)),
              h('span', { className: 'concerto-key-task-side' },
                h('span', { className: 'concerto-id' }, tk.taskId),
                h(StateChip, { status: displayState, text: meta.label }),
                h('button', {
                  type: 'button',
                  className: 'concerto-btn concerto-btn--ghost concerto-quick-ask-mini',
                  'data-concerto-quick-ask-trigger': 'key-task',
                  title: `对 ${tk.taskId} 插话`,
                  onClick: (event) => {
                    event.stopPropagation()
                    openTaskQuickAsk(tk, { sourceLabel: '重点任务' })
                  },
                  onKeyDown: (event) => event.stopPropagation(),
                }, '💬')))
            }))),

    // 精选产物预览（等高与最后一行平衡填满）
    (viewObjects.length > 0 || stageSections.length > 0 || userPinObjs.length > 0) && h('section', { 'aria-label': '精选产物预览', 'data-concerto-section': 'stage' },
      h('div', { className: 'concerto-section-head' },
        h('div', { className: 'concerto-section-title' },
          h('h2', null, '精选产物预览'),
          renderCountTag(viewObjects.length)),
        viewObjects.length > 0 && h('button', {
          type: 'button',
          className: 'concerto-link',
          'data-concerto-view-all-artifacts': 'true',
          onClick: () => changeTab('artifacts'),
        }, hiddenArtifactsCount > 0 ? `查看全部 ${viewObjects.length} 份产物（另有 ${hiddenArtifactsCount} 份）→` : `在成果页筛选（${viewObjects.length}）→`)),

      userPinObjs.length > 0 && h('div', { className: 'concerto-stage-group', 'data-concerto-stage-group': 'user-pinned' },
        h('div', { className: 'concerto-group-label' }, '我置顶的产物'),
        renderBentoGroup(userPinObjs.map(({ ref, resolved }, idx) => {
          const obj = resolved.ok ? resolved.object : null
          const defaultRend = obj ? (obj.renderer || DEFAULT_RENDERER[obj.type]) : 'html'
          const effSize = obj?.size || (defaultRend === 'markmap' || ref.type === 'board' ? 'l' : 'm')
          return {
            key: `${ref.type}:${ref.id}:${idx}`,
            effSize,
            cardProps: {
              object: obj,
              tasks,
              missingRef: obj ? null : ref,
              errorReason: resolved.ok ? '' : resolved.reason,
              sizeHint: effSize,
              sessionId,
              onJumpTask: jumpToTask,
              onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
              highlighted: obj && highlightObjectId === obj.id,
              userPinned: true,
              onTogglePin: handleTogglePin,
              badgeLabel: '用户置顶',
            },
          }
        }), 'upin')),

      stageSections.map((sec, sIdx) => {
        const visibleRefs = (sec.refs || []).filter((ref) => !userPinnedSet.has(`${ref.type}:${ref.id}`))
        if (visibleRefs.length === 0) return null
        return h('div', { key: 'sec-' + sIdx, className: 'concerto-stage-group' },
          (sec.title || sec.subtitle) && h('div', { className: 'concerto-group-label' },
            sec.title || '',
            sec.subtitle ? ` · ${sec.subtitle}` : ''),
          renderBentoGroup(visibleRefs.map((ref, rIdx) => {
            const resolved = resolveViewObjectRef(viewObjects, ref, { pinnedRefs: publicView.pinnedRefs })
            const obj = resolved.ok ? resolved.object : null
            const defaultRend = obj ? (obj.renderer || DEFAULT_RENDERER[obj.type]) : 'html'
            const effSize = ref.size || obj?.size || (defaultRend === 'markmap' || ref.type === 'board' ? 'l' : 'm')
            return {
              key: `${ref.type}:${ref.id}:${rIdx}`,
              effSize,
              cardProps: {
                object: obj,
                tasks,
                missingRef: obj ? null : ref,
                errorReason: resolved.ok ? '' : resolved.reason,
                ambiguousNote: resolved.ambiguous ? '同名对象按指挥台置顶优先展示' : '',
                sizeHint: effSize,
                sessionId,
                onJumpTask: jumpToTask,
                onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
                highlighted: obj && highlightObjectId === obj.id,
                userPinned: false,
                onTogglePin: handleTogglePin,
                badgeLabel: '指挥者推荐',
              },
            }
          }), 'sec-' + sIdx))
      }),

      unpinnedFallbackObjs.length > 0 && h('div', { className: 'concerto-stage-group' },
        h('div', { className: 'concerto-group-label' }, '最近产物'),
        renderBentoGroup(unpinnedFallbackObjs.map((obj) => ({
          key: obj.id,
          effSize: obj.size || (obj.type === 'mindmap' || obj.type === 'board' ? 'l' : 'm'),
          cardProps: {
            object: obj,
            tasks,
            sizeHint: obj.size || (obj.type === 'mindmap' || obj.type === 'board' ? 'l' : 'm'),
            sessionId,
            onJumpTask: jumpToTask,
            onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
            highlighted: highlightObjectId === obj.id,
            userPinned: userPinnedSet.has(`${obj.type}:${obj.id}`),
            onTogglePin: handleTogglePin,
          },
        })), 'fb')))),

  // ③ 任务页签：固定看板，仅在看板下呈现用户展开的任务详情
  activeTab === 'tasks' && h('div', { ...tabPanelProps(tabsId, 'tasks'), className: 'concerto-tab-content', 'data-concerto-tabpanel': 'tasks' },
    jumpOrigin && h('div', { className: 'concerto-jump-banner', 'data-concerto-nav-banner': 'true' },
      h('span', null, `已定位到任务 ${jumpOrigin.targetLabel || ''}`),
      h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: returnToJumpOrigin },
        jumpOrigin.memberId ? `← 返回 ${jumpOrigin.memberId}` : '← 返回概览')),

    h('div', { className: 'concerto-section-head', style: { marginBottom: 0 } },
      h('h2', { className: 'concerto-sr-only' }, '任务管理'),
      taskAttentionCount > 0 && h('button', {
        type: 'button',
        className: 'concerto-kanban-attention-summary',
        onClick: () => setAttentionOpen(true),
      }, `${taskAttentionCount} 项待处理${stats.block > 0 ? ` · ${stats.block} 项阻塞` : ''}`)),

    tasks.length === 0
      ? h(EmptyState, { icon: '🧭', text: '暂无任务，点「💬 插话」即可向指挥者提出目标。' })
      : h(React.Fragment, null,
          h('div', {
            className: 'concerto-task-workspace',
            'data-has-inspector': selectedTask && inlineInspector ? 'true' : undefined,
          },
          h('section', { 'aria-label': '团队进度看板', 'data-concerto-section': 'kanban' },
            h('nav', { className: 'concerto-board-jump', 'aria-label': '看板列跳转' },
              KANBAN_COLUMNS.map((col) => h('button', {
                key: col.id,
                type: 'button',
                className: 'concerto-board-jump-btn',
                'data-column': col.id,
                'aria-pressed': activeBoardColumn === col.id,
                onClick: () => {
                  setActiveBoardColumn(col.id)
                  boardColumnRefs.current.get(col.id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'start' })
                },
              }, `${col.title} ${kanbanMap[col.id].length}`))),
            h('div', {
              ref: boardScrollRef,
              className: 'concerto-board-cols',
              style: !(selectedTask && inlineInspector) ? {
                gridTemplateColumns: KANBAN_COLUMNS.map((col) => kanbanMap[col.id].length === 0 ? 'minmax(104px, 120px)' : 'minmax(0, 1fr)').join(' '),
              } : undefined,
              tabIndex: 0,
              role: 'region',
              'aria-label': '任务看板，窄窗口可横向滚动',
            },
              KANBAN_COLUMNS.map((col) => {
                const rawList = kanbanMap[col.id]
                const list = col.id === 'pending' && pendingOrder.length > 0
                  ? [...rawList].sort((a, b) => {
                      const ia = pendingOrder.indexOf(a.taskId)
                      const ib = pendingOrder.indexOf(b.taskId)
                      if (ia === -1 && ib === -1) return 0
                      if (ia === -1) return 1
                      if (ib === -1) return -1
                      return ia - ib
                    })
                  : rawList
                return h('section', {
                  key: col.id,
                  ref: (element) => {
                    if (element) boardColumnRefs.current.set(col.id, element)
                    else boardColumnRefs.current.delete(col.id)
                  },
                  className: 'concerto-board-col',
                  'data-concerto-column': col.id,
                  'data-empty': list.length === 0 ? 'true' : undefined,
                },
                h('div', { className: 'concerto-board-col-head', 'data-state': col.id },
                  h('h3', null, `${col.title} ${list.length}`)),
                list.length === 0 && h('p', { className: 'concerto-board-empty' }, '暂无任务'),
                list.length > 0 && h('ol', { className: 'concerto-board-card-list', 'aria-label': `${col.title}，${list.length} 项` }, list.map((task) => {
                  const blocked = task.viewState === 'blocked' || task.viewState === 'failed' || task.state === 'failed' || Boolean(task.blockedReason)
                  const unknown = task.viewState === 'unknown'
                  const latestProgress = task.progress?.at(-1)
                  const line = task.blockedReason || latestProgress?.note || task.objective || ''
                  const timeLabel = relativeTimeLabel(latestProgress?.at, snapshot.serverTime)
                  const sourceLabel = latestProgress?.memberId && latestProgress.memberId !== task.memberId ? latestProgress.memberId : ''
                  const progressContext = [sourceLabel, timeLabel].filter(Boolean).join(' · ')
                  const member = members.find((m) => m.id === task.memberId)
                  const needsAttention = attentionItems.some((item) => item.taskId === task.taskId) || blocked || unknown
                  const displayState = taskDisplayState(task)
                  const meta = STATE_META[displayState] || STATE_META.pending
                  const canDragPending = col.id === 'pending' && task.state === 'pending'
                  return h('li', { key: task.taskId }, h('article', {
                    className: `concerto-kcard${draggingTaskId === task.taskId ? ' concerto-kcard--dragging' : ''}${dropOverTaskId === task.taskId ? ' concerto-kcard--drop-over' : ''}`,
                    draggable: canDragPending || undefined,
                    title: canDragPending ? '可拖动调整顺序，或直接拖到上方小精灵头像一键派发' : undefined,
                    onDragStart: canDragPending ? (e) => {
                      setDraggingTaskId(task.taskId)
                      try {
                        e.dataTransfer.setData('text/concerto-task-id', task.taskId)
                        e.dataTransfer.effectAllowed = 'move'
                      } catch { /* ignore */ }
                    } : undefined,
                    onDragEnd: canDragPending ? () => { setDraggingTaskId(''); setDropOverTaskId('') } : undefined,
                    onDragOver: canDragPending ? (e) => {
                      e.preventDefault()
                      if (dropOverTaskId !== task.taskId) setDropOverTaskId(task.taskId)
                    } : undefined,
                    onDragLeave: canDragPending ? () => {
                      if (dropOverTaskId === task.taskId) setDropOverTaskId('')
                    } : undefined,
                    onDrop: canDragPending ? (e) => {
                      e.preventDefault()
                      const dragId = e.dataTransfer?.getData('text/concerto-task-id') || draggingTaskId
                      setDropOverTaskId('')
                      setDraggingTaskId('')
                      reorderPendingTask(dragId, task.taskId, list.map((t) => t.taskId))
                    } : undefined,
                    'data-concerto-kanban-task': task.taskId,
                    'data-status': col.id,
                    'data-attention': needsAttention ? 'true' : undefined,
                    'data-selected': selectedTaskId === task.taskId ? 'true' : undefined,
                    'data-blocked': blocked ? 'true' : undefined,
                    'data-unknown': unknown ? 'true' : undefined,
                  },
                  h('h4', null,
                    h('button', {
                      ref: (el) => {
                        if (el) taskCardRefs.current.set(task.taskId, el)
                        else taskCardRefs.current.delete(task.taskId)
                      },
                      type: 'button',
                      className: 'concerto-kcard-title',
                      'aria-pressed': selectedTaskId === task.taskId,
                      onClick: () => jumpToTask(task.taskId),
                    }, task.title)),
                  line && col.id !== 'done' && h('p', { className: 'concerto-kcard-summary' }, line),
                  progressContext && col.id !== 'done' && h('span', { className: 'concerto-kcard-context' }, progressContext),
                  task.delegationSource?.externalClient?.name && h('span', {
                    className: 'concerto-kcard-source',
                    'data-concerto-external-source': task.delegationSource.externalClient.id || 'true',
                    title: '该任务由外部指挥 MCP 发起，不属于当前聊天消息',
                  }, `外部 · ${task.delegationSource.externalClient.name}`),
                  needsAttention && h('div', { className: 'concerto-kcard-action' },
                    h(StateChip, { status: displayState, text: meta.label }),
                    h('button', { type: 'button', className: 'concerto-link', onClick: () => jumpToTask(task.taskId) }, '去处理')),
                  task.dependsOn?.length > 0 && h('div', { className: 'concerto-kcard-deps', 'aria-label': '前置依赖' },
                    task.dependsOn.map((depId) => {
                      const dependency = tasks.find((item) => item.taskId === depId)
                      const satisfied = dependency?.state === 'completed'
                      return h('button', {
                        key: depId,
                        type: 'button',
                        className: 'concerto-dependency-chip concerto-id',
                        title: `前置依赖：${depId}${dependency?.title ? ` · ${dependency.title}` : ''}`,
                        onClick: () => jumpToTask(depId),
                      }, h(UiIcon, { name: satisfied ? 'check' : 'attention', size: 12 }), depId)
                    })),
                  h('footer', { className: 'concerto-kcard-foot' },
                    h('span', { className: 'concerto-kcard-member' },
                      task.memberId
                        ? h(MemberGlyph, {
                            member: member || { id: task.memberId, roleKind: 'worker' },
                            state: displayState,
                            size: 20,
                          })
                        : h('span', { className: 'concerto-empty-avatar', 'aria-hidden': 'true' }),
                      h('span', null, member?.name || task.memberId || '待分配')),
                    h('span', { className: 'concerto-kcard-foot-end' },
                      h('span', { className: 'concerto-id concerto-kcard-id' }, task.taskId),
                      h('button', {
                        type: 'button',
                        className: 'concerto-btn concerto-btn--ghost concerto-quick-ask-mini',
                        'data-concerto-quick-ask-trigger': 'kanban',
                        title: `对 ${task.taskId} 插话`,
                        onClick: (event) => {
                          event.stopPropagation()
                          openTaskQuickAsk(task, { sourceLabel: '看板卡片' })
                        },
                      }, '💬')))))
                })))
              }))),
            selectedTask && inlineInspector && h('aside', {
              className: 'concerto-task-inspector concerto-task-inspector--inline',
              'aria-label': `任务详情：${selectedTask.title}`,
              'data-concerto-section': 'tasks',
              onKeyDown: (event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  closeTaskInspector()
                }
              },
            }, renderTaskDetailModule(selectedTask))),
          selectedTask && !inlineInspector && h(TaskInspectorDialog, {
            key: selectedTask.taskId,
            title: selectedTask.title,
            onClose: closeTaskInspector,
          }, renderTaskDetailModule(selectedTask, true)))),

  // ④ 成果页签：筛选栏 + 必需视图清单（含建议补充）+ Bento 网格 + 返回入口
  activeTab === 'artifacts' && h('div', { ...tabPanelProps(tabsId, 'artifacts'), className: 'concerto-tab-content', 'data-concerto-tabpanel': 'artifacts' },
    jumpOrigin && !savedFilterBeforeJump && h('div', { className: 'concerto-jump-banner', 'data-concerto-nav-banner': 'true' },
      h('span', null, `已定位到产物 ${jumpOrigin.targetLabel || ''}`),
      h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: returnToJumpOrigin },
        jumpOrigin.memberId ? `← 返回 ${jumpOrigin.memberId}` : '← 返回概览')),

    h('div', { className: 'concerto-section-head', style: { marginBottom: 0 } },
      h('div', { className: 'concerto-section-title' },
        h('h2', null, '全部结构化产物'),
        h('span', { className: 'concerto-tag concerto-num' }, `${filteredArtifacts.length} / ${viewObjects.length}`)),
      info.roleKind === 'commander' && h(ExcalidrawImport, {
        key: sessionId, sessionId, disabled: !canAct, viewObjects, refresh, onLocate: jumpToStageObject,
      })),

    requiredViews.length > 0 && h('div', { className: 'concerto-req-views', 'data-concerto-required-views': 'true' },
      suggestedMissing.length > 0 && h('div', { className: 'concerto-group-label' }, `必需视图检查（${suggestedMissing.length} 项建议补充未阻塞）`),
      h('div', { className: 'concerto-req-view-list' },
        requiredViews.map((rv) => h('span', {
          key: `${rv.taskId || 'team'}:${rv.type}:${rv.id}`,
          className: 'concerto-req-view-pill',
          'data-missing': rv.missing && rv.requiredForAcceptance ? 'true' : undefined,
          'data-suggested': rv.missing && !rv.requiredForAcceptance ? 'true' : undefined,
        },
        h('span', { className: 'concerto-id' }, `${rv.type}:${rv.id}`),
        ` · ${rv.missing ? (rv.requiredForAcceptance ? '验收必需·缺失' : '建议补充') : `v${rv.version || 1} 已就绪`}`)))),

    h('div', { className: 'concerto-filter-bar', 'data-concerto-artifact-filters': 'true' },
      h('label', null, '任务 ',
        h('select', {
          'aria-label': '按任务筛选产物',
          'data-filter': 'taskId',
          'data-active': artifactFilters.taskId !== 'all' ? 'true' : undefined,
          value: artifactFilters.taskId,
          onChange: (e) => updateFilters({ taskId: e.target.value }),
        },
        h('option', { value: 'all' }, '全部任务'),
        tasks.map((t) => h('option', { key: t.taskId, value: t.taskId }, `${t.taskId} · ${t.title}`)))),

      h('label', null, '成员 ',
        h('select', {
          'aria-label': '按成员筛选产物',
          'data-filter': 'memberId',
          'data-active': artifactFilters.memberId !== 'all' ? 'true' : undefined,
          value: artifactFilters.memberId,
          onChange: (e) => updateFilters({ memberId: e.target.value }),
        },
        h('option', { value: 'all' }, '全部成员'),
        members.map((m) => h('option', { key: m.id, value: m.id }, m.id)))),

      h('label', null, '类型 ',
        h('select', {
          'aria-label': '按类型筛选产物',
          'data-filter': 'type',
          'data-active': artifactFilters.type !== 'all' ? 'true' : undefined,
          value: artifactFilters.type,
          onChange: (e) => updateFilters({ type: e.target.value }),
        },
        ARTIFACT_TYPE_OPTIONS.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)))),

      (artifactFilters.taskId !== 'all' || artifactFilters.memberId !== 'all' || artifactFilters.type !== 'all') && h('button', {
        type: 'button',
        className: 'concerto-btn concerto-btn--ghost',
        onClick: () => updateFilters({ taskId: 'all', memberId: 'all', type: 'all' }),
      }, '重置筛选')),

    savedFilterBeforeJump && h('div', { className: 'concerto-jump-banner', 'data-concerto-jump-banner': 'true' },
      h('span', null, `已临时调整筛选，确保定位目标 ${savedFilterBeforeJump.targetLabel} 可见`),
      h('button', {
        type: 'button',
        className: 'concerto-btn',
        'data-concerto-restore-filter': 'true',
        onClick: restoreSavedFilters,
      }, '返回原筛选条件')),

    filteredArtifacts.length === 0
      ? h(EmptyState, {
          icon: '🧩',
          text: viewObjects.length === 0 ? '成员暂未发布结构化产物。' : '当前筛选条件下没有匹配的结构化产物。',
          action: viewObjects.length > 0 && h('button', { type: 'button', className: 'concerto-link', onClick: () => updateFilters({ taskId: 'all', memberId: 'all', type: 'all' }) }, '查看全部产物 →'),
        })
      : renderBentoGroup(filteredArtifacts.map((obj) => {
          const effSize = obj.size || (obj.type === 'mindmap' || obj.type === 'board' ? 'l' : 'm')
          const isCmdPinned = (publicView.pinnedRefs || []).some((p) => p.type === obj.type && p.id === obj.id)
          const isUserPinned = userPinnedSet.has(`${obj.type}:${obj.id}`)
          return {
            key: obj.id,
            effSize,
            cardProps: {
              object: obj,
              tasks,
              sizeHint: effSize,
              sessionId,
              onJumpTask: jumpToTask,
              onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
              highlighted: highlightObjectId === obj.id,
              userPinned: isUserPinned,
              onTogglePin: handleTogglePin,
              badgeLabel: isUserPinned ? '用户置顶' : (isCmdPinned ? '指挥者推荐' : ''),
              onJumpMap: jumpToExecutionMap,
            },
          }
        }), 'art')),

  pinnedPreview && h(CanvasModal, {
    title: `${pinnedPreview.label}快照 · ${pinnedPreview.requestedRef}`,
    onClose: () => setPinnedPreview(null),
  },
  pinnedPreview.loading
    ? h('p', { style: styles.muted }, '正在读取固定版本快照…')
    : (pinnedPreview.error
      ? h('p', { role: 'alert', style: styles.error }, pinnedPreview.error)
      : h(StructuredObjectCard, {
          object: pinnedPreview.object,
          tasks,
          sessionId,
          badgeLabel: `${pinnedPreview.label} v${pinnedPreview.object?.version ?? ''}（当前最新 v${pinnedPreview.object?.latestVersion ?? ''}）`,
        }))),

  filePreview && h(InspectorDialog, { title: `文件预览 · ${filePreview.relativePath}`, onClose: () => setFilePreview(null) },
    h('div', { className: 'concerto-drawer-body', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('code', { style: { fontSize: 'var(--cc-fs-code)', overflowWrap: 'anywhere' } }, filePreview.path),
        h('div', { style: { display: 'flex', gap: 6 } },
          h('button', {
            type: 'button',
            className: 'concerto-btn',
            onClick: () => { try { navigator.clipboard?.writeText?.(filePreview.path) } catch { /* ignore */ } },
          }, '复制路径'),
          h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: () => setFilePreview(null) }, '关闭'))),
      filePreview.loading && h('p', { className: 'concerto-quiet' }, '读取文件中…'),
      filePreview.error && h('p', { role: 'alert', className: 'concerto-field-error' }, filePreview.error),
      !filePreview.loading && !filePreview.error && h(React.Fragment, null,
        h('div', { className: 'concerto-quiet' }, `${filePreview.sizeBytes} 字节${filePreview.truncated ? '（仅显示前 48 KiB）' : ''}`),
        h('pre', { style: { margin: 0, maxHeight: '60vh', overflow: 'auto', padding: 12, borderRadius: 'var(--cc-radius-ctrl)', background: 'var(--cc-card-nested-bg)', fontFamily: 'var(--cc-font-mono)', fontSize: 'var(--cc-fs-code)', whiteSpace: 'pre-wrap' } }, filePreview.content)))),

  paletteOpen && h(CommandPaletteDialog, {
    sessionId,
    tasks,
    members,
    viewObjects,
    dispatchPaused,
    notifyPrefs,
    canAct,
    onClose: () => setPaletteOpen(false),
    onChangeTab: (tab) => { setPaletteOpen(false); changeTab(tab) },
    onJumpTask: (tid) => { setPaletteOpen(false); jumpToTask(tid) },
    onOpenMember: (mid) => { setPaletteOpen(false); openMemberDrawer(mid, 'messages') },
    onJumpObject: (obj) => { setPaletteOpen(false); jumpToStageObject(obj) },
    onOpenMemory: () => { setPaletteOpen(false); setMemoryOpen(true) },
    onOpenApprovalRules: () => { setPaletteOpen(false); setApprovalRulesOpen(true) },
    onOpenReport: () => { setPaletteOpen(false); openCloseoutReport() },
    onTogglePause: () => { setPaletteOpen(false); command('/runs/halt', { paused: !dispatchPaused }) },
    onToggleSound: toggleSoundNotify,
    onToggleDesktop: toggleDesktopNotify,
    onRefresh: () => { setPaletteOpen(false); refresh() },
    onSuggest: async (text) => {
      setPaletteOpen(false)
      await request('/runs/suggest', { method: 'POST', body: JSON.stringify({ sessionId, text }) })
      refresh()
    },
  }),

  approvalRulesOpen && h(ApprovalRulesDialog, {
    sessionId,
    rules: snapshot.approvalRules || { autoApproveReadonly: false, commandWhitelist: [] },
    disabled: !canAct,
    onClose: () => setApprovalRulesOpen(false),
    onUpdated: () => refresh(),
  }),

  memoryOpen && h(TeamMemoryDialog, {
    sessionId,
    disabled: !canAct,
    onClose: () => setMemoryOpen(false),
    onChanged: () => refresh(),
  }),

  reportModal && h(InspectorDialog, { title: '结项交付复盘单', onClose: () => setReportModal(null) },
    h('div', { className: 'concerto-drawer-body', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('span', { className: 'concerto-quiet' }, reportModal.filename),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          !reportModal.loading && !reportModal.error && h('button', {
            type: 'button',
            className: 'concerto-btn concerto-btn--primary',
            onClick: async () => {
              try {
                await navigator.clipboard?.writeText?.(reportModal.markdown)
                setReportModal((prev) => (prev ? { ...prev, copied: true } : prev))
              } catch { /* ignore */ }
            },
          }, reportModal.copied ? '✓ 已复制 Markdown' : '📋 复制 Markdown'),
          !reportModal.loading && !reportModal.error && h('button', {
            type: 'button',
            className: 'concerto-btn',
            onClick: () => downloadTextFile(reportModal.filename, reportModal.markdown, 'text/markdown;charset=utf-8'),
          }, '⬇ 导出 .md'),
          h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: () => setReportModal(null) }, '关闭'))),
      reportModal.loading && h('p', { className: 'concerto-quiet' }, '正在汇总改动文件、耗时、返工与验证记录…'),
      reportModal.error && h('p', { role: 'alert', className: 'concerto-field-error' }, reportModal.error),
      !reportModal.loading && !reportModal.error && h('pre', {
        style: {
          margin: 0,
          maxHeight: '62vh',
          overflow: 'auto',
          padding: 12,
          borderRadius: 'var(--cc-radius-ctrl)',
          background: 'var(--cc-card-nested-bg)',
          fontFamily: 'var(--cc-font-mono)',
          fontSize: 'var(--cc-fs-code)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        },
      }, reportModal.markdown))),

  runLimitsOpen && h(InspectorDialog, { title: '本次运行的派发次数限制', onClose: () => setRunLimitsOpen(false) },
    h('form', { className: 'concerto-drawer-body', method: 'post', action: '/concerto/runs/dispatch-limits', onSubmit: saveRunLimits },
      h('h2', { className: 'concerto-dialog-title' }, '本次运行的派发次数限制'),
      h(DispatchLimitFields, { limits: dispatchLimits, disabled: busy }),
      runLimitsError && h('p', { role: 'alert', className: 'concerto-field-error' }, runLimitsError),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        h('button', { type: 'submit', className: 'concerto-btn concerto-btn--primary', disabled: !canAct }, '保存上限'),
        h('button', { type: 'button', className: 'concerto-btn concerto-btn--ghost', onClick: () => setRunLimitsOpen(false) }, '关闭')))),

  // 右侧滑出成员详情抽屉（按 memberId key 挂载以保证切换成员重置焦点）
  drawerMember && h(MemberDrawer, {
    key: drawerMember.id,
    member: drawerMember,
    state: memberState(snapshot, drawerMember),
    sessionId,
    snapshot,
    initialTab: drawerState.tab,
    canManageDuties: info.roleKind === 'commander',
    onClose: closeMemberDrawer,
    onJumpTask: jumpToTask,
    onOpenMember: (mid) => openMemberDrawer(mid, 'messages'),
    onJumpObject: jumpToStageObject,
    returnTaskId: inspectorStack.at(-1)?.id || '',
    onBack: goInspectorBack,
    isLight,
  }),

  // 支柱 1：按需呼出的上下文小对话框（固定浮层，不阻塞画布滚动）与划选追问浮标。
  // 必须 portal 到 document.body：团队视图带 `container-type: inline-size`（layout containment），
  // 会成为 fixed 后代的包含块，浮层留在视图内就会跟着内部滚动而不是贴住视口。
  (quickAsk || selectionAsk.bubble) && typeof document !== 'undefined' && document.body
    ? createPortal(
      h(React.Fragment, null,
        quickAsk && h(QuickAskPopover, {
          key: `quick-ask-${quickAsk.seq}`,
          sessionId,
          context: quickAsk.context,
          activeExecution: quickAsk.context?.activeExecution || null,
          defaultTargetMode: quickAsk.context?.targetMode || 'commander',
          themeVars: hostTheme.cssVars,
          onClose: closeQuickAsk,
          onSent: () => refresh(),
        }),
        selectionAsk.bubble && h('button', {
          type: 'button',
          className: 'concerto-surface concerto-selection-ask',
          'data-concerto-selection-ask': 'true',
          style: { ...hostTheme.cssVars, left: selectionAsk.bubble.left, top: selectionAsk.bubble.top },
          title: '把选中的内容作为引用，向指挥者追问',
          onMouseDown: (event) => event.preventDefault(),
          onClick: () => selectionAsk.accept(),
        }, '💬 追问选中内容')),
      document.body,
    )
    : null
)
}
